import mongoose from 'mongoose';

/**
 * Phase 4.1: Tool Permission Scope Enforcement
 *
 * Aligns with the application's existing guest vs authenticated user model:
 * - Public read-only / deterministic compute tools are available to guests and users.
 * - Private user-data tools (`documents:read`) strictly require a verified server-side userId.
 * - Never trusts a `userId` supplied inside tool arguments.
 */

export const TOOL_SCOPES = Object.freeze({
  CALCULATOR_EXECUTE: 'calculator:execute',
  UTILITY_EXECUTE: 'utility:execute',
  WEATHER_READ: 'weather:read',
  WIKIPEDIA_READ: 'wikipedia:read',
  GITHUB_READ: 'github:read',
  CURRENCY_READ: 'currency:read',
  WEB_SEARCH_READ: 'web_search:read',
  DOCUMENTS_READ: 'documents:read'
});

const PUBLIC_TOOL_SCOPES = Object.freeze([
  TOOL_SCOPES.CALCULATOR_EXECUTE,
  TOOL_SCOPES.UTILITY_EXECUTE,
  TOOL_SCOPES.WEATHER_READ,
  TOOL_SCOPES.WIKIPEDIA_READ,
  TOOL_SCOPES.GITHUB_READ,
  TOOL_SCOPES.CURRENCY_READ,
  TOOL_SCOPES.WEB_SEARCH_READ
]);

const AUTHENTICATED_TOOL_SCOPES = Object.freeze([
  ...PUBLIC_TOOL_SCOPES,
  TOOL_SCOPES.DOCUMENTS_READ
]);

/**
 * Resolves the effective permission scopes from trusted server-side execution context.
 * @param {{ userId?: string | null, isGuest?: boolean, role?: string, grantedScopes?: string[] }} context
 * @returns {Set<string>}
 */
export function resolveContextScopes(context = {}) {
  const hasVerifiedUser =
    Boolean(context) &&
    !context.isGuest &&
    typeof context.userId === 'string' &&
    mongoose.Types.ObjectId.isValid(context.userId);

  const baseScopes = new Set(hasVerifiedUser ? AUTHENTICATED_TOOL_SCOPES : PUBLIC_TOOL_SCOPES);

  // If the caller explicitly restricts `grantedScopes` (allow-list), intersect with base scopes.
  // Never allow `grantedScopes` to escalate a guest into private scopes!
  if (Array.isArray(context?.grantedScopes)) {
    const allowed = new Set(context.grantedScopes.map((s) => String(s)));
    for (const scope of Array.from(baseScopes)) {
      if (!allowed.has(scope)) {
        baseScopes.delete(scope);
      }
    }
  }

  return baseScopes;
}

/**
 * Checks whether `context` is authorized to execute `tool`.
 * @param {Object} tool
 * @param {Object} context
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function checkToolPermission(tool, context = {}) {
  if (!tool || typeof tool.permissionScope !== 'string' || !tool.permissionScope.trim()) {
    return { allowed: false, reason: 'Tool is missing a valid permissionScope.' };
  }

  const hasVerifiedUser =
    Boolean(context) &&
    !context.isGuest &&
    typeof context.userId === 'string' &&
    mongoose.Types.ObjectId.isValid(context.userId);

  if (tool.requiresAuth && !hasVerifiedUser) {
    return {
      allowed: false,
      reason: `Authentication is required to use tool "${tool.name}".`
    };
  }

  const scopes = resolveContextScopes(context);
  if (!scopes.has(tool.permissionScope)) {
    return {
      allowed: false,
      reason: `Permission scope "${tool.permissionScope}" is not granted for this request.`
    };
  }

  return { allowed: true };
}
