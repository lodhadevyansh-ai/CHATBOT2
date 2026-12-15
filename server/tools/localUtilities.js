import crypto from 'crypto';
import { TOOL_SCOPES } from './permissions.js';
import { createToolError } from './executeTool.js';

/**
 * Phase 4.2: Genuine Local Utility Tools Registered in the Centralized Tool Registry
 *
 * Pure local deterministic utilities (zero external network calls, zero mock data):
 * - generate_uuid
 * - generate_hash
 * - base64_transform
 * - format_json
 * - convert_units
 * - calculate_bmi
 */

const MAX_TEXT_INPUT_LENGTH = 100_000;

// ============================================================================
// 1. UUID Generator
// ============================================================================
export const uuidTool = {
  name: 'generate_uuid',
  category: 'utility',
  description: 'Generate one or more cryptographically secure RFC 4122 UUID v4 identifiers.',
  requiresAuth: false,
  timeout: 1000,
  permissionScope: TOOL_SCOPES.UTILITY_EXECUTE,
  inputSchema: {
    type: 'object',
    properties: {
      count: {
        type: 'integer',
        minimum: 1,
        maximum: 20,
        default: 1,
        description: 'Number of UUID v4 values to generate (1-20).'
      }
    },
    additionalProperties: false
  },
  async execute(args) {
    const count = args.count || 1;
    const uuids = [];
    for (let i = 0; i < count; i++) {
      uuids.push(crypto.randomUUID());
    }
    return {
      version: 4,
      count,
      uuid: uuids[0],
      uuids
    };
  }
};

// ============================================================================
// 2. Cryptographic Hash Generator
// ============================================================================
const SUPPORTED_HASH_ALGORITHMS = Object.freeze(['sha256', 'sha384', 'sha512', 'sha1', 'md5']);

export const hashTool = {
  name: 'generate_hash',
  category: 'utility',
  description:
    'Compute a cryptographic hex digest for input text using Node.js crypto (supports sha256, sha384, sha512, sha1, md5).',
  requiresAuth: false,
  timeout: 2000,
  permissionScope: TOOL_SCOPES.UTILITY_EXECUTE,
  inputSchema: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_TEXT_INPUT_LENGTH,
        description: 'UTF-8 text to hash.'
      },
      algorithm: {
        type: 'string',
        enum: [...SUPPORTED_HASH_ALGORITHMS],
        default: 'sha256',
        description: 'Hash algorithm: sha256, sha384, sha512, sha1, or md5.'
      }
    },
    required: ['text'],
    additionalProperties: false
  },
  async execute(args) {
    const algorithm = args.algorithm || 'sha256';
    const digest = crypto.createHash(algorithm).update(args.text, 'utf8').digest('hex');
    return {
      algorithm,
      encoding: 'hex',
      inputLength: args.text.length,
      digest
    };
  }
};

// ============================================================================
// 3. Base64 Encoder / Decoder
// ============================================================================
const STRICT_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const base64Tool = {
  name: 'base64_transform',
  category: 'utility',
  description: 'Encode UTF-8 text to Base64 or strictly decode a valid Base64 string back to UTF-8 text.',
  requiresAuth: false,
  timeout: 2000,
  permissionScope: TOOL_SCOPES.UTILITY_EXECUTE,
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['encode', 'decode'],
        description: 'Operation to perform: "encode" or "decode".'
      },
      text: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_TEXT_INPUT_LENGTH,
        description: 'Text to encode or Base64 string to decode.'
      }
    },
    required: ['action', 'text'],
    additionalProperties: false
  },
  async execute(args) {
    if (args.action === 'encode') {
      const encoded = Buffer.from(args.text, 'utf8').toString('base64');
      return {
        action: 'encode',
        output: encoded
      };
    }

    const compact = args.text.replace(/\s+/g, '');
    if (compact.length === 0 || compact.length % 4 !== 0 || !STRICT_BASE64_REGEX.test(compact)) {
      throw createToolError('INVALID_BASE64', 'Input is not a valid Base64-encoded string.');
    }

    const decodedBuf = Buffer.from(compact, 'base64');
    // Verify canonical round-trip to catch corrupted non-canonical Base64 tails
    if (decodedBuf.toString('base64') !== compact) {
      throw createToolError('INVALID_BASE64', 'Input is not a valid Base64-encoded string.');
    }

    return {
      action: 'decode',
      output: decodedBuf.toString('utf8')
    };
  }
};

