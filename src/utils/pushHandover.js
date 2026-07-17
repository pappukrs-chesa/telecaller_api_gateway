import axios from 'axios';
import crypto from 'crypto';

const CHESA_API_URL = process.env.CHESA_API_URL;
const HANDOVER_SECRET = process.env.HANDOVER_SHARED_SECRET || '';

const promiseQuery = (pool, sql, params = []) =>
  new Promise((resolve, reject) => pool.query(sql, params, (e, r) => (e ? reject(e) : resolve(r))));

export async function pushHandoverToSales(db, { oppId, meetingAt, location, clinicAddress, salesUser, handedOverBy }) {
  if (!CHESA_API_URL) return { ok: false, skipped: 'CHESA_API_URL not set' };

  const [lead] = await promiseQuery(
    db,
    `SELECT customer_card_code, customer_name, phone, whatsapp_number, city, state,
            equipment_interest, budget_range
       FROM lead_extensions WHERE opportunity_doc_entry = ? LIMIT 1`,
    [oppId],
  ).catch(() => [null]);

  const payload = {
    opportunityDocEntry: oppId,
    cardCode: lead?.customer_card_code || null,
    customerName: lead?.customer_name || null,
    phone: lead?.whatsapp_number || lead?.phone || null,
    city: lead?.city || null,
    state: lead?.state || null,
    clinicAddress: clinicAddress || location || null,
    equipmentInterest: lead?.equipment_interest || null,
    budgetRange: lead?.budget_range || null,
    salesPersonCode: salesUser?.sales_person_code ?? null,
    sapEmployeeId: salesUser?.sap_employee_id ?? null,
    salesPersonName: salesUser?.name || null,
    meetingAt: meetingAt || null,
    meetingLocation: location || null,
    handedOverBy: handedOverBy || null,
    handedOverAt: new Date().toISOString(),
  };

  const body = JSON.stringify(payload);
  const headers = { 'Content-Type': 'application/json' };
  if (HANDOVER_SECRET) {
    headers['X-Signature'] = crypto.createHmac('sha256', HANDOVER_SECRET).update(body).digest('hex');
  }

  try {
    const resp = await axios.post(`${CHESA_API_URL}/crm/handover`, body, { headers, timeout: 8000 });
    return { ok: true, status: resp.status };
  } catch (err) {
    console.warn(`[handover-push] failed for opp ${oppId}:`, err.response?.status || err.message);
    return { ok: false, error: err.response?.data || err.message };
  }
}
