// Phase 0 discovery for the call-activity feature. READ-ONLY.
// Run on the server (internal SAP network reachable):  node scripts/probeSapActivities.js [oppDocEntry]
//
// Confirms the exact Service-Layer field names before you enable
// SAP_PUSH_CALL_ACTIVITIES / SAP_CALL_ACTIVITY_TYPE / SAP_STAGE_ACTIVITY_FIELD.
// It prints:
//   1. The `Activity` entity properties (subject/type/date/HandledBy/Closed …)
//   2. The `SalesOpportunitiesLine` properties — find the one that links a stage
//      row to an activity (DB OPR1.AtcEntry) → that name goes in SAP_STAGE_ACTIVITY_FIELD
//   3. Available ActivityTypes (OCLT subjects) → pick one for SAP_CALL_ACTIVITY_TYPE
//   4. A real opportunity's lines so you can see LineNum / StageKey shape

import dotenv from 'dotenv';
dotenv.config();

import { sapRequest } from '../src/utils/SapLogin.js';
import { TELECALLER_SAP_DB } from '../src/config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;

// Pull the <Property .../> names out of a named <EntityType> block in $metadata XML.
function propsOf(xml, entityName) {
  const re = new RegExp(`<EntityType Name="${entityName}"[\\s\\S]*?</EntityType>`);
  const block = xml.match(re)?.[0];
  if (!block) return null;
  return [...block.matchAll(/<Property Name="([^"]+)" Type="([^"]+)"/g)].map(
    (m) => `${m[1]} : ${m[2]}`,
  );
}

async function main() {
  if (!BASE_URL) throw new Error('BASE_URL not set in .env');

  console.log('1+2) Reading $metadata …');
  const meta = await sapRequest({ dbType: TELECALLER_SAP_DB, method: 'get', url: `${BASE_URL}/$metadata` });
  const xml = typeof meta.data === 'string' ? meta.data : String(meta.data);

  for (const entity of ['Activity', 'SalesOpportunitiesLine']) {
    const props = propsOf(xml, entity);
    console.log(`\n=== ${entity} ===`);
    if (!props) console.log('  (entity type not found in $metadata)');
    else props.forEach((p) => console.log('  ' + p));
  }

  console.log('\n3) ActivityTypes (subjects — pick a code for SAP_CALL_ACTIVITY_TYPE):');
  try {
    const types = await sapRequest({
      dbType: TELECALLER_SAP_DB, method: 'get',
      url: `${BASE_URL}/ActivityTypes?$select=Code,Name,Locked`,
    });
    (types.data?.value || []).forEach((t) => console.log(`  ${t.Code}\t${t.Name}${t.Locked === 'tYES' ? ' (locked)' : ''}`));
  } catch (e) {
    console.log('  ActivityTypes fetch failed:', e.response?.data?.error?.message?.value || e.message);
  }

  const oppId = Number(process.argv[2]);
  if (Number.isInteger(oppId)) {
    console.log(`\n4) SalesOpportunities(${oppId}) lines:`);
    const opp = await sapRequest({
      dbType: TELECALLER_SAP_DB, method: 'get',
      url: `${BASE_URL}/SalesOpportunities(${oppId})?$select=DocEntry,SalesOpportunitiesLines`,
    });
    console.log(JSON.stringify(opp.data?.SalesOpportunitiesLines, null, 2));
  } else {
    console.log('\n4) (pass an opportunity DocEntry as an arg to dump its lines)');
  }

  console.log('\nDone. Set the three env vars from the names above, then SAP_PUSH_CALL_ACTIVITIES=true.');
}

main().catch((err) => {
  console.error('probe failed:', err.response?.data?.error?.message?.value || err.message);
  process.exit(1);
});
