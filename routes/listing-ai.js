'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const upload = require('../middleware/upload');
const { requireSellerAuth } = require('./seller-auth');

const router = express.Router();
const MAX_IMAGES = 5;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const OPENROUTER_TIMEOUT_MS = 75_000;
const parseListingImages = upload.array('images', MAX_IMAGES);
const analyzeLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many AI listing requests. Please wait a minute and try again.' },
});

const categories = {
  electronics: 'Electronics',
  fashion: 'Fashion',
  books: 'Books',
  home: 'Home & Furniture',
  food: 'Food',
  beauty: 'Beauty',
  sports: 'Sports',
  other: 'Other',
};

function handleListingImages(req, res, next) {
  parseListingImages(req, res, (error) => {
    if (!error) return next();
    const tooLarge = error.code === 'LIMIT_FILE_SIZE';
    const tooMany = error.code === 'LIMIT_UNEXPECTED_FILE';
    const status = tooLarge ? 413 : 400;
    console.warn('[listing-ai] Image upload rejected:', {
      code: error.code,
      message: error.message,
      status,
    });
    return res.status(status).json({
      success: false,
      error: tooLarge
        ? 'An uploaded image exceeds the 50 MB server upload limit.'
        : tooMany
          ? 'Upload up to five images using the images field.'
          : 'The uploaded images could not be read. Please choose valid image files.',
      code: tooLarge ? 'AI_UPLOAD_TOO_LARGE' : tooMany ? 'AI_TOO_MANY_IMAGES' : 'AI_UPLOAD_INVALID',
    });
  });
}

router.get('/health', (_req, res) => res.json({ success: true, service: 'seller-listing-ai' }));

function parseJson(content) {
  const text = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('OpenRouter returned invalid listing data.');
  return JSON.parse(text.slice(start, end + 1));
}

