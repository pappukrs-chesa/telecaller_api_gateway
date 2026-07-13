# Backend Architecture Guide — TeleCaller API Gateway

**For the new maintainer.** This explains how the backend is wired: what starts what, how an HTTP request flows, what runs on its own in the background, and how a lead moves through its lifecycle — file by file. Everything here was verified against the code (`file:line` refs included).

> **TL;DR of the whole system:** It's a Node/Express (ESM) service on **port 4002** with **two runtimes** — (1) an HTTP API under `/api/telecaller`, and (2) a set of **BullMQ background workers** (cron-like timers) that need Redis. It sits over **two data planes**: **MySQL** (`telecaller_crm` — the working surface the dashboard reads/writes) and **SAP Business One "Ashva"** (the system of record for the sales *opportunity*). The central DB row is `lead_extensions`, one per SAP opportunity, keyed by `opportunity_doc_entry`.

---

## Table of contents
1. [Boot sequence](#1-boot-sequence--srcappjs)
2. [The request pipeline (middleware & gates)](#2-the-request-pipeline)
3. [Directory & file map](#3-directory--file-map)
4. [The lead lifecycle (state machine)](#4-the-lead-lifecycle-state-machine)
5. [Background automation (what runs on its own)](#5-background-automation)
6. [Messaging lifecycle (WhatsApp in/out)](#6-messaging-lifecycle)
7. [Meetings & quotations](#7-meetings--quotations)
8. [SAP integration](#8-sap-integration)
9. [Data model (tables)](#9-data-model)
10. [Feature flags & "what's live vs staged"](#10-feature-flags--whats-live-vs-staged)
11. [Gotchas a new maintainer MUST know](#11-gotchas)
12. [How to run it](#12-how-to-run-it)

---

## 1. Boot sequence — `src/app.js`

In order (`app.js`):
1. `dotenv.config()` loads `.env`.
2. Express app; **CORS** (any localhost in dev, 3 prod origins) — `:39-53`.
3. `GET /health` — unauthenticated liveness — `:56`.
4. `express.json({ verify })` — parses JSON **and stashes `req.rawBody`** so the WhatsApp webhook can verify Meta's HMAC signature — `:63`.
5. `mysqlMiddleware` — attaches `req.db = { telecaller, sales, production }` to every request — `:67`.
6. Static `/uploads` (payment proofs, PDFs) — `:71`.
7. Mounts the telecaller router at **`/api/telecaller`** — `:74`.
8. Global error handler → `{ success:false, message }` — `:76`.
9. `app.listen(4002)` → then **waits for Redis** (`whenRedisReady()`) → **`startWorkers()`** boots all background jobs — `:92-95`.
10. If Redis is down, prints a loud `[ALERT]` (automation paused, CRM still works) and starts a 5-min **heartbeat** that also alerts if the drip engine goes stale (>15 min without a tick) — `:100-142`.

**Key idea:** the HTTP API and the background workers boot in the same process, but the workers only start if Redis connects. `globalThis.__telecallerDb` is set so workers (which run outside Express) can reach the MySQL pool — `:87`.

---

## 2. The request pipeline

Every authenticated request flows through this exact order:

```
CORS → express.json(+rawBody) → mysqlMiddleware → router
      → [public routes bypass auth]
      → telecallerAuth (JWT) → route-specific gates → controller → error handler
```

**Auth** (`apis/telecaller/middleware/auth.js`): `telecallerAuth` verifies the Bearer JWT (12h expiry, minted by `controllers/auth.js` login), sets `req.user = {id, username, role}`. `requireRole(...)` guards specific routes. Roles: `telecaller, sale_staff, coordinator, sale_head, manager, admin`.
> ⚠️ `JWT_SECRET` falls back to a hardcoded dev secret — **must** be set in prod. Passwords are md5 (legacy). Set a real secret before go-live.

**The 4 "gates"** (`apis/telecaller/middleware/gates.js`) enforce SOP rules by querying `lead_extensions`:
| Gate | Blocks unless… | HTTP on fail |
|---|---|---|
| `phoneVerifiedGate` | `phone_verified=true` | 403 |
| `qualificationGate` | all 8 qualification fields + a decided `first_call_route` are set | 400 |
| `crmLockedGate` | `crm_locked=0` (a breached quote SLA locks the lead) | 423 |
| `designGate` | Zoom form has `layout_shared` + `design_fee_discussed` (validated after multer) | 422 |

**SAP session** (`middleware/CheckSession.js`): applied *only* on SAP-touching routes (`POST /leads`, `sync-sap`, `/sap/*`). It calls `getSessionId()` and sets `req.session_id`. Deliberately **absent** on `/qualify` so a SAP outage can't block the MySQL capture.

**Databases** (`middleware/mysqlMiddleware.js`): three MySQL pools on one server — `telecaller` (primary R/W), `sales` + `production` (read-only reference). Pool timezone is pinned to **`+05:30` (IST)** — this must stay aligned with `TZ=Asia/Kolkata` and `utils/istClock.js` or every scheduled time drifts.

---

## 3. Directory & file map

### Entry / infra
| File | Role | Triggered by |
|---|---|---|
| `src/app.js` | Boot, middleware wiring, Redis heartbeat | `npm start` |
| `src/apis/telecaller/routes/index.js` | **All route → controller mappings** (read this to find any endpoint) | mounted by app.js |
| `src/queues/index.js` | Creates 13 BullMQ queues; `startWorkers()` registers workers + repeatable schedules | app.js at boot |
| `src/config/redis.js` | Optional ioredis client; `whenRedisReady/isRedisReady` | app.js, queues |
| `src/config/apiConfigSetup.js` | `TELECALLER_SAP_DB='ashva_live'`, `SAP_BASE_URL` | SAP callers |
| `src/config/upload.js` | multer disk storage (5 MB) for proofs/summaries/quotes | meeting/close routes |
| `src/middleware/mysqlMiddleware.js` | MySQL pools → `req.db` | global |
| `src/middleware/CheckSession.js` | SAP session → `req.session_id` | SAP routes |
| `src/apis/telecaller/middleware/auth.js` | JWT verify + `requireRole` | global (authed section) |
| `src/apis/telecaller/middleware/gates.js` | The 4 business-rule gates | per route |
| `src/utils/withTransaction.js` | `BEGIN…COMMIT` wrapper (pools are autocommit) | multi-write controllers |
| `src/utils/dbErrors.js` | MySQL ENUM error → clean 422 | write controllers |
| `src/utils/istClock.js` | All scheduling math pinned to IST (slots, skip Sun/holidays) | drip/first-contact/retouch |

### Controllers (HTTP handlers) — `src/apis/telecaller/controllers/`
| File | Endpoints (see routes/index.js) |
|---|---|
| `auth.js` | `POST /login` |
| `leads.js` | create/update lead, verify-phone, hand-back, unarchive, timeline |
| `attempts.js` | **`POST /leads/:id/attempt`** (the call-disposition entry point), edit first attempt |
| `qualification.js` | `PUT /leads/:id/qualify` |
| `routeOutcome.js` | *not a route* — the disposition→route dispatcher called by `logAttempt` (flag-gated) |
| `drip.js` | `enterDrip`/`exitDrip` + cadence tables |
| `dripContent.js` | per-touch drip content constant + seeder |
| `meetings.js` | zoom/physical schedule, resend, reschedule, summary, SLA, design fee |
| `recovery.js` | recovery-whatsapp, recover-number |
| `webhooks.js` | WhatsApp webhook (in/out), reclassify, ack, send free-text reply |
| `whatsappClassifier.js` | inbound intent classifier (stop/zoom/meeting/vague) |
| `quotations.js` | quotation CRUD + versioning + SAP sync |
| `quotationDelivery.js` | PDF preview, send/retry via WhatsApp |
| `followUps.js` | follow-up task list/complete |
| `discountApproval.js` | over-threshold discount approval workflow |
| `closure.js` | `PUT /leads/:id/close` (WON/LOST) |
| `handover.js` | hand a lead to a salesperson; sales pipeline |
| `queues.js` | all the `GET /queue/*` worklist reads |
| `leadDetail.js` | `GET /leads/:id` (full detail) |
| `analytics.js` | dashboard, manager flow-oversight, reconciliation report |
| `notifications.js` | in-app notifications |
| `stream.js` | `GET /stream/conversations` SSE live chat |
| `sapRefs.js` | `/sap/*` reference dropdowns |

### Utils / services (no routes)
`whatsappClient.js` (Meta API wrapper), `meetingWhatsapp.js`, `meetingEmail.js` (SMTP), `zoomClient.js` (Zoom OAuth), `conversationEvents.js` (in-process SSE bus), `quotationPdf.js`, `predictedClose.js`, `callLogState.js`, `salesHandover.js`, `engineMetrics.js`, `sapActivitySync.js`, `sapStageSync.js`, `sapUdfSync.js`, `sapBpCache.js`, `SapLogin.js`, `services/sapOpportunity.js`, `services/sapWriteErrors.js`, `services/paymentLink.js` (stub).

### Background workers — `src/queues/processors/`
`dripEngine`, `firstContact`, `slaMeeting`, `idleScanner`, `neglectScanner`, `reactivation`, `wrongNumberTimeout`, `retouch`, `reconciliation`, `followUp`, `notification`, `sapIngest`, `sapWriteRetry`, `placeholder` (dead stub).

---

## 4. The lead lifecycle (state machine)

The master state column is **`lead_extensions.stage`** (a free `VARCHAR(50)` — values are convention, not DB-enforced). Values seen across the code:
`new → unqualified → (rapid/full_qualified) → qualified → zoom_meeting_done | physical_meeting_scheduled → sales_handover → closed_won / closed_lost`, plus side-states `six_month_funnel`, `requalification`, `handed_back`, `archived`.

### Life of a lead
1. **Created → `new`.** Two entry paths, both land `lead_extensions` at `stage='new'`, `first_call_route='pending'`:
   - **SAP daily ingest** (06:00) discovers new open opportunities and inserts skeleton rows (discovery-only — never overwrites stage).
   - **Manual create** (`POST /leads`, `leads.js:271`) creates the SAP BusinessPartner + Opportunity, inserts the row, and immediately seeds a **touch-0 call nudge scheduled NOW** so it tops the Calls Due list.
2. **Phone gate + First Contact.** `verifyPhone` flips `phone_verified=true` (required by `phoneVerifiedGate`). The **First Contact campaign** (`first_contact_state`, "6 touches / 12 days, 4 call attempts") drops `call_nudges` onto the rep's worklist over time.
3. **Call disposition** — `POST /leads/:id/attempt` → `logAttempt` (`attempts.js:31`). It first guards against acting on a parked/closed lead, runs the **Smart Call Log** rules (`callLogState.js` — a `wrong_number` locks calling; being "reached" removes wrong_number), inserts a `lead_attempts` row, then routes. **The routing depends on the `ROUTE_OUTCOMES` flag:**
   - **`ROUTE_OUTCOMES=false` (default today):** minimal handling only — close nudges, stop First Contact on contact, schedule a callback nudge. **No auto archive/drip/requalify.** `no_response`≥4 just returns `triggerRecovery=true` to the frontend.
   - **`ROUTE_OUTCOMES=true`:** `routeOutcome.js` runs the full state machine ↓
4. **Full disposition routing** (`routeOutcome.js`, when armed):
   | Disposition | Routes to |
   |---|---|
   | **Engaged**, ready now | `meeting_pending` → meeting flow |
   | **Engaged**, not ready | enters a **drip track** by timeline bucket |
   | **Call Back** | sets `callback_at` + callback nudge; 2 bounded retries then drip |
   | **Not Interested → genuine_no** | **ARCHIVED** |
   | **Not Interested → timing_budget** | **6-month nurture drip + Re-qualification queue** (`six_month_funnel`) |
   | **Not Interested → already_purchased** | **24-month long-cycle drip** |
   | **No Response** (4th attempt) | **ARCHIVED** |
   | **Wrong Number** | sets `wrong_number_at` (7-day recovery clock), locks calling |
5. **Recovery paths.** Wrong number → `recoverNumber` corrects the phone, un-archives, clears the call lock, re-seeds First Contact. No-response exhaustion → `sendRecoveryWhatsapp` (`chesa_recovery_v1`) starts a 7-day-then-60-day dormant clock. Any archived lead → `unarchiveToNoResponse` (one-button revive to `new` + re-qual flag).
6. **Qualification → `qualified`.** `PUT /leads/:id/qualify` (`qualification.js:68`) writes all fields in one UPDATE, computes `predicted_closing_date` from the timeline bucket (floored +6 months on re-qualification), and pushes predicted-close + competitors + stage to SAP.
7. **Meeting.** Zoom → `zoom_meeting_done`/`sales_handover`/`six_month_funnel`. Physical → `performHandover` (real SAP ownership write) → `physical_meeting_scheduled`, and **exits any active drip** (`exited_meeting_booked`).
8. **Sales handover → `sales_handover`.** `handoverToSales` assigns the SAP opp to a real salesperson and notifies them; the lead appears in `GET /sales/pipeline`. Sales can hand it back (`handed_back` → Reactivation queue).
9. **Closure (terminal).** `PUT /leads/:id/close` → WON creates a **SAP Sales Order** + `closed_won`; LOST → `closed_lost` (or `six_month_funnel` if flagged for reactivation).

**Predicted-close provenance** (`predictedClose.js`): three sources with precedence `auto_track(1) < manual(2) < drip_confirmed(3)`; a weaker source can't overwrite a stronger stored date (race-safe via a WHERE guard).

---

## 5. Background automation

All registered in `queues/index.js` `startWorkers()`. **None run if Redis is down.**

| Job | Schedule | What it does |
|---|---|---|
| **drip engine** | every **5 min** | Sends the next due WhatsApp template or drops a `drip_anchor` call nudge; advances the touch index; re-projects close date; completes/parks the track |
| **first-contact** | every **5 min** | Materializes the next opening touch (call nudge / deferred creative) |
| **sla-alerts** | every **2 min** | Physical-meeting SLA: 6h no summary → notify; 12h no quote → **`crm_locked=true`** + notify |
| **neglect scanner** | **hourly** | New lead untouched >24h (and <7d old) → rep+manager alert |
| **idle scanner** | daily | Quote sent but no follow-up >14d → manager escalation + mark tasks overdue |
| **reactivation** | daily | `six_month_funnel` with `reactivate_by` within 7d → rep reminder |
| **wrong-number timeout** | daily | `wrong_number_at` > 7d → **archive** + SAP sync + cancel nudges |
| **retouch** | daily | 24-month `reactivate_by` due → `stage='new'` + re-seed First Contact |
| **reconciliation** | daily | Orphan leads (in no workflow) → orphan alert (the termination-proof safety net) |
| **sap-lead-ingest** | daily **06:00** | Discovers new SAP opportunities → skeleton `lead_extensions` rows |
| **followup-tasks** | on-demand | Marks a specific follow-up overdue 1h after its due time |
| **notifications** | on-demand | Generic in-app notification writer |
| **sap-write-retry** | on-demand | Retries idempotent SAP writes with exponential backoff (**no producer wired yet** — see §10) |

**Drip engine tick** (`dripEngine.processor.js`): selects `drip_sequence_state` rows where `status='active' AND next_message_at <= NOW()` (and lead not terminal/dormant/opted-out), oldest first, `LIMIT DRIP_SCAN_LIMIT` (50). For each: read the touch at `current_message_index`; if `call` → schedule a nudge; if `whatsapp` → claim a `whatsapp_messages` row (UNIQUE dedupe) then send the template; advance index + reschedule `next_message_at` at the cadence gap; when the last touch is sent, atomically complete the track — the **24-month** track **re-opens** the lead to `new` (+ re-seed First Contact), every other track parks it **dormant**.

Track cadences (`drip.js` `TRACK_CADENCE_DAYS`): 1-month = 9 touches/17d · 3-month = 19/90d · 6-month+ = 13/168d · 24-month = 16/715d.

---

## 6. Messaging lifecycle

### Outbound WhatsApp (`utils/whatsappClient.js`)
Three send functions → Meta Cloud API: `sendWhatsAppTemplate` (recovery, drip, meeting, clarify — window-exempt), `sendWhatsAppDocument` (quotation PDF header), `sendWhatsAppText` (rep free-text, **only within the 24h care window**). All honor `WHATSAPP_DRY_RUN` (log + fake id). Every send is logged to `whatsapp_messages` with a `message_type`.

### Inbound WhatsApp (`controllers/webhooks.js`)
`POST /webhooks/whatsapp` (public):
1. **Signature verify** (`verifyWhatsappSignature`) — HMAC over `req.rawBody`; fail-closed once `WHATSAPP_APP_SECRET` is set.
2. **Handler** 200s immediately, then splits **status callbacks** (sent/delivered/read/failed → updates `whatsapp_messages`; a `delivered` on a quotation triggers the T+1/3/7/14 **follow-up tasks**) from **inbound messages**.
3. **Inbound** → classify intent (`stop|zoom|meeting|vague`) → resolve the owning lead (by context id → recent outbound → last-10-digit phone match) → insert `whatsapp_inbound` → update `last_inbound_at` (opens 24h window) → push to SSE.
4. **Route by intent:** **STOP** always opts-out + archives; **drip reply** exits the drip (`exited_replied`); when `WHATSAPP_INBOUND_ROUTING=true`: **meeting** → notify rep, **zoom** → re-qualification flag, **vague** → auto-send `chesa_clarify` (≤2×) then notify.
5. Rep-facing: `POST /leads/:id/reclassify` (fix intent), `/replies/ack` (clear badge), `/replies/send` (free-text within 24h).

Live chat updates use **SSE** (`stream.js` + `conversationEvents.js`, an in-process EventEmitter) — works only because the app runs as a **single process** (`instances:1`).

---

## 7. Meetings & quotations

**Zoom** (`POST /leads/:id/zoom-meeting`): creates a Zoom meeting (S2S OAuth, non-blocking) → `meeting_records(type='zoom')` → stage move (fee paid → `sales_handover`; declined → `six_month_funnel`; else `zoom_meeting_done`) → email + WhatsApp confirmation. **Physical** (`.../physical-meeting/schedule`): reconfirm address (SAP BP patch) → `performHandover` (awaited SAP ownership write) → `physical_meeting_scheduled` → exits drip → email + WhatsApp.

**SLA timers**: summary due meeting+6h, quotation due meeting+12h; the 2-min `slaMeeting` worker sets breach flags and locks the CRM on quote breach.

**Quotations**: `createQuotation` (versioned, `DE-YYYY-MM-XXXX` via Redis INCR) → `send-whatsapp` (blocks if discount > 15% without an approved `discount_approvals` row) → generates PDF (`quotationPdf.js`) → `sendWhatsAppDocument` (`quotation_document_1`) → logs `whatsapp_messages type='quotation'`. **Follow-ups are created only when Meta reports `delivered`** (so in DRY_RUN there's no delivery callback → no follow-ups). Designer-fee link is a **stub** (`services/paymentLink.js`) until a real `PAYMENT_PROVIDER` is wired.

---

## 8. SAP integration

**Principle:** SAP ("Ashva", B1 Service Layer) is the source of truth for the *opportunity* (stage `U_CrmStage`, predicted close, ownership, activities, closure). MySQL holds a last-known cache + all CRM-only workflow state. On SAP failure, live reads fall back to the MySQL cache so the dashboard never hard-errors.

- **Session** (`SapLogin.js`): caches the `B1SESSION` (30-min), retries login 3× on Ashva's known SLD flake, and `sapRequest()` auto-re-logs-in once on a 301/401.
- **Inbound**: `sapIngest.processor.js` (daily 06:00) discovers open opportunities → skeleton rows.
- **Outbound mirrors (fire-and-forget, "Gen-1", never throw):** `sapStageSync.js` (stage → `ClosingPercentage`/`U_CrmStage` on every transition), `sapUdfSync.js` (qualification → UDFs), `sapActivitySync.js` (each call → a Conversation Activity, with self-healing field-stripping), predicted-close pushes.
- **"Gen-2" write-through** (`services/sapOpportunity.js` + `sapWriteErrors.js` + `sap-write-retry` queue): throws typed `SapWriteError`, meant for retry. **Wired but currently has no producer in the controllers** — today everything uses the Gen-1 fire-and-forget mirrors. Good to know before you "fix" the retry queue thinking it's broken.

Most SAP writes are gated behind flags: `SAP_SYNC_UDFS`, `SAP_SYNC_CLOSE_DATE`, `SAP_PUSH_CALL_ACTIVITIES`.

---

## 9. Data model

Migrations live in `migrations/*.sql`, applied by `scripts/runMigrations.js` (`npm run migrate`), tracked in the `_migrations` table (by filename). ~40 files; duplicate numeric prefixes exist but sort deterministically by full filename.

**Core tables:**
| Table | Purpose |
|---|---|
| `lead_extensions` | Central lead row (one per SAP opp). Stage cache, qualification, ownership, routing, dormancy, predicted-close, opt-out, requalify flags |
| `lead_attempts` | Every call/WhatsApp-recovery attempt; drives the no-response state machine + SAP-activity mirror columns |
| `first_contact_state` | One row per lead in the 6-touch/12-day opening campaign (`status: active/reached/exhausted/cancelled`) |
| `call_nudges` | The "Calls Due" worklist (`reason: first_contact/callback/drip_anchor`; `status: pending/done/superseded/cancelled`) |
| `drip_sequence_state` | One active drip per lead (`track: 1_month/3_month/6_plus_month/24_month`; `status: active/exited_*`) |
| `drip_sequence_history` | Snapshot of a prior drip run on re-entry |
| `drip_message_content` | Per-`(track, touch_index)` content/channel override |
| `whatsapp_messages` | Outbound log (`message_type: recovery/drip/manual/quotation/meeting`) + delivery/read receipts; UNIQUE `(opp, drip_track, drip_index)` dedupe |
| `whatsapp_inbound` | Every inbound reply (`intent: stop/meeting/zoom/vague`), dedup by `wa_message_id` |
| `meeting_records` | Zoom + physical meetings, SLA timers, design-fee seam |
| `quotations` / `quotation_line_items` | Versioned quotes + line items |
| `discount_approvals` | Over-threshold discount approval workflow |
| `follow_up_tasks` | Auto follow-ups at T+1/3/7/14 after quote delivery |
| `closure_records` | WON/LOST detail |
| `notifications` | In-app notifications |
| `login` | Users; `sap_employee_id` maps username → SAP ownership |
| `engine_tick_metrics` | Per-tick scheduler health (feeds the stale-engine alert + flow-oversight) |

---

## 10. Feature flags & "what's live vs staged"

These `.env` flags change behavior dramatically — this is often the answer to "why doesn't X happen automatically?":

| Flag | Effect if OFF/false |
|---|---|
| **`ROUTE_OUTCOMES`** | **OFF by default.** Call dispositions do NOT auto-archive/drip/requalify — only minimal nudge handling runs. The whole `routeOutcome.js` state machine is inert until this is `true` (it needs FE fields `ready_now`, `not_interested_reason`, `callback_at`). |
| **`WHATSAPP_DRY_RUN`** | If `true`, WhatsApp sends are simulated (fake id). **Currently `false` in the local `.env` (live).** Keep `true` on the server until templates are approved. |
| **`FIRST_CONTACT_AUTOMATION`** | Gates *seeding* of first-contact campaigns; off ⇒ the first-contact worker has nothing to process. |
| **`WHATSAPP_INBOUND_ROUTING`** | Off ⇒ inbound classifier side-effects (meeting notify / re-qual / vague re-prompt) don't fire. STOP opt-out is always honored. |
| **`WHATSAPP_APP_SECRET`** | Unset ⇒ webhook signature check is **fail-open** (accepts unsigned). Set it before prod. |
| **`SAP_SYNC_UDFS` / `SAP_SYNC_CLOSE_DATE` / `SAP_PUSH_CALL_ACTIVITIES`** | Gate the corresponding SAP write-through. |
| **Redis down** | Master switch — no background workers run at all; app degrades to plain CRUD. |

**Staged-but-not-wired** (don't mistake for bugs): the Gen-2 `sapOpportunity`/`SapWriteError`/`sap-write-retry` stack has no controller producers yet; `zoomClient` cancel/delete path is only used by reschedule; `placeholder.js` is a dead stub.

---

## 11. Gotchas

- **`stage` is a free VARCHAR** — no DB enum protects it; values are enforced by convention. Grep before adding a new one.
- **Timezone is load-bearing** — MySQL pool `+05:30`, `TZ=Asia/Kolkata`, and `istClock` must agree or scheduled times drift. `istClock` uses a fixed offset (fine because India has no DST).
- **SSE needs a single process** (`instances:1`). Scaling out silently breaks live chat/badges until swapped to Redis pub/sub.
- **Quotation follow-ups depend on the real `delivered` webhook** — none arrive in DRY_RUN, so no follow-ups get created.
- **Webhook is fire-and-forget after a 200** — errors are swallowed to logs (`[whatsapp-webhook]` prefix). Check logs when replies "don't route."
- **The SLA worker reads `globalThis.__telecallerDb`** — if that global isn't set at boot, SLA checks silently skip.
- **`withTransaction`** must be used for multi-write controllers (pools are autocommit); use `tx.query` inside, not `req.db`.
- **JWT secret + md5 passwords** — harden before prod.

---

## 12. How to run it

```bash
npm install
npm run migrate       # apply migrations/*.sql (tracked in _migrations)
npm run seed:drip     # seed drip_message_content from the DRIP_CONTENT constant
npm run dev           # nodemon; or: npm start
```
Needs: MySQL (`DB_*` env), Redis (for automation — optional for CRUD), SAP creds (`BASE_URL` + login), WhatsApp env (`WHATSAPP_URL`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_BUSINESS_ID`). Health check: `GET /health`. Everything else is under `/api/telecaller`.

**Reading order for a new maintainer:** `routes/index.js` (the index of everything) → `attempts.js` + `routeOutcome.js` (the lead brain) → `drip.js` + `dripEngine.processor.js` (the automation core) → `webhooks.js` (messaging) → `queues/index.js` (the timers).

---
*Generated 2026-07-13 from a full read of the working tree. See also `claude-plan/GO_LIVE_RUNBOOK.md`, `claude-plan/DRIP_GOLIVE_FINDINGS.md`, and `WHATSAPP_TEMPLATES_FOR_META_APPROVAL.md`.*
