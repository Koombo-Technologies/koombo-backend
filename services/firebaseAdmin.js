'use strict';

const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');

function getFirebaseMessaging() {
  if (getApps().length) return getMessaging();

  const serviceAccountJson = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  const projectId = String(process.env.FIREBASE_PROJECT_ID || '').trim();
  if (!serviceAccountJson) return null;

  try {
    const serviceAccount = JSON.parse(serviceAccountJson);
    const app = initializeApp({
      credential: cert(serviceAccount),
      ...(projectId || serviceAccount.project_id ? { projectId: projectId || serviceAccount.project_id } : {}),
    });
    return getMessaging(app);
  } catch (error) {
    console.error('[fcm] Firebase Admin configuration is invalid:', error?.message || error);
    return null;
  }
}

module.exports = { getFirebaseMessaging };