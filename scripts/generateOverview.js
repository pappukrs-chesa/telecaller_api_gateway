// Data-driven PDF renderer for the "SOP & Build Status" overview document.
//   node scripts/generateOverview.js <input.json> <output.pdf>
//
// Defensive layout: every block measures text at the SAME width it renders,
// no continued-text, and page breaks are guarded so no blank pages appear.
import fs from 'fs';
import PDFDocument from 'pdfkit';

const [, , inPath, outPath] = process.argv;
if (!inPath || !outPath) { console.error('usage: generateOverview.js <in.json> <out.pdf>'); process.exit(1); }
const R = JSON.parse(fs.readFileSync(inPath, 'utf8'));

const C = {
  ink: '#1a202c', sub: '#475569', faint: '#94a3b8', line: '#e2e8f0',
  navy: '#0f2238', brand: '#0f766e', brandLt: '#ccfbf1', brandMid: '#5eead4',
  red: '#dc2626', amber: '#d97706', amberBg: '#fffbeb',
  green: '#16a34a', slate: '#e2e8f0', slateBg: '#f8fafc', white: '#ffffff',
};
const statusColor = (s) => ({ BUILT: C.green, PARTIAL: C.amber, BROKEN: C.red, NOT_STARTED: C.faint }[s] || C.faint);
const statusLabel = (s) => ({ BUILT: 'BUILT', PARTIAL: 'PARTIAL', BROKEN: 'NEEDS FIX', NOT_STARTED: 'NOT STARTED' }[s] || s);
const LG = 2; // single consistent line-gap used for measuring AND drawing

const doc = new PDFDocument({ size: 'A4', margin: 50, bufferPages: true, autoFirstPage: true, compress: !process.env.NO_COMPRESS });
doc.pipe(fs.createWriteStream(outPath));
const PW = doc.page.width, PH = doc.page.height, M = 50, CW = PW - M * 2;
const BOTTOM = PH - 50;
let y = M;

// measure height of a string at a given width
function mh(s, w, o = {}) {
  doc.font(o.font || 'Helvetica').fontSize(o.size || 10);
  return doc.heightOfString(s || '', { width: w, lineGap: o.lineGap == null ? LG : o.lineGap });
}
// draw a string at (x, y) and return the height consumed
function draw(s, x, w, o = {}) {
  doc.font(o.font || 'Helvetica').fontSize(o.size || 10).fillColor(o.color || C.ink);
  const h = mh(s, w, o);
  doc.text(s || '', x, y, { width: w, align: o.align || 'left', lineGap: o.lineGap == null ? LG : o.lineGap, height: h + 2 });
  return h;
}
// ensure h vertical px are available; otherwise start a new page
function need(h) { if (y + h > BOTTOM) { doc.addPage(); y = M; } }
// start a section on a fresh page only when the current page already has real content
function sectionBreak() { if (y > M + 4) { doc.addPage(); y = M; } }
function para(s, o = {}) { const h = mh(s, CW, o); need(h + 4); draw(s, M, CW, o); y += h + (o.gap ?? 8); }

function chip(label, x, yy, fill, txt = C.white) {
  doc.font('Helvetica-Bold').fontSize(7.5);
  const w = doc.widthOfString(label) + 12;
  doc.roundedRect(x, yy, w, 13, 3).fill(fill);
  doc.fillColor(txt).text(label, x + 6, yy + 3.2);
  return w;
}
function pctBar(x, yy, w, pct, color) {
  const p = Math.max(0, Math.min(100, Math.round(pct || 0)));
  doc.roundedRect(x, yy, w, 8, 4).fill(C.slate);
  if (p > 0) doc.roundedRect(x, yy, Math.max(5, (w * p) / 100), 8, 4).fill(color);
  doc.font('Helvetica-Bold').fontSize(8).fillColor(C.sub).text(`${p}%`, x + w + 5, yy - 0.5, { width: 32, lineGap: 0 });
}
function h2(t, sub) {
  const subH = sub ? mh(sub, CW, { size: 9 }) : 0;
  need(30 + subH);
  doc.fillColor(C.brand).font('Helvetica-Bold').fontSize(15).text(t, M, y, { lineGap: 0 });
  y += 20;
  if (sub) { draw(sub, M, CW, { size: 9, color: C.faint }); y += subH + 4; }
  doc.moveTo(M, y).lineTo(M + CW, y).lineWidth(2).strokeColor(C.brandMid).stroke();
  y += 12;
}
// bold label + body on the same first line, body wraps under its own column
function labelBody(label, body, x, w, labelColor) {
  doc.font('Helvetica-Bold').fontSize(8.5);
  const lw = doc.widthOfString(label) + 4;
  const bodyW = w - lw;
  const h = mh(body, bodyW, { size: 8.5 });
  doc.fillColor(labelColor).font('Helvetica-Bold').fontSize(8.5).text(label, x, y, { lineGap: 0 });
  doc.fillColor(C.sub).font('Helvetica').fontSize(8.5).text(body, x + lw, y, { width: bodyW, lineGap: LG, height: h + 2 });
  return h;
}

