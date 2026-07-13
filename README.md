# Telecaller API Gateway (Track 1)

Standalone Express (ESM) backend for the telecaller CRM. It powers the `telecaller-crm`
Next.js frontend (sibling folder) and is structured as a near-mirror of `chesa_api_gateway`
so the eventual merge is a copy-paste, not a rewrite.

> **New here?** Read [`BACKEND_ARCHITECTURE_GUIDE.md`](./BACKEND_ARCHITECTURE_GUIDE.md) for the
> full file-by-file walkthrough (boot → request pipeline → lead lifecycle → background jobs →
> messaging → SAP). This README is the operational quick-start.

## Architecture in 30 seconds

- **Two runtimes in one process:** (1) an HTTP API under `/api/telecaller` (port **4002**), and
  (2) **13 BullMQ background workers** (drip engine, first-contact, SLA, scanners, SAP ingest…)
  that run on timers. The workers only start if **Redis** is reachable; without Redis the CRM
  API still works, automation just pauses.
- **Two data planes:** **MySQL** (`telecaller_crm*` — the working surface the dashboard reads/writes)
  and **SAP Business One "Ashva"** (system of record for the sales *opportunity*: stage, predicted
  close, ownership, activities). The central row is `lead_extensions`, one per SAP opportunity,
  keyed by `opportunity_doc_entry`.
- **Request pipeline:** `CORS → express.json(+rawBody) → mysqlMiddleware → telecallerAuth (JWT) →
  gates → controller`. Gates (`phoneVerifiedGate`, `qualificationGate`, `crmLockedGate`,
  `designGate`) enforce SOP rules before a stage transition.

## Quick start (staging / smoke testing)

The default `.env` is wired for **staging** (`APP_ENV=staging`, `TEST_MODE=true`):

| Layer  | Target                                                                    |
|--------|---------------------------------------------------------------------------|
| MySQL  | `telecaller_crm_staging` on `13.234.5.220`                                 |
| SAP B1 | `ashva_live` — Ashva has **no** test SAP DB; test rows are auto-tagged `[TELECALLER-TEST]` for cleanup. |
| Reads  | `sales_staging`, `production_dashboard_staging` (read-only references)     |
| Redis  | required for background automation (drip/scanners/SLA). Optional for plain CRUD. |

```bash
npm install
npm run migrate          # apply migrations/*.sql (tracked in the _migrations table)
npm run seed:user        # creates user tester / test123 in `login`
npm run seed:drip        # seed drip_message_content from the DRIP_CONTENT constant
npm run dev              # nodemon on http://localhost:4002  (or: npm start)
```

Health check: `GET /health`. Frontend points here via `telecaller-crm/.env.local`:
```
NEXT_PUBLIC_API_BASE_URL=http://localhost:4002
```

Other scripts: `npm run seed:lead` (demo lead), `npm run cleanup:leads` (remove demo leads),
`npm test` (node --test).

### Test → real cutover

1. Create the real schema once: `CREATE DATABASE telecaller_crm;`
2. Edit `.env`:
   ```
   TEST_MODE=false
   APP_ENV=prod
   DB_NAME_TELECALLER=telecaller_crm
   DB_NAME_SALES=sales
   DB_NAME_PRODUCTION=production_dashboard
   ```
3. `npm run migrate` — creates tables in the real schema.
4. Restart. New leads no longer carry the `[TELECALLER-TEST]` tag.

Before flipping WhatsApp sends live, follow [`claude-plan/GO_LIVE_RUNBOOK.md`](../claude-plan/GO_LIVE_RUNBOOK.md)
and confirm the templates in [`WHATSAPP_TEMPLATES_FOR_META_APPROVAL.md`](./WHATSAPP_TEMPLATES_FOR_META_APPROVAL.md).

### After-test cleanup

```bash
npm run cleanup
```
- **MySQL**: truncates every table in the staging schema (refuses to run unless the schema name
  contains `staging`/`test` **and** `TEST_MODE=true` — two independent safeties).
