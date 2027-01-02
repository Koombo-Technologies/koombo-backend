'use strict';

const { Resend } = require('resend');
const {
  buildTemplateVariables,
  getTemplateId,
  normalizeAccountType,
} = require('./emailTemplates');

let resendClient;

function getResendClient() {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  if (!apiKey) throw new Error('Missing RESEND_API_KEY');
  if (!resendClient) resendClient = new Resend(apiKey);
  return resendClient;
}

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function getFromAddress() {
  const configured = String(process.env.RESEND_FROM_EMAIL || '').trim();
  if (!configured || /<[^>]+>/.test(configured)) return configured;
  const name = String(process.env.RESEND_FROM_NAME || 'Koombo').trim() || 'Koombo';
  return `${name} <${configured}>`;
}

function logEmailOutcome(event, accountType, status, errorType) {
  const details = { event, accountType, status };
  if (errorType) details.errorType = errorType;
  console.info('[email]', details);
}

async function sendTemplateEmail({
  event,
  accountType = 'general',
  to,
  user = {},
  variables = {},
  idempotencyKey,
  client,
}) {
  const normalizedType = normalizeAccountType(accountType);
  const normalizedEmail = String(to || user.email || '').trim().toLowerCase();
  const templateId = getTemplateId(event, normalizedType);
  if (!isValidEmail(normalizedEmail)) return { sent: false, skipped: true, reason: 'Recipient email is missing or invalid' };
  if (!templateId) {
    logEmailOutcome(event, normalizedType, 'skipped', 'TemplateNotConfigured');
    return { sent: false, skipped: true, reason: `Missing ${require('./emailTemplates').getTemplateEnvironmentName(event, normalizedType) || 'email template configuration'}` };
  }
  if (!String(process.env.RESEND_FROM_EMAIL || '').trim()) {
    logEmailOutcome(event, normalizedType, 'skipped', 'SenderNotConfigured');
    return { sent: false, skipped: true, reason: 'Missing RESEND_FROM_EMAIL' };
  }

  const templateVariables = buildTemplateVariables(normalizedType, user, variables);
  try {
    const resend = client || getResendClient();
    const payload = {
      from: getFromAddress(),
      to: [normalizedEmail],
      template: { id: templateId, variables: templateVariables },
    };
    const requestOptions = idempotencyKey ? { idempotencyKey: String(idempotencyKey).slice(0, 256) } : undefined;
    const result = await resend.emails.send(payload, requestOptions);
    if (result?.error) {
      logEmailOutcome(event, normalizedType, 'failed', result.error.name || 'ResendError');
      return { sent: false, skipped: false, reason: 'Resend rejected the email request' };
    }
    const messageId = result?.data?.id || result?.id || null;
    logEmailOutcome(event, normalizedType, 'sent');
    return { sent: true, skipped: false, id: messageId };
  } catch (error) {
    logEmailOutcome(event, normalizedType, 'failed', error?.name || 'Error');
    return { sent: false, skipped: false, reason: 'Email delivery failed' };
  }
}

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

async function sendBonanzaWelcomeEmail(record, client) {
  const result = await sendTemplateEmail({
    event: 'welcome',
    accountType: 'general',
    to: record?.email,
    user: record,
    idempotencyKey: `koombo-welcome-general-bonanza-${record?._id || String(record?.email || '').toLowerCase()}`,
    client,
  });
  return result.sent ? result.id || '' : Promise.reject(new Error(result.reason || 'Bonanza email was not sent'));
}

async function sendSellerWelcomeFallback(seller, client, idempotencyKey) {
  const name = String(seller?.fullName || 'there').trim() || 'there';
  const businessName = String(seller?.businessName || 'your business').trim() || 'your business';
  const sellerId = String(seller?._id || seller?.id || '').trim();
  const baseDashboardUrl = require('./emailTemplates').getDashboardUrl('seller', process.env, seller);
  const dashboardUrl = sellerId && baseDashboardUrl ? `${baseDashboardUrl.replace(/\/+$/, '')}/${encodeURIComponent(sellerId)}` : baseDashboardUrl;
  const safeName = escapeHtml(name);
  const safeBusinessName = escapeHtml(businessName);
  const safeDashboardUrl = escapeHtml(dashboardUrl);
  return sendRawEmail({
    to: seller?.email,
    subject: 'Welcome to Koombo Seller',
    text: `Hi ${name}, welcome to Koombo Seller. Your shop ${businessName} is set up. Visit your seller dashboard: ${dashboardUrl}`,
    html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;padding:32px;color:#24133f"><h1 style="color:#5420a8">Welcome to Koombo Seller</h1><p>Hi ${safeName},</p><p>Your shop <strong>${safeBusinessName}</strong> is set up. You can manage your listings and customer messages from your seller dashboard.</p><p><a href="${safeDashboardUrl}" style="display:inline-block;background:#5420a8;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none">Open seller dashboard</a></p><p>Thanks for joining Koombo.</p></div>`,
    event: 'welcome',
    accountType: 'seller',
    idempotencyKey,
    client,
  });
}

