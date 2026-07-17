import { performHandover } from '../../../utils/salesHandover.js';
import { resolveStateCode } from '../../../utils/indiaStates.js';

const SALES_DB = (process.env.SALES_DB || 'chesaden_aca').replace(/[^a-zA-Z0-9_]/g, '');

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => {
    pool.query(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });

const norm = (s) => String(s ?? '').trim().toLowerCase();
const titleCase = (s) => String(s ?? '').replace(/\b\w/g, (m) => m.toUpperCase());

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
        assignedTo: result.salesUser.name,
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
    const users = await promiseQuery(
      req.db.telecaller,
      `SELECT ss.EmployeeCode AS sales_person_code, ss.id AS sale_staff_id,
              ss.bname AS full_name, ss.sub_role AS role
         FROM \`${SALES_DB}\`.sale_staff ss
        WHERE ss.is_active = 1
          AND ss.sub_role IN ('sale_staff', 'coordinator', 'sale_head')
          AND ss.EmployeeCode REGEXP '^[0-9]+$'
          AND EXISTS (
            SELECT 1 FROM \`${SALES_DB}\`.employee_state_mapping esm
             WHERE esm.salespersoncode = ss.EmployeeCode
          )
        ORDER BY ss.bname`,
    );

    const oppId = Number(req.query.oppId);
    let leadStateCode = '';
    let leadCity = '';
    if (Number.isInteger(oppId)) {
      const [lead] = await promiseQuery(
        req.db.telecaller,
        'SELECT state, city FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1',
        [oppId],
      );
      leadStateCode = resolveStateCode(lead?.state);
      leadCity = norm(lead?.city);
    }

    const codes = users.map((u) => u.sales_person_code).filter((c) => c != null).map(String);
    const territoryByCode = new Map();
    if (codes.length) {
      try {
        const rows = await promiseQuery(
          req.db.telecaller,
          `SELECT salespersoncode, employeeid, state, city
             FROM \`${SALES_DB}\`.employee_state_mapping
            WHERE salespersoncode IN (${codes.map(() => '?').join(',')})`,
          codes,
        );
        for (const r of rows) {
          const key = String(r.salespersoncode);
          if (!territoryByCode.has(key)) territoryByCode.set(key, []);
          territoryByCode.get(key).push(r);
        }
      } catch (err) {
        console.warn('[sales/users] territory lookup failed:', err.message);
      }
    }

    const data = users.map((u) => {
      const rows = territoryByCode.get(String(u.sales_person_code)) || [];
      const states = [...new Set(rows.map((r) => String(r.state || '').trim()).filter(Boolean))];
      const cities = [...new Set(
        rows.flatMap((r) => String(r.city || '').split(',').map((c) => c.trim())).filter(Boolean),
      )];
      const employeeid = rows.map((r) => r.employeeid).find((v) => v != null);

      const territoryLabel = states.length
        ? states.slice(0, 6).join(', ') + (states.length > 6 ? ` +${states.length - 6} more` : '')
        : null;

      let matchTier = 0;
      let matchReason = null;
      let matchLabel = null;
      if (leadStateCode && states.some((s) => resolveStateCode(s) === leadStateCode)) {
        const cityHit = !!leadCity && cities.some((c) => {
          const nc = norm(c);
          return nc && nc !== 'others' && (nc === leadCity || nc.includes(leadCity) || leadCity.includes(nc));
        });
        matchTier = cityHit ? 2 : 1;
        matchReason = cityHit ? 'state_city' : 'state';
        matchLabel = cityHit ? `${leadStateCode} · ${titleCase(leadCity)}` : leadStateCode;
      }

      return {
        username: String(u.sales_person_code),
        full_name: u.full_name,
        role: u.role,
        sales_person_code: Number(u.sales_person_code),
        sap_employee_id: employeeid != null ? Number(employeeid) : u.sale_staff_id,
        territory_label: territoryLabel,
        territory_states: states,
        match_tier: matchTier,
        match_reason: matchReason,
        match_label: matchLabel,
      };
    });

    data.sort((a, b) => (b.match_tier - a.match_tier)
      || String(a.full_name || a.username).localeCompare(String(b.full_name || b.username)));

    res.json({
      success: true,
      data,
      leadLocation: { state: leadStateCode || null, city: leadCity || null },
    });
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
