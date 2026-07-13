import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import cors from 'cors';
import { fileURLToPath } from 'url';
import { dirname, join, resolve } from 'path';

import mysqlMiddleware, { databases } from './middleware/mysqlMiddleware.js';
import telecallerRouter from './apis/telecaller/routes/index.js';

import redis, { whenRedisReady, isRedisReady } from './config/redis.js';
import { startWorkers } from './queues/index.js';
import { getLatestTick } from './utils/engineMetrics.js';

const app = express();
const PORT = process.env.PORT || 4002;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const PROD_ORIGINS = [
  'https://telecaller.chesadentalcare.com',
  'https://leads.chesadentalcare.com',
  'https://sales.chesadentalcare.com',
];

const isLocalhost = (origin) =>
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);

const corsConfig = {
  origin: (origin, callback) => {

    if (!origin) return callback(null, true);
    if (isLocalhost(origin)) return callback(null, true);
    if (PROD_ORIGINS.includes(origin)) return callback(null, true);
    return callback(new Error(`CORS: origin ${origin} not allowed`));
  },
  methods: ['GET', 'POST', 'PATCH', 'OPTIONS', 'DELETE', 'PUT'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Cookie'],
  credentials: true,
};

app.use(cors(corsConfig));
app.options('*', cors(corsConfig));

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', timestamp: Date.now() });
});

app.use(express.json({
  limit: '5mb',
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));
app.use(mysqlMiddleware);

const uploadsDir = resolve(__dirname, '..', process.env.UPLOADS_DIR || './uploads');
app.use(process.env.UPLOADS_PUBLIC_PREFIX || '/uploads', express.static(uploadsDir));

app.use('/api/telecaller', telecallerRouter);

app.use((err, req, res, _next) => {
  console.error('Unhandled error:', err);
  res.status(err.status || 500).json({
    success: false,
    message: err.message || 'Internal server error',
  });
});

app.listen(PORT, async () => {
  console.log(`Telecaller API gateway listening on port ${PORT}`);

  globalThis.__telecallerDb = databases.telecaller;

  const redisReady = await whenRedisReady();
  console.log(`Redis: ${redisReady ? 'connected' : 'not available (queues disabled)'}`);

  await startWorkers();

  if (!redisReady) {
    console.warn(
      '\n[ALERT] Redis is DOWN — background automation is PAUSED:\n' +
      '        drip sends, SLA timers, follow-ups, idle/reactivation scans, SAP-ingest, notifications.\n' +
      '        Core CRM, the call worklist and SAP flows are unaffected (pure-MySQL).\n' +
      '        Start Redis and restart this process to resume automation.\n',
    );
  }

  const STALE_MS = 15 * 60 * 1000;
  let lastRedisUp = redisReady;
  let lastDripStale = false;
  const heartbeat = setInterval(async () => {
    const up = isRedisReady();
    if (up !== lastRedisUp) {
      if (up) console.log('[redis-heartbeat] Redis recovered — background automation resuming');
      else console.warn('[redis-heartbeat] Redis went DOWN — background automation paused (CRM + call worklist still up)');
      lastRedisUp = up;
    }
    if (up) {
      try {
        const tick = await getLatestTick(databases.telecaller, 'drip');
        const ageMs = tick?.ran_at ? Date.now() - new Date(tick.ran_at).getTime() : Infinity;
        const stale = ageMs > STALE_MS;
        if (stale && !lastDripStale) {
          const mins = Number.isFinite(ageMs) ? Math.round(ageMs / 60000) : 'never';
          console.warn(`[ALERT] drip engine STALE — last tick ${mins} min ago (Redis is up; engine should tick every 5m). Background sends may be stalled.`);
        } else if (!stale && lastDripStale) {
          console.log('[engine-heartbeat] drip engine recovered — ticking again');
        }
        lastDripStale = stale;
      } catch {   }
    }
  }, 5 * 60 * 1000);
  if (heartbeat.unref) heartbeat.unref();
});
