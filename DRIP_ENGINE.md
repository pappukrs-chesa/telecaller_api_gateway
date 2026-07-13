# Drip Engine — Full Lifecycle Guide

**For the new maintainer.** This explains the drip engine end-to-end: what a "drip" is, which files to read (and in what order), how a lead enters/runs/completes/exits a drip, and how timing + content + the predicted-close date are decided. Every claim is tied to a `file:line` you can open. Verified against the working tree.

> **TL;DR:** A "drip" is an automated multi-week sequence of touches (some WhatsApp messages, some "call this lead" nudges) that keeps a not-yet-ready lead warm. It's driven by **one row per lead** in `drip_sequence_state` (which track, which touch #, when the next touch is due). A BullMQ worker wakes **every 5 minutes**, finds due rows, fires the touch, and moves the pointer forward. When the pointer runs off the end, the track completes.

---

## 1. Reading order

Read these in sequence and the engine unfolds logically:

| # | File | What you learn |
|---|---|---|
| 1 | `src/apis/telecaller/controllers/drip.js` | The **cadence tables** (timing), **enter/exit** logic, and the close-date **projection** math |
| 2 | `src/apis/telecaller/controllers/dripContent.js` | The **content**: for each touch, call or WhatsApp, and which template |
| 3 | `src/queues/processors/dripEngine.processor.js` | **The engine** — the every-5-minute tick that does the work |
| 4 | `src/queues/index.js` (`:83-92`) | How the tick is **scheduled** (BullMQ repeatable, every 5 min) |
| 5 | `src/apis/telecaller/controllers/routeOutcome.js` | How leads **get put into** a drip (the upstream trigger) |
| 6 | `src/utils/predictedClose.js` | The **precedence rule** that protects the predicted close date |

Supporting cast: `firstContact.js` (`scheduleCallNudge`, `reseedFirstContact`), `whatsappClient.js` (`sendWhatsAppTemplate`), `webhooks.js` + `meetings.js` (early exits).

---

## 2. The data model (where the state lives)

| Table | Role | Key columns |
|---|---|---|
| `drip_sequence_state` | The **live pointer** — one active row per lead | `track`, `current_message_index`, `next_message_at`, `status`, `send_attempts` |
| `drip_sequence_history` | Snapshot of a **prior** drip run (kept on re-entry) | mirrors state + `ended_at`, `exit_reason` |
| `drip_message_content` | The **script**: per `(track, touch_index)` → channel + template | `channel`, `template_name`, `call_slot`, `content_label` |
| `whatsapp_messages` | Outbound log; **UNIQUE `(opp, drip_track, drip_index)`** prevents double-sends | `message_type='drip'`, `whatsapp_message_id` |

`status` values seen: `active`, `exited_completed`, `exited_manual`, `exited_replied`, `exited_meeting_booked`.

---

## 3. Lifecycle

### Stage 1 — ENTER: how a lead joins a drip

Almost always automatic, from a **call disposition** when `ROUTE_OUTCOMES=true`. In `routeOutcome.js`, four outcomes drop a lead into a track (each calls `enterDripForLead`):

| Disposition | Track | Origin tag | `routeOutcome.js` |
|---|---|---|---|
| Engaged but **not ready now** | by timeline bucket (1/3/6-month) | `engaged_not_ready` | `:147` |
| Not interested → **timing/budget** | `6_plus_month` | `requalification` | `:168` |
| Not interested → **already purchased** | `24_month` | `already_purchased` | `:177` |
| **Callback retries exhausted** | by timeline bucket | `callback_exhausted` | `:215` |

There's also a manual/HTTP path: `enterDrip` (`drip.js:124`).

**`enterDripForLead` (`drip.js:77`) — in a transaction:**
1. Validates the track (`:78`).
2. **Snapshots** any existing drip row into `drip_sequence_history` (`:84`) — preserves a prior run.
3. **Upserts `drip_sequence_state`** (`:91`): `current_message_index = 0`, `next_message_at = NOW()`, `status = 'active'`, `send_attempts = 0`. `ON DUPLICATE KEY` means re-entering **resets** the pointer to touch 0.
4. Sets `lead_extensions.first_call_route = 'drip_info'` and clears dormancy (`:107`).
5. **Projects the close date** from touch 0, writes it as source `auto_track`, pushes to SAP (`:114`).

