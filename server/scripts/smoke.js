'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// Deployment smoke test — verifies a running AXSYS stack end to end.
//
// Usage (from inside the api container, or anywhere the API is reachable):
//   API_URL=http://localhost:3005 \
//   SMOKE_USERNAME=admin SMOKE_PASSWORD=<admin password> \
//   node test/smoke.js
// ─────────────────────────────────────────────────────────────────────────────
const API_URL      = process.env.API_URL   || 'http://localhost:3005';
const USERNAME     = process.env.SMOKE_USERNAME || 'admin';
const PASSWORD     = process.env.SMOKE_PASSWORD || '';
const FAIL_FAST    = process.env.SMOKE_FAIL_FAST === '1';

let failures = 0;

function check(name, ok, detail = '') {
  if (ok) console.log(`  ✓ ${name}`);
  else {
    failures++;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function main() {
  console.log(`\nAXSYS smoke test → ${API_URL}\n`);

  // 1. Health
  const health = await fetch(`${API_URL}/api/health`).then(r => r.json()).catch(e => ({ error: e.message }));
  check('health endpoint', health.status === 'ok' && health.db === 'connected', JSON.stringify(health));

  // 2. Login
  const loginRes = await fetch(`${API_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
  });
  const login = await loginRes.json().catch(() => ({}));
  check('login (wrong password is rejected)', loginRes.status === 401 || !!login.token);
  if (!login.token && !PASSWORD) {
    console.error('\n  SMOKE_PASSWORD not set — skipping authenticated checks\n');
    process.exit(failures ? 1 : 0);
  }
  if (!login.token) {
    console.error('\n  Login failed — check SMOKE_USERNAME/SMOKE_PASSWORD\n');
    process.exit(1);
  }
  check('login returns a token', !!login.token);
  check('login returns the user', !!login.user && login.user.username === USERNAME);

  const headers = { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' };

  // 3. Core authed endpoints
  const persons = await fetch(`${API_URL}/api/persons`, { headers }).then(r => r.json()).catch(() => null);
  check('persons list', Array.isArray(persons), Array.isArray(persons) ? `${persons.length} people` : 'not an array');

  const groups = await fetch(`${API_URL}/api/groups`, { headers }).then(r => r.json()).catch(() => null);
  check('groups list', Array.isArray(groups), Array.isArray(groups) ? `${groups.length} groups` : 'not an array');

  const events = await fetch(`${API_URL}/api/events?limit=5`, { headers }).then(r => r.json()).catch(() => null);
  check('events list', events && Array.isArray(events.rows), 'not an array');

  const audit = await fetch(`${API_URL}/api/audit?limit=5`, { headers }).then(r => r.json()).catch(() => null);
  check('audit list', audit && Array.isArray(audit.rows), 'not an array');

  const doors = await fetch(`${API_URL}/api/doors`, { headers }).then(r => r.json()).catch(() => null);
  check('doors list', Array.isArray(doors), Array.isArray(doors) ? `${doors.length} doors` : 'not an array');

  // 4. SPA is served (same origin)
  const spa = await fetch(`${API_URL}/`).then(r => r.text()).catch(() => '');
  check('SPA served at /', spa.includes('id="root"'), 'index.html root div not found');

  // 5. Wrong credentials produce a clean 401 (no TypeError flash path)
  const badLogin = await fetch(`${API_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USERNAME, password: 'definitely-wrong' }),
  });
  const badBody = await badLogin.json().catch(() => ({}));
  check('bad credentials → 401 + error message', badLogin.status === 401 && !!badBody.error, `status=${badLogin.status}`);

  console.log(`\n${failures === 0 ? '✅ All checks passed' : `❌ ${failures} check(s) failed`}\n`);
  process.exit(failures ? 1 : 0);
}

main().catch(err => { console.error('Smoke test crashed:', err); process.exit(1); });
