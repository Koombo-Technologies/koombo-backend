'use strict';

const mongoose = require('mongoose');

const emailOutboxSchema = new mongoose.Schema({
  event: { type: String, required: true, enum: ['welcome'] },
  accountType: { type: String, required: true, enum: ['general', 'seller', 'connector'] },
  recipient: { type: String, required: true, lowercase: true, trim: true },
  userId: { type: mongoose.Schema.Types.ObjectId, required: false },
  userModel: { type: String, enum: ['Seller', 'ConnectorProfile'], required: false },
  variables: { type: mongoose.Schema.Types.Mixed, default: {} },
  idempotencyKey: { type: String, required: true, unique: true, index: true },
  status: { type: String, enum: ['pending', 'sending', 'sent', 'failed'], default: 'pending', index: true },
  attempts: { type: Number, default: 0 },
  nextAttemptAt: { type: Date, default: Date.now, index: true },
  messageId: { type: String, default: '' },
  lastErrorType: { type: String, default: '' },
  sentAt: Date,
}, { timestamps: true, collection: 'email_outbox' });

emailOutboxSchema.index({ status: 1, nextAttemptAt: 1, createdAt: 1 });

module.exports = mongoose.models.EmailOutbox || mongoose.model('EmailOutbox', emailOutboxSchema);