// ── COVER ────────────────────────────────────────────────────────────
doc.rect(0, 0, PW, 150).fill(C.navy);
doc.rect(0, 150, PW, 5).fill(C.brand);
doc.fillColor(C.white).font('Helvetica-Bold').fontSize(23).text(R.title, M, 42, { width: CW, lineGap: 1 });
doc.fillColor('#cbd5e1').font('Helvetica').fontSize(11.5).text(R.subtitle || '', M, 82, { width: CW, lineGap: 1 });
doc.fillColor(C.brandMid).font('Helvetica').fontSize(9).text(R.generatedAt || '', M, 120, { width: CW, lineGap: 1 });
y = 176;

// ── 1 · WHAT THE SOP IS ──────────────────────────────────────────────
const sop = R.sop || {};
h2('1.  What the SOP Is', 'The standard operating procedure this app digitises');
if (sop.purpose) para(sop.purpose, { size: 10.5, color: C.ink, gap: 8 });
if (sop.overview) para(sop.overview, { size: 9.5, color: C.sub, gap: 10 });

if (sop.stages?.length) {
  need(24);
  doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(11).text('The process, stage by stage', M, y, { lineGap: 0 });
  y += 18;
  const tx = M + 34, txW = CW - 34;
  sop.stages.forEach((st) => {
    const titleH = mh(st.title, txW, { size: 10.5, font: 'Helvetica-Bold' });
    const sumH = st.summary ? mh(st.summary, txW, { size: 9.5 }) : 0;
    const rules = st.keyRules || [];
    const ruleHs = rules.map((r) => mh(r, txW - 12, { size: 9 }));
    const rulesH = ruleHs.reduce((a, h) => a + h + 4, 0);
    const blockH = Math.max(30, titleH + sumH + rulesH + 12);
    need(blockH + 8);
    const top = y;
    doc.roundedRect(M, top, 26, 26, 5).fill(C.brandLt);
    doc.fillColor(C.brand).font('Helvetica-Bold').fontSize(12).text(st.number, M, top + 7, { width: 26, align: 'center', lineGap: 0 });
    y = top;
    y += draw(st.title, tx, txW, { size: 10.5, font: 'Helvetica-Bold', color: C.ink });
    if (st.summary) { y += 2; y += draw(st.summary, tx, txW, { size: 9.5, color: C.sub }); }
    rules.forEach((r, i) => {
      doc.circle(tx + 3, y + 5, 1.4).fill(C.amber);
      const hh = mh(r, txW - 12, { size: 9 });
      doc.fillColor(C.faint).font('Helvetica').fontSize(9).text(r, tx + 12, y, { width: txW - 12, lineGap: LG, height: hh + 2 });
      y += hh + 4;
    });
    y = Math.max(y, top + 26) + 8;
    doc.moveTo(M, y - 4).lineTo(M + CW, y - 4).lineWidth(0.5).strokeColor(C.line).stroke();
  });
}
if (sop.sourceNote) { y += 2; para('Source: ' + sop.sourceNote, { size: 7.5, color: C.faint, gap: 6 }); }

// ── 2 · HOW MUCH HAS BEEN BUILT ──────────────────────────────────────
const build = R.build || {};
sectionBreak();
h2('2.  How Much Has Been Built', 'Status of each SOP stage in the live app — grounded in today’s end-to-end test');

// overall stat banner
const narrH = build.overallNarrative ? mh(build.overallNarrative, CW - 166, { size: 9 }) : 0;
const bannerH = Math.max(58, narrH + 18);
need(bannerH + 8);
doc.roundedRect(M, y, CW, bannerH, 6).fill(C.brandLt);
doc.fillColor(C.brand).font('Helvetica-Bold').fontSize(30).text(`${build.overallPercent ?? '-'}%`, M + 16, y + 12, { width: 110, lineGap: 0 });
doc.fillColor(C.sub).font('Helvetica-Bold').fontSize(8).text('TRACK 1 (TELECALLER) BUILT', M + 16, y + 46, { width: 130, lineGap: 0 });
if (build.overallNarrative) doc.fillColor(C.ink).font('Helvetica').fontSize(9).text(build.overallNarrative, M + 150, y + 10, { width: CW - 166, lineGap: LG, height: narrH + 2 });
y += bannerH + 12;

