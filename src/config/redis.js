import Redis from 'ioredis';

const REDIS_HOST = process.env.REDIS_HOST || '127.0.0.1';
const REDIS_PORT = parseInt(process.env.REDIS_PORT || '6379', 10);
const REDIS_PASSWORD = process.env.REDIS_PASSWORD || undefined;

let redis = null;
let isReady = false;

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

    if (!isReady && err.code === 'ECONNREFUSED') return;
    console.error('[Redis] Error:', err.message);
  });

  client.on('close', () => {
    isReady = false;
  });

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

export const isRedisReady = () => isReady;

export const whenRedisReady = (timeoutMs = 10000) => {
  if (isReady) return Promise.resolve(true);
  const timeout = new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), timeoutMs);
    if (t.unref) t.unref();
  });
  return Promise.race([readyPromise, timeout]);
};

export default redis;

export const getRedisConfig = () => ({
  connection: {
    host: REDIS_HOST,
    port: REDIS_PORT,
    password: REDIS_PASSWORD,
    maxRetriesPerRequest: null,
    lazyConnect: true,
  },
});
