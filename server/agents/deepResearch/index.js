import { modelRouter as defaultModelRouter } from '../../ai/modelRouter.js';
import { ToolExecutionLogRepo as defaultAuditRepo } from '../../repositories/ToolExecutionLogRepo.js';
import { activeExecutions as defaultActiveExecutions } from '../activeExecutions.js';
import { loadExecutionLimits, loadDeepResearchLimits } from '../limits.js';
import {
  EXECUTION_STATUS,
  TOOL_TRACE_STATUS,
  createExecutionContext
} from '../executionContext.js';
import { generateResearchPlan } from './planner.js';
import { runMultiQuerySearch } from './searchRunner.js';
import { safeFetchUrl } from './safeFetcher.js';
import { extractWebContent } from './contentExtractor.js';
import { summarizeResearchSource } from './sourceSummarizer.js';
import { synthesizeResearchFindings } from './synthesizer.js';

/**
 * Phase 4.6: Bounded Deep Research Workflow Coordinator
 *
 * Pipeline:
 * Research Request -> Research Planning -> Multi-Query Search -> Deduplication ->
 * SSRF-Safe Source Fetching -> Content Extraction -> Source Summarization ->
 * Citation Validation -> Evidence-Based Synthesis
 *
 * Reuses Phase 4.4 `ExecutionContext`, `activeExecutions` (ownership-verified cancellation
 * & reconnect status recovery), `ToolExecutionLogRepo` audit logging, Phase 3.8 citations,
 * and authenticated per-user Socket.IO progress events.
 */

async function runPool(items, concurrency, worker, signal) {
  const results = new Array(items.length);
  let nextIdx = 0;

  async function next() {
    while (nextIdx < items.length) {
      if (signal?.aborted) break;
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const count = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: count }, () => next()));
  return results;
}

