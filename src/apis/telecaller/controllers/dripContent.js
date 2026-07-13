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

  '24_month': [
    wa(T24, 'Thank-you & welcome'),
    wa(T24, 'Onboarding & setup tips'),
    wa(T24, 'Daily-use & maintenance guide'),
    call('morning', 'Satisfaction check-in call'),
    wa(T24, 'AMC & warranty reassurance'),
    wa(T24, 'Consumables & accessories reorder'),
    wa(T24, 'Referral & testimonial ask'),
    wa(T24, 'Clinical education / CDE invite'),
    call('evening', 'Mid-cycle relationship call'),
    wa(T24, '1-year loyalty + new-model awareness'),
    wa(T24, 'Expansion / second operatory'),
    wa(T24, 'Upgrade ROI story'),
    call('morning', 'Replacement-window warm-up call'),
    wa(T24, 'Trade-in & financing offer'),
    wa(T24, 'Seasonal / year-end upgrade offer'),
    call('morning', '24-month replacement re-open call'),
  ],
};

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
