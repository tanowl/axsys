'use strict';
// Offline alert for every controller (ZKTeco boards and MQTT devices alike).
// A device that has been offline longer than OFFLINE_ALERT_MINUTES (default 10) is "down": the app shows it in the title bar,
// and, when ALERT_EMAIL is set and SMTP is configured, one email goes out for the outage and one when it comes back.
const { query, execute } = require('../db');

const minutes = () => Math.max(1, Number(process.env.OFFLINE_ALERT_MINUTES) || 10);

// Devices that have been offline for longer than the threshold.
async function longOffline() {
  await execute("UPDATE devices SET status_since = UTC_TIMESTAMP() WHERE status = 'offline' AND status_since IS NULL");
  return query(
    `SELECT id, name, ip, TIMESTAMPDIFF(MINUTE, status_since, UTC_TIMESTAMP()) AS minutes
       FROM devices WHERE status = 'offline' AND status_since <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? MINUTE)
      ORDER BY status_since`, [minutes()]);
}

async function tick() {
  const down = await longOffline();
  const to = (process.env.ALERT_EMAIL || '').trim();
  const known = new Map((await query('SELECT device_id FROM device_alerts')).map(r => [Number(r.device_id), true]));
  for (const d of down) {
    if (known.has(Number(d.id))) continue;
    await execute('INSERT IGNORE INTO device_alerts (device_id, alerted_at) VALUES (?, UTC_TIMESTAMP())', [d.id]);
    console.warn(`[Alert] ${d.name} (${d.ip}) has been offline for ${d.minutes} min`);
    if (to) await require('../mailer').sendMail({ to, subject: `AXSYS: ${d.name} is offline`,
      text: `${d.name} (${d.ip}) has been offline for ${d.minutes} minutes.\nAXSYS will carry on and bring it up to date when it comes back.` }).catch(e => console.error('[Alert] mail failed:', e.message));
  }
  const downIds = new Set(down.map(d => Number(d.id)));
  for (const id of known.keys()) {
    if (downIds.has(id)) continue;
    const r = await query('SELECT name, ip, status FROM devices WHERE id = ?', [id]);
    if (r.length && r[0].status === 'offline') continue;   // offline, but not for long enough to count: leave as is
    await execute('DELETE FROM device_alerts WHERE device_id = ?', [id]);
    if (r.length) {
      console.log(`[Alert] ${r[0].name} is back online`);
      if (to) await require('../mailer').sendMail({ to, subject: `AXSYS: ${r[0].name} is back online`, text: `${r[0].name} (${r[0].ip}) is online again.` }).catch(() => {});
    }
  }
}

let started = false;
function start() {
  if (started || process.env.NODE_ENV === 'test') return;
  started = true;
  setTimeout(() => tick().catch(e => console.error('[Alert]', e.message)), 60000);
  setInterval(() => tick().catch(e => console.error('[Alert]', e.message)), 60000).unref();
  console.log(`[Alert] offline alert after ${minutes()} min${process.env.ALERT_EMAIL ? ', email to ' + process.env.ALERT_EMAIL : ' (screen only; set ALERT_EMAIL for email)'}`);
}

module.exports = { longOffline, start };
