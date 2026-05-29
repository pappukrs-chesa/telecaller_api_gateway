// One-time script: create CRM UDFs on SAP Ashva SalesOpportunities (OOPR).
// Run from telecaller_api_gateway root:
//   node scripts/create-udfs.mjs
//
// Safe to re-run — already-existing UDFs are skipped.

import axios from 'axios';
import https from 'https';
import dotenv from 'dotenv';

dotenv.config();

const BASE_URL = process.env.BASE_URL;
const httpsAgent = new https.Agent({ rejectUnauthorized: false });

const UDFS = [
  { Name: 'City',           Description: 'CRM Lead City',          Type: 'db_Alpha', Size: 100 },
  { Name: 'CompetitorEval', Description: 'Competitor Evaluated',    Type: 'db_Alpha', Size: 200 },
  { Name: 'LeadSource',     Description: 'CRM Lead Source',         Type: 'db_Alpha', Size: 100 },
  { Name: 'LostReason',     Description: 'Lost Reason',             Type: 'db_Alpha', Size: 100 },
];

async function getSession() {
  const res = await axios.post(`${BASE_URL}/Login`, {
    CompanyDB: 'ASHVA_LIVE',
    UserName: process.env.SAPUSERNAME,
    Password: process.env.SAPPASSWORD,
  }, { httpsAgent, timeout: 20000 });
  return res.data.SessionId;
}

async function createUdf(sessionId, udf) {
  try {
    await axios.post(`${BASE_URL}/UserFieldsMD`, {
      TableName: 'OOPR',
      ...udf,
    }, {
      httpsAgent,
      timeout: 15000,
      headers: {
        'Content-Type': 'application/json',
        Cookie: `B1SESSION=${sessionId}; ROUTEID=.node3`,
      },
    });
    console.log(`  ✓ U_${udf.Name} created`);
  } catch (err) {
    const code = err.response?.data?.error?.code;
    const msg  = err.response?.data?.error?.message?.value || err.message;
    // -5002 = already exists, -2035 = duplicate — both mean "already there, skip"
    if (code === -5002 || code === '-5002' || msg?.toLowerCase().includes('already exist') || msg?.toLowerCase().includes('duplicate')) {
      console.log(`  ~ U_${udf.Name} already exists — skipped`);
    } else {
      console.error(`  ✗ U_${udf.Name} failed: [${code}] ${msg}`);
    }
  }
}

(async () => {
  console.log('Connecting to SAP Ashva…');
  let sessionId;
  try {
    sessionId = await getSession();
    console.log('Session obtained.\n');
  } catch (err) {
    console.error('SAP login failed:', err.message);
    process.exit(1);
  }

  console.log('Creating UDFs on OOPR (SalesOpportunities)…');
  for (const udf of UDFS) {
    await createUdf(sessionId, udf);
  }

  console.log('\nDone. Uncomment the 4 lines in sapUdfSync.js to enable syncing.');
})();
