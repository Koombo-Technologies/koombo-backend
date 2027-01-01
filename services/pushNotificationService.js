'use strict';

const webPush = require('web-push');
const PushSubscription = require('../models/PushSubscription');
const FcmToken = require('../models/FcmToken');
const Seller = require('../models/Seller');
const SellerNotification = require('../models/SellerNotification');
const { getFirebaseMessaging } = require('./firebaseAdmin');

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

function canSend() { return vapidConfigured || Boolean(getFirebaseMessaging()); }

async function sendSavedNotificationToSubscription({ principalId, endpoint, notification }) {
  if (!vapidConfigured || !principalId || !endpoint || !notification) return { sent: 0, configured: vapidConfigured };
  const record = await PushSubscription.findOne({ role: 'seller', principalId: String(principalId), endpoint }).lean();
  if (!record) return { sent: 0, configured: true };
  try {
    await webPush.sendNotification(
      { endpoint: record.endpoint, expirationTime: record.expirationTime ? new Date(record.expirationTime).getTime() : null, keys: record.keys },
      JSON.stringify({
        title: String(notification.title || 'Koombo Seller').slice(0, 140),
        body: String(notification.body || 'You have an update from Koombo.').slice(0, 180),
        icon: '/pwa-192.png',
        tag: String(notification.tag || `koombo-${notification._id || Date.now()}`).slice(0, 120),
        url: typeof notification.url === 'string' && notification.url.startsWith('/') && !notification.url.startsWith('//') ? notification.url : '/',
        timestamp: new Date(notification.createdAt || Date.now()).getTime(),
      }),
    );
    return { sent: 1, configured: true };
  } catch (error) {
    if (error?.statusCode === 404 || error?.statusCode === 410) await PushSubscription.deleteOne({ _id: record._id });
    else console.warn('[push] saved notification delivery failed:', error?.statusCode || error?.message || error);
    return { sent: 0, configured: true };
  }
}

async function sendTo({ role, principalId, category, payload }) {
  if (!principalId) return { sent: 0, removed: 0, configured: canSend() };
  let savedNotification = null;
  let createdNotification = true;
  if (role === 'seller' && /^[a-f\d]{24}$/i.test(String(principalId))) {
    const values = {
      sellerId: principalId,
      category: categories.has(category) ? category : 'account',
      title: String(payload?.title || 'Koombo Seller').slice(0, 140),
      body: String(payload?.body || 'You have an update from Koombo.').slice(0, 240),
      icon: '/pwa-192.png',
      tag: String(payload?.tag || `koombo-${Date.now()}`).slice(0, 120),
      url: typeof payload?.url === 'string' && payload.url.startsWith('/') && !payload.url.startsWith('//') ? payload.url : '/',
      ...(payload?.dedupeKey ? { dedupeKey: String(payload.dedupeKey).slice(0, 120) } : {}),
    };
    try {
      savedNotification = await SellerNotification.create(values);
      global.__koomboSocketServer?.to(`seller-notifications:${String(principalId)}`).emit('notification:new', savedNotification.toObject());
    } catch (error) {
      if (error?.code === 11000 && values.dedupeKey) {
        savedNotification = await SellerNotification.findOne({ sellerId: principalId, dedupeKey: values.dedupeKey });
        createdNotification = false;
      } else {
        console.warn('[notifications] could not persist seller notification:', error?.message || error);
      }
    }
  }
  if (role === 'seller' && payload?.dedupeKey && !createdNotification) {
    return { sent: 0, removed: 0, configured: vapidConfigured, notification: savedNotification, deduplicated: true };
  }
  if (role === 'seller' && category && categories.has(category)) {
    const seller = await Seller.findById(principalId).select('notificationPreferences').lean();
    if (!seller) {
      const removed = await PushSubscription.deleteMany({ role: 'seller', principalId: String(principalId) });
      const removedFcm = await FcmToken.deleteMany({ role: 'seller', principalId: String(principalId) });
      return { sent: 0, removed: (removed.deletedCount || 0) + (removedFcm.deletedCount || 0), configured: true, reason: 'seller-not-found', notification: savedNotification };
    }
    if (seller.notificationPreferences?.[category] === false) return { sent: 0, removed: 0, configured: true, reason: 'preference-disabled', notification: savedNotification };
  }
  const subscriptions = vapidConfigured
    ? await PushSubscription.find({ role, principalId: String(principalId) }).lean()
    : [];
  let sent = 0;
  let removed = 0;
  await Promise.all(subscriptions.map(async (record) => {
    try {
      const safePayload = {
        title: String(payload?.title || 'Koombo Seller').slice(0, 140),
        body: String(payload?.body || 'You have an update from Koombo.').slice(0, 180),
        icon: '/pwa-192.png',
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

  let fcmRemoved = 0;
  const messaging = getFirebaseMessaging();
  // Seller alerts use the VAPID/Web Push subscriptions. Keep existing Firebase
  // delivery intact for non-seller roles without creating a duplicate seller path.
  if (messaging && role !== 'seller') {
    const tokens = await FcmToken.find({ role, principalId: String(principalId) }).lean();
    await Promise.all(tokens.map(async ({ _id, token }) => {
      try {
        await messaging.send({
          token,
          data: {
            title: String(payload?.title || 'Koombo Seller').slice(0, 140),
            body: String(payload?.body || 'You have an update from Koombo.').slice(0, 180),
            tag: String(payload?.tag || `koombo-${Date.now()}`).slice(0, 120),
            url: typeof payload?.url === 'string' && payload.url.startsWith('/') && !payload.url.startsWith('//') ? payload.url : '/',
            timestamp: String(Number(payload?.timestamp) || Date.now()),
            source: 'fcm',
          },
        });
        sent += 1;
      } catch (error) {
        const code = String(error?.code || '');
        if (code.includes('registration-token-not-registered') || code.includes('invalid-registration-token')) {
          await FcmToken.deleteOne({ _id });
          fcmRemoved += 1;
        } else {
          console.warn('[fcm] delivery failed:', code || error?.message || error);
        }
      }
    }));
  }
  return { sent, removed: removed + fcmRemoved, configured: role === 'seller' ? vapidConfigured : vapidConfigured || Boolean(messaging), notification: savedNotification };
}

module.exports = { canSend, sendTo, sendSavedNotificationToSubscription };
