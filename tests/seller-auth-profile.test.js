'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const Seller = require('../models/Seller');

process.env.JWT_SECRET = 'seller-auth-profile-test-secret-with-enough-length';
process.env.SELLER_PRIVATE_DATA_KEY = 'seller-private-data-test-key';

const sellerId = '507f1f77bcf86cd799439011';
const seller = {
  _id: sellerId,
  email: 'seller@example.com',
  fullName: 'Seller One',
  businessName: 'One Shop',
  phone: '0241234567',
  location: 'Accra',
  categories: ['Electronics'],
  status: 'pending',
  payoutDetailsEncrypted: '',
};
const token = jwt.sign({ id: sellerId, email: seller.email, role: 'seller' }, process.env.JWT_SECRET);

async function withSellerApi(run) {
  const previousReadyState = mongoose.connection.readyState;
  const previousFindById = Seller.findById;
  const previousFindByIdAndUpdate = Seller.findByIdAndUpdate;
  const previousFind = Seller.find;
  const previousFindOne = Seller.findOne;
  Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
  Seller.findById = () => ({ select: async () => ({ ...seller }) });
  Seller.findByIdAndUpdate = async (_id, update) => {
    Object.assign(seller, update.$set);
    return { ...seller };
  };

  const app = express();
  app.use(express.json());
  app.use('/api/sellers/auth', require('../routes/seller-auth'));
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
    await run(request);
  } finally {
    server.closeAllConnections?.();
    server.close();
    Seller.findById = previousFindById;
    Seller.findByIdAndUpdate = previousFindByIdAndUpdate;
    Seller.find = previousFind;
    Seller.findOne = previousFindOne;
    Object.defineProperty(mongoose.connection, 'readyState', { value: previousReadyState, configurable: true });
    seller.payoutDetailsEncrypted = '';
  }
}

const authHeaders = { Authorization: `Bearer ${token}` };

test('seller can save and retrieve encrypted mobile-money payout details', async () => {
  await withSellerApi(async (request) => {
    const details = {
      payoutMethod: 'mtn_momo',
      accountName: '',
      mobileMoneyNumber: '0241234567',
      bankName: '',
      bankAccountNumber: '',
    };
    const saved = await request('/api/sellers/auth/payment-details', {
      method: 'PUT', headers: authHeaders, body: JSON.stringify(details),
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.paymentDetails, details);
    assert.ok(seller.payoutDetailsEncrypted.startsWith('v1.'));
    assert.equal(seller.payoutDetailsEncrypted.includes(details.mobileMoneyNumber), false);

    const loaded = await request('/api/sellers/auth/payment-details', { headers: authHeaders });
    assert.equal(loaded.status, 200);
    assert.deepEqual(loaded.body.paymentDetails, details);
  });
});

test('bank payout details still require an account holder name', async () => {
  await withSellerApi(async (request) => {
    const response = await request('/api/sellers/auth/payment-details', {
      method: 'PUT', headers: authHeaders,
      body: JSON.stringify({ payoutMethod: 'bank', accountName: '', bankName: 'GCB Bank', bankAccountNumber: '12345678' }),
    });
    assert.equal(response.status, 400);
    assert.match(response.body.error, /account holder/i);
  });
});

test('seller can persist buyer messaging consent', async () => {
  await withSellerApi(async (request) => {
    const response = await request('/api/sellers/auth/messaging-consent', {
      method: 'PATCH', headers: authHeaders,
      body: JSON.stringify({ messagingConsent: 'enabled' }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.messagingConsent, 'enabled');
    assert.equal(seller.messagingConsent, 'enabled');
  });
});

test('seller can update their profile and public projection omits private payout data', async () => {
  await withSellerApi(async (request) => {
    const response = await request('/api/sellers/auth/profile', {
      method: 'PATCH', headers: authHeaders,
      body: JSON.stringify({ fullName: 'Updated Seller', bio: 'Local maker', categories: ['Fashion', 'Electronics'] }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.seller.fullName, 'Updated Seller');
    assert.equal(response.body.seller.bio, 'Local maker');
    assert.deepEqual(response.body.seller.categories, ['Fashion', 'Electronics']);
    assert.equal(Object.hasOwn(response.body.seller, 'payoutDetailsEncrypted'), false);
    assert.equal(Object.hasOwn(response.body.seller, 'mobileMoneyNumber'), false);
  });
});

test('seller payout validation rejects invalid numbers and unauthenticated access', async () => {
  await withSellerApi(async (request) => {
    const invalid = await request('/api/sellers/auth/payment-details', {
      method: 'PUT', headers: authHeaders,
      body: JSON.stringify({ payoutMethod: 'mtn_momo', accountName: 'Seller One', mobileMoneyNumber: '123' }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.success, false);

    const unauthenticated = await request('/api/sellers/auth/payment-details');
    assert.equal(unauthenticated.status, 401);
  });
});

test('duplicate seller signup returns a conflict rather than creating another profile', async () => {
  await withSellerApi(async (request) => {
    Seller.findOne = () => ({ select() { return this; }, lean: async () => ({ _id: sellerId }) });
    const response = await request('/api/sellers/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        fullName: 'Seller One', businessName: 'One Shop', email: ' SELLER@example.com ',
        phone: '0241234567', password: 'a-secure-test-password',
      }),
    });
    assert.equal(response.status, 409);
    assert.match(response.body.error, /already exists/i);
  });
});

test('seller email login returns the expected authenticated session payload', async () => {
  await withSellerApi(async (request) => {
    const bcrypt = require('bcryptjs');
    const passwordHash = await bcrypt.hash('a-secure-test-password', 4);
    Seller.find = () => ({ select: async () => [{ ...seller, passwordHash }] });
    const response = await request('/api/sellers/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'SELLER@example.com', password: 'a-secure-test-password' }),
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.success, true);
    assert.equal(response.body.seller.email, seller.email);
    assert.ok(response.body.token);
    assert.equal(jwt.verify(response.body.token, process.env.JWT_SECRET).role, 'seller');
  });
});
