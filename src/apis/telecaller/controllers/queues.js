import { getBpBatch } from '../../../utils/sapBpCache.js';
import { projectClosure, TRACK_CADENCE_DAYS } from './drip.js';
import { DRIP_CONTENT } from './dripContent.js';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const IDLE_DAYS = Number(process.env.IDLE_THRESHOLD_DAYS) || 14;

const NEGLECT_HOURS = Number(process.env.NEGLECT_THRESHOLD_HOURS) || 24;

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

const awaitingReplyExpr = (oppCol) => `EXISTS (
           SELECT 1 FROM whatsapp_inbound awi
            WHERE awi.opportunity_doc_entry = ${oppCol}
              AND (awi.intent IS NULL OR awi.intent <> 'stop')
              AND awi.received_at > COALESCE(
                (SELECT MAX(awm.sent_at) FROM whatsapp_messages awm
                   WHERE awm.opportunity_doc_entry = ${oppCol} AND awm.message_type = 'manual'),
                '1970-01-01 00:00:00'))`;

const lastOutcomeFields = (oppCol) => `
         (SELECT la.outcome FROM lead_attempts la
            WHERE la.opportunity_doc_entry = ${oppCol} AND la.attempt_type IN ('call','retry_call')
              AND la.superseded_at IS NULL
            ORDER BY la.attempted_at DESC, la.id DESC LIMIT 1) AS last_outcome,
         (SELECT la.attempted_at FROM lead_attempts la
            WHERE la.opportunity_doc_entry = ${oppCol} AND la.attempt_type IN ('call','retry_call')
              AND la.superseded_at IS NULL
            ORDER BY la.attempted_at DESC, la.id DESC LIMIT 1) AS last_outcome_at`;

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

    const cardCodes = rows.map(r => r.customer_card_code).filter(Boolean);
    const bpMap = cardCodes.length ? await getBpBatch(cardCodes) : new Map();

    const enriched = rows.map(r => {
      const bp = bpMap.get(r.customer_card_code);
      return {
        ...r,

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

    const cardCodes = rows.map(r => r.customer_card_code).filter(Boolean);
    const bpMap = cardCodes.length ? await getBpBatch(cardCodes) : new Map();

    const enriched = rows.map(r => {
      const bp = bpMap.get(r.customer_card_code);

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
      if (haveOpp.has(Number(r.id))) continue;
      const touch = DRIP_CONTENT[r.track]?.[r.current_message_index];
      if (touch?.channel !== 'call') continue;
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

    enriched.sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
    res.json({ success: true, data: enriched });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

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
      if (at.getTime() < boundaryMs) continue;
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

export const getUpcomingDripCalls = async (req, res) => {
  try {

    const startOfTomorrow = new Date();
    startOfTomorrow.setHours(0, 0, 0, 0);
    startOfTomorrow.setDate(startOfTomorrow.getDate() + 1);
    const boundaryMs = startOfTomorrow.getTime();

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
        if (!calls.length) return null;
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
