// Queue read endpoints — feed the sidebar tabs in the dashboard.
//
//   GET /api/telecaller/queue/no-response
//   GET /api/telecaller/queue/drip
//   GET /api/telecaller/queue/idle
//   GET /api/telecaller/queue/dormant
//   GET /api/telecaller/queue/counts
//
// Each view is shaped to match the types in lib/types/lead.ts so the
// frontend repository layer can drop its mock fixtures without remapping.

import { getBpBatch } from '../../../utils/sapBpCache.js';
import { projectClosure, TRACK_CADENCE_DAYS } from './drip.js';
import { DRIP_CONTENT } from './dripContent.js';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const IDLE_DAYS = Number(process.env.IDLE_THRESHOLD_DAYS) || 14;
// Amendment 2 (Theme 6) — brand-new-lead neglect threshold (hours). Mirror the scanner.
const NEGLECT_HOURS = Number(process.env.NEGLECT_THRESHOLD_HOURS) || 24;

// Issue 3 — reply-indicator columns for a queue row. Correlated subqueries on
// whatsapp_inbound expose whether the lead has an UNREAD reply (acknowledged_at
// IS NULL), the latest reply text/intent, and when it arrived — so the FE can show
// a "Replied" badge + snippet on the list without an extra round-trip. `oppCol` is
// a trusted column reference (e.g. 'le.opportunity_doc_entry'), never user input.
const replyFields = (oppCol) => `
         (SELECT EXISTS(SELECT 1 FROM whatsapp_inbound wi
            WHERE wi.opportunity_doc_entry = ${oppCol} AND wi.acknowledged_at IS NULL)) AS has_unread_reply,
         (SELECT MAX(wi.received_at) FROM whatsapp_inbound wi
            WHERE wi.opportunity_doc_entry = ${oppCol}) AS last_inbound_at,
         (SELECT wi.body FROM whatsapp_inbound wi
            WHERE wi.opportunity_doc_entry = ${oppCol} ORDER BY wi.received_at DESC LIMIT 1) AS last_inbound_body,
         (SELECT wi.intent FROM whatsapp_inbound wi
            WHERE wi.opportunity_doc_entry = ${oppCol} ORDER BY wi.received_at DESC LIMIT 1) AS last_inbound_intent,
         (${awaitingReplyExpr(oppCol)}) AS awaiting_reply`;

// A lead is "awaiting a reply" when the customer's latest inbound arrived AFTER the
// rep's last MANUAL WhatsApp reply (or there's been no manual reply yet) — STOP
// opt-outs excluded. Merely opening/seeing the thread does NOT clear this; only
// sending a reply (which logs a 'manual' whatsapp_messages row, newer than the
// inbound) does. This drives the awaiting-reply nav counts and the row "Needs reply"
// badge. `oppCol` is a trusted column reference, never user input.
const awaitingReplyExpr = (oppCol) => `EXISTS (
           SELECT 1 FROM whatsapp_inbound awi
            WHERE awi.opportunity_doc_entry = ${oppCol}
              AND (awi.intent IS NULL OR awi.intent <> 'stop')
              AND awi.received_at > COALESCE(
                (SELECT MAX(awm.sent_at) FROM whatsapp_messages awm
                   WHERE awm.opportunity_doc_entry = ${oppCol} AND awm.message_type = 'manual'),
                '1970-01-01 00:00:00'))`;

