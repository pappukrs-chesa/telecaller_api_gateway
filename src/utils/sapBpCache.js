import NodeCache from 'node-cache';
import { sapRequest } from './SapLogin.js';
import { TELECALLER_SAP_DB } from '../config/apiConfigSetup.js';

const BASE_URL = process.env.BASE_URL;

const bpCache = new NodeCache({ stdTTL: 1800, checkperiod: 300 });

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

    console.warn(`[sap-bp] Fetch failed for ${cardCode}:`,
      err.response?.data?.error?.message?.value || err.message);

    bpCache.set(cacheKey, null, 120);
    return null;
  }
}

export async function getBpBatch(cardCodes) {
  const unique = [...new Set(cardCodes.filter(Boolean))];
  const map = new Map();

  const CONCURRENCY = 4;
  for (let i = 0; i < unique.length; i += CONCURRENCY) {
    const chunk = unique.slice(i, i + CONCURRENCY);
    const results = await Promise.all(chunk.map(cc => getBpFromSap(cc)));
    chunk.forEach((cc, j) => map.set(cc, results[j]));
  }
  return map;
}
