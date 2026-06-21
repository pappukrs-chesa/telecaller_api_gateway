# Executive Summary

The Telecaller Lead-Journey Automation is the engine behind Chesa Dental Care's outbound dental-equipment sales. Every new enquiry is taken through a deterministic, fully-automated journey - first contact, qualification, nurture drips, and recovery - that always ends in one of three terminal states: **ARCHIVED**, **PHYSICAL MEETING** (handed to a salesperson), or **RE-QUALIFICATION**.

This document is the single reference for the system. It covers:

- **Implementation coverage** - a node-by-node verification that everything in the Lead-Journey Flowchart v1.2 and Build-Spec Amendment 1 is built.
- **Backend trigger reference** - exactly what message or action fires, on what trigger, at what time, behind which flag, and in which file.
- **Telecaller user guide** - how a rep should work the queues and log each outcome efficiently.
- **Manager guide and architecture** - the Flow-Oversight view, the worker fleet, the data model, the lifecycle state machine, SAP sync, observability, and the go-live configuration.

**Status: LIVE in production** (server 13.234.5.220). Outbound WhatsApp drips, recovery, and re-prompts send via approved Meta templates; inbound replies are classified and routed; the manager Flow-Oversight view and the daily reconciliation scan are running.

## The shape of the system at a glance

- **6 call dispositions** a rep can log: Engaged, Not Interested, Call Back, No Response, Wrong Number, Replied (WhatsApp).
- **1 automated first-contact campaign**: 6 touches across 12 days, up to 4 call attempts.
- **3 nurture drip tracks**: 1-month (call-led), 3-month (balanced), 6-month (drip-led).
- **6 WhatsApp templates** (all Meta-approved): 4 drip + recovery + clarify.
- **3 terminal states**, with every path provably terminating - verified daily by the reconciliation scanner (target = 0 orphans).

# The Lead Journey at a Glance

Read this section first - it is the whole flowchart in words. Everything that follows is detail.

## 1. Intake into First Contact
A new enquiry seeds an automated **First Contact** campaign: 6 touches over 12 days (days 0, 1, 3, 6, 9, 12), of which **4 are phone-call attempts** that appear on the rep's **Calls Due** worklist, and 2 are WhatsApp creatives.

## 2. Reached the customer?
- **No** - after all 4 call attempts with no contact, the lead is **ARCHIVED**.
- **Yes** - the rep logs one of six dispositions and the system routes automatically.

## 3. The six dispositions
- **Engaged** - capture timeline + budget, then "Ready for a meeting now?". **Yes** -> the 6/6 qualification gate -> **PHYSICAL MEETING** (handed to a salesperson). **No** -> enters the **drip** that matches the timeline (1 / 3 / 6 month).
- **Not Interested** - one-tap "Ask WHY": **Genuine no / wrong fit** -> ARCHIVED; **Timing / budget** -> RE-QUALIFICATION; **Already purchased** -> parked for a **24-month re-touch** that re-seeds First Contact.
- **Call Back** - schedule the call. On the callback: **connects + engaged** -> qualification; **connects + not interested** -> Ask WHY; **no answer after 1-2 tries** -> drip (stop calling).
- **No Response** - persist with spaced retries; when attempts are exhausted -> ARCHIVED.
- **Wrong Number** - a 7-day alternate-channel recovery window. **Recovered** -> back to First Contact on the new number; **not recovered in 7 days** -> ARCHIVED.
- **Replied (WhatsApp)** - the reply is auto-classified: **wants a meeting** -> PHYSICAL MEETING; **changed details / Zoom** -> RE-QUALIFICATION; **stop** -> opt-out + ARCHIVED; **vague** -> a bounded re-prompt loop.

## 4. Drips and the three terminals
A lead in a drip is nurtured on a fixed cadence of calls + WhatsApp. If the customer **responds during the track**, the lead exits to **RE-QUALIFICATION** (and can begin a fresh track). If the track completes with **no engagement**, the lead is **ARCHIVED**. An archived lead **re-opens automatically on any inbound reply**.

The three terminals - **ARCHIVED**, **PHYSICAL MEETING**, **RE-QUALIFICATION** - are where every lead provably ends up. A daily reconciliation scan proves no lead is ever stuck with nothing scheduled.

# Implementation Coverage vs. Flowchart & Amendment

**Verdict:** Every node, decision branch, and terminal in Lead-Journey Flowchart v1.2 is implemented in the telecaller backend, with matching frontend surfaces present. The disposition dispatcher `routeOutcome()` (`routeOutcome.js`) is the spine that deterministically lands every call outcome in one of the three terminals (ARCHIVED, PHYSICAL MEETING, RE-QUALIFICATION); first-contact automation, drips, WhatsApp inbound classification/routing, wrong-number recovery, the 24-month re-touch, and the 7-day wrong-number archive all exist as named functions/processors. Two caveats worth flagging (gating, not gaps): (a) the disposition dispatcher is guarded behind a default-off `ROUTE_OUTCOMES` flag and is "not yet wired into logAttempt" per its own header comment until the Phase-6 frontend sends the new fields; and (b) the classifier-driven inbound routing (`routeInbound`) is gated behind `WHATSAPP_INBOUND_ROUTING`, though the protective STOP opt-out and persistence/care-window/recovery/drip-exit paths are always-on. The 6 first-contact touches include 2 WhatsApp "creative" touches that are intentionally deferred (logged, not sent) until template approval (Phase 9); the 4 call attempts are fully live. With those config flags on, coverage is complete.

### Node / Decision / Terminal coverage

