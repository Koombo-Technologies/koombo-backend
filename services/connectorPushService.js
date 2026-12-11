const webPush = require('web-push');
const ConnectorPushSubscription = require('../models/ConnectorPushSubscription');

const publicKey = process.env.VAPID_PUBLIC_KEY || '';
const privateKey = process.env.VAPID_PRIVATE_KEY || '';
const subject = process.env.VAPID_SUBJECT || 'mailto:support@koomboapp.com';

if (publicKey && privateKey) {
  webPush.setVapidDetails(subject, publicKey, privateKey);
}

function canSend() {
  return Boolean(publicKey && privateKey);
}

async function sendToConnector(connectorId, payload) {
  if (!canSend() || !connectorId) return { sent: 0, removed: 0, configured: false };
  const subscriptions = await ConnectorPushSubscription.find({ connectorId }).lean();
  let sent = 0;
  let removed = 0;

  await Promise.all(subscriptions.map(async (record) => {
    const subscription = {
      endpoint: record.endpoint,
      expirationTime: record.expirationTime ? new Date(record.expirationTime).getTime() : null,
      keys: record.keys,
    };
    try {
      await webPush.sendNotification(subscription, JSON.stringify(payload));
      sent += 1;
    } catch (error) {
      if (error?.statusCode === 404 || error?.statusCode === 410) {
        await ConnectorPushSubscription.deleteOne({ _id: record._id });
        removed += 1;
      } else {
        console.warn('[connector-push] delivery failed:', error?.statusCode || error?.message || error);
      }
    }
  }));

  return { sent, removed, configured: true };
}

module.exports = { canSend, sendToConnector };
