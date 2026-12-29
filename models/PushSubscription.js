const mongoose = require('mongoose');

const pushSubscriptionSchema = new mongoose.Schema({
  role: { type: String, enum: ['seller', 'buyer'], required: true, index: true },
  principalId: { type: String, required: true, index: true },
  endpoint: { type: String, required: true },
  expirationTime: { type: Date, default: null },
  keys: {
    p256dh: { type: String, required: true },
    auth: { type: String, required: true },
  },
  userAgent: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
}, { collection: 'pushsubscriptions' });

pushSubscriptionSchema.index({ role: 1, principalId: 1, endpoint: 1 }, { unique: true });
pushSubscriptionSchema.pre('save', function preSave() { this.updatedAt = new Date(); });

module.exports = mongoose.models.PushSubscription || mongoose.model('PushSubscription', pushSubscriptionSchema);
