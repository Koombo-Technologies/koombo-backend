'use strict';

// Registration handlers enqueue exactly one welcome job after creating a new account.
const { enqueueWelcomeEmail } = require('./emailOutboxService');

module.exports = { enqueueWelcomeEmail };