// The lead's MOST RECENT call disposition (for "Last: <outcome>" / "Fresh call" on
// the Calls-Due + Upcoming surfaces). Restricted to genuine CALL rows (call/retry_call)
// so a whatsapp_recovery 'replied' row can't masquerade as the last call outcome.
// Returns NULL when the lead has never been called → the FE shows "Fresh call".
// `oppCol` is a trusted column reference, never user input.
const lastOutcomeFields = (oppCol) => `
         (SELECT la.outcome FROM lead_attempts la
            WHERE la.opportunity_doc_entry = ${oppCol} AND la.attempt_type IN ('call','retry_call')
              AND la.superseded_at IS NULL
            ORDER BY la.attempted_at DESC, la.id DESC LIMIT 1) AS last_outcome,
         (SELECT la.attempted_at FROM lead_attempts la
            WHERE la.opportunity_doc_entry = ${oppCol} AND la.attempt_type IN ('call','retry_call')
              AND la.superseded_at IS NULL
            ORDER BY la.attempted_at DESC, la.id DESC LIMIT 1) AS last_outcome_at`;

// Shared SAP BP enrichment for the "thin" segment queues (dormant / reactivation /
// requalification / six-month): fill customer_name + phone from the BP cache when the
// MySQL columns are null, so every segment row shows the same identity as the Active
// pipeline. Rows must SELECT le.customer_card_code (+ customer_name, phone) for this.
const enrichIdentity = async (rows) => {
  const cardCodes = rows.map((r) => r.customer_card_code).filter(Boolean);
  const bpMap = cardCodes.length ? await getBpBatch(cardCodes) : new Map();
  return rows.map((r) => {
    const bp = bpMap.get(r.customer_card_code);
    return {
      ...r,
      customer_name: r.customer_name || bp?.cardName || null,
      phone: r.phone || bp?.phone || null,
    };
  });
};

export const getPipelineQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT
         le.opportunity_doc_entry AS id,
         le.equipment_interest    AS equipment,
         le.source,
         le.budget_range,
         le.stage,
         le.first_call_route,
         le.assigned_to,
         le.phone_verified,
         le.customer_name,
         le.phone,
         le.city,
         le.customer_card_code,
         le.created_at,
         le.updated_at,
         (
           SELECT COUNT(*) FROM lead_attempts la
           WHERE la.opportunity_doc_entry = le.opportunity_doc_entry
             AND la.attempt_type IN ('call','retry_call')
             AND la.outcome = 'no_response'
             AND la.superseded_at IS NULL
         ) AS failed_attempts,
         (
           SELECT MAX(la.attempted_at) FROM lead_attempts la
           WHERE la.opportunity_doc_entry = le.opportunity_doc_entry
             AND la.superseded_at IS NULL
         ) AS last_attempt_time,
${lastOutcomeFields('le.opportunity_doc_entry')},
${replyFields('le.opportunity_doc_entry')}
       FROM lead_extensions le
       WHERE le.assigned_to = ?
         AND le.stage NOT IN ('won','lost','closed_won','closed_lost','dormant','archived','physical_meeting_scheduled')
         AND le.dormant_since IS NULL
       ORDER BY le.updated_at DESC`,
      [req.user?.username || ''],
    );

    // SAP BP enrichment — batch fetch real customer names (NodeCache hits make this fast)
    const cardCodes = rows.map(r => r.customer_card_code).filter(Boolean);
    const bpMap = cardCodes.length ? await getBpBatch(cardCodes) : new Map();

    const enriched = rows.map(r => {
      const bp = bpMap.get(r.customer_card_code);
      return {
        ...r,
        // Uniform lead identity (Amendment 2 Theme 1): the pipeline row must carry the
        // same phone/city the Calls-Due / lead-detail surfaces show — MySQL-first, SAP BP fallback.
        customer_name: r.customer_name || bp?.cardName,
        phone: r.phone || bp?.phone || null,
        city: r.city || bp?.city || null,
      };
    });

    res.json({ success: true, data: enriched });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getNoResponseQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT
         le.opportunity_doc_entry AS id,
         le.equipment_interest    AS equipment,
         le.customer_name,
         le.phone,
         COUNT(la.id)             AS attempts,
         MAX(la.attempted_at)     AS last_attempt,
${replyFields('le.opportunity_doc_entry')}
       FROM lead_extensions le
       JOIN lead_attempts la ON la.opportunity_doc_entry = le.opportunity_doc_entry
       WHERE la.attempt_type IN ('call','retry_call')
         AND le.assigned_to = ?
         AND le.stage NOT IN ('won','lost','closed_won','closed_lost','dormant','archived')
       GROUP BY le.opportunity_doc_entry
       HAVING attempts >= 4 AND SUM(la.outcome = 'no_response') = COUNT(*)
       ORDER BY last_attempt DESC`,
      [req.user?.username || ''],
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getDripQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT
         d.opportunity_doc_entry AS id,
         d.track,
         d.current_message_index AS messages_sent,
         d.started_at,
         d.next_message_at,
         d.last_message_sent_at  AS last_engagement,
         le.equipment_interest   AS equipment,
         le.customer_name        AS customer_name,
         le.customer_card_code,
