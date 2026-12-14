import { TOOL_SCOPES } from './permissions.js';
import { createToolError } from './executeTool.js';

/**
 * Phase 4.1: Safe Mathematical Expression Calculator Tool
 *
 * Uses a restricted tokenizer + recursive-descent parser (ZERO eval / new Function).
 * Enforces strict input length, token count, parenthesis depth, and finite output bounds.
 */

const MAX_EXPRESSION_LENGTH = 256;
const MAX_TOKENS = 128;
const MAX_NESTING_DEPTH = 16;

const ALLOWED_CONSTANTS = Object.freeze({
  pi: Math.PI,
  e: Math.E
});

const ALLOWED_FUNCTIONS = Object.freeze({
  sqrt: { minArgs: 1, maxArgs: 1, fn: (x) => Math.sqrt(x) },
  abs: { minArgs: 1, maxArgs: 1, fn: (x) => Math.abs(x) },
  round: { minArgs: 1, maxArgs: 1, fn: (x) => Math.round(x) },
  floor: { minArgs: 1, maxArgs: 1, fn: (x) => Math.floor(x) },
  ceil: { minArgs: 1, maxArgs: 1, fn: (x) => Math.ceil(x) },
  sin: { minArgs: 1, maxArgs: 1, fn: (x) => Math.sin(x) },
  cos: { minArgs: 1, maxArgs: 1, fn: (x) => Math.cos(x) },
  tan: { minArgs: 1, maxArgs: 1, fn: (x) => Math.tan(x) },
  log: { minArgs: 1, maxArgs: 1, fn: (x) => Math.log(x) },
  log10: { minArgs: 1, maxArgs: 1, fn: (x) => Math.log10(x) },
  pow: { minArgs: 2, maxArgs: 2, fn: (a, b) => Math.pow(a, b) },
  min: { minArgs: 2, maxArgs: 10, fn: (...xs) => Math.min(...xs) },
  max: { minArgs: 2, maxArgs: 10, fn: (...xs) => Math.max(...xs) }
});

function tokenizeExpression(expr) {
  const tokens = [];
  let i = 0;

  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Number literal (integer, decimal, or scientific notation like 1e5)
    if (/[0-9.]/.test(ch)) {
      let start = i;
      let hasDot = ch === '.';
      i += 1;
      while (i < expr.length && (/[0-9]/.test(expr[i]) || (!hasDot && expr[i] === '.'))) {
        if (expr[i] === '.') hasDot = true;
        i += 1;
      }
      if (i < expr.length && (expr[i] === 'e' || expr[i] === 'E')) {
        const expStart = i;
        i += 1;
        if (i < expr.length && (expr[i] === '+' || expr[i] === '-')) i += 1;
        const digitsStart = i;
        while (i < expr.length && /[0-9]/.test(expr[i])) i += 1;
        if (i === digitsStart) {
          i = expStart; // Not scientific notation; leave 'e' for next token
        }
      }
      const raw = expr.slice(start, i);
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        throw createToolError('INVALID_EXPRESSION', `Invalid numeric literal "${raw}".`);
      }
      tokens.push({ type: 'number', value });
    } else if (/[a-zA-Z]/.test(ch)) {
      let start = i;
      while (i < expr.length && /[a-zA-Z0-9]/.test(expr[i])) i += 1;
      const ident = expr.slice(start, i).toLowerCase();
      if (Object.prototype.hasOwnProperty.call(ALLOWED_CONSTANTS, ident)) {
        tokens.push({ type: 'number', value: ALLOWED_CONSTANTS[ident] });
      } else if (Object.prototype.hasOwnProperty.call(ALLOWED_FUNCTIONS, ident)) {
        tokens.push({ type: 'func', value: ident });
      } else {
        throw createToolError('INVALID_EXPRESSION', `Unsupported identifier "${ident}" in expression.`);
      }
    } else if ('+-*/%^(),'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i += 1;
    } else {
      throw createToolError('INVALID_EXPRESSION', `Disallowed character "${ch}" in expression.`);
    }

    if (tokens.length > MAX_TOKENS) {
      throw createToolError('EXPRESSION_TOO_COMPLEX', `Expression exceeds maximum complexity (${MAX_TOKENS} tokens).`);
    }
  }

  return tokens;
}

/**
 * Safely evaluates a mathematical expression string.
 * Grammar:
 *   expr       -> addSub
 *   addSub     -> mulDiv (('+' | '-') mulDiv)*
 *   mulDiv     -> power (('*' | '/' | '%') power)*
 *   power      -> unary ('^' power)?   (right-associative)
 *   unary      -> ('+' | '-') unary | primary
 *   primary    -> NUMBER | '(' expr ')' | FUNC '(' expr (',' expr)* ')'
 */