| Flowchart Stage | Implemented? | Backend location | Notes |
|---|---|---|---|
| NEW INBOUND LEAD -> seed FIRST CONTACT | Yes | `firstContact.js` -> `seedFirstContact` | State-only seed; worker materializes touches. Idempotent (no-op if campaign exists). |
| FIRST CONTACT: 6 touches / 12 days | Yes | `firstContact.js` -> `FIRST_CONTACT_TOUCHES`, `materializeAndAdvance` | Touches at days 0/1/3/6/9/12; worker is `firstContact.processor.js`. The 2 `whatsapp` "creative" touches are deferred (console-logged, not sent) until Phase 9 template approval. |
| FIRST CONTACT: 4 call attempts | Yes | `firstContact.js` -> `FIRST_CONTACT_CALL_LIMIT = 4`; counted in `routeOutcome.js` | 4 of the 6 touches are `call` -> Calls-Due nudges via `scheduleCallNudge`. |
| Decision "Reached the customer?" -> NO (all attempts done) -> ARCHIVED | Yes | `routeOutcome.js` (no_response branch, `used >= FIRST_CONTACT_CALL_LIMIT`) -> `exhaustFirstContact` + `archiveLead` | 4th first-contact `no_response` ends campaign and archives. |
| Decision "Reached the customer?" -> YES -> disposition dispatch | Yes | `routeOutcome.js` -> `reachFirstContact` then `switch(outcome)` | Any contact disposition (engaged/not_interested/callback/replied) reach-cancels the campaign. |
| Disposition: Engaged -> capture qualification (timeline+budget) | Yes | `qualification.js` -> `rapidQualify` / `fullQualify` (writes `timeline`, `budget_range`) | Capture surfaced via frontend qualification forms (`rapid-qualification-form.tsx`). |
| Engaged -> "Ready for a meeting now?" YES -> 6/6 gate -> PHYSICAL MEETING | Yes | `routeOutcome.js` (`readyNow` -> `route:'meeting_pending'`); gate `gates.js` -> `qualificationGate` (7 required fields); `meetings.js` -> `schedulePhysicalMeeting` | `qualificationGate` enforces all 6 qual fields + timeline before the physical-meeting route (wired in `routes/index.js`). |
| Engaged -> "Ready now?" NO -> drip by timeline | Yes | `routeOutcome.js` (`enterDripForLead(... 'engaged_not_ready')`); `drip.js` -> `TIMELINE_TO_TRACK`, `enterDripForLead` | Track derived from `lead.timeline`; `NO_TIMELINE` error if bucket missing. |
| Not Interested -> Ask WHY (one tap) | Yes | `routeOutcome.js` (`NOT_INTERESTED_REASONS`, `REASON_REQUIRED` throw) | Requires `genuine_no` / `timing_budget` / `already_purchased`. |
| ...WHY = genuine no / wrong fit -> ARCHIVED | Yes | `routeOutcome.js` -> `archiveLead(... 'genuine no / wrong fit')` | |
| ...WHY = timing/budget not now -> RE-QUALIFICATION | Yes | `routeOutcome.js` -> `markRequalification` (sets `reactivation_flag`) | |
| ...WHY = already purchased -> 24-month re-touch -> FIRST CONTACT | Yes | `routeOutcome.js` -> `scheduleReTouch(24 months)`; `retouch.processor.js` -> `reseedFirstContact` | Scanner re-seeds FIRST CONTACT when `reactivate_by` due (targets the "24-month re-touch" marker). |
| Call Back -> schedule call (cust time / next day) | Yes | `routeOutcome.js` (call_back_requested -> set `callback_at`, reset retry count); `defaultCallbackAt` -> `nextWorkingSlot` | New request always starts fresh count (Amendment Gap 2). |
| Callback outcome: connects + engaged -> qualification | Yes | `routeOutcome.js` (engaged branch clears callback then routes as Engaged) | "A connected callback is just a normal call." |
| Callback outcome: connects + not interested -> Ask WHY | Yes | `routeOutcome.js` (not_interested branch clears callback then asks WHY) | |
| Callback outcome: no answer (1-2 tries) -> drip (stop calling) | Yes | `routeOutcome.js` (no_response + `hasPendingCallback`: `CALLBACK_MAX_TRIES=2`, then `enterDripForLead(... 'callback_exhausted')`) | Bounded retries then drip on the EXISTING bucket - terminates, no fresh callback loop. |
| No Response -> retry per phase | Yes | `routeOutcome.js` (no_response, no callback -> `route:'retry'`) | First-contact retries counted separately in `first_contact_state`. |
| No Response -> "Attempts exhausted?" YES -> ARCHIVED | Yes | `routeOutcome.js` (`attemptNumber >= NO_RESPONSE_EXHAUSTED_AT = 4` -> `archiveLead`) | |
| Wrong Number -> recover via alt channel (7 days) | Yes | `routeOutcome.js` (wrong_number -> set `wrong_number_at = NOW()`, `cancelFirstContact`); `recovery.js` -> `sendRecoveryWhatsapp` / `recoverNumber` | Alt-channel = `chesa_recovery_v1` WhatsApp template. |
| Wrong Number -> "Number recovered?" YES -> FIRST CONTACT | Yes | `recovery.js` -> `recoverNumber` -> `reseedFirstContact` | Clears `wrong_number_at`/dormancy, updates phone, re-seeds (gated by `FIRST_CONTACT_AUTOMATION`). |
| Wrong Number -> "Number recovered?" NO -> ARCHIVED | Yes | `wrongNumberTimeout.processor.js` -> 7-day scan -> `stage='archived'` + sweep nudges + SAP sync | `wrong_number_at < NOW() - 7 DAY`. |
| Replied (WhatsApp) -> classify reply (auto) | Yes | `whatsappClassifier.js` -> `classifyInbound`; `webhooks.js` -> `handleInboundMessage` | Intents: stop > zoom > meeting > vague (precedence enforced). As a *call* disposition `'replied'` is a no-op in `routeOutcome.js` (handled by webhook). |
| Replied -> wants physical meeting -> MEETING | Yes | `webhooks.js` -> `routeInbound` (intent `meeting` -> notify owner to schedule handoff) | Gated behind `WHATSAPP_INBOUND_ROUTING`; rep performs the booking. |
| Replied -> changed details / Zoom -> RE-QUALIFICATION | Yes | `webhooks.js` -> `routeInbound` (intent `zoom` -> set `requalify_pending`, `reactivation_flag`, notify) | |
| Replied -> says stop -> ARCHIVED | Yes | `webhooks.js` -> `applyStopOptOut` (opt-out + archive + exit drip + SAP) | Always-on, even when routing gated off. |
| Replied -> vague -> re-prompt loop | Yes | `webhooks.js` -> `routeInbound` (intent `vague`: `MAX_INBOUND_REPROMPTS=2` then notify rep) | Sends `chesa_clarify` template up to cap. |
| DRIPS: 1-month (call-led), 3-month (balanced), 6-month (drip-led) | Yes | `drip.js` -> `TRACK_CADENCE_DAYS`; `dripContent.js` -> `DRIP_CONTENT` (per-touch channel plan); engine `dripEngine.processor.js` | Channel mix: 1m = 4 call anchors, 3m = 4 call anchors, 6m = 2 call anchors; rest WhatsApp. |
| DRIPS: "Responds during the track?" -> responds -> RE-QUALIFICATION -> new track | Yes | `webhooks.js` (drip reply -> `status='exited_replied'`; zoom intent -> `requalify_pending`); re-entry via `enterDripForLead` (resets index, snapshots to `drip_sequence_history`) | Inbound reply exits the active drip; re-qual surface drives a new track. |
| DRIPS: "Responds during the track?" -> NO -> ARCHIVED | Yes | `dripEngine.processor.js` (track complete -> `exited_completed` + `dormant_since=NOW()`, `archive_reason='Drip track completed without engagement'`) | Dormant/archived once all touches sent with no engagement. |
| TERMINAL 1: ARCHIVED (re-opens on any inbound) | Yes | `routeOutcome.js` -> `archiveLead`; re-open via `webhooks.js` recovery-reply dormancy clear + `retouch.processor.js` re-seed | Inbound recovery reply clears `dormant_since`/`archive_reason`. |
| TERMINAL 2: PHYSICAL MEETING (handoff to salesperson) | Yes | `meetings.js` -> `schedulePhysicalMeeting` (`pickSalesperson`, flips `assigned_to`/`stage='physical_meeting_scheduled'`, `handed_off_at`, exits drip, SAP sync, email) | |
| TERMINAL 3: RE-QUALIFICATION (new details -> back into a drip) | Yes | `routeOutcome.js` -> `markRequalification`; `webhooks.js` zoom intent -> `requalify_pending`; re-entry via `enterDripForLead` | `requalification-view.tsx` surfaces the work item. |

### Frontend surfaces (confirmed present)

- `app/page.tsx` view registry contains: `lead-detail` (`LeadDetailView`), `six-month` (`SixMonthFunnelView`), `calls-due` (`CallsDueView`), `requalification` (`RequalificationView`), `archived` (`ArchivedView`), and `flow-oversight` (`FlowOversightView`).
- Components exist under `components/telecaller/`: `calls-due-view.tsx`, `requalification-view.tsx`, `archived-view.tsx`, `six-month-funnel-view.tsx`, `lead-detail-view.tsx`, plus `flow-oversight-view.tsx`.

### Beyond the flowchart (Amendment extras)

- **Re-qualification queue / work item** - `lead_extensions.requalify_pending` / `requalify_reason` / `requalify_at` set in `webhooks.js` (`routeInbound`, zoom intent) and flagged by `routeOutcome.js` (`markRequalification`); surfaced by `requalification-view.tsx`.
- **Opt-out handling (STOP)** - `webhooks.js` -> `applyStopOptOut` (sets `whatsapp_opted_out`, archives, exits drip, SAP mirror); always-on. Outbound respects it: `recovery.js` blocks opted-out (`P5.7a`), and `dripEngine.processor.js` excludes `whatsapp_opted_out=1`.
- **24h customer-care window** - `utils/whatsappClient.js` -> `CARE_WINDOW_HOURS`, `isWithinCareWindow`, `sendWhatsAppText` guard; window opened/refreshed on inbound via `lead_extensions.last_inbound_at` in `webhooks.js` (`handleInboundMessage`).
- **SAP stage sync** - `utils/sapStageSync.js` -> `pushStageToSap` (SalesProbability + `U_CrmStage` UDF); called from `meetings.js`, `drip.js`, `webhooks.js` (opt-out archive), `wrongNumberTimeout.processor.js`, and `qualification.js`.
- **Manager oversight** - `routes/index.js` `GET /analytics/flow-oversight` (`requireRole('manager','admin')` -> `getFlowOversight` in `analytics.js`); frontend `flow-oversight-view.tsx`. Orphan notifications also escalate to managers/admins.
- **Reconciliation (termination proof)** - `queues/processors/reconciliation.processor.js` -> `findOrphans` + daily scan raising `orphan_lead` notifications (idempotent within a week) for non-terminal leads with no active drip/nudge/callback/follow-up/re-qual; reused by the on-demand reconciliation report endpoint.


