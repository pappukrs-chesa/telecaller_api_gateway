import { sapRequest } from './SapLogin.js';
import { TELECALLER_SAP_DB } from '../config/apiConfigSetup.js';
import { pushStageToSap } from './sapStageSync.js';
import { notificationQueue, safeAdd } from '../queues/index.js';

const BASE_URL = process.env.BASE_URL;
const SALES_DB = (process.env.SALES_DB || 'chesaden_aca').replace(/[^a-zA-Z0-9_]/g, '');
const SALES_ROLES = ['sale_staff', 'coordinator', 'sale_head'];

const q = (db, sql, params = []) =>
  new Promise((resolve, reject) => db.query(sql, params, (e, r) => (e ? reject(e) : resolve(r))));

export async function performHandover(db, { oppId, salesUsername, fromUser, stage = 'sales_handover' }) {
  if (!salesUsername) return { ok: false, status: 422, message: 'salesUsername is required' };

  const [salesUser] = await q(
    db,
    `SELECT ss.EmployeeCode AS sales_person_code,
            COALESCE(MAX(esm.employeeid), ss.id) AS sap_employee_id,
            ss.bname AS name, ss.sub_role AS role
       FROM \`${SALES_DB}\`.sale_staff ss
       LEFT JOIN \`${SALES_DB}\`.employee_state_mapping esm ON esm.salespersoncode = ss.EmployeeCode
      WHERE ss.EmployeeCode = ? AND ss.is_active = 1
      GROUP BY ss.EmployeeCode, ss.id, ss.bname, ss.sub_role LIMIT 1`,
    [salesUsername],
  );
  if (!salesUser) return { ok: false, status: 404, message: `Sales employee (code ${salesUsername}) not found` };
  if (!SALES_ROLES.includes(salesUser.role)) {
    return { ok: false, status: 422, message: `Employee '${salesUser.name}' is not a sales role (got '${salesUser.role}')` };
  }
  if (!salesUser.sales_person_code || !salesUser.sap_employee_id) {
    return { ok: false, status: 422, message: `Sales employee '${salesUser.name}' has no SAP SalesPersonCode/EmployeeID — cannot route the opportunity` };
  }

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
    [salesUser.name, stage, fromUser || null, oppId],
  );
  if (!upd.affectedRows) return { ok: false, status: 404, message: 'Lead not found' };

  pushStageToSap(oppId, stage);

  safeAdd(notificationQueue, 'lead-handover', {
    recipient: salesUser.name,
    type: 'lead_handover',
    title: 'New lead handed to you',
    body: `Lead #${oppId} was handed over to you by ${fromUser || 'telecaller'}.`,
    link: `/leads/${oppId}`,
  }).catch(() => {});

  return { ok: true, sapSynced, sapReason, salesUser };
}
