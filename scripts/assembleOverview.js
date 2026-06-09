// Reads the gather-workflow output, wraps {sop,build,work} with title metadata,
// and writes the JSON the overview renderer consumes.
//   node scripts/assembleOverview.js <workflow-output.json> <out.json>
import fs from 'fs';

const [, , inPath, outPath] = process.argv;
const raw = JSON.parse(fs.readFileSync(inPath, 'utf8'));
const r = raw.result || raw;

const out = {
  title: 'TeleCaller CRM — SOP & Build Status',
  subtitle: 'What the dental-equipment sales SOP requires, how much the app implements today, and what is in progress',
  generatedAt: 'Prepared 9 June 2026  ·  Build status reconciled against a live end-to-end API test of the running system',
  footer: 'TeleCaller CRM — SOP & Build Status  ·  Chesa Dental',
  sop: r.sop,
  build: r.build,
  work: r.work,
};
fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log('assembled:', outPath, '| stages:', r.sop?.stages?.length, '| sections:', r.build?.sections?.length);
