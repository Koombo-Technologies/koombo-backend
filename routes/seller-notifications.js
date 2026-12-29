'use strict';

const express = require('express');
const mongoose = require('mongoose');
const Seller = require('../models/Seller');
const { requireAdmin } = require('./hero');
const pushNotificationService = require('../services/pushNotificationService');

const router = express.Router();

function cleanText(value, maxLength) {
  return typeof value === 'string' ? value.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, maxLength) : '';
}

function sendAdminPush({ sellerId, category, title, body, tag }) {
  return pushNotificationService.sendTo({
    role: 'seller',
    principalId: String(sellerId),
    category,
    payload: {
      title,
      body,
      tag,
      url: `/seller/dashboard/${encodeURIComponent(String(sellerId))}?tab=Profile`,
      timestamp: Date.now(),
    },
  });
}

router.post('/announcement', requireAdmin, async (req, res) => {
  const title = cleanText(req.body?.title, 80);
  const body = cleanText(req.body?.body, 180);
  if (!title || !body) return res.status(400).json({ success: false, error: 'A title and message are required.' });

  try {
    const cursor = Seller.find({ status: { $ne: 'rejected' } }).select('_id').lean().cursor();
    let targeted = 0;
    let delivered = 0;
    for await (const seller of cursor) {
      targeted += 1;
      try {
        const result = await sendAdminPush({
          sellerId: seller._id,
          category: 'announcements',
          title,
          body,
          tag: `koombo-announcement-${cryptoTag(title, body)}`,
        });
        delivered += result.sent;
      } catch (error) {
        console.warn('[push] announcement delivery failed:', error?.message || error);
      }
    }
    return res.json({ success: true, targeted, delivered });
  } catch (error) {
    console.error('[push] announcement dispatch failed:', error?.message || error);
    return res.status(500).json({ success: false, error: 'Unable to send the announcement.' });
  }
});

router.post('/seller/:sellerId/account-update', requireAdmin, async (req, res) => {
  const { sellerId } = req.params;
  const title = cleanText(req.body?.title, 80);
  const body = cleanText(req.body?.body, 180);
  if (!mongoose.isValidObjectId(sellerId)) return res.status(400).json({ success: false, error: 'A valid seller ID is required.' });
  if (!title || !body) return res.status(400).json({ success: false, error: 'A title and message are required.' });

  try {
    const seller = await Seller.findById(sellerId).select('_id').lean();
    if (!seller) return res.status(404).json({ success: false, error: 'Seller not found.' });
    const result = await sendAdminPush({
      sellerId,
      category: 'account',
      title,
      body,
      tag: `koombo-account-${sellerId}-${Date.now()}`,
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    console.error('[push] seller account update delivery failed:', error?.message || error);
    return res.status(500).json({ success: false, error: 'Unable to send the account update.' });
  }
});

function cryptoTag(title, body) {
  // Stable, non-sensitive identifier so repeated announcement dispatches replace the same visible notification.
  const value = `${title}\n${body}`;
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0;
  return Math.abs(hash).toString(36);
}

module.exports = router;
