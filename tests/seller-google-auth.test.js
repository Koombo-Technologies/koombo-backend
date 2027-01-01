'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const Seller = require('../models/Seller');
const googleAuth = require('../services/googleAuthService');
const emailRouter = require('../services/emailRouter');

process.env.JWT_SECRET = 'seller-google-auth-test-secret-with-at-least-32-characters';

const identity = { id: 'google-subject-123', email: 'seller@example.com', fullName: 'Google Seller' };
const originalVerify = googleAuth.verifyGoogleCredential;
const originalWelcome = emailRouter.enqueueWelcomeEmail;
const originalCreate = Seller.create;
const originalFindOne = Seller.findOne;

googleAuth.verifyGoogleCredential = async (credential) => {
  if (credential !== 'valid-test-credential') throw Object.assign(new Error('Invalid test credential.'), { status: 401 });
  return identity;
};
emailRouter.enqueueWelcomeEmail = async () => ({ sent: true });
const registeredRoute = require('../routes/seller-auth');

function makeSeller(overrides = {}) {
  return {
    _id: '507f1f77bcf86cd799439011',
    email: identity.email,
    fullName: identity.fullName,
    businessName: 'Seller Shop',
    phone: '0241234567',
    location: 'Accra',
    categories: ['Fashion'],
    status: 'pending',
    authProvider: 'google',
    googleId: identity.id,
    passwordHash: undefined,
    async save() {},
    toObject() { return { ...this }; },
    ...overrides,
  };
}

async function withGoogleApi(run) {
  const previousReadyState = mongoose.connection.readyState;
  Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
  const app = express();
  app.use(express.json());
  app.use('/api/sellers/auth', registeredRoute);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const request = async (body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/sellers/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    await run(request);
  } finally {
    server.closeAllConnections?.();
    server.close();
    Seller.findOne = originalFindOne;
    Seller.create = originalCreate;
    emailRouter.enqueueWelcomeEmail = originalWelcome;
    googleAuth.verifyGoogleCredential = originalVerify;
    Object.defineProperty(mongoose.connection, 'readyState', { value: previousReadyState, configurable: true });
  }
}

test('Google sign-in returns a session for an existing seller', async () => {
  await withGoogleApi(async (request) => {
    const seller = makeSeller({ googleId: undefined, authProvider: 'local', passwordHash: 'existing-password-hash' });
    Seller.findOne = () => ({ select: async () => seller });
    const response = await request({ credential: 'valid-test-credential' });
    assert.equal(response.status, 200);
    assert.equal(response.body.seller.email, identity.email);
    assert.ok(response.body.token);
    assert.equal(seller.googleId, identity.id);
  });
});

test('unknown Google sign-in directs new users to seller registration', async () => {
  await withGoogleApi(async (request) => {
    Seller.findOne = () => ({ select: async () => null });
    const response = await request({ credential: 'valid-test-credential' });
    assert.equal(response.status, 409);
    assert.equal(response.body.code, 'SELLER_REGISTRATION_REQUIRED');
  });
});

test('Google registration creates a seller and immediately returns a session', async () => {
  await withGoogleApi(async (request) => {
    Seller.findOne = () => ({ select: async () => null });
    Seller.create = async (data) => makeSeller({ ...data, _id: '507f1f77bcf86cd799439012' });
    const response = await request({
      credential: 'valid-test-credential',
      fullName: identity.fullName,
      email: identity.email,
      businessName: 'Seller Shop',
      phone: '0241234567',
      location: 'Accra',
      categories: ['Fashion'],
    });
    assert.equal(response.status, 201);
    assert.equal(response.body.seller.email, identity.email);
    assert.ok(response.body.token);
  });
});

test('Google registration race recovers by signing into the existing account', async () => {
  await withGoogleApi(async (request) => {
    let lookup = 0;
    const seller = makeSeller();
    Seller.findOne = () => ({ select: async () => (++lookup === 1 ? null : seller) });
    Seller.create = async () => { throw Object.assign(new Error('Duplicate seller key.'), { code: 11000 }); };
    const response = await request({
      credential: 'valid-test-credential',
      fullName: identity.fullName,
      email: identity.email,
      businessName: 'Seller Shop',
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.seller.email, identity.email);
    assert.ok(response.body.token);
  });
});
