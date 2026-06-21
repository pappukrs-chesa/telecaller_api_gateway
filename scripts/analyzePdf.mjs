// Scan an UNCOMPRESSED pdfkit PDF: one content stream per page. Flag pages whose
// content has very few text-show operators (blank / near-empty).
import fs from 'fs';
const s = fs.readFileSync(process.argv[2]).toString('latin1');
const blocks = s.split('endstream');
let page = 0, sparse = [];
for (const blk of blocks) {
  const i = blk.lastIndexOf('stream');
  if (i < 0) continue;
  const content = blk.slice(i + 6);
  if (!content.includes('BT')) continue; // page content streams have text blocks
  page++;
  const tj = (content.match(/\)\s*Tj/g) || []).length + (content.match(/\]\s*TJ/g) || []).length;
  if (tj < 4) sparse.push({ page, textShows: tj });
}
console.log('content-stream pages:', page);
console.log('sparse/blank pages (<4 text shows):', sparse.length ? JSON.stringify(sparse) : 'NONE');
