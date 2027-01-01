const mongoose = require('mongoose');
const { normalizeSellerType } = require('../services/sellerStoreService');

const notificationPreferencesSchema = new mongoose.Schema({
  orders: { type: Boolean, default: true },
  messages: { type: Boolean, default: true },
  enquiries: { type: Boolean, default: true },
  productApproval: { type: Boolean, default: true },
  productRejection: { type: Boolean, default: true },
  productSold: { type: Boolean, default: true },
  account: { type: Boolean, default: true },
  announcements: { type: Boolean, default: true },
}, { _id: false });

const sellerSchema = new mongoose.Schema({
  fullName: {
    type: String,
    required: true,
    trim: true,
  },
  businessName: {
    type: String,
    trim: true,
  },
  phone: {
    type: String,
    trim: true,
  },
  email: {
    type: String,
    required: true,
    lowercase: true,
    trim: true,
  },
  // Normalized key provides atomic duplicate protection for new accounts while
  // older records remain readable until they are naturally updated.
  emailKey: { type: String, lowercase: true, trim: true, select: false },
  passwordHash: { type: String, select: false },
  authProvider: { type: String, enum: ['local', 'google'], default: 'local' },
  googleId: { type: String, select: false },
  connectorProfileId: { type: mongoose.Schema.Types.ObjectId, ref: 'ConnectorProfile', index: true, sparse: true },
  location: String,
  bio: { type: String, trim: true, maxlength: 240, default: '' },
  avatarUrl: { type: String, trim: true, maxlength: 2048, default: '' },
  coverUrl: { type: String, trim: true, maxlength: 2048, default: '' },
  // Mobile-money and bank payout data is encrypted before persistence and is
  // never included in public seller projections.
  payoutDetailsEncrypted: { type: String, select: false, default: '' },
  sellerType: {
    type: String,
    default: 'student',
    set: (value) => normalizeSellerType(value),
  },
  storeUrl: String,
  storeSlug: String,
  categories: [String],
  status: {
    type: String,
    enum: ['pending', 'active', 'rejected'],
    default: 'pending',
  },
  verificationReason: { type: String, trim: true, maxlength: 500, default: '' },
  verificationReviewedAt: { type: Date, default: null },
  verificationReviewedBy: { type: String, trim: true, maxlength: 80, default: '' },
  verificationHistory: [{
    status: { type: String, enum: ['active', 'rejected'], required: true },
    reason: { type: String, trim: true, maxlength: 500, default: '' },
    adminUsername: { type: String, trim: true, maxlength: 80, required: true },
    createdAt: { type: Date, default: Date.now },
  }],
  messagingConsent: {
    type: String,
    enum: ['requested', 'enabled', 'disabled'],
    default: 'enabled',
  },
  telegramConnected: {
    type: Boolean,
    default: false,
  },
  aiEnabled: { type: Boolean, default: true },
  notificationPreferences: { type: notificationPreferencesSchema, default: () => ({}) },
  telegramUserId: {
    type: String,
    index: true,
    sparse: true,
    unique: true,
  },
  telegramChatId: { type: String, index: true, sparse: true },
  telegramUsername: String,
  telegramFirstName: String,
  telegramLastName: String,
  // Conversation draft/state saved for Telegram-driven flows
  telegramDraft: {
    type: mongoose.Schema.Types.Mixed,
    default: null,
  },
  telegramDraftStep: {
    type: Number,
    default: 0,
  },
  telegramConnectionTokenHash: String,
  telegramConnectionTokenExpiresAt: Date,
  telegramConnectionTokenUsedAt: Date,
  telegramLinkCodeHash: String,
  telegramLinkCodeExpiresAt: Date,
  telegramLinkCodeAttempts: { type: Number, default: 0 },
  welcomeEmailSent: {
    type: Boolean,
    default: false,
  },
  welcomeEmailAttempted: {
    type: Boolean,
    default: false,
  },
  welcomeEmailSentAt: Date,
  welcomeEmailAttemptedAt: Date,
  welcomeEmailMessageId: {
    type: String,
    default: '',
  },
  welcomeEmailError: {
    type: String,
    default: '',
  },
  // Referral attribution fields
  referredByCode: { type: String, index: true, sparse: true },
  referredByConnector: { type: mongoose.Schema.Types.ObjectId, ref: 'ConnectorProfile', index: true, sparse: true },
  createdAt: {
    type: Date,
    default: Date.now,
  },
  updatedAt: {
    type: Date,
    default: Date.now,
  },
});

sellerSchema.pre('save', function() {
  if (this.isModified('email') || !this.emailKey) {
    this.emailKey = String(this.email || '').trim().toLowerCase();
  }
  this.updatedAt = new Date();
});

sellerSchema.index({ emailKey: 1 }, { unique: true, sparse: true, name: 'seller_email_key_unique' });

module.exports = mongoose.model('Seller', sellerSchema);