async function sendRawEmail({ to, subject, html, text, event, accountType = 'general', idempotencyKey, client }) {
  const normalizedEmail = String(to || '').trim().toLowerCase();
  if (!isValidEmail(normalizedEmail)) throw new Error('Recipient email is missing or invalid');
  if (!String(process.env.RESEND_FROM_EMAIL || '').trim()) throw new Error('Missing RESEND_FROM_EMAIL');
  try {
    const resend = client || getResendClient();
    const payload = {
      from: getFromAddress(),
      to: [normalizedEmail],
      subject,
      html,
      text,
    };
    const requestOptions = idempotencyKey ? { idempotencyKey: String(idempotencyKey).slice(0, 256) } : undefined;
    const result = await resend.emails.send(payload, requestOptions);
    if (result?.error) {
      logEmailOutcome(event, accountType, 'failed', result.error.name || 'ResendError');
      throw new Error('Resend rejected the email request');
    }
    logEmailOutcome(event, accountType, 'sent');
    return { sent: true, id: result?.data?.id || result?.id || null };
  } catch (error) {
    if (error.message !== 'Resend rejected the email request') logEmailOutcome(event, accountType, 'failed', error?.name || 'Error');
    throw error;
  }
}

function buildSellerWelcomeTemplateVariables(seller) {
  const fullName = String(seller?.fullName || seller?.name || '').trim();
  return {
    DASHBOARD_URL: String(process.env.KOOMBO_SELLER_DASHBOARD_URL || process.env.SELLER_DASHBOARD_URL || process.env.SELLER_APP_URL || '').trim(),
    firstName: String(fullName.split(/\s+/)[0] || 'there'),
  };
}

function buildGeneralWelcomeTemplateVariables(user) {
  return buildTemplateVariables('general', user);
}

async function sendSellerWelcomeEmail(seller, options = {}) {
  if (!getTemplateId('welcome', 'seller')) {
    return sendSellerWelcomeFallback(seller, options.client, options.idempotencyKey);
  }
  return sendTemplateEmail({ ...options, accountType: 'seller', event: 'welcome', to: seller?.email, user: seller });
}

async function sendGeneralWelcomeEmail(user, options = {}) {
  return sendTemplateEmail({ ...options, accountType: 'general', event: 'welcome', to: user?.email, user });
}

async function sendConnectorWelcomeEmail(connector, options = {}) {
  return sendTemplateEmail({ ...options, accountType: 'connector', event: 'welcome', to: connector?.email, user: connector });
}

async function sendVerificationEmail(user, accountType = 'general', verificationUrl) {
  return sendTemplateEmail({ accountType, event: 'verification', to: user?.email, user, variables: { VERIFICATION_URL: verificationUrl || '' } });
}

async function sendPasswordResetEmail(user, resetPasswordUrl) {
  return sendTemplateEmail({ accountType: 'general', event: 'password_reset', to: user?.email, user, variables: { RESET_PASSWORD_URL: resetPasswordUrl || '' } });
}

async function sendSellerApprovalEmail(seller) {
  return sendTemplateEmail({ accountType: 'seller', event: 'approval', to: seller?.email, user: seller });
}

async function sendSellerRejectionEmail(seller, reason) {
  return sendTemplateEmail({ accountType: 'seller', event: 'rejection', to: seller?.email, user: seller, variables: { REJECTION_REASON: reason || '' } });
}

async function sendOrderConfirmationEmail(user, order) {
  return sendTemplateEmail({ accountType: 'general', event: 'order_confirmation', to: user?.email, user, variables: { ORDER_ID: order?.id || order?._id || '', ORDER_TOTAL: order?.total ?? '' } });
}

async function sendPaymentConfirmationEmail(user, payment) {
  return sendTemplateEmail({ accountType: 'general', event: 'payment_confirmation', to: user?.email, user, variables: { ORDER_ID: payment?.orderId || '', ORDER_TOTAL: payment?.amount ?? '' } });
}

async function sendTelegramLinkCode(email, code) {
  return sendRawEmail({
    to: email,
    subject: 'Your Koombo Telegram connection code',
    text: `Your Koombo Telegram connection code is ${String(code)}. It expires in 10 minutes. If you did not request this, ignore this email.`,
    html: `<p>Your Koombo Telegram connection code is <strong>${escapeHtml(code)}</strong>. It expires in 10 minutes. If you did not request this, ignore this email.</p>`,
    event: 'telegram-link-code',
    accountType: 'seller',
  });
}

module.exports = {
  getResendClient,
  sendTemplateEmail,
  sendRawEmail,
  sendBonanzaWelcomeEmail,
  buildSellerWelcomeTemplateVariables,
  buildGeneralWelcomeTemplateVariables,
  sendSellerWelcomeEmail,
  sendSellerWelcomeFallback,
  sendGeneralWelcomeEmail,
  sendConnectorWelcomeEmail,
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendSellerApprovalEmail,
  sendSellerRejectionEmail,
  sendOrderConfirmationEmail,
  sendPaymentConfirmationEmail,
  sendTelegramLinkCode,
};
