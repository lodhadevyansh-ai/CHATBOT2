import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../api/client';
import { useToast } from '../hooks/useToast';
import { normalizeUiError } from '../utils/uiFeedback';
import {
  isAdminUser,
  getDefaultTimezone,
  getSelectableTimezones,
  buildAnalyticsQueryParams,
  formatUsdCost,
  formatLatencyMs
} from '../utils/analyticsView';
import { Modal } from './ui/Modal';
import { LoadingState, EmptyState, ErrorState } from './ui/StateDisplay';
import './AnalyticsDashboardModal.css';
import { TrashIcon } from './Icons';

const PROVIDER_COLORS = {
  gemini: '#3b82f6',
  openai: '#10b981',
  groq: '#f59e0b',
  openrouter: '#8b5cf6',
  tool: '#06b6d4'
};

export function AnalyticsDashboardModal({ isOpen, onClose, token, user = null }) {
  const { showSuccess, showError, requestConfirm } = useToast();
  const [activeTab, setActiveTab] = useState('overview');
  const [timeRange, setTimeRange] = useState('30days');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [timezone, setTimezone] = useState(() => getDefaultTimezone());
  const [providerFilter, setProviderFilter] = useState('all');
  const [loading, setLoading] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [error, setError] = useState(null);
  const [forbidden, setForbidden] = useState(false);
  const [data, setData] = useState(null);
  const abortRef = useRef(null);

  const canAccessAdmin = Boolean(token && isAdminUser(user));
  const timezones = getSelectableTimezones();

  const fetchAnalytics = useCallback(async () => {
    if (!canAccessAdmin) {
      setForbidden(true);
      setData(null);
      setLoading(false);
      return;
    }

    if (abortRef.current) {
      abortRef.current.abort();
    }
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);
    setForbidden(false);

    try {
      const qs = buildAnalyticsQueryParams({
        timeRange,
        startDate,
        endDate,
        timezone,
        provider: providerFilter
      });
      const json = await api.get(`/api/analytics/overview?${qs}`, {
        token,
        signal: controller.signal
      });
      if (controller.signal.aborted) return;
      if (json?.success && json?.data) {
        setData(json.data);
      } else {
        throw new Error(json?.error || 'Failed to parse analytics payload.');
      }
    } catch (err) {
      if (controller.signal.aborted || err?.name === 'AbortError' || err?.isAborted) return;
      if (err?.status === 401 || err?.status === 403) {
        setForbidden(true);
        setData(null);
      } else {
        setError(normalizeUiError(err, 'Could not retrieve analytics data.'));
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  }, [canAccessAdmin, token, timeRange, startDate, endDate, timezone, providerFilter]);

  useEffect(() => {
    if (!isOpen) return undefined;
    fetchAnalytics();
    return () => {
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
    };
  }, [isOpen, fetchAnalytics]);

  const handleExport = async (format = 'json') => {
    if (!canAccessAdmin || isExporting) return;
    setIsExporting(true);
    try {
      const qs = buildAnalyticsQueryParams({
        format,
        timeRange,
        startDate,
        endDate,
        timezone,
        provider: providerFilter
      });
      const { blob, filename } = await api.blob(`/api/analytics/export?${qs}`, { token });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename || `chatbot-analytics-${Date.now()}.${format === 'csv' ? 'csv' : 'json'}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      showSuccess(`Analytics exported as ${format.toUpperCase()}.`);
    } catch (err) {
      if (err?.status === 401 || err?.status === 403) {
        setForbidden(true);
      }
      const msg = normalizeUiError(err, 'Failed to export analytics.');
      if (msg) showError(msg);
    } finally {
      setIsExporting(false);
    }
  };

  const handleResetAnalytics = async () => {
    if (!canAccessAdmin) return;
    await requestConfirm({
      title: 'Reset Analytics Counters',
      description: 'Are you sure you want to reset analytics statistics? This action cannot be undone.',
      confirmLabel: 'Reset Analytics',
      destructive: true,
      onConfirm: async () => {
        const json = await api.post('/api/analytics/reset', undefined, { token });
        if (!json?.success) {
          throw new Error('Server did not confirm analytics reset.');
        }
        showSuccess('Analytics counters reset.');
        fetchAnalytics();
      }
    });
  };

  if (!isOpen) return null;

  const accurate = data?.accurate || null;
  const totals = accurate?.totals || {};
  const tokens = accurate?.tokens || {};
  const providers = Array.isArray(accurate?.providers) ? accurate.providers : [];
  const models = Array.isArray(accurate?.models) ? accurate.models : [];
  const daily = Array.isArray(accurate?.daily) ? accurate.daily : [];
  const userList = Array.isArray(data?.userList) ? data.userList : [];

  const maxProviderReqs = Math.max(...providers.map((p) => p.requests || 0), 1);
  const maxDailyReqs = Math.max(...daily.map((d) => d.requests || 0), 1);

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      labelledBy="analytics-modal-title"
      describedBy="analytics-modal-subtitle"
      overlayClassName="analytics-modal-backdrop"
      containerClassName="analytics-modal-container"
    >
      <div className="analytics-modal-header">
        <div className="header-title-block">
          <span className="phase-pill font-mono">Admin Only</span>
          <h2 id="analytics-modal-title">📊 Analytics Dashboard</h2>
          <p id="analytics-modal-subtitle" className="subtext">
            Event-based provider, model, token, latency &amp; estimated-cost analytics
          </p>
        </div>
        <div className="header-top-actions">
          {canAccessAdmin && (
            <button
              type="button"
              className={`refresh-btn ${loading ? 'spinning' : ''}`}
              onClick={fetchAnalytics}
              disabled={loading}
              title="Refresh Analytics Data"
            >
              🔄 <span className="btn-label">Refresh</span>
            </button>
          )}
          <button
            type="button"
            className="analytics-close-btn"
            onClick={onClose}
            title="Close Modal"
            aria-label="Close analytics dashboard"
          >
            ✕
          </button>
        </div>
      </div>

      {!canAccessAdmin || forbidden ? (
        <div className="analytics-modal-content">
          <ErrorState
            message="Administrator privileges are required to view or export analytics."
          />
        </div>
      ) : (
        <>
          <div className="analytics-controls-bar" style={{ flexWrap: 'wrap', gap: '8px' }}>
            <div className="tab-group" role="tablist" aria-label="Analytics sections">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'overview'}
                className={`tab-btn ${activeTab === 'overview' ? 'active' : ''}`}
                onClick={() => setActiveTab('overview')}
              >
                Overview &amp; Charts
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'models'}
                className={`tab-btn ${activeTab === 'models' ? 'active' : ''}`}
                onClick={() => setActiveTab('models')}
              >
                Models ({models.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'admin'}
                className={`tab-btn ${activeTab === 'admin' ? 'active' : ''}`}
                onClick={() => setActiveTab('admin')}
              >
                Admin ({userList.length})
              </button>
            </div>

            <div className="filter-actions" style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
              <select
                aria-label="Date range"
                value={timeRange}
                onChange={(e) => setTimeRange(e.target.value)}
                className="analytics-filter-select"
              >
                <option value="today">Today</option>
                <option value="7days">Last 7 Days</option>
                <option value="30days">Last 30 Days</option>
                <option value="all">All Time</option>
                <option value="custom">Custom Range</option>
              </select>

              {timeRange === 'custom' && (
                <>
                  <input
                    type="date"
                    aria-label="Start date"
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="analytics-filter-select"
                  />
                  <input
                    type="date"
                    aria-label="End date"
                    value={endDate}
                    onChange={(e) => setEndDate(e.target.value)}
                    className="analytics-filter-select"
                  />
                </>
              )}

              <select
                aria-label="Timezone"
                value={timezone}
                onChange={(e) => setTimezone(e.target.value)}
                className="analytics-filter-select"
              >
                {timezones.map((tz) => (
                  <option key={tz} value={tz}>{tz}</option>
                ))}
              </select>

              <select
                aria-label="Filter by provider"
                value={providerFilter}
                onChange={(e) => setProviderFilter(e.target.value)}
                className="analytics-filter-select"
              >
                <option value="all">All Providers</option>
                <option value="gemini">Gemini</option>
                <option value="openai">OpenAI</option>
                <option value="groq">Groq</option>
                <option value="openrouter">OpenRouter</option>
              </select>

              <button
                type="button"
                className="export-btn"
                disabled={isExporting || loading}
                onClick={() => handleExport('json')}
              >
                {isExporting ? '⏳ Exporting...' : '📥 Export JSON'}
              </button>
              <button
                type="button"
                className="export-btn"
                disabled={isExporting || loading}
                onClick={() => handleExport('csv')}
              >
                {isExporting ? '⏳ Exporting...' : '📊 Export CSV'}
              </button>
            </div>
          </div>

          <div className="analytics-modal-content">
            {loading && !data ? (
              <LoadingState message="Loading analytics report..." />
            ) : error ? (
              <ErrorState message={error} onRetry={fetchAnalytics} />
            ) : activeTab === 'overview' ? (
              <div className="overview-tab-content">
                <div className="kpi-grid">
                  <div className="kpi-card blue">
                    <div className="kpi-info">
                      <span className="kpi-label">Total Requests</span>
                      <h3 className="kpi-value">{(totals.totalRequests ?? 0).toLocaleString()}</h3>
                      <span className="kpi-subtag">
                        {(totals.successfulRequests ?? 0).toLocaleString()} OK · {(totals.failedRequests ?? 0).toLocaleString()} Failed
                      </span>
                    </div>
                  </div>

                  <div className="kpi-card purple">
                    <div className="kpi-info">
                      <span className="kpi-label">Tokens Consumed</span>
                      <h3 className="kpi-value">{(tokens.totalTokens ?? 0).toLocaleString()}</h3>
                      <span className="kpi-subtag">
                        In: {(tokens.promptTokens ?? 0).toLocaleString()} · Out: {(tokens.completionTokens ?? 0).toLocaleString()}
                      </span>
                    </div>
                  </div>

                  <div className="kpi-card green">
                    <div className="kpi-info">
                      <span className="kpi-label">Estimated Cost</span>
                      <h3 className="kpi-value">{formatUsdCost(tokens.estimatedCostUsd)}</h3>
                      <span className="kpi-subtag">
                        {tokens.unknownPricingRequests > 0
                          ? `${tokens.unknownPricingRequests} req(s) unpriced`
                          : 'Known model rates'}
                      </span>
                    </div>
                  </div>

                  <div className="kpi-card orange">
                    <div className="kpi-info">
                      <span className="kpi-label">Avg Latency</span>
                      <h3 className="kpi-value">{formatLatencyMs(totals.avgLatencyMs)}</h3>
                      <span className="kpi-subtag">
                        Auth users: {totals.uniqueAuthenticatedUsers ?? 0} · Guest sessions: {totals.uniqueGuestSessions ?? 0}
                      </span>
                    </div>
                  </div>
                </div>

                {providers.length === 0 && daily.length === 0 ? (
                  <EmptyState
                    icon="📉"
                    title="No analytics events in this range"
                    description="Try expanding the date range or clearing the provider filter."
                  />
                ) : (
                  <div className="charts-main-grid">
                    <div className="analytics-card chart-card" role="region" aria-label="Provider usage distribution">
                      <div className="card-header">
                        <h4>🤖 Provider Distribution</h4>
                        <span className="card-badge">{accurate?.timezone || timezone}</span>
                      </div>
                      {providers.length === 0 ? (
                        <EmptyState icon="🤖" title="No provider activity" />
                      ) : (
                        <div className="provider-bars-list" style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '10px' }}>
                          {providers.map((p) => {
                            const pct = Math.round(((p.requests || 0) / maxProviderReqs) * 100);
                            return (
                              <div key={p.provider} className="provider-bar-row">
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.84rem', marginBottom: '4px' }}>
                                  <strong>{p.provider}</strong>
                                  <span>
                                    {p.requests} req · {(p.totalTokens || 0).toLocaleString()} tok · {formatLatencyMs(p.avgLatencyMs)} · {formatUsdCost(p.estimatedCostUsd)}
                                  </span>
                                </div>
                                <div style={{ height: '8px', borderRadius: '6px', background: 'var(--bg-chip)', overflow: 'hidden' }}>
                                  <div
                                    style={{
                                      width: `${Math.max(pct, 2)}%`,
                                      height: '100%',
                                      background: PROVIDER_COLORS[p.provider] || 'var(--accent-primary)'
                                    }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    <div className="analytics-card chart-card" role="region" aria-label="Daily requests and tokens trend">
                      <div className="card-header">
                        <h4>📈 Daily Requests &amp; Tokens</h4>
                        <span className="card-badge">{daily.length} day(s)</span>
                      </div>
                      {daily.length === 0 ? (
                        <EmptyState icon="📅" title="No daily trend data" />
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '10px' }}>
                          {daily.slice(-14).map((d) => {
                            const pct = Math.round(((d.requests || 0) / maxDailyReqs) * 100);
                            return (
                              <div key={d.date} style={{ display: 'flex', alignItems: 'center', gap: '10px', fontSize: '0.8rem' }}>
                                <span style={{ width: '82px', flexShrink: 0 }}>{d.date}</span>
                                <div style={{ flex: 1, height: '8px', borderRadius: '6px', background: 'var(--bg-chip)', overflow: 'hidden' }}>
                                  <div style={{ width: `${Math.max(pct, 2)}%`, height: '100%', background: 'var(--accent-primary)' }} />
                                </div>
                                <span style={{ minWidth: '110px', textAlign: 'right' }}>
                                  {d.requests} req · {(d.tokens || 0).toLocaleString()} tok
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ) : activeTab === 'models' ? (
              <div className="analytics-card">
                {models.length === 0 ? (
                  <EmptyState icon="🧠" title="No model usage recorded in this period" />
                ) : (
                  <div className="md-table-wrapper">
                    <table className="md-table" aria-label="Model-wise usage breakdown">
                      <thead>
                        <tr>
                          <th>Model</th>
                          <th>Provider</th>
                          <th>Requests</th>
                          <th>Prompt Tok</th>
                          <th>Completion Tok</th>
                          <th>Est. Cost</th>
                        </tr>
                      </thead>
                      <tbody>
                        {models.map((m) => (
                          <tr key={`${m.provider}:${m.model}`}>
                            <td><code>{m.model}</code></td>
                            <td>{m.provider}</td>
                            <td>{m.requests} ({m.succeeded} ok / {m.failed} err)</td>
                            <td>{(m.promptTokens || 0).toLocaleString()}</td>
                            <td>{(m.completionTokens || 0).toLocaleString()}</td>
                            <td>{formatUsdCost(m.estimatedCostUsd)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ) : (
              <div className="analytics-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
                  <div>
                    <h3 style={{ margin: 0 }}>🛡️ Admin Controls</h3>
                    <p style={{ margin: '4px 0 0', fontSize: '0.84rem', opacity: 0.8 }}>
                      Registered accounts: {userList.length}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn-reset-analytics"
                    onClick={handleResetAnalytics}
                  >
                    <TrashIcon size={14} /> Reset Counters
                  </button>
                </div>
                {userList.length === 0 ? (
                  <EmptyState icon="👥" title="No registered users found" />
                ) : (
                  <div className="md-table-wrapper">
                    <table className="md-table" aria-label="Registered users">
                      <thead>
                        <tr>
                          <th>Username</th>
                          <th>Email</th>
                          <th>Joined</th>
                        </tr>
                      </thead>
                      <tbody>
                        {userList.map((u) => (
                          <tr key={u.id || u.email}>
                            <td>{u.username || u.name || 'User'}</td>
                            <td>{u.email || '—'}</td>
                            <td>{u.createdAt ? new Date(u.createdAt).toLocaleDateString() : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </Modal>
  );
}

export default AnalyticsDashboardModal;