- **SAP**: lists (does **not** delete) BusinessPartners + SalesOpportunities tagged
  `[TELECALLER-TEST]` so you can cancel them in the SAP B1 UI.

## Layout

```
src/
  app.js                          # Express boot, CORS, rawBody capture, mounts subrouter, starts workers, Redis heartbeat
  config/
    apiConfigSetup.js             # TELECALLER_SAP_DB = 'ashva_live', SAP_BASE_URL
    redis.js                      # optional ioredis client (whenRedisReady / isRedisReady)
    upload.js                     # multer for /uploads (proofs, summaries, signed quotes)
  middleware/
    mysqlMiddleware.js            # pools: telecaller / sales / production  → req.db
    CheckSession.js               # SAP session (ashva-only) → req.session_id
  apis/telecaller/                # ← the only domain folder (merge target)
    routes/index.js               #   ALL route → controller mappings (source of truth)
    middleware/
      auth.js                     #   JWT (Bearer) + requireRole
      gates.js                    #   phoneVerified / qualification / crmLocked / design gates
    controllers/
      auth.js  leads.js  attempts.js  routeOutcome.js  qualification.js
      drip.js  dripContent.js  meetings.js  recovery.js  webhooks.js  whatsappClassifier.js
      quotations.js  quotationDelivery.js  followUps.js  discountApproval.js
      closure.js  handover.js  queues.js  leadDetail.js  analytics.js
      notifications.js  stream.js  sapRefs.js
  queues/
    index.js                      # 13 BullMQ queues + startWorkers() (schedules)
    processors/                   # dripEngine, firstContact, slaMeeting, idleScanner,
                                  # neglectScanner, reactivation, wrongNumberTimeout, retouch,
                                  # reconciliation, followUp, notification, sapIngest, sapWriteRetry
  services/                       # sapOpportunity, sapWriteErrors, paymentLink (stub)
  utils/                          # whatsappClient, meetingWhatsapp, meetingEmail, zoomClient,
                                  # conversationEvents(SSE), quotationPdf, predictedClose,
                                  # callLogState, salesHandover, engineMetrics, istClock,
                                  # withTransaction, dbErrors, SapLogin, sap*Sync, sapBpCache
migrations/                       # ~50 .sql files (001…050), applied in filename order
scripts/
  runMigrations.js  seedTestUser.js  seedDripContent.mjs  seedDemoLead.mjs  cleanup.js …
```

## Endpoints (all under `/api/telecaller`)

`routes/index.js` is the authoritative list. Highlights:

| Method | Path | Notes |
|--------|------|-------|
| POST | `/login` | JWT issuance (12h) |
| GET/POST | `/webhooks/whatsapp` | Meta verify (GET) + inbound/status events (POST, HMAC-verified) — **public** |
| GET | `/stream/conversations` | SSE live chat (JWT via `?token=`) |
| POST | `/leads` | Creates SAP BP + Opportunity + `lead_extensions` row |
| GET | `/leads/:id` | Full lead detail |
| PATCH | `/leads/:id` | Full-field edit (phone change resets `phone_verified`) |
| PUT | `/leads/:id/verify-phone` · `/timeline` | Phone gate / timeline bucket |
| POST | `/leads/:id/attempt` | **Log a call disposition** (the lead "brain"; routes via routeOutcome when `ROUTE_OUTCOMES=true`) |
| PUT | `/leads/:id/qualify` | **Single unified qualification bar** (replaces old rapid/full-qualify); patches SAP |
| POST | `/leads/:id/zoom-meeting` · `/physical-meeting/schedule` | Meetings (gated); physical fires SAP handover + exits drip |
| PUT/POST/PATCH | `/meetings/:id/{summary,sla,confirm-timeline,zoom-outcome,design-fee-link,resend,reschedule}` | Meeting SLAs + resend/reschedule |
| POST | `/leads/:id/recovery-whatsapp` · `/recover-number` | `chesa_recovery_v1`; wrong-number recovery |
| POST | `/leads/:id/replies/{ack,send}` · `/reclassify` | Two-way WhatsApp reply + intent override |
| POST | `/drip/enter/:id` · `/drip/exit/:id` | Manual drip entry/exit (track from timeline bucket) |
| POST/GET/PUT | `/quotations…` `/quotations/:id/{preview-pdf,send-whatsapp,retry-send,sync-sap,versions}` | Versioned quotes + WhatsApp PDF delivery |
| GET/PUT | `/follow-ups…` `/approvals…` `/config/discount-limit` | Follow-ups + discount approvals |
| PUT/GET | `/leads/:id/close` · `/closure` | WON/LOST closure (WON creates a SAP Sales Order) |
| POST/GET | `/leads/:id/handover` · `/sales/{pipeline,users}` | Sales handover (SAP ownership) |
| GET | `/analytics/{dashboard,flow-oversight}` · `/reports/reconciliation` | Dashboards + manager oversight |
| GET/PUT | `/notifications…` | In-app notifications |
| GET | `/queue/{pipeline,no-response,drip,idle,dormant,reactivation,requalification,calling,drip-calls,six-month,counts}` | Sidebar worklist feeds |
| GET | `/sap/{employees,items,sources,states}` | SAP reference dropdowns |

