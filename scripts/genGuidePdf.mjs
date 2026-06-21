// Markdown -> polished PDF renderer (pdfkit). Reads an assembled markdown file and
// produces a styled A4 document: cover page, auto-paged table of contents, headings,
// wrapped tables with shaded headers, bullet/numbered lists, rules, and footers.
//   node scripts/genGuidePdf.mjs <contentMd> <outPdf> "<Title>" "<Subtitle>"
import fs from 'fs';
import PDFDocument from 'pdfkit';

const [, , CONTENT = 'scripts/_guide_content.md',
  OUT = 'C:\\Users\\India\\Downloads\\Telecaller_Automation_Guide.pdf',
  TITLE = 'Telecaller Lead-Journey Automation',
  SUBTITLE = 'Implementation Status, Backend Reference & User Guide'] = process.argv;

const md = fs.readFileSync(CONTENT, 'utf8').replace(/\r/g, '');
const C = { primary: '#2E75B6', dark: '#1F2933', mut: '#5B6573', rule: '#CBD5E1', h1: '#1E4E79', h2: '#2E75B6', h3: '#5B2D8E', band: '#1E4E79', soft: '#EAF1FA' };

const doc = new PDFDocument({ size: 'A4', margins: { top: 56, bottom: 56, left: 54, right: 54 }, bufferPages: true, compress: process.env.NOCOMPRESS !== '1' });
doc.pipe(fs.createWriteStream(OUT));
const ML = doc.page.margins.left, MR = doc.page.margins.right, MT = doc.page.margins.top, MB = doc.page.margins.bottom;
const CW = () => doc.page.width - ML - MR;
const bottom = () => doc.page.height - MB;
const toc = [];

// ---- inline rich text: **bold**, `code` ----
function richRuns(text) {
  const runs = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g; let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) runs.push({ t: text.slice(last, m.index), b: false, c: false });
    const tok = m[0];
    if (tok.startsWith('**')) runs.push({ t: tok.slice(2, -2), b: true, c: false });
    else runs.push({ t: tok.slice(1, -1), b: false, c: true });
    last = m.index + tok.length;
  }
  if (last < text.length) runs.push({ t: text.slice(last), b: false, c: false });
  return runs.length ? runs : [{ t: text, b: false, c: false }];
}
function writeRich(text, opts = {}) {
  const runs = richRuns(text);
  runs.forEach((r, i) => {
    doc.font(r.c ? 'Courier' : r.b ? 'Helvetica-Bold' : 'Helvetica');
    if (r.c) doc.fillColor('#9C2D41'); else doc.fillColor(opts.color || C.dark);
    doc.text(r.t, { continued: i < runs.length - 1, ...opts });
  });
  doc.fillColor(C.dark).font('Helvetica');
}

function ensure(h) { if (doc.y + h > bottom()) doc.addPage(); }

