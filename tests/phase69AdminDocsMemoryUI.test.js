import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isAdminUser,
  getSelectableTimezones,
  buildAnalyticsQueryParams,
  formatUsdCost,
  formatLatencyMs
} from '../src/utils/analyticsView.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

describe('Phase 6.9 — Analytics Admin Access, Filters & Honest Metric Formatting', () => {
  it('enforces strict admin role check for guests, normal users, and administrators', () => {
    assert.equal(isAdminUser(null), false);
    assert.equal(isAdminUser(undefined), false);
    assert.equal(isAdminUser({ id: 'u1', email: 'user@example.com' }), false);
    assert.equal(isAdminUser({ id: 'u2', email: 'user@example.com', role: 'user' }), false);
    assert.equal(isAdminUser({ id: 'a1', email: 'admin@example.com', role: 'admin' }), true);
    assert.equal(isAdminUser({ id: 'a2', email: 'admin@example.com', role: 'ADMIN' }), true);
  });

  it('builds consistent query strings for overview and CSV/JSON export with IANA timezone & provider filters', () => {
    const overviewQs = buildAnalyticsQueryParams({
      timeRange: '7days',
      timezone: 'Asia/Kolkata',
      provider: 'groq'
    });
    assert.ok(overviewQs.includes('timeRange=7days'));
    assert.ok(overviewQs.includes('timezone=Asia%2FKolkata'));
    assert.ok(overviewQs.includes('provider=groq'));
    assert.ok(!overviewQs.includes('startDate='));

    const customExportQs = buildAnalyticsQueryParams({
      format: 'csv',
      timeRange: 'custom',
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      timezone: 'UTC',
      provider: 'all'
    });
    assert.ok(customExportQs.includes('format=csv'));
    assert.ok(customExportQs.includes('timeRange=custom'));
    assert.ok(customExportQs.includes('startDate=2026-01-01'));
    assert.ok(customExportQs.includes('endDate=2026-01-31'));
    assert.ok(!customExportQs.includes('provider=all'));

    const tzs = getSelectableTimezones();
    assert.ok(tzs.includes('UTC'));
    assert.ok(tzs.includes('Asia/Kolkata'));
  });

  it('formats costs and latencies honestly without fabricating missing values', () => {
    assert.equal(formatUsdCost(null), 'Unavailable');
    assert.equal(formatUsdCost(undefined), 'Unavailable');
    assert.equal(formatUsdCost(0), '$0.0000');
    assert.equal(formatUsdCost(0.00004), '<$0.0001');
    assert.equal(formatUsdCost(0.12345), '$0.1235');

    assert.equal(formatLatencyMs(null), '—');
    assert.equal(formatLatencyMs(undefined), '—');
    assert.equal(formatLatencyMs(245), '245 ms');
    assert.equal(formatLatencyMs(1420), '1.42 s');
  });
});

describe('Phase 6.9 — Admin Gate, Document Library & Memory Management UI Contracts', () => {
  it('gates Analytics navigation and modal strictly to admins and renders accurate backend aggregations', () => {
    const headerSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'Header.jsx'), 'utf8');
    const appModalsSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'layout', 'AppModals.jsx'), 'utf8');
    const analyticsSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'AnalyticsDashboardModal.jsx'), 'utf8');

    assert.ok(headerSrc.includes('{isAdminUser(user) && ('), 'Header must hide Analytics button from non-admins');
    assert.ok(appModalsSrc.includes("cmd === '/analytics' && isAdminUser(auth.user)"), 'Global search /analytics must require admin');
    assert.ok(analyticsSrc.includes('const canAccessAdmin = Boolean(token && isAdminUser(user))'), 'Analytics modal must enforce admin check');
    assert.ok(analyticsSrc.includes('data?.accurate'), 'Analytics must render accurate MongoDB aggregation report');
    assert.ok(analyticsSrc.includes('/api/analytics/export?'), 'Analytics must use authenticated backend export endpoint');
    assert.ok(analyticsSrc.includes('isExporting'), 'Analytics export must guard against duplicate clicks');
    assert.ok(analyticsSrc.includes('new AbortController()'), 'Analytics filter changes must cancel stale requests');
    assert.ok(!analyticsSrc.includes('|| 420'), 'Analytics must not fabricate 420ms fallback latency');
  });

  it('integrates DocumentLibrary with Phase 3 APIs, ConfirmDialog, Toasts, search, and honest ingestion states', () => {
    const docSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'DocumentLibrary.jsx'), 'utf8');

    assert.ok(docSrc.includes("from '../api/client'"), 'DocumentLibrary must use centralized API client');
    assert.ok(docSrc.includes('requestConfirm('), 'Document deletion must require ConfirmDialog');
    assert.ok(docSrc.includes('showSuccess(') && docSrc.includes('showError('), 'DocumentLibrary must use centralized Toast feedback');
    assert.ok(docSrc.includes('docSearch'), 'DocumentLibrary must support searching/filtering documents');
    assert.ok(docSrc.includes("uploadedDoc?.status === 'indexed'"), 'DocumentLibrary must distinguish indexed vs processing/failed states');
  });

  it('integrates AIMemoryModal with Phase 3 APIs, ConfirmDialog, Toasts, search, and privacy/offline honesty', () => {
    const memSrc = fs.readFileSync(path.join(projectRoot, 'src', 'components', 'AIMemoryModal.jsx'), 'utf8');

    assert.ok(memSrc.includes('requestConfirm('), 'Memory delete & clear all must require ConfirmDialog');
    assert.ok(memSrc.includes('showSuccess('), 'Memory operations must show Toast feedback');
    assert.ok(memSrc.includes('memorySearch'), 'Memory modal must support searching/filtering memories');
    assert.ok(memSrc.includes('Database Unavailable'), 'Memory modal must display honest offline status');
  });
});
