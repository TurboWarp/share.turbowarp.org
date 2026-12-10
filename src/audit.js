const nodeCrypto = require('node:crypto');
const db = require('./db');

const REDACTED_HEADERS = new Set(['cookie', 'authorization', 'proxy-authorization']);
const HASHED_HEADERS = new Set(['x-ownership-token']);

const hashSecret = (value) => `sha256:${nodeCrypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16)}`;

/**
 * @param {import('express').Request} req
 * @returns {Record<string, string|string[]>}
 */
const getLoggableHeaders = (req) => {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (REDACTED_HEADERS.has(name)) {
      headers[name] = '[redacted]';
    } else if (HASHED_HEADERS.has(name)) {
      headers[name] = Array.isArray(value) ? value.map(hashSecret) : hashSecret(value);
    } else {
      headers[name] = value;
    }
  }
  return headers;
};

/**
 * @param {import('express').Request} req
 * @returns {string|null}
 */
const getClientIP = (req) => {
  const forwardedFor = req.get('x-forwarded-for');
  if (forwardedFor) {
    const forwarded = forwardedFor.split(',').map((i) => i.trim()).filter((i) => i);
    if (forwarded.length) {
      return forwarded[forwarded.length - 1];
    }
  }
  return req.socket.remoteAddress || null;
};

/**
 * @param {import('express').Request} req
 * @param {string} action
 * @param {string|null} projectId
 * @param {Record<string, unknown>} [details]
 */
const logOperation = (req, action, projectId, details = {}) => {
  try {
    db.insertAuditLog({
      createdAt: Date.now(),
      action,
      projectId,
      ip: getClientIP(req),
      userAgent: req.get('user-agent') || null,
      headers: getLoggableHeaders(req),
      details
    });
  } catch (error) {
    console.error('audit log error', error);
  }
};

module.exports = {
  logOperation
};
