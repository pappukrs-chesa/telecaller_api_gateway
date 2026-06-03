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
import redis, { whenRedisReady } from './config/redis.js';
import { startWorkers } from './queues/index.js';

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

app.use(express.json({ limit: '5mb' }));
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
});
