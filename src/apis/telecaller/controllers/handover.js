import { performHandover } from '../../../utils/salesHandover.js';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

export const handoverToSales = async (req, res) => {
  const oppId = Number(req.params.id);
  if (!Number.isInteger(oppId)) {
    return res.status(400).json({ success: false, message: 'Invalid lead id' });
  }
  const { salesUsername } = req.body || {};

  try {
    const result = await performHandover(req.db.telecaller, {
      oppId, salesUsername, fromUser: req.user?.username, stage: 'sales_handover',
    });
    if (!result.ok) return res.status(result.status).json({ success: false, message: result.message });

    res.json({
      success: true,
      message: result.sapSynced ? 'Lead handed over to sales' : 'Lead handed over (local) — SAP assignment failed, retry later',
      data: {
        opportunityDocEntry: oppId,
        assignedTo: salesUsername,
        salesPersonCode: result.salesUser.sales_person_code,
        sapEmployeeId: result.salesUser.sap_employee_id,
        sapSynced: result.sapSynced,
        ...(result.sapReason ? { sapReason: result.sapReason } : {}),
      },
    });
  } catch (err) {
    console.error('handoverToSales error:', err.message);
    res.status(500).json({ success: false, message: err.message });
  }
};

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

export const getSalesPipeline = async (req, res) => {
  try {
    const role = req.user?.role;
    const seesAll = ['coordinator', 'sale_head', 'manager', 'admin'].includes(role);
    const rows = await promiseQuery(
      req.db.telecaller,
      `SELECT le.opportunity_doc_entry AS id, le.customer_name, le.equipment_interest AS equipment,
              le.budget_range, le.stage, le.assigned_to, le.handoff_from, le.handed_off_at
         FROM lead_extensions le
        WHERE le.stage IN ('sales_handover','physical_meeting_scheduled') ${seesAll ? '' : 'AND le.assigned_to = ?'}
        ORDER BY le.handed_off_at DESC`,
      seesAll ? [] : [req.user?.username || ''],
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
