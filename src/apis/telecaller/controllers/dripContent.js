// Per-touch drip content + channel plan (P3.1, Decision #4).
//
// Index-aligned to TRACK_CADENCE_DAYS in drip.js. Each touch is either a 'call'
// (the worker materialises a drip_anchor call_nudge on the rep's worklist) or a
// 'whatsapp' (the worker sends `template`). This is the seed source for the
// drip_message_content table; the worker reads the table and falls back to this
// constant, so content stays editable at runtime without losing the channel plan.
//
// Channel mix per the FINDINGS §3 design: 1-month = call-led (4 calls), 3-month =
// balanced (4 call anchors), 6-month = drip-led (2 call anchors). Template names
// reuse the per-track Meta template for now; per-touch templates can be approved
// later (P9.0) and edited into the table.

const T1 = 'chesa_drip_1month';
const T3 = 'chesa_drip_3month';
const T6 = 'chesa_drip_6month';
const wa = (template, label) => ({ channel: 'whatsapp', template, label });
const call = (slot, label) => ({ channel: 'call', slot, label });

export const DRIP_CONTENT = {
  '1_month': [
    call('morning', 'Anchor call — warm re-open'),
    wa(T1, 'Recap + brochure'),
    call('evening', 'Nudge call — handle the captured objection'),
    wa(T1, 'Social proof — nearby clinic / model'),
    call('morning', 'Decision call — offer a meeting'),
    wa(T1, 'Offer — financing / demo slot'),
    call('evening', 'Last-value call — final objection handling'),
    wa(T1, 'Soft close — hold a demo slot this week'),
    wa(T1, 'Breakup — closing your enquiry'),
  ],
  '3_month': [
    call('morning', 'Anchor call — confirm 3-month timeline'),
    wa(T3, 'Education — product deep-dive'),
    wa(T3, 'Education — ROI'),
    wa(T3, 'Education — clinic story'),
    wa(T3, 'Education — comparison guide'),
    call('evening', 'Check-in call — timeline / budget'),
    wa(T3, 'Nurture — comparison'),
    wa(T3, 'Nurture — demo invite'),
    wa(T3, 'Nurture — feature spotlight'),
    wa(T3, 'Nurture — financing'),
    call('morning', 'Mid-cycle call — objections / Zoom walkthrough'),
    wa(T3, 'Nurture — seasonal offer'),
    wa(T3, 'Nurture — case study'),
    wa(T3, 'Nurture — event invite'),
    wa(T3, 'Nurture — reminder'),
    wa(T3, 'Nurture — value recap'),
    call('evening', 'Pre-close call — lock a visit before quarter-end'),
    wa(T3, 'Soft close'),
    wa(T3, 'Breakup — closing your enquiry'),
  ],
  '6_plus_month': [
    wa(T6, 'Seeded re-open — low pressure'),
    wa(T6, 'Education — long-horizon value'),
    wa(T6, 'Education — no ask'),
    call('morning', 'Anchor call — confirm still 6m+'),
    wa(T6, 'Nurture — new models'),
    wa(T6, 'Nurture — events'),
    wa(T6, 'Nurture — clinic features'),
    wa(T6, 'Nurture — case study'),
    call('evening', 'Anchor call — timeline firming up?'),
    wa(T6, 'Nurture — seasonal offer'),
    wa(T6, 'Nurture — financing'),
    wa(T6, 'Nurture — reminder'),
    wa(T6, 'Breakup — closing your enquiry'),
  ],
};

// Idempotently upsert the constant into drip_message_content. `query(sql, params)`
// returns rows (a mysql2/promise wrapper or equivalent).
export const seedDripContent = async (query) => {
  let n = 0;
  for (const [track, touches] of Object.entries(DRIP_CONTENT)) {
    for (let i = 0; i < touches.length; i++) {
      const t = touches[i];
      await query(
        `INSERT INTO drip_message_content (track, touch_index, channel, template_name, call_slot, content_label)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           channel = VALUES(channel), template_name = VALUES(template_name),
           call_slot = VALUES(call_slot), content_label = VALUES(content_label)`,
        [track, i, t.channel, t.template || null, t.slot || null, t.label || null],
      );
      n++;
    }
  }
  return n;
};
