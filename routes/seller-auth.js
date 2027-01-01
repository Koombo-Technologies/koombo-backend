const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const crypto = require('node:crypto');
const multer = require('multer');
const cloudinary = require('../config/cloudinary');
const Seller = require('../models/Seller');
const Listing = require('../models/Listing');
const SellerVerificationDocument = require('../models/SellerVerificationDocument');
const PushSubscription = require('../models/PushSubscription');
const FcmToken = require('../models/FcmToken');
const SellerNotification = require('../models/SellerNotification');
const pushNotificationService = require('../services/pushNotificationService');
const { getFirebaseMessaging } = require('../services/firebaseAdmin');
const { buildSellerStoreUrl } = require('../services/sellerStoreService');
const { enqueueWelcomeEmail } = require('../services/emailRouter');
const { verifyGoogleCredential } = require('../services/googleAuthService');
const { requireAdmin } = require('./hero');

const router = express.Router();
const configuredJwtSecret = String(process.env.JWT_SECRET || '').trim();
if (process.env.NODE_ENV === 'production' && configuredJwtSecret.length < 32) {
  throw new Error('Production JWT_SECRET must be configured with at least 32 characters.');
}
const JWT_SECRET = configuredJwtSecret || 'dev-secret';
const TOKEN_EXPIRES_IN = '30d';
const MONGODB_URI = process.env.MONGODB_URI || (process.env.NODE_ENV === 'production' ? '' : 'mongodb://localhost:27017/unimart');
const profileImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => callback(null, Boolean(file.mimetype && file.mimetype.startsWith('image/'))),
});
const verificationDocumentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, callback) => callback(null, ['application/pdf', 'image/jpeg', 'image/png'].includes(file.mimetype)),
});
const PUSH_NOTIFICATION_CATEGORIES = ['orders', 'messages', 'enquiries', 'productApproval', 'productRejection', 'productSold', 'account', 'announcements'];

function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+@\-\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function sendSellerCsv(res, sellers) {
  const headers = ['Name', 'Email', 'Business name', 'Phone', 'Location', 'Seller type', 'Status', 'Auth provider', 'Categories', 'Store URL', 'Telegram connected', 'Joined at', 'Updated at'];
  const rows = sellers.map((seller) => [
    seller.fullName, seller.email, seller.businessName, seller.phone, seller.location,
    seller.sellerType, seller.status, seller.authProvider,
    (seller.categories || []).join('; '), seller.storeUrl, Boolean(seller.telegramConnected),
    seller.createdAt?.toISOString?.() || seller.createdAt,
    seller.updatedAt?.toISOString?.() || seller.updatedAt,
  ]);
  const content = [headers, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="koombo-seller-emails.csv"',
    'Cache-Control': 'private, no-store',
  });
  return res.send(`\uFEFF${content}`);
}

function emailPattern(email) {
  return { $regex: `^${String(email).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' };
}

function sellerNotificationPreferences(seller) {
  const saved = seller?.notificationPreferences?.toObject?.() || seller?.notificationPreferences || {};
  return Object.fromEntries(PUSH_NOTIFICATION_CATEGORIES.map((category) => [category, saved[category] !== false]));
}

function publicSeller(seller) {
  return {
    id: String(seller._id),
    _id: String(seller._id),
    fullName: seller.fullName || '',
    businessName: seller.businessName || '',
    phone: seller.phone || '',
    email: seller.email || '',
    bio: seller.bio || '',
    avatarUrl: seller.avatarUrl || '',
    coverUrl: seller.coverUrl || '',
    location: seller.location || '',
    categories: Array.isArray(seller.categories) ? seller.categories : [],
    sellerType: seller.sellerType || 'student',
    status: seller.status || 'pending',
    verificationReason: seller.verificationReason || '',
    verificationReviewedAt: seller.verificationReviewedAt || null,
    messagingConsent: seller.messagingConsent || 'enabled',
    storeUrl: seller.storeUrl || '',
    storeSlug: seller.storeSlug || '',
    telegramConnected: Boolean(seller.telegramConnected),
  };
}

async function ensureDbConnected() {
  if (mongoose.connection.readyState === 1) return true;
  if (!MONGODB_URI) {
    console.error('[seller-auth:database] MONGODB_URI is not configured in production.');
    return false;
  }
  try {
    await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    return true;
  } catch (error) {
    console.error('[seller-auth:database]', error?.message || error);
    return false;
  }
}

function payoutEncryptionKey() {
  const secret = String(process.env.SELLER_PRIVATE_DATA_KEY || JWT_SECRET || '').trim();
  if (!secret) throw new Error('Seller private-data encryption is not configured.');
  return crypto.createHash('sha256').update('koombo:seller-payout:v1:').update(secret).digest();
}

function encryptPayoutDetails(details) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', payoutEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(details), 'utf8'), cipher.final()]);
  return `v1.${iv.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptPayoutDetails(value) {
  if (!value) return null;
  const [version, ivText, tagText, encryptedText] = String(value).split('.');
  if (version !== 'v1' || !ivText || !tagText || !encryptedText) throw new Error('Stored payout details have an unsupported format.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', payoutEncryptionKey(), Buffer.from(ivText, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(encryptedText, 'base64url')), decipher.final()]).toString('utf8');
  return JSON.parse(decrypted);
}

function createSellerToken(seller) {
  return jwt.sign({ id: seller._id, email: seller.email, role: 'seller' }, JWT_SECRET, { expiresIn: TOKEN_EXPIRES_IN });
}

function sessionPayload(seller) {
  const profile = publicSeller(seller);
  const token = createSellerToken(seller);
  return { success: true, token, sellerToken: token, sellerId: String(seller._id), seller: profile, user: { ...profile, name: profile.fullName, role: 'seller' } };
}

function hasSellerAuthorization(req) {
  return /^Bearer\s+/i.test(String(req.get('authorization') || ''));
}

async function authenticate(req) {
  const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  try {
    const claims = jwt.verify(token, JWT_SECRET);
    if (claims.role !== 'seller' || !claims.id) return null;
    return await Seller.findById(claims.id).select('+passwordHash');
  } catch {
    return null;
  }
}

async function requireSellerAuth(req, res, next) {
  if (!hasSellerAuthorization(req)) return res.status(401).json({ success: false, error: 'Seller sign-in required.' });
  if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });
  const seller = await authenticate(req);
  if (!seller) return res.status(401).json({ success: false, error: 'Seller sign-in required.' });
  req.seller = seller;
  return next();
}

