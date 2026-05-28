// Queue registry — all BullMQ queues are created and exported from here.
//
// Processors are registered in startWorkers() which should be called once
// at app boot. If Redis is unavailable, queues are created but jobs will
// fail silently (logged). This keeps the app running without Redis for
// core CRUD operations.

import { Queue } from 'bullmq';
import { getRedisConfig, isRedisReady } from '../config/redis.js';

const redisConfig = getRedisConfig();

// ── Queue definitions ───────────────────────────────────────────────────
// Each queue handles a specific job type. Add new queues here as features
// are built.

export const dripQueue = new Queue('drip-messages', redisConfig);
export const slaQueue = new Queue('sla-alerts', redisConfig);
export const followUpQueue = new Queue('followup-tasks', redisConfig);
export const idleScannerQueue = new Queue('idle-lead-scanner', redisConfig);
export const notificationQueue = new Queue('notifications', redisConfig);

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
