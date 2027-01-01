'use strict';

const mongoose = require('mongoose');
const EmailOutbox = require('../models/EmailOutbox');
const { normalizeAccountType } = require('./emailTemplates');
const { sendTemplateEmail, sendSellerWelcomeEmail } = require('./emailService');

let workerTimer;
let processing = false;

async function enqueueWelcomeEmail({ accountType, user, model }) {
  const normalizedType = normalizeAccountType(accountType);
  const recipient = String(user?.email || '').trim().toLowerCase();
  const userId = user?._id || user?.id;
  if (!recipient || !userId) return { queued: false, reason: 'Recipient or account ID is missing' };
  const idempotencyKey = `koombo-welcome-${normalizedType}-${userId}`;
  try {
    await EmailOutbox.updateOne(
      { idempotencyKey },
      { $setOnInsert: {
        event: 'welcome',
        accountType: normalizedType,
        recipient,
        userId,
        userModel: model?.modelName,
        variables: {
          fullName: user.fullName || user.name || '',
          businessName: user.businessName || '',
          categories: user.categories || [],
          referralCode: user.referralCode || '',
        },
        idempotencyKey,
      } },
      { upsert: true },
    );
    startEmailOutboxWorker();
    return { queued: true };
  } catch (error) {
    if (error?.code === 11000) return { queued: true, duplicate: true };
    console.error('[email-outbox] enqueue failed', { errorType: error?.name || 'Error' });
    return { queued: false, reason: 'Email job could not be queued' };
  }
}

async function processNextEmail() {
  if (processing || mongoose.connection.readyState !== 1) return false;
  processing = true;
  try {
    const staleSendingBefore = new Date(Date.now() - 5 * 60 * 1000);
    const job = await EmailOutbox.findOneAndUpdate(
      { $or: [
        { status: 'pending', nextAttemptAt: { $lte: new Date() } },
        { status: 'sending', updatedAt: { $lte: staleSendingBefore } },
      ] },
      { $set: { status: 'sending' }, $inc: { attempts: 1 } },
      { new: true, sort: { nextAttemptAt: 1, createdAt: 1 } },
    ).lean();
    if (!job) return false;

    const user = { ...job.variables, email: job.recipient, _id: job.userId };
    const result = job.event === 'welcome' && job.accountType === 'seller'
      ? await sendSellerWelcomeEmail(user, { idempotencyKey: job.idempotencyKey })
      : await sendTemplateEmail({
        accountType: job.accountType,
        event: job.event,
        to: job.recipient,
        user,
        idempotencyKey: job.idempotencyKey,
      });

    if (result.sent) {
      await EmailOutbox.updateOne({ _id: job._id }, { $set: { status: 'sent', sentAt: new Date(), messageId: result.id || '', lastErrorType: '' } });
      if (job.userModel && job.userId) {
        await mongoose.model(job.userModel).updateOne(
          { _id: job.userId },
          { $set: { welcomeEmailSent: true, welcomeEmailSentAt: new Date(), welcomeEmailMessageId: result.id || '' }, $unset: { welcomeEmailError: 1 } },
        );
      }
      return true;
    }

    const terminal = result.skipped || job.attempts >= 5;
    const delayMs = Math.min(60 * 60 * 1000, 2 ** job.attempts * 60 * 1000);
    await EmailOutbox.updateOne({ _id: job._id }, {
      $set: {
        status: terminal ? 'failed' : 'pending',
        nextAttemptAt: new Date(Date.now() + delayMs),
        lastErrorType: result.skipped ? 'ConfigurationMissing' : 'DeliveryFailed',
      },
    });
    if (terminal && job.userModel && job.userId) {
      await mongoose.model(job.userModel).updateOne({ _id: job.userId }, { $set: { welcomeEmailError: result.reason || 'Email delivery failed' } });
    }
    return true;
  } catch (error) {
    console.error('[email-outbox] processing failed', { errorType: error?.name || 'Error' });
    return false;
  } finally {
    processing = false;
  }
}

function startEmailOutboxWorker() {
  if (workerTimer) return;
  workerTimer = setInterval(() => { void processNextEmail(); }, 5000);
  workerTimer.unref?.();
  void processNextEmail();
}

function stopEmailOutboxWorker() {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}

module.exports = { enqueueWelcomeEmail, processNextEmail, startEmailOutboxWorker, stopEmailOutboxWorker };
