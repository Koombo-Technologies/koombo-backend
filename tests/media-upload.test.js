'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.JWT_SECRET = 'media-upload-test-secret-with-at-least-32-characters';
process.env.CLOUDINARY_CLOUD_NAME = 'test-cloud';
process.env.CLOUDINARY_API_KEY = 'test-key';
process.env.CLOUDINARY_API_SECRET = 'test-secret';

const Seller = require('../models/Seller');
const cloudinary = require('../config/cloudinary');
const mediaRoutes = require('../routes/media');

const sellerId = '507f1f77bcf86cd799439011';
const sellerToken = jwt.sign({ id: sellerId, email: 'seller@example.com', role: 'seller' }, process.env.JWT_SECRET);

async function withMediaApi(run) {
  const previousReadyState = mongoose.connection.readyState;
  const previousFindById = Seller.findById;
  const previousUploadStream = cloudinary.uploader.upload_stream;
  Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
  Seller.findById = () => ({ select: async () => ({ _id: sellerId, email: 'seller@example.com', passwordHash: 'not-used-by-bearer-auth' }) });
  const uploads = [];
  cloudinary.uploader.upload_stream = (options, callback) => ({
    end(buffer) {
      uploads.push({ options, size: buffer.length });
      callback(null, {
        secure_url: `https://res.cloudinary.com/test-cloud/${options.resource_type}/upload/v123/${options.public_id}.${options.resource_type === 'video' ? 'mp4' : 'jpg'}`,
        public_id: options.public_id,
        resource_type: options.resource_type,
        format: options.resource_type === 'video' ? 'mp4' : 'jpg',
        width: options.resource_type === 'image' ? 800 : 640,
        height: options.resource_type === 'image' ? 600 : 360,
        duration: options.resource_type === 'video' ? 4.2 : undefined,
        bytes: buffer.length,
      });
    },
  });

  const app = express();
  app.use('/api/media', mediaRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const sendUpload = async ({ token, fileName = 'product.jpg', type = 'image/jpeg', contents = 'sample-media' } = {}) => {
    const form = new FormData();
    form.append('file', new Blob([contents], { type }), fileName);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/media/upload`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: form,
    });
    return { status: response.status, body: await response.json() };
  };

  try {
    await run({ sendUpload, uploads });
  } finally {
    server.closeAllConnections?.();
    server.close();
    Seller.findById = previousFindById;
    cloudinary.uploader.upload_stream = previousUploadStream;
    Object.defineProperty(mongoose.connection, 'readyState', { value: previousReadyState, configurable: true });
  }
}

test('seller media uploads require seller authentication', async () => {
  await withMediaApi(async ({ sendUpload, uploads }) => {
    const response = await sendUpload({});
    assert.equal(response.status, 401);
    assert.equal(uploads.length, 0);
  });
});

test('seller images and videos are persisted in Cloudinary and return durable metadata', async () => {
  await withMediaApi(async ({ sendUpload, uploads }) => {
    const image = await sendUpload({ token: sellerToken });
    assert.equal(image.status, 201);
    assert.match(image.body.url, /^https:\/\/res\.cloudinary\.com\/test-cloud\//);
    assert.equal(image.body.media.resource_type, 'image');
    assert.ok(image.body.media.public_id);
    assert.equal(image.body.media.width, 800);

    const video = await sendUpload({ token: sellerToken, fileName: 'short.mp4', type: 'video/mp4' });
    assert.equal(video.status, 201);
    assert.equal(video.body.media.resource_type, 'video');
    assert.equal(video.body.media.duration, 4.2);
    assert.equal(uploads.length, 2);
    assert.match(uploads[0].options.folder, new RegExp(sellerId));
    assert.equal(uploads[1].options.resource_type, 'video');
  });
});