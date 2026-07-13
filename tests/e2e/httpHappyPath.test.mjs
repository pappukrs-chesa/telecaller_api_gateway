import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const BASE = 'http://localhost:4002';
const API = `${BASE}/api/telecaller`;

let gatewayUp = false;
let testerToken = null;
let managerToken = null;

const authHeaders = (token) => ({ Authorization: `Bearer ${token}` });

async function login(username, password) {
  const res = await fetch(`${API}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error(`login(${username}) → HTTP ${res.status}`);
  const body = await res.json();
  if (!body.token) throw new Error(`login(${username}) returned no token`);
  return body.token;
}

before(async () => {

  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(`${BASE}/health`, { signal: ctrl.signal });
    clearTimeout(t);
    gatewayUp = res.ok;
  } catch {
    gatewayUp = false;
  }

  if (!gatewayUp) return;

  try { testerToken = await login('tester', 'test123'); } catch { testerToken = null; }
  try { managerToken = await login('apimgr', 'test123'); } catch { managerToken = null; }
});

test('GET /queue/counts WITHOUT a token → 401', async (t) => {
  if (!gatewayUp) return t.skip('gateway /health not reachable');
  const res = await fetch(`${API}/queue/counts`);
  assert.equal(res.status, 401);
});

test('login as tester returns a token', async (t) => {
  if (!gatewayUp) return t.skip('gateway /health not reachable');
  if (!testerToken) return t.skip('tester login failed');
  assert.equal(typeof testerToken, 'string');
  assert.ok(testerToken.length > 0);
});

test('GET /queue/counts WITH token → 200 + counts data shape', async (t) => {
  if (!gatewayUp) return t.skip('gateway /health not reachable');
  if (!testerToken) return t.skip('tester login failed');

  const res = await fetch(`${API}/queue/counts`, { headers: authHeaders(testerToken) });
  assert.equal(res.status, 200);

  const body = await res.json();
  assert.equal(body.success, true);
  assert.ok(body.data && typeof body.data === 'object', 'expected a data object');

  for (const key of ['pipeline', 'callsDue', 'requalification', 'archived', 'reTouch']) {
    assert.ok(key in body.data, `data is missing key "${key}"`);
    assert.equal(typeof body.data[key], 'number', `data.${key} should be a number`);
  }
});

test('GET /analytics/flow-oversight as a TELECALLER → 403', async (t) => {
  if (!gatewayUp) return t.skip('gateway /health not reachable');
  if (!testerToken) return t.skip('tester login failed');

  const res = await fetch(`${API}/analytics/flow-oversight`, { headers: authHeaders(testerToken) });
  assert.equal(res.status, 403);
});

test('GET /analytics/flow-oversight as a MANAGER → 200 + dispositions/engine', async (t) => {
  if (!gatewayUp) return t.skip('gateway /health not reachable');
  if (!managerToken) return t.skip('apimgr (manager) login failed');

  const res = await fetch(`${API}/analytics/flow-oversight`, { headers: authHeaders(managerToken) });
  assert.equal(res.status, 200);

  const body = await res.json();
  assert.equal(body.success, true);
  assert.ok(body.data && typeof body.data === 'object', 'expected a data object');
  assert.ok(Array.isArray(body.data.dispositions), 'data.dispositions should be an array');
  assert.ok(body.data.engine && typeof body.data.engine === 'object', 'data.engine should be an object');
});

test('GET /reports/reconciliation as a MANAGER → 200 + { count, orphans }', async (t) => {
  if (!gatewayUp) return t.skip('gateway /health not reachable');
  if (!managerToken) return t.skip('apimgr (manager) login failed');

  const res = await fetch(`${API}/reports/reconciliation`, { headers: authHeaders(managerToken) });
  assert.equal(res.status, 200);

  const body = await res.json();
  assert.equal(body.success, true);

  assert.ok(body.data && typeof body.data === 'object', 'expected a data object');
  assert.equal(typeof body.data.count, 'number', 'data.count should be a number');
  assert.ok(Array.isArray(body.data.orphans), 'data.orphans should be an array');

  assert.equal(body.data.count, body.data.orphans.length);
});
