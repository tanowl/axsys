'use strict';
const router = require('../lib/asyncRouter').asyncRouter();
const fs = require('fs');
const path = require('path');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { audit } = require('../middleware/audit');

const DIR = process.env.BACKUP_DIR || '';
const RE = { daily: /^axsys-\d{8}-\d{6}\.sql\.gz$/, monthly: /^axsys-\d{4}-\d{2}\.sql\.gz$/ };

function list(kind) {
  try {
    return fs.readdirSync(path.join(DIR, kind)).filter(n => RE[kind].test(n)).map(n => {
      const s = fs.statSync(path.join(DIR, kind, n));
      return { name: n, bytes: s.size, modified: s.mtime.toISOString() };
    }).sort((a, b) => b.modified.localeCompare(a.modified));
  } catch (_) { return []; }
}

// Schedule saved from the app lives in <backup dir>/config.env, which the backup container re-reads.
function readConfig() {
  const out = {};
  try { for (const line of fs.readFileSync(path.join(DIR, 'config.env'), 'utf8').split('\n')) { const m = /^(\w+)=(.*)$/.exec(line.trim()); if (m) out[m[1]] = m[2]; } } catch (_) {}
  return out;
}
function currentSchedule() {
  const c = readConfig();
  return {
    time: /^([01]\d|2[0-3]):[0-5]\d$/.test(c.BACKUP_TIME || '') ? c.BACKUP_TIME : (process.env.BACKUP_TIME || '02:30'),
    keepDaily: Number(c.BACKUP_KEEP_DAILY) >= 1 ? Number(c.BACKUP_KEEP_DAILY) : Number(process.env.BACKUP_KEEP_DAILY || 7),
    keepMonthly: Number(c.BACKUP_KEEP_MONTHLY) >= 1 ? Number(c.BACKUP_KEEP_MONTHLY) : Number(process.env.BACKUP_KEEP_MONTHLY || 12),
    timezone: process.env.BACKUP_TZ || 'Australia/Sydney',
    folder: process.env.BACKUP_HOST_DIR || '',
  };
}

router.put('/schedule', requireAuth, requireAdmin, async (req, res) => {
  if (!DIR || !fs.existsSync(DIR)) return res.status(409).json({ error: 'Backups are not enabled on this server' });
  const { time, keepDaily, keepMonthly } = req.body || {};
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(time || ''))) return res.status(400).json({ error: 'Time must look like 02:30 (24 hour)' });
  const kd = Number(keepDaily), km = Number(keepMonthly);
  if (!Number.isInteger(kd) || kd < 1 || kd > 365 || !Number.isInteger(km) || km < 1 || km > 120) return res.status(400).json({ error: 'Keep 1-365 nightly and 1-120 monthly backups' });
  const tmp = path.join(DIR, 'config.env.tmp');
  fs.writeFileSync(tmp, `BACKUP_TIME=${time}\nBACKUP_KEEP_DAILY=${kd}\nBACKUP_KEEP_MONTHLY=${km}\n`);
  fs.renameSync(tmp, path.join(DIR, 'config.env'));
  await audit(req, 'Backup schedule changed', `${time}, keep ${kd} nightly + ${km} monthly`);
  res.json({ ok: true, schedule: currentSchedule() });
});

router.get('/', requireAuth, requireAdmin, (req, res) => {
  const schedule = currentSchedule();
  if (!DIR || !fs.existsSync(DIR)) return res.json({ configured: false, schedule });
  let status = null;
  try { status = JSON.parse(fs.readFileSync(path.join(DIR, 'status.json'), 'utf8')); } catch (_) {}
  res.json({ configured: true, schedule, status, daily: list('daily'), monthly: list('monthly'),
             pending: fs.existsSync(path.join(DIR, '.run-now')) });
});

router.post('/run', requireAuth, requireAdmin, async (req, res) => {
  if (!DIR || !fs.existsSync(DIR)) return res.status(409).json({ error: 'Backups are not enabled on this server' });
  fs.writeFileSync(path.join(DIR, '.run-now'), new Date().toISOString());
  await audit(req, 'Backup requested', 'Manual database backup');
  res.json({ ok: true });
});

router.get('/download/:kind/:name', requireAuth, requireAdmin, async (req, res) => {
  const { kind, name } = req.params;
  if (!RE[kind] || !RE[kind].test(name)) return res.status(400).json({ error: 'Bad file name' });
  const file = path.join(DIR, kind, name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Not found' });
  await audit(req, 'Backup downloaded', name);
  res.download(file, name);
});

module.exports = router;