export function evaluateSafeMathExpression(rawExpression) {
  if (typeof rawExpression !== 'string' || !rawExpression.trim()) {
    throw createToolError('INVALID_EXPRESSION', 'Expression must be a non-empty string.');
  }
  const expression = rawExpression.trim();
  if (expression.length > MAX_EXPRESSION_LENGTH) {
    throw createToolError(
      'EXPRESSION_TOO_COMPLEX',
      `Expression exceeds maximum length of ${MAX_EXPRESSION_LENGTH} characters.`
    );
  }

  const tokens = tokenizeExpression(expression);
  if (tokens.length === 0) {
    throw createToolError('INVALID_EXPRESSION', 'Expression contains no mathematical tokens.');
  }

  let pos = 0;
  let depth = 0;

  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++];

  function parseAddSub() {
    let left = parseMulDiv();
    while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const right = parseMulDiv();
      left = op === '+' ? left + right : left - right;
    }
    return left;
  }

  function parseMulDiv() {
    let left = parsePower();
    while (
      peek()?.type === 'op' &&
      (peek().value === '*' || peek().value === '/' || peek().value === '%')
    ) {
      const op = consume().value;
      const right = parsePower();
      if ((op === '/' || op === '%') && right === 0) {
        throw createToolError('DIVISION_BY_ZERO', 'Division or modulo by zero is undefined.');
      }
      left = op === '*' ? left * right : op === '/' ? left / right : left % right;
    }
    return left;
  }

  function parsePower() {
    const base = parseUnary();
    if (peek()?.type === 'op' && peek().value === '^') {
      consume();
      const exponent = parsePower(); // right-associative
      if (Math.abs(exponent) > 1000) {
        throw createToolError('EXPRESSION_TOO_COMPLEX', 'Exponent magnitude exceeds safe limit (1000).');
      }
      const res = Math.pow(base, exponent);
      if (!Number.isFinite(res)) {
        throw createToolError('MATH_OVERFLOW', 'Result is not a finite number.');
      }
      return res;
    }
    return base;
  }

  function parseUnary() {
    if (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const val = parseUnary();
      return op === '-' ? -val : val;
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) {
      throw createToolError('INVALID_EXPRESSION', 'Unexpected end of mathematical expression.');
    }

    if (tok.type === 'number') {
      consume();
      return tok.value;
    }

    if (tok.type === 'op' && tok.value === '(') {
      depth += 1;
      if (depth > MAX_NESTING_DEPTH) {
        throw createToolError(
          'EXPRESSION_TOO_COMPLEX',
          `Expression exceeds maximum parenthesis depth (${MAX_NESTING_DEPTH}).`
        );
      }
      consume();
      const val = parseAddSub();
      if (peek()?.type !== 'op' || peek().value !== ')') {
        throw createToolError('INVALID_EXPRESSION', 'Unmatched opening parenthesis "(".');
      }
      consume();
      depth -= 1;
      return val;
    }

    if (tok.type === 'func') {
      const funcName = consume().value;
      const spec = ALLOWED_FUNCTIONS[funcName];
      if (peek()?.type !== 'op' || peek().value !== '(') {
        throw createToolError('INVALID_EXPRESSION', `Expected "(" after function "${funcName}".`);
      }
      depth += 1;
      if (depth > MAX_NESTING_DEPTH) {
        throw createToolError(
          'EXPRESSION_TOO_COMPLEX',
          `Expression exceeds maximum nesting depth (${MAX_NESTING_DEPTH}).`
        );
      }
      consume(); // '('
      const args = [];
      if (peek()?.type !== 'op' || peek().value !== ')') {
        args.push(parseAddSub());
        while (peek()?.type === 'op' && peek().value === ',') {
          consume();
          args.push(parseAddSub());
        }
      }
      if (peek()?.type !== 'op' || peek().value !== ')') {
        throw createToolError('INVALID_EXPRESSION', `Expected ")" closing function "${funcName}".`);
      }
      consume(); // ')'
      depth -= 1;

      if (args.length < spec.minArgs || args.length > spec.maxArgs) {
        throw createToolError(
          'INVALID_EXPRESSION',
          `Function "${funcName}" expects between ${spec.minArgs} and ${spec.maxArgs} argument(s).`
        );
      }
      const res = spec.fn(...args);
      if (!Number.isFinite(res)) {
        throw createToolError('MATH_DOMAIN_ERROR', `Function "${funcName}" produced a non-finite result.`);
      }
      return res;
    }

    throw createToolError('INVALID_EXPRESSION', `Unexpected token "${tok.value}".`);
  }

  const result = parseAddSub();
  if (pos < tokens.length) {
    throw createToolError('INVALID_EXPRESSION', `Unexpected trailing token "${tokens[pos].value}".`);
  }
  if (!Number.isFinite(result)) {
    throw createToolError('MATH_OVERFLOW', 'Expression evaluated to a non-finite number.');
  }

  // Round minor floating-point noise like 0.1 + 0.2 -> 0.3 while preserving precision
  const cleaned = Number(result.toPrecision(12));
  return cleaned;
}

export const calculatorTool = {
  name: 'calculate',
  category: 'math',
  description:
    'Safely evaluate a mathematical expression supporting arithmetic (+, -, *, /, %, ^), parentheses, constants (pi, e), and functions (sqrt, abs, round, floor, ceil, min, max, pow, sin, cos, tan, log, log10).',
  requiresAuth: false,
  timeout: 2000,
  permissionScope: TOOL_SCOPES.CALCULATOR_EXECUTE,
  inputSchema: {
    type: 'object',
    properties: {
      expression: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_EXPRESSION_LENGTH,
        description: 'Mathematical expression to evaluate (e.g. "(15 * 4) + sqrt(16)").'
      }
    },
    required: ['expression'],
    additionalProperties: false
  },
  async execute(args) {
    const result = evaluateSafeMathExpression(args.expression);
    return {
      expression: args.expression.trim(),
      result
    };
  }
};

export default calculatorTool;
