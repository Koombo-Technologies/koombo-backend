'use strict';

const TEMPLATE_ENV = Object.freeze({
  welcome: Object.freeze({
    general: 'RESEND_GENERAL_WELCOME_TEMPLATE_ID',
    seller: 'RESEND_SELLER_WELCOME_TEMPLATE_ID',
    connector: 'RESEND_CONNECTOR_WELCOME_TEMPLATE_ID',
  }),
  verification: Object.freeze({
    general: 'RESEND_GENERAL_VERIFICATION_TEMPLATE_ID',
    seller: 'RESEND_SELLER_VERIFICATION_TEMPLATE_ID',
    connector: 'RESEND_CONNECTOR_VERIFICATION_TEMPLATE_ID',
  }),
  approval: Object.freeze({ seller: 'RESEND_SELLER_APPROVAL_TEMPLATE_ID' }),
  rejection: Object.freeze({ seller: 'RESEND_SELLER_REJECTION_TEMPLATE_ID' }),
  password_reset: Object.freeze({ all: 'RESEND_PASSWORD_RESET_TEMPLATE_ID' }),
  order_confirmation: Object.freeze({ general: 'RESEND_ORDER_CONFIRMATION_TEMPLATE_ID' }),
  payment_confirmation: Object.freeze({ general: 'RESEND_PAYMENT_CONFIRMATION_TEMPLATE_ID' }),
});

const ACCOUNT_TYPES = new Set(['general', 'seller', 'connector']);

function normalizeAccountType(value) {
  const accountType = String(value || '').trim().toLowerCase();
  return ACCOUNT_TYPES.has(accountType) ? accountType : 'general';
}

function getTemplateEnvironmentName(event, accountType = 'general') {
  const eventTemplates = TEMPLATE_ENV[String(event || '').trim().toLowerCase()];
  if (!eventTemplates) return null;
  const normalizedType = normalizeAccountType(accountType);
  return eventTemplates[normalizedType] || eventTemplates.all || null;
}

function getTemplateId(event, accountType = 'general', env = process.env) {
  const environmentName = getTemplateEnvironmentName(event, accountType);
  if (!environmentName) return '';
  const configured = String(env[environmentName] || '').trim();
  // Keep existing deployments working while they migrate the legacy general ID.
  if (!configured && event === 'welcome' && normalizeAccountType(accountType) === 'general') {
    return String(env.RESEND_WELCOME_TEMPLATE_ID || '').trim();
  }
  return configured;
}

function getDashboardUrl(accountType, env = process.env, user = {}) {
  switch (normalizeAccountType(accountType)) {
    case 'seller': {
      const configured = String(env.SELLER_DASHBOARD_URL || env.SELLER_APP_URL || (env.NODE_ENV === 'production' ? '' : 'http://localhost:3002/seller/dashboard')).trim();
      return configured;
    }
    case 'connector':
      return String(env.CONNECTOR_DASHBOARD_URL || env.CONNECTOR_APP_URL || (env.NODE_ENV === 'production' ? '' : 'http://localhost:3001/dashboard')).trim();
    default:
      return String(env.GENERAL_DASHBOARD_URL || env.FRONTEND_URL || 'https://koomboapp.com').trim();
  }
}

function splitName(value) {
  const parts = String(value || '').trim().split(/\s+/).filter(Boolean);
  return { firstName: parts[0] || 'there', lastName: parts.slice(1).join(' ') };
}

function buildTemplateVariables(accountType, user = {}, extra = {}, env = process.env) {
  const normalizedType = normalizeAccountType(accountType);
  const fullName = String(user.fullName || user.name || '').trim();
  const { firstName, lastName } = splitName(fullName);
  const variables = {
    FIRST_NAME: firstName,
    LAST_NAME: lastName,
    FULL_NAME: fullName || firstName,
    EMAIL: String(user.email || '').trim().toLowerCase(),
    DASHBOARD_URL: getDashboardUrl(normalizedType, env, user),
    VERIFICATION_URL: '',
    RESET_PASSWORD_URL: '',
    ORDER_ID: '',
    ORDER_TOTAL: '',
    ACCOUNT_TYPE: normalizedType,
  };

  if (normalizedType === 'seller') {
    variables.BUSINESS_NAME = String(user.businessName || 'Your business');
    variables.CATEGORY = Array.isArray(user.categories) ? user.categories.join(', ') : '';
    variables.SELLER_ID = String(user._id || user.id || '');
  }
  if (normalizedType === 'connector') {
    variables.REFERRAL_CODE = String(user.referralCode || '');
  }

  for (const [key, value] of Object.entries(extra || {})) {
    if (/^[A-Z][A-Z0-9_]{0,63}$/.test(key)) variables[key] = String(value ?? '');
  }
  return variables;
}

module.exports = {
  ACCOUNT_TYPES,
  TEMPLATE_ENV,
  normalizeAccountType,
  getTemplateEnvironmentName,
  getTemplateId,
  getDashboardUrl,
  buildTemplateVariables,
};
