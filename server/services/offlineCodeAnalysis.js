/**
 * Local Offline Heuristic Code Analyzer (Phase 2.8 — Separated & Explicitly Labelled)
 *
 * Strictly a local, non-AI structural heuristic fallback used ONLY when all
 * configured AI providers are unavailable during /api/chat/code-assistant.
 * Every output is explicitly labelled as Offline Code Analysis (Not AI-Generated).
 */

import { detectCodeLanguage } from './codeAnalysis.js';

export const OFFLINE_CODE_ANALYSIS_BANNER =
  '> ⚠️ **Offline Code Analysis (Local Heuristic — Not AI-Generated)**\n' +
  '> External AI providers were unavailable, so this output was generated locally using basic static pattern heuristics (loop nesting, assignment-in-condition, max=0 init). Code was NOT compiled or executed.\n\n';

export function detectLanguage(code, langInput) {
  const detected = detectCodeLanguage({ code, explicitLanguage: langInput || 'auto' });
  return detected.language === 'unknown' ? 'code' : detected.language;
}

export function getOfflineCodeAnalysis(code, language = 'auto', mode = 'full') {
  const safeCode = String(code || '');
  const detectedLang = detectLanguage(safeCode, language).toUpperCase();
  const lines = safeCode.split('\n');
  const lineCount = lines.length;

  const lower = safeCode.toLowerCase();
  const hasLoop = lower.includes('for') || lower.includes('while');
  const forMatches = (lower.match(/\bfor\b|\bwhile\b/g) || []).length;
  const hasNestedLoops =
    forMatches >= 2 && lower.includes('for') && safeCode.indexOf('for', safeCode.indexOf('for') + 1) !== -1;
  const hasRecursion = Boolean(lower.includes('return') && lower.match(/\b([a-zA-Z_0-9]+)\s*\(.*?\b\1\s*\(/));
  const hasHashMap =
    lower.includes('map') ||
    lower.includes('dict') ||
    lower.includes('hashmap') ||
    lower.includes('set') ||
    lower.includes('unordered_map');
  const hasBinarySearch =
    lower.includes('/ 2') || lower.includes('/2') || lower.includes('>> 1') || lower.includes('mid');

  const bugList = [];
  if (lower.includes('max = 0') || lower.includes('max_val = 0') || lower.includes('max_num = 0')) {
    bugList.push(
      '⚠️ **Initialization Bug**: Initializing max tracking variable to `0` will fail if input array contains negative numbers. Initialize with the first element or negative infinity instead.'
    );
  }
  if (safeCode.match(/\bif\s*\([^=]*=[^=][^)]*\)/)) {
    bugList.push(
      '⚠️ **Assignment in Condition**: Found single `=` inside `if` statement, which performs assignment rather than equality check (`==` or `===`).'
    );
  }
  if (hasNestedLoops && !hasHashMap) {
    bugList.push(
      '⚡ **Potential Performance Bottleneck**: Nested loops (quadratic time complexity) detected without hash map indexing.'
    );
  }
  if (bugList.length === 0) {
    bugList.push(
      '✅ No obvious pattern-matched bugs detected in basic offline inspection. Manual review or live AI analysis is recommended for deeper checks.'
    );
  }

  let timeComplexity = 'O(N)';
  let timeDetails = 'Estimated linear time complexity based on single-pass structure.';
  let spaceComplexity = 'O(1)';
  let spaceDetails = 'Estimated constant auxiliary space based on basic variable usage.';

  if (hasNestedLoops) {
    timeComplexity = 'O(N²)';
    timeDetails = 'Estimated quadratic time complexity due to nested iteration loops.';
  } else if (hasBinarySearch) {
    timeComplexity = 'O(log N)';
    timeDetails = 'Estimated logarithmic time complexity based on halving/binary-search pattern.';
  } else if (hasRecursion && !hasHashMap) {
    timeComplexity = 'O(2ⁿ)';
    timeDetails = 'Estimated exponential time complexity due to recursive self-calls without memoization.';
    spaceComplexity = 'O(N)';
    spaceDetails = 'Estimated linear call-stack space due to recursion.';
  }

  if (hasHashMap) {
    spaceComplexity = 'O(N)';
    spaceDetails = 'Estimated linear auxiliary space due to hash map / set usage.';
  }

  const explanation = `This snippet appears to be written in **${detectedLang}** (${lineCount} lines).
Basic structural inspection detected ${hasLoop ? (hasNestedLoops ? 'nested iteration loops' : 'a single iteration loop') : 'sequential evaluation'} and ${hasHashMap ? 'hash-based data structures' : 'primitive variable tracking'}.`;

  if (mode === 'explain') {
    return `${OFFLINE_CODE_ANALYSIS_BANNER}### 💡 Offline Code Explanation (${detectedLang})\n\n${explanation}`;
  }
  if (mode === 'bugs') {
    return `${OFFLINE_CODE_ANALYSIS_BANNER}### 🐛 Offline Bug Heuristic Check (${detectedLang})\n\n${bugList.join('\n\n')}`;
  }
  if (mode === 'optimize') {
    return `${OFFLINE_CODE_ANALYSIS_BANNER}### 🚀 Offline Optimization Notes (${detectedLang})\n\nBasic static heuristics cannot automatically rewrite your code with AI. Review the structural notes below:\n\n${bugList.join('\n\n')}`;
  }
  if (mode === 'complexity') {
    return `${OFFLINE_CODE_ANALYSIS_BANNER}### 📊 Offline Big-O Complexity Estimate (${detectedLang})

- **Estimated Time Complexity**: $\\mathcal{${timeComplexity}}$  
  *Heuristic Basis*: ${timeDetails}

- **Estimated Space Complexity**: $\\mathcal{${spaceComplexity}}$  
  *Heuristic Basis*: ${spaceDetails}`;
  }

  return `${OFFLINE_CODE_ANALYSIS_BANNER}### 💻 Offline Code Analysis Summary (${detectedLang})

---

#### 💡 Step 1: Structural Overview
${explanation}

---

#### 🐛 Step 2: Heuristic Bug Checks
${bugList.join('\n\n')}

---

#### 📊 Step 3: Estimated Big-O Complexity
- **Time Complexity**: $\\mathcal{${timeComplexity}}$  
  *Heuristic Basis*: ${timeDetails}
- **Space Complexity**: $\\mathcal{${spaceComplexity}}$  
  *Heuristic Basis*: ${spaceDetails}
`;
}

export default {
  OFFLINE_CODE_ANALYSIS_BANNER,
  detectLanguage,
  getOfflineCodeAnalysis
};
