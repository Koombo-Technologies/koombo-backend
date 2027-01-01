const express = require('express');
const mongoose = require('mongoose');
const BonanzaWaitlist = require('../models/BonanzaWaitlist');
const { requireAdmin } = require('./hero');
const { sendBonanzaWelcomeEmail } = require('../services/emailService');

const router = express.Router();
const MONGODB_URI = process.env.MONGODB_URI || (process.env.NODE_ENV === 'production' ? '' : 'mongodb://localhost:27017/unimart');

async function ensureDbConnected() {
  if (mongoose.connection.readyState === 1) return true;
  if (!MONGODB_URI) throw new Error('MONGODB_URI must be configured for production.');
  await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
  return true;
}

function escapeCsv(value) {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function sendWelcome(record) {
  return sendBonanzaWelcomeEmail(record);
}

router.post('/register', async (req, res) => {
  try {
    await ensureDbConnected();
    const body = req.body || {};
    const fullName = String(body.fullName || body.name || '').trim().replace(/\s+/g, ' ');
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || body.phoneNumber || '').trim();
    if (!fullName || fullName.length > 120) return res.status(400).json({ success: false, error: 'Please enter your full name.' });
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });

    let record;
    try {
      record = await BonanzaWaitlist.create({
        fullName,
        email,
        phone,
        registrationSource: 'bonanza_campaign',
        existingFields: Object.fromEntries(Object.entries(body).filter(([key]) => !['fullName', 'name', 'email', 'phone', 'phoneNumber'].includes(key)).slice(0, 50)),
      });
    } catch (error) {
      if (error?.code === 11000) return res.status(200).json({ success: true, duplicate: true, message: 'You’re already on the Koombo list! Stay tuned for exciting updates.' });
      throw error;
    }

    record.welcomeEmailAttempts = 1;
    try {
      record.welcomeEmailMessageId = await sendWelcome(record);
      record.welcomeEmailStatus = 'sent';
      record.welcomeEmailSentAt = new Date();
      record.welcomeEmailError = '';
    } catch (error) {
      record.welcomeEmailStatus = 'failed';
      record.welcomeEmailError = 'Email delivery failed';
    }
    await record.save();

    return res.status(201).json({
      success: true,
      duplicate: false,
      message: 'You’re officially on the Koombo list! 💜\n\nThank you for joining the Koombo Bonanza. Koombo is getting ready to introduce a new way to discover, connect and shop. You’re now part of our growing early community.\n\nKeep an eye on your inbox for updates!',
      emailStatus: record.welcomeEmailStatus,
    });
  } catch (error) {
    console.error('[bonanza:register]', { errorType: error?.name || 'Error' });
    return res.status(500).json({ success: false, error: 'We could not save your registration. Please try again.' });
  }
});

router.get('/admin/stats', requireAdmin, async (_req, res) => {
  await ensureDbConnected();
  const now = new Date();
  const startToday = new Date(now); startToday.setHours(0, 0, 0, 0);
  const startWeek = new Date(startToday); startWeek.setDate(startWeek.getDate() - 6);
  const [total, today, week, sent, pending, failed] = await Promise.all([
    BonanzaWaitlist.countDocuments({}),
    BonanzaWaitlist.countDocuments({ registeredAt: { $gte: startToday } }),
    BonanzaWaitlist.countDocuments({ registeredAt: { $gte: startWeek } }),
    BonanzaWaitlist.countDocuments({ welcomeEmailStatus: 'sent' }),
    BonanzaWaitlist.countDocuments({ welcomeEmailStatus: 'pending' }),
    BonanzaWaitlist.countDocuments({ welcomeEmailStatus: 'failed' }),
  ]);
  res.json({ success: true, data: { total, today, week, sent, pending, failed } });
});

router.get('/admin/registrations', requireAdmin, async (req, res) => {
  await ensureDbConnected();
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const search = String(req.query.search || '').trim();
  const status = String(req.query.status || '').trim();
  const date = String(req.query.date || '').trim();
  const filter = {};
  if (search) filter.$or = [{ fullName: { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }, { email: { $regex: search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }];
  if (['pending', 'sent', 'failed'].includes(status)) filter.welcomeEmailStatus = status;
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) { const start = new Date(`${date}T00:00:00.000Z`); const end = new Date(start); end.setUTCDate(end.getUTCDate() + 1); filter.registeredAt = { $gte: start, $lt: end }; }
  const [items, total] = await Promise.all([BonanzaWaitlist.find(filter).sort({ registeredAt: -1 }).skip((page - 1) * limit).limit(limit).lean(), BonanzaWaitlist.countDocuments(filter)]);
  res.json({ success: true, data: items, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
});

router.get('/admin/registrations/:id', requireAdmin, async (req, res) => {
  await ensureDbConnected();
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ success: false, error: 'Registration not found.' });
  const record = await BonanzaWaitlist.findById(req.params.id).lean();
  if (!record) return res.status(404).json({ success: false, error: 'Registration not found.' });
  res.json({ success: true, data: record });
});

router.patch('/admin/registrations/:id/status', requireAdmin, async (req, res) => {
  await ensureDbConnected();
  const waitlistStatus = String(req.body?.waitlistStatus || '').trim();
  if (!['New', 'Contacted', 'Early Community Member', 'Launch Notified'].includes(waitlistStatus)) return res.status(400).json({ success: false, error: 'Invalid waitlist status.' });
  const update = { waitlistStatus };
  if (waitlistStatus === 'Contacted') update.lastContactedAt = new Date();
  const record = await BonanzaWaitlist.findByIdAndUpdate(req.params.id, { $set: update }, { new: true, runValidators: true }).lean();
  if (!record) return res.status(404).json({ success: false, error: 'Registration not found.' });
  res.json({ success: true, data: record });
});

router.post('/admin/registrations/:id/retry', requireAdmin, async (req, res) => {
  await ensureDbConnected();
  const record = await BonanzaWaitlist.findById(req.params.id);
  if (!record) return res.status(404).json({ success: false, error: 'Registration not found.' });
  if (record.welcomeEmailStatus === 'sent') return res.json({ success: true, alreadySent: true, data: record });
  record.welcomeEmailAttempts = (record.welcomeEmailAttempts || 0) + 1;
  try {
    record.welcomeEmailMessageId = await sendWelcome(record);
    record.welcomeEmailStatus = 'sent';
    record.welcomeEmailSentAt = new Date();
    record.welcomeEmailError = '';
  } catch (error) {
    record.welcomeEmailStatus = 'failed';
    record.welcomeEmailError = 'Email delivery failed';
  }
  await record.save();
  res.json({ success: record.welcomeEmailStatus === 'sent', data: record, error: record.welcomeEmailStatus === 'failed' ? record.welcomeEmailError : undefined });
});

router.get('/admin/export', requireAdmin, async (req, res) => {
  await ensureDbConnected();
  const records = await BonanzaWaitlist.find({}).sort({ registeredAt: -1 }).lean();
  const rows = [['Full Name', 'Email Address', 'Phone Number', 'Registration Date', 'Registration Source', 'Welcome Email Status', 'Waitlist Status']];
  records.forEach((r) => rows.push([r.fullName, r.email, r.phone, r.registeredAt?.toISOString(), r.registrationSource, r.welcomeEmailStatus, r.waitlistStatus]));
  const csv = rows.map((row) => row.map(escapeCsv).join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="koombo-bonanza-waitlist.csv"');
  res.send(`\ufeff${csv}`);
});

module.exports = router;
