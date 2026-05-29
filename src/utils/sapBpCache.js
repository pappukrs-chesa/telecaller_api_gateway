// SAP BusinessPartner lookup with NodeCache.
//
// Fetches CardName, Phone1, EmailAddress, City from the Ashva SAP instance
// and caches results for 30 minutes per CardCode to avoid repeated round-trips
// on every lead-detail page load.
//
// Returns null (never throws) — callers fall back to MySQL values on failure.

import NodeCache from 'node-cache';
import { sapRequest } from './SapLogin.js';
import { TELECALLER_SAP_DB } from '../config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;

// Separate cache instance for BP data, 30 min TTL
const bpCache = new NodeCache({ stdTTL: 1800, checkperiod: 300 });

/**
 * Fetch a single BusinessPartner from SAP (cached 30 min).
 *
 * @param {string} cardCode — SAP BusinessPartner CardCode (e.g. "C93000042")
 * @returns {{ cardName, phone, phone2, email, city } | null}
 */
export async function getBpFromSap(cardCode) {
  if (!cardCode || !BASE_URL) return null;

  const cacheKey = `bp:${cardCode}`;
  const cached = bpCache.get(cacheKey);
  if (cached !== undefined) return cached;

  try {
    const resp = await sapRequest({
      dbType: TELECALLER_SAP_DB,
      method: 'get',
      url: `${BASE_URL}/BusinessPartners('${cardCode}')?$select=CardName,Phone1,Phone2,EmailAddress,City`,
      timeout: 10000,
    });

    const d = resp.data || {};
    const result = {
      cardName: d.CardName || null,
      phone:    d.Phone1   || null,
      phone2:   d.Phone2   || null,
      email:    d.EmailAddress || null,
      city:     d.City     || null,
    };

    bpCache.set(cacheKey, result);
    return result;
  } catch (err) {
    // Log quietly — this is enrichment, not critical path
    console.warn(`[sap-bp] Fetch failed for ${cardCode}:`,
      err.response?.data?.error?.message?.value || err.message);
    // Cache null briefly (2 min) to avoid hammering SAP on every request
    bpCache.set(cacheKey, null, 120);
    return null;
  }
}

/**
 * Batch-fetch multiple BusinessPartners in parallel.
 * Deduplicates cardCodes and returns a Map<cardCode, BpData|null>.
 *
 * @param {string[]} cardCodes
 * @returns {Promise<Map<string, object|null>>}
 */
export async function getBpBatch(cardCodes) {
  const unique = [...new Set(cardCodes.filter(Boolean))];
  const results = await Promise.all(unique.map(cc => getBpFromSap(cc)));
  const map = new Map();
  unique.forEach((cc, i) => map.set(cc, results[i]));
  return map;
}
