// Redis connection — used by BullMQ queues and optional caching.
//
// If REDIS_URL is not set or Redis is unreachable, the app still boots.
// Features that need Redis (drip cron, SLA timers, follow-up jobs) will
// log a warning and degrade gracefully. Core CRUD and SAP flows are
// unaffected.

import Redis from 'ioredis';

const REDIS_URL = process.env.REDIS_URL || 'redis://127.0.0.1:6379';

let redis = null;
let isReady = false;

function createClient() {
  const client = new Redis(REDIS_URL, {
    maxRetriesPerRequest: null,   // BullMQ requirement
    enableReadyCheck: true,
    retryStrategy(times) {
      if (times > 3) {
        console.warn('[Redis] Connection failed after 3 retries — running without Redis');
        return null;  // Stop retrying
      }
      return Math.min(times * 500, 3000);
    },
  });

  client.on('connect', () => {
    console.log('[Redis] Connected');
  });

  client.on('ready', () => {
    isReady = true;
    console.log('[Redis] Ready');
  });

  client.on('error', (err) => {
    // Suppress noisy connection-refused logs after initial warning
    if (!isReady && err.code === 'ECONNREFUSED') return;
    console.error('[Redis] Error:', err.message);
  });

  client.on('close', () => {
    isReady = false;
  });

  return client;
}

try {
  redis = createClient();
} catch (err) {
  console.warn('[Redis] Failed to initialize:', err.message);
}

/**
 * Returns true if Redis is connected and ready.
 * Use this to guard Redis-dependent code paths so the app
 * degrades gracefully when Redis is unavailable.
 */
export const isRedisReady = () => isReady;

/**
 * The shared Redis connection. May be null if init failed.
 * Always check `isRedisReady()` before using in optional paths.
 * BullMQ creates its own connections from `getRedisConfig()`.
 */
export default redis;

/**
 * Returns the connection config for BullMQ (it needs its own connections).
 * lazyConnect: true — BullMQ connections only attempt to connect when a
 * command is actually sent. Since safeAdd() and startWorkers() both guard
 * on isRedisReady(), no commands are ever sent when Redis is unavailable,
 * so no connection errors are logged.
 */
export const getRedisConfig = () => ({
  connection: {
    host: new URL(REDIS_URL).hostname || '127.0.0.1',
    port: parseInt(new URL(REDIS_URL).port || '6379', 10),
    password: new URL(REDIS_URL).password || undefined,
    maxRetriesPerRequest: null,
    lazyConnect: true,
  },
});
