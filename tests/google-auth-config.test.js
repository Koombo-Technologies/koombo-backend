'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getConfiguredGoogleClientIds } = require('../services/googleAuthService');

const names = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_IDS', 'NEXT_PUBLIC_GOOGLE_CLIENT_ID', 'CONNECTOR_GOOGLE_CLIENT_ID'];
const originalValues = Object.fromEntries(names.map((name) => [name, process.env[name]]));

test('Google verification accepts only explicitly configured client audiences', () => {
  for (const name of names) delete process.env[name];
  assert.deepEqual(getConfiguredGoogleClientIds(), []);

  process.env.GOOGLE_CLIENT_ID = 'seller-client.apps.googleusercontent.com';
  process.env.GOOGLE_CLIENT_IDS = 'seller-client.apps.googleusercontent.com,connector-client.apps.googleusercontent.com';
  process.env.CONNECTOR_GOOGLE_CLIENT_ID = 'connector-client.apps.googleusercontent.com';
  process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID = 'replace-with-client-id.apps.googleusercontent.com';
  assert.deepEqual(getConfiguredGoogleClientIds(), [
    'seller-client.apps.googleusercontent.com',
    'connector-client.apps.googleusercontent.com',
  ]);
});

test.after(() => {
  for (const name of names) {
    if (originalValues[name] === undefined) delete process.env[name];
    else process.env[name] = originalValues[name];
  }
});