→ Net result: a fresh `active` row with `next_message_at = NOW()`, so the next tick picks it up immediately.

---

### Stage 2 — THE TICK: the engine runs (every 5 min)

`processDripMessages` in `dripEngine.processor.js` — scheduled by `queues/index.js:88`.

**2a. Find who's due (`:78`)** — select `drip_sequence_state` where:
- `status = 'active'` **AND** `next_message_at <= NOW()`
- the lead is **not** terminal/dormant/opted-out (`stage NOT IN (...)`, `dormant_since IS NULL`, `whatsapp_opted_out = 0`)
- oldest first, `LIMIT DRIP_SCAN_LIMIT` (default **50**, `:15`).

**2b. For each due lead**, read the touch at `current_message_index`:
- Get the cadence array for the track (`TRACK_CADENCE_DAYS`, `:103`).
- Resolve content from `drip_message_content` (DB), falling back to the `DRIP_CONTENT` constant (`:125-132`) → **channel**, **template**, **call slot**.

**2c. Fire the touch — two paths:**

**➤ `call` touch (`:137`):** doesn't message anyone — drops a **call nudge** (`reason = 'drip_anchor'`) onto the rep's "Calls Due" worklist at the next working slot (`scheduleCallNudge`, `:141`), counts an `anchor`, sets `advance = true`.

**➤ `whatsapp` touch (`:150`):** **claim-then-send** for idempotency:
1. **Claim** by `INSERT` into `whatsapp_messages` (`:155`). The UNIQUE key means if two ticks race, only one wins; the loser gets `ER_DUP_ENTRY` → treated as `alreadySent`, just advances (`:167`) — **no double-send**.
2. Claim wins → **send the template** via `sendWhatsAppTemplate` (`:171`), store `whatsapp_message_id`, set `advance = true` + `countSent = true`.
3. Send **throws** (e.g. an unapproved Meta template) → **delete the claim row** (`:181`) so it retries next tick; `advance` stays false.

**2d. Failed touch (`:187`):** if `advance` is still false, increment `send_attempts`. After **5 failures** (`MAX_SEND_ATTEMPTS`, `:73`) the track is **parked** as `exited_manual` with reason `"needs_attention: send failed 5x"` (`:191`). Otherwise bump the counter and retry next tick.

**2e. Advance the pointer (`:207`):** on success:
- `nextIndex = current + 1`.
- Past the end → **complete the track** (Stage 3).
- Otherwise update the row: `current_message_index = nextIndex`, and **`next_message_at = NOW() + (cadence[nextIndex] − cadence[sendIndex]) days`** (`:212`) — the gap between the two cadence offsets is exactly how long to wait. Reset `send_attempts = 0`.
- **Re-project the close date** and write it (`auto_track`), push to SAP if it actually wrote (`:224-229`).

The tick returns `{processed, sent, anchors, completed, parked}`, recorded as health metrics by `queues/index.js:87` (feeds the stale-engine alert).

---

### Stage 3 — COMPLETE / PARK / RE-OPEN: end of the track

When the last touch fires, `completeTrack` (`:52`) atomically marks the row `exited_completed`, then `applyCompletionEffect` (`:34`) branches:

- **24-month track → RE-OPENS the lead** (`:35`): clears dormancy/archive flags, sets `stage = 'new'`, and (if `FIRST_CONTACT_AUTOMATION=true`) **re-seeds First Contact** (`reseedFirstContact`, `:66`). The loyalty→replacement loop: after ~2 years of ownership nurture, the customer becomes a fresh lead again.
- **Every other track → PARKS the lead dormant** (`:45`): `dormant_since = NOW()`, `archive_reason = 'Drip track completed without engagement'`.

---

### Stage 4 — EXIT: leaving a drip early

All of these flip `drip_sequence_state.status`:

| Trigger | New status | Where |
|---|---|---|
| Customer **replies** on WhatsApp | `exited_replied` | `webhooks.js:326` |
| Customer sends **STOP** | `exited_manual` (+ opt-out + archive) | `webhooks.js:222` |
| **Physical meeting booked** | `exited_meeting_booked` | `meetings.js:430` |
| **Manual exit** (`POST /drip/exit/:id`) | `exited_manual` (+ stage → `unqualified`) | `drip.js:161` |
| **5× send failures** | `exited_manual` (needs attention) | `dripEngine.processor.js:191` |

Terminal/dormant/opted-out leads don't need an explicit exit — the selection query (`:85-87`) simply **skips** them.

---

## 4. Cadence & content, decoded

**Timing** — `TRACK_CADENCE_DAYS` (`drip.js:12`) is an array of **day-offsets from track start**:

| Track | Cadence (day offsets) | Shape |
|---|---|---|
| `1_month` | `[0,1,2,3,6,9,12,15,17]` | 9 touches / 17 days |
| `3_month` | `[0,5,10,…,90]` | 19 touches / 90 days |
| `6_plus_month` | `[0,14,28,…,168]` | 13 touches / 168 days |
| `24_month` | `[0,10,28,60,105,160,220,285,320,390,470,545,600,645,685,715]` | 16 touches / 715 days |

The engine waits `cadence[next] − cadence[current]` days between touches.

**Content** — `DRIP_CONTENT` (`dripContent.js:8`) maps each `(track, touch_index)` to `wa(template, label)` or `call(slot, label)`. `npm run seed:drip` loads this constant into `drip_message_content` (`seedDripContent`, `:77`), which is the live source the engine reads (the constant is the fallback). Example (1-month) alternates anchor calls and WhatsApp, ending on a "Breakup — closing your enquiry" message.

Templates per track (`dripEngine.processor.js:27`): `chesa_drip_1month`, `chesa_drip_3month`, `chesa_drip_6month`, `chesa_drip_24month` (default fallback `chesa_drip_generic`).

---

## 5. Predicted-close projection (race-safe date)

`projectClosure` (`drip.js:20`) estimates completion = `anchor + (lastOffset − cadence[idx]) days`. `writePredictedClose` (`predictedClose.js:5`) writes it **only if it won't downgrade a stronger source**: rank `auto_track(1) < manual(2) < drip_confirmed(3)`, enforced by a `WHERE predicted_close_source IN (...)` guard (`:20`). So the drip's automatic estimate never clobbers a human-set or customer-confirmed date.

---

## 6. Gotchas

- **No Redis → no engine.** The worker only registers if Redis connects (`queues/index.js:74`).
- **`WHATSAPP_DRY_RUN=true`** simulates sends (fake id) but the pointer still advances — a dry-run drip "completes" without real messages.
- **Missing Meta template = send throws → retried → parked after 5×.** Until `chesa_drip_24month` (and the other pending templates) are approved, those touches fail-and-park while dry-run is off.
- **Timezone is load-bearing** — `next_message_at` math assumes IST alignment (MySQL pool `+05:30`, `TZ=Asia/Kolkata`, `istClock.js`).
- **50 leads/tick cap** (`DRIP_SCAN_LIMIT`) — fine now; a large backlog would drain slowly.
- **One active drip per lead** — `drip_sequence_state` is upserted by opportunity; re-entry snapshots the old run to history first.

---

## 7. File index

| File | Role |
|---|---|
| `src/queues/processors/dripEngine.processor.js` | The 5-minute tick (send/anchor/advance/complete/park) |
| `src/apis/telecaller/controllers/drip.js` | Cadence tables, `enterDripForLead`/`exitDrip`, `projectClosure` |
| `src/apis/telecaller/controllers/dripContent.js` | `DRIP_CONTENT` per-touch script + `seedDripContent` |
| `src/queues/index.js` | Schedules the drip worker every 5 min |
| `src/apis/telecaller/controllers/routeOutcome.js` | Enters leads into drips from call dispositions |
| `src/utils/predictedClose.js` | `writePredictedClose` precedence guard |
| `src/utils/firstContact.js` | `scheduleCallNudge`, `reseedFirstContact` (24-month re-open) |
| `src/utils/whatsappClient.js` | `sendWhatsAppTemplate` (honors `WHATSAPP_DRY_RUN`) |
| `src/apis/telecaller/controllers/webhooks.js` | Early exits: replied / STOP |
| `src/apis/telecaller/controllers/meetings.js` | Early exit: physical meeting booked |

---
*Generated from a full read of the working tree. Companion to `BACKEND_ARCHITECTURE_GUIDE.md`.*