// ============================================================================
// 4. JSON Formatter & Validator
// ============================================================================
export const jsonFormatTool = {
  name: 'format_json',
  category: 'utility',
  description: 'Validate, pretty-print, or minify a JSON string and report syntax errors clearly.',
  requiresAuth: false,
  timeout: 2000,
  permissionScope: TOOL_SCOPES.UTILITY_EXECUTE,
  inputSchema: {
    type: 'object',
    properties: {
      json: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_TEXT_INPUT_LENGTH,
        description: 'Raw JSON string to validate or format.'
      },
      mode: {
        type: 'string',
        enum: ['format', 'minify', 'validate'],
        default: 'format',
        description: 'Output mode: "format" (pretty-printed), "minify", or "validate".'
      },
      indent: {
        type: 'integer',
        minimum: 0,
        maximum: 8,
        default: 2,
        description: 'Indentation spaces when mode="format" (0-8).'
      }
    },
    required: ['json'],
    additionalProperties: false
  },
  async execute(args) {
    let parsed;
    try {
      parsed = JSON.parse(args.json);
    } catch (err) {
      throw createToolError('INVALID_JSON', `Invalid JSON syntax: ${err.message}`);
    }

    const mode = args.mode || 'format';
    const indent = typeof args.indent === 'number' ? args.indent : 2;
    const topLevelType = Array.isArray(parsed) ? 'array' : parsed === null ? 'null' : typeof parsed;

    return {
      valid: true,
      mode,
      topLevelType,
      formatted: mode === 'minify' ? JSON.stringify(parsed) : JSON.stringify(parsed, null, indent)
    };
  }
};

// ============================================================================
// 5. Unit Converter (Length, Weight, Temperature)
// ============================================================================
const LENGTH_TO_METERS = Object.freeze({
  m: 1,
  km: 1000,
  cm: 0.01,
  mm: 0.001,
  mi: 1609.344,
  yd: 0.9144,
  ft: 0.3048,
  in: 0.0254
});

const WEIGHT_TO_KILOGRAMS = Object.freeze({
  kg: 1,
  g: 0.001,
  mg: 0.000001,
  lb: 0.45359237,
  oz: 0.028349523125
});

const TEMPERATURE_UNITS = new Set(['c', 'f', 'k']);

const UNIT_ALIASES = Object.freeze({
  meter: 'm', meters: 'm', metre: 'm', metres: 'm',
  kilometer: 'km', kilometers: 'km', kilometre: 'km', kilometres: 'km',
  centimeter: 'cm', centimeters: 'cm',
  millimeter: 'mm', millimeters: 'mm',
  mile: 'mi', miles: 'mi',
  yard: 'yd', yards: 'yd',
  foot: 'ft', feet: 'ft',
  inch: 'in', inches: 'in',
  kilogram: 'kg', kilograms: 'kg',
  gram: 'g', grams: 'g',
  milligram: 'mg', milligrams: 'mg',
  pound: 'lb', pounds: 'lb', lbs: 'lb',
  ounce: 'oz', ounces: 'oz',
  celsius: 'c', fahrenheit: 'f', kelvin: 'k'
});

function normalizeUnit(raw) {
  const key = String(raw || '').trim().toLowerCase();
  return UNIT_ALIASES[key] || key;
}

function getUnitCategory(unit) {
  if (Object.prototype.hasOwnProperty.call(LENGTH_TO_METERS, unit)) return 'length';
  if (Object.prototype.hasOwnProperty.call(WEIGHT_TO_KILOGRAMS, unit)) return 'weight';
  if (TEMPERATURE_UNITS.has(unit)) return 'temperature';
  return null;
}

function convertTemperature(value, from, to) {
  let celsius;
  if (from === 'c') celsius = value;
  else if (from === 'f') celsius = ((value - 32) * 5) / 9;
  else celsius = value - 273.15;

  if (to === 'c') return celsius;
  if (to === 'f') return (celsius * 9) / 5 + 32;
  return celsius + 273.15;
}

