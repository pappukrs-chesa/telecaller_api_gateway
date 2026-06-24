// Queue registry — all BullMQ queues are created and exported from here.
//
// Processors are registered in startWorkers() which should be called once
// at app boot. If Redis is unavailable, queues are created but jobs will
// fail silently (logged). This keeps the app running without Redis for
// core CRUD operations.

import { Queue, Worker } from 'bullmq';
import { getRedisConfig, isRedisReady } from '../config/redis.js';
import { recordTick } from '../utils/engineMetrics.js';

const redisConfig = getRedisConfig();

// ── Queue definitions ───────────────────────────────────────────────────
// Each queue handles a specific job type. Add new queues here as features
// are built.

export const dripQueue = new Queue('drip-messages', redisConfig);
export const slaQueue = new Queue('sla-alerts', redisConfig);
export const followUpQueue = new Queue('followup-tasks', redisConfig);
export const idleScannerQueue = new Queue('idle-lead-scanner', redisConfig);
// Amendment 2 (Theme 6) — 24h zero-activity neglect scanner for brand-new leads.
export const neglectScannerQueue = new Queue('neglect-scanner', redisConfig);
export const reactivationScannerQueue = new Queue('reactivation-scanner', redisConfig);
export const notificationQueue = new Queue('notifications', redisConfig);
export const sapIngestQueue = new Queue('sap-lead-ingest', redisConfig);
export const firstContactQueue = new Queue('first-contact', redisConfig);
export const wrongNumberQueue = new Queue('wrong-number-timeout', redisConfig);
export const retouchQueue = new Queue('retouch', redisConfig);
export const reconciliationQueue = new Queue('reconciliation', redisConfig);
// Amendment 2 (Phase 1) — retry queue for idempotent SAP-native writes that failed a
// transient Ashva flake (activity log, drip projected-close, background stage syncs).
export const sapWriteRetryQueue = new Queue('sap-write-retry', redisConfig);

/**
 * Safe job enqueue — only adds if Redis is ready.
 * Returns the job if enqueued, null otherwise.
 */
export async function safeAdd(queue, jobName, data, opts = {}) {
  if (!isRedisReady()) {
    console.warn(`[Queue] Redis not ready — skipped ${queue.name}:${jobName}`);
    return null;
  }
  try {
    return await queue.add(jobName, data, opts);
  } catch (err) {
    console.error(`[Queue] Failed to enqueue ${queue.name}:${jobName}:`, err.message);
    return null;
  }
}

/**
 * Enqueue an idempotent SAP-native write for background retry with exponential
 * backoff. Controllers call this when an awaited write fails but the operation is safe
 * to repeat (activity log, drip projected-close). Interactive writes do NOT use this —
 * they hard-fail to the rep (decision #6). No-op when Redis is down.
 *
 * @param {object} data { kind:'stage'|'predictedClose'|'ownership', oppId, ... }
 */
export async function enqueueSapWriteRetry(data) {
  return safeAdd(sapWriteRetryQueue, `sap-retry-${data?.kind || 'unknown'}`, data, {
    attempts: 5,
    backoff: { type: 'exponential', delay: 30 * 1000 }, // 30s, 1m, 2m, 4m, 8m
    removeOnComplete: 200,
    removeOnFail: 200,
  });
}

/**
 * Start all BullMQ workers. Call once at app boot.
 * Only starts if Redis is connected. Safe to call when Redis is unavailable.
 */