export async function runDeepResearch({
  question,
  history = [],
  userId = null,
  guestId = null,
  isGuest = !userId,
  conversationId = null,
  executionId = undefined,
  requestedModel = 'auto',
  requestedProvider = null,
  languageInstruction = '',
  existingDocumentChunks = [],
  signal = null,
  globalLimits = loadExecutionLimits(),
  deepLimits = loadDeepResearchLimits(process.env, globalLimits),
  router = defaultModelRouter,
  auditRepo = defaultAuditRepo,
  executionRegistry = defaultActiveExecutions,
  searchFn = undefined,
  fetchFn = safeFetchUrl,
  onResearchEvent = null,
  onExecutionEvent = null,
  stream = false,
  onToken = null
} = {}) {
  const ctx = createExecutionContext({
    ...(executionId ? { executionId } : {}),
    userId,
    guestId,
    isGuest,
    conversationId,
    requestedProvider,
    requestedModel,
    limits: {
      maxWallClockMs: deepLimits.maxWallClockMs,
      maxCostUsd: deepLimits.maxCostUsd,
      maxSteps: deepLimits.maxSteps,
      maxToolCalls: deepLimits.maxToolCalls,
      unknownPricingMaxTokens: deepLimits.unknownPricingMaxTokens,
      strictCostEnforcement: deepLimits.strictCostEnforcement
    },
    serverLimits: globalLimits,
    externalSignal: signal,
    onEvent: onExecutionEvent
  });

  // Track live research stage snapshot on ctx for reconnect recovery (`GET /executions/:id/status`)
  const researchState = {
    stage: 'started',
    queriesTotal: 0,
    queriesCompleted: 0,
    sourcesDiscovered: 0,
    sourcesFetched: 0,
    sourcesFailed: 0,
    sourcesSummarized: 0,
    status: EXECUTION_STATUS.RUNNING,
    terminationReason: null
  };
  ctx.getResearchState = () => ({
    executionId: ctx.executionId,
    elapsedMs: ctx.getElapsedMs(),
    ...researchState
  });

  if (executionRegistry && typeof executionRegistry.register === 'function') {
    executionRegistry.register(ctx);
  }

  const emitResearch = (eventName, extra = {}) => {
    const payload = {
      event: eventName,
      executionId: ctx.executionId,
      conversationId: conversationId || null,
      stage: researchState.stage,
      queriesTotal: researchState.queriesTotal,
      queriesCompleted: researchState.queriesCompleted,
      sourcesDiscovered: researchState.sourcesDiscovered,
      sourcesFetched: researchState.sourcesFetched,
      sourcesFailed: researchState.sourcesFailed,
      sourcesSummarized: researchState.sourcesSummarized,
      elapsedMs: ctx.getElapsedMs(),
      timestamp: new Date().toISOString(),
      ...extra
    };
    if (typeof onResearchEvent === 'function') {
      try {
        onResearchEvent(eventName, payload);
      } catch {
        // Never break workflow on progress listener error
      }
    }
  };

  const persistAuditLogs = async () => {
    const snap = ctx.getSnapshot();
    if (auditRepo && typeof auditRepo.recordMany === 'function' && snap.auditEntries.length > 0) {
      await auditRepo.recordMany(snap.auditEntries);
    }
  };

  const checkAbortOrLimit = () => {
    const wc = ctx.checkWallClock();
    if (!wc.ok) return wc;
    const cost = ctx.checkCostBudget();
    if (!cost.ok) {
      return { ok: false, status: EXECUTION_STATUS.LIMIT_REACHED, reason: cost.reason, message: cost.message };
    }
    return { ok: true };
  };

  const throwIfCancelled = () => {
    if (ctx.isCancelled()) {
      researchState.status = EXECUTION_STATUS.CANCELLED;
      researchState.stage = 'cancelled';
      researchState.terminationReason = ctx.getTerminationReason() || 'user_cancelled';
      emitResearch('research:cancelled', {
        status: EXECUTION_STATUS.CANCELLED,
        terminationReason: researchState.terminationReason
      });
      const err = new Error('Deep research cancelled by user.');
      err.code = 'ABORTED';
      err.callerAborted = true;
      err.executionId = ctx.executionId;
      err.executionStatus = EXECUTION_STATUS.CANCELLED;
      err.terminationReason = researchState.terminationReason;
      err.toolTrace = ctx.getSnapshot().toolTrace;
      throw err;
    }
  };

  let pinnedProvider = requestedProvider || null;
  let pinnedModel = requestedModel || 'auto';
  const summaries = [];
  let partialReason = null;

  try {
    emitResearch('research:started', { status: EXECUTION_STATUS.RUNNING });

    // --- STAGE 1: RESEARCH PLANNING ---
    researchState.stage = 'planning';
    emitResearch('research:planning');
    const planStart = Date.now();
    const planCallId = `research_plan_${ctx.executionId.slice(0, 8)}`;

    const planResult = await generateResearchPlan({
      question,
      history,
      requestedModel: pinnedModel,
      requestedProvider: pinnedProvider,
      maxQueries: deepLimits.maxSearchQueries,
      router,
      signal: ctx.signal
    });

    if (planResult.provider) pinnedProvider = planResult.provider;
    if (planResult.model) pinnedModel = planResult.model;
    if (planResult.usage) {
      ctx.recordModelUsage({ provider: pinnedProvider, model: pinnedModel, usage: planResult.usage });
    }

    const plan = planResult.plan;
    researchState.queriesTotal = plan.queries.length;

    ctx.addToolTraceEntry({
      toolCallId: planCallId,
      toolName: 'research_planner',
      description: 'Generate bounded multi-query research plan',
      status: TOOL_TRACE_STATUS.SUCCEEDED,
      argsSummary: `question: "${String(question || '').slice(0, 100)}"`,
      resultSummary: `Planned ${plan.queries.length} search quer${plan.queries.length === 1 ? 'y' : 'ies'}${plan.usedFallback ? ' (fallback)' : ''}`,
      durationMs: Date.now() - planStart,
      completedAt: new Date()
    });

    emitResearch('research:plan_ready', {
      queryCount: plan.queries.length,
      usedFallback: Boolean(plan.usedFallback)
    });

    throwIfCancelled();

    // --- STAGE 2: MULTI-QUERY SEARCH ---
    const preSearchGate = checkAbortOrLimit();
    if (!preSearchGate.ok) {
      partialReason = preSearchGate.reason;
      ctx.markLimitReached(preSearchGate.reason);
      emitResearch('research:limit_reached', { terminationReason: preSearchGate.reason });
    } else {
      researchState.stage = 'searching';
      emitResearch('research:search_started', { queriesTotal: plan.queries.length });
      const searchStart = Date.now();
      const searchCallId = `research_search_${ctx.executionId.slice(0, 8)}`;

      const searchOutcome = await runMultiQuerySearch({
        queries: plan.queries,
        maxQueries: deepLimits.maxSearchQueries,
        maxResults: deepLimits.maxSearchResults,
        maxConcurrency: deepLimits.maxConcurrentSearches,
        allowedDomains: deepLimits.allowedDomains,
        blockedDomains: deepLimits.blockedDomains,
        signal: ctx.signal,
        ...(typeof searchFn === 'function' ? { searchFn } : {}),
        onQueryComplete: () => {
          researchState.queriesCompleted += 1;
        }
      });

      researchState.sourcesDiscovered = searchOutcome.sources.length;
      ctx.addToolTraceEntry({
        toolCallId: searchCallId,
        toolName: 'web_search',
        description: 'Execute bounded multi-query web search',
        status: searchOutcome.status === 'failed' ? TOOL_TRACE_STATUS.FAILED : TOOL_TRACE_STATUS.SUCCEEDED,
        argsSummary: `queries: ${plan.queries.length}`,
        resultSummary: `Discovered ${searchOutcome.sources.length} unique public source${searchOutcome.sources.length === 1 ? '' : 's'} (${searchOutcome.status})`,
        durationMs: Date.now() - searchStart,
        errorCategory: searchOutcome.status === 'failed' ? 'SEARCH_FAILED' : null,
        completedAt: new Date()
      });

      emitResearch('research:search_completed', {
        searchStatus: searchOutcome.status,
        sourcesDiscovered: searchOutcome.sources.length
      });

      throwIfCancelled();

      // --- STAGE 3: SSRF-SAFE SOURCE FETCHING + EXTRACTION ---
      const candidates = searchOutcome.sources.slice(0, deepLimits.maxFetchedSources);
      if (candidates.length > 0) {
        const preFetchGate = checkAbortOrLimit();
        if (!preFetchGate.ok) {
          partialReason = preFetchGate.reason;
          ctx.markLimitReached(preFetchGate.reason);
          emitResearch('research:limit_reached', { terminationReason: preFetchGate.reason });
        } else {
          researchState.stage = 'fetching';
          emitResearch('research:fetch_started', { targetSources: candidates.length });

          let totalExtractedChars = 0;
          const fetchedSources = [];

          await runPool(
            candidates,
            deepLimits.maxConcurrentFetches,
            async (src, idx) => {
              if (ctx.signal.aborted || ctx.getRemainingTimeMs() <= 200) return;
              const fetchCallId = `research_fetch_${idx + 1}_${ctx.executionId.slice(0, 6)}`;
              const remaining = ctx.getRemainingTimeMs();
              const fetchTimeout = Math.min(deepLimits.fetchTimeoutMs, Math.max(200, remaining));

              const fetchRes = await fetchFn(src.url, {
                timeoutMs: fetchTimeout,
                maxBytes: deepLimits.maxPageBytes,
                maxRedirects: deepLimits.maxRedirects,
                allowedDomains: deepLimits.allowedDomains,
                blockedDomains: deepLimits.blockedDomains,
                signal: ctx.signal
              });

              if (!fetchRes.ok) {
                researchState.sourcesFailed += 1;
                const failStatus =
                  fetchRes.error?.code === 'ABORTED'
                    ? (ctx.isTimedOut() ? TOOL_TRACE_STATUS.TIMED_OUT : TOOL_TRACE_STATUS.CANCELLED)
                    : fetchRes.error?.code === 'TIMEOUT'
                      ? TOOL_TRACE_STATUS.TIMED_OUT
                      : fetchRes.error?.code === 'PRIVATE_IP' || fetchRes.error?.code === 'BLOCKED_DOMAIN' || fetchRes.error?.code === 'REDIRECT_REJECTED'
                        ? TOOL_TRACE_STATUS.REJECTED
                        : TOOL_TRACE_STATUS.FAILED;

                ctx.addToolTraceEntry({
                  toolCallId: fetchCallId,
                  toolName: 'safe_fetch',
                  description: `Fetch public source (${src.domain || 'web'})`,
                  status: failStatus,
                  argsSummary: `domain: "${src.domain || 'web'}"`,
                  resultSummary: fetchRes.error?.message || 'Fetch failed.',
                  durationMs: fetchRes.durationMs || 0,
                  errorCategory: fetchRes.error?.code || 'FETCH_ERROR',
                  errorMessage: fetchRes.error?.message || 'Fetch failed.',
                  completedAt: new Date()
                });
                return;
              }

              const remainingCharBudget = Math.max(0, deepLimits.maxTotalExtractedChars - totalExtractedChars);
              if (remainingCharBudget < 200) return;

              const extracted = extractWebContent({
                body: fetchRes.body,
                contentType: fetchRes.contentType,
                url: fetchRes.url,
                fallbackTitle: src.title,
                maxChars: Math.min(deepLimits.maxExtractedCharsPerSource, remainingCharBudget),
                retrievedAt: fetchRes.retrievedAt
              });

              if (!extracted.ok) {
                researchState.sourcesFailed += 1;
                ctx.addToolTraceEntry({
                  toolCallId: fetchCallId,
                  toolName: 'safe_fetch',
                  description: `Extract content (${src.domain || 'web'})`,
                  status: TOOL_TRACE_STATUS.FAILED,
                  argsSummary: `domain: "${src.domain || 'web'}"`,
                  resultSummary: extracted.error?.message || 'Empty content.',
                  durationMs: fetchRes.durationMs || 0,
                  errorCategory: extracted.error?.code || 'EMPTY_CONTENT',
                  errorMessage: extracted.error?.message || 'Empty content.',
                  completedAt: new Date()
                });
                return;
              }

              totalExtractedChars += extracted.charCount;
              researchState.sourcesFetched += 1;
              fetchedSources.push({
                source: {
                  ...src,
                  url: fetchRes.url,
                  domain: fetchRes.domain || src.domain,
                  title: extracted.title || src.title,
                  retrievedAt: fetchRes.retrievedAt
                },
                text: extracted.text
              });

              ctx.addToolTraceEntry({
                toolCallId: fetchCallId,
                toolName: 'safe_fetch',
                description: `Fetch & extract public source (${fetchRes.domain || src.domain || 'web'})`,
                status: TOOL_TRACE_STATUS.SUCCEEDED,
                argsSummary: `domain: "${fetchRes.domain || src.domain || 'web'}"`,
                resultSummary: `Extracted ${extracted.charCount} chars from "${(extracted.title || src.title).slice(0, 80)}"`,
                durationMs: fetchRes.durationMs || 0,
                completedAt: new Date()
              });
            },
            ctx.signal
          );

          emitResearch('research:fetch_completed', {
            sourcesFetched: researchState.sourcesFetched,
            sourcesFailed: researchState.sourcesFailed
          });

          throwIfCancelled();

          // --- STAGE 4: SOURCE SUMMARIZATION ---
          researchState.stage = 'summarizing';
          const toSummarize = fetchedSources.slice(0, deepLimits.maxSourceSummaries);
          for (let i = 0; i < toSummarize.length; i++) {
            const gate = checkAbortOrLimit();
            if (!gate.ok) {
              partialReason = gate.reason;
              ctx.markLimitReached(gate.reason);
              emitResearch('research:limit_reached', { terminationReason: gate.reason });
              break;
            }

            const item = toSummarize[i];
            const sumStart = Date.now();
            const sumCallId = `research_sum_${i + 1}_${ctx.executionId.slice(0, 6)}`;

            const sumRes = await summarizeResearchSource({
              question,
              source: item.source,
              extractedText: item.text,
              requestedModel: pinnedModel,
              requestedProvider: pinnedProvider,
              router,
              signal: ctx.signal,
              maxInputChars: deepLimits.maxExtractedCharsPerSource
            });

            if (sumRes.usage) {
              ctx.recordModelUsage({
                provider: sumRes.provider || pinnedProvider,
                model: sumRes.model || pinnedModel,
                usage: sumRes.usage
              });
            }

            if (sumRes.ok) {
              summaries.push(sumRes);
              researchState.sourcesSummarized += 1;
              ctx.addToolTraceEntry({
                toolCallId: sumCallId,
                toolName: 'source_summarizer',
                description: `Summarize evidence (${item.source.domain || 'web'})`,
                status: TOOL_TRACE_STATUS.SUCCEEDED,
                argsSummary: `title: "${item.source.title.slice(0, 80)}"`,
                resultSummary: `Summarized ${item.source.domain || 'source'}`,
                durationMs: Date.now() - sumStart,
                completedAt: new Date()
              });
              emitResearch('research:source_summarized', {
                sourcesSummarized: researchState.sourcesSummarized,
                domain: item.source.domain
              });
            } else {
              ctx.addToolTraceEntry({
                toolCallId: sumCallId,
                toolName: 'source_summarizer',
                description: `Summarize evidence (${item.source.domain || 'web'})`,
                status: TOOL_TRACE_STATUS.FAILED,
                argsSummary: `title: "${item.source.title.slice(0, 80)}"`,
                resultSummary: sumRes.error?.message || 'Summarization failed.',
                durationMs: Date.now() - sumStart,
                errorCategory: sumRes.error?.code || 'SUMMARIZATION_ERROR',
                errorMessage: sumRes.error?.message || 'Summarization failed.',
                completedAt: new Date()
              });
            }

            throwIfCancelled();
          }
        }
      }
    }

    throwIfCancelled();

    // --- STAGE 5: EVIDENCE SYNTHESIS & CITATION VALIDATION ---
    researchState.stage = 'synthesizing';
    emitResearch('research:synthesis_started', { sourcesSummarized: summaries.length });

    const preSynthGate = checkAbortOrLimit();
    if (!preSynthGate.ok && summaries.length === 0) {
      partialReason = preSynthGate.reason;
      const notice =
        preSynthGate.status === EXECUTION_STATUS.TIMED_OUT
          ? '⚠️ Deep research timed out before enough sources could be synthesized.'
          : `⚠️ Deep research stopped before synthesis: ${preSynthGate.message || preSynthGate.reason}.`;
      if (stream && typeof onToken === 'function') onToken(notice);
      const finalStatus =
        preSynthGate.status === EXECUTION_STATUS.TIMED_OUT
          ? EXECUTION_STATUS.TIMED_OUT
          : EXECUTION_STATUS.LIMIT_REACHED;
      researchState.status = finalStatus;
      researchState.stage = finalStatus === EXECUTION_STATUS.TIMED_OUT ? 'failed' : 'limit_reached';
      researchState.terminationReason = preSynthGate.reason;
      const snap = ctx.finalize(finalStatus, preSynthGate.reason);
      await persistAuditLogs();
      emitResearch(finalStatus === EXECUTION_STATUS.TIMED_OUT ? 'research:failed' : 'research:limit_reached', {
        status: finalStatus,
        terminationReason: preSynthGate.reason
      });
      return {
        text: notice,
        citations: [],
        provider: pinnedProvider,
        model: pinnedModel,
        usage: snap.usage,
        costEstimate: snap.cost,
        executionId: snap.executionId,
        executionStatus: snap.status,
        terminationReason: snap.terminationReason,
        toolTrace: snap.toolTrace,
        researchSummary: ctx.getResearchState(),
        streamed: Boolean(stream)
      };
    }

    const partialWarning = partialReason
      ? `Research hit a server limit (${partialReason.replace(/_/g, ' ')}) after collecting ${summaries.length} source(s); clearly note that coverage is partial.`
      : null;

    const synth = await synthesizeResearchFindings({
      question,
      plan,
      summaries,
      existingDocumentChunks,
      requestedModel: pinnedModel,
      requestedProvider: pinnedProvider,
      languageInstruction,
      router,
      stream,
      onToken,
      signal: ctx.signal,
      partialWarning
    });

    if (synth.usage) {
      ctx.recordModelUsage({
        provider: synth.provider || pinnedProvider,
        model: synth.model || pinnedModel,
        usage: synth.usage
      });
    }

    const finalStatus = partialReason ? EXECUTION_STATUS.LIMIT_REACHED : EXECUTION_STATUS.COMPLETED;
    researchState.status = finalStatus;
    researchState.stage = 'completed';
    researchState.terminationReason = partialReason;
    const snap = ctx.finalize(finalStatus, partialReason);
    await persistAuditLogs();

    emitResearch('research:completed', {
      status: finalStatus,
      citationCount: synth.citations.length,
      terminationReason: partialReason
    });

    return {
      text: synth.text,
      citations: synth.citations,
      provider: synth.provider || pinnedProvider,
      model: synth.model || pinnedModel,
      usage: snap.usage,
      fallbackFrom: synth.fallbackFrom ?? null,
      streamed: Boolean(synth.streamed),
      costEstimate: snap.cost,
      executionId: snap.executionId,
      executionStatus: snap.status,
      terminationReason: snap.terminationReason,
      toolTrace: snap.toolTrace,
      researchSummary: ctx.getResearchState()
    };
  } catch (err) {
    if (ctx.isCancelled() || err?.callerAborted || err?.code === 'ABORTED') {
      researchState.status = EXECUTION_STATUS.CANCELLED;
      researchState.stage = 'cancelled';
      researchState.terminationReason = ctx.getTerminationReason() || 'user_cancelled';
      const snap = ctx.finalize(EXECUTION_STATUS.CANCELLED, researchState.terminationReason);
      await persistAuditLogs();
      emitResearch('research:cancelled', {
        status: EXECUTION_STATUS.CANCELLED,
        terminationReason: researchState.terminationReason
      });
      err.executionId = snap.executionId;
      err.executionStatus = EXECUTION_STATUS.CANCELLED;
      err.terminationReason = snap.terminationReason;
      err.toolTrace = snap.toolTrace;
      throw err;
    }

    researchState.status = ctx.isTimedOut() ? EXECUTION_STATUS.TIMED_OUT : EXECUTION_STATUS.FAILED;
    researchState.stage = 'failed';
    researchState.terminationReason = ctx.isTimedOut() ? 'wall_clock_budget_exceeded' : (err?.code || 'RESEARCH_ERROR');
    const snap = ctx.finalize(researchState.status, researchState.terminationReason);
    await persistAuditLogs();
    emitResearch('research:failed', {
      status: snap.status,
      terminationReason: snap.terminationReason,
      errorCode: snap.terminationReason
    });
    throw err;
  } finally {
    ctx.cleanup();
    if (executionRegistry && typeof executionRegistry.unregister === 'function') {
      executionRegistry.unregister(ctx.executionId);
    }
  }
}

export default runDeepResearch;