export const unitConverterTool = {
  name: 'convert_units',
  category: 'utility',
  description:
    'Convert numeric values between supported length (m, km, cm, mm, mi, yd, ft, in), weight (kg, g, mg, lb, oz), and temperature (c, f, k) units.',
  requiresAuth: false,
  timeout: 1000,
  permissionScope: TOOL_SCOPES.UTILITY_EXECUTE,
  inputSchema: {
    type: 'object',
    properties: {
      value: {
        type: 'number',
        minimum: -1_000_000_000_000,
        maximum: 1_000_000_000_000,
        description: 'Numeric value to convert.'
      },
      fromUnit: {
        type: 'string',
        minLength: 1,
        maxLength: 32,
        description: 'Source unit (e.g. "km", "lb", "c").'
      },
      toUnit: {
        type: 'string',
        minLength: 1,
        maxLength: 32,
        description: 'Target unit (e.g. "mi", "kg", "f").'
      }
    },
    required: ['value', 'fromUnit', 'toUnit'],
    additionalProperties: false
  },
  async execute(args) {
    const value = Number(args.value);
    if (!Number.isFinite(value)) {
      throw createToolError('INVALID_INPUT', 'Value must be a finite number.');
    }

    const from = normalizeUnit(args.fromUnit);
    const to = normalizeUnit(args.toUnit);
    const fromCat = getUnitCategory(from);
    const toCat = getUnitCategory(to);

    if (!fromCat) {
      throw createToolError('UNSUPPORTED_UNIT', `Unsupported source unit "${args.fromUnit}".`);
    }
    if (!toCat) {
      throw createToolError('UNSUPPORTED_UNIT', `Unsupported target unit "${args.toUnit}".`);
    }
    if (fromCat !== toCat) {
      throw createToolError(
        'INCOMPATIBLE_UNITS',
        `Cannot convert between ${fromCat} ("${from}") and ${toCat} ("${to}").`
      );
    }

    let converted;
    if (fromCat === 'length') {
      converted = (value * LENGTH_TO_METERS[from]) / LENGTH_TO_METERS[to];
    } else if (fromCat === 'weight') {
      converted = (value * WEIGHT_TO_KILOGRAMS[from]) / WEIGHT_TO_KILOGRAMS[to];
    } else {
      if (from === 'k' && value < 0) {
        throw createToolError('INVALID_INPUT', 'Kelvin temperature cannot be negative.');
      }
      converted = convertTemperature(value, from, to);
    }

    return {
      category: fromCat,
      inputValue: value,
      fromUnit: from,
      toUnit: to,
      convertedValue: Number(converted.toPrecision(10))
    };
  }
};

// ============================================================================
// 6. BMI Calculator
// ============================================================================
export const bmiTool = {
  name: 'calculate_bmi',
  category: 'utility',
  description:
    'Calculate Body Mass Index (BMI) from weight in kilograms and height in centimeters (or meters) with WHO category and medical disclaimer.',
  requiresAuth: false,
  timeout: 1000,
  permissionScope: TOOL_SCOPES.UTILITY_EXECUTE,
  inputSchema: {
    type: 'object',
    properties: {
      weightKg: {
        type: 'number',
        exclusiveMinimum: 0,
        maximum: 700,
        description: 'Weight in kilograms (e.g. 70).'
      },
      heightCm: {
        type: 'number',
        minimum: 30,
        maximum: 300,
        description: 'Height in centimeters (e.g. 175). Provide either heightCm or heightM.'
      },
      heightM: {
        type: 'number',
        minimum: 0.3,
        maximum: 3.0,
        description: 'Height in meters (e.g. 1.75). Provide either heightCm or heightM.'
      }
    },
    required: ['weightKg'],
    additionalProperties: false
  },
  async execute(args) {
    const weightKg = Number(args.weightKg);
    const heightM =
      typeof args.heightM === 'number'
        ? args.heightM
        : typeof args.heightCm === 'number'
          ? args.heightCm / 100
          : null;

    if (!Number.isFinite(weightKg) || weightKg <= 0) {
      throw createToolError('INVALID_INPUT', 'weightKg must be a positive finite number.');
    }
    if (!Number.isFinite(heightM) || heightM < 0.3 || heightM > 3.0) {
      throw createToolError(
        'INVALID_INPUT',
        'Provide a valid height via heightCm (30-300) or heightM (0.3-3.0).'
      );
    }

    const bmi = Number((weightKg / (heightM * heightM)).toFixed(1));
    if (!Number.isFinite(bmi)) {
      throw createToolError('INVALID_INPUT', 'BMI calculation produced a non-finite result.');
    }

    let category = 'Normal weight';
    if (bmi < 18.5) category = 'Underweight';
    else if (bmi >= 25 && bmi < 30) category = 'Overweight';
    else if (bmi >= 30) category = 'Obese';

    return {
      weightKg,
      heightM: Number(heightM.toFixed(3)),
      bmi,
      category,
      disclaimer:
        'BMI is a general population screening metric and does not directly measure body fat or diagnose health conditions.'
    };
  }
};

export const LOCAL_UTILITY_TOOLS = Object.freeze([
  uuidTool,
  hashTool,
  base64Tool,
  jsonFormatTool,
  unitConverterTool,
  bmiTool
]);
