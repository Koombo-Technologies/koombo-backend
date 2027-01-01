'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.JWT_SECRET = 'seller-verification-test-jwt-secret-long-enough';
process.env.ADMIN_JWT_SECRET = process.env.JWT_SECRET;
const Seller = require('../models/Seller');
const pushNotificationService = require('../services/pushNotificationService');
const sellerAuthRoutes = require('../routes/seller-auth');

const sellerId = '507f1f77bcf86cd799439011';
const adminToken = jwt.sign({ username: 'reviewer', role: 'Admin', admin: true }, process.env.ADMIN_JWT_SECRET);
const adminHeaders = { Authorization: `Bearer ${adminToken}` };
const currentSeller = { _id: sellerId, fullName: 'Ama Mensah', businessName: 'Ama Shop', email: 'ama@example.com', status: 'pending' };

async function withReviewApi(run) {
  const previousReadyState = mongoose.connection.readyState;
  const previousFindById = Seller.findById;
  const previousFindOneAndUpdate = Seller.findOneAndUpdate;
  const previousSendTo = pushNotificationService.sendTo;
  const previousSocketServer = global.__koomboSocketServer;
  let savedUpdate;
  let record = { ...currentSeller };
  Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
  Seller.findOneAndUpdate = (filter, update) => {
    savedUpdate = { filter, update };
    if (filter.status !== 'pending' || record.status !== 'pending') return { select: async () => null };
    record = { ...record, ...update.$set };
    return { select: async () => ({ ...record }) };
  };
  Seller.findById = () => ({ select: async () => ({ status: record.status }) });
  pushNotificationService.sendTo = async (input) => ({ sent: 0, notification: { title: input.payload.title } });
  const emitted = [];
  global.__koomboSocketServer = { to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }) };

  const app = express();
  app.use(express.json());
  app.use('/api/sellers/auth', sellerAuthRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const request = async (path, options = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      ...options,
      headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
    });
    return { status: response.status, body: await response.json() };
  };

  try {
    await run({ request, getSavedUpdate: () => savedUpdate, getRecord: () => record, emitted });
  } finally {
    server.closeAllConnections?.();
    server.close();
    Seller.findById = previousFindById;
    Seller.findOneAndUpdate = previousFindOneAndUpdate;
    pushNotificationService.sendTo = previousSendTo;
    global.__koomboSocketServer = previousSocketServer;
    Object.defineProperty(mongoose.connection, 'readyState', { value: previousReadyState, configurable: true });
  }
}

test('seller verification decisions require admin auth and a rejection reason', async () => {
  await withReviewApi(async ({ request, getSavedUpdate }) => {
    const unauthorized = await request(`/api/sellers/auth/admin/sellers/${sellerId}/verification`, {
      method: 'POST', body: JSON.stringify({ status: 'active' }),
    });
    assert.equal(unauthorized.status, 401);

    const missingReason = await request(`/api/sellers/auth/admin/sellers/${sellerId}/verification`, {
      method: 'POST', headers: adminHeaders, body: JSON.stringify({ status: 'rejected' }),
    });
    assert.equal(missingReason.status, 400);
    assert.equal(getSavedUpdate(), undefined);
  });
});

test('admin approval persists status/history and immediately notifies the seller', async () => {
  await withReviewApi(async ({ request, getSavedUpdate, getRecord, emitted }) => {
    const response = await request(`/api/sellers/auth/admin/sellers/${sellerId}/verification`, {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ status: 'active', reason: 'Identity and shop details verified.' }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.seller.status, 'active');
    assert.equal(getRecord().status, 'active');
    assert.equal(getSavedUpdate().filter.status, 'pending');
    assert.equal(getSavedUpdate().update.$push.verificationHistory.status, 'active');
    assert.equal(getSavedUpdate().update.$push.verificationHistory.adminUsername, 'reviewer');
    assert.equal(emitted[0].room, `seller-verification:${sellerId}`);
    assert.equal(emitted[0].payload.status, 'active');
  });
});

test('admin rejection persists the reason and sends a personalized status event', async () => {
  await withReviewApi(async ({ request, getSavedUpdate, emitted }) => {
    const reason = 'Please upload a clearer business registration document.';
    const response = await request(`/api/sellers/auth/admin/sellers/${sellerId}/verification`, {
      method: 'POST', headers: adminHeaders,
      body: JSON.stringify({ status: 'rejected', reason }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.seller.status, 'rejected');
    assert.equal(response.body.seller.verificationReason, reason);
    assert.equal(getSavedUpdate().update.$push.verificationHistory.reason, reason);
    assert.match(response.body.notification.title, /Ama Mensah/);
    assert.equal(emitted[0].payload.reason, reason);
  });
});
