/**
 * Phase 6.9: Pure frontend helpers for Admin-only Analytics Dashboard,
 * IANA timezone/date/provider filter serialization, and honest metric formatting.
 */

export function isAdminUser(user) {
  return Boolean(user && typeof user === 'object' && String(user.role || '').toLowerCase() === 'admin');
}

export function getDefaultTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function getSelectableTimezones() {
  const localTz = getDefaultTimezone();
  const base = [
    localTz,
    'UTC',
    'America/New_York',
    'America/Chicago',
    'America/Los_Angeles',
    'Europe/London',
    'Europe/Berlin',
    'Asia/Kolkata',
    'Asia/Tokyo',
    'Australia/Sydney'
  ];
  return Array.from(new Set(base.filter(Boolean)));
}

export function buildAnalyticsQueryParams({
  timeRange = '30days',
  startDate = '',
  endDate = '',
  timezone = 'UTC',
  provider = 'all',
  format = null
} = {}) {
  const params = new URLSearchParams();
  if (format) params.set('format', format);
  params.set('timeRange', timeRange || '30days');
  if (timezone && timezone.trim()) params.set('timezone', timezone.trim());
  if (timeRange === 'custom') {
    if (startDate) params.set('startDate', startDate);
    if (endDate) params.set('endDate', endDate);
  }
  if (provider && provider !== 'all') {
    params.set('provider', provider);
  }
  return params.toString();
}

export function formatUsdCost(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'Unavailable';
  if (value === 0) return '$0.0000';
  if (value < 0.0001) return '<$0.0001';
  return `$${value.toFixed(4)}`;
}

export function formatLatencyMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—';
  if (value >= 1000) return `${(value / 1000).toFixed(2)} s`;
  return `${Math.round(value)} ms`;
}