router.post('/register', async (req, res) => {
  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });
    const body = req.body || {};
    const googleIdentity = body.googleIdToken ? await verifyGoogleCredential(String(body.googleIdToken)) : null;
    const email = googleIdentity?.email || String(body.email || '').trim().toLowerCase();
    const fullName = String(body.fullName || body.name || googleIdentity?.fullName || '').trim();
    const businessName = String(body.businessName || '').trim();
    const password = String(body.password || '');
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ success: false, error: 'Enter a valid email address.' });
    if (!fullName || !businessName) return res.status(400).json({ success: false, error: 'Your name and business name are required.' });
    if (!googleIdentity && password.length < 8) return res.status(400).json({ success: false, error: 'Password must be at least 8 characters.' });
    if (googleIdentity && body.email && String(body.email).trim().toLowerCase() !== email) return res.status(400).json({ success: false, error: 'Use the verified Google email for this account.' });

    const existingSeller = await Seller.findOne({ email: emailPattern(email) }).select('_id').lean();
    if (existingSeller) return res.status(409).json({ success: false, error: 'A seller account already exists for this email. Sign in to open your dashboard.' });

    const referredByCode = String(body.referredByCode || '').trim();
    let referrer = null;
    if (referredByCode) {
      const ConnectorProfile = require('../models/ConnectorProfile');
      referrer = await ConnectorProfile.findOne({ referralCode: referredByCode }).select('_id').lean();
      if (!referrer) return res.status(400).json({ success: false, error: 'This seller invitation is no longer valid.' });
    }

    const sellerData = {
      fullName,
      businessName,
      phone: String(body.phone || '').trim() || undefined,
      email,
      location: String(body.location || '').trim() || undefined,
      categories: Array.isArray(body.categories) ? body.categories.map((value) => String(value).trim()).filter(Boolean).slice(0, 10) : body.category ? [String(body.category).trim()] : [],
      sellerType: body.sellerType || 'vendor',
      status: 'pending',
      messagingConsent: 'requested',
      telegramConnected: false,
      authProvider: googleIdentity ? 'google' : 'local',
      ...(googleIdentity ? { googleId: googleIdentity.id } : { passwordHash: await bcrypt.hash(password, 10) }),
      ...(referrer ? { referredByConnector: referrer._id, referredByCode } : {}),
    };
    const seller = await Seller.create(sellerData);
    seller.storeUrl = buildSellerStoreUrl(seller, process.env.FRONTEND_URL || 'http://localhost:3000').toString();
    seller.storeSlug = String(seller._id);
    await seller.save();
    await enqueueWelcomeEmail({ accountType: 'seller', user: seller.toObject(), model: Seller });

    if (referrer) {
      try {
        const Referral = require('../models/Referral');
        const visitorId = String(body.referralVisitorId || '').trim();
        if (/^[a-zA-Z0-9_-]{12,100}$/.test(visitorId)) {
          await Referral.findOneAndUpdate(
            { referralCode: referredByCode, visitorId },
            { $set: { connectorId: referrer._id, businessId: seller._id, convertedAt: new Date() }, $setOnInsert: { clickedAt: new Date(), createdAt: new Date() } },
            { upsert: true, new: true, setDefaultsOnInsert: true },
          );
        } else {
          await Referral.create({ referralCode: referredByCode, connectorId: referrer._id, businessId: seller._id, convertedAt: new Date() });
        }
      } catch (error) {
        console.warn('[seller-auth:referral]', error?.message || error);
      }
    }
    return res.status(201).json(sessionPayload(seller));
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ success: false, error: 'A seller account already exists for this email.' });
    if (error?.status) return res.status(error.status).json({ success: false, error: error.message });
    console.error('[seller-auth:register]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to create your seller account.' });
  }
});

router.post('/login', async (req, res) => {
  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!email || !password) return res.status(400).json({ success: false, error: 'Email and password are required.' });
    const sellers = await Seller.find({ email: emailPattern(email) }).select('+passwordHash');
    let matchingSeller = null;
    for (const candidate of sellers) {
      if (candidate.passwordHash && await bcrypt.compare(password, candidate.passwordHash)) {
        matchingSeller = candidate;
        break;
      }
    }
    if (matchingSeller) {
      return res.json(sessionPayload(matchingSeller));
    }

    // Older seller signups created a ConnectorProfile and a Seller profile.
    // Some existing records have the valid password hash only on the linked
    // connector. Accept that verified password and copy its hash onto Seller
    // so subsequent sign-ins use the seller record directly.
    const ConnectorProfile = require('../models/ConnectorProfile');
    const connector = await ConnectorProfile.findOne({ email: emailPattern(email) }).select('+passwordHash');
    if (connector?.passwordHash && await bcrypt.compare(password, connector.passwordHash)) {
      const linkedSeller = await Seller.findOne({
        $or: [{ connectorProfileId: connector._id }, { _id: connector.sellerId }, { email }],
      }).select('+passwordHash');
      if (linkedSeller) {
        linkedSeller.passwordHash = connector.passwordHash;
        await linkedSeller.save();
        return res.json(sessionPayload(linkedSeller));
      }
      return res.status(403).json({ success: false, error: 'This email belongs to a connector account without a seller profile. Create a seller account to continue.' });
    }

    if ((sellers.some((candidate) => candidate.authProvider === 'google') || connector?.authProvider === 'google') && !matchingSeller) {
      return res.status(401).json({ success: false, error: 'This account uses Google sign-in. Choose “Continue with Google” to sign in.' });
    }
    return res.status(401).json({ success: false, error: 'Invalid email or password.' });
  } catch (error) {
    console.error('[seller-auth:login]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to sign in.' });
  }
});

