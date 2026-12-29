'use strict';

const webPush = require('web-push');
const PushSubscription = require('../models/PushSubscription');
const Seller = require('../models/Seller');

const categories = new Set(['orders', 'messages', 'enquiries', 'productApproval', 'productRejection', 'productSold', 'account', 'announcements']);

const publicKey = process.env.VAPID_PUBLIC_KEY || '';
const privateKey = process.env.VAPID_PRIVATE_KEY || '';
const subject = process.env.VAPID_SUBJECT || 'mailto:support@koomboapp.com';
let vapidConfigured = false;

if (publicKey && privateKey) {
  try {
    webPush.setVapidDetails(subject, publicKey, privateKey);
    vapidConfigured = true;
  } catch (error) {
    console.error('[push] VAPID configuration is invalid; Web Push is disabled:', error?.message || error);
  }
}

function canSend() { return vapidConfigured; }

async function sendTo({ role, principalId, category, payload }) {
  if (!canSend() || !principalId) return { sent: 0, removed: 0, configured: false };
  if (role === 'seller' && category && categories.has(category)) {
    const seller = await Seller.findById(principalId).select('notificationPreferences').lean();
    if (!seller) {
      const removed = await PushSubscription.deleteMany({ role: 'seller', principalId: String(principalId) });
      return { sent: 0, removed: removed.deletedCount || 0, configured: true, reason: 'seller-not-found' };
    }
    if (seller.notificationPreferences?.[category] === false) return { sent: 0, removed: 0, configured: true, reason: 'preference-disabled' };
  }
  const subscriptions = await PushSubscription.find({ role, principalId: String(principalId) }).lean();
  let sent = 0;
  let removed = 0;
  await Promise.all(subscriptions.map(async (record) => {
    try {
      const safePayload = {
        title: String(payload?.title || 'Koombo Seller').slice(0, 100),
        body: String(payload?.body || 'You have an update from Koombo.').slice(0, 180),
        tag: String(payload?.tag || `koombo-${Date.now()}`).slice(0, 120),
        url: typeof payload?.url === 'string' && payload.url.startsWith('/') && !payload.url.startsWith('//') ? payload.url : '/',
        timestamp: Number(payload?.timestamp) || Date.now(),
      };
      await webPush.sendNotification({ endpoint: record.endpoint, expirationTime: record.expirationTime ? new Date(record.expirationTime).getTime() : null, keys: record.keys }, JSON.stringify(safePayload));
      sent += 1;
    } catch (error) {
      if (error?.statusCode === 404 || error?.statusCode === 410) {
        await PushSubscription.deleteOne({ _id: record._id });
        removed += 1;
      } else {
        console.warn('[push] delivery failed:', error?.statusCode || error?.message || error);
      }
    }
  }));
  return { sent, removed, configured: true };
}

module.exports = { canSend, sendTo };
