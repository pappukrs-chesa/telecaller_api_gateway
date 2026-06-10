// One-off cleanup: delete telecaller-test SalesOpportunities from Ashva Live.
//   node scripts/cleanupOpps.js [fromId] [toId]   (default 2877..2891)
// Safety: each opp is fetched first and ONLY deleted if its Remarks identify it
// as telecaller-created ([telecaller] / TELECALLER-TEST). Anything else is skipped.
import dotenv from 'dotenv';
dotenv.config();
import { sapRequest } from '../src/utils/SapLogin.js';

const BASE = process.env.BASE_URL;
const from = Number(process.argv[2]) || 2877;
const to = Number(process.argv[3]) || 2891;

const isTelecaller = (s) => /telecaller/i.test(String(s || ''));

async function main() {
  const summary = { deleted: [], skipped: [], notFound: [], errors: [] };
  for (let id = from; id <= to; id++) {
    try {
      const g = await sapRequest({
        dbType: 'ashva_live', method: 'get',
        url: `${BASE}/SalesOpportunities(${id})?$select=SequentialNo,CardCode,Remarks`,
      });
      const remarks = g.data?.Remarks || '';
      const cardCode = g.data?.CardCode || '';
      if (!isTelecaller(remarks)) {
        console.log(`SKIP   ${id}  (NOT telecaller test) CardCode=${cardCode} Remarks="${remarks.slice(0, 70)}"`);
        summary.skipped.push(id);
        continue;
      }
      await sapRequest({ dbType: 'ashva_live', method: 'delete', url: `${BASE}/SalesOpportunities(${id})` });
      console.log(`DELETE ${id}  CardCode=${cardCode}  OK`);
      summary.deleted.push(id);
    } catch (e) {
      const status = e.response?.status;
      const msg = e.response?.data?.error?.message?.value || e.message;
      if (status === 404) {
        console.log(`MISS   ${id}  (not found)`);
        summary.notFound.push(id);
      } else {
        console.log(`ERROR  ${id}  ${status || ''} ${msg}`);
        summary.errors.push({ id, status, msg });
      }
    }
  }
  console.log('\n=== SUMMARY ===');
  console.log('deleted :', summary.deleted.join(', ') || '(none)');
  console.log('skipped :', summary.skipped.join(', ') || '(none)');
  console.log('notFound:', summary.notFound.join(', ') || '(none)');
  console.log('errors  :', summary.errors.length ? JSON.stringify(summary.errors) : '(none)');
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