router.post('/google', async (req, res) => {
  let identity;
  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });
    const body = req.body || {};
    identity = await verifyGoogleCredential(String(body.googleIdToken || body.idToken || body.id_token || body.credential || ''));
    let seller = await Seller.findOne({ email: emailPattern(identity.email) }).select('+passwordHash +googleId');

    if (!seller) {
      const fullName = String(body.fullName || body.name || identity.fullName || '').trim();
      const businessName = String(body.businessName || '').trim();
      const suppliedEmail = String(body.email || '').trim().toLowerCase();
      if (suppliedEmail && suppliedEmail !== identity.email) {
        return res.status(400).json({ success: false, error: 'Use the verified Google email for this account.' });
      }
      if (!fullName || !businessName) {
        return res.status(409).json({ success: false, code: 'SELLER_REGISTRATION_REQUIRED', error: 'No seller account is linked to this Google account. Continue to seller setup to register.' });
      }

      seller = await Seller.create({
        fullName,
        businessName,
        phone: String(body.phone || '').trim() || undefined,
        email: identity.email,
        location: String(body.location || '').trim() || undefined,
        categories: Array.isArray(body.categories) ? body.categories.map((value) => String(value).trim()).filter(Boolean).slice(0, 10) : [],
        sellerType: body.sellerType || 'vendor',
        status: 'pending',
        messagingConsent: 'requested',
        telegramConnected: false,
        authProvider: 'google',
        googleId: identity.id,
        aiEnabled: true,
      });
      seller.storeUrl = buildSellerStoreUrl(seller, process.env.FRONTEND_URL || 'http://localhost:3000').toString();
      seller.storeSlug = String(seller._id);
      await seller.save();
      await enqueueWelcomeEmail({ accountType: 'seller', user: seller.toObject(), model: Seller });
      return res.status(201).json(sessionPayload(seller));
    }

    if (seller.googleId && seller.googleId !== identity.id) return res.status(401).json({ success: false, error: 'This Google account is not linked to the seller account.' });
    if (!seller.googleId) seller.googleId = identity.id;
    if (!seller.passwordHash) seller.authProvider = 'google';
    await seller.save();
    return res.json(sessionPayload(seller));
  } catch (error) {
    if (error?.code === 11000 && identity?.email) {
      try {
        const existing = await Seller.findOne({ email: emailPattern(identity.email) }).select('+passwordHash +googleId');
        if (existing && (!existing.googleId || existing.googleId === identity.id)) {
          existing.googleId = identity.id;
          if (!existing.passwordHash) existing.authProvider = 'google';
          await existing.save();
          return res.json(sessionPayload(existing));
        }
        if (existing?.googleId && existing.googleId !== identity.id) {
          return res.status(401).json({ success: false, error: 'This Google account is not linked to the seller account.' });
        }
      } catch (recoveryError) {
        console.error('[seller-auth:google:duplicate-recovery]', recoveryError?.stack || recoveryError);
      }
      return res.status(409).json({ success: false, code: 'SELLER_ACCOUNT_EXISTS', error: 'A seller account already exists for this Google email. Try signing in again.' });
    }
    if (error?.status) return res.status(error.status).json({ success: false, error: error.message });
    console.error('[seller-auth:google]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Google sign-in failed.' });
  }
});

router.get('/admin/sellers/export.csv', requireAdmin, async (_req, res) => {
  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });
    const sellers = await Seller.find({}).select('fullName email businessName phone location sellerType status authProvider categories storeUrl telegramConnected createdAt updatedAt').sort({ createdAt: -1 }).lean();
    return sendSellerCsv(res, sellers);
  } catch (error) {
    console.error('[seller-auth:admin-sellers-export]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to export seller accounts.' });
  }
});

router.post('/admin/sellers', requireAdmin, async (req, res) => {
  const fullName = String(req.body?.fullName || '').trim();
  const businessName = String(req.body?.businessName || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const phone = String(req.body?.phone || '').trim();
  const location = String(req.body?.location || '').trim();
  const sellerType = String(req.body?.sellerType || 'vendor').trim().toLowerCase();
  if (fullName.length < 2 || fullName.length > 120) return res.status(400).json({ success: false, error: 'Name must be between 2 and 120 characters.' });
  if (businessName.length < 2 || businessName.length > 160) return res.status(400).json({ success: false, error: 'Business name must be between 2 and 160 characters.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ success: false, error: 'Enter a valid email address.' });
  if (password.length < 8 || password.length > 128) return res.status(400).json({ success: false, error: 'Password must be between 8 and 128 characters.' });
  if (phone.length > 40 || location.length > 160) return res.status(400).json({ success: false, error: 'Phone or location is too long.' });
  if (!['student', 'vendor'].includes(sellerType)) return res.status(400).json({ success: false, error: 'Choose a valid seller type.' });

  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });
    if (await Seller.exists({ email: emailPattern(email) })) return res.status(409).json({ success: false, error: 'A seller account already exists for this email.' });
    const seller = await Seller.create({
      fullName,
      businessName,
      email,
      phone: phone || undefined,
      location: location || undefined,
      sellerType,
      status: 'pending',
      authProvider: 'local',
      passwordHash: await bcrypt.hash(password, 12),
    });
    seller.storeUrl = buildSellerStoreUrl(seller, process.env.FRONTEND_URL || 'http://localhost:3000').toString();
    seller.storeSlug = String(seller._id);
    await seller.save();
    try {
      await enqueueWelcomeEmail({ accountType: 'seller', user: seller.toObject(), model: Seller });
    } catch (emailError) {
      console.warn('[seller-auth:admin-create-welcome-email]', emailError?.message || emailError);
    }
    return res.status(201).json({ success: true, seller: publicSeller(seller), message: 'Seller account created. It is awaiting verification.' });
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ success: false, error: 'A seller account already exists for this email.' });
    console.error('[seller-auth:admin-seller-create]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to create the seller account.' });
  }
});

