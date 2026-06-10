// Ashva-only SAP session manager. Shape mirrors chesa_api_gateway's SapLogin
// so that when the merge happens this file can be deleted and the existing
// one reused without controller changes.
import axios from 'axios';
import https from 'https';
import NodeCache from 'node-cache';
import dotenv from 'dotenv';

dotenv.config();

const login_url = `${process.env.BASE_URL}/Login`;

const sessionCache = new NodeCache({ stdTTL: 1800, checkperiod: 1400 });

const httpsAgent = new https.Agent({ keepAlive: true, rejectUnauthorized: false });

// Only ashva is provisioned for the telecaller app. The map shape is kept so
// callers can still pass `dbType` and get a clear error if they try anything
// else, matching the main gateway's CheckSession surface.
const DB_CONFIGS = {
  ashva_live: {
    database: 'ASHVA_LIVE',
    username: process.env.SAPUSERNAME || 'manager',
    password: process.env.SAPPASSWORD || 'Ikyam@321',
  },
};

const MAX_LOGIN_RETRIES = 3;
const LOGIN_TIMEOUT_MS = 15000;

const login = async (dbConfig) => {
  const login_data = {
    CompanyDB: dbConfig.database,
    UserName: dbConfig.username,
    Password: dbConfig.password,
  };

  let lastError;
  for (let attempt = 1; attempt <= MAX_LOGIN_RETRIES; attempt++) {
    try {
      const response = await axios.post(login_url, login_data, {
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        httpsAgent,
        timeout: LOGIN_TIMEOUT_MS,
      });
      if (!response.data || !response.data.SessionId) {
        throw new Error('Invalid response from login endpoint');
      }
      return response.data.SessionId;
    } catch (error) {
      lastError = error;
      const isTimeout =
        error.code === 'ETIMEDOUT' ||
        error.code === 'ECONNABORTED' ||
        error.code === 'ECONNRESET';
      // Ashva's SLD intermittently rejects the first login with 401 / -306
      // "Fail to NONE-SSO login from SLD"; a short backoff + retry clears it.
      const sapCode = error.response?.data?.error?.code;
      const isSldFlake =
        error.response?.status === 401 || sapCode === -306 || sapCode === '-306';
      if ((isTimeout || isSldFlake) && attempt < MAX_LOGIN_RETRIES) {
        await new Promise((r) => setTimeout(r, isTimeout ? 1000 : 600));
        continue;
      }
      const msg = error.response
        ? `Status: ${error.response.status}, Data: ${JSON.stringify(error.response.data)}`
        : error.message;
      console.error(`SAP login failed for ${dbConfig.database} (attempt ${attempt}): ${msg}`);
    }
  }
  throw new Error(`SAP Login Failed for ${dbConfig.database}: ${lastError?.message}`);
};

const getSessionId = async (dbType = 'ashva_live', forceRefresh = false) => {
  if (!DB_CONFIGS[dbType]) {
    throw new Error(`Invalid SAP database type for telecaller gateway: ${dbType}`);
  }
  const cacheKey = `session_id_${dbType}`;
  if (!forceRefresh) {
    const cached = sessionCache.get(cacheKey);
    if (cached) return cached;
  }
  const session_id = await login(DB_CONFIGS[dbType]);
  sessionCache.set(cacheKey, session_id);
  return session_id;
};

export const invalidateSession = (dbType = 'ashva_live') => {
  sessionCache.del(`session_id_${dbType}`);
};

// Wrapper around axios that auto-retries once on SAP 301 (session expired).
// All telecaller controllers should call SAP via this helper.
export const sapRequest = async ({
  dbType = 'ashva_live',
  method,
  url,
  data,
  headers = {},
  routeId = '.node3',
  timeout = 30000,
}) => {
  let sessionId = await getSessionId(dbType);

  const makeRequest = (sid) => {
    const config = {
      method,
      url,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Cookie: `B1SESSION=${sid}; ROUTEID=${routeId}`,
        ...headers,
      },
      httpsAgent,
      timeout,
    };
    if (data && ['post', 'patch', 'put'].includes(method.toLowerCase())) {
      config.data = data;
    }
    return axios(config);
  };

  try {
    return await makeRequest(sessionId);
  } catch (error) {
    const sapErrorCode = error.response?.data?.error?.code;
    const httpStatus = error.response?.status;
    if (sapErrorCode === 301 || sapErrorCode === '301' || httpStatus === 401) {
      invalidateSession(dbType);
      sessionId = await getSessionId(dbType, true);
      return await makeRequest(sessionId);
    }
    throw error;
  }
};

export default getSessionId;
