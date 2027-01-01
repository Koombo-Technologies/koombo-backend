const express = require('express');
const multer = require('multer');
const { randomUUID } = require('node:crypto');
const cloudinary = require('../config/cloudinary');
const { requireSellerAuth } = require('./seller-auth');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => {
    const type = String(file.mimetype || '').toLowerCase();
    if (type.startsWith('image/') || type.startsWith('video/')) return callback(null, true);
    return callback(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname));
  },
});

function uploadToCloudinary(file, sellerId) {
  const resourceType = file.mimetype.startsWith('video/') ? 'video' : 'image';
  const allowedFormats = resourceType === 'video'
    ? ['mp4', 'mov', 'webm', 'mkv', 'avi']
    : ['jpg', 'jpeg', 'png', 'webp', 'gif'];

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream({
      folder: `koombo/products/${resourceType}s/${sellerId}`,
      public_id: randomUUID(),
      resource_type: resourceType,
      allowed_formats: allowedFormats,
      ...(resourceType === 'image' ? { transformation: [{ width: 1600, height: 1600, crop: 'limit' }] } : {}),
    }, (error, result) => error ? reject(error) : resolve(result));
    stream.end(file.buffer);
  });
}

router.post('/upload', requireSellerAuth, (req, res, next) => {
  upload.single('file')(req, res, (error) => {
    if (!error) return next();
    const tooLarge = error.code === 'LIMIT_FILE_SIZE';
    return res.status(tooLarge ? 413 : 400).json({
      success: false,
      error: tooLarge ? 'The file exceeds the 50 MB upload limit.' : 'Only one image or video file can be uploaded at a time.',
    });
  });
}, async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, error: 'Choose a photo or video to upload.' });
  const isVideo = req.file.mimetype.startsWith('video/');
  const maxBytes = isVideo ? 50 * 1024 * 1024 : 10 * 1024 * 1024;
  if (req.file.size > maxBytes) {
    return res.status(413).json({ success: false, error: `This ${isVideo ? 'video' : 'photo'} exceeds the upload size limit.` });
  }
  if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
    return res.status(503).json({ success: false, error: 'Persistent media storage is not configured on the backend.' });
  }

  try {
    const uploaded = await uploadToCloudinary(req.file, String(req.seller._id));
    if (!uploaded?.secure_url || !uploaded.public_id) {
      return res.status(502).json({ success: false, error: 'Media storage did not return a permanent asset URL.' });
    }
    const type = uploaded.resource_type === 'video' ? 'video' : 'image';
    const media = {
      type,
      url: uploaded.secure_url,
      secure_url: uploaded.secure_url,
      public_id: uploaded.public_id,
      resource_type: type,
      format: uploaded.format || null,
      width: uploaded.width || null,
      height: uploaded.height || null,
      duration: uploaded.duration || null,
      bytes: uploaded.bytes || req.file.size,
      uploadedAt: new Date().toISOString(),
    };
    return res.status(201).json({ success: true, url: media.secure_url, media });
  } catch (error) {
    console.error('[media:upload]', error?.message || error);
    return res.status(502).json({ success: false, error: 'Media storage could not save this file. Please retry.' });
  }
});

module.exports = router;