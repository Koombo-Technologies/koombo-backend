'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const upload = require('../middleware/upload');
const { requireSellerAuth } = require('./seller-auth');

const router = express.Router();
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

router.get('/health', (_req, res) => res.json({ success: true, service: 'seller-listing-ai' }));

function parseJson(content) {
  const text = String(content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('OpenRouter returned invalid listing data.');
  return JSON.parse(text.slice(start, end + 1));
}

router.post('/', requireSellerAuth, analyzeLimiter, upload.array('images', 5), async (req, res) => {
  const apiKey = String(process.env.OPENROUTER_API_KEY || '').trim();
  if (!apiKey) {
    return res.status(503).json({
      success: false,
      error: 'OpenRouter is not configured on the backend. Set OPENROUTER_API_KEY in the backend environment and restart the service.',
      code: 'AI_NOT_CONFIGURED',
    });
  }

  const files = Array.isArray(req.files) ? req.files : [];
  if (!files.length) return res.status(400).json({ success: false, error: 'Upload at least one product image or video frame.' });
  if (files.some((file) => !file.mimetype.startsWith('image/'))) {
    return res.status(400).json({ success: false, error: 'AI analysis accepts image files or sampled video frames only.' });
  }

  // Reuse the deployment's configured OpenRouter model when no vision-specific
  // model is set. This avoids silently calling a different, possibly unavailable
  // model than the one the operator configured for the rest of the AI features.
  const model = String(
    process.env.OPENROUTER_VISION_MODEL ||
      process.env.OPENROUTER_MODEL ||
      process.env.OPENROUTER_PRIMARY_MODEL ||
      'qwen/qwen3.7-plus'
  ).trim();
  const isVideoFrames = req.body?.mediaType === 'video';
  const prompt = `Create an accurate marketplace draft for a seller in Ghana. ${isVideoFrames ? 'These are sampled frames from one product video; combine evidence across frames and ignore motion blur or background changes.' : 'Inspect all supplied product photos and combine evidence across angles.'}
Do not invent brand, model, capacity, material, condition, ingredients, or specifications. Use visible labels and evidence only. If uncertain, use an empty string. Suggest a Ghana cedi resale price only when the item is identified with reasonable confidence; otherwise use null. Describe visible characteristics and do not claim condition that cannot be verified.
Return only JSON with this shape: {"detectedCategory":"electronics|fashion|books|home|food|beauty|sports|other","subcategory":"specific product type","extractedFields":{"title":"concise listing title","productType":"specific type or empty","brand":"visible brand or empty","model":"visible model or empty","description":"factual seller description","suggestedPrice":null,"condition":"New|Like New|Good|Fair|Poor or empty","color":"visible color or empty","size":"visible size or empty","material":"visible material or empty","storage":"visible storage or empty","ram":"visible RAM or empty","author":"visible author or empty","isbn":"visible ISBN or empty","ingredients":"visible ingredients or empty","weight":"visible weight or empty","expiryDate":"visible expiry or empty"},"confidence":0.0}. Confidence must be from 0 to 1.`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  try {
    const imageParts = files.map((file) => ({
      type: 'image_url',
      image_url: { url: `data:${file.mimetype};base64,${file.buffer.toString('base64')}` },
    }));
    const response = await fetch(process.env.OPENROUTER_API_URL || 'https://openrouter.ai/api/v1/chat/completions', {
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
        max_tokens: 3000,
      }),
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = payload?.error?.message || `OpenRouter request failed (${response.status}).`;
      console.error('[listing-ai] OpenRouter request failed:', response.status, message);
      return res.status(response.status === 401 || response.status === 402 || response.status === 429 ? 503 : 502).json({
        success: false,
        error: response.status === 400 || response.status === 404
          ? 'The configured AI model is unavailable for image analysis. Set OPENROUTER_VISION_MODEL to an enabled vision-capable model.'
          : response.status === 401
          ? 'The configured OpenRouter key was rejected. Replace it with a valid key in the backend environment and restart the backend.'
          : response.status === 402
            ? 'The OpenRouter account needs credits or billing enabled.'
            : response.status === 429
              ? 'OpenRouter is rate-limiting requests. Please try again shortly.'
              : 'OpenRouter could not analyze this media. Please try again.',
        code: response.status === 400 || response.status === 404
          ? 'AI_MODEL_UNAVAILABLE'
          : response.status === 401
            ? 'AI_INVALID_KEY'
            : response.status === 402
              ? 'AI_BILLING_REQUIRED'
              : undefined,
      });
    }

    const content = payload?.choices?.[0]?.message?.content;
    const extracted = parseJson(Array.isArray(content) ? content.map((part) => part?.text || '').join('') : content);
    const fields = extracted?.extractedFields;
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('OpenRouter did not return product fields.');
    const categoryKey = String(extracted.detectedCategory || 'other').toLowerCase();
    const category = categories[categoryKey] || categories.other;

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
    console.error('[listing-ai] Analysis failed:', error?.message || error);
    return res.status(timedOut ? 504 : 502).json({
      success: false,
      error: timedOut
        ? 'Image analysis took too long. Try fewer photos or smaller images, then retry.'
        : 'The AI image analysis service could not complete this request. Please try again; your photos do not need to be changed unless they are blurry.',
    });
  } finally {
    clearTimeout(timeout);
  }
});

module.exports = router;
