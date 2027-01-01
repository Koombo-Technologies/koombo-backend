'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildTemplateVariables,
  getDashboardUrl,
  getTemplateId,
} = require('../services/emailTemplates');
const { sendBonanzaWelcomeEmail, sendSellerWelcomeEmail, sendTemplateEmail } = require('../services/emailService');

const ENV_KEYS = [
  'RESEND_API_KEY', 'RESEND_FROM_EMAIL', 'RESEND_FROM_NAME', 'RESEND_WELCOME_TEMPLATE_ID',
  'RESEND_GENERAL_WELCOME_TEMPLATE_ID', 'RESEND_SELLER_WELCOME_TEMPLATE_ID',
  'RESEND_CONNECTOR_WELCOME_TEMPLATE_ID', 'GENERAL_DASHBOARD_URL',
  'SELLER_DASHBOARD_URL', 'CONNECTOR_DASHBOARD_URL',
];

async function withEnv(values, callback) {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, values);
  try { return await callback(); } finally {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

test('welcome templates and dashboard URLs are isolated per trusted account type', () => {
  withEnv({
    RESEND_GENERAL_WELCOME_TEMPLATE_ID: 'general-id',
    RESEND_SELLER_WELCOME_TEMPLATE_ID: 'seller-id',
    RESEND_CONNECTOR_WELCOME_TEMPLATE_ID: 'connector-id',
    GENERAL_DASHBOARD_URL: 'https://koomboapp.com',
    SELLER_DASHBOARD_URL: 'https://seller.example/dashboard',
    CONNECTOR_DASHBOARD_URL: 'https://connector.example/dashboard',
  }, () => {
    assert.equal(getTemplateId('welcome', 'general'), 'general-id');
    assert.equal(getTemplateId('welcome', 'seller'), 'seller-id');
    assert.equal(getTemplateId('welcome', 'connector'), 'connector-id');
    assert.equal(getDashboardUrl('general'), 'https://koomboapp.com');
    assert.equal(getDashboardUrl('seller'), 'https://seller.example/dashboard');
    assert.equal(getDashboardUrl('connector'), 'https://connector.example/dashboard');
    assert.equal(getTemplateId('welcome', 'unknown'), 'general-id');
    assert.equal(buildTemplateVariables('seller', { fullName: 'Ama Mensah', email: 'AMA@example.com' }).ACCOUNT_TYPE, 'seller');
    assert.equal(buildTemplateVariables('connector', { fullName: 'Kojo Doe' }).FIRST_NAME, 'Kojo');
  });
});

test('template delivery uses the selected Resend dashboard template and variables', async () => {
  await withEnv({
    RESEND_API_KEY: 're_test_only',
    RESEND_FROM_EMAIL: 'test@example.com',
    RESEND_FROM_NAME: 'Koombo Test',
    RESEND_SELLER_WELCOME_TEMPLATE_ID: 'seller-template-test',
    SELLER_DASHBOARD_URL: 'https://seller.example/dashboard',
  }, async () => {
    let message;
    let requestOptions;
    const result = await sendTemplateEmail({
      accountType: 'seller', event: 'welcome', to: 'seller@example.com',
      user: { fullName: 'A Seller', email: 'seller@example.com' },
      idempotencyKey: 'welcome-seller-record-1',
      client: { emails: { send: async (payload, options) => { message = payload; requestOptions = options; return { data: { id: 'email-test-id' } }; } } },
    });
    assert.equal(result.sent, true);
    assert.equal(message.template.id, 'seller-template-test');
    assert.equal(message.to[0], 'seller@example.com');
    assert.equal(message.from, 'Koombo Test <test@example.com>');
    assert.equal(message.template.variables.ACCOUNT_TYPE, 'seller');
    assert.equal(message.template.variables.DASHBOARD_URL, 'https://seller.example/dashboard');
    assert.deepEqual(requestOptions, { idempotencyKey: 'welcome-seller-record-1' });
    assert.equal(message.headers, undefined);
  });
});

test('seller welcome email falls back to Resend HTML and targets the verified Google signup email', async () => {
  await withEnv({
    RESEND_API_KEY: 're_test_only',
    RESEND_FROM_EMAIL: 'verified@example.com',
    SELLER_DASHBOARD_URL: 'https://seller.example/dashboard',
  }, async () => {
    let payload;
    const result = await sendSellerWelcomeEmail({
      _id: 'seller-google-1',
      fullName: 'Ama Seller',
      businessName: 'Ama Shop',
      email: 'ama.seller@gmail.com',
    }, {
      idempotencyKey: 'koombo-welcome-seller-seller-google-1',
      client: { emails: { send: async (message) => { payload = message; return { data: { id: 'seller-welcome-test' } }; } } },
    });
    assert.equal(result.sent, true);
    assert.deepEqual(payload.to, ['ama.seller@gmail.com']);
    assert.equal(payload.subject, 'Welcome to Koombo Seller');
    assert.match(payload.html, /Ama Shop/);
    assert.match(payload.html, /https:\/\/seller\.example\/dashboard\/seller-google-1/);
  });
});

test('main-site general registration uses the general template, including the legacy configuration alias', async () => {
  await withEnv({
    RESEND_API_KEY: 're_test_only',
    RESEND_FROM_EMAIL: 'test@example.com',
    RESEND_WELCOME_TEMPLATE_ID: 'legacy-general-test',
  }, async () => {
    let payload;
    const result = await sendBonanzaWelcomeEmail(
      { _id: 'waitlist-1', fullName: 'Buyer Example', email: 'buyer@example.com' },
      { emails: { send: async (message) => { payload = message; return { data: { id: 'general-email-test' } }; } } },
    );
    assert.equal(result, 'general-email-test');
    assert.equal(payload.template.id, 'legacy-general-test');
    assert.equal(payload.template.variables.FIRST_NAME, 'Buyer');
    assert.equal(payload.template.variables.ACCOUNT_TYPE, 'general');
  });
});

test('general and connector welcome events select only their dedicated template IDs', async () => {
  await withEnv({
    RESEND_API_KEY: 're_test_only', RESEND_FROM_EMAIL: 'test@example.com',
    RESEND_GENERAL_WELCOME_TEMPLATE_ID: 'general-template-test',
    RESEND_SELLER_WELCOME_TEMPLATE_ID: 'seller-template-test',
    RESEND_CONNECTOR_WELCOME_TEMPLATE_ID: 'connector-template-test',
  }, async () => {
    for (const accountType of ['general', 'seller', 'connector']) {
      let payload;
      const result = await sendTemplateEmail({
        event: 'welcome', accountType, to: `${accountType}@example.com`,
        user: { fullName: 'Test User', email: `${accountType}@example.com` },
        client: { emails: { send: async (message) => { payload = message; return { data: { id: 'template-test' } }; } } },
      });
      assert.equal(result.sent, true);
      assert.equal(payload.template.id, `${accountType}-template-test`);
      assert.equal(payload.template.variables.ACCOUNT_TYPE, accountType);
    }
  });
});

test('missing template IDs skip delivery and Resend errors do not disclose recipient data', async () => {
  await withEnv({ RESEND_API_KEY: 're_test_only', RESEND_FROM_EMAIL: 'test@example.com' }, async () => {
    let calls = 0;
    const client = { emails: { send: async () => { calls += 1; return { error: { name: 'invalid_api_key', message: 'private detail' } }; } } };
    const missingTemplate = await sendTemplateEmail({ accountType: 'connector', event: 'welcome', to: 'connector@example.com', client });
    assert.equal(missingTemplate.skipped, true);
    assert.equal(calls, 0);

    process.env.RESEND_CONNECTOR_WELCOME_TEMPLATE_ID = 'connector-template-test';
    const failed = await sendTemplateEmail({ accountType: 'connector', event: 'welcome', to: 'connector@example.com', client });
    assert.equal(failed.sent, false);
    assert.equal(failed.reason, 'Resend rejected the email request');
    assert.equal(JSON.stringify(failed).includes('connector@example.com'), false);
    assert.equal(JSON.stringify(failed).includes('private detail'), false);
  });
});

test('missing API key and provider failures are returned without exposing recipient data', async () => {
  await withEnv({
    RESEND_FROM_EMAIL: 'test@example.com',
    RESEND_GENERAL_WELCOME_TEMPLATE_ID: 'general-template-test',
  }, async () => {
    const result = await sendTemplateEmail({
      accountType: 'general', event: 'welcome', to: 'buyer@example.com',
      client: { emails: { send: async () => { throw new Error('must not be called without API key'); } } },
    });
    assert.equal(result.sent, false);
    assert.equal(result.reason, 'Email delivery failed');
    assert.equal(JSON.stringify(result).includes('buyer@example.com'), false);
  });
});