${replyFields('d.opportunity_doc_entry')}
       FROM drip_sequence_state d
       JOIN lead_extensions le ON le.opportunity_doc_entry = d.opportunity_doc_entry
       WHERE d.status = 'active'
       ORDER BY d.next_message_at ASC`,
    );

    // SAP BP enrichment — surface real customer name + phone for lead identity
    const cardCodes = rows.map(r => r.customer_card_code).filter(Boolean);
    const bpMap = cardCodes.length ? await getBpBatch(cardCodes) : new Map();

    const enriched = rows.map(r => {
      const bp = bpMap.get(r.customer_card_code);
      // Issue 4 — projected completion + current stage for the queue row.
      const projection = projectClosure(r.track, r.started_at, r.messages_sent, r.next_message_at);
      return {
        ...r,
        customer_name: r.customer_name || bp?.cardName,
        phone: bp?.phone || null,
        projection,
      };
    });

    res.json({ success: true, data: enriched });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getIdleQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT
         le.opportunity_doc_entry AS id,
         le.equipment_interest    AS equipment,
         le.customer_name,
         le.phone,
         DATEDIFF(NOW(), COALESCE(MAX(la.attempted_at), le.updated_at)) AS idle_days,
         COALESCE(MAX(la.attempted_at), le.updated_at) AS last_activity,
${replyFields('le.opportunity_doc_entry')}
       FROM lead_extensions le
       LEFT JOIN lead_attempts la ON la.opportunity_doc_entry = le.opportunity_doc_entry
       WHERE le.assigned_to = ?
         AND le.stage NOT IN ('won','lost','closed_won','closed_lost','dormant','archived')
       GROUP BY le.opportunity_doc_entry
       HAVING idle_days >= ?
       ORDER BY idle_days DESC`,
      [req.user?.username || '', IDLE_DAYS],
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getDormantQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT
         le.opportunity_doc_entry AS id,
         le.customer_name,
         le.phone,
         le.equipment_interest AS equipment,
         le.customer_card_code,
         DATEDIFF(NOW(), le.dormant_since) AS dormant_days,
         le.archive_reason AS reason,
