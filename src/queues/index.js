import { Queue, Worker } from 'bullmq';
import { getRedisConfig, isRedisReady } from '../config/redis.js';
import { recordTick } from '../utils/engineMetrics.js';

const redisConfig = getRedisConfig();

export const dripQueue = new Queue('drip-messages', redisConfig);
export const slaQueue = new Queue('sla-alerts', redisConfig);
export const followUpQueue = new Queue('followup-tasks', redisConfig);
export const idleScannerQueue = new Queue('idle-lead-scanner', redisConfig);

export const neglectScannerQueue = new Queue('neglect-scanner', redisConfig);
export const reactivationScannerQueue = new Queue('reactivation-scanner', redisConfig);
export const notificationQueue = new Queue('notifications', redisConfig);
export const sapIngestQueue = new Queue('sap-lead-ingest', redisConfig);
export const firstContactQueue = new Queue('first-contact', redisConfig);
export const wrongNumberQueue = new Queue('wrong-number-timeout', redisConfig);
export const retouchQueue = new Queue('retouch', redisConfig);
export const reconciliationQueue = new Queue('reconciliation', redisConfig);

export const sapWriteRetryQueue = new Queue('sap-write-retry', redisConfig);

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

export async function enqueueSapWriteRetry(data) {
  return safeAdd(sapWriteRetryQueue, `sap-retry-${data?.kind || 'unknown'}`, data, {
    attempts: 5,
    backoff: { type: 'exponential', delay: 30 * 1000 },
    removeOnComplete: 200,
    removeOnFail: 200,
  });
}

export async function startWorkers() {
  if (!isRedisReady()) {
    console.log('[Queue] Redis not available — workers not started');
    return;
  }

  try {
    const { default: processDripMessages } = await import('./processors/dripEngine.processor.js');
    const { default: processSlaChecks } = await import('./processors/slaMeeting.processor.js');

    const dripWorker = new Worker('drip-messages', processDripMessages, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    dripWorker.on('completed', (job, result) => recordTick('drip', result));
    await dripQueue.add('drip-scan', {}, {
      repeat: { every: 5 * 60 * 1000 },
      removeOnComplete: 100,
      removeOnFail: 50,
    });

    new Worker('sla-alerts', processSlaChecks, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await slaQueue.add('sla-check', {}, {
      repeat: { every: 2 * 60 * 1000 },
      removeOnComplete: 100,
      removeOnFail: 50,
    });

    const { default: processFollowUpCheck } = await import('./processors/followUp.processor.js');
    new Worker('followup-tasks', processFollowUpCheck, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });

    const { default: processIdleScan } = await import('./processors/idleScanner.processor.js');
    new Worker('idle-lead-scanner', processIdleScan, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await idleScannerQueue.add('idle-scan', {}, {
      repeat: { every: 24 * 60 * 60 * 1000 },
      removeOnComplete: 10,
      removeOnFail: 10,
    });

    const { default: processNeglectScan } = await import('./processors/neglectScanner.processor.js');
    new Worker('neglect-scanner', processNeglectScan, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await neglectScannerQueue.add('neglect-scan', {}, {
      repeat: { every: 60 * 60 * 1000 },
      removeOnComplete: 24,
      removeOnFail: 24,
    });

    const { default: processReactivationScan } = await import('./processors/reactivation.processor.js');
    new Worker('reactivation-scanner', processReactivationScan, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await reactivationScannerQueue.add('reactivation-scan', {}, {
      repeat: { every: 24 * 60 * 60 * 1000 },
      removeOnComplete: 10,
      removeOnFail: 10,
    });

    const { default: processNotification } = await import('./processors/notification.processor.js');
    new Worker('notifications', processNotification, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });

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

    const { default: processFirstContact } = await import('./processors/firstContact.processor.js');
    new Worker('first-contact', processFirstContact, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await firstContactQueue.add('first-contact-scan', {}, {
      repeat: { every: 5 * 60 * 1000 },
      removeOnComplete: 100,
      removeOnFail: 50,
    });

    const { default: processWrongNumberTimeout } = await import('./processors/wrongNumberTimeout.processor.js');
    new Worker('wrong-number-timeout', processWrongNumberTimeout, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await wrongNumberQueue.add('wrong-number-scan', {}, {
      repeat: { every: 24 * 60 * 60 * 1000 },
      removeOnComplete: 10,
      removeOnFail: 10,
    });

    const { default: processRetouch } = await import('./processors/retouch.processor.js');
    new Worker('retouch', processRetouch, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await retouchQueue.add('retouch-scan', {}, {
      repeat: { every: 24 * 60 * 60 * 1000 },
      removeOnComplete: 10,
      removeOnFail: 10,
    });

    const { default: processReconciliation } = await import('./processors/reconciliation.processor.js');
    new Worker('reconciliation', processReconciliation, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });
    await reconciliationQueue.add('reconciliation-scan', {}, {
      repeat: { every: 24 * 60 * 60 * 1000 },
      removeOnComplete: 10,
      removeOnFail: 10,
    });

    const { default: processSapWriteRetry } = await import('./processors/sapWriteRetry.processor.js');
    new Worker('sap-write-retry', processSapWriteRetry, redisConfig.connection ? redisConfig : { connection: redisConfig.connection });

    console.log('[Queue] Workers started: drip-messages (every 5m), sla-alerts (every 2m), followup-tasks, idle-scanner (daily), reactivation-scanner (daily), notifications, sap-lead-ingest (daily 06:00), first-contact (every 5m), wrong-number-timeout (daily), retouch (daily), reconciliation (daily), sap-write-retry (on-demand)');
  } catch (err) {
    console.error('[Queue] Failed to start workers:', err.message);
  }
}
