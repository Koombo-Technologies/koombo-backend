const mongoose = require('mongoose');

const sellerNotificationSchema = new mongoose.Schema({
  sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', required: true },
  category: { type: String, default: 'account', maxlength: 40 },
  title: { type: String, required: true, maxlength: 140 },
  body: { type: String, required: true, maxlength: 240 },
  icon: { type: String, default: '/pwa-192.png', maxlength: 256 },
  url: { type: String, default: '/', maxlength: 512 },
  tag: { type: String, default: '', maxlength: 120 },
  dedupeKey: { type: String, default: undefined, maxlength: 120 },
  readAt: { type: Date, default: null },
}, {
  collection: 'sellernotifications',
  timestamps: { createdAt: true, updatedAt: false },
});

sellerNotificationSchema.index({ sellerId: 1, createdAt: -1 });
sellerNotificationSchema.index(
  { sellerId: 1, dedupeKey: 1 },
  { unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } },
);

module.exports = mongoose.models.SellerNotification || mongoose.model('SellerNotification', sellerNotificationSchema);