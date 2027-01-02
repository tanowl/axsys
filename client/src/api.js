// AXSYS API client
// Centralises all fetch calls so the frontend never hardcodes data.

// API base path. Vite's BASE_URL carries the configured `base` (e.g. '/axsys/'
// when the app is served under a subpath), so the API always resolves on the
// same origin as the SPA. In development the Vite proxy forwards it to Express.
export const BASE = `${import.meta.env.BASE_URL}api`;

// ── Auth token ────────────────────────────────────────────────
let _token = localStorage.getItem('axsys_token') || null;

export function setToken(t) {
  _token = t;
  if (t) localStorage.setItem('axsys_token', t);
  else   localStorage.removeItem('axsys_token');
}

export function getToken() { return _token; }

function headers() {
  const h = { 'Content-Type': 'application/json' };
  if (_token) h['Authorization'] = `Bearer ${_token}`;
  return h;
}

async function request(method, path, body) {
  const opts = { method, headers: headers() };
  if (body !== undefined) opts.body = JSON.stringify(body);

  const res = await fetch(`${BASE}${path}`, opts);

  // Token expired — but never for the login endpoint: a 401 there means
  // invalid credentials, not an expired session, even if a stale token
  // happens to be sitting in localStorage. Any other 401 clears the session
  // (token AND cached user) and returns to the login screen. The user record
  // must go too, otherwise AppGate re-renders the app shell and every API
  // call 401s again — an endless reload loop.
  if (res.status === 401 && path !== '/auth/login') {
    setToken(null);
    localStorage.removeItem('axsys_user');
    window.location.reload();
    return;
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  // Changing your own password or two-step login signs out your other devices and
  // hands this browser a fresh token.
  if (data && data.session_token) setToken(data.session_token);
  return data;
}

const get  = (path)        => request('GET',    path);
const post = (path, body)  => request('POST',   path, body);
const put  = (path, body)  => request('PUT',    path, body);
const del  = (path)        => request('DELETE', path);

// Download an authenticated server-generated file (CSV template / export).
// The normal `request()` assumes JSON; these endpoints send text/csv, so fetch
// the bytes, make a blob, and click a temporary <a> to save it.
async function download(path, fallbackName) {
  const res = await fetch(`${BASE}${path}`, { headers: headers() });
  if (res.status === 401) {
    setToken(null);
    localStorage.removeItem('axsys_user');
    window.location.reload();
    return;
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fallbackName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// ── Auth ──────────────────────────────────────────────────────
export const auth = {
  login:          (username, password)      => post('/auth/login', { username, password }),
  logout:         ()                        => post('/auth/logout'),
  forgotPassword: (identifier)              => post('/auth/forgot-password', { identifier }),
  resetPassword:  (token, password)         => post('/auth/reset-password', { token, password }),
  loginMfa:       (mfa_token, code)         => post('/auth/login/mfa', { mfa_token, code }),
};

// ── Two-step login (authenticator app) ────────────────────────
// setup_token: only while finishing a sign-in on a site that requires two-step login.
export const twoFactor = {
  status:      ()                   => get('/auth/2fa'),
  setup:       (setup_token)        => post('/auth/2fa/setup', setup_token ? { setup_token } : {}),
  enable:      (code, setup_token)  => post('/auth/2fa/enable', setup_token ? { code, setup_token } : { code }),
  backupCodes: (code)               => post('/auth/2fa/backup-codes', { code }),
  disable:     (code)               => post('/auth/2fa/disable', { code }),
};

// ── Persons ───────────────────────────────────────────────────
export const persons = {
  list:          ()              => get('/persons'),
  get:           (id)            => get(`/persons/${id}`),
  create:        (data)          => post('/persons', data),
  update:        (id, data)      => put(`/persons/${id}`, data),
  delete:        (id)            => del(`/persons/${id}`),

  addToken:      (id, data)      => post(`/persons/${id}/tokens`, data),
  updateToken:   (id, tid, data) => put(`/persons/${id}/tokens/${tid}`, data),
  replaceCard:   (id, tid, number) => post(`/persons/${id}/tokens/${tid}/replace-card`, { number }),
  deleteToken:   (id, tid)       => del(`/persons/${id}/tokens/${tid}`),

  addAccess:     (id, data)      => post(`/persons/${id}/access`, data),
  deleteAccess:  (id, rid)       => del(`/persons/${id}/access/${rid}`),

  // Bulk import / export (CSV)
  template:      ()              => download('/persons/template', 'personnel-template.csv'),
  export:        ()              => download('/persons/export', 'personnel-export.csv'),
  exportZk:      ()              => download('/persons/export?format=zk', 'personnel-zk-export.csv'),
  importCsv:     (csv, opts = {}) => post('/persons/import', { csv, ...opts }),

  clearPreview:  ()              => get('/persons/clear/preview'),
  clearAll:      (confirm)       => post('/persons/clear', { confirm }),

  // Next uid for a department prefix (e.g. EX1-032) for the New-person form.
  nextUid:       (deptId)        => get(`/persons/next-uid?dept_id=${encodeURIComponent(deptId)}`),
};

// ── Schedules ─────────────────────────────────────────────────
export const schedules = {
  list:   ()          => get('/schedules'),
  create: (data)      => post('/schedules', data),
  update: (id, data)  => put(`/schedules/${id}`, data),
  delete: (id)        => del(`/schedules/${id}`),
};

// ── Devices ───────────────────────────────────────────────────
export const devices = {
  list:   ()          => get('/devices'),
  types:  ()          => get('/devices/types'),
  create: (data)      => post('/devices', data),
  update: (id, data)  => put(`/devices/${id}`, data),
  delete: (id, confirmName) => del(`/devices/${id}?confirm=${encodeURIComponent(confirmName || '')}`),
  deletePreview: (id) => get(`/devices/${id}/delete-preview`),
  clear:  (id)        => post(`/devices/${id}/clear`, {}),
  replace:(id, data)  => post(`/devices/${id}/replace`, data),          // starts a job: { job }
  replaceJob: (job)   => get(`/devices/replace-jobs/${job}`),
  check:  (id)        => get(`/devices/${id}/check`),
  alerts: ()          => get('/devices/alerts'),
  syncCheck: (id)     => post(`/devices/${id}/sync/check`, {}),
  syncPlan:  (id, pins) => get(`/devices/${id}/sync/plan${pins && pins.length ? '?pins=' + encodeURIComponent(pins.join(',')) : ''}`),
  syncApply: (id, pins) => post(`/devices/${id}/sync/apply`, { confirm: true, pins: pins || [] }),
  syncMap:   ()       => get('/devices/sync-map'),
  syncMapSave: (map)  => put('/devices/sync-map', { map }),
  syncAuto:  (id, enabled) => put(`/devices/${id}/sync/auto`, { enabled }),
  syncLog:   (id)     => get(`/devices/${id}/sync/log`),
};

// ── Board setup (find a controller, set its address) ──────────
export const boardSetup = {
  status:    ()             => get('/board-setup/status'),
  find:      ()             => post('/board-setup/find', {}),
  identify:  (ip, password) => post('/board-setup/identify', { ip, password }),
  address:   (data)         => post('/board-setup/address', data),
  back:      (ip, mac)      => post('/board-setup/back', { ip, mac }),
  assign:    (data)         => post('/board-setup/assign', data),
  connected: (ip)           => post('/board-setup/connected', { ip }),
};

// ── Doors ─────────────────────────────────────────────────────
export const doors = {
  list:   ()          => get('/doors'),
  create: (data)      => post('/doors', data),
  update: (id, data)  => put(`/doors/${id}`, data),
  delete: (id)        => del(`/doors/${id}`),
  // Remote open a door relay for `seconds`, or the door's own unlock time when omitted.
  unlock: (id, seconds) => post(`/doors/${id}/unlock`, { seconds }),
  // Set a door's keep-open state on the board.
  //   open=false → secure; open=true, tz omitted/1 → continuous (24/7);
  //   open=true, tz=scheduleId → intraday window (reverts outside it).
  setMode:(id, open, tz) => post(`/doors/${id}/mode`, { open, tz }),
  // Read a door's keep-open state back from the board ({keep_open, tz}, null if unreachable).
  getMode:(id)        => get(`/doors/${id}/mode`),
};

// ── Readers ───────────────────────────────────────────────────
export const readers = {
  list:   ()          => get('/readers'),
  create: (data)      => post('/readers', data),
  update: (id, data)  => put(`/readers/${id}`, data),
  delete: (id)        => del(`/readers/${id}`),
};

// ── Departments ───────────────────────────────────────────────
export const departments = {
  list:   ()        => get('/departments'),
  // Accepts a name string (legacy) or a { name, prefix, zk_number } object.
  create: (data)    => post('/departments', typeof data === 'string' ? { name: data } : data),
  update: (id, data)=> put(`/departments/${id}`, data),
  delete: (id)      => del(`/departments/${id}`),
};

// ── Access Groups ─────────────────────────────────────────────
export const groups = {
  list:          ()            => get('/groups'),
  get:           (id)          => get(`/groups/${id}`),
  create:        (data)        => post('/groups', data),
  update:        (id, data)    => put(`/groups/${id}`, data),
  delete:        (id)          => del(`/groups/${id}`),
  forPerson:     (personId)    => get(`/groups/person/${personId}`),
  members:       (id)          => get(`/groups/${id}/persons`),
  addPersons:    (id, personIds)=> post(`/groups/${id}/persons`, { person_ids: personIds }),
  removePerson:  (id, personId)=> del(`/groups/${id}/persons/${personId}`),
};

// ── Events ────────────────────────────────────────────────────
export const events = {
  /**
   * @param {{ limit?, offset?, type?, door_id?, person_id?, unknown?, alarm?, from?, to? }} params
   */
  list: (params = {}) => {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== '')
    ).toString();
    return get(`/events${qs ? '?' + qs : ''}`);
  },
};

// ── Audit log ─────────────────────────────────────────────────
export const auditLog = {
  list: (params = {}) => {
    const qs = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined && v !== '')
    ).toString();
    return get(`/audit${qs ? '?' + qs : ''}`);
  },
};

