// Data-driven PDF renderer for the TeleCaller API test report.
//   node scripts/generateReport.js <input.json> <output.pdf>
// Uses pdfkit (already a project dependency). Pure layout — no network/db.
import fs from 'fs';
import PDFDocument from 'pdfkit';

const [, , inPath, outPath] = process.argv;
if (!inPath || !outPath) {
  console.error('usage: node scripts/generateReport.js <input.json> <output.pdf>');
  process.exit(1);
}
const R = JSON.parse(fs.readFileSync(inPath, 'utf8'));

// ── palette ──────────────────────────────────────────────────────────
const C = {
  ink: '#1a202c', sub: '#4a5568', faint: '#718096', line: '#e2e8f0',
  navy: '#1e293b', brand: '#0f766e', brandLt: '#ccfbf1',
  red: '#dc2626', redBg: '#fef2f2', amber: '#d97706', amberBg: '#fffbeb',
  green: '#16a34a', greenBg: '#f0fdf4', blue: '#2563eb', blueBg: '#eff6ff',
  slateBg: '#f8fafc', chipInk: '#ffffff',
};
const sevColor = (s) => ({ critical: C.red, high: C.amber, medium: C.blue, low: C.faint }[s] || C.faint);
const verdictColor = (v) => ({ PASS: C.green, FAIL: C.red, BLOCKED: C.faint, WARN: C.amber }[v] || C.faint);

const doc = new PDFDocument({ size: 'A4', margin: 50, bufferPages: true, compress: !process.env.NO_COMPRESS });
doc.pipe(fs.createWriteStream(outPath));
const PW = doc.page.width, M = 50, CW = PW - M * 2;
let y = M;

const need = (h) => { if (y + h > doc.page.height - 60) { doc.addPage(); y = M; } };
const text = (s, x, w, opts = {}) => {
  doc.font(opts.font || 'Helvetica').fontSize(opts.size || 10).fillColor(opts.color || C.ink);
  const h = doc.heightOfString(s || '', { width: w, align: opts.align || 'left' });
  doc.text(s || '', x, y, { width: w, align: opts.align || 'left', lineGap: opts.lineGap || 1 });
  return h;
};
const para = (s, opts = {}) => { const h = doc.heightOfString(s || '', { width: CW }); need(h + 4); text(s, M, CW, opts); y += h + (opts.gap ?? 6); };

function chip(label, x, fill, txtColor = C.chipInk) {
  doc.font('Helvetica-Bold').fontSize(8);
  const w = doc.widthOfString(label) + 12;
  doc.roundedRect(x, y, w, 14, 3).fill(fill);
  doc.fillColor(txtColor).text(label, x + 6, y + 3.5);
  return w;
}

// ── cover header ─────────────────────────────────────────────────────
doc.rect(0, 0, PW, 132).fill(C.navy);
doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(22).text(R.title, M, 34, { width: CW });
doc.fillColor('#cbd5e1').font('Helvetica').fontSize(11).text(R.subtitle || '', M, 66, { width: CW });
doc.fillColor('#94a3b8').fontSize(9).text(R.generatedAt || '', M, 100, { width: CW });
y = 152;

// ── stats strip ──────────────────────────────────────────────────────
const stats = R.stats || {};
const cells = [
  ['Endpoints', String(stats.totalEndpoints ?? '-'), C.navy],
  ['Pass', String(stats.passed ?? '-'), C.green],
  ['Fail', String(stats.failed ?? '-'), C.red],
  ['Warn', String(stats.warn ?? '-'), C.amber],
  ['Blocked', String(stats.blocked ?? '-'), C.faint],
];
const cw = CW / cells.length;
cells.forEach((c, i) => {
  const x = M + i * cw;
  doc.roundedRect(x + 3, y, cw - 6, 50, 5).fill(C.slateBg);
  doc.fillColor(c[2]).font('Helvetica-Bold').fontSize(20).text(c[1], x + 3, y + 8, { width: cw - 6, align: 'center' });
  doc.fillColor(C.sub).font('Helvetica').fontSize(8).text(c[0].toUpperCase(), x + 3, y + 33, { width: cw - 6, align: 'center' });
});
y += 66;

// ── overall summary ──────────────────────────────────────────────────
if (R.overallSummary) {
  doc.roundedRect(M, y, CW, 0); // noop to keep pattern
  const h = doc.font('Helvetica').fontSize(10).heightOfString(R.overallSummary, { width: CW - 24 });
  need(h + 20);
  doc.roundedRect(M, y, CW, h + 18, 5).fill(C.brandLt);
  doc.fillColor(C.ink).font('Helvetica').fontSize(10).text(R.overallSummary, M + 12, y + 9, { width: CW - 24 });
  y += h + 30;
}

function sectionTitle(t) {
  need(34);
  doc.fillColor(C.brand).font('Helvetica-Bold').fontSize(14).text(t, M, y);
  y += 20;
  doc.moveTo(M, y).lineTo(M + CW, y).lineWidth(1.5).strokeColor(C.brand).stroke();
  y += 10;
}

