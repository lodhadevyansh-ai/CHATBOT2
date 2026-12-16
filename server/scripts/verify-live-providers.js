#!/usr/bin/env node
/**
 * Opt-In Live Provider, Model Discovery, Weather & Web Search Verification Script
 *
 * Uses the locally configured `.env` credentials to test:
 * 1. Official model discovery + minimal generation validation for Gemini, OpenAI, Groq, OpenRouter
 * 2. Live Open-Meteo weather retrieval (Pune, Mumbai, ambiguous Springfield)
 * 3. Live multi-source web search retrieval
 *
 * NEVER prints API keys, Authorization headers, or raw secrets.
 * Run manually with:
 *   node server/scripts/verify-live-providers.js
 */

import 'dotenv/config';
import { modelDiscoveryRegistry } from '../ai/modelDiscovery.js';
import { weatherTool } from '../tools/weather.js';
import { fetchWebSearchResults } from '../ai/searchService.js';

async function main() {
  console.log('=== CHATBOT2 Live Provider & Feature Verification ===\n');

  // 1. Live Model Discovery & Validation
  console.log('1) Running official model discovery & minimal generation validation...');
  await modelDiscoveryRegistry.refreshAll({ force: true });
  const diag = modelDiscoveryRegistry.getAdminDiagnostics();
  for (const p of diag.providers) {
    const modelsList = (p.validatedModels || []).map((m) => `${m.id} (${m.latencyMs}ms)`).join(', ');
    console.log(
      `   - ${p.provider.padEnd(10)} | configured=${p.configured} | reachable=${p.reachable} | status=${p.status} | validated=${p.validatedModelCount}/${p.totalDiscoveredCount}` +
      (modelsList ? `\n       models: ${modelsList}` : '') +
      (p.lastError ? `\n       note: ${p.lastError}` : '')
    );
  }

  // 2. Live Weather Check (Open-Meteo)
  console.log('\n2) Running live weather verification (Open-Meteo)...');
  for (const city of ['Pune', 'London', 'Springfield']) {
    try {
      const w = await weatherTool.execute({ location: city, units: 'metric' });
      if (w.ambiguous) {
        console.log(`   - ${city}: AMBIGUOUS -> ${(w.candidates || []).map((c) => c.name).slice(0, 3).join(' | ')}`);
      } else {
        console.log(
          `   - ${w.location}: ${w.temperature}${w.temperatureUnit} (feels ${w.feelsLike}${w.temperatureUnit}), ${w.condition}, ` +
          `humidity ${w.humidityPercent}%, wind ${w.windSpeed} ${w.windUnit}, forecastDays=${w.forecast?.length || 0}, observedAt=${w.observedAt}`
        );
      }
    } catch (err) {
      console.log(`   - ${city}: FAILED (${err?.code || 'ERROR'}: ${err?.message})`);
    }
  }

  // 3. Live Web Search Check
  console.log('\n3) Running live web search verification...');
  try {
    const results = await fetchWebSearchResults('latest major world news today');
    console.log(`   - Retrieved ${results.length} results`);
    for (const r of results.slice(0, 3)) {
      console.log(`     * [${r.source}] ${r.title} (${r.url})`);
    }
  } catch (err) {
    console.log(`   - Search FAILED: ${err?.message}`);
  }

  console.log('\n=== Verification Complete ===');
}

main().catch((err) => {
  console.error('Verification script failed:', err?.message || err);
  process.exit(1);
});