// ── Enrolment ─────────────────────────────────────────────────
export const enrol = {
  readers: ()           => get('/enrol/readers'),
  start:   (reader_id)  => post('/enrol/start', { reader_id }),
  poll:    (readerId)   => get(`/enrol/poll/${readerId}`),
};

// ── System users ──────────────────────────────────────────────
export const sysUsers = {
  list:           ()              => get('/users'),
  create:         (data)          => post('/users', data),
  update:         (id, data)      => put(`/users/${id}`, data),
  changePassword: (id, password)  => put(`/users/${id}/password`, { password }),
  delete:         (id)            => del(`/users/${id}`),
  reset2fa:       (id)            => post(`/users/${id}/2fa/reset`, {}),
};

// ── Settings (Wiegand formats + app parameters) ───────────────
export const backup = {
  status:   ()           => get('/backup'),
  run:      ()           => post('/backup/run', {}),
  saveSchedule: (data)   => put('/backup/schedule', data),
  download: (kind, name) => download(`/backup/download/${kind}/${name}`, name),
};

export const settings = {
  /** @returns {{ formats: [], parameters: {} }} */
  all:            ()              => get('/settings'),
  createFormat:   (data)          => post('/settings/formats', data),
  updateFormat:   (id, data)      => put(`/settings/formats/${id}`, data),
  deleteFormat:   (id)            => del(`/settings/formats/${id}`),
  /** Body is a map, e.g. { duplicate_card_policy: 'reject' } */
  updateParams:   (map)           => put('/settings/parameters', map),
};

// ── Health ────────────────────────────────────────────────────
// ── Phone credentials (BLE door reader, docs/BLE-READER.md) ───
export const mobile = {
  config:     ()               => get('/mobile/config'),
  nextNumber: ()               => get('/mobile/next-number'),
  token:      (tid)            => get(`/mobile/tokens/${tid}`),
  // base_url: where this app is open, so the QR code points at the same address
  enrolCode:  (tid, base_url)  => post(`/mobile/tokens/${tid}/enrol-code`, { base_url }),
  // a different phone: new card number (the old phone stops working) and a code for the new one
  move:       (tid, base_url)  => post(`/mobile/tokens/${tid}/move`, { base_url }),
};

export const health = () => get('/health');
