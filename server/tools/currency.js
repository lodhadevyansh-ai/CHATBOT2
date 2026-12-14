import { config } from '../config/index.js';
import { TOOL_SCOPES } from './permissions.js';
import { createToolError } from './executeTool.js';

/**
 * Phase 4.1: Live Currency Conversion Tool
 *
 * Uses ExchangeRate-API v6 (`CURRENCY_API_KEY`) when configured, otherwise uses
 * the official free `https://open.er-api.com/v6/latest/{from}` endpoint.
 * Never hardcodes or fabricates exchange rates.
 */

const ISO_CURRENCY_PATTERN = '^[A-Za-z]{3}$';

export const currencyTool = {
  name: 'convert_currency',
  category: 'finance',
  description: 'Convert an amount between two currencies using live exchange rates.',
  requiresAuth: false,
  timeout: 8000,
  permissionScope: TOOL_SCOPES.CURRENCY_READ,
  inputSchema: {
    type: 'object',
    properties: {
      amount: {
        type: 'number',
        minimum: 0,
        maximum: 1_000_000_000_000,
        description: 'Positive numeric amount to convert.'
      },
      from: {
        type: 'string',
        pattern: ISO_CURRENCY_PATTERN,
        description: '3-letter ISO-4217 source currency code (e.g. "USD").'
      },
      to: {
        type: 'string',
        pattern: ISO_CURRENCY_PATTERN,
        description: '3-letter ISO-4217 target currency code (e.g. "EUR", "INR").'
      }
    },
    required: ['amount', 'from', 'to'],
    additionalProperties: false
  },
  async execute(args, context = {}) {
    const amount = Number(args.amount);
    if (!Number.isFinite(amount) || amount < 0) {
      throw createToolError('INVALID_INPUT', 'Amount must be a finite non-negative number.');
    }

    const from = args.from.trim().toUpperCase();
    const to = args.to.trim().toUpperCase();

    if (from === to) {
      return {
        amount,
        from,
        to,
        exchangeRate: 1,
        convertedAmount: Number(amount.toFixed(4)),
        rateTimestamp: new Date().toISOString(),
        source: 'Identity (same currency)'
      };
    }

    const fetchFn = context.fetchImpl || globalThis.fetch;
    const apiKey = context.deps?.currencyApiKey ?? config.tools.currencyApiKey;

    const url = apiKey
      ? `https://v6.exchangerate-api.com/v6/${encodeURIComponent(apiKey)}/latest/${encodeURIComponent(from)}`
      : `https://open.er-api.com/v6/latest/${encodeURIComponent(from)}`;
    const source = apiKey ? 'ExchangeRate-API v6' : 'Open ExchangeRate-API (open.er-api.com)';

    const res = await fetchFn(url, { signal: context.signal });
    if (res.status === 401 || res.status === 403) {
      throw createToolError('PROVIDER_AUTH_ERROR', 'Currency API authentication failed.', { status: 502 });
    }
    if (res.status === 429) {
      throw createToolError('RATE_LIMITED', 'Currency API rate limit exceeded.', { status: 429 });
    }
    if (!res.ok) {
      throw createToolError('EXTERNAL_API_ERROR', `Currency API returned HTTP ${res.status}.`, { status: 502 });
    }

    const data = await res.json();
    if (!data || data.result === 'error') {
      const reason = data?.['error-type'] === 'unsupported-code'
        ? `Unsupported currency code "${from}".`
        : 'Currency API returned an error response.';
      throw createToolError('UNSUPPORTED_CURRENCY', reason, { status: 400 });
    }

    const rates = data.conversion_rates || data.rates;
    if (!rates || typeof rates !== 'object') {
      throw createToolError('MALFORMED_RESPONSE', 'Currency API returned an unexpected payload.', { status: 502 });
    }

    const rate = rates[to];
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
      throw createToolError('UNSUPPORTED_CURRENCY', `Target currency "${to}" is unavailable.`, { status: 400 });
    }

    return {
      amount,
      from,
      to,
      exchangeRate: rate,
      convertedAmount: Number((amount * rate).toFixed(4)),
      rateTimestamp: data.time_last_update_utc || null,
      source
    };
  }
};

export default currencyTool;
