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

// ── SAP Sources (for lead intake source dropdown) ──────────────────
const SOURCES_CACHE_TTL_MS = 10 * 60 * 1000;
let sourcesCache = null; // { fetchedAt, list }

export const listSources = async (req, res) => {
  try {
    if (sourcesCache && Date.now() - sourcesCache.fetchedAt < SOURCES_CACHE_TTL_MS) {
      return res.json({ success: true, data: sourcesCache.list });
    }

    const resp = await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'get',
      url: `${BASE_URL}/SalesOpportunitySourcesSetup?$select=SequenceNo,Description&$orderby=SequenceNo asc`,
      headers: { Prefer: 'odata.maxpagesize=200' },
    });

    const rows = resp.data?.value || [];
    const list = rows
      .filter((r) => r.Description)
      .map((r) => ({ sequenceNo: r.SequenceNo, description: r.Description }));

    sourcesCache = { fetchedAt: Date.now(), list };
    console.log(`[telecaller] cached ${list.length} SAP sources`);
    res.json({ success: true, data: list });
  } catch (err) {
    console.error('[telecaller/sap/sources] error:', err.response?.data || err.message);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch sources from SAP',
      error: err.response?.data || err.message,
    });
  }
};

// ── SAP States (for lead intake state dropdown) ────────────────────
// Ashva's state master (OCST) uses non-standard codes (e.g. Karnataka = 'KT',
// not 'KA') and omits some states entirely. Driving the dropdown off this list
// — and resolving the code from it on create — means a telecaller can only ever
// pick a state SAP will accept, so the -5002 "state not configured" reject for
// BusinessPartner create can't happen. `byName` lets createLead turn the chosen
// state name into its exact SAP code without another round-trip.
const STATES_CACHE_TTL_MS = 10 * 60 * 1000;
let statesCache = null; // { fetchedAt, list, byName }

export const getIndiaStates = async () => {
  if (statesCache && Date.now() - statesCache.fetchedAt < STATES_CACHE_TTL_MS) {
    return statesCache;
  }
  const resp = await sapRequest({
    dbType: TELECALLER_SAP_DB,
    method: 'get',
    url: `${BASE_URL}/States?$filter=Country eq 'IN'&$select=Code,Name`,
    headers: { Prefer: 'odata.maxpagesize=500' },
  });
  const rows = resp.data?.value || [];
  const list = rows
    .filter((r) => r.Code && r.Name)
    .map((r) => ({ code: r.Code, name: r.Name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const byName = Object.fromEntries(list.map((s) => [s.name, s.code]));
  statesCache = { fetchedAt: Date.now(), list, byName };
  console.log(`[telecaller] cached ${list.length} SAP states for Ashva`);
  return statesCache;
};

export const listStates = async (req, res) => {
  try {
    const { list } = await getIndiaStates();
    res.json({ success: true, data: list });
  } catch (err) {
    console.error('[telecaller/sap/states] error:', err.response?.data || err.message);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch states from SAP',
      error: err.response?.data || err.message,
    });
  }
};

// ── SAP Items (for quotation builder) ──────────────────────────────
const ITEMS_CACHE_TTL_MS = 10 * 60 * 1000;
let itemsCache = null; // { fetchedAt, list }

export const listItems = async (req, res) => {
  try {
    if (itemsCache && Date.now() - itemsCache.fetchedAt < ITEMS_CACHE_TTL_MS) {
      const filtered = applyItemSearch(itemsCache.list, req.query.q);
      return res.json({ success: true, data: filtered });
    }

    // Fetch all sellable, valid items from SAP Ashva.
    // ItemPrices[0].Price is the base price list (Price List 1).
    const resp = await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'get',
      url: `${BASE_URL}/Items?$filter=SalesItem eq 'tYES' and Valid eq 'tYES'&$select=ItemCode,ItemName,ItemPrices,QuantityOnStock&$orderby=ItemName asc`,
      headers: { Prefer: 'odata.maxpagesize=1000' },
    });

    const rows = resp.data?.value || [];
    const list = rows.map((item) => {
      // SAP ItemPrices is an array of price-list entries. Index 0 is usually
      // the base price list. If it has a Price > 0 we use it.
      const basePrice = item.ItemPrices?.[0]?.Price || 0;
      return {
        itemCode: item.ItemCode,
        itemName: item.ItemName || item.ItemCode,
        price: basePrice,
        stock: item.QuantityOnStock ?? 0,
      };
    });

    itemsCache = { fetchedAt: Date.now(), list };
    console.log(`[telecaller] cached ${list.length} SAP items for quotation builder`);

    const filtered = applyItemSearch(list, req.query.q);
    res.json({ success: true, data: filtered });
  } catch (err) {
    console.error('[telecaller/sap/items] error:', err.response?.data || err.message);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch items from SAP',
      error: err.response?.data || err.message,
    });
  }
};

function applyItemSearch(items, query) {
  if (!query) return items;
  const q = query.toLowerCase();
  return items.filter(
    (it) => it.itemCode.toLowerCase().includes(q) || it.itemName.toLowerCase().includes(q),
  );
}
