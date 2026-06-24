// Shared sales-handover core (Amendment 2, Theme 7/9).
//
// Both the manual handover endpoint AND the physical-meeting booking must do the SAME
// thing: assign the SAP opportunity to a REAL, named sales employee (by SalesPersonCode
// + EmployeeID), flip local ownership/stage, and notify them. Previously the physical
// meeting used a round-robin synthetic `sales:xxx` owner and skipped SAP entirely — so
// the sales pipeline/analytics ownership was corrupt. This factors the correct logic
// into one place: the SAP ownership write is AWAITED (decision #1) and the result
// reports `sapSynced` so the caller can surface a re-sync warning.

import { sapRequest } from './SapLogin.js';
import { TELECALLER_SAP_DB } from '../config/apiConfigSetup.js';
import { pushStageToSap } from './sapStageSync.js';
import { notificationQueue, safeAdd } from '../queues/index.js';

const BASE_URL = process.env.BASE_URL;
const SALES_ROLES = ['sale_staff', 'coordinator', 'sale_head'];

const q = (db, sql, params = []) =>
  new Promise((resolve, reject) => db.query(sql, params, (e, r) => (e ? reject(e) : resolve(r))));

/**
 * Assign a lead to a named sales employee + write SAP ownership through.
 * Returns a result object (does NOT throw on validation) so the caller maps to HTTP:
 *   { ok:false, status, message }              — validation failed
 *   { ok:true, sapSynced, sapReason?, salesUser } — assigned (stage pushed)
 *
 * @param {object} db  telecaller MySQL pool
 * @param {object} ctx { oppId, salesUsername, fromUser, stage='sales_handover' }
 */
export async function performHandover(db, { oppId, salesUsername, fromUser, stage = 'sales_handover' }) {
  if (!salesUsername) return { ok: false, status: 422, message: 'salesUsername is required' };

  const [salesUser] = await q(
    db,
    'SELECT username, role, sap_employee_id, sales_person_code FROM login WHERE username = ? AND active = 1',
    [salesUsername],
  );
  if (!salesUser) return { ok: false, status: 404, message: `Sales user '${salesUsername}' not found` };
  if (!SALES_ROLES.includes(salesUser.role)) {
    return { ok: false, status: 422, message: `User '${salesUsername}' is not a sales role (got '${salesUser.role}') — must be one of: ${SALES_ROLES.join(', ')}` };
  }
  if (!salesUser.sales_person_code || !salesUser.sap_employee_id) {
    return { ok: false, status: 422, message: `Sales user '${salesUsername}' has no linked SAP SalesPersonCode/EmployeeID — cannot route the opportunity` };
  }

  // Awaited SAP ownership write-through. SAP is the source of truth for ownership.
  let sapSynced = true;
  let sapReason = null;
  if (BASE_URL) {
    try {
      await sapRequest({
        dbType: TELECALLER_SAP_DB,
        method: 'patch',
        url: `${BASE_URL}/SalesOpportunities(${oppId})`,
        data: { DataOwnershipfield: salesUser.sap_employee_id, SalesPerson: salesUser.sales_person_code },
      });
    } catch (err) {
      sapSynced = false;
      sapReason = err.response?.data?.error?.message?.value || err.message;
      console.warn(`[handover] SAP ownership patch failed for opp ${oppId}:`, sapReason);
    }
  }

  const upd = await q(
    db,
    `UPDATE lead_extensions
        SET assigned_to = ?, stage = ?, handoff_from = COALESCE(?, assigned_to), handed_off_at = NOW()
      WHERE opportunity_doc_entry = ?`,
    [salesUsername, stage, fromUser || null, oppId],
  );
  if (!upd.affectedRows) return { ok: false, status: 404, message: 'Lead not found' };

  pushStageToSap(oppId, stage); // mirror stage (fire-and-forget; ownership above is the awaited part)

  safeAdd(notificationQueue, 'lead-handover', {
    recipient: salesUsername,
    type: 'lead_handover',
    title: 'New lead handed to you',
    body: `Lead #${oppId} was handed over to you by ${fromUser || 'telecaller'}.`,
    link: `/leads/${oppId}`,
  }).catch(() => {});

  return { ok: true, sapSynced, sapReason, salesUser };
}