router.get('/admin/sellers', requireAdmin, async (req, res) => {
  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim().toLowerCase();

    const filter = {};
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pattern = new RegExp(escaped, 'i');
      filter.$or = [{ fullName: pattern }, { businessName: pattern }, { email: pattern }, { phone: pattern }, { location: pattern }];
    }
    if (status && ['pending', 'active', 'rejected'].includes(status)) filter.status = status;

    const [items, total, statusCounts, overallTotal] = await Promise.all([
      Seller.find(filter).select('+googleId').sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Seller.countDocuments(filter),
      Seller.aggregate([{ $group: { _id: { $ifNull: ['$status', 'pending'] }, count: { $sum: 1 } } }]),
      Seller.countDocuments({}),
    ]);
    const documentCounts = items.length ? await SellerVerificationDocument.aggregate([
      { $match: { sellerId: { $in: items.map((item) => item._id) } } },
      { $group: { _id: '$sellerId', count: { $sum: 1 } } },
    ]) : [];
    const documentsBySeller = new Map(documentCounts.map((entry) => [String(entry._id), entry.count]));
    const sellersWithDocumentCounts = items.map((item) => ({ ...item, verificationDocumentCount: documentsBySeller.get(String(item._id)) || 0 }));

    const counts = { total: overallTotal, active: 0, pending: 0, rejected: 0 };
    statusCounts.forEach((row) => {
      const key = String(row._id || '').toLowerCase();
      if (key === 'active') counts.active = row.count;
      if (key === 'pending') counts.pending = row.count;
      if (key === 'rejected') counts.rejected = row.count;
    });

    return res.json({ success: true, data: sellersWithDocumentCounts, items: sellersWithDocumentCounts, total, count: overallTotal, page, limit, pages: Math.ceil(total / limit), counts });
  } catch (error) {
    console.error('[seller-auth:admin-sellers]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to load seller records.' });
  }
});

router.get('/admin/sellers/:id', requireAdmin, async (req, res) => {
  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });
    const seller = await Seller.findById(req.params.id).select('+googleId').lean();
    if (!seller) return res.status(404).json({ success: false, error: 'Seller not found.' });
    const verificationDocuments = await SellerVerificationDocument.find({ sellerId: seller._id })
      .select('originalName mimeType size uploadedAt')
      .sort({ uploadedAt: -1 })
      .lean();
    const documents = verificationDocuments.map((document) => ({
      id: String(document._id),
      name: document.originalName,
      mimeType: document.mimeType,
      size: document.size,
      uploadedAt: document.uploadedAt,
      url: `/api/sellers/auth/admin/sellers/${encodeURIComponent(String(seller._id))}/verification-documents/${encodeURIComponent(String(document._id))}`,
    }));
    const sellerWithDocuments = { ...seller, verificationDocuments: documents };
    return res.json({ success: true, data: sellerWithDocuments, seller: sellerWithDocuments });
  } catch (error) {
    if (error?.name === 'CastError') return res.status(404).json({ success: false, error: 'Seller not found.' });
    console.error('[seller-auth:admin-seller]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to load seller details.' });
  }
});

router.delete('/admin/sellers/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) return res.status(400).json({ success: false, error: 'A valid seller ID is required.' });
  try {
    if (!(await ensureDbConnected())) return res.status(503).json({ success: false, error: 'Seller database is unavailable.' });
    const seller = await Seller.findById(id).select('_id email connectorProfileId').lean();
    if (!seller) return res.status(404).json({ success: false, error: 'Seller not found.' });

    const sellerId = String(seller._id);
    const ConnectorProfile = require('../models/ConnectorProfile');
    const TelegramConnectState = require('../models/TelegramConnectState');
    await Promise.all([
      Listing.deleteMany({ $or: [{ sellerId: seller._id }, { sellerEmail: emailPattern(seller.email) }] }),
      SellerVerificationDocument.deleteMany({ sellerId: seller._id }),
      PushSubscription.deleteMany({ role: 'seller', principalId: sellerId }),
      FcmToken.deleteMany({ role: 'seller', principalId: sellerId }),
      SellerNotification.deleteMany({ sellerId: seller._id }),
      TelegramConnectState.deleteMany({ sellerId: seller._id }),
      ConnectorProfile.deleteMany({ $or: [{ sellerId: seller._id }, ...(seller.connectorProfileId ? [{ _id: seller.connectorProfileId }] : [])] }),
    ]);
    await Seller.deleteOne({ _id: seller._id });
    return res.json({ success: true, message: 'Seller account and its listings permanently deleted.' });
  } catch (error) {
    console.error('[seller-auth:admin-seller-delete]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to delete the seller account.' });
  }
});

