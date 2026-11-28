'use strict';
const { execute } = require('../db');

/**
 * Write an entry to the audit_log table.
 */
async function audit(req, action, detail = '') {
  try {
    const user = req.user || {};
    await execute(
      `INSERT INTO audit_log (sys_user_id, username, role, action, detail, ip_address)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        user.id   || null,
        user.username || 'system',
        user.role || 'System',
        action,
        detail,
        req.ip || null,
      ]
    );
  } catch (err) {
    // Never let audit failure break the main request
    console.error('[Audit] Failed to write log:', err.message);
  }
}

module.exports = { audit };