# Backend Trigger Reference: What Fires, and When

This section is the operational core of the document: it enumerates every outbound message and automated action the telecaller backend can produce, the exact event that fires it, the timing/cadence it follows, and the flag that gates it. All constants below are read directly from the backend source (`telecaller_api_gateway/src`); day offsets and slots are quoted verbatim from the code.

Two facts hold across the whole system:

- **Every outbound WhatsApp send goes through `sendWhatsAppTemplate` in `utils/whatsappClient.js`.** When `WHATSAPP_DRY_RUN=true` (or `WHATSAPP_URL`/`WHATSAPP_ACCESS_TOKEN` are unset), nothing is sent to Meta - the helper logs `[whatsapp:dry-run]` and returns a fake `dry_<ts>` message id. All sends are Meta **templates**, which are exempt from the 24h care window.
- **Calls are never placed automatically.** "Call" touches are materialised as rows in `call_nudges` (status `pending`) on the assigned rep's worklist - the human places the call. WhatsApp touches are the only thing the system sends.

---

## (a) Outbound message catalogue

| Message / Action | Template name | Channel | Trigger event | Timing / cadence | Gating flag | Code |
|---|---|---|---|---|---|---|
| **First-contact call nudge** | - (worklist `call_nudge`, reason `first_contact`) | Call (rep worklist) | `verifyPhone` confirms phone -> `seedFirstContact`; worker materialises each due touch | 6 touches over 12 days at days 0/1/3/6/9/12; each scheduled via `nextWorkingSlot` at its slot | `FIRST_CONTACT_AUTOMATION` | `firstContact.js` `materializeAndAdvance`/`scheduleCallNudge`; `firstContact.processor.js` |
| **First-contact creative** | (deferred - no template yet) | WhatsApp | Worker reaches a `whatsapp` touch (days 1, 6) | Logged only: `[first-contact] creative touch ... (deferred)` | `FIRST_CONTACT_AUTOMATION` | `firstContact.js` `materializeAndAdvance` (else branch) |
| **Drip WhatsApp touch** | `chesa_drip_1month` / `chesa_drip_3month` / `chesa_drip_6month` (per-track `TRACK_TEMPLATES`; overridable per touch via `drip_message_content` / `DRIP_CONTENT`) | WhatsApp | `drip_sequence_state.next_message_at <= NOW()` and `status='active'`, current touch's channel is `whatsapp` | Per `TRACK_CADENCE_DAYS` (see §c); next touch scheduled `DATE_ADD(NOW(), INTERVAL <gap> DAY)` | None (worker always runs); per-lead gated by drip entry, which is itself behind `ROUTE_OUTCOMES` when auto-entered | `dripEngine.processor.js` |
| **Drip call anchor** | - (worklist `call_nudge`, reason `drip_anchor`) | Call (rep worklist) | Same due-scan, but current touch's channel is `call` | Scheduled at `nextWorkingSlot(SLOT_TIME[call_slot])` (morning/evening per touch) | None (worker) | `dripEngine.processor.js` (channel==='call' branch) |
| **Recovery WhatsApp** | `chesa_recovery_v1` | WhatsApp | Rep hits `POST /leads/:id/recovery-whatsapp` (Track1 §7.3 - after the 4 failed call attempts) | On demand (manual) | None at the endpoint; respects `whatsapp_opted_out` and `WHATSAPP_DRY_RUN` | `recovery.js` `sendRecoveryWhatsapp` |
| **Clarify re-prompt** | `chesa_clarify` | WhatsApp | Inbound reply classified `vague` and the lead's lifetime vague-reply count `<= MAX_INBOUND_REPROMPTS` (2) | Immediate on inbound; capped at 2 re-prompts, then notifies the rep instead | `WHATSAPP_INBOUND_ROUTING` | `webhooks.js` `routeInbound` (vague branch) |
| **Meeting confirmation** | `meeting_confirmation` (env `WHATSAPP_MEETING_TEMPLATE`) | WhatsApp | A Zoom/physical meeting is scheduled | On demand when meeting booked | `WHATSAPP_DRY_RUN` (dry-run until template approved) | `utils/meetingWhatsapp.js` `sendMeetingWhatsApp` |
| **Quotation delivery -> follow-up tasks** | - (creates `follow_up_tasks` + delayed jobs) | Task/notification | Webhook status `delivered` on a `quotation`-type message | T+1, T+3, T+7, T+14 days after delivery (`FOLLOW_UP_DAYS`); overdue check 1h after each due | None (always-on) | `webhooks.js` `createFollowUpsOnDelivery` |
| **STOP opt-out + archive** | - (no message; opts out, archives, exits drip, mirrors to SAP) | State change | Inbound reply classified `stop` (or rep reclassifies to `stop`) | Immediate; **always honoured even when routing is gated off** | None (protective, always-on) | `webhooks.js` `applyStopOptOut` |
| **Recovery reply -> clear dormancy** | - | State change | Inbound reply on a `recovery`-type thread | Immediate | None (always-on) | `webhooks.js` `handleInboundMessage` |
| **Drip reply -> exit drip** | - (sets drip `exited_replied`) | State change | Inbound reply on a `drip`-type thread | Immediate | None (always-on) | `webhooks.js` `handleInboundMessage` |
| **Meeting / re-qualify hand-off** | - (in-app `notifications` to owner) | Notification | Inbound classified `meeting` (-> meeting request notice) or `zoom` (-> `requalify_pending` + notice) | Immediate on inbound | `WHATSAPP_INBOUND_ROUTING` | `webhooks.js` `routeInbound` |

Note on completion behaviour for drips: the engine **advances the touch index only when a message actually goes out** (D0.3). A missing/invalid phone or a Meta error leaves `current_message_index` unchanged and retries on the next 5-minute tick; after `MAX_SEND_ATTEMPTS = 5` consecutive failures the row is parked `exited_manual` ("needs_attention") for manual review rather than silently archived. When the final touch sends successfully, the row is set `exited_completed` and the lead is moved dormant (`lead_extensions.dormant_since = NOW()`, `archive_reason = 'Drip track completed without engagement'`).

---

## (b) FIRST-CONTACT calendar - 6 touches / 12 days

From `FIRST_CONTACT_TOUCHES` in `firstContact.js`. Of the 6 touches, the 4 `call` touches are the spec's "4 call attempts" (`FIRST_CONTACT_CALL_LIMIT = 4`); the 2 `whatsapp` touches are opening creatives (deferred until template approval). Each touch is scheduled with `nextWorkingSlot(...)` so it skips Sundays and holidays. Slots resolve through `SLOT_TIME` -> `SLOTS`.

| Touch # | Day offset | Channel | Slot (name) | IST time |
|---|---|---|---|---|
| 0 | 0  | call | morning | 11:00 |
| 1 | 1  | whatsapp | creative_am | 09:30 |
| 2 | 3  | call | evening | 18:30 |
| 3 | 6  | whatsapp | creative_pm | 15:00 |
| 4 | 9  | call | morning | 11:00 |
| 5 | 12 | call | evening | 18:30 |

