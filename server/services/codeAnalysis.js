/**
 * Phase 5 (Stage 1): Coding Assistant — Syntax-Aware Language Detection,
 * Mode-Specific Structured Output Validation & Disabled Sandbox Boundary.
 */

export const SUPPORTED_CODE_LANGUAGES = Object.freeze([
  'cpp',
  'c',
  'java',
  'python',
  'javascript',
  'typescript',
  'html',
  'css',
  'sql',
  'go',
  'rust',
  'php',
  'csharp'
]);

const LANGUAGE_ALIASES = Object.freeze({
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  h: 'c',
  py: 'python',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  htm: 'html',
  rs: 'rust',
  golang: 'go',
  cs: 'csharp',
  'c#': 'csharp',
  mysql: 'sql',
  postgres: 'sql',
  postgresql: 'sql'
});

const EXTENSION_MAP = Object.freeze({
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.c': 'c',
  '.h': 'c',
  '.java': 'java',
  '.py': 'python',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.html': 'html',
  '.htm': 'html',
  '.css': 'css',
  '.sql': 'sql',
  '.go': 'go',
  '.rs': 'rust',
  '.php': 'php',
  '.cs': 'csharp'
});

const SYNTAX_RULES = Object.freeze({
  cpp: [
    { rx: /#include\s*<(?:iostream|vector|string|algorithm|map|unordered_map|bits\/stdc\+\+\.h)>/, weight: 5 },
    { rx: /\bstd::\w+/, weight: 4 },
    { rx: /\busing\s+namespace\s+std\s*;/, weight: 5 },
    { rx: /\b(?:cout|cin|cerr)\s*(?:<<|>>)/, weight: 4 },
    { rx: /\btemplate\s*<\s*typename\b/, weight: 4 }
  ],
  c: [
    { rx: /#include\s*<(?:stdio\.h|stdlib\.h|string\.h|stdint\.h|stdbool\.h)>/, weight: 5 },
    { rx: /\b(?:printf|scanf|malloc|calloc|free)\s*\(/, weight: 3 },
    { rx: /\bint\s+main\s*\(\s*(?:void|int\s+argc)/, weight: 3 }
  ],
  java: [
    { rx: /\bpublic\s+(?:final\s+)?class\s+\w+/, weight: 5 },
    { rx: /\bpublic\s+static\s+void\s+main\s*\(\s*String/, weight: 6 },
    { rx: /\bSystem\.out\.println\s*\(/, weight: 5 },
    { rx: /\bimport\s+java\.\w+/, weight: 5 }
  ],
  python: [
    { rx: /^\s*def\s+\w+\s*\([^)]*\)\s*(?:->\s*[^:]+)?:/m, weight: 5 },
    { rx: /^\s*from\s+[\w.]+\s+import\s+/m, weight: 4 },
    { rx: /\bif\s+__name__\s*==\s*['"]__main__['"]\s*:/, weight: 6 },
    { rx: /^\s*elif\s+.*:/m, weight: 4 },
    { rx: /\bprint\s*\(/, weight: 2 }
  ],
  typescript: [
    { rx: /\binterface\s+[A-Z]\w*\s*(?:extends\s+\w+\s*)?\{/, weight: 5 },
    { rx: /\btype\s+[A-Z]\w*\s*=/, weight: 4 },
    { rx: /:\s*(?:string|number|boolean|unknown|never|void|Record<|Array<)/, weight: 4 },
    { rx: /\bas\s+(?:const|string|number|unknown)\b/, weight: 3 }
  ],
  javascript: [
    { rx: /\b(?:const|let|var)\s+\w+\s*=/, weight: 2 },
    { rx: /\bconsole\.(?:log|error|warn)\s*\(/, weight: 3 },
    { rx: /\b(?:export\s+(?:default\s+)?function|module\.exports|require\s*\()/, weight: 4 },
    { rx: /=>\s*\{/, weight: 2 },
    { rx: /\basync\s+function\b/, weight: 3 }
  ],
  html: [
    { rx: /<!DOCTYPE\s+html>/i, weight: 6 },
    { rx: /<\/?(?:html|head|body|div|span|section|article|script|style)\b[^>]*>/i, weight: 4 }
  ],
  css: [
    { rx: /@(?:media|keyframes|import)\b/, weight: 4 },
    { rx: /[.#]?[\w-]+\s*\{\s*[\w-]+\s*:\s*[^;{}]+;/, weight: 4 }
  ],
  sql: [
    { rx: /\bSELECT\b[\s\S]+\bFROM\b/i, weight: 5 },
    { rx: /\b(?:CREATE\s+TABLE|ALTER\s+TABLE|INSERT\s+INTO|LEFT\s+JOIN|GROUP\s+BY)\b/i, weight: 5 }
  ],
  go: [
    { rx: /^\s*package\s+\w+/m, weight: 5 },
    { rx: /\bfunc\s+(?:\([^)]+\)\s*)?\w+\s*\(/, weight: 4 },
    { rx: /\bfmt\.(?:Println|Printf|Sprintf)\s*\(/, weight: 5 },
    { rx: /:=/, weight: 2 }
  ],
  rust: [
    { rx: /\bfn\s+\w+\s*(?:<[^>]+>)?\s*\([^)]*\)\s*(?:->\s*[^ {]+)?\s*\{/, weight: 5 },
    { rx: /\blet\s+mut\s+\w+/, weight: 5 },
    { rx: /\b(?:println!|vec!|match\s+\w+\s*\{|impl\s+\w+)/, weight: 5 }
  ],
  php: [
    { rx: /<\?php\b/, weight: 6 },
    { rx: /\$\w+\s*=/, weight: 3 },
    { rx: /\becho\s+['"$]/, weight: 3 }
  ],
  csharp: [
    { rx: /\busing\s+System(?:\.\w+)*\s*;/, weight: 5 },
    { rx: /\bnamespace\s+[\w.]+\s*\{/, weight: 4 },
    { rx: /\bConsole\.WriteLine\s*\(/, weight: 5 }
  ]
});

export const SUPPORTED_CODE_MODES = Object.freeze(['full', 'explain', 'bugs', 'optimize', 'complexity']);

export function normalizeCodeLanguage(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (!key || key === 'auto') return null;
  if (SUPPORTED_CODE_LANGUAGES.includes(key)) return key;
  return LANGUAGE_ALIASES[key] || null;
}

/**
 * Syntax-aware language detection with explicit override, fenced-block hint,
 * filename extension, and weighted syntax scoring.
 */
export function detectCodeLanguage({ code = '', explicitLanguage = 'auto', filename = '' } = {}) {
  const explicit = normalizeCodeLanguage(explicitLanguage);
  if (explicit) {
    return { language: explicit, confidence: 1, uncertain: false, source: 'explicit' };
  }

  const text = String(code || '');

  // 1. Fenced code block hint: ```python
  const fenceMatch = text.match(/```([a-zA-Z0-9+#._-]{1,20})\s*\r?\n/);
  if (fenceMatch) {
    const hinted = normalizeCodeLanguage(fenceMatch[1]);
    if (hinted) {
      return { language: hinted, confidence: 0.95, uncertain: false, source: 'fenced_hint' };
    }
  }

  // 2. Filename extension hint
  if (typeof filename === 'string' && filename.trim()) {
    const extMatch = filename.trim().toLowerCase().match(/(\.[a-z0-9]+)$/);
    if (extMatch && EXTENSION_MAP[extMatch[1]]) {
      return { language: EXTENSION_MAP[extMatch[1]], confidence: 0.9, uncertain: false, source: 'extension' };
    }
  }

  // 3. Weighted syntax pattern scoring
  const scores = [];
  for (const [lang, rules] of Object.entries(SYNTAX_RULES)) {
    let score = 0;
    for (const rule of rules) {
      if (rule.rx.test(text)) score += rule.weight;
    }
    if (score > 0) scores.push({ lang, score });
  }

  scores.sort((a, b) => b.score - a.score);
  if (scores.length === 0) {
    return { language: 'unknown', confidence: 0, uncertain: true, source: 'none' };
  }

  const top = scores[0];
  const second = scores[1] || { score: 0 };
  const margin = top.score - second.score;
  const confidence = Math.min(0.95, Number(((top.score / (top.score + second.score + 3)) * 1.05).toFixed(2)));
  const uncertain = top.score < 4 || (second.score > 0 && margin <= 1);

  return {
    language: top.lang,
    confidence,
    uncertain,
    source: 'syntax'
  };
}

/**
 * Builds mode-specific JSON schema instructions for the AI provider.
 */
export function buildStructuredCodePrompt(mode = 'full', language = 'auto') {
  const safeMode = SUPPORTED_CODE_MODES.includes(mode) ? mode : 'full';
  const langLabel = language && language !== 'auto' && language !== 'unknown' ? language : 'the detected language';

  const schemaByMode = {
    explain: '{"mode":"explain","language":"string","summary":"string","steps":["string"],"inputsOutputs":"string"}',
    bugs: '{"mode":"bugs","language":"string","summary":"string","issues":[{"severity":"high|medium|low","location":"string","problem":"string","suggestion":"string"}],"correctedCode":"string"}',
    optimize: '{"mode":"optimize","language":"string","summary":"string","improvements":["string"],"optimizedCode":"string","complexity":{"time":"string","space":"string"}}',
    complexity: '{"mode":"complexity","language":"string","summary":"string","complexity":{"time":"string","space":"string","worstCase":"string","averageCase":"string","bestCase":"string"},"justification":"string"}',
    full: '{"mode":"full","language":"string","summary":"string","steps":["string"],"issues":[{"severity":"high|medium|low","location":"string","problem":"string","suggestion":"string"}],"optimizedCode":"string","complexity":{"time":"string","space":"string"}}'
  };

  return [
    `You are an expert software engineer performing a "${safeMode}" analysis on ${langLabel} code.`,
    `Respond ONLY with a valid JSON object matching this schema: ${schemaByMode[safeMode]}`,
    'Do not include markdown outside the JSON object. Never claim that you executed or compiled the code.'
  ].join('\n');
}

function extractJsonFromText(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Validates and normalizes structured JSON output from an AI provider per mode.
 */
export function validateStructuredCodeResponse(rawText, { mode = 'full', detectedLanguage = 'unknown' } = {}) {
  const safeMode = SUPPORTED_CODE_MODES.includes(mode) ? mode : 'full';
  const parsed = extractJsonFromText(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, error: 'Response was not valid JSON.' };
  }

  const summary = typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : '';
  if (!summary) {
    return { valid: false, error: 'Structured response is missing required "summary" field.' };
  }

  const normalizedLang = normalizeCodeLanguage(parsed.language) || detectedLanguage || 'unknown';
  const base = {
    mode: safeMode,
    language: normalizedLang,
    summary
  };

  if (safeMode === 'explain') {
    const steps = Array.isArray(parsed.steps)
      ? parsed.steps.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
      : [];
    return {
      valid: true,
      data: {
        ...base,
        steps,
        inputsOutputs: typeof parsed.inputsOutputs === 'string' ? parsed.inputsOutputs.trim() : ''
      }
    };
  }

  if (safeMode === 'bugs') {
    const issues = Array.isArray(parsed.issues)
      ? parsed.issues
          .filter((i) => i && typeof i === 'object' && typeof i.problem === 'string')
          .map((i) => ({
            severity: ['high', 'medium', 'low'].includes(String(i.severity || '').toLowerCase())
              ? String(i.severity).toLowerCase()
              : 'medium',
            location: typeof i.location === 'string' ? i.location.trim() : 'General',
            problem: i.problem.trim(),
            suggestion: typeof i.suggestion === 'string' ? i.suggestion.trim() : ''
          }))
      : [];
    return {
      valid: true,
      data: {
        ...base,
        issues,
        correctedCode: typeof parsed.correctedCode === 'string' ? parsed.correctedCode : ''
      }
    };
  }

  if (safeMode === 'optimize') {
    const improvements = Array.isArray(parsed.improvements)
      ? parsed.improvements.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim())
      : [];
    return {
      valid: true,
      data: {
        ...base,
        improvements,
        optimizedCode: typeof parsed.optimizedCode === 'string' ? parsed.optimizedCode : '',
        complexity: parsed.complexity && typeof parsed.complexity === 'object'
          ? {
              time: String(parsed.complexity.time || ''),
              space: String(parsed.complexity.space || '')
            }
          : null
      }
    };
  }

  if (safeMode === 'complexity') {
    const c = parsed.complexity && typeof parsed.complexity === 'object' ? parsed.complexity : null;
    if (!c || (!c.time && !c.space)) {
      return { valid: false, error: 'Complexity mode requires complexity.time and complexity.space.' };
    }
    return {
      valid: true,
      data: {
        ...base,
        complexity: {
          time: String(c.time || ''),
          space: String(c.space || ''),
          worstCase: String(c.worstCase || ''),
          averageCase: String(c.averageCase || ''),
          bestCase: String(c.bestCase || '')
        },
        justification: typeof parsed.justification === 'string' ? parsed.justification.trim() : ''
      }
    };
  }

  // full mode
  return {
    valid: true,
    data: {
      ...base,
      steps: Array.isArray(parsed.steps) ? parsed.steps.filter((s) => typeof s === 'string').map((s) => s.trim()) : [],
      issues: Array.isArray(parsed.issues)
        ? parsed.issues
            .filter((i) => i && typeof i === 'object' && typeof i.problem === 'string')
            .map((i) => ({
              severity: ['high', 'medium', 'low'].includes(String(i.severity || '').toLowerCase())
                ? String(i.severity).toLowerCase()
                : 'medium',
              location: typeof i.location === 'string' ? i.location.trim() : 'General',
              problem: i.problem.trim(),
              suggestion: typeof i.suggestion === 'string' ? i.suggestion.trim() : ''
            }))
        : [],
      optimizedCode: typeof parsed.optimizedCode === 'string' ? parsed.optimizedCode : '',
      complexity: parsed.complexity && typeof parsed.complexity === 'object'
        ? {
            time: String(parsed.complexity.time || ''),
            space: String(parsed.complexity.space || '')
          }
        : null
    }
  };
}

/**
 * Formats validated structured code analysis into readable Markdown for backward compatibility.
 */
export function formatStructuredCodeAsMarkdown(structured) {
  if (!structured || typeof structured !== 'object') return '';
  const parts = [`### Summary (${structured.language})\n${structured.summary}`];

  if (Array.isArray(structured.steps) && structured.steps.length > 0) {
    parts.push(`### Breakdown\n${structured.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`);
  }
  if (structured.inputsOutputs) {
    parts.push(`### Inputs & Outputs\n${structured.inputsOutputs}`);
  }
  if (Array.isArray(structured.issues) && structured.issues.length > 0) {
    parts.push(
      `### Issues Found\n${structured.issues
        .map((it) => `- **[${it.severity.toUpperCase()}] ${it.location}**: ${it.problem}${it.suggestion ? ` — *Fix:* ${it.suggestion}` : ''}`)
        .join('\n')}`
    );
  }
  if (Array.isArray(structured.improvements) && structured.improvements.length > 0) {
    parts.push(`### Improvements\n${structured.improvements.map((s) => `- ${s}`).join('\n')}`);
  }
  if (structured.correctedCode) {
    parts.push(`### Corrected Code\n\`\`\`${structured.language !== 'unknown' ? structured.language : ''}\n${structured.correctedCode}\n\`\`\``);
  }
  if (structured.optimizedCode) {
    parts.push(`### Optimized Code\n\`\`\`${structured.language !== 'unknown' ? structured.language : ''}\n${structured.optimizedCode}\n\`\`\``);
  }
  if (structured.complexity && (structured.complexity.time || structured.complexity.space)) {
    const c = structured.complexity;
    parts.push(
      `### Complexity\n- **Time**: ${c.time || 'N/A'}\n- **Space**: ${c.space || 'N/A'}` +
        (structured.justification ? `\n\n${structured.justification}` : '')
    );
  }
  return parts.join('\n\n');
}

/**
 * Optional P3 Sandboxed Code Execution boundary — intentionally disabled unless an
 * isolated Docker/WASM runner is provisioned. Never executes user code in-process.
 */
export function getCodeExecutionStatus() {
  return Object.freeze({
    enabled: false,
    runner: null,
    message: 'Sandboxed code execution is disabled (no isolated Docker/WASM runner configured).'
  });
}