router.post('/admin/sellers/:id/verification', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const status = String(req.body?.status || '').trim().toLowerCase();
  const reason = String(req.body?.reason || '').trim();
  if (!mongoose.isValidObjectId(id)) return res.status(400).json({ success: false, error: 'A valid seller ID is required.' });
  if (!['active', 'rejected'].includes(status)) return res.status(400).json({ success: false, error: 'Choose approve or reject for this application.' });
  if (reason.length > 500) return res.status(400).json({ success: false, error: 'The review reason must be 500 characters or fewer.' });
  if (status === 'rejected' && reason.length < 3) return res.status(400).json({ success: false, error: 'Add a clear reason before rejecting this application.' });

  try {
    const reviewedAt = new Date();
    const adminUsername = String(req.admin?.username || 'admin').slice(0, 80);
    const seller = await Seller.findOneAndUpdate(
      { _id: id, status: 'pending' },
      {
        $set: { status, verificationReason: status === 'rejected' ? reason : '', verificationReviewedAt: reviewedAt, verificationReviewedBy: adminUsername, updatedAt: reviewedAt },
        $push: { verificationHistory: { status, reason, adminUsername, createdAt: reviewedAt } },
      },
      { new: true, runValidators: true },
    ).select('fullName businessName email status verificationReason verificationReviewedAt verificationReviewedBy');
    if (!seller) {
      const current = await Seller.findById(id).select('status').lean();
      if (!current) return res.status(404).json({ success: false, error: 'Seller not found.' });
      return res.status(409).json({ success: false, error: `This application has already been reviewed (${current.status}). Refresh the seller list.` });
    }

    const sellerId = String(seller._id);
    const name = String(seller.fullName || seller.businessName || 'seller').trim().slice(0, 80);
    const approved = status === 'active';
    const title = approved ? `🎉 ${name}, your Koombo seller account is approved!` : `${name}, your Koombo application needs attention`;
    const body = approved
      ? `Congratulations, ${name}! Your shop is approved and ready to use.`
      : `Hi ${name}, your application was not approved yet. Reason: ${reason}`;
    const verificationEvent = {
      sellerId,
      status,
      reason: status === 'rejected' ? reason : '',
      sellerName: name,
      reviewedAt: reviewedAt.toISOString(),
    };
    global.__koomboSocketServer?.to(`seller-verification:${sellerId}`).emit('seller:verification-updated', verificationEvent);
    global.__koomboSocketServer?.to('admin:seller-verification').emit('admin:seller-verification-updated', verificationEvent);
    const notificationResult = await pushNotificationService.sendTo({
      role: 'seller',
      principalId: sellerId,
      category: 'account',
      payload: {
        title,
        body,
        tag: `koombo-verification-${sellerId}-${status}-${reviewedAt.getTime()}`,
        icon: '/pwa-192.png',
        url: `/seller/dashboard/${encodeURIComponent(sellerId)}?tab=Home`,
        timestamp: reviewedAt.getTime(),
      },
    });
    return res.json({ success: true, seller, notification: notificationResult.notification });
  } catch (error) {
    console.error('[seller-auth:admin-verification]', error?.stack || error);
    return res.status(500).json({ success: false, error: 'Unable to save the seller verification decision.' });
  }
});

router.get('/admin/sellers/:sellerId/verification-documents/:documentId', requireAdmin, async (req, res) => {
  const { sellerId, documentId } = req.params;
  if (!mongoose.isValidObjectId(sellerId) || !mongoose.isValidObjectId(documentId)) return res.status(400).json({ success: false, error: 'Invalid seller or document ID.' });
  try {
    const document = await SellerVerificationDocument.findOne({ _id: documentId, sellerId }).select('+data').lean();
    if (!document) return res.status(404).json({ success: false, error: 'Verification document not found.' });
    const originalName = String(document.originalName || 'verification-document').replace(/[\r\n"\\]/g, '_');
    const safeName = originalName.replace(/[^\x20-\x7e]/g, '_');
    res.set({
      'Content-Type': document.mimeType,
      'Content-Length': String(document.size),
      'Content-Disposition': `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(originalName)}`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.send(document.data);
  } catch (error) {
    console.error('[seller-auth:admin-verification-document]', error?.message || error);
    return res.status(500).json({ success: false, error: 'Unable to load this verification document.' });
  }
});

router.get('/notifications/preferences', requireSellerAuth, async (req, res) => {
  return res.json({ success: true, preferences: sellerNotificationPreferences(req.seller) });
});

router.patch('/notifications/preferences', requireSellerAuth, async (req, res) => {
  const incoming = req.body?.preferences;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return res.status(400).json({ success: false, error: 'Notification preferences must be an object.' });
  }
  const updates = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (!PUSH_NOTIFICATION_CATEGORIES.includes(key) || typeof value !== 'boolean') {
      return res.status(400).json({ success: false, error: 'One or more notification preferences are invalid.' });
    }
    updates[`notificationPreferences.${key}`] = value;
  }
  if (!Object.keys(updates).length) return res.status(400).json({ success: false, error: 'No notification preference changes were provided.' });
  try {
    const seller = await Seller.findByIdAndUpdate(req.seller._id, { $set: updates }, { new: true }).select('notificationPreferences');
    if (!seller) return res.status(404).json({ success: false, error: 'Seller account not found.' });
    return res.json({ success: true, preferences: sellerNotificationPreferences(seller) });
  } catch (error) {
    console.error('[seller-auth:notification-preferences]', error?.message || error);
    return res.status(500).json({ success: false, error: 'Unable to save notification preferences.' });
  }
});

router.post('/notifications/initialize', requireSellerAuth, async (req, res) => {
  const seller = req.seller;
  const sellerName = String(seller.fullName || seller.businessName || 'seller').trim().slice(0, 80);
  try {
    const result = await pushNotificationService.sendTo({
      role: 'seller',
      principalId: String(seller._id),
      category: 'account',
      payload: {
        title: `🎉 Welcome to Koombo, ${sellerName}!`,
        body: `Your ${seller.businessName ? `${String(seller.businessName).slice(0, 80)} ` : ''}seller dashboard is ready. We’ll keep your important shop updates here.`,
        tag: `koombo-welcome-${String(seller._id)}`,
        dedupeKey: 'seller-welcome-v1',
        icon: '/pwa-192.png',
        url: `/seller/dashboard/${encodeURIComponent(String(seller._id))}`,
        timestamp: Date.now(),
      },
    });
    return res.json({ success: true, notification: result.notification });
  } catch (error) {
    console.error('[seller-auth:notification-initialize]', error?.message || error);
    return res.status(500).json({ success: false, error: 'Could not initialize seller notifications.' });
  }
});

router.get('/notifications', requireSellerAuth, async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const [data, unreadCount] = await Promise.all([
      SellerNotification.find({ sellerId: req.seller._id }).sort({ createdAt: -1 }).limit(limit).lean(),
      SellerNotification.countDocuments({ sellerId: req.seller._id, readAt: null }),
    ]);
    return res.json({ success: true, data, unreadCount });
  } catch (error) {
    console.error('[seller-auth:notifications-list]', error?.message || error);
    return res.status(500).json({ success: false, error: 'Could not load notifications.' });
  }
});

