import { retrieveChatDocumentContext } from '../rag/chatRetrievalService.js';
import { buildCitationRegistry } from '../rag/citations.js';
import { TOOL_SCOPES } from './permissions.js';
import { createToolError } from './executeTool.js';

/**
 * Phase 4.1: Document Retrieval Tool (Phase 3 RAG Integration)
 *
 * Connects directly to the completed Phase 3.6–3.9 retrieval pipeline and
 * Phase 3.8 citation registry. Strictly derives `userId` from trusted server
 * context (`context.userId`), never from tool arguments. Never exposes
 * embedding vectors or internal database details.
 */

export const retrieveDocumentsTool = {
  name: 'retrieve_documents',
  category: 'documents',
  description:
    'Search the authenticated user’s uploaded document library (or current conversation documents) and return relevant excerpts with citation metadata.',
  requiresAuth: true,
  timeout: 10_000,
  permissionScope: TOOL_SCOPES.DOCUMENTS_READ,
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        minLength: 1,
        maxLength: 500,
        description: 'Natural-language query to search uploaded documents.'
      },
      scope: {
        type: 'string',
        enum: ['global', 'conversation'],
        default: 'global',
        description: 'Search across all of the user’s documents ("global") or only documents attached to the current conversation ("conversation").'
      },
      documentIds: {
        type: 'array',
        items: { type: 'string', minLength: 1, maxLength: 64 },
        maxItems: 20,
        description: 'Optional subset of owned document IDs to narrow retrieval.'
      },
      topK: {
        type: 'integer',
        minimum: 1,
        maximum: 10,
        default: 5,
        description: 'Maximum number of relevant document excerpts to return (1-10).'
      }
    },
    required: ['query'],
    additionalProperties: false
  },
  async execute(args, context = {}) {
    if (!context.userId || context.isGuest) {
      throw createToolError(
        'PERMISSION_DENIED',
        'Authentication is required to retrieve user documents.',
        { status: 401 }
      );
    }

    const query = args.query.trim();
    if (!query) {
      throw createToolError('INVALID_INPUT', 'Document retrieval query must be non-empty.');
    }

    const scope = args.scope || 'global';
    const conversationId = context.conversationId || null;

    if (scope === 'conversation' && !conversationId) {
      throw createToolError(
        'CONVERSATION_REQUIRED',
        'Conversation-scoped document retrieval requires an active conversation.',
        { status: 400 }
      );
    }

    const retrieveFn = context.deps?.retrieveChatDocumentContext || retrieveChatDocumentContext;
    const retrieval = await retrieveFn({
      userId: context.userId,
      query,
      conversationId,
      documentScope: scope,
      documentIds: Array.isArray(args.documentIds) ? args.documentIds : [],
      topK: args.topK || 5,
      requireDocuments: true,
      signal: context.signal,
      ...(context.deps?.retriever ? { retriever: context.deps.retriever } : {}),
      ...(context.deps?.enforceQuota !== undefined ? { enforceQuota: context.deps.enforceQuota } : {})
    });

    const chunks = Array.isArray(retrieval?.chunks) ? retrieval.chunks : [];
    const registry = buildCitationRegistry(chunks);

    const results = chunks.map((chunk) => {
      const regEntry = registry.byChunkId.get(String(chunk.chunkId || ''));
      return {
        reference: regEntry ? regEntry.reference : null,
        chunkId: String(chunk.chunkId || ''),
        documentId: String(chunk.documentId || ''),
        filename: String(chunk.filename || 'Document'),
        page: typeof chunk.page === 'number' ? chunk.page : null,
        chunkIndex: typeof chunk.chunkIndex === 'number' ? chunk.chunkIndex : null,
        excerpt: chunk.text,
        score: typeof chunk.score === 'number' ? chunk.score : null
      };
    });

    return {
      query,
      scope: retrieval?.scope || scope,
      untrusted: true,
      resultCount: results.length,
      citations: registry.entries.map((e) => ({
        reference: e.reference,
        chunkId: e.chunkId,
        documentId: e.documentId,
        filename: e.filename,
        page: e.page,
        ...(e.chunkIndex !== null ? { chunkIndex: e.chunkIndex } : {})
      })),
      results
    };
  }
};

export default retrieveDocumentsTool;
