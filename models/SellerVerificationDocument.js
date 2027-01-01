const mongoose = require('mongoose');

const sellerVerificationDocumentSchema = new mongoose.Schema({
  sellerId: { type: mongoose.Schema.Types.ObjectId, ref: 'Seller', required: true, index: true },
  originalName: { type: String, required: true, maxlength: 180 },
  mimeType: { type: String, enum: ['application/pdf', 'image/jpeg', 'image/png'], required: true },
  size: { type: Number, required: true, max: 5 * 1024 * 1024 },
  data: { type: Buffer, required: true, select: false },
  uploadedAt: { type: Date, default: Date.now },
}, { collection: 'sellerverificationdocuments' });

sellerVerificationDocumentSchema.index({ sellerId: 1, uploadedAt: -1 });

module.exports = mongoose.models.SellerVerificationDocument || mongoose.model('SellerVerificationDocument', sellerVerificationDocumentSchema);