router.patch('/notifications/:notificationId/read', requireSellerAuth, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.notificationId)) return res.status(400).json({ success: false, error: 'Invalid notification ID.' });
  try {
    const notification = await SellerNotification.findOneAndUpdate(
      { _id: req.params.notificationId, sellerId: req.seller._id, readAt: null },
      { $set: { readAt: new Date() } },
      { new: true },
    ).lean();
    if (!notification) {
      const existing = await SellerNotification.exists({ _id: req.params.notificationId, sellerId: req.seller._id });
      if (!existing) return res.status(404).json({ success: false, error: 'Notification not found.' });
    }
    return res.json({ success: true, notification });
  } catch (error) {
    console.error('[seller-auth:notification-read]', error?.message || error);
    return res.status(500).json({ success: false, error: 'Could not mark notification as read.' });
  }
});

router.patch('/notifications/read-all', requireSellerAuth, async (req, res) => {
  try {
    const result = await SellerNotification.updateMany({ sellerId: req.seller._id, readAt: null }, { $set: { readAt: new Date() } });
    return res.json({ success: true, modifiedCount: result.modifiedCount || 0 });
  } catch (error) {
    console.error('[seller-auth:notifications-read-all]', error?.message || error);
    return res.status(500).json({ success: false, error: 'Could not mark notifications as read.' });
  }
});

router.post('/verification/documents', requireSellerAuth, (req, res) => {
  verificationDocumentUpload.single('document')(req, res, async (uploadError) => {
    if (uploadError) {
      const tooLarge = uploadError.code === 'LIMIT_FILE_SIZE';
      return res.status(tooLarge ? 413 : 400).json({ success: false, error: tooLarge ? 'Verification documents must be 5 MB or smaller.' : 'Upload a PDF, JPG or PNG document.' });
    }
    const file = req.file;
    if (!file) return res.status(400).json({ success: false, error: 'Choose a verification document to upload.' });
    const validSignature = file.mimetype === 'application/pdf'
      ? file.buffer.subarray(0, 5).toString('ascii') === '%PDF-'
      : file.mimetype === 'image/png'
        ? file.buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : file.mimetype === 'image/jpeg' && file.buffer[0] === 0xff && file.buffer[1] === 0xd8 && file.buffer[file.buffer.length - 2] === 0xff && file.buffer[file.buffer.length - 1] === 0xd9;
    if (!validSignature) return res.status(415).json({ success: false, error: 'The file contents do not match a supported PDF, JPG or PNG document.' });

    try {
      if (['active'].includes(String(req.seller.status).toLowerCase())) {
        return res.status(409).json({ success: false, error: 'Your seller account is already verified.' });
      }
      const documentCount = await SellerVerificationDocument.countDocuments({ sellerId: req.seller._id });
      if (documentCount >= 10) return res.status(400).json({ success: false, error: 'You can submit up to 10 verification documents.' });
      const document = await SellerVerificationDocument.create({
        sellerId: req.seller._id,
        originalName: String(file.originalname || 'verification-document').replace(/[\\/\r\n\0]/g, '_').slice(0, 180),
        mimeType: file.mimetype,
        size: file.size,
        data: file.buffer,
      });
      const seller = await Seller.findByIdAndUpdate(
        req.seller._id,
        { $set: { status: 'pending', verificationReason: '', verificationReviewedAt: null, verificationReviewedBy: '', updatedAt: new Date() } },
        { new: true, runValidators: true },
      );
      if (!seller) {
        await SellerVerificationDocument.deleteOne({ _id: document._id });
        return res.status(404).json({ success: false, error: 'Seller account not found.' });
      }
      return res.status(201).json({
        success: true,
        status: seller.status,
        document: { id: String(document._id), name: document.originalName, mimeType: document.mimeType, size: document.size, uploadedAt: document.uploadedAt },
      });
    } catch (error) {
      console.error('[seller-auth:verification-document-upload]', error?.message || error);
      return res.status(500).json({ success: false, error: 'Unable to save this verification document.' });
    }
  });
});

router.get('/verification/documents', requireSellerAuth, async (req, res) => {
  try {
    const documents = await SellerVerificationDocument.find({ sellerId: req.seller._id })
      .select('originalName mimeType size uploadedAt')
      .sort({ uploadedAt: -1 })
      .lean();
    return res.json({ success: true, data: documents.map((document) => ({
      id: String(document._id),
      name: document.originalName,
      mimeType: document.mimeType,
      size: document.size,
      uploadedAt: document.uploadedAt,
    })) });
  } catch (error) {
    console.error('[seller-auth:verification-documents]', error?.message || error);
    return res.status(500).json({ success: false, error: 'Unable to load your verification documents.' });
  }
});

router.post('/notifications/subscriptions', requireSellerAuth, async (req, res) => {
  const subscription = req.body || {};
  const endpoint = String(subscription.endpoint || '');
  const keys = subscription.keys || {};
  let endpointUrl;
  try { endpointUrl = new URL(endpoint); } catch { endpointUrl = null; }
  if (!endpointUrl || endpointUrl.protocol !== 'https:' || endpoint.length > 2048 ||
      !/^[A-Za-z0-9_-]{32,256}$/.test(String(keys.p256dh || '')) ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(String(keys.auth || ''))) {
    return res.status(400).json({ success: false, error: 'The browser push subscription is invalid.' });
  }
  const expiresAt = subscription.expirationTime == null ? null : new Date(Number(subscription.expirationTime));
  if (expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now())) {
    return res.status(400).json({ success: false, error: 'The browser push subscription has expired.' });
  }
  try {
    const existingSubscription = await PushSubscription.exists({ role: 'seller', principalId: String(req.seller._id), endpoint });
    await PushSubscription.findOneAndUpdate(
      { role: 'seller', principalId: String(req.seller._id), endpoint },
      { $set: {
        role: 'seller',
        principalId: String(req.seller._id),
        endpoint,
        expirationTime: expiresAt,
        keys: { p256dh: String(keys.p256dh), auth: String(keys.auth) },
        userAgent: String(req.get('user-agent') || '').slice(0, 512),
        updatedAt: new Date(),
      } },
      { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true },
    );
    if (!existingSubscription) {
      const welcome = await SellerNotification.findOne({ sellerId: req.seller._id, dedupeKey: 'seller-welcome-v1', readAt: null }).lean();
      if (welcome) {
        void pushNotificationService.sendSavedNotificationToSubscription({
          principalId: String(req.seller._id),
          endpoint,
          notification: welcome,
        }).catch((error) => console.warn('[seller-auth:welcome-push]', error?.message || error));
      }
    }
    return res.status(201).json({ success: true });
  } catch (error) {
    console.error('[seller-auth:push-subscribe]', error?.message || error);
    return res.status(500).json({ success: false, error: 'Unable to register this device for notifications.' });
  }
});