export async function startWorkers() {
  if (!isRedisReady()) {
    console.log('[Queue] Redis not available — workers not started');
    return;
  }

  try {
    const { default: processDripMessages } = await import('./processors/dripEngine.processor.js');
    const { default: processSlaChecks } = await import('./processors/slaMeeting.processor.js');

    // Drip engine — runs every 5 minutes. P7.2 — persist each tick's
    // {processed,sent,anchors,completed,parked} to the metrics sink so the
    // stale-engine alert + flow-oversight view have a readable source.
    const dripWorker = new Worker('drip-messages', processDripMessages, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    dripWorker.on('completed', (job, result) => recordTick('drip', result));
    await dripQueue.add('drip-scan', {}, {
      repeat: { every: 5 * 60 * 1000 },
      removeOnComplete: 100,
      removeOnFail: 50,
    });

    // SLA meeting checker — runs every 2 minutes
    new Worker('sla-alerts', processSlaChecks, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await slaQueue.add('sla-check', {}, {
      repeat: { every: 2 * 60 * 1000 },
      removeOnComplete: 100,
      removeOnFail: 50,
    });

    // Follow-up overdue checker — runs as delayed jobs (per-task), no repeatable needed here.
    // The processor handles individual delayed jobs enqueued by quotationDelivery.js.
    const { default: processFollowUpCheck } = await import('./processors/followUp.processor.js');
    new Worker('followup-tasks', processFollowUpCheck, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });

    // Idle lead scanner — runs once daily
    const { default: processIdleScan } = await import('./processors/idleScanner.processor.js');
    new Worker('idle-lead-scanner', processIdleScan, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await idleScannerQueue.add('idle-scan', {}, {
      repeat: { every: 24 * 60 * 60 * 1000 }, // once per day
      removeOnComplete: 10,
      removeOnFail: 10,
    });

    // Neglect scanner — Amendment 2 (Theme 6): runs hourly, flags brand-new leads with
    // zero activity past the 24h threshold so the alert is fast (not the 14d idle window).
    const { default: processNeglectScan } = await import('./processors/neglectScanner.processor.js');
    new Worker('neglect-scanner', processNeglectScan, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await neglectScannerQueue.add('neglect-scan', {}, {
      repeat: { every: 60 * 60 * 1000 }, // hourly
      removeOnComplete: 24,
      removeOnFail: 24,
    });

    // Reactivation reminder scanner — runs once daily
    const { default: processReactivationScan } = await import('./processors/reactivation.processor.js');
    new Worker('reactivation-scanner', processReactivationScan, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await reactivationScannerQueue.add('reactivation-scan', {}, {
      repeat: { every: 24 * 60 * 60 * 1000 }, // once per day
      removeOnComplete: 10,
      removeOnFail: 10,
    });

    // Notification processor — handles notification jobs from any module
    const { default: processNotification } = await import('./processors/notification.processor.js');
    new Worker('notifications', processNotification, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });

    // SAP lead ingest — runs daily at 06:00 (first run at next 06:00 boundary)
    const { default: processSapIngest } = await import('./processors/sapIngest.processor.js');
    new Worker('sap-lead-ingest', processSapIngest, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    const msUntil6am = (() => {
      const now = new Date();
      const next6am = new Date(now);
      next6am.setHours(6, 0, 0, 0);
      if (next6am <= now) next6am.setDate(next6am.getDate() + 1);
      return next6am.getTime() - now.getTime();
    })();
    await sapIngestQueue.add('sap-ingest', {}, {
      delay: msUntil6am,
      repeat: { every: 24 * 60 * 60 * 1000 },
      removeOnComplete: 10,
      removeOnFail: 10,
    });

    // First-contact campaign worker — runs every 5 minutes
    const { default: processFirstContact } = await import('./processors/firstContact.processor.js');
    new Worker('first-contact', processFirstContact, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await firstContactQueue.add('first-contact-scan', {}, {
      repeat: { every: 5 * 60 * 1000 },
      removeOnComplete: 100,
      removeOnFail: 50,
    });

    // Wrong-number 7-day timeout scanner — runs once daily (P5.6)
    const { default: processWrongNumberTimeout } = await import('./processors/wrongNumberTimeout.processor.js');
    new Worker('wrong-number-timeout', processWrongNumberTimeout, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await wrongNumberQueue.add('wrong-number-scan', {}, {
      repeat: { every: 24 * 60 * 60 * 1000 },
      removeOnComplete: 10,
      removeOnFail: 10,
    });

    // 24-month re-touch scanner — runs once daily (P5.4)
    const { default: processRetouch } = await import('./processors/retouch.processor.js');
    new Worker('retouch', processRetouch, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await retouchQueue.add('retouch-scan', {}, {
      repeat: { every: 24 * 60 * 60 * 1000 },
      removeOnComplete: 10,
      removeOnFail: 10,
    });

    // Orphaned-leads reconciliation scanner — runs once daily (P7.1)
    const { default: processReconciliation } = await import('./processors/reconciliation.processor.js');
    new Worker('reconciliation', processReconciliation, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await reconciliationQueue.add('reconciliation-scan', {}, {
      repeat: { every: 24 * 60 * 60 * 1000 },
      removeOnComplete: 10,
      removeOnFail: 10,
    });

    // SAP write-retry worker — drains idempotent SAP writes that failed a transient
    // Ashva flake (Amendment 2 P1). No repeatable job; controllers enqueue on demand
    // via enqueueSapWriteRetry(). BullMQ handles the per-job exponential backoff.
    const { default: processSapWriteRetry } = await import('./processors/sapWriteRetry.processor.js');
    new Worker('sap-write-retry', processSapWriteRetry, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });

    console.log('[Queue] Workers started: drip-messages (every 5m), sla-alerts (every 2m), followup-tasks, idle-scanner (daily), reactivation-scanner (daily), notifications, sap-lead-ingest (daily 06:00), first-contact (every 5m), wrong-number-timeout (daily), retouch (daily), reconciliation (daily), sap-write-retry (on-demand)');
  } catch (err) {
    console.error('[Queue] Failed to start workers:', err.message);
  }
}
