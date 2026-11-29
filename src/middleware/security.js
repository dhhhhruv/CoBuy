// ============================================================================
// File: src/middleware/security.js
// Owner: Dhruv (Database & Auth)
// Purpose: Request-shape guards shared by every route.
//
// Viva Note: Express parses JSON bodies and query strings into whatever shape
// the client sends. Prisma is not vulnerable to NoSQL-style operators, but a
// payload such as {"email":{"$ne":null}} still reaches controllers as an object,
// where `.trim()` throws and the caller learns about internals. Rejecting
// non-scalar values up front means every controller sees only the types its
// contract describes, and injection-shaped keys never reach a query at all.
// ============================================================================

const { AppError } = require('./errorHandler');

// Ids are UUIDs, but tests and the seed data also use readable ids. Restricting
// to this alphabet keeps quotes, braces and operator objects out of params.
const IDENTIFIER_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Returns a description of the first value that is not a scalar, or null.
 * Arrays are allowed in the body (register takes roles: [...]) but not in the
 * query string or path, where they can only come from parameter pollution.
 */
function inspectValue(value, path, scope) {
  if (value === null || value === undefined) return null;

  const type = typeof value;
  if (type === 'string' || type === 'number' || type === 'boolean') return null;

  if (Array.isArray(value)) {
    if (scope !== 'body') return path;

    for (let index = 0; index < value.length; index += 1) {
      const problem = inspectValue(value[index], `${path}[${index}]`, scope);
      if (problem) return problem;
    }
    return null;
  }

  // Any remaining object (including {"$ne": null}) is never part of the contract.
  return path;
}

function rejectUnsafePayloads(req, res, next) {
  for (const scope of ['body', 'query', 'params']) {
    const source = req[scope];
    if (!isPlainObject(source)) continue;

    for (const [key, value] of Object.entries(source)) {
      const path = `${scope}.${key}`;

      // NoSQL operator / prototype-pollution shaped keys.
      if (key.startsWith('$') || key.includes('.') || key === '__proto__' || key === 'constructor') {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_INPUT', message: `Unexpected key in ${scope}: ${key}` },
          timestamp: new Date().toISOString()
        });
      }

      const problem = inspectValue(value, path, scope);
      if (problem) {
        return res.status(400).json({
          success: false,
          error: {
            code: 'INVALID_INPUT',
            message: `${problem} must be a single value, not an object or list`
          },
          timestamp: new Date().toISOString()
        });
      }
    }
  }

  return next();
}

/** Route guard: every named param must look like an id, not an injected fragment. */
function validatePathIds(...names) {
  return (req, res, next) => {
    for (const name of names) {
      const value = req.params[name];
      if (value !== undefined && !IDENTIFIER_PATTERN.test(String(value))) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_IDENTIFIER', message: `${name} is not a valid identifier` },
          timestamp: new Date().toISOString()
        });
      }
    }
    return next();
  };
}

/** Throws a 400 unless the value is a non-empty, bounded, single-line string. */
function readString(value, field, { required = true, maxLength = 255, minLength = 1 } = {}) {
  if (value === undefined || value === null) {
    if (!required) return undefined;
    throw new AppError(`${field} is required`, 400, 'VALIDATION_ERROR');
  }
  if (typeof value !== 'string') {
    throw new AppError(`${field} must be a string`, 400, 'VALIDATION_ERROR');
  }
  const trimmed = value.trim();
  if (trimmed.length < minLength) {
    throw new AppError(`${field} must be at least ${minLength} character(s)`, 400, 'VALIDATION_ERROR');
  }
  if (trimmed.length > maxLength) {
    throw new AppError(`${field} must be ${maxLength} characters or fewer`, 400, 'VALIDATION_ERROR');
  }
  return trimmed;
}

/** Throws a 400 unless the value is a string in the id alphabet. */
function readIdentifier(value, field) {
  if (typeof value !== 'string' || !IDENTIFIER_PATTERN.test(value.trim())) {
    throw new AppError(`${field} must be a valid identifier`, 400, 'INVALID_INPUT');
  }
  return value.trim();
}

/** Prevents browsers and shared proxies from caching authenticated API JSON. */
function noStoreApiResponses(req, res, next) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  return next();
}

module.exports = {
  IDENTIFIER_PATTERN,
  rejectUnsafePayloads,
  validatePathIds,
  noStoreApiResponses,
  readString,
  readIdentifier
};