router.delete('/notifications/subscriptions', requireSellerAuth, async (req, res) => {
  const endpoint = String(req.body?.endpoint || '');
  let endpointUrl;
  try { endpointUrl = new URL(endpoint); } catch { endpointUrl = null; }
  if (!endpointUrl || endpointUrl.protocol !== 'https:' || endpoint.length > 2048) {
    return res.status(400).json({ success: false, error: 'A valid push endpoint is required.' });
  }
  try {
    await PushSubscription.deleteOne({ role: 'seller', principalId: String(req.seller._id), endpoint });
    return res.json({ success: true });
  } catch (error) {
    console.error('[seller-auth:push-unsubscribe]', error?.message || error);
    return res.status(500).json({ success: false, error: 'Unable to remove this device subscription.' });
  }
});

router.post('/notifications/fcm-token', requireSellerAuth, async (req, res) => {
  const token = String(req.body?.token || '').trim();
  if (token.length < 20 || token.length > 4096 || /\s/.test(token)) {
    return res.status(400).json({ success: false, error: 'The Firebase messaging token is invalid.' });
  }
  try {
    await FcmToken.findOneAndUpdate(
      { role: 'seller', principalId: String(req.seller._id), token },
      { $set: { role: 'seller', principalId: String(req.seller._id), token, userAgent: String(req.get('user-agent') || '').slice(0, 512), updatedAt: new Date() } },
      { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true },
    );
    return res.status(201).json({ success: true, configured: Boolean(getFirebaseMessaging()) });
  } catch (error) {
    console.error('[seller-auth:fcm-subscribe]', error?.message || error);
    return res.status(500).json({ success: false, error: 'Unable to register this device for Firebase notifications.' });
  }
});

router.delete('/notifications/fcm-token', requireSellerAuth, async (req, res) => {
  const token = String(req.body?.token || '').trim();
  if (token.length < 20 || token.length > 4096 || /\s/.test(token)) {
    return res.status(400).json({ success: false, error: 'A valid Firebase messaging token is required.' });
  }
  try {
    await FcmToken.deleteOne({ role: 'seller', principalId: String(req.seller._id), token });
    return res.json({ success: true });
  } catch (error) {
    console.error('[seller-auth:fcm-unsubscribe]', error?.message || error);
    return res.status(500).json({ success: false, error: 'Unable to remove this Firebase notification token.' });
  }
});

router.get('/dashboard', requireSellerAuth, (req, res) => {
  const seller = req.seller;
  return res.json({
    success: true,
    seller: publicSeller(seller),
    dashboard: {
      sellerId: String(seller._id),
      listingsUrl: `/api/listings?sellerId=${encodeURIComponent(String(seller._id))}`,
      profileUrl: `/api/sellers/${encodeURIComponent(String(seller._id))}`,
    },
  });
});

router.get('/me', requireSellerAuth, (req, res) => res.json({ success: true, seller: publicSeller(req.seller) }));

router.patch('/profile', requireSellerAuth, async (req, res) => {
  const body = req.body || {};
  const updates = {};
  for (const field of ['fullName', 'businessName', 'phone', 'location', 'bio']) {
    if (Object.hasOwn(body, field)) {
      const value = String(body[field] ?? '').trim();
      if (field === 'fullName' && (value.length < 2 || value.length > 120)) {
        return res.status(400).json({ success: false, error: 'Your name must be between 2 and 120 characters.' });
      }
      if (field === 'businessName' && (value.length < 2 || value.length > 120)) {
        return res.status(400).json({ success: false, error: 'Your shop name must be between 2 and 120 characters.' });
      }
      if (field === 'phone' && value.length > 40) return res.status(400).json({ success: false, error: 'Enter a valid phone number.' });
      if (field === 'location' && value.length > 120) return res.status(400).json({ success: false, error: 'Location is too long.' });
      if (field === 'bio' && value.length > 240) return res.status(400).json({ success: false, error: 'Your bio must be 240 characters or fewer.' });
      updates[field] = value;
    }
  }
  if (Object.hasOwn(body, 'categories')) {
    if (!Array.isArray(body.categories) || body.categories.length > 10 || body.categories.some((item) => typeof item !== 'string' || item.trim().length > 80)) {
      return res.status(400).json({ success: false, error: 'Choose up to 10 valid shop categories.' });
    }
    updates.categories = [...new Set(body.categories.map((item) => item.trim()).filter(Boolean))];
  }
  if (!Object.keys(updates).length) return res.status(400).json({ success: false, error: 'No supported profile changes were provided.' });

  try {
    updates.updatedAt = new Date();
    const seller = await Seller.findByIdAndUpdate(req.seller._id, { $set: updates }, { new: true, runValidators: true });
    if (!seller) return res.status(404).json({ success: false, error: 'Seller account not found.' });
    return res.json({ success: true, seller: publicSeller(seller) });
  } catch (error) {
    console.error('[seller-auth:profile-update]', { name: error?.name, message: error?.message });
    return res.status(400).json({ success: false, error: 'Could not save your profile changes. Check the fields and try again.' });
  }
});