// ── fixes applied ────────────────────────────────────────────────────
if (R.fixesApplied?.length) {
  sectionTitle('Fixes Applied This Session');
  R.fixesApplied.forEach((f) => {
    const bodyH = doc.font('Helvetica').fontSize(9.5).heightOfString(f.detail, { width: CW - 24 });
    need(bodyH + 26);
    doc.roundedRect(M, y, CW, bodyH + 22, 4).fillAndStroke(C.greenBg, C.line);
    doc.fillColor(C.green).font('Helvetica-Bold').fontSize(10).text('FIXED  ', M + 10, y + 7, { continued: true })
      .fillColor(C.ink).text(f.title);
    doc.fillColor(C.sub).font('Helvetica').fontSize(9.5).text(f.detail, M + 10, y + 7 + 14, { width: CW - 24 });
    y += bodyH + 30;
  });
  y += 4;
}

// ── critical / key bugs ──────────────────────────────────────────────
if (R.criticalBugs?.length) {
  sectionTitle('Key Defects Found');
  R.criticalBugs.forEach((b) => {
    const bodyH = doc.font('Helvetica').fontSize(9.5).heightOfString(b.detail, { width: CW - 24 });
    const rootH = b.rootCause ? doc.font('Helvetica-Oblique').fontSize(8.5).heightOfString('Root cause: ' + b.rootCause, { width: CW - 24 }) : 0;
    const boxH = bodyH + rootH + 30;
    need(boxH + 6);
    const sc = sevColor(b.severity);
    doc.roundedRect(M, y, CW, boxH, 4).fillAndStroke(C.redBg, C.line);
    doc.rect(M, y, 4, boxH).fill(sc);
    let yy = y + 8;
    chip((b.severity || 'bug').toUpperCase(), M + 12, sc);
    doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(10).text(b.title, M + 12 + 70, yy, { width: CW - 12 - 70 - 12 });
    yy += Math.max(16, doc.heightOfString(b.title, { width: CW - 12 - 70 - 12 })) + 2;
    doc.fillColor(C.sub).font('Helvetica').fontSize(9.5).text(b.detail, M + 12, yy, { width: CW - 24 });
    yy += bodyH + 2;
    if (b.rootCause) { doc.fillColor(C.faint).font('Helvetica-Oblique').fontSize(8.5).text('Root cause: ' + b.rootCause, M + 12, yy, { width: CW - 24 }); }
    y += boxH + 8;
  });
  y += 4;
}

// ── per-area sections ────────────────────────────────────────────────
if (R.sections?.length) {
  sectionTitle('Area-by-Area Results');
  R.sections.forEach((s) => {
    need(40);
    // area header row with status chip
    doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(11.5).text(s.name, M, y, { width: CW - 90 });
    const stColor = s.status === 'WORKING' ? C.green : s.status === 'PARTIAL' ? C.amber : s.status === 'BROKEN' ? C.red : C.faint;
    const yReset = y;
    y = yReset; chip(s.status || '-', M + CW - 80, stColor);
    y = yReset + 18;
    if (s.summary) { const h = text(s.summary, M, CW, { size: 9, color: C.sub }); y += h + 6; }
    // rows
    (s.rows || []).forEach((r) => {
      const label = `${r.method ? r.method + ' ' : ''}${r.endpoint}`;
      const evid = r.evidence || '';
      const scenario = r.scenario || '';
      const lblH = doc.font('Helvetica-Bold').fontSize(8.5).heightOfString(label, { width: CW - 70 });
      const scH = scenario ? doc.font('Helvetica').fontSize(8).heightOfString(scenario, { width: CW - 70 }) : 0;
      const evH = evid ? doc.font('Helvetica-Oblique').fontSize(8).heightOfString(evid, { width: CW - 70 }) : 0;
      const rowH = Math.max(16, lblH + scH + evH + 6);
      need(rowH + 2);
      // verdict chip
      const vy = y;
      chip(r.verdict || '-', M, verdictColor(r.verdict));
      doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(8.5).text(label, M + 64, y, { width: CW - 70 });
      let yy = y + lblH;
      if (scenario) { doc.fillColor(C.sub).font('Helvetica').fontSize(8).text(scenario, M + 64, yy, { width: CW - 70 }); yy += scH; }
      if (evid) { doc.fillColor(C.faint).font('Helvetica-Oblique').fontSize(8).text(evid, M + 64, yy, { width: CW - 70 }); yy += evH; }
      y = vy + rowH;
      doc.moveTo(M, y - 2).lineTo(M + CW, y - 2).lineWidth(0.5).strokeColor(C.line).stroke();
    });
    y += 10;
  });
}

// ── recommendations ──────────────────────────────────────────────────
if (R.recommendations?.length) {
  sectionTitle('Prioritised Recommendations');
  R.recommendations.forEach((rec, i) => {
    const s = `${i + 1}. ${rec}`;
    const h = doc.font('Helvetica').fontSize(10).heightOfString(s, { width: CW - 10 });
    need(h + 6);
    doc.fillColor(C.ink).text(s, M + 4, y, { width: CW - 10 });
    y += h + 6;
  });
}

// ── footers (page numbers) ───────────────────────────────────────────
const range = doc.bufferedPageRange();
for (let i = range.start; i < range.start + range.count; i++) {
  doc.switchToPage(i);
  doc.page.margins.bottom = 0; // keep the footer in the margin band without forcing a new page
  doc.fillColor(C.faint).font('Helvetica').fontSize(8)
    .text(`${R.footer || 'TeleCaller CRM — API Test Report'}   ·   Page ${i + 1} of ${range.count}`,
      M, doc.page.height - 38, { width: CW, align: 'center', lineBreak: false });
}

doc.end();
console.log('PDF written:', outPath);
