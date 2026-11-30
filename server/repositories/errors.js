export class DuplicateKeyError extends Error {
  constructor(field, message) {
    super(message || `Duplicate value for ${field || 'unique field'}.`);
    this.name = 'DuplicateKeyError';
    this.code = 'DUPLICATE_KEY';
    this.field = field || null;
    this.status = 409;
  }
}

export class RepositoryError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'RepositoryError';
    this.cause = cause;
    this.status = 500;
  }
}

/**
 * Translate MongoDB / Mongoose duplicate-key error (E11000) into a clean domain error.
 */
export function translateMongoError(err) {
  if (err && (err.code === 11000 || err.code === 11001)) {
    const keyPattern = err.keyPattern || {};
    const fields = Object.keys(keyPattern);
    let field = fields[0] || null;

    if (!field && typeof err.message === 'string') {
      const match = err.message.match(/index:\s*([a-zA-Z0-9_]+?)_1/);
      if (match) field = match[1];
    }

    if (field === 'email') {
      return new DuplicateKeyError('email', 'An account with this email already exists.');
    }
    if (field === 'username') {
      return new DuplicateKeyError('username', 'Username is already taken.');
    }
    return new DuplicateKeyError(field, `Duplicate value for ${field || 'unique field'}.`);
  }
  return err;
}
