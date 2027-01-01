const mongoose = require('mongoose');

const fcmTokenSchema = new mongoose.Schema({
  role: { type: String, enum: ['seller'], required: true, index: true },
  principalId: { type: String, required: true, index: true },
  token: { type: String, required: true },
  userAgent: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
}, { collection: 'fcmtokens' });

fcmTokenSchema.index({ role: 1, principalId: 1, token: 1 }, { unique: true });

module.exports = mongoose.models.FcmToken || mongoose.model('FcmToken', fcmTokenSchema);