**Lifecycle.** Seeded by `verifyPhone` (phone confirmed) and re-seeded by wrong-number recovery (`recoverNumber`) and the 24-month re-touch scanner - all behind `FIRST_CONTACT_AUTOMATION`. The campaign ends on **reach** (any contact: engaged / not-interested / callback / replied -> `reachFirstContact`), or on **exhaustion** - the 4th `no_response` disposition with no contact calls `exhaustFirstContact` and then `archiveLead` (`routeOutcome.js`, P2.7). A `wrong_number` disposition cancels first contact and starts the wrong-number recovery clock.

---

## (c) The three DRIP tracks

Day offsets are from `TRACK_CADENCE_DAYS` in `drip.js`; per-touch channel + label come from `DRIP_CONTENT` in `dripContent.js` (index-aligned, seed source for the runtime-editable `drip_message_content` table). `current_message_index` is the index of the **next** touch to send (0 on entry); the engine sends `cadence[index]` then schedules the following touch at its cadence gap. WhatsApp touches use the per-track template (`T1`/`T3`/`T6`); call touches materialise a `drip_anchor` nudge at the listed morning/evening slot.

A lead enters a track via `enterDripForLead` - keyed off its timeline bucket through `TIMELINE_TO_TRACK` (`1_month -> 1_month`, `3_months -> 3_month`, `6_plus_months -> 6_plus_month`). Auto-entry from a call outcome (engaged-not-ready, or callback exhausted) is gated by `ROUTE_OUTCOMES`; manual entry via `POST /drip/enter/:id` is always available.

### 1-month track (`1_month`) - call-led, 9 touches
Cadence days: `[0, 1, 2, 3, 6, 9, 12, 15, 17]`

| Touch | Day | Channel | Template / content |
|---|---|---|---|
| 0 | 0  | call (morning) | Anchor call - warm re-open |
| 1 | 1  | whatsapp | `chesa_drip_1month` - Recap + brochure |
| 2 | 2  | call (evening) | Nudge call - handle the captured objection |
| 3 | 3  | whatsapp | `chesa_drip_1month` - Social proof |
| 4 | 6  | call (morning) | Decision call - offer a meeting |
| 5 | 9  | whatsapp | `chesa_drip_1month` - Offer (financing / demo slot) |
| 6 | 12 | call (evening) | Last-value call - final objection handling |
| 7 | 15 | whatsapp | `chesa_drip_1month` - Soft close (hold a demo slot) |
| 8 | 17 | whatsapp | `chesa_drip_1month` - Breakup (closing your enquiry) |

### 3-month track (`3_month`) - balanced, 19 touches
Cadence days: `[0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90]`

| Touch | Day | Channel | Template / content |
|---|---|---|---|
| 0 | 0  | call (morning) | Anchor call - confirm 3-month timeline |
| 1 | 5  | whatsapp | `chesa_drip_3month` - Education: product deep-dive |
| 2 | 10 | whatsapp | `chesa_drip_3month` - Education: ROI |
| 3 | 15 | whatsapp | `chesa_drip_3month` - Education: clinic story |
| 4 | 20 | whatsapp | `chesa_drip_3month` - Education: comparison guide |
| 5 | 25 | call (evening) | Check-in call - timeline / budget |
| 6 | 30 | whatsapp | `chesa_drip_3month` - Nurture: comparison |
| 7 | 35 | whatsapp | `chesa_drip_3month` - Nurture: demo invite |
| 8 | 40 | whatsapp | `chesa_drip_3month` - Nurture: feature spotlight |
| 9 | 45 | whatsapp | `chesa_drip_3month` - Nurture: financing |
| 10 | 50 | call (morning) | Mid-cycle call - objections / Zoom walkthrough |
| 11 | 55 | whatsapp | `chesa_drip_3month` - Nurture: seasonal offer |
| 12 | 60 | whatsapp | `chesa_drip_3month` - Nurture: case study |
| 13 | 65 | whatsapp | `chesa_drip_3month` - Nurture: event invite |
| 14 | 70 | whatsapp | `chesa_drip_3month` - Nurture: reminder |
| 15 | 75 | whatsapp | `chesa_drip_3month` - Nurture: value recap |
| 16 | 80 | call (evening) | Pre-close call - lock a visit before quarter-end |
| 17 | 85 | whatsapp | `chesa_drip_3month` - Soft close |
| 18 | 90 | whatsapp | `chesa_drip_3month` - Breakup (closing your enquiry) |

### 6-plus-month track (`6_plus_month`) - drip-led, 13 touches
Cadence days: `[0, 14, 28, 42, 56, 70, 84, 98, 112, 126, 140, 154, 168]`

| Touch | Day | Channel | Template / content |
|---|---|---|---|
| 0 | 0   | whatsapp | `chesa_drip_6month` - Seeded re-open (low pressure) |
| 1 | 14  | whatsapp | `chesa_drip_6month` - Education: long-horizon value |
| 2 | 28  | whatsapp | `chesa_drip_6month` - Education: no ask |
| 3 | 42  | call (morning) | Anchor call - confirm still 6m+ |
| 4 | 56  | whatsapp | `chesa_drip_6month` - Nurture: new models |
| 5 | 70  | whatsapp | `chesa_drip_6month` - Nurture: events |
| 6 | 84  | whatsapp | `chesa_drip_6month` - Nurture: clinic features |
| 7 | 98  | whatsapp | `chesa_drip_6month` - Nurture: case study |
| 8 | 112 | call (evening) | Anchor call - timeline firming up? |
| 9 | 126 | whatsapp | `chesa_drip_6month` - Nurture: seasonal offer |
| 10 | 140 | whatsapp | `chesa_drip_6month` - Nurture: financing |
| 11 | 154 | whatsapp | `chesa_drip_6month` - Nurture: reminder |
| 12 | 168 | whatsapp | `chesa_drip_6month` - Breakup (closing your enquiry) |

---

## (d) Scheduled scanners (BullMQ workers)

Registered in `startWorkers()` (`queues/index.js`); workers run only when Redis is connected. "Daily" = a repeatable job every 24h from boot.

| Worker (queue) | Cadence | What it does | Processor |
|---|---|---|---|
| **drip-messages** | every 5 min | Scans `drip_sequence_state` for due active rows (oldest-due first, `LIMIT DRIP_SCAN_LIMIT`=50), sends the WhatsApp touch or materialises a `drip_anchor` call, advances only on send, parks after 5 failures, completes -> dormant. Skips closed/dormant/opted-out leads. | `dripEngine.processor.js` |
| **first-contact** | every 5 min | Advances each active campaign whose `next_touch_at <= NOW()`: materialises the current touch (call -> nudge; whatsapp -> deferred creative) and schedules the next. Only schedules - ending happens via reach/exhaustion. | `firstContact.processor.js` |
| **sla-alerts** | every 2 min | SLA meeting checker. | `slaMeeting.processor.js` |
| **followup-tasks** | delayed jobs (no repeat) | Processes per-task overdue follow-up jobs enqueued on quotation delivery. | `followUp.processor.js` |
| **idle-lead-scanner** | daily | Flags leads with a sent quotation but no follow-up activity for >14 days, marks pending follow-ups overdue, escalates to managers + nudges the rep (idempotent per 14-day window). | `idleScanner.processor.js` |
| **reactivation-scanner** | daily | Notifies the assigned rep for `six_month_funnel` leads whose `reactivate_by` falls within the next 7 days (idempotent per 7 days). | `reactivation.processor.js` |
| **sap-lead-ingest** | daily at 06:00 IST-host (first run at next 06:00) | Pulls SAP leads into the gateway. | `sapIngest.processor.js` |
| **wrong-number-timeout** | daily | Archives leads whose `wrong_number_at` is older than 7 days and not recovered; cancels their pending nudges; mirrors archive to SAP. | `wrongNumberTimeout.processor.js` |
| **retouch** | daily | Re-surfaces "already purchased" leads when `reactivate_by <= today` (24-month re-touch): clears parked state, sets `stage='new'`, and re-seeds FIRST CONTACT (re-seed gated by `FIRST_CONTACT_AUTOMATION`). | `retouch.processor.js` |
| **reconciliation** | daily | Termination-proof: finds non-terminal leads with no active drip, pending nudge, callback, pending follow-up, or re-qual, and raises an `orphan_lead` notification to the owner + managers (idempotent per week). | `reconciliation.processor.js` |
| **notifications** | event-driven (no repeat) | Delivers notification jobs enqueued by other modules. | `notification.processor.js` |

---

## (e) Gating flags

Each flag is read as `process.env.X === 'true'` and defaults **off**, so the automation ships dark and is armed per environment.

| Flag | When `true`, it enables | Where read |
|---|---|---|
| **`WHATSAPP_DRY_RUN`** | Dry-run mode for **every** WhatsApp send: instead of calling Meta, the client logs `[whatsapp:dry-run]` and returns a fake `dry_<ts>` message id. Used while templates await Meta approval. (Equivalently triggered if `WHATSAPP_URL`/`WHATSAPP_ACCESS_TOKEN` are unset.) | `utils/whatsappClient.js` |
| **`ROUTE_OUTCOMES`** | Wires the call-outcome -> route dispatcher (`routeOutcome`) into `logAttempt`, so a logged disposition deterministically routes the lead (engaged->drip/meeting, not-interested->archive/re-qual/24-month re-touch, callback, no-response retries/archive, wrong-number clock). Also makes `not_interested_reason` required for `not_interested`. Off -> logging an attempt is just an insert with no routing side-effects. | `attempts.js` |
| **`FIRST_CONTACT_AUTOMATION`** | First-contact seeding/re-seeding: `verifyPhone` starts the 6-touch campaign (`leads.js`), and wrong-number recovery (`recovery.js`) and the 24-month re-touch scanner (`retouch.processor.js`) re-seed it. Off -> no campaigns are ever seeded, so the first-contact worker no-ops. | `leads.js`, `recovery.js`, `retouch.processor.js` |
| **`WHATSAPP_INBOUND_ROUTING`** | Classifier-driven inbound routing (`routeInbound`): `vague`->`chesa_clarify` re-prompt (capped at `MAX_INBOUND_REPROMPTS`=2), `meeting`->owner notification, `zoom`->`requalify_pending` + notification, plus ending any active first-contact campaign on reply. **STOP opt-out is exempt** - always honoured regardless of this flag. Off -> inbound is still persisted to `whatsapp_inbound`, the 24h care window is refreshed, and recovery/drip replies are handled, but no classifier routing fires. | `webhooks.js` |
| **`SAP_SYNC_UDFS`** | Pushing telecaller UDFs (`U_*`) and CRM stage to SAP: `syncUdfsToSap` performs the PATCH (`sapUdfSync.js`), `closure.js` includes `U_CrmStage`/`U_CompetitorEval`/`U_LostReason` on win/loss, and the stage-sync path writes UDFs (`sapStageSync.js`). Off -> skipped entirely, since the UDFs must first be created in SAP or the PATCH is rejected. | `sapUdfSync.js`, `closure.js`, `sapStageSync.js` |

**IST scheduling (applies to every scheduled call/creative).** Slot times come from `SLOTS` in `utils/istClock.js`: morning call **11:00**, evening call **18:30**, morning creative **09:30**, afternoon creative **15:00**. `nextWorkingSlot()` rolls any past-time, Sunday, or holiday forward to the next working day's slot. Holidays are India's three fixed national days (Republic Day 26 Jan, Independence Day 15 Aug, Gandhi Jayanti 2 Oct, for 2026-2027) plus any comma-separated dates in `HOLIDAY_DATES`; movable festivals must be added by ops. IST is pinned at a fixed UTC+05:30 (no DST).


# Telecaller User Guide

This guide walks you through a working day in the TeleCRM telecaller dashboard: which queues to clear and in what order, exactly how to log each call outcome, how to handle WhatsApp replies, and how to hand a ready lead to sales. All labels below are the real buttons and badges you'll see on screen.

---

## 1. Your day in the dashboard

The left sidebar (`sidebar-nav.tsx`) shows the **Lead Lifecycle** as a top-to-bottom flow with a live count badge on each queue. On mobile, the same queues live behind the bottom **More** sheet (`bottom-tab-nav.tsx`). Work them in this priority order.

| # | Queue (sidebar label) | What's in it | When to work it |
|---|---|---|---|
| 1 | **Calls Due** (`calls-due`) | Your call worklist over all due nudges - first contacts, scheduled callbacks, drip call-anchors and re-qual calls, **oldest-due first** (`calls-due-view.tsx`). | First thing, and throughout the day. This is your primary worklist. The green **Quick Dial** button in the header jumps you straight here. |
| 2 | **Pipeline** (`pipeline`) | Active leads ready for calls. | After Calls Due is clear - fresh leads to start working. |
| 3 | **No Response** (`no-response`) | Leads with **4+ failed contact attempts**. | Daily. These are slipping away; give them an alternate-slot call or a recovery WhatsApp before they archive. |
| 4 | **Re-qualification** (`requalification`) | Re-surfaced leads (replied during a drip / changed details / timing changed) that need a **fresh timeline + budget capture** before re-entering a drip. The row's **Re-qualify** button opens the lead (`requalification-view.tsx`). | Whenever the badge is non-zero - these people re-engaged, so they're warm. |
| 5 | **Drip Queue** (`drip`) | Leads in an automated nurture campaign (1-month / 3-month / 6+-month track). | Monitor for replies. A reply means they leave the drip and move to Re-qualification. |
| 6 | **6+ Month Funnel** (`six-month`) | Long-cycle nurture pool, plus the **24-month re-touch** pool of past purchasers (badged "24-mo re-touch"). Each row shows "**Reactivate by**" / "**Re-touch by**" a date (`six-month-funnel-view.tsx`). | Lower urgency - work the ones whose reactivation/re-touch date has arrived. |
| 7 | **Archived** (`archived`) | End-state filed leads: no-response exhausted, not-interested, unrecovered wrong-number, opted-out. **Read-only** - they re-open automatically on any inbound message (`archived-view.tsx`). | Reference only. You don't action these; an inbound reply brings them back on its own. |

Other lifecycle items you'll also see: **New Lead** (intake form), **Qualification** (Rapid Qualification), **Idle Queue** (no activity 7d), **Dormant** (no activity 30d+), and **Reactivation** (leads returned from sales). The **Dashboard** (home) at the top is your analytics/overview.

---

## 2. Logging a call outcome

After you dial (header **Call** button opens your phone dialer, then drops you on the **Call Log** tab), open the lead's **Call Log** tab and use the **Log Call Attempt** card (`CallsTab` in `lead-detail-view.tsx`). Pick from the **Outcome** dropdown, fill any follow-up field that appears, optionally add **Notes**, then press **Log Attempt**.

Two things must be true before you can log:
- **Phone must be verified.** If not, the form is blocked - use the header's **Verify Phone** button first.
- The lead must not be **CRM-locked** (a quote-SLA breach disables all actions).

The Outcome dropdown is *smart*: it only shows outcomes that make sense given the call history (e.g. "Wrong number" disappears once the lead has already been reached). The six dispositions:

### a) Engaged
You reached them and had a real conversation. A toggle appears: **"Ready for a physical meeting now?"** with two buttons:
- **Yes - schedule meeting** -> the lead routes toward a meeting.
- **No - nurture (drip)** -> the lead routes into the drip sequence.

Pick one before logging. After saving, a toast confirms the attempt number and the route (e.g. "Attempt #2 logged -> physical meeting").

### b) Not interested
A required **"Why?"** picker appears (3-way Ask-WHY). You must choose one reason before the form will submit (if you skip it: *"Pick a reason for 'Not interested'"*). The reason routes the lead correctly server-side (e.g. timing-based reasons may go to the long-cycle funnel rather than a hard archive).

### c) Call back requested
A **Callback time** datetime picker appears. Pick the date/time the customer asked for, or **leave it blank to default to the next working evening slot**. If they've asked before, a **retry x/2** badge shows how many callbacks have already been scheduled. After saving, the callback shows up later in your **Calls Due** queue at the chosen time.

### d) Wrong number
Logs the number as a dead contact and **locks calling** on this lead. A **Recover number** card appears - see best practices below. (Unrecovered wrong numbers eventually archive.)

### e) No response
The customer didn't pick up. Guidance appears under the form telling you how many no-responses you're at. **The 4th unanswered call exhausts first contact and archives the lead** - at the 4th, a banner and toast offer a **recovery WhatsApp** to send before that happens.

### f) Replied (WhatsApp)
Logged when the lead answered over WhatsApp rather than by call. Handle the actual reply content in the **Replies** tab (below).

**Correcting a mistake:** only **Attempt #1** can be corrected - click **Correct** on the first row in **Call History**. The dialog only offers outcomes that won't contradict later attempts.

---

## 3. Handling WhatsApp replies

When a lead sends an inbound WhatsApp message, a **Replies** tab appears on the lead (with a count badge). It shows each reply as a chat bubble with an auto-classified **intent chip**:

- **Meeting request** (green)
- **Changed details / Zoom** (blue)
- **Unclear** (amber)
- **Opt-out (STOP)** (red)

A green note shows when the **24h customer-care window** last opened (the last inbound time) - that's your window to message back freely.

**If the classifier got the intent wrong:** click the small pencil **reclassify** control on that message and pick the correct intent. The corrected intent **re-routes the lead** automatically. Reclassifying to **Opt-out (STOP)** archives the lead and opts it out of WhatsApp; you'll get a toast confirming the change (or "Already classified that way" if nothing changed).

**Drip fast-path:** if a customer replies while in a drip, open the **Drip** tab and use the green **"Customer responded during this track?"** card - press **Mark replied -> re-qualify**. This exits the drip and sends the lead to Re-qualification for a fresh capture. (For other exit reasons, use **Manual Exit** and pick a reason such as *Meeting booked via CTA*, *Opted out*, or *Purchased elsewhere*.)

---

## 4. Handing a lead to sales

A lead becomes sales-ready only after the **qualification gate** passes. On the **Call Log** tab, the **Qualification** strip shows your progress with two meters and a gate badge:

- **Rapid Qualification** (segmented dots): Phone Verified, Dentist Type, Practice Type, Timeline, Budget Range, Route Decided.
- **Full Qualification** (progress bar): all **6** fields required - Decision Maker, Timeline (Closing Date), Budget Range, Competitor Evaluated, Funding Method, Dentist + Practice Type.

The badge reads **Gate pending** (amber) until all six full-qualification fields are complete, then flips to **Gate passed** (green). Use **Update Qualification** to fill the remaining fields.

There are two ways the handover happens:

1. **Schedule a physical meeting** (Meetings tab -> **Physical Meeting (handoff)** card). Scheduling a physical meeting transfers ownership to a salesperson chosen automatically (round-robin/territory). The button stays disabled until Full Qualification is complete - a warning tells you to finish it via **Update Qualification**.

2. **Hand to Sales directly** (Quotes tab -> **Hand to Sales** card). Pick a named salesperson from the dropdown and press **Hand Over**. This requires **phone verified + full qualification** - if the lead isn't fully qualified the action is rejected with a message. Once done, the card shows **"Handed over to sales"** and that salesperson owns the lead for quotation and closure.

For an online route instead, use the **Zoom Meeting (with designer)** card on the Meetings tab to schedule a layout-review call and capture the design-fee outcome; the join link and passcode are saved and copyable.

---

## 5. Best-practice tips

- **Persist on no-response.** Don't abandon a no-answer after one try - space your calls and try an **alternate time slot**. Remember the 4th unanswered call archives the lead, so before that send the **recovery WhatsApp** offered by the banner (it also starts the dormant clock instead of a hard loss).
- **Always use the Recover number card for wrong numbers.** When you log a wrong number, calling locks - but there's a **7-day recovery window** (the card shows days left). Enter the corrected phone (and WhatsApp if different) and press **Recover & restart** to put the lead back into first contact on the good number.
- **Work Calls Due oldest-first and trust the queue.** It already merges first contacts, callbacks and drip anchors in due order, so you don't have to hunt - just clear from the top. The header **Quick Dial** button takes you there instantly.
- **Verify the phone early.** You can't log calls or pass the qualification gate on an unverified number, so hit **Verify Phone** in the header before you start dialing.
- **Capture qualification as you talk.** Filling the 6 full-qualification fields during the call (via **Update Qualification**) is what unlocks meeting scheduling and the hand-to-sales action later - don't leave it for a second call.
- **Re-engaged leads are warm - prioritise Re-qualification.** A lead lands there because they replied or their situation changed. Re-capture **timeline + budget** before re-dripping them.
- **Respect opt-outs.** If a lead shows the **WhatsApp opted out** badge (or a reply is classified as STOP), WhatsApp actions are disabled - don't try to message; the system blocks it.
- **Mind the 24h window on replies.** The Replies tab tells you when the customer-care window last opened. Reply within it for the smoothest follow-up.


# Manager Guide & System Architecture

The **Flow Oversight** view (`components/telecaller/flow-oversight-view.tsx`, component `FlowOversightView`) is the manager/admin control tower for the lead-journey automation. It is gated to `manager`/`admin` (the backend route uses `requireRole`; on a non-manager the hook errors and the card shows "Manager/admin access is required"). It is backed by two endpoints in `apis/telecaller/controllers/analytics.js`: `getFlowOversight` (`GET /analytics/flow-oversight`, hook `useFlowOversight`) and `getReconciliation` (`GET /reports/reconciliation`, hook `useReconciliation`). All figures are **team-wide** (no owner filter) and, unless noted, cover the **last 30 days**.

### What each panel shows and how to read it

**1. Engine Health (the observability headline).** Two tiles built from `data.engine`.
- *Drip engine* - reads the newest `engine_tick_metrics` row for `drip` via `getLatestTick`. Shows `Last tick N min ago · X sent, Y parked`. The frontend computes `dripStale = staleMinutes > 15`; when stale it flips the badge to red "Stale" and outlines the card (`border-destructive/40`). "No ticks recorded yet" means Redis is down or the engine never ran.
  - *Signal -> action:* **Live** badge = healthy. **Stale (>15 min)** = the 5-minute drip worker has wedged with no error - background WhatsApp sends are stalled. Check Redis and restart the worker process (this mirrors the backend `[ALERT] drip engine STALE` log in `app.js`).
- *Reconciliation* - shows the orphan count (prefers the live `recon.count` from `/reports/reconciliation`, falling back to `data.engine.reconciliation.orphans`) and `Last scan N min ago`.
  - *Signal -> action:* **0 orphans** (green) = every lead is tracked or terminal - the target steady state. **>0** (amber) = non-terminal leads with nothing scheduled; act on the orphan list (below).

**2. Disposition Distribution.** Horizontal bars of `lead_attempts.outcome` counts over 30 days, sorted desc, relabeled (`no_response`->"No response", `wrong_number`, `not_interested`, `call_back_requested`->"Callback", `engaged`, `replied`).
- *Signal -> action:* A `no_response`/`wrong_number` spike relative to `engaged`/`replied` indicates a data-quality or dialing-time problem; coach toward more engaged outcomes.

**3. First-Contact Health.** From `first_contact_state.status` grouped counts (`data.firstContact`): **Active**, **Reached** (good/green), **Exhausted -> archived** (warn/amber), **Cancelled**.
- *Signal -> action:* A high **Exhausted -> archived** count means many leads burned all 6 touches / 4 call attempts with no contact and were filed - review lead source quality or contact times. **Reached** is the success state.

**4. Callbacks & Nudges.** `data.callbacks` (from `lead_extensions`: `pending = callback_at IS NOT NULL`, `exhausted = callback_retry_count >= 2`) and `data.nudges` (from `call_nudges`: `pending`, and `overdue = pending AND scheduled_at < NOW()`).
- *Signal -> action:* **Callback exhausted** (amber) = the per-request retry cap was hit; those leads were handed to a drip rather than looping forever. **Nudges overdue** renders red when `>0` - reps have due calls past their scheduled time; this is the most direct "reps are behind" signal - reassign or chase.