router.post('/', requireSellerAuth, analyzeLimiter, handleListingImages, async (req, res) => {
  const requestId = `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const apiKey = String(process.env.OPENROUTER_API_KEY || '').trim();
  if (!apiKey) {
    console.error(`[listing-ai:${requestId}] OPENROUTER_API_KEY is not configured.`);
    return res.status(503).json({
      success: false,
      error: 'AI analysis is not configured. Contact support or try again later.',
      code: 'AI_NOT_CONFIGURED',
    });
  }

  const files = Array.isArray(req.files) ? req.files : [];
  const totalBytes = files.reduce((total, file) => total + file.size, 0);
  if (!files.length) {
    return res.status(400).json({ success: false, error: 'Upload at least one product image or sampled video frame.', code: 'AI_IMAGES_REQUIRED' });
  }
  if (files.length > MAX_IMAGES) {
    return res.status(413).json({ success: false, error: `AI analysis accepts up to ${MAX_IMAGES} images at a time.`, code: 'AI_TOO_MANY_IMAGES' });
  }
  if (files.some((file) => !String(file.mimetype || '').startsWith('image/'))) {
    return res.status(415).json({ success: false, error: 'AI analysis accepts image files or sampled video frames only.', code: 'AI_IMAGE_FORMAT_REQUIRED' });
  }
  if (files.some((file) => file.size > MAX_IMAGE_BYTES) || totalBytes > MAX_TOTAL_BYTES) {
    return res.status(413).json({ success: false, error: 'Use images no larger than 15 MB each and 50 MB total.', code: 'AI_IMAGE_SIZE_LIMIT' });
  }

  const model = String(process.env.OPENROUTER_VISION_MODEL || 'qwen/qwen3.7-plus').trim();
  const isVideoFrames = req.body?.mediaType === 'video';
  console.info(`[listing-ai:${requestId}] Starting analysis`, {
    sellerId: String(req.seller?._id || ''),
    imageCount: files.length,
    totalBytes,
    mediaType: isVideoFrames ? 'video-frames' : 'photos',
    model,
  });
  const prompt = `Create an accurate marketplace draft for a seller in Ghana. ${isVideoFrames ? 'These are sampled frames from one product video; combine evidence across frames and ignore motion blur or background changes.' : 'Inspect all supplied product photos and combine evidence across angles.'}
Do not invent brand, model, capacity, material, condition, ingredients, or specifications. Use visible labels and evidence only. If uncertain, use an empty string. Suggest a Ghana cedi resale price only when the item is identified with reasonable confidence; otherwise use null. Describe visible characteristics and do not claim condition that cannot be verified.
Return only JSON with this shape: {"detectedCategory":"electronics|fashion|books|home|food|beauty|sports|other","subcategory":"specific product type","extractedFields":{"title":"concise listing title","productType":"specific type or empty","brand":"visible brand or empty","model":"visible model or empty","description":"factual seller description","suggestedPrice":null,"condition":"New|Like New|Good|Fair|Poor or empty","color":"visible color or empty","size":"visible size or empty","material":"visible material or empty","storage":"visible storage or empty","ram":"visible RAM or empty","author":"visible author or empty","isbn":"visible ISBN or empty","ingredients":"visible ingredients or empty","weight":"visible weight or empty","expiryDate":"visible expiry or empty"},"confidence":0.0}. Confidence must be from 0 to 1.`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OPENROUTER_TIMEOUT_MS);
  try {
    const imageParts = files.map((file) => ({
      type: 'image_url',
      image_url: { url: `data:${file.mimetype};base64,${file.buffer.toString('base64')}` },
    }));
    const openRouterUrl = process.env.OPENROUTER_API_URL || 'https://openrouter.ai/api/v1/chat/completions';
    const response = await fetch(openRouterUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': process.env.APP_URL || process.env.SELLER_APP_URL || 'http://localhost:3002',
        'X-Title': 'Koombo Seller Listing Assistant',
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: [...imageParts, { type: 'text', text: prompt }] }],
        response_format: { type: 'json_object' },
        temperature: 0.1,
        max_tokens: 4000,
      }),
      signal: controller.signal,
    });
    const responseText = await response.text();
    let payload;
    try {
      payload = responseText ? JSON.parse(responseText) : {};
    } catch {
      console.error(`[listing-ai:${requestId}] OpenRouter returned non-JSON data`, {
        status: response.status,
        contentType: response.headers.get('content-type'),
        responsePreview: responseText.slice(0, 300),
      });
      return res.status(502).json({ success: false, error: 'The AI provider returned an unreadable response. Please try again.', code: 'AI_INVALID_PROVIDER_RESPONSE' });
    }
    if (!response.ok) {
      const message = payload?.error?.message || `OpenRouter request failed (${response.status}).`;
      console.error(`[listing-ai:${requestId}] OpenRouter request failed`, {
        status: response.status,
        model,
        providerCode: payload?.error?.code,
        message,
      });
      const clientStatus = response.status === 429 ? 503 : response.status === 408 ? 504 : 502;
      return res.status(clientStatus).json({
        success: false,
        error: response.status === 401
          ? 'AI authentication failed. Please contact support.'
          : response.status === 402
            ? 'The OpenRouter account needs credits or billing enabled.'
            : response.status === 429
              ? 'OpenRouter is rate-limiting requests. Please try again shortly.'
              : response.status === 404
                ? 'The configured AI model is unavailable. Please contact support.'
                : 'OpenRouter could not analyze this media. Please try again.',
        code: response.status === 401 ? 'AI_AUTH_FAILED'
          : response.status === 402 ? 'AI_BILLING_REQUIRED'
            : response.status === 429 ? 'AI_RATE_LIMITED'
              : response.status === 404 ? 'AI_MODEL_UNAVAILABLE'
                : undefined,
      });
    }

    const content = payload?.choices?.[0]?.message?.content;
    const extracted = parseJson(Array.isArray(content) ? content.map((part) => part?.text || '').join('') : content);
    const fields = extracted?.extractedFields;
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('OpenRouter did not return product fields.');
    const categoryCandidate = String(extracted.detectedCategory || 'other').trim().toLowerCase();
    const categoryKey = Object.hasOwn(categories, categoryCandidate) ? categoryCandidate : 'other';
    const category = categories[categoryKey] || categories.other;

    console.info(`[listing-ai:${requestId}] Analysis completed`, {
      model,
      category: categoryKey,
      titlePresent: Boolean(String(fields.title || '').trim()),
      suggestedPricePresent: fields.suggestedPrice != null,
      confidence: Number.isFinite(Number(extracted.confidence)) ? Number(extracted.confidence) : 0,
    });

    return res.json({
      success: true,
      type: 'ai-analysis',
      listing: {
        ...fields,
        category,
        subcategory: typeof extracted.subcategory === 'string' ? extracted.subcategory.trim() : '',
        confidence: Number.isFinite(Number(extracted.confidence)) ? Number(extracted.confidence) : 0,
        productType: categoryKey,
      },
      formTemplate: { category: categoryKey, fields: [], subcategories: [] },
    });
  } catch (error) {
    const timedOut = error?.name === 'AbortError';
    console.error(`[listing-ai:${requestId}] Analysis failed`, {
      name: error?.name,
      message: error?.message,
      code: error?.code,
      cause: error?.cause?.message || error?.cause?.code,
      model,
    });
    return res.status(timedOut ? 504 : 502).json({
      success: false,
      error: timedOut ? 'OpenRouter took too long to analyze this media. Try again.' : 'AI analysis failed. Try clearer product photos or video frames.',
      code: timedOut ? 'AI_ANALYSIS_TIMEOUT' : 'AI_ANALYSIS_FAILED',
    });
  } finally {
    clearTimeout(timeout);
  }
});

module.exports = router;
