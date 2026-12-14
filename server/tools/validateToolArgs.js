import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const Ajv = require('ajv');

/**
 * Phase 4.1: Centralized JSON Schema Argument Validator (Ajv)
 *
 * Validates tool arguments against each tool's JSON Schema before execution.
 * Enforces `additionalProperties: false`, payload byte ceiling, and nesting depth limits.
 */

export const MAX_TOOL_ARGS_BYTES = 16 * 1024; // 16 KB max serialized args
export const MAX_TOOL_ARGS_DEPTH = 6;

const ajv = new Ajv({
  allErrors: true,
  coerceTypes: false,
  useDefaults: true,
  removeAdditional: false
});

const validatorCache = new WeakMap();

function checkPayloadComplexity(value, depth = 0) {
  if (depth > MAX_TOOL_ARGS_DEPTH) {
    return 'Tool arguments exceed maximum nesting depth.';
  }
  if (value === null || typeof value !== 'object') return null;

  if (Array.isArray(value)) {
    if (value.length > 100) {
      return 'Tool argument array exceeds maximum length of 100 items.';
    }
    for (const item of value) {
      const err = checkPayloadComplexity(item, depth + 1);
      if (err) return err;
    }
    return null;
  }

  const keys = Object.keys(value);
  if (keys.length > 50) {
    return 'Tool arguments contain too many properties.';
  }
  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return `Disallowed property name "${key}".`;
    }
    const err = checkPayloadComplexity(value[key], depth + 1);
    if (err) return err;
  }
  return null;
}

/**
 * Compiles and caches an Ajv validator for a tool's `inputSchema`.
 * Throws at registration time if the schema is invalid.
 */
export function compileToolSchema(schema) {
  if (!schema || typeof schema !== 'object' || schema.type !== 'object') {
    throw new Error('Tool inputSchema must be a JSON Schema object with type: "object".');
  }

  const cached = validatorCache.get(schema);
  if (cached) return cached;

  // Enforce strict additionalProperties: false at root if not explicitly set.
  const strictSchema =
    schema.additionalProperties === undefined
      ? { ...schema, additionalProperties: false }
      : schema;

  const validateFn = ajv.compile(strictSchema);
  validatorCache.set(schema, validateFn);
  return validateFn;
}

function formatAjvErrors(errors = []) {
  return errors.slice(0, 5).map((e) => {
    const path = e.dataPath ? e.dataPath.replace(/^\./, '') : 'arguments';
    if (e.keyword === 'additionalProperties' && e.params?.additionalProperty) {
      return `Unexpected property "${e.params.additionalProperty}".`;
    }
    return `${path}: ${e.message || 'invalid value'}`;
  });
}

/**
 * Validates `rawArgs` against a tool definition resolved from `registry` (or passed directly).
 *
 * @param {{ registry?: Object, toolName?: string, tool?: Object, args: unknown }} params
 * @returns {{ valid: boolean, args?: Object, error?: { code: string, message: string, details?: string[] } }}
 */
export function validateToolArgs({ registry = null, toolName = '', tool = null, args } = {}) {
  const resolvedTool = tool || (registry && toolName ? registry.get(toolName) : null);
  if (!resolvedTool) {
    return {
      valid: false,
      error: {
        code: 'UNKNOWN_TOOL',
        message: `Unknown tool "${toolName || ''}".`
      }
    };
  }

  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return {
      valid: false,
      error: {
        code: 'INVALID_TOOL_ARGS',
        message: 'Tool arguments must be a JSON object.'
      }
    };
  }

  // Enforce byte size ceiling
  let serialized = '';
  try {
    serialized = JSON.stringify(args);
  } catch {
    return {
      valid: false,
      error: {
        code: 'INVALID_TOOL_ARGS',
        message: 'Tool arguments must be valid JSON.'
      }
    };
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_TOOL_ARGS_BYTES) {
    return {
      valid: false,
      error: {
        code: 'INVALID_TOOL_ARGS',
        message: `Tool arguments exceed maximum payload size of ${MAX_TOOL_ARGS_BYTES} bytes.`
      }
    };
  }

  const complexityErr = checkPayloadComplexity(args);
  if (complexityErr) {
    return {
      valid: false,
      error: {
        code: 'INVALID_TOOL_ARGS',
        message: complexityErr
      }
    };
  }

  // Clone so Ajv `useDefaults` never mutates caller's object
  const clonedArgs = JSON.parse(serialized);
  const validate = compileToolSchema(resolvedTool.inputSchema);
  const ok = validate(clonedArgs);

  if (!ok) {
    const details = formatAjvErrors(validate.errors);
    return {
      valid: false,
      error: {
        code: 'INVALID_TOOL_ARGS',
        message: `Invalid arguments for tool "${resolvedTool.name}": ${details.join('; ')}`,
        details
      }
    };
  }

  return {
    valid: true,
    args: clonedArgs
  };
}