**5. Inbound by Intent.** WhatsApp replies over 30 days from `whatsapp_inbound.intent` (`data.inbound.byIntent`): Meeting, Changed/Zoom (`zoom`), Unclear (`vague`), Opt-out (`stop`). The card subtitle shows **opt-out rate** = `optedOut / totalLeads` as a percent (computed frontend-side). Footer badges show **matched** vs **unmatched** counts (unmatched turns amber when `>0`).
- *Signal -> action:* A rising **opt-out rate** is a messaging-fatigue / compliance warning - slow the drip cadence. **Unmatched > 0** means inbound replies couldn't be tied to a lead (see Unmatched Inbound list).

**6. End-States & Drip.** `data.endStates` (from `lead_extensions`) + `data.drip` (from `drip_sequence_state`): **Archived** (`stage='archived'`), **Re-qual pending** (`requalify_pending=1`), **Opted out** (`whatsapp_opted_out=1`, amber when `>0`), **Drip active** (green), **Drip parked** (`status='exited_manual'`, amber), **Total leads**.
- *Signal -> action:* **Drip parked** = leads deliberately held out of automation (manual exit) - confirm they're being worked manually. **Re-qual pending** = leads awaiting a fresh timeline/budget capture before re-entering a drip; a backlog here means reps owe re-qualification work.

**7. Orphaned Leads (live, conditional).** Only renders when `recon.count > 0`. Lists each orphan: name, `#id`, `stage`, `assignedTo` (or "unassigned"), and last-updated date. These are **non-terminal leads with no active drip, callback, nudge, follow-up, or re-qual** - a process leak where nothing will ever touch the lead again.
- *Signal -> action:* Re-engage or close each one. The same daily scanner also raises an `orphan_lead` notification to the owning rep + managers (idempotent within a week), so this list is the "act now" view of those alerts. **Target = 0.**

**8. Unmatched Inbound (conditional).** Only renders when `data.unmatchedInbound.length > 0` (the 20 most recent `whatsapp_inbound` rows with `matched=0`). Shows body text, `fromPhone`, timestamp, and intent badge.
- *Signal -> action:* Manually reconcile each reply to a lead (or ignore non-customer noise). A persistent backlog suggests phone-number mismatches between SAP/CRM and WhatsApp.

---

## System Architecture & Operations Reference

### (a) Engine / worker fleet

All queues are BullMQ, created in `queues/index.js`; workers are registered in `startWorkers()` (called once at boot) and **only start if Redis is ready** - without Redis, core CRUD/SAP still work but all automation is paused (`safeAdd` no-ops, and `app.js` logs the "[ALERT] Redis is DOWN" banner). Each repeatable interval is a `repeat.every` on the queue.

| Worker (queue name) | Processor | Cadence | Purpose |
|---|---|---|---|
| Drip engine (`drip-messages`) | `dripEngine.processor.js` | every **5 min** | Picks `drip_sequence_state` rows due (`status='active' AND next_message_at <= NOW()`); WhatsApp touches send the per-track template, call touches materialise a `drip_anchor` nudge. Each tick's `{processed,sent,anchors,completed,parked}` is persisted via `recordTick('drip', ...)` on the worker `completed` event. |
| SLA alerts (`sla-alerts`) | `slaMeeting.processor.js` | every **2 min** | Checks meeting summary/quote SLA timers and raises breaches. |
| Follow-up (`followup-tasks`) | `followUp.processor.js` | per-task **delayed** jobs (no repeat) | Processes overdue follow-up tasks enqueued by quotation delivery (T+1/3/7/14). |
| Idle scanner (`idle-lead-scanner`) | `idleScanner.processor.js` | **daily** (24h) | Escalates/nudges leads idle past `IDLE_THRESHOLD_DAYS` (14). |
| Reactivation scanner (`reactivation-scanner`) | `reactivation.processor.js` | **daily** | Re-engagement reminders for the 6+ month funnel. |
| Notifications (`notifications`) | `notification.processor.js` | event-driven (no repeat) | Generic notification dispatch for any module. |
| SAP lead ingest (`sap-lead-ingest`) | `sapIngest.processor.js` | **daily at 06:00** (first run at next 06:00 boundary) | Pulls new SAP opportunities into the CRM. |
| First-contact (`first-contact`) | `firstContact.processor.js` | every **5 min** | Advances the first-contact campaign (6 touches / 12 days, 4 call attempts); call touches -> nudge, WhatsApp touches -> deferred creative. |
| Wrong-number timeout (`wrong-number-timeout`) | `wrongNumberTimeout.processor.js` | **daily** | 7-day wrong-number resolution timeout (P5.6). |
| Retouch (`retouch`) | `retouch.processor.js` | **daily** | 24-month re-touch scanner; reseeds dormant leads (P5.4). |
| Reconciliation (`reconciliation`) | `reconciliation.processor.js` | **daily** | Orphan scan (termination proof); records `recordTick('reconciliation', ...)`. |

### (b) Data model - key tables

Telecaller schema (`DB_NAME_TELECALLER`, default `telecaller_crm`); pools created in `middleware/mysqlMiddleware.js` (driver pinned to IST `+05:30`).

| Table (migration) | Role (one line) |
|---|---|
| `lead_extensions` (001 + 007/024/026/037...) | Master per-lead record: `stage`, `assigned_to`, qualification fields, plus lifecycle flags `dormant_since`, `callback_at`/`callback_retry_count`, `whatsapp_opted_out`, `requalify_pending`. |
| `lead_attempts` (002) | Every call/WhatsApp-recovery attempt with `outcome` enum (the disposition source); SAP activity sync columns from 020. |
| `drip_sequence_state` (003) | One row per lead in a drip track (`1_month`/`3_month`/`6_plus_month`), with `next_message_at` + `status`. |
| `drip_message_content` (034) | Per-touch channel + template plan (seeded from `dripContent.js`); the engine reads it, falls back to the constant. |
| `call_nudges` (030) | The rep's "call is due" worklist - one row per scheduled call (`reason`  first_contact/callback/drip_anchor/requalification). |
| `first_contact_state` (031) | One row per lead in the automated first-contact campaign; tracks `current_touch_index`, `call_attempts_used`, `status`. |
| `whatsapp_inbound` (035) | Every inbound WhatsApp message; `intent` classifier verdict, `matched` flag, dedup on `wa_message_id`. Unmatched rows feed reconciliation. |
| `notifications` (016, type->VARCHAR in 017) | In-app notifications (incl. `orphan_lead`); recipient + type + link. |
| `engine_tick_metrics` (039) | Per-tick scheduler heartbeat sink (one row per engine run, even idle); columns `processed/sent/anchors/completed/parked` + `detail` JSON. |
| `follow_up_tasks` (009) | Post-delivery follow-up worklist (pending rows count against orphan check). |
| `meeting_records` / `quotations` / `closure_records` | Meeting, quote, and win/lost records (used by dashboard KPIs). |

### (c) Lifecycle state machine

- **`lead_extensions.stage`** (CRM funnel; the values SAP sync maps in `sapStageSync.js`): `new`, `rapid_qualified`, `full_qualified`, `zoom_meeting_done`, `physical_meeting_scheduled`, `sales_handover`, `quotation_sent`, `six_month_funnel`, `handed_back`, `requalification`, `archived`, `closed_won`, `closed_lost`. The orphan scan treats `closed_won`/`closed_lost`/`archived`/`won`/`lost`/`dormant` (or dormant/opted-out) as **terminal**.
- **`drip_sequence_state.status`**: `active`, `exited_replied`, `exited_meeting_booked`, `exited_completed`, `exited_manual`. (`active` and `exited_manual` both count as "still tracked" in the orphan predicate - a manual park is a deliberate hold, not an orphan.)
- **`first_contact_state.status`**: `active` -> `reached` (contact made) / `exhausted` (touches done or 4 calls used -> ARCHIVED) / `cancelled`.
- **`call_nudges.status`**: `pending`, `done`, `skipped`, `cancelled`, `superseded` (idempotency: one pending per opp+reason supersedes the prior).

