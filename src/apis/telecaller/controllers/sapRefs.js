// SAP reference data endpoints for the telecaller dashboard.
//
// These wrap SAP B1 setup tables so the frontend doesn't need a session,
// doesn't have to know about Ashva's quirks, and gets a clean JSON list.
//
// Currently exposes:
//   GET /api/telecaller/sap/employees  — active sales employees on Ashva.
//
// All lookups are cached in-process for 10 minutes. Restart the gateway (or
// wait for the cache to expire) after the SAP admin activates / deactivates
// an employee.

import { sapRequest } from '../../../utils/SapLogin.js';
import { TELECALLER_SAP_DB } from '../../../config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;

const EMPLOYEE_CACHE_TTL_MS = 10 * 60 * 1000;
let employeeCache = null; // { fetchedAt, list, byId }

/**
 * Pulls all employees from SAP, filters to active ones with a
 * SalesPersonCode, and returns a compact list. `byId` lets the lead
 * controller resolve an EmployeeID → SalesPersonCode on lead create
 * without another SAP round-trip.
 */
export const getActiveSalesEmployees = async () => {
  if (employeeCache && Date.now() - employeeCache.fetchedAt < EMPLOYEE_CACHE_TTL_MS) {
    return employeeCache;
  }
  const resp = await sapRequest({
    dbType: TELECALLER_SAP_DB,
    method: 'get',
    // `Active eq 'tYES'` — SAP B1 uses 'tYES'/'tNO' enum strings for booleans.
    // Filter both: not terminated AND has a SalesPersonCode (-1 means "no").
    url: `${BASE_URL}/EmployeesInfo?$filter=Active eq 'tYES' and SalesPersonCode ne -1&$select=EmployeeID,FirstName,LastName,SalesPersonCode,JobTitle,Department,OfficePhone`,
    headers: { Prefer: 'odata.maxpagesize=600' },
  });
  const rows = resp.data?.value || [];
  const list = rows.map((e) => ({
    employeeId: e.EmployeeID,
    salesPersonCode: e.SalesPersonCode,
    name: [e.FirstName, e.LastName].filter(Boolean).join(' ').trim() || `Employee ${e.EmployeeID}`,
    jobTitle: e.JobTitle || null,
    department: e.Department || null,
  }));
  const byId = Object.fromEntries(list.map((e) => [e.employeeId, e]));
  employeeCache = { fetchedAt: Date.now(), list, byId };
  console.log(`[telecaller] cached ${list.length} active sales employees from Ashva`);
  return employeeCache;
};

export const listEmployees = async (req, res) => {
  try {
    const { list } = await getActiveSalesEmployees();
    res.json({ success: true, data: list });
  } catch (err) {
    console.error('[telecaller/sap/employees] error:', err.response?.data || err.message);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch employees from SAP',
      error: err.response?.data || err.message,
    });
  }
};
