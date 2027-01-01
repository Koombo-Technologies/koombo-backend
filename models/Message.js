const mongoose = require('mongoose');

const messageSchema = new mongoose.Schema({
  conversationId: { type: mongoose.Schema.Types.Mixed, required: true, index: true },
  senderType: { type: String, enum: ['buyer', 'seller', 'system'], required: true },
  senderId: { type: mongoose.Schema.Types.Mixed, required: true, index: true },
  text: { type: String },
  attachments: [{ type: String }],
  channel: { type: String, enum: ['koombo', 'telegram', 'whatsapp'], default: 'koombo' },
  externalId: { type: String, index: true, sparse: true },
  clientMutationId: { type: String, trim: true, maxlength: 100 },
  createdAt: { type: Date, default: Date.now },
  deliveredAt: { type: Date, default: null },
  readAt: { type: Date, default: null }
}, { collection: 'messages', timestamps: true });

messageSchema.index({ conversationId: 1, createdAt: -1 });
messageSchema.index(
  { senderId: 1, clientMutationId: 1 },
  { unique: true, partialFilterExpression: { clientMutationId: { $type: 'string' } } },
);

module.exports = mongoose.models.Message || mongoose.model('Message', messageSchema);