### (d) SAP integration

- **Stage sync** (`sapStageSync.js`, `pushStageToSap`): fire-and-forget PATCH to `SalesOpportunities({DocEntry})` on every stage transition. Sets `ClosingPercentage` from the `STAGE_PROBABILITY` map (e.g. `new`=10 ... `closed_won`=100, `archived`/`closed_lost`=0) and, when `SAP_SYNC_UDFS=true`, the `U_CrmStage` UDF. The UDF must be pre-created in Ashva or SAP rejects the whole PATCH; a SAP failure only logs a warning and never breaks committed MySQL state.
- **Call activities** (`sapActivitySync.js`, `pushAttemptActivity`): gated by `SAP_PUSH_CALL_ACTIVITIES=true`. Posts each `lead_attempts` row to `Activities` as a `cn_Conversation` (this B1 build has no `cn_PhoneCall`), natively linked to the opportunity via `SalesOpportunityId` + current `SalesOpportunityLine`/`HandledBy`. Writes back `sap_activity_code` + `sap_sync_status` (`pending`/`synced`/`failed`); failures flip the row to `failed` for retry, never throw.

### (e) Observability

- **Sink:** `engineMetrics.recordTick(engine, result)` writes one `engine_tick_metrics` row per run (fire-and-forget - a metrics failure never breaks a real tick); `getLatestTick(pool, engine)` reads the newest row.
- **Stale-engine alert** (`app.js`): an unref'd 5-minute heartbeat watches Redis up/down transitions and the drip engine. With Redis up, if the newest `drip` tick is older than `STALE_MS = 15 min`, it logs `[ALERT] drip engine STALE ...` once (transition-only). The Flow Oversight UI mirrors this with the same **>15 min** stale threshold.
- **Reconciliation orphans (target = 0):** `reconciliation.processor.js#findOrphans` is the single shared predicate (reused by the daily scan and the on-demand `/reports/reconciliation` endpoint): non-terminal `lead_extensions` with no active/parked drip, no pending nudge, no pending follow-up, no scheduled callback, and not re-qual-pending. Each new orphan raises an `orphan_lead` notification (idempotent within 7 days) to the owning rep + all active managers/admins.

### (f) Go-live config

**Env flags** (`.env`):
- `WHATSAPP_DRY_RUN` - when `true`, `whatsappClient.js` logs instead of sending and returns a fake `dry_*` message id (set `false` at go-live; first-contact WhatsApp creatives are deferred until then).
- `SAP_SYNC_UDFS=true` - enables the `U_CrmStage` UDF in the stage PATCH (UDF must exist in Ashva first).
- `SAP_PUSH_CALL_ACTIVITIES` - master switch for SAP call-activity logging (+ optional `SAP_CALL_ACTIVITY_TYPE`, `SAP_CALL_ACTIVITY_ENUM`).
- `WHATSAPP_APP_SECRET` - arms fail-closed X-Hub-Signature-256 verification on the inbound webhook (`webhooks.js#verifyWhatsappSignature`); unset = fail-open (warn only).
- Others: `WA_QUOTE_TEMPLATE` (default `quotation_document_1`), `DB_NAME_TELECALLER` (flip `telecaller_crm_staging` -> `telecaller_crm` at cutover), `TEST_MODE`/`TEST_TAG`, `REDIS_URL`, `IDLE_THRESHOLD_DAYS=14`, `DISCOUNT_LIMIT_PCT=15`, `TELECALLER_WEBHOOK_URL` (on the main gateway).

**The 6 approved Meta templates** (all sent via `sendWhatsAppTemplate`/`sendWhatsAppDocument`):
1. `chesa_recovery_v1` - post-4-failed-calls recovery (`recovery.js`).
2. `chesa_drip_1month` - 1-month (call-led) drip track.
3. `chesa_drip_3month` - 3-month (balanced) drip track.
4. `chesa_drip_6month` - 6+-month (drip-led) track. (Per-track templates reused for every touch in `dripContent.js`; generic fallback `chesa_drip_generic`.)
5. `chesa_clarify` - bounded re-prompt on a `vague` inbound (`webhooks.js`).
6. `chesa_quotation_v1` (document-header template, overridable via `WA_QUOTE_TEMPLATE`; `quotationDelivery.js`). *Note: the test reports flag this one as not yet registered in Meta (#132001) - register before quote-send go-live.*

**Inbound forward from the main gateway:** A WhatsApp Business Account permits only one webhook URL, which points at the main gateway (`chesa_api_gateway/src/apis/WhatsApp-WebHooks/CustomerUpdate.js`). After ACK-ing receipt it **fire-and-forgets a copy of every inbound** via `axios.post` to `TELECALLER_WEBHOOK_URL` (fallback `http://localhost:4901/api/telecaller/webhooks/whatsapp`), wrapped in try/catch + `.catch` so it can never block the main flow. The telecaller `webhooks.js` then matches by phone/lead, classifies intent, and no-ops for non-telecaller customers. (Note the telecaller `.env` runs `PORT=4002`, so the forward URL must be set to match the deployed port.)


# Appendix

## A. WhatsApp templates (Meta-approved, WABA 533013446553813)

| Template | Category | Body params | Used for |
|---|---|---|---|
| chesa_drip_1month | Marketing | 2 (equipment, ref) | 1-month drip WhatsApp touches |
| chesa_drip_3month | Marketing | 2 | 3-month drip WhatsApp touches |
| chesa_drip_6month | Marketing | 2 | 6-month drip WhatsApp touches |
| chesa_drip_generic | Marketing | 2 | Drip fallback |
| chesa_recovery_v1 | Utility | 3 (name, rep, equipment) | Wrong-number / 4-miss recovery |
| chesa_clarify | Utility | 0 | Vague-reply re-prompt |

Drip per-touch content reuses the per-track template. WhatsApp sends respect the opt-out flag and the 24h customer-care window.

## B. Go-live configuration (server .env)

| Flag | Live value | Enables |
|---|---|---|
| WHATSAPP_DRY_RUN | false | Real WhatsApp sends (true = simulate) |
| ROUTE_OUTCOMES | true | Disposition routing inside logAttempt |
| FIRST_CONTACT_AUTOMATION | true | First-contact seeding + call nudges |
| WHATSAPP_INBOUND_ROUTING | true | Inbound classifier routing (STOP always on) |
| SAP_SYNC_UDFS | true | Stage sync to SAP U_CrmStage |
| SAP_PUSH_CALL_ACTIVITIES | true | Log calls as SAP phone-call activities |

Keep the telecaller WHATSAPP_APP_SECRET **unset** - inbound arrives as an internal localhost forward from the main gateway and must stay fail-open.

## C. Deployment topology

- **Telecaller backend**: /var/www/html/telecaller_api_gateway (pm2 "telecaller_api_gateway", port 4901), git-deployed.
- **Telecaller frontend**: /var/www/html/telecaller-crm (Next.js static export).
- **Inbound path**: one WhatsApp Business Account allows only one webhook URL, and it points at the main gateway (chesa_api_gateway, CustomerUpdate.js). A fire-and-forget forward there mirrors every inbound to the telecaller webhook, which classifies and routes it. The main gateway's own flows are untouched.

## D. Glossary

- **Disposition** - the outcome a rep logs for a call (one of six).
- **Drip** - an automated nurture sequence of calls + WhatsApp on a fixed cadence.
- **First Contact** - the automated 6-touch / 12-day / 4-call opening campaign.
- **Call nudge** - a scheduled call that appears on the Calls Due worklist.
- **Re-qualification** - a returned/changed lead needing fresh timeline + budget before re-entering a drip.
- **24h care window** - the period after a customer's inbound during which free-text WhatsApp is allowed.
- **Terminal state** - ARCHIVED, PHYSICAL MEETING, or RE-QUALIFICATION.
- **Orphan** - a non-terminal lead with nothing scheduled; the daily reconciliation scan targets zero.