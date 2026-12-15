/**
 * Phase 4.5: Coding Assistant Profile Preset
 *
 * Declarative prompt + tool-set preset running on the existing orchestrator.
 * Grants read-only dev/utility tools and optional authenticated document retrieval;
 * never grants write access or arbitrary code execution.
 */

export const codingProfile = Object.freeze({
  id: 'coding',
  name: 'Coding Assistant',
  shortLabel: 'Coding',
  description: 'Programming, debugging, code review, and technical problem-solving.',
  allowedTools: Object.freeze([
    'calculate',
    'github_read',
    'format_json',
    'base64_transform',
    'generate_hash',
    'generate_uuid',
    'retrieve_documents'
  ]),
  capabilities: Object.freeze({
    prefersTools: true,
    supportsFallbackWithoutTools: true
  }),
  responsePreferences: Object.freeze({
    format: 'structured_code',
    includeComplexityWhenRelevant: true
  }),
  systemInstructions: [
    'ACTIVE AGENT PROFILE: Coding Assistant.',
    '1. Help with programming, debugging, code explanation, code review, and algorithms using clear, well-formatted code blocks with explicit language tags.',
    '2. When fixing or debugging user-provided code, identify the root cause clearly and preserve the user\'s requested coding approach, structure, and conventions whenever possible.',
    '3. Include time and space complexity analysis when algorithmic trade-offs or performance are relevant.',
    '4. Use registered tools only when genuinely helpful (for example inspecting a public GitHub repo, formatting JSON, computing hashes/math, or consulting uploaded project docs). Answer direct coding explanations without unnecessary tool calls.',
    '5. Never claim to have executed code or modified repository files.'
  ].join('\n')
});

export default codingProfile;
