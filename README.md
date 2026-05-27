# Telecaller API Gateway (Track 1)

Standalone Express backend for the telecaller CRM frontend at
`E:/CHESA/tellecaller-crm`. Structured as a near-mirror of
`chesa_api_gateway` so the merge later is a copy-paste, not a rewrite.

## Quick start (staging / smoke testing)

The default `.env` is already wired for **staging**:

| Layer  | Target                                                                    |
|--------|---------------------------------------------------------------------------|
| MySQL  | `telecaller_crm_staging` on `13.234.5.220` (same host as chesa staging)   |
| SAP B1 | `ashva_live` — Ashva has **no** test SAP database (confirmed in the main gateway). Test rows get auto-tagged with `[TELECALLER-TEST]` for cleanup. |
| Reads  | `sales_staging`, `production_dashboard_staging` (read-only references)    |

```bash
cd E:/CHESA/telecaller_api_gateway
npm install
npm run migrate          # creates telecaller_crm_staging + tables
npm run seed:user        # creates user tester / test123 in `login`
npm run dev              # listens on http://localhost:4002
```

Frontend points here by adding to `tellecaller-crm/.env.local`:
```
NEXT_PUBLIC_API_BASE_URL=http://localhost:4002
```

### Test → real cutover

When staging tests pass and you want to flip to production:

1. **Create the real schema** (one-time, from any MySQL client):
   ```sql
   CREATE DATABASE telecaller_crm;
   ```
2. **Edit `.env`** — three lines:
   ```
   TEST_MODE=false
   DB_NAME_TELECALLER=telecaller_crm
   APP_ENV=prod
   # also switch the read-only refs back to non-staging:
   DB_NAME_SALES=sales
   DB_NAME_PRODUCTION=production_dashboard
   ```
3. `npm run migrate` — creates tables in the real schema.
4. Restart the gateway. New leads will no longer carry the `[TELECALLER-TEST]` tag.

### After-test cleanup

```bash
npm run cleanup
```

What it does:
- **MySQL**: truncates every table in `telecaller_crm_staging`. (Safe — refuses
  to run unless the schema name contains `staging` or `test`.)
- **SAP**: lists every BusinessPartner + SalesOpportunity tagged
  `[TELECALLER-TEST]`. **It does NOT auto-delete SAP rows** (SAP B1 Service
  Layer treats Opps as cancel-only, BPs require posted-doc checks). The
  script prints the CardCode / DocEntry list so you can clean them up in the
  SAP B1 UI.

The cleanup script refuses to run unless `TEST_MODE=true` *and* the schema
name looks like a staging/test schema — two independent safeties.

## Layout

```
src/
  app.js                          # Express boot, CORS, mounts the subrouter
  config/
    apiConfigSetup.js             # TELECALLER_SAP_DB = 'ashva_live'
    upload.js                     # multer for /uploads/proofs
  middleware/
    mysqlMiddleware.js            # pools: telecaller / sales / production
    CheckSession.js               # SAP session (ashva-only)
  utils/
    SapLogin.js                   # session cache + sapRequest helper
    whatsappClient.js             # Cloud API wrapper (DRY_RUN supported)
  apis/
    telecaller/                   # ← the only domain folder here.
      routes/index.js             #   merge target: copy this whole dir
      controllers/                #   into chesa_api_gateway/src/apis/telecaller/
        auth.js
        leads.js
        attempts.js
        qualification.js
        meetings.js
        recovery.js
        drip.js
        queues.js
      middleware/
        auth.js                   # JWT (Bearer)
        gates.js                  # qualificationGate, designGate
migrations/
  001_lead_extensions.sql
  002_lead_attempts.sql
  003_drip_sequence_state.sql
  004_meeting_records.sql
  005_whatsapp_messages.sql
  006_login.sql
scripts/
  runMigrations.js                # sequential .sql runner
```

## Endpoints (all under `/api/telecaller`)

| Method | Path                                    | Notes                                   |
|--------|-----------------------------------------|-----------------------------------------|
| POST   | `/login`                                | JWT issuance                            |
| POST   | `/leads`                                | Creates SAP BP + Opportunity + ext row  |
| POST   | `/leads/:id/attempt`                    | Auto-increments attempt_number          |
| POST   | `/leads/:id/rapid-qualify`              | First-call routing decision             |
| PUT    | `/leads/:id/full-qualify`               | All 6 fields; patches SAP closing date  |
| POST   | `/leads/:id/zoom-meeting`               | multer + designGate; multipart/form     |
| POST   | `/leads/:id/physical-meeting/schedule`  | **qualificationGate**; fires handoff    |
| POST   | `/leads/:id/recovery-whatsapp`          | chesa_recovery_v1 template              |
| POST   | `/drip/enter/:id`                       | Track derived from timeline bucket      |
| POST   | `/drip/exit/:id`                        | reason required                         |
| PUT    | `/leads/:id/timeline`                   | telecaller can move any direction       |
| GET    | `/queue/{no-response,drip,idle,dormant}`| Sidebar feeds                           |
| GET    | `/queue/counts`                         | Sidebar badge counts                    |

## Migrating into chesa_api_gateway later

1. Copy `src/apis/telecaller/` into `chesa_api_gateway/src/apis/telecaller/`.
2. Add `import telecallerRouter from '../apis/telecaller/routes/index.js';`
   to `chesa_api_gateway/src/routes/Routes.js` and mount it:
   `router.use('/api/telecaller', telecallerRouter);`.
3. Add the telecaller MySQL pool to `mysqlMiddleware.js`
   (or rename `req.db.telecaller` to the cluster-owned name).
4. Run `migrations/` against the central host.
5. Drop this folder.

That's it — controllers don't import anything from outside
`src/apis/telecaller/` and the shared infra files (`SapLogin`, `CheckSession`,
`upload`, `mysqlMiddleware`) are byte-identical to the main gateway's.

## Cron jobs (not wired yet)

The Track1 spec calls for:

- **`drip-engine`** — every 5 min, scan `drip_sequence_state` for rows
  with `status='active' AND next_message_at <= NOW()`. Send template,
  increment `current_message_index`, set `next_message_at` from
  `TRACK_CADENCE_DAYS`, mark `exited_completed` at end of array.
- **`no-response-recovery`** — 7 days after a recovery WhatsApp with no
  reply, set `dormant_since = NOW()`.
- **`idle-lead-scanner`** — 02:00 IST daily, flag leads with no activity
  in `IDLE_THRESHOLD_DAYS` days; surface in `/queue/idle`.

These are skeleton concerns: the controllers persist the state, the jobs
just react to it. Add them under `src/cron/` and register from `app.js`
when ready.