${replyFields('le.opportunity_doc_entry')}
       FROM lead_extensions le
       WHERE le.dormant_since IS NOT NULL
         AND le.assigned_to = ?
         -- One home per lead: 24-month re-touch (already-purchased) leads live in the
         -- Long-cycle / 6+ Month re-touch pool, NOT here — so they don't double-show.
         AND NOT (le.reactivate_by IS NOT NULL AND le.archive_reason LIKE '%24-month re-touch%')
       ORDER BY le.dormant_since DESC`,
      [req.user?.username || ''],
    );
    res.json({ success: true, data: await enrichIdentity(rows) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Reactivation queue — leads handed back from sales.
export const getReactivationQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT
         le.opportunity_doc_entry AS id,
         le.customer_name,
         le.phone,
         le.equipment_interest   AS equipment,
         le.customer_card_code,
         le.handed_off_at        AS handed_back_at,
         le.handoff_from         AS handed_back_by,
         le.archive_reason       AS reason,
${replyFields('le.opportunity_doc_entry')}
       FROM lead_extensions le
       WHERE le.stage = 'handed_back'
         AND le.assigned_to = ?
       ORDER BY le.handed_off_at DESC`,
      [req.user?.username || ''],
    );
    res.json({ success: true, data: await enrichIdentity(rows) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Re-qualification queue — leads flagged for a fresh timeline+budget capture
// (drip reply / WhatsApp "changed details" / not-interested-timing). P5.5.
export const getRequalificationQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT le.opportunity_doc_entry AS id, le.customer_name, le.phone,
              le.equipment_interest AS equipment, le.customer_card_code,
              le.requalify_reason AS reason, le.requalify_at, le.timeline,
${replyFields('le.opportunity_doc_entry')}
       FROM lead_extensions le
       WHERE le.requalify_pending = TRUE AND le.assigned_to = ?
       ORDER BY le.requalify_at DESC`,
      [req.user?.username || ''],
    );
    res.json({ success: true, data: await enrichIdentity(rows) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Calls-Due worklist — the rep's pending call_nudges (first contact, callbacks,
// drip anchors, re-qual), oldest-due first, with SAP-enriched phone. P6.8.
export const getCallingQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT cn.opportunity_doc_entry AS id, cn.reason, cn.scheduled_at, cn.slot, cn.status,
              COALESCE(cn.assigned_to, le.assigned_to) AS assigned_to,
              le.equipment_interest AS equipment, le.phone, le.whatsapp_number, le.customer_card_code,
              le.customer_name,
${replyFields('cn.opportunity_doc_entry')},
${lastOutcomeFields('cn.opportunity_doc_entry')}
       FROM call_nudges cn
       JOIN lead_extensions le ON le.opportunity_doc_entry = cn.opportunity_doc_entry
       WHERE cn.status = 'pending'
         AND COALESCE(cn.assigned_to, le.assigned_to) = ?
         AND le.dormant_since IS NULL
         -- "Calls Due — TODAY": only calls scheduled today (any time) or overdue. A
         -- future-dated callback/anchor stays out of Today and lives in the Upcoming
         -- view until its day, then this filter automatically lets it in.
         AND cn.scheduled_at < (CURDATE() + INTERVAL 1 DAY)
       ORDER BY cn.scheduled_at ASC
       LIMIT 100`,
      [req.user?.username || ''],
    );

    // Phone enrichment — prefer the locally-captured number, fall back to SAP BP.
    const cardCodes = rows.map((r) => r.customer_card_code).filter(Boolean);
    const bpMap = cardCodes.length ? await getBpBatch(cardCodes) : new Map();
    const enriched = rows.map((r) => {
      const bp = bpMap.get(r.customer_card_code);
      return {
        id: r.id, reason: r.reason, scheduled_at: r.scheduled_at, slot: r.slot, status: r.status,
        assigned_to: r.assigned_to, equipment: r.equipment,
        customer_name: r.customer_name || bp?.cardName || null,
        phone: r.phone || bp?.phone || '',
        whatsapp_number: r.whatsapp_number || null,
        has_unread_reply: !!r.has_unread_reply,
        awaiting_reply: !!r.awaiting_reply,
        last_inbound_at: r.last_inbound_at,
        last_inbound_body: r.last_inbound_body,
        last_inbound_intent: r.last_inbound_intent,
        last_outcome: r.last_outcome || null,
        last_outcome_at: r.last_outcome_at || null,
      };
    });

    // Engine-independent safety net: surface DUE drip CALL anchors straight from the
    // drip state. The drip engine normally materialises a drip_anchor call_nudge when a
    // call touch comes due — but if the worker is lagging or not running, the lead would
    // never reach Calls Due. So we also pull active drip leads whose CURRENT touch is a
    // 'call' and whose next_message_at has arrived, and add them here. Deduped by opp:
    // once a real pending nudge exists (engine ran), that one wins and this is skipped.
    const haveOpp = new Set(enriched.map((e) => Number(e.id)));
    const dripRows = await promiseQuery(
      req.db.telecaller,
      `SELECT d.opportunity_doc_entry AS id, d.track, d.current_message_index, d.next_message_at,
              le.equipment_interest AS equipment, le.phone, le.whatsapp_number, le.customer_card_code, le.customer_name,
${lastOutcomeFields('d.opportunity_doc_entry')}
       FROM drip_sequence_state d
       JOIN lead_extensions le ON le.opportunity_doc_entry = d.opportunity_doc_entry
       WHERE d.status = 'active' AND d.next_message_at < (CURDATE() + INTERVAL 1 DAY)
         AND COALESCE(le.assigned_to, '') = ?
         AND le.dormant_since IS NULL
         AND le.stage NOT IN ('won','lost','closed_won','closed_lost','archived')`,
      [req.user?.username || ''],
    );
    const dripCardCodes = dripRows.map((r) => r.customer_card_code).filter(Boolean);
    const dripBp = dripCardCodes.length ? await getBpBatch(dripCardCodes) : new Map();
    for (const r of dripRows) {
      if (haveOpp.has(Number(r.id))) continue;                  // already has a pending nudge
      const touch = DRIP_CONTENT[r.track]?.[r.current_message_index];
      if (touch?.channel !== 'call') continue;                  // current touch isn't a call
      const bp = dripBp.get(r.customer_card_code);
      enriched.push({
        id: r.id, reason: 'drip_anchor', scheduled_at: r.next_message_at,
        slot: touch.slot === 'evening' ? 'evening' : 'morning', status: 'pending',
        assigned_to: req.user?.username || '', equipment: r.equipment,
        customer_name: r.customer_name || bp?.cardName || null,
        phone: r.phone || bp?.phone || '',
        whatsapp_number: r.whatsapp_number || null,
        has_unread_reply: false, awaiting_reply: false, last_inbound_at: null, last_inbound_body: null, last_inbound_intent: null,
        last_outcome: r.last_outcome || null, last_outcome_at: r.last_outcome_at || null,
      });
    }

    // Oldest-due first across both sources.
    enriched.sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
    res.json({ success: true, data: enriched });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Six-month funnel — long-cycle leads or reactivation-flagged, PLUS the 24-month
// re-touch pool (P6.12). 'already purchased' leads are parked with reactivate_by =
// +24 months (routeOutcome.scheduleReTouch); they sit archived until the retouch
// scanner re-seeds them, so surface them here (with a `retouch` marker the FE
// badges distinctly) instead of leaving them invisible in the funnel.
export const getSixMonthQueue = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT
         le.opportunity_doc_entry AS id,
         le.customer_name,
         le.phone,
         le.customer_card_code,
         le.equipment_interest   AS equipment,
         le.source,
         le.timeline,
         le.reactivate_by,
         le.archive_reason       AS reason,
         COALESCE(cr.reactivation_flag, le.reactivation_flag) AS reactivation_flag,
         (le.reactivate_by IS NOT NULL AND le.archive_reason LIKE '%24-month re-touch%') AS retouch,
${replyFields('le.opportunity_doc_entry')}
       FROM lead_extensions le
       LEFT JOIN closure_records cr ON cr.opportunity_doc_entry = le.opportunity_doc_entry
       WHERE le.assigned_to = ?
         AND (
               (
                 (le.timeline = '6_plus_months' OR le.reactivation_flag = TRUE OR cr.reactivation_flag = TRUE)
                 AND le.stage NOT IN ('won','closed_won','archived')
               )
               OR (le.reactivate_by IS NOT NULL AND le.archive_reason LIKE '%24-month re-touch%')
             )
       ORDER BY le.reactivate_by ASC, le.updated_at DESC`,
      [req.user?.username || ''],
    );
    res.json({ success: true, data: await enrichIdentity(rows) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// The forward schedule of CALL touches for a drip lead. Drip tracks interleave
// WhatsApp touches with periodic 'call' anchors (dripContent.js); this walks from the
// current index to the end, projecting each remaining call's date from next_message_at
// + the cadence gap. So a 1-month lead returns [day0, day3, day9, day17] dates, etc.
// Only FUTURE calls (on/after `boundaryMs` = start of tomorrow) are returned — a call
// due TODAY belongs in Calls Due, not the upcoming list.
const dripCallSchedule = (track, currentIndex, nextMessageAt, boundaryMs) => {
  const cadence = TRACK_CADENCE_DAYS[track];
  const content = DRIP_CONTENT[track];
  if (!cadence || !content) return [];
  const idx = Math.max(0, Number(currentIndex) || 0);
  const anchor = nextMessageAt ? new Date(nextMessageAt) : new Date();
  const calls = [];
  for (let i = idx; i < content.length; i++) {
    if (content[i]?.channel === 'call') {
      const gapDays = Math.max(0, (cadence[i] ?? cadence[cadence.length - 1]) - (cadence[idx] ?? 0));
      const at = new Date(anchor.getTime() + gapDays * 86_400_000);
      if (at.getTime() < boundaryMs) continue; // due today/overdue → it's in Calls Due, not "upcoming"
      calls.push({
        touchIndex: i,
        at,
        label: content[i].label || `Call touch ${i + 1}`,
        dripDay: cadence[i] ?? null,
      });
    }
  }
  return calls;
};

// Upcoming calls — everything scheduled for a FUTURE day (tomorrow onward), so the rep
// can see what's coming before it drops into "Calls Due — Today" on its date. Two parts:
//   • scheduled — real future call_nudges (callbacks, re-qual, first-contact retries)
//   • drip      — the projected forward drip-call timeline per active drip lead
// On the scheduled day each automatically moves into Calls Due (the Today query's date
// filter lets it in) and leaves this list. Powers the "Upcoming Calls" modal.
export const getUpcomingDripCalls = async (req, res) => {
  try {
    // Start of tomorrow (server-local, which the rest of the scheduling uses) — the
    // boundary between "due today / overdue" (Calls Due) and "upcoming" (this list).
    const startOfTomorrow = new Date();
    startOfTomorrow.setHours(0, 0, 0, 0);
    startOfTomorrow.setDate(startOfTomorrow.getDate() + 1);
    const boundaryMs = startOfTomorrow.getTime();

    // ── (1) Future real call_nudges (callbacks etc., NOT drip — drip is projected below)
    const schedRows = await promiseQuery(
      req.db.telecaller,
      `SELECT cn.opportunity_doc_entry AS id, cn.reason, cn.scheduled_at, cn.slot,
              le.equipment_interest AS equipment, le.customer_name, le.phone, le.whatsapp_number, le.customer_card_code,
${lastOutcomeFields('cn.opportunity_doc_entry')}
       FROM call_nudges cn
       JOIN lead_extensions le ON le.opportunity_doc_entry = cn.opportunity_doc_entry
       WHERE cn.status = 'pending'
         AND cn.reason <> 'drip_anchor'
         AND cn.scheduled_at >= (CURDATE() + INTERVAL 1 DAY)
         AND COALESCE(cn.assigned_to, le.assigned_to) = ?
         AND le.dormant_since IS NULL
       ORDER BY cn.scheduled_at ASC`,
      [req.user?.username || ''],
    );

    // ── (2) Active drip leads, for the projected forward call schedule
    const dripRows = await promiseQuery(
      req.db.telecaller,
      `SELECT d.opportunity_doc_entry AS id, d.track, d.current_message_index, d.next_message_at,
              le.equipment_interest AS equipment, le.customer_name, le.phone, le.whatsapp_number,
              le.customer_card_code,
${lastOutcomeFields('d.opportunity_doc_entry')}
       FROM drip_sequence_state d
       JOIN lead_extensions le ON le.opportunity_doc_entry = d.opportunity_doc_entry
       WHERE d.status = 'active'
         AND le.assigned_to = ?
         AND le.dormant_since IS NULL
         AND le.stage NOT IN ('won','lost','closed_won','closed_lost','archived')
       ORDER BY d.next_message_at ASC`,
      [req.user?.username || ''],
    );

    const cardCodes = [...schedRows, ...dripRows].map((r) => r.customer_card_code).filter(Boolean);
    const bpMap = cardCodes.length ? await getBpBatch(cardCodes) : new Map();

    const scheduled = schedRows.map((r) => {
      const bp = bpMap.get(r.customer_card_code);
      return {
        id: r.id,
        reason: r.reason,
        scheduled_at: r.scheduled_at,
        customer_name: r.customer_name || bp?.cardName || null,
        phone: r.phone || bp?.phone || '',
        whatsapp_number: r.whatsapp_number || null,
        equipment: r.equipment || null,
        last_outcome: r.last_outcome || null,
        last_outcome_at: r.last_outcome_at || null,
      };
    });

    const drip = dripRows
      .map((r) => {
        const calls = dripCallSchedule(r.track, r.current_message_index, r.next_message_at, boundaryMs);
        if (!calls.length) return null; // no FUTURE call touches left (due ones are in Calls Due)
        const bp = bpMap.get(r.customer_card_code);
        return {
          id: r.id,
          customer_name: r.customer_name || bp?.cardName || null,
          phone: r.phone || bp?.phone || '',
          whatsapp_number: r.whatsapp_number || null,
          equipment: r.equipment || null,
          track: r.track,
          messages_sent: r.current_message_index,
          last_outcome: r.last_outcome || null,
          last_outcome_at: r.last_outcome_at || null,
          calls: calls.map((c) => ({
            at: c.at, label: c.label, drip_day: c.dripDay, touch_index: c.touchIndex,
          })),
        };
      })
      .filter(Boolean)
      .sort((a, b) => new Date(a.calls[0].at) - new Date(b.calls[0].at));

    res.json({ success: true, data: { scheduled, drip } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getQueueCounts = async (req, res) => {
  try {
    const owner = req.user?.username || '';
    const [pipeline] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM lead_extensions
       WHERE assigned_to = ? AND stage NOT IN ('won','lost','closed_won','closed_lost','dormant','archived')`,
      [owner],
    );
    const [drip] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM drip_sequence_state WHERE status = 'active'`,
    );
    const [dormant] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM lead_extensions
       WHERE assigned_to = ? AND dormant_since IS NOT NULL`,
      [owner],
    );
    const [noResponse] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(DISTINCT le.opportunity_doc_entry) AS n
       FROM lead_extensions le
       JOIN lead_attempts la ON la.opportunity_doc_entry = le.opportunity_doc_entry
       WHERE la.attempt_type IN ('call','retry_call')
         AND le.assigned_to = ?
         AND le.stage NOT IN ('won','lost','closed_won','closed_lost','dormant','archived')
       GROUP BY le.opportunity_doc_entry
       HAVING COUNT(*) >= 4 AND SUM(la.outcome = 'no_response') = COUNT(*)`,
      [owner],
    ).then(rows => [{ n: rows.length }]);

    const [idle] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM (
         SELECT le.opportunity_doc_entry,
                DATEDIFF(NOW(), COALESCE(MAX(la.attempted_at), le.updated_at)) AS idle_days
         FROM lead_extensions le
         LEFT JOIN lead_attempts la ON la.opportunity_doc_entry = le.opportunity_doc_entry
         WHERE le.assigned_to = ? AND le.stage NOT IN ('won','lost','closed_won','closed_lost','dormant','archived')
         GROUP BY le.opportunity_doc_entry
         HAVING idle_days >= ?
       ) sub`,
      [owner, IDLE_DAYS],
    );

    const [reactivation] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM lead_extensions WHERE stage = 'handed_back' AND assigned_to = ?`,
      [owner],
    );

    const [sixMonth] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM lead_extensions
       WHERE (timeline = '6_plus_months' OR reactivation_flag = TRUE)
         AND stage NOT IN ('won','closed_won','archived') AND assigned_to = ?`,
      [owner],
    );

    // P7.6 — badge counts for the four Phase-6 views (archived / requalification /
    // calls-due / re-touch). Each mirrors the owner-scoping of its list query.
    const [archived] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM lead_extensions
       WHERE assigned_to = ? AND (stage = 'archived' OR dormant_since IS NOT NULL)
         AND NOT (reactivate_by IS NOT NULL AND archive_reason LIKE '%24-month re-touch%')`,
      [owner],
    );
    const [requalification] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM lead_extensions
       WHERE requalify_pending = TRUE AND assigned_to = ?`,
      [owner],
    );
    const [callsDue] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM call_nudges cn
       JOIN lead_extensions le ON le.opportunity_doc_entry = cn.opportunity_doc_entry
       WHERE cn.status = 'pending' AND COALESCE(cn.assigned_to, le.assigned_to) = ?
         AND le.dormant_since IS NULL`,
      [owner],
    );
    const [reTouch] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM lead_extensions
       WHERE assigned_to = ? AND reactivate_by IS NOT NULL
         AND archive_reason LIKE '%24-month re-touch%'`,
      [owner],
    );

    // WhatsApp awaiting-reply badges — leads whose customer replied and the rep has
    // NOT yet replied back (viewing doesn't clear it; only sending a reply does).
    // Scoped to each surface: Pipeline counts active leads awaiting a reply; Calls Due
    // counts those that also have a pending call_nudge. These replace the raw queue-size
    // badges on the Calls Due / Pipeline nav items.
    const [pipelineAwaitingReply] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM lead_extensions le
        WHERE le.assigned_to = ?
          AND le.stage NOT IN ('won','lost','closed_won','closed_lost','dormant','archived')
          AND ${awaitingReplyExpr('le.opportunity_doc_entry')}`,
      [owner],
    );
    const [callsDueAwaitingReply] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(DISTINCT cn.opportunity_doc_entry) AS n FROM call_nudges cn
         JOIN lead_extensions le ON le.opportunity_doc_entry = cn.opportunity_doc_entry
        WHERE cn.status = 'pending' AND COALESCE(cn.assigned_to, le.assigned_to) = ?
          AND le.dormant_since IS NULL
          AND ${awaitingReplyExpr('cn.opportunity_doc_entry')}`,
      [owner],
    );

    // Amendment 2 (Theme 6) — brand-new leads with ZERO activity past the 24h mark.
    const [neglected] = await promiseQuery(
      req.db.telecaller,
      `SELECT COUNT(*) AS n FROM lead_extensions le
       WHERE le.assigned_to = ?
         AND le.created_at < DATE_SUB(NOW(), INTERVAL ? HOUR)
         AND le.stage NOT IN ('won','lost','closed_won','closed_lost','dormant','archived','handed_back','sales_handover')
         AND le.dormant_since IS NULL
         AND NOT EXISTS (SELECT 1 FROM lead_attempts la WHERE la.opportunity_doc_entry = le.opportunity_doc_entry)`,
      [owner, NEGLECT_HOURS],
    );

    res.json({
      success: true,
      data: {
        pipeline: pipeline.n,
        drip: drip.n,
        dormant: dormant.n,
        noResponse: noResponse.n,
        idle: idle.n,
        reactivation: reactivation.n,
        sixMonth: sixMonth.n,
        archived: archived.n,
        requalification: requalification.n,
        callsDue: callsDue.n,
        callsDueAwaitingReply: callsDueAwaitingReply.n,
        pipelineAwaitingReply: pipelineAwaitingReply.n,
        reTouch: reTouch.n,
        neglected: neglected.n,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