## Background automation (BullMQ workers) — **live**

Registered in `queues/index.js` `startWorkers()` at boot (require **Redis**). This replaces the old
"cron jobs — not wired yet" note:

| Worker | Schedule | Does |
|--------|----------|------|
| `drip-messages` (drip engine) | every 5 min | Sends the next due drip WhatsApp / drops a `drip_anchor` call nudge; advances the track; completes/parks |
| `first-contact` | every 5 min | Materializes the next opening-campaign touch (call nudge) |
| `sla-alerts` | every 2 min | Physical-meeting SLA: 6h no summary → notify; 12h no quote → `crm_locked` + notify |
| `neglect-scanner` | hourly | New lead untouched >24h → rep+manager alert |
| `idle-lead-scanner` | daily | Quote sent, no follow-up >14d → escalate |
| `reactivation-scanner` | daily | `six_month_funnel` with `reactivate_by` in ≤7d → reminder |
| `wrong-number-timeout` | daily | `wrong_number_at` >7d → archive + SAP sync |
| `retouch` | daily | 24-month `reactivate_by` due → re-open to First Contact |
| `reconciliation` | daily | Orphan-lead safety net → alert |
| `sap-lead-ingest` | daily 06:00 | Discover new SAP opportunities → skeleton rows |
| `followup-tasks` / `notifications` / `sap-write-retry` | on-demand | Overdue follow-up / notif writer / SAP retry (backoff) |

## Feature flags (current `.env`) — behavior switches

| Flag | Current | Effect |
|------|---------|--------|
| `ROUTE_OUTCOMES` | `true` | Arms the full disposition→route state machine (`routeOutcome.js`). **Code default is off**; enabled here. |
| `WHATSAPP_DRY_RUN` | `false` | `true` = simulate WhatsApp sends. Keep `true` on the server until Meta templates are approved. |
| `FIRST_CONTACT_AUTOMATION` | `true` | Seeds the 6-touch/12-day opening campaign |
| `WHATSAPP_INBOUND_ROUTING` | `true` | Arms inbound classifier side-effects (STOP opt-out is always honored) |
| `SAP_SYNC_UDFS` | `true` | Mirror qualification + `U_CrmStage` to SAP |
| `WHATSAPP_APP_SECRET` | *(unset)* | Unset ⇒ webhook signature check is **fail-open** — set before prod |

## Migrating into chesa_api_gateway later

1. Copy `src/apis/telecaller/` into `chesa_api_gateway/src/apis/telecaller/`.
2. Import + mount its router in `Routes.js`: `router.use('/api/telecaller', telecallerRouter)`.
3. Add the telecaller MySQL pool to `mysqlMiddleware.js` and bring over `src/queues/` (+ `startWorkers()` call).
4. Run `migrations/` against the central host.
5. Drop this folder.

Controllers don't import anything outside `src/apis/telecaller/`; shared infra (`SapLogin`,
`CheckSession`, `upload`, `mysqlMiddleware`) mirrors the main gateway.
