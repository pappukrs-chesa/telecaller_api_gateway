// Redis connection — used by BullMQ queues and optional caching.
//
// If REDIS_URL is not set or Redis is unreachable, the app still boots.
// Features that need Redis (drip cron, SLA timers, follow-up jobs) will
// log a warning and degrade gracefully. Core CRUD and SAP flows are
// unaffected.

import Redis from 'ioredis';

const REDIS_HOST = process.env.REDIS_HOST || '127.0.0.1';
const REDIS_PORT = parseInt(process.env.REDIS_PORT || '6379', 10);
const REDIS_PASSWORD = process.env.REDIS_PASSWORD || undefined;

let redis = null;
let isReady = false;

// Resolves the first time Redis fires 'ready' (or 'end' if it gives up). Boot
// code awaits this so workers don't start before the connection is actually up
// — the 'ready' event fires asynchronously *after* app.listen()'s callback runs.
let markReady;
const readyPromise = new Promise((resolve) => {
  markReady = resolve;
});

function createClient() {
  const client = new Redis({
    host: REDIS_HOST,
    port: REDIS_PORT,
    password: REDIS_PASSWORD,
    maxRetriesPerRequest: null,
    enableReadyCheck: true,

    retryStrategy(times) {
      if (times > 3) {
        console.warn('[Redis] Connection failed after 3 retries — running without Redis');
        return null;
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
    markReady(true);
  });

  client.on('error', (err) => {
    // Suppress noisy connection-refused logs after initial warning
    if (!isReady && err.code === 'ECONNREFUSED') return;
    console.error('[Redis] Error:', err.message);
  });

  client.on('close', () => {
    isReady = false;
  });

  // Fires when ioredis stops reconnecting (retryStrategy gave up). Unblock any
  // boot waiter immediately instead of making it wait out the full timeout.
  client.on('end', () => {
    isReady = false;
    markReady(false);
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
 * Resolves true once Redis is ready, or false after `timeoutMs` if it never
 * comes up. Boot code awaits this instead of calling isRedisReady()
 * synchronously — the 'ready' event fires after app.listen()'s callback, so the
 * sync check always saw "not ready" and silently skipped worker startup.
 * Falls back to false so the app still boots when Redis is genuinely down.
 */
export const whenRedisReady = (timeoutMs = 10000) => {
  if (isReady) return Promise.resolve(true);
  const timeout = new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), timeoutMs);
    if (t.unref) t.unref();
  });
  return Promise.race([readyPromise, timeout]);
};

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
    host: REDIS_HOST,
    port: REDIS_PORT,
    password: REDIS_PASSWORD,
    maxRetriesPerRequest: null,
    lazyConnect: true,
  },
});
