import { sapRequest } from '../utils/SapLogin.js';
import { TELECALLER_SAP_DB, SAP_BASE_URL } from '../config/apiConfigSetup.js';
import { toSapWriteError, sapErrorMessage } from './sapWriteErrors.js';

const BASE_URL = SAP_BASE_URL;

const SYNC_UDFS = process.env.SAP_SYNC_UDFS === 'true';

export const STAGE_PROBABILITY = {
  new: 10,
  unqualified: 5,
  rapid_qualified: 20,
  full_qualified: 35,
  qualified: 35,
  zoom_meeting_done: 50,
  physical_meeting_scheduled: 65,
  sales_handover: 75,
  quotation_sent: 85,
  six_month_funnel: 15,
  handed_back: 10,
  requalification: 20,
  archived: 0,
  closed_won: 100,
  closed_lost: 0,
};

const STAGE_TO_UDF = Object.keys(STAGE_PROBABILITY).reduce((m, s) => ((m[s] = s), m), {});
const UDF_TO_STAGE = Object.entries(STAGE_TO_UDF).reduce((m, [s, u]) => ((m[u] = s), m), {});

const DEFAULT_SELECT = [
  'DocEntry',
  'Status',
  'ClosingPercentage',
  'PredictedClosingDate',
  'ClosingDate',
  'CurrentStageNo',
  'SalesPerson',
  ...(SYNC_UDFS ? ['U_CrmStage'] : []),
];

const sapDate = (v) => (v ? String(v).slice(0, 10) : null);

function normalize(opp) {
  if (!opp) return null;
  const udfStage = SYNC_UDFS ? opp.U_CrmStage : null;
  return {
    docEntry: opp.DocEntry,
    stage: udfStage != null ? (UDF_TO_STAGE[udfStage] || udfStage) : null,
    closingPercentage: opp.ClosingPercentage ?? null,
    predictedClosingDate: sapDate(opp.PredictedClosingDate),
    closingDate: sapDate(opp.ClosingDate),
    currentStageNo: opp.CurrentStageNo ?? null,
    salesPerson: opp.SalesPerson ?? null,
    status: opp.Status ?? null,
    _raw: opp,
  };
}

export async function read(docEntry, { select = DEFAULT_SELECT } = {}) {
  if (!docEntry || !BASE_URL) return null;
  const sel = select && select.length ? `?$select=${select.join(',')}` : '';
  try {
    const res = await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'get',
      url: `${BASE_URL}/SalesOpportunities(${docEntry})${sel}`,
    });
    return normalize(res.data);
  } catch (err) {
    if (err?.response?.status === 404) return null;
    throw toSapWriteError(err, { docEntry, operation: 'read' });
  }
}

export async function readBatch(docEntries = [], { select = DEFAULT_SELECT } = {}) {
  const ids = [...new Set((docEntries || []).map(Number).filter(Number.isInteger))];
  const out = new Map();
  if (!ids.length || !BASE_URL) return out;
  const sel = select && select.length ? `&$select=${select.join(',')}` : '';

  const CHUNK = 50;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const filter = chunk.map((id) => `DocEntry eq ${id}`).join(' or ');
    try {
      const res = await sapRequest({
        dbType: TELECALLER_SAP_DB,
        method: 'get',
        url: `${BASE_URL}/SalesOpportunities?$filter=${encodeURIComponent(filter)}${sel}`,
      });
      for (const row of res.data?.value || []) {
        const n = normalize(row);
        if (n) out.set(Number(n.docEntry), n);
      }
    } catch (err) {
      console.warn(`[sap-opp] readBatch chunk failed (${chunk.length} ids):`, sapErrorMessage(err));

    }
  }
  return out;
}

export async function writeStage(docEntry, stage) {
  if (!docEntry || !BASE_URL) return true;
  const probability = STAGE_PROBABILITY[stage];
  const payload = {
    ...(SYNC_UDFS ? { U_CrmStage: STAGE_TO_UDF[stage] ?? stage } : {}),
    ...(probability !== undefined ? { ClosingPercentage: probability } : {}),
  };
  if (Object.keys(payload).length === 0) return true;
  try {
    await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'patch',
      url: `${BASE_URL}/SalesOpportunities(${docEntry})`,
      data: payload,
    });
    return true;
  } catch (err) {
    throw toSapWriteError(err, { docEntry, operation: 'writeStage' });
  }
}

export async function writePredictedClose(docEntry, closeDate) {
  if (!docEntry || !BASE_URL || !closeDate) return true;
  try {
    await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'patch',
      url: `${BASE_URL}/SalesOpportunities(${docEntry})`,
      data: { PredictedClosingDate: sapDate(closeDate) },
    });
    return true;
  } catch (err) {
    throw toSapWriteError(err, { docEntry, operation: 'writePredictedClose' });
  }
}

export async function writeOwnership(docEntry, { salesPersonCode, empId } = {}) {
  if (!docEntry || !BASE_URL) return true;
  const payload = {
    ...(salesPersonCode != null ? { SalesPerson: Number(salesPersonCode) } : {}),
    ...(empId != null ? { DataOwnershipfield: Number(empId) } : {}),
  };
  if (Object.keys(payload).length === 0) return true;
  try {
    await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'patch',
      url: `${BASE_URL}/SalesOpportunities(${docEntry})`,
      data: payload,
    });
    return true;
  } catch (err) {
    throw toSapWriteError(err, { docEntry, operation: 'writeOwnership' });
  }
}

export const stageToUdf = (stage) => STAGE_TO_UDF[stage] ?? stage;
export const udfToStage = (udf) => UDF_TO_STAGE[udf] ?? udf;

export default { read, readBatch, writeStage, writePredictedClose, writeOwnership, stageToUdf, udfToStage, STAGE_PROBABILITY };
