// Drip Nurturing Sequences — Template Plan (PDF).
//   node scripts/generateDripTemplatesReport.js
// One page-flow document listing every drip track (1-month / 3-month / 6-month+ /
// 24-month "already purchased"), each touch's day-from-entry, channel, message purpose,
// and the suggested Meta template slug to author. This is the planning artefact the team
// uses to write and submit WhatsApp templates for approval.
//
// Pure layout — no network/db. Imports the live DRIP_CONTENT constant so the plan can
// never drift from the running engine; TRACK_CADENCE_DAYS is copied locally (it lives in
// drip.js which pulls in SAP/db-touching modules we don't want in a pure script).
import fs from 'fs';
import PDFDocument from 'pdfkit';
import { DRIP_CONTENT } from '../src/apis/telecaller/controllers/dripContent.js';

// Mirror of TRACK_CADENCE_DAYS (drip.js) — days from entry, index-aligned to DRIP_CONTENT.
const TRACK_CADENCE_DAYS = {
  '1_month':      [0, 1, 2, 3, 6, 9, 12, 15, 17],
  '3_month':      [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90],
  '6_plus_month': [0, 14, 28, 42, 56, 70, 84, 98, 112, 126, 140, 154, 168],
  '24_month':     [0, 10, 28, 60, 105, 160, 220, 285, 320, 390, 470, 545, 600, 645, 685, 715],
};

const TRACKS = [
  { key: '1_month',      prefix: '1m',  title: '1-Month Drip',   tag: 'Hot / near-term',        note: 'Call-led — the prospect is close, so reps carry it with WhatsApp support.' },
  { key: '3_month',      prefix: '3m',  title: '3-Month Drip',   tag: 'Warm / mid-term',        note: 'Balanced education + nurture with periodic call anchors.' },
  { key: '6_plus_month', prefix: '6m',  title: '6-Month+ Drip',  tag: 'Long cycle',             note: 'Drip-led — mostly WhatsApp, few calls, patient nurture.' },
  { key: '24_month',     prefix: '24m', title: '24-Month Drip',  tag: 'Already purchased',  isNew: true,
    note: 'NEW long-cycle re-touch for existing owners: retention → advocacy → re-acquisition over two years, ending in a call that re-opens First Contact at the replacement window.' },
];

const OUT = 'C:/Users/India/Desktop/handover-docs/Drip_Nurturing_Sequences_Template_Plan.pdf';

const C = {
  ink: '#1a202c', sub: '#4a5568', faint: '#718096', line: '#e2e8f0',
  navy: '#1e293b', brand: '#0f766e', brandLt: '#ccfbf1',
  call: '#7c3aed', callBg: '#f5f3ff', wa: '#16a34a', waBg: '#f0fdf4',
  amber: '#d97706', amberBg: '#fffbeb', slateBg: '#f8fafc', white: '#ffffff',
};
const pad2 = (n) => String(n).padStart(2, '0');

const doc = new PDFDocument({ size: 'A4', margin: 44, bufferPages: true });
doc.pipe(fs.createWriteStream(OUT));
const PW = doc.page.width, M = 44, CW = PW - M * 2;
let y = M;

const need = (h) => { if (y + h > doc.page.height - 48) { doc.addPage(); y = M; } };
function chip(label, x, yy, fill, txtColor = C.white) {
  doc.font('Helvetica-Bold').fontSize(7.5);
  const w = doc.widthOfString(label) + 10;
  doc.roundedRect(x, yy, w, 12.5, 3).fill(fill);
  doc.fillColor(txtColor).text(label, x + 5, yy + 3);
  return w;
}

// ── cover ────────────────────────────────────────────────────────────
doc.rect(0, 0, PW, 118).fill(C.navy);
doc.fillColor(C.white).font('Helvetica-Bold').fontSize(21).text('Drip Nurturing Sequences', M, 30, { width: CW });
doc.fillColor('#cbd5e1').font('Helvetica').fontSize(11).text('Message sequences + template plan for every drip track', M, 60, { width: CW });
doc.fillColor('#94a3b8').fontSize(9).text('Chesa Dental — TeleCaller CRM  ·  plan the WhatsApp templates to author in Meta', M, 82, { width: CW });
y = 138;

// ── how the drips work ───────────────────────────────────────────────
const intro = (title, body) => {
  const th = doc.font('Helvetica-Bold').fontSize(10.5).heightOfString(title, { width: CW });
  const bh = doc.font('Helvetica').fontSize(9.5).heightOfString(body, { width: CW });
  need(th + bh + 8);
  doc.fillColor(C.brand).font('Helvetica-Bold').fontSize(10.5).text(title, M, y, { width: CW }); y += th + 1;
  doc.fillColor(C.sub).font('Helvetica').fontSize(9.5).text(body, M, y, { width: CW, lineGap: 1 }); y += bh + 8;
};
intro('How the drips work',
  'Each drip TRACK is an ordered sequence of touches spaced by "day from entry". A touch is either a '
  + 'CALL (the engine drops an anchor call onto the rep\'s worklist at the given slot) or a WHATSAPP message '
  + '(the engine sends a pre-approved Meta template). Touch #1 fires the moment the lead enters the track. '
  + 'A customer reply exits the drip and hands the lead back to a human; if no one engages, the track runs to '
  + 'the end. Longer cycles use fewer calls and more WhatsApp.');
intro('The 24-month track (new)',
  'When a lead is marked Not Interested -> "already purchased", they just bought and are out-of-market for the '
  + 'long ~2-year dental-equipment replacement cycle. Instead of parking them silently, they now enter this '
  + '24-month drip: light onboarding and service value early, relationship and advocacy through the middle, then '
  + 'upgrade/trade-in messaging tightening into the replacement window — ending on a call that re-opens First '
  + 'Contact for the next purchase. A reply at any point during the two years now has a real sequence to run.');

