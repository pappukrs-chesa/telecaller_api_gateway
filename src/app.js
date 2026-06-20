// Telecaller CRM API Gateway — Track 1.
//
// Structurally a mirror of chesa_api_gateway/src/app.js so that when the two
// services merge, the only change is: copy src/apis/telecaller/ into
// chesa_api_gateway/src/apis/ and mount its router from Routes.js.
import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import cors from 'cors';
import { fileURLToPath } from 'url';
import { dirname, join, resolve } from 'path';

import mysqlMiddleware, { databases } from './middleware/mysqlMiddleware.js';
import telecallerRouter from './apis/telecaller/routes/index.js';
// Redis + BullMQ — optional. Boots gracefully if Redis is unavailable.
import redis, { whenRedisReady, isRedisReady } from './config/redis.js';
import { startWorkers } from './queues/index.js';
import { getLatestTick } from './utils/engineMetrics.js';

const app = express();
const PORT = process.env.PORT || 4002;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// CORS — any localhost port in dev, explicit allowlist in prod.
// Next.js dev sometimes runs on 3000/3001/3002 depending on what's free, so
// pinning specific ports caused login preflight rejections in the past.
const PROD_ORIGINS = [
  'https://telecaller.chesadentalcare.com',
  'https://leads.chesadentalcare.com',
  'https://sales.chesadentalcare.com',
];

const isLocalhost = (origin) =>
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);

const corsConfig = {
  origin: (origin, callback) => {
    // Same-origin / curl / Postman — no Origin header.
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

// Health check — no middleware, no auth.
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', timestamp: Date.now() });
});

// DS.3 — stash the raw request body so the WhatsApp webhook can verify Meta's
// X-Hub-Signature-256 (an HMAC over the exact bytes). express.json() otherwise
// consumes the stream, leaving no raw body to hash.
app.use(express.json({
  limit: '5mb',
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));
app.use(mysqlMiddleware);

// Serve uploaded files (payment proofs etc.)
const uploadsDir = resolve(__dirname, '..', process.env.UPLOADS_DIR || './uploads');
app.use(process.env.UPLOADS_PUBLIC_PREFIX || '/uploads', express.static(uploadsDir));

// Telecaller subrouter — mounted to match the frontend api-config.ts contract.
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
  // Expose DB pool to BullMQ processors (they run outside Express middleware).
  globalThis.__telecallerDb = databases.telecaller;
  // Wait for Redis to actually connect before starting workers. The 'ready'
  // event fires asynchronously *after* this callback runs, so the old
  // synchronous isRedisReady() check here always saw "not ready" and silently
  // skipped every background worker (drip, SLA, follow-up, idle scanner, etc.).
  const redisReady = await whenRedisReady();
  console.log(`Redis: ${redisReady ? 'connected' : 'not available (queues disabled)'}`);
  // Start BullMQ workers (drip, SLA checker, etc.) — no-op if Redis unavailable.
  await startWorkers();

  // DS.6 — make a Redis outage loud. When Redis is down the workers silently
  // no-op, so leads stall mid-track with no error. Core CRM + the call worklist
  // are pure-MySQL and keep working; only background automation pauses.
  if (!redisReady) {
    console.warn(
      '\n[ALERT] Redis is DOWN — background automation is PAUSED:\n' +
      '        drip sends, SLA timers, follow-ups, idle/reactivation scans, SAP-ingest, notifications.\n' +
      '        Core CRM, the call worklist and SAP flows are unaffected (pure-MySQL).\n' +
      '        Start Redis and restart this process to resume automation.\n',
    );
  }
  // Heartbeat — surface a Redis state change that happens AFTER boot. Logs only
  // on transition (up→down / down→up) so steady state stays quiet. Unref'd so it
  // never keeps the process alive on its own.
  //
  // P7.2 — also watch the drip engine for staleness. When Redis is UP the engine
  // should tick every 5m; if the newest engine_tick_metrics row for 'drip' is older
  // than STALE_MS the engine has wedged (no error, just stopped) — alert. Skipped
  // while Redis is down (that outage is already alerted above, and no ticks are
  // expected). Transition-only so a persistent stall logs once, not every interval.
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
      } catch { /* metrics table not migrated yet — ignore */ }
    }
  }, 5 * 60 * 1000);
  if (heartbeat.unref) heartbeat.unref();
});