// ---- table (auto-sized columns by content weight; compact) ----
function renderTable(rows) {
  rows = rows.filter((r) => !r.every((c) => /^:?-+:?$/.test(c.trim()) || c.trim() === ''));
  if (!rows.length) return;
  const clean = (s) => (s || '').replace(/\*\*/g, '').replace(/`/g, '');
  const ncols = Math.max(...rows.map((r) => r.length));
  const fs2 = ncols >= 6 ? 7 : ncols === 5 ? 7.4 : 8;
  const pad = 3.5, x0 = ML, w = CW();
  // weight each column by the 90th-percentile-ish content length (cap so one huge cell
  // doesn't dominate), then allocate width proportionally with a sensible minimum.
  const wt = new Array(ncols).fill(1);
  for (let c = 0; c < ncols; c++) {
    let sum = 0, n = 0;
    for (const r of rows) { const L = Math.min(clean(r[c]).length, 70); if (L) { sum += L; n++; } }
    wt[c] = Math.max(4, n ? sum / n + (clean(rows[0][c]).length) * 0.2 : 4);
  }
  const totW = wt.reduce((a, b) => a + b, 0);
  const minW = Math.min(46, w / ncols);
  let widths = wt.map((x) => Math.max(minW, (x / totW) * w));
  const norm = w / widths.reduce((a, b) => a + b, 0);
  widths = widths.map((x) => x * norm);
  const xs = []; let acc = x0; for (let c = 0; c < ncols; c++) { xs.push(acc); acc += widths[c]; }

  doc.moveDown(0.15);
  const drawRow = (row, ri) => {
    const header = ri === 0;
    doc.fontSize(fs2).font(header ? 'Helvetica-Bold' : 'Helvetica');
    let rowH = 0;
    for (let c = 0; c < ncols; c++) rowH = Math.max(rowH, doc.heightOfString(clean(row[c]), { width: widths[c] - 2 * pad }));
    rowH += 2 * pad;
    if (doc.y + rowH > bottom()) { doc.addPage(); drawRow(rows[0], 0); } // repeat header on new page
    const y = doc.y;
    if (header) { doc.rect(x0, y, w, rowH).fill(C.primary); doc.fillColor('#FFFFFF'); }
    else { if (ri % 2 === 1) doc.rect(x0, y, w, rowH).fill(C.soft); doc.fillColor(C.dark); }
    for (let c = 0; c < ncols; c++) doc.text(clean(row[c]), xs[c] + pad, y + pad, { width: widths[c] - 2 * pad, align: 'left', lineGap: 0 });
    doc.strokeColor(C.rule).lineWidth(0.4).rect(x0, y, w, rowH).stroke();
    for (let c = 1; c < ncols; c++) doc.moveTo(xs[c], y).lineTo(xs[c], y + rowH).stroke();
    doc.y = y + rowH; doc.x = ML; doc.fillColor(C.dark);
  };
  rows.forEach((row, ri) => drawRow(row, ri));
  doc.moveDown(0.4).fontSize(10.5).font('Helvetica');
}

// ---- cover ----
function cover() {
  doc.rect(0, 0, doc.page.width, 200).fill(C.band);
  doc.fillColor('#FFFFFF').font('Helvetica-Bold').fontSize(13).text('CHESA DENTAL CARE', ML, 64, { characterSpacing: 2 });
  doc.font('Helvetica-Bold').fontSize(28).text(TITLE, ML, 96, { width: CW(), lineGap: 2 });
  doc.font('Helvetica').fontSize(13).fillColor('#D7E3F4').text(SUBTITLE, ML, 160, { width: CW() });
  doc.fillColor(C.dark).font('Helvetica').fontSize(11);
  doc.text('', ML, 250);
  doc.moveDown(1);
  doc.fontSize(11).fillColor(C.mut).text('Telecaller CRM — automated lead-journey engine for dental-equipment sales.', { width: CW() });
  doc.moveDown(0.5).text('Status: LIVE in production. This document describes what is implemented (verified against the Lead-Journey Flowchart v1.2 and Build-Spec Amendment 1), how the backend triggers each message, and how telecallers and managers should use the tool.', { width: CW() });
  doc.moveDown(1.5).fillColor(C.dark).font('Helvetica-Bold').fontSize(10).text('Generated: 21 June 2026', { width: CW() });
  doc.font('Helvetica').fontSize(10.5).fillColor(C.dark);
}

// ---- render markdown ----
function render() {
  cover();
  doc.addPage(); const tocPage = doc.bufferedPageRange().count - 1; // reserve TOC page
  doc.addPage(); // single content page; H1s now FLOW (no forced page break) so nothing is blank

  const lines = md.split('\n');
  let i = 0, para = [];
  const flushPara = () => {
    if (!para.length) return;
    doc.font('Helvetica').fontSize(10.5).fillColor(C.dark);
    writeRich(para.join(' '), { width: CW(), align: 'left', lineGap: 1.5 });
    doc.moveDown(0.5); para = [];
  };
  while (i < lines.length) {
    let line = lines[i];
    const raw = line; line = line.trimEnd();
    if (/^\s*$/.test(line)) { flushPara(); i++; continue; }
    // table block
    if (/^\s*\|/.test(line)) {
      flushPara();
      const tbl = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        tbl.push(lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((s) => s.trim()));
        i++;
      }
      renderTable(tbl); continue;
    }
    // headings
    let h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      flushPara();
      const level = h[1].length, txt = h[2].replace(/\*\*/g, '').trim();
      if (level === 1) {
        // Flow (no forced page break) but keep the heading with the content that follows.
        ensure(110); doc.moveDown(0.7);
        const pg = doc.bufferedPageRange().count - 1;
        toc.push({ title: txt, page: pg });
        doc.rect(ML, doc.y, CW(), 3).fill(C.h1); doc.moveDown(0.3);
        doc.font('Helvetica-Bold').fontSize(18).fillColor(C.h1).text(txt, { width: CW() });
        doc.moveDown(0.5);
      } else if (level === 2) {
        ensure(40); doc.moveDown(0.3);
        doc.font('Helvetica-Bold').fontSize(14).fillColor(C.h2).text(txt, { width: CW() });
        doc.moveDown(0.25);
      } else {
        ensure(30); doc.moveDown(0.2);
        doc.font('Helvetica-Bold').fontSize(11.5).fillColor(C.h3).text(txt, { width: CW() });
        doc.moveDown(0.15);
      }
      doc.fillColor(C.dark).font('Helvetica').fontSize(10.5);
      i++; continue;
    }
    // horizontal rule
    if (/^(\s*)(---|\*\*\*|___)\s*$/.test(line)) {
      flushPara(); ensure(14); doc.moveDown(0.2);
      doc.strokeColor(C.rule).lineWidth(0.7).moveTo(ML, doc.y).lineTo(ML + CW(), doc.y).stroke();
      doc.moveDown(0.4); i++; continue;
    }
    // bullets / numbered
    const bul = line.match(/^(\s*)([-*])\s+(.*)$/);
    const num = line.match(/^(\s*)(\d+)\.\s+(.*)$/);
    if (bul || num) {
      flushPara();
      const m = bul || num;
      const indent = Math.floor((m[1] || '').length / 2);
      const marker = bul ? '•' : `${m[2]}.`;
      const x = ML + 10 + indent * 14;
      doc.font('Helvetica').fontSize(10.5).fillColor(C.dark);
      ensure(16);
      const y = doc.y;
      doc.text(marker, x, y, { width: 14 });
      doc.y = y; doc.x = x + 14;
      writeRich(m[3], { width: CW() - (x + 14 - ML) - 2, align: 'left', lineGap: 1.2, indent: 0 });
      doc.x = ML; doc.moveDown(0.12);
      i++; continue;
    }
    // paragraph accumulation
    para.push(line.trim());
    i++;
  }
  flushPara();

  // ---- TOC ----
  doc.switchToPage(tocPage);
  doc.y = MT; doc.x = ML;
  doc.rect(ML, doc.y, CW(), 3).fill(C.h1); doc.moveDown(0.3);
  doc.font('Helvetica-Bold').fontSize(19).fillColor(C.h1).text('Contents', { width: CW() });
  doc.moveDown(0.8);
  doc.fontSize(11.5);
  toc.forEach((e, idx) => {
    const num = String(idx + 1).padStart(2, '0');
    const label = `${num}.  ${e.title}`;
    const pageNo = String(e.page + 1);
    const y = doc.y;
    doc.font('Helvetica').fillColor(C.dark).text(label, ML, y, { width: CW() - 40, continued: false });
    doc.font('Helvetica-Bold').fillColor(C.primary).text(pageNo, ML, y, { width: CW(), align: 'right' });
    doc.moveDown(0.55);
  });

  // ---- footers ----
  const range = doc.bufferedPageRange();
  for (let p = range.start; p < range.start + range.count; p++) {
    doc.switchToPage(p);
    if (p === 0) continue; // skip cover
    doc.page.margins.bottom = 0; // CRITICAL: footer sits in the margin band; without this,
    // doc.text below the bottom margin auto-paginates and spawns blank pages.
    const fy = doc.page.height - 38;
    doc.strokeColor(C.rule).lineWidth(0.5).moveTo(ML, fy).lineTo(ML + CW(), fy).stroke();
    doc.font('Helvetica').fontSize(8).fillColor(C.mut);
    doc.text('Chesa Dental Care - Telecaller Automation', ML, fy + 5, { width: CW() / 2, align: 'left', lineBreak: false });
    doc.text(`Page ${p + 1} of ${range.count}`, ML + CW() / 2, fy + 5, { width: CW() / 2, align: 'right', lineBreak: false });
  }
  doc.flushPages();
  doc.end();
}
if (process.env.TRACE === '1') {
  let _n = 0; const _ap = doc.addPage.bind(doc);
  doc.addPage = (...a) => { _n++; if (_n > 16) console.error(`addPage#${_n} sect=${toc.length} y=${Math.round(doc.y || 0)}`); return _ap(...a); };
}
render();
console.log('PDF written:', OUT, '| H1 sections:', toc.length);