// legend
need(20);
doc.fillColor(C.faint).font('Helvetica-Bold').fontSize(8).text('LEGEND', M, y); y += 11;
let lx = M;
lx += chip('CALL', lx, y, C.call) + 8;
lx += chip('WHATSAPP', lx, y, C.wa) + 8;
doc.fillColor(C.faint).font('Helvetica').fontSize(8.5).text('Suggested template slug shown for each WhatsApp touch — author these in Meta Business Manager.', lx + 4, y + 2, { width: PW - lx - M });
y += 22;

// ── per-track tables ─────────────────────────────────────────────────
// columns: #  | Day | Channel | Message purpose | Template slug
const col = { num: M, day: M + 24, chan: M + 60, msg: M + 132, tpl: M + 132 + 232 };
const msgW = col.tpl - col.msg - 8;
const tplW = M + CW - col.tpl;

const trackHeader = (t) => {
  const cadence = TRACK_CADENCE_DAYS[t.key];
  const touches = DRIP_CONTENT[t.key];
  const calls = touches.filter((x) => x.channel === 'call').length;
  const was = touches.length - calls;
  const spanMonths = Math.round((cadence[cadence.length - 1] / 30) * 10) / 10;
  need(46);
  doc.roundedRect(M, y, CW, 30, 4).fill(C.slateBg);
  doc.fillColor(C.navy).font('Helvetica-Bold').fontSize(12).text(t.title, M + 10, y + 6);
  let hx = M + 10 + doc.widthOfString(t.title) + 8;
  hx += chip(t.tag, hx, y + 6.5, C.brand) + 6;
  if (t.isNew) chip('NEW', hx, y + 6.5, C.amber);
  doc.fillColor(C.faint).font('Helvetica').fontSize(8.5)
    .text(`${touches.length} touches · ${cadence[cadence.length - 1]} days (~${spanMonths} mo) · ${was} WhatsApp · ${calls} calls`, M + 10, y + 19);
  y += 36;
  // column headers
  doc.fillColor(C.faint).font('Helvetica-Bold').fontSize(7.5);
  doc.text('#', col.num, y); doc.text('DAY', col.day, y); doc.text('CH', col.chan, y);
  doc.text('MESSAGE PURPOSE', col.msg, y); doc.text('TEMPLATE SLUG', col.tpl, y);
  y += 11;
  doc.moveTo(M, y).lineTo(M + CW, y).strokeColor(C.line).lineWidth(0.5).stroke();
  y += 3;
};

const renderTrack = (t) => {
  trackHeader(t);
  const cadence = TRACK_CADENCE_DAYS[t.key];
  const touches = DRIP_CONTENT[t.key];
  touches.forEach((touch, i) => {
    const isCall = touch.channel === 'call';
    const slug = isCall ? '—' : `chesa_drip_${t.prefix}_t${pad2(i + 1)}`;
    const msg = touch.label + (isCall && touch.slot ? `  (${touch.slot})` : '');
    doc.font('Helvetica').fontSize(8.5);
    const mh = doc.heightOfString(msg, { width: msgW });
    const rowH = Math.max(mh, 12) + 5;
    need(rowH);
    doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(8.5).text(String(i + 1), col.num, y);
    doc.fillColor(C.sub).font('Helvetica').fontSize(8.5).text(String(cadence[i]), col.day, y);
    chip(isCall ? 'CALL' : 'WA', col.chan, y - 0.5, isCall ? C.call : C.wa);
    doc.fillColor(C.ink).font('Helvetica').fontSize(8.5).text(msg, col.msg, y, { width: msgW });
    doc.fillColor(isCall ? C.faint : C.brand).font(isCall ? 'Helvetica' : 'Helvetica-Bold').fontSize(8)
      .text(slug, col.tpl, y + 0.5, { width: tplW });
    y += rowH;
  });
  y += 10;
};

TRACKS.forEach(renderTrack);

// ── templates-to-plan summary ────────────────────────────────────────
need(30);
doc.roundedRect(M, y, CW, 22, 4).fill(C.navy);
doc.fillColor(C.white).font('Helvetica-Bold').fontSize(11).text('Templates to plan (WhatsApp)', M + 10, y + 5);
y += 30;
let grand = 0;
TRACKS.forEach((t) => {
  const was = DRIP_CONTENT[t.key].filter((x) => x.channel === 'whatsapp').length;
  grand += was;
  need(15);
  doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(9.5).text(t.title, M + 4, y, { continued: true })
    .font('Helvetica').fillColor(C.sub).text(`   ${was} templates   ·   slugs chesa_drip_${t.prefix}_t01 … _t${pad2(DRIP_CONTENT[t.key].length)}`);
  y += 14;
});
y += 4;
need(16);
doc.moveTo(M, y).lineTo(M + CW, y).strokeColor(C.line).lineWidth(0.5).stroke(); y += 5;
doc.fillColor(C.brand).font('Helvetica-Bold').fontSize(10).text(`Total WhatsApp templates to author: ${grand}`, M + 4, y);
y += 16;
doc.fillColor(C.faint).font('Helvetica').fontSize(8).text(
  'Note: the engine currently sends one approved template per track (chesa_drip_1month / _3month / _6month / _24month) '
  + 'as a fallback; the per-touch slugs above are the granular set to approve later for tailored copy per touch.',
  M + 4, y, { width: CW - 8, lineGap: 1 });

doc.end();
doc.on('end', () => {}); // pipe stream flush handled by pdfkit
console.log(`Wrote ${OUT}`);
