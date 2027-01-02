'use strict';

const crypto = require('node:crypto');

const isProduction = process.env.NODE_ENV === 'production';
const configuredJwtSecret = String(process.env.JWT_SECRET || '').trim();
const looksLikePlaceholder = (value) => /^(?:replace|change|your|example|placeholder)/i.test(value);

if (isProduction && (configuredJwtSecret.length < 32 || looksLikePlaceholder(configuredJwtSecret))) {
  throw new Error(
    'JWT_SECRET is required in production and must be a non-placeholder value of at least 32 characters. Configure it in the Render service environment before starting the backend.'
  );
}

// A per-process random key keeps local development usable without shipping a
// reusable secret in source. Production always requires an operator-managed key.
const JWT_SECRET = configuredJwtSecret || crypto.randomBytes(32).toString('base64url');

function resolveAuthSecret(environmentVariable) {
  const configured = String(process.env[environmentVariable] || '').trim();
  if (isProduction && configured && (configured.length < 32 || looksLikePlaceholder(configured))) {
    throw new Error(`${environmentVariable} must be a non-placeholder value of at least 32 characters when configured.`);
  }
  return configured || JWT_SECRET;
}

module.exports = {
  JWT_SECRET,
  CONNECTOR_JWT_SECRET: resolveAuthSecret('CONNECTOR_JWT_SECRET'),
  ADMIN_JWT_SECRET: resolveAuthSecret('ADMIN_JWT_SECRET'),
};
