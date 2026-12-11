const mongoose = require('mongoose');

const connectorPushSubscriptionSchema = new mongoose.Schema({
  connectorId: { type: mongoose.Schema.Types.ObjectId, ref: 'ConnectorProfile', required: true, index: true },
  endpoint: { type: String, required: true, trim: true },
  expirationTime: { type: Date, default: null },
  keys: {
    p256dh: { type: String, required: true },
    auth: { type: String, required: true },
  },
  userAgent: { type: String, trim: true, default: '' },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
});

connectorPushSubscriptionSchema.index({ connectorId: 1, endpoint: 1 }, { unique: true });

connectorPushSubscriptionSchema.pre('save', function preSave() {
  this.updatedAt = new Date();
});

module.exports = mongoose.models.ConnectorPushSubscription || mongoose.model('ConnectorPushSubscription', connectorPushSubscriptionSchema);
