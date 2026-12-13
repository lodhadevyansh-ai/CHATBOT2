function hasUnsafeOperatorKeys(value) {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasUnsafeOperatorKeys(item));
  }
  for (const key of Object.keys(value)) {
    if (key.startsWith('$') || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return true;
    }
    if (hasUnsafeOperatorKeys(value[key])) {
      return true;
    }
  }
  return false;
}

function validateObject(source, schema) {
  const errors = [];
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return ['Request payload must be a JSON object.'];
  }

  if (hasUnsafeOperatorKeys(source)) {
    return ['Request contains disallowed operator keys.'];
  }

  for (const [field, rules] of Object.entries(schema)) {
    const value = source[field];
    const isEmpty = value === undefined || value === null || (typeof value === 'string' && value.trim() === '');

    if (rules.required && isEmpty) {
      errors.push(rules.requiredMessage || `${field} is required.`);
      continue;
    }

    if (value === undefined || value === null) {
      continue;
    }

    if (rules.type === 'string') {
      if (typeof value !== 'string') {
        errors.push(`${field} must be a string.`);
        continue;
      }
      const checked = rules.trim ? value.trim() : value;
      if (rules.minLength !== undefined && checked.length < rules.minLength) {
        errors.push(rules.minLengthMessage || `${field} must be at least ${rules.minLength} characters long.`);
      }
      if (rules.maxLength !== undefined && checked.length > rules.maxLength) {
        errors.push(`${field} must not exceed ${rules.maxLength} characters.`);
      }
      if (rules.pattern && !rules.pattern.test(checked)) {
        errors.push(rules.patternMessage || `${field} format is invalid.`);
      }
      if (rules.enum && !rules.enum.includes(checked)) {
        errors.push(`${field} must be one of: ${rules.enum.join(', ')}.`);
      }
    } else if (rules.type === 'array') {
      if (!Array.isArray(value)) {
        errors.push(`${field} must be an array.`);
        continue;
      }
      if (rules.maxItems !== undefined && value.length > rules.maxItems) {
        errors.push(`${field} must not contain more than ${rules.maxItems} items.`);
      }
    } else if (rules.type === 'boolean') {
      if (typeof value !== 'boolean') {
        errors.push(`${field} must be a boolean.`);
      }
    } else if (rules.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        errors.push(`${field} must be a finite number.`);
        continue;
      }
      if (rules.min !== undefined && value < rules.min) {
        errors.push(`${field} must be at least ${rules.min}.`);
      }
      if (rules.max !== undefined && value > rules.max) {
        errors.push(`${field} must not exceed ${rules.max}.`);
      }
    } else if (rules.type === 'object') {
      if (typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`${field} must be an object.`);
      }
    }
  }

  return errors;
}

export function validateBody(schema) {
  return (req, res, next) => {
    const errors = validateObject(req.body, schema);
    if (errors.length > 0) {
      return res.status(400).json({ error: errors[0], details: errors });
    }
    return next();
  };
}

export function validateQuery(schema) {
  return (req, res, next) => {
    const errors = validateObject(req.query || {}, schema);
    if (errors.length > 0) {
      return res.status(400).json({ error: errors[0], details: errors });
    }
    return next();
  };
}