router.patch('/messaging-consent', requireSellerAuth, async (req, res) => {
  const consent = String(req.body?.messagingConsent || '').trim();
  if (!['enabled', 'disabled'].includes(consent)) {
    return res.status(400).json({ success: false, error: 'Choose whether buyers may message your shop.' });
  }
  try {
    const seller = await Seller.findByIdAndUpdate(
      req.seller._id,
      { $set: { messagingConsent: consent, updatedAt: new Date() } },
      { new: true, runValidators: true },
    );
    if (!seller) return res.status(404).json({ success: false, error: 'Seller account not found.' });
    return res.json({ success: true, messagingConsent: seller.messagingConsent });
  } catch (error) {
    console.error('[seller-auth:messaging-consent]', error?.message || error);
    return res.status(500).json({ success: false, error: 'Could not save your messaging preference.' });
  }
});

router.post('/profile/image', requireSellerAuth, (req, res) => {
  profileImageUpload.single('image')(req, res, async (uploadError) => {
    if (uploadError) {
      const tooLarge = uploadError.code === 'LIMIT_FILE_SIZE';
      return res.status(tooLarge ? 413 : 400).json({ success: false, error: tooLarge ? 'Profile images must be 5 MB or smaller.' : 'Choose one valid image file.' });
    }
    const file = req.file;
    const kind = String(req.body?.kind || 'avatar');
    if (!file) return res.status(400).json({ success: false, error: 'Choose an image to upload.' });
    if (!['avatar', 'cover'].includes(kind)) return res.status(400).json({ success: false, error: 'Image kind must be avatar or cover.' });
    if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.mimetype)) {
      return res.status(415).json({ success: false, error: 'Use a JPG, PNG, WEBP or GIF image.' });
    }

    try {
      const uploaded = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream({
          folder: `koombo/sellers/${kind}`,
          resource_type: 'image',
          transformation: [{ width: kind === 'cover' ? 1800 : 640, crop: 'limit' }],
        }, (error, result) => error ? reject(error) : resolve(result));
        stream.end(file.buffer);
      });
      if (!uploaded?.secure_url) throw new Error('Cloudinary returned no secure image URL.');
      const field = kind === 'cover' ? 'coverUrl' : 'avatarUrl';
      const seller = await Seller.findByIdAndUpdate(req.seller._id, { $set: { [field]: uploaded.secure_url, updatedAt: new Date() } }, { new: true });
      if (!seller) return res.status(404).json({ success: false, error: 'Seller account not found.' });
      return res.json({ success: true, url: uploaded.secure_url, seller: publicSeller(seller) });
    } catch (error) {
      console.error('[seller-auth:profile-image]', { kind, name: error?.name, message: error?.message });
      return res.status(502).json({ success: false, error: 'Image upload failed. Check Cloudinary configuration and try again.' });
    }
  });
});

router.get('/payment-details', requireSellerAuth, async (req, res) => {
  try {
    const seller = await Seller.findById(req.seller._id).select('+payoutDetailsEncrypted');
    if (!seller) return res.status(404).json({ success: false, error: 'Seller account not found.' });
    return res.json({ success: true, paymentDetails: decryptPayoutDetails(seller.payoutDetailsEncrypted) });
  } catch (error) {
    console.error('[seller-auth:payment-details-read]', { name: error?.name, message: error?.message });
    return res.status(500).json({ success: false, error: 'Could not load your saved payout details.' });
  }
});

router.put('/payment-details', requireSellerAuth, async (req, res) => {
  const body = req.body || {};
  const payoutMethod = String(body.payoutMethod || '').trim();
  const accountName = String(body.accountName || '').trim();
  if (!['mtn_momo', 'telecel_cash', 'at_money', 'bank'].includes(payoutMethod)) {
    return res.status(400).json({ success: false, error: 'Choose a supported mobile-money network or bank.' });
  }
  if (payoutMethod === 'bank' && (accountName.length < 2 || accountName.length > 120)) {
    return res.status(400).json({ success: false, error: 'Enter the payout account holder name.' });
  }

  const paymentDetails = { payoutMethod, accountName: payoutMethod === 'bank' ? accountName : '' };
  if (payoutMethod === 'bank') {
    const bankName = String(body.bankName || '').trim();
    const bankAccountNumber = String(body.bankAccountNumber || '').replace(/[\s-]/g, '');
    if (bankName.length < 2 || bankName.length > 120) return res.status(400).json({ success: false, error: 'Enter a valid bank name.' });
    if (!/^\d{8,20}$/.test(bankAccountNumber)) return res.status(400).json({ success: false, error: 'Enter a bank account number of 8 to 20 digits.' });
    Object.assign(paymentDetails, { bankName, bankAccountNumber, mobileMoneyNumber: '' });
  } else {
    const mobileMoneyNumber = String(body.mobileMoneyNumber || '').replace(/[\s-]/g, '').replace(/^\+?233/, '0');
    if (!/^0[235]\d{8}$/.test(mobileMoneyNumber)) return res.status(400).json({ success: false, error: 'Enter a valid Ghana mobile number, such as 0241234567.' });
    Object.assign(paymentDetails, { mobileMoneyNumber, bankName: '', bankAccountNumber: '' });
  }

  try {
    const encrypted = encryptPayoutDetails(paymentDetails);
    const seller = await Seller.findByIdAndUpdate(req.seller._id, { $set: { payoutDetailsEncrypted: encrypted, updatedAt: new Date() } }, { new: true });
    if (!seller) return res.status(404).json({ success: false, error: 'Seller account not found.' });
    // Return only to this authenticated owner; never place these values in publicSeller().
    return res.json({ success: true, paymentDetails });
  } catch (error) {
    console.error('[seller-auth:payment-details-write]', { name: error?.name, message: error?.message });
    return res.status(500).json({ success: false, error: 'Could not save your payout details securely. Please try again.' });
  }
});

router.post('/logout', (_req, res) => res.json({ success: true }));

module.exports = router;
module.exports.authenticate = authenticate;
module.exports.requireSellerAuth = requireSellerAuth;
module.exports.hasSellerAuthorization = hasSellerAuthorization;
