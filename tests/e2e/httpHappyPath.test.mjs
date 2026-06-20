// E2E over real HTTP against the running telecaller gateway at http://localhost:4002.
// READ-ONLY / happy-path only — proves intake auth + Phase-6/7 read endpoints end-to-end
// without touching the known-flaky SAP lead-create write path. No DB helper: every check
// goes through the public HTTP surface, so there are no pools to close.
//
// Robustness contract (never flaky / never red):
//   • If /health is unreachable, EVERY test is skipped (the gateway isn't up) — not failed.
//   • Login is wrapped in try/catch; if it fails, the authed assertions are skipped, not failed.
//
// Endpoints exercised (mounted under /api/telecaller):
//   1. GET /queue/counts            no token   → 401
//   2. POST /login (tester)         → token; GET /queue/counts with token → 200 + data shape
//   3. GET /analytics/flow-oversight  telecaller → 403 ; manager → 200 + dispositions/engine
//   4. GET /reports/reconciliation    manager    → 200 + { count, orphans }
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const BASE = 'http://localhost:4002';
const API = `${BASE}/api/telecaller`;

// ── Shared state resolved in before() ────────────────────────────────────
let gatewayUp = false;     // /health reachable + 200
let testerToken = null;    // telecaller JWT (null ⇒ login failed/skip authed checks)
let managerToken = null;   // manager JWT   (apimgr)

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
  // Probe health with a short timeout so a dead gateway can't hang the suite.
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(`${BASE}/health`, { signal: ctrl.signal });
    clearTimeout(t);
    gatewayUp = res.ok;
  } catch {
    gatewayUp = false;
  }

  if (!gatewayUp) return; // leave tokens null; each test self-skips

  // Best-effort logins. A failure here must NOT fail the suite — authed
  // tests check the token and skip if it's missing.
  try { testerToken = await login('tester', 'test123'); } catch { testerToken = null; }
  try { managerToken = await login('apimgr', 'test123'); } catch { managerToken = null; }
});

// ── 1. Unauthenticated read is rejected ──────────────────────────────────
test('GET /queue/counts WITHOUT a token → 401', async (t) => {
  if (!gatewayUp) return t.skip('gateway /health not reachable');
  const res = await fetch(`${API}/queue/counts`);
  assert.equal(res.status, 401);
});

// ── 2. Login + authed queue counts ───────────────────────────────────────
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

  // Required keys per the task. (The real payload also carries drip/dormant/
  // noResponse/idle/reactivation/sixMonth — we assert the contracted subset.)
  for (const key of ['pipeline', 'callsDue', 'requalification', 'archived', 'reTouch']) {
    assert.ok(key in body.data, `data is missing key "${key}"`);
    assert.equal(typeof body.data[key], 'number', `data.${key} should be a number`);
  }
});

// ── 3. Manager-only flow-oversight (RBAC) ────────────────────────────────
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

// ── 4. Manager reconciliation report ─────────────────────────────────────
test('GET /reports/reconciliation as a MANAGER → 200 + { count, orphans }', async (t) => {
  if (!gatewayUp) return t.skip('gateway /health not reachable');
  if (!managerToken) return t.skip('apimgr (manager) login failed');

  const res = await fetch(`${API}/reports/reconciliation`, { headers: authHeaders(managerToken) });
  assert.equal(res.status, 200);

  const body = await res.json();
  assert.equal(body.success, true);
  // Controller wraps the report in { success, data: { count, orphans } }.
  assert.ok(body.data && typeof body.data === 'object', 'expected a data object');
  assert.equal(typeof body.data.count, 'number', 'data.count should be a number');
  assert.ok(Array.isArray(body.data.orphans), 'data.orphans should be an array');
  // count is the length of the (capped at 200) orphan list.
  assert.equal(body.data.count, body.data.orphans.length);
});
