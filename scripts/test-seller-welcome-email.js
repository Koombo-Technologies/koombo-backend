'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const { sendSellerWelcomeEmail } = require('../services/emailService');

function argumentValue(prefix) {
  const argument = process.argv.find((value) => value.startsWith(prefix));
  return argument ? argument.slice(prefix.length).trim() : '';
}

async function main() {
  const sendRequested = process.argv.includes('--send');
  const recipient = argumentValue('--to=');
  const allowedRecipient = String(process.env.SELLER_WELCOME_TEST_RECIPIENT || '').trim().toLowerCase();

  if (!sendRequested) {
    console.info('[seller-welcome-test] dry run; no email was sent', {
      apiKeyConfigured: Boolean(process.env.RESEND_API_KEY),
      senderConfigured: Boolean(process.env.RESEND_FROM || process.env.RESEND_FROM_EMAIL),
      templateConfigured: Boolean(process.env.RESEND_SELLER_WELCOME_TEMPLATE_ID),
      dashboardUrlConfigured: Boolean(process.env.KOOMBO_SELLER_DASHBOARD_URL),
      testRecipientAllowlisted: Boolean(allowedRecipient),
    });
    console.info('[seller-welcome-test] use --send --to=<allowlisted test address> to deliberately send one test email');
    return;
  }

  if (process.env.NODE_ENV === 'production') throw new Error('Manual welcome-email tests are disabled in production.');
  if (!recipient || recipient.toLowerCase() !== allowedRecipient) {
    throw new Error('The recipient must exactly match SELLER_WELCOME_TEST_RECIPIENT.');
  }

  const result = await sendSellerWelcomeEmail(
    { email: recipient, fullName: process.env.SELLER_WELCOME_TEST_FIRST_NAME || 'Seller Email Test' },
    { idempotencyKey: `seller-welcome-manual-test-${randomUUID()}` },
  );
  if (!result.sent) throw new Error('Resend did not accept the test email.');
  console.info('[seller-welcome-test] Resend accepted the test email');
}

main().catch(() => {
  console.error('[seller-welcome-test] not sent; verify backend Resend configuration and the test-recipient allowlist');
  process.exitCode = 1;
});