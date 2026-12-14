import { config } from '../config/index.js';
import { TOOL_SCOPES } from './permissions.js';
import { createToolError } from './executeTool.js';

/**
 * Phase 4.1: Read-Only Official GitHub REST API Tool
 *
 * Supports:
 * - search_repos: Search public repositories
 * - get_repo: Fetch repository details
 * - list_issues: List repository issues (excluding PRs)
 * - get_issue: Fetch a single issue by number
 *
 * Strictly read-only. Uses optional GITHUB_TOKEN for higher rate limits and never
 * exposes the token in results, errors, or logs.
 */

const GITHUB_IDENT_PATTERN = '^[A-Za-z0-9._-]{1,100}$';
const MAX_BODY_CHARS = 1200;
const USER_AGENT = 'CHATBOT2-Assistant/1.0';

function truncateText(val, maxLen = MAX_BODY_CHARS) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, maxLen).trim()}...`;
}

async function githubFetchJson(url, { token, fetchFn, signal }) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetchFn(url, { headers, signal });

  if (res.status === 404) {
    throw createToolError('GITHUB_NOT_FOUND', 'Requested GitHub repository or issue was not found.', { status: 404 });
  }
  if (res.status === 401) {
    throw createToolError('PROVIDER_AUTH_ERROR', 'GitHub API authentication failed.', { status: 502 });
  }
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers?.get?.('x-ratelimit-remaining');
    const isRateLimit = res.status === 429 || remaining === '0';
    throw createToolError(
      isRateLimit ? 'RATE_LIMITED' : 'GITHUB_FORBIDDEN',
      isRateLimit
        ? 'GitHub API rate limit exceeded. Configure GITHUB_TOKEN or try again later.'
        : 'Access to the requested GitHub resource was forbidden.',
      { status: isRateLimit ? 429 : 403 }
    );
  }
  if (!res.ok) {
    throw createToolError('EXTERNAL_API_ERROR', `GitHub API returned HTTP ${res.status}.`, { status: 502 });
  }

  return res.json();
}

export const githubTool = {
  name: 'github_read',
  category: 'developer',
  description:
    'Read-only GitHub lookup: search public repositories, read repository details, list repository issues, or retrieve a specific issue.',
  requiresAuth: false,
  timeout: 8000,
  permissionScope: TOOL_SCOPES.GITHUB_READ,
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['search_repos', 'get_repo', 'list_issues', 'get_issue'],
        description: 'Read-only GitHub operation to perform.'
      },
      query: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: 'Search query (required for action="search_repos").'
      },
      owner: {
        type: 'string',
        pattern: GITHUB_IDENT_PATTERN,
        description: 'Repository owner/organization (required for get_repo, list_issues, get_issue).'
      },
      repo: {
        type: 'string',
        pattern: GITHUB_IDENT_PATTERN,
        description: 'Repository name (required for get_repo, list_issues, get_issue).'
      },
      issueNumber: {
        type: 'integer',
        minimum: 1,
        maximum: 10_000_000,
        description: 'Issue number (required for action="get_issue").'
      },
      state: {
        type: 'string',
        enum: ['open', 'closed', 'all'],
        default: 'open',
        description: 'Issue state filter for action="list_issues".'
      },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 10,
        default: 5,
        description: 'Maximum results to return (1-10).'
      }
    },
    required: ['action'],
    additionalProperties: false
  },
  async execute(args, context = {}) {
    const fetchFn = context.fetchImpl || globalThis.fetch;
    const token = context.deps?.githubToken ?? config.tools.githubToken;
    const limit = args.limit || 5;

    if (args.action === 'search_repos') {
      const q = typeof args.query === 'string' ? args.query.trim() : '';
      if (!q) {
        throw createToolError('INVALID_INPUT', 'Field "query" is required for action="search_repos".');
      }
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&per_page=${limit}&sort=stars&order=desc`;
      const data = await githubFetchJson(url, { token, fetchFn, signal: context.signal });
      const items = Array.isArray(data?.items) ? data.items : [];
      return {
        action: 'search_repos',
        query: q,
        totalCount: typeof data?.total_count === 'number' ? data.total_count : items.length,
        repositories: items.slice(0, limit).map((r) => ({
          fullName: r.full_name,
          description: truncateText(r.description || '', 300) || null,
          language: r.language || null,
          stars: r.stargazers_count ?? 0,
          forks: r.forks_count ?? 0,
          openIssues: r.open_issues_count ?? 0,
          url: r.html_url
        })),
        source: 'GitHub API'
      };
    }

    const owner = typeof args.owner === 'string' ? args.owner.trim() : '';
    const repo = typeof args.repo === 'string' ? args.repo.trim() : '';
    if (!owner || !repo) {
      throw createToolError(
        'INVALID_INPUT',
        `Fields "owner" and "repo" are required for action="${args.action}".`
      );
    }

    if (args.action === 'get_repo') {
      const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
      const r = await githubFetchJson(url, { token, fetchFn, signal: context.signal });
      if (!r || typeof r.full_name !== 'string') {
        throw createToolError('MALFORMED_RESPONSE', 'GitHub API returned an unexpected repository payload.', { status: 502 });
      }
      return {
        action: 'get_repo',
        repository: {
          fullName: r.full_name,
          description: truncateText(r.description || '', 400) || null,
          defaultBranch: r.default_branch || null,
          language: r.language || null,
          stars: r.stargazers_count ?? 0,
          forks: r.forks_count ?? 0,
          openIssues: r.open_issues_count ?? 0,
          license: r.license?.spdx_id || null,
          updatedAt: r.updated_at || null,
          url: r.html_url
        },
        source: 'GitHub API'
      };
    }

    if (args.action === 'list_issues') {
      const state = args.state || 'open';
      const url =
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues` +
        `?state=${encodeURIComponent(state)}&per_page=${Math.min(20, limit * 2)}`;
      const rows = await githubFetchJson(url, { token, fetchFn, signal: context.signal });
      if (!Array.isArray(rows)) {
        throw createToolError('MALFORMED_RESPONSE', 'GitHub API returned an unexpected issues list.', { status: 502 });
      }
      // Exclude pull requests (GitHub /issues endpoint includes PRs with a `pull_request` key)
      const issues = rows
        .filter((item) => item && !item.pull_request)
        .slice(0, limit)
        .map((item) => ({
          number: item.number,
          title: item.title,
          state: item.state,
          author: item.user?.login || null,
          labels: Array.isArray(item.labels) ? item.labels.map((l) => l.name).filter(Boolean) : [],
          comments: item.comments ?? 0,
          createdAt: item.created_at || null,
          url: item.html_url
        }));

      return {
        action: 'list_issues',
        repository: `${owner}/${repo}`,
        state,
        issues,
        source: 'GitHub API'
      };
    }

    if (args.action === 'get_issue') {
      if (!Number.isInteger(args.issueNumber) || args.issueNumber < 1) {
        throw createToolError('INVALID_INPUT', 'Field "issueNumber" is required for action="get_issue".');
      }
      const url =
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${args.issueNumber}`;
      const item = await githubFetchJson(url, { token, fetchFn, signal: context.signal });
      if (!item || typeof item.number !== 'number') {
        throw createToolError('MALFORMED_RESPONSE', 'GitHub API returned an unexpected issue payload.', { status: 502 });
      }
      return {
        action: 'get_issue',
        repository: `${owner}/${repo}`,
        issue: {
          number: item.number,
          title: item.title,
          state: item.state,
          author: item.user?.login || null,
          body: truncateText(item.body || '', MAX_BODY_CHARS),
          labels: Array.isArray(item.labels) ? item.labels.map((l) => l.name).filter(Boolean) : [],
          comments: item.comments ?? 0,
          createdAt: item.created_at || null,
          updatedAt: item.updated_at || null,
          url: item.html_url
        },
        source: 'GitHub API'
      };
    }

    throw createToolError('INVALID_INPUT', `Unsupported GitHub action "${args.action}".`);
  }
};

export default githubTool;