(build.sections || []).forEach((s) => {
  const col = statusColor(s.status);
  const builtTxt = (s.built || []).join('  ·  ');
  const gapsTxt = (s.gaps || []).join('  ·  ');
  const innerW = CW - 28;
  const titleH = mh(s.sopArea, innerW, { size: 10.5, font: 'Helvetica-Bold' });
  // labelBody measures body at innerW - labelWidth; approximate with full innerW (over-estimate, safe)
  const builtH = builtTxt ? mh(builtTxt, innerW - 30, { size: 8.5 }) + 3 : 0;
  const gapsH = gapsTxt ? mh(gapsTxt, innerW - 30, { size: 8.5 }) + 3 : 0;
  const cardH = 10 + titleH + 16 + builtH + gapsH + 8;
  need(cardH + 8);
  const top = y;
  doc.roundedRect(M, top, CW, cardH, 5).fillAndStroke(C.slateBg, C.line);
  doc.rect(M, top, 4, cardH).fill(col);
  y = top + 9;
  y += draw(s.sopArea, M + 14, innerW, { size: 10.5, font: 'Helvetica-Bold', color: C.ink });
  y += 3;
  chip(statusLabel(s.status), M + 14, y, col);
  pctBar(M + 150, y, 90, s.percent, col);
  y += 16;
  if (builtTxt) y += labelBody('Built:  ', builtTxt, M + 14, innerW, C.green) + 3;
  if (gapsTxt) y += labelBody('Gaps:  ', gapsTxt, M + 14, innerW, C.amber) + 3;
  y = top + cardH + 8;
});
if (build.trackNote) { y += 2; para('Track 2 & merge:  ' + build.trackNote, { size: 9, color: C.sub }); }

// ── 3 · WHAT WE'RE WORKING ON NOW ────────────────────────────────────
const work = R.work || {};
sectionBreak();
h2('3.  What We’re Working On Now', 'Current focus and the road ahead');
if (work.summary) para(work.summary, { size: 10, color: C.ink, gap: 10 });

function workBlock(title, items, color, bg) {
  if (!items || !items.length) return;
  const innerW = CW - 30;            // bullet text column width (matches render)
  const itemHs = items.map((it) => mh(it, innerW, { size: 9.5 }));
  const itemsH = itemHs.reduce((a, h) => a + h + 5, 0);
  const blockH = itemsH + 28;
  need(blockH + 8);
  const top = y;
  doc.roundedRect(M, top, CW, blockH, 5).fillAndStroke(bg, C.line);
  doc.fillColor(color).font('Helvetica-Bold').fontSize(10.5).text(title, M + 12, top + 8, { lineGap: 0 });
  y = top + 25;
  items.forEach((it) => {
    const hh = mh(it, innerW, { size: 9.5 });
    doc.circle(M + 16, y + 5, 1.6).fill(color);
    doc.fillColor(C.ink).font('Helvetica').fontSize(9.5).text(it, M + 24, y, { width: innerW, lineGap: LG, height: hh + 2 });
    y += hh + 5;
  });
  y = top + blockH + 9;
}
workBlock('In progress now', work.inProgress, C.brand, C.brandLt);
workBlock('Next up', work.nextUp, C.amber, C.amberBg);
workBlock('Not started yet (larger remaining scope)', work.notStarted, C.faint, C.slateBg);

// ── footers ──────────────────────────────────────────────────────────
// The footer sits in the bottom margin band; zero the page's bottom margin
// first so pdfkit does NOT treat it as overflow and auto-append a blank page.
const range = doc.bufferedPageRange();
for (let i = range.start; i < range.start + range.count; i++) {
  doc.switchToPage(i);
  doc.page.margins.bottom = 0;
  doc.fillColor(C.faint).font('Helvetica').fontSize(8)
    .text(`${R.footer || 'TeleCaller CRM'}   ·   Page ${i + 1} of ${range.count}`, M, PH - 34, { width: CW, align: 'center', lineGap: 0, lineBreak: false });
}
doc.end();
console.log('PDF written:', outPath, '| pages:', range.count);
