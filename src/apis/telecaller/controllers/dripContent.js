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
const T24 = 'chesa_drip_24month';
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
  // 24-month "already purchased" long cycle. An EXISTING owner, so the arc is
  // retention → advocacy → re-acquisition, not sales-funnel pressure: light onboarding
  // in the first weeks, service/relationship value through the middle, then commercial
  // upgrade messaging tightening into the replacement window. 4 call anchors sit at the
  // human inflection points (satisfaction, mid-cycle, warm-up, re-open); the final call
  // hands the lead back to First Contact. Index-aligned to TRACK_CADENCE_DAYS['24_month'].
  // Per-touch template slugs for granular Meta approval (chesa_drip_24m_tNN) are in the
  // template-plan PDF; the engine sends the single T24 template until those are approved.
  '24_month': [
    wa(T24, 'Thank-you & welcome'),                        // day 0
    wa(T24, 'Onboarding & setup tips'),                    // day 10
    wa(T24, 'Daily-use & maintenance guide'),             // day 28
    call('morning', 'Satisfaction check-in call'),         // day 60
    wa(T24, 'AMC & warranty reassurance'),                // day 105
    wa(T24, 'Consumables & accessories reorder'),          // day 160
    wa(T24, 'Referral & testimonial ask'),                 // day 220
    wa(T24, 'Clinical education / CDE invite'),            // day 285
    call('evening', 'Mid-cycle relationship call'),        // day 320
    wa(T24, '1-year loyalty + new-model awareness'),       // day 390
    wa(T24, 'Expansion / second operatory'),               // day 470
    wa(T24, 'Upgrade ROI story'),                          // day 545
    call('morning', 'Replacement-window warm-up call'),    // day 600
    wa(T24, 'Trade-in & financing offer'),                 // day 645
    wa(T24, 'Seasonal / year-end upgrade offer'),          // day 685
    call('morning', '24-month replacement re-open call'),  // day 715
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
