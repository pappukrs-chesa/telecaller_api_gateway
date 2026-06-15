// Phase 6 — telecaller → sales handover.
//
//   POST /api/telecaller/leads/:id/handover   { salesUsername }
//   GET  /api/telecaller/sales/pipeline
//
// The missing Track-1 → Track-2 link: when a qualified lead is handed to sales,
// assign its SAP SalesOpportunity to a real salesperson by SalesPersonCode (the
// key the live sales dashboard, D:\sales-final, reads from), record the handover
// locally, and notify the salesperson.
import { sapRequest } from '../../../utils/SapLogin.js';
import { TELECALLER_SAP_DB } from '../../../config/apiConfigSetup.js';
import { pushStageToSap } from '../../../utils/sapStageSync.js';
import { notificationQueue, safeAdd } from '../../../queues/index.js';

const BASE_URL = process.env.BASE_URL;
const SALES_ROLES = ['sale_staff', 'coordinator', 'sale_head'];

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

// POST /leads/:id/handover  { salesUsername }
export const handoverToSales = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  const { salesUsername } = req.body || {};
  if (!salesUsername) {
    return res.status(422).json({ success: false, message: 'salesUsername is required' });
  }

  try {
    const [lead] = await promiseQuery(
      req.db.telecaller,
      'SELECT opportunity_doc_entry, stage FROM lead_extensions WHERE opportunity_doc_entry = ?',
      [oppId],
    );
    if (!lead) return res.status(404).json({ success: false, message: 'Lead not found' });

    // Resolve the target salesperson + their SAP codes.
    const [salesUser] = await promiseQuery(
      req.db.telecaller,
      'SELECT username, role, sap_employee_id, sales_person_code FROM login WHERE username = ? AND active = 1',
      [salesUsername],
    );
    if (!salesUser) {
      return res.status(404).json({ success: false, message: `Sales user '${salesUsername}' not found` });
    }
    if (!SALES_ROLES.includes(salesUser.role)) {
      return res.status(422).json({
        success: false,
        message: `User '${salesUsername}' is not a sales role (got '${salesUser.role}') — must be one of: ${SALES_ROLES.join(', ')}`,
      });
    }
    if (!salesUser.sales_person_code || !salesUser.sap_employee_id) {
      return res.status(422).json({
        success: false,
        message: `Sales user '${salesUsername}' has no linked SAP SalesPersonCode — cannot route the opportunity`,
      });
    }

    // Reassign the SAP opportunity to the salesperson so it lands in their SAP
    // pipeline (and the live sales dashboard, which keys off SalesPerson).
    let sapSynced = true;
    try {
      await sapRequest({
        dbType: TELECALLER_SAP_DB,
        method: 'patch',
        url: `${BASE_URL}/SalesOpportunities(${oppId})`,
        data: {
          DataOwnershipfield: salesUser.sap_employee_id,
          SalesPerson: salesUser.sales_person_code,
        },
      });
    } catch (sapErr) {
      sapSynced = false;
      console.warn('[handover] SAP SalesPerson assign failed:', sapErr.response?.data?.error?.message?.value || sapErr.message);
    }

    // Flip local ownership + stage (lead_extensions.assigned_to is the telecaller
    // mirror; Track 2 reads it after handoff).
    await promiseQuery(
      req.db.telecaller,
      `UPDATE lead_extensions
         SET assigned_to = ?, stage = 'sales_handover', handoff_from = ?, handed_off_at = NOW()
       WHERE opportunity_doc_entry = ?`,
      [salesUsername, req.user?.username || 'unknown', oppId],
    );

    pushStageToSap(oppId, 'sales_handover');

    safeAdd(notificationQueue, 'lead-handover', {
      recipient: salesUsername,
      type: 'lead_handover',
      title: 'New lead handed to you',
      body: `Lead #${oppId} was handed over to you by ${req.user?.username || 'telecaller'}.`,
      link: `/leads/${oppId}`,
    }).catch(() => {});

    res.json({
      success: true,
      message: sapSynced ? 'Lead handed over to sales' : 'Lead handed over (local) — SAP assignment failed, retry later',
      data: {
        opportunityDocEntry: oppId,
        assignedTo: salesUsername,
        salesPersonCode: salesUser.sales_person_code,
        sapEmployeeId: salesUser.sap_employee_id,
        sapSynced,
      },
    });
  } catch (err) {
    console.error('handoverToSales error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /sales/users — active sales-role logins, for the handover picker. The
// handover endpoint takes a `salesUsername`, so the UI needs the list of valid
// targets (with their SAP SalesPersonCode so we can flag any that can't route).
export const listSalesUsers = async (req, res) => {
  try {
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT username, full_name, role, sales_person_code, sap_employee_id
         FROM login
        WHERE active = 1 AND role IN ('sale_staff', 'coordinator', 'sale_head')
        ORDER BY full_name, username`,
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /sales/pipeline — leads handed to sales. sale_staff sees its own; a
// coordinator / sale_head / manager / admin sees the whole handed-over pipeline.
export const getSalesPipeline = async (req, res) => {
  try {
    const role = req.user?.role;
    const seesAll = ['coordinator', 'sale_head', 'manager', 'admin'].includes(role);
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT le.opportunity_doc_entry AS id, le.customer_name, le.equipment_interest AS equipment,
              le.budget_range, le.stage, le.assigned_to, le.handoff_from, le.handed_off_at
         FROM lead_extensions le
        WHERE le.stage = 'sales_handover' ${seesAll ? '' : 'AND le.assigned_to = ?'}
        ORDER BY le.handed_off_at DESC`,
      seesAll ? [] : [req.user?.username || ''],
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
