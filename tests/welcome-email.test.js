const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildSellerWelcomeTemplateVariables,
  buildGeneralWelcomeTemplateVariables,
} = require('../services/emailService');

test('buildSellerWelcomeTemplateVariables returns the published template variables', () => {
  const seller = {
    _id: '64e1d2c3f5a9b0d2aa123456',
    fullName: 'Jane Doe',
    businessName: 'Doe Boutique',
    email: 'jane@example.com',
    phone: '+233123456789',
    location: 'Accra',
    categories: ['Fashion', 'Beauty'],
  };

  const payload = buildSellerWelcomeTemplateVariables(seller);

  assert.deepEqual(Object.keys(payload).sort(), ['DASHBOARD_URL', 'firstName']);
  assert.equal(payload.firstName, 'Jane');
  assert.equal(payload.DASHBOARD_URL, process.env.KOOMBO_SELLER_DASHBOARD_URL || process.env.SELLER_DASHBOARD_URL || process.env.SELLER_APP_URL || '');
});

test('buildGeneralWelcomeTemplateVariables returns a complete general welcome payload', () => {
  const user = {
    fullName: 'John Smith',
    email: 'john@example.com',
  };

  const payload = buildGeneralWelcomeTemplateVariables(user);

  assert.equal(payload.FULL_NAME, 'John Smith');
  assert.equal(payload.EMAIL, 'john@example.com');
});

test('buildSellerWelcomeTemplateVariables returns the same payload for duplicate sellers', () => {
  const seller = {
    _id: '64e1d2c3f5a9b0d2aa123456',
    fullName: 'Jane Doe',
    businessName: 'Doe Boutique',
    email: 'jane@example.com',
    phone: '+233123456789',
    location: 'Accra',
    categories: ['Fashion', 'Beauty'],
  };

  const payload1 = buildSellerWelcomeTemplateVariables(seller);
  const payload2 = buildSellerWelcomeTemplateVariables(seller);

  assert.deepEqual(payload1, payload2);
});

test('buildGeneralWelcomeTemplateVariables uses signup name and email', () => {
  const payload = buildGeneralWelcomeTemplateVariables({
    fullName: 'Ama Mensah',
    email: 'AMA@example.com',
  });

  assert.equal(payload.FIRST_NAME, 'Ama');
  assert.equal(payload.EMAIL, 'ama@example.com');
});
