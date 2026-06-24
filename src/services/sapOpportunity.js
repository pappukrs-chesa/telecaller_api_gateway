// SAP SalesOpportunities read/write service (Amendment 2, Phase 1 — the keystone).
//
// Locked decision #1: SAP-native data (stage, PredictedClosingDate, ownership,
// activities, closure) is WRITE-THROUGH + LIVE-READ. SAP is the source of truth for
// those fields — no MySQL mirror, no background sync. This module is the single
// surface every controller uses to touch a SalesOpportunity:
//   • reads  → live GET, $select-narrowed; readBatch for list/analytics screens.
//   • writes → AWAITED PATCH that THROWS a SapWriteError on failure (callers decide
//              hard-fail vs queue-for-retry). Never fire-and-forget.
//
// It wraps the existing sapRequest() (keeps its NodeCache B1SESSION + 301 re-login),
// so session/retry plumbing is unchanged.

import { sapRequest } from '../utils/SapLogin.js';
import { TELECALLER_SAP_DB, SAP_BASE_URL } from '../config/apiConfigSetup.js';
import { toSapWriteError, sapErrorMessage } from './sapWriteErrors.js';

const BASE_URL = SAP_BASE_URL;

// Stage feature flags (must match sapStageSync.js). U_CrmStage is the AUTHORITATIVE
// stage field on read — never ClosingPercentage (probability is lossy: new=10 collides
// with handed_back=10). It must be created in Ashva + ungated (SAP_SYNC_UDFS=true) at
// go-live, else the PATCH is rejected and the whole write fails.
const SYNC_UDFS = process.env.SAP_SYNC_UDFS === 'true';

// CRM stage → SAP SalesProbability (header ClosingPercentage). Ported from sapStageSync.js.
export const STAGE_PROBABILITY = {
  new: 10,
  unqualified: 5,                 // Amendment 2 — manual-exit / re-qual-cleared state
  rapid_qualified: 20,
  full_qualified: 35,
  qualified: 35,                  // Amendment 2 — collapsed single qualification stage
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

// Bidirectional CRM-stage ↔ SAP U_CrmStage map. The UDF stores the CRM stage string
// verbatim, so the map is identity today — but routing every read/write through it
// keeps a single seam if SAP ever needs coded values.
const STAGE_TO_UDF = Object.keys(STAGE_PROBABILITY).reduce((m, s) => ((m[s] = s), m), {});
const UDF_TO_STAGE = Object.entries(STAGE_TO_UDF).reduce((m, [s, u]) => ((m[u] = s), m), {});

// Narrowed $select for the common single-lead read — keep it small to cut latency.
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

/**
 * Map a raw SAP SalesOpportunity payload into the CRM-facing shape the dashboard
 * reads live. `stage` derives from U_CrmStage when available (authoritative), else
 * null (caller falls back to its MySQL last-known cache).
 */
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

/**
 * Live read of one opportunity. Throws on SAP failure — callers that want a degraded
 * read (decision #6: reads fall back to the MySQL cache) should catch and fall back.
 * @returns {Promise<object|null>} normalized opportunity, or null if not found.
 */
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

/**
 * Live batch read for list/analytics screens — one round-trip via $filter rather than
 * N per-row GETs. Returns a Map<docEntry, normalized>. Best-effort: on failure returns
 * an empty Map so aggregate views degrade to their MySQL cache instead of erroring.
 */
export async function readBatch(docEntries = [], { select = DEFAULT_SELECT } = {}) {
  const ids = [...new Set((docEntries || []).map(Number).filter(Number.isInteger))];
  const out = new Map();
  if (!ids.length || !BASE_URL) return out;
  const sel = select && select.length ? `&$select=${select.join(',')}` : '';
  // Chunk to keep the $filter URL within Service-Layer limits.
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
      // leave this chunk's leads to fall back to the MySQL cache
    }
  }
  return out;
}

/**
 * AWAITED stage write. PATCHes ClosingPercentage (+ U_CrmStage when ungated).
 * Throws SapWriteError on failure. No-op resolves true when BASE_URL is unset (local).
 */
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

/**
 * AWAITED predicted-closing-date write ('YYYY-MM-DD'). Throws SapWriteError on failure.
 */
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

/**
 * AWAITED ownership write — the SAP side of a sales handover. PATCHes SalesPerson
 * (and DataOwnershipfield/U_OwnerEmp when an employee id is supplied). Throws on failure.
 * @param {object} owner { salesPersonCode:number, empId?:number }
 */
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
