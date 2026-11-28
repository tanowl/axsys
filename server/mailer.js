'use strict';
const nodemailer = require('nodemailer');

// ── SMTP configuration (from env) ──────────────────────────────────────────
// SMTP_HOST is the on/off switch: leave it empty to disable email and log
// outgoing messages to the console instead (handy for development/testing).
const FROM = process.env.SMTP_FROM || 'AXSYS <no-reply@axsys.local>';

let transporter = null;

function smtpConfigured() {
  return !!(process.env.SMTP_HOST && process.env.SMTP_HOST.trim());
}

function getTransporter() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT || '587', 10),
      secure: process.env.SMTP_SECURE === 'true',
      auth: process.env.SMTP_USER ? {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      } : undefined,
    });
  }
  return transporter;
}

/**
 * Send an email. When SMTP is not configured the message is logged to the
 * console instead of being sent, so the calling code always sees success.
 */
async function sendMail({ to, subject, text, html }) {
  if (!smtpConfigured()) {
    console.log('[Mail] SMTP not configured — message NOT sent. Enable SMTP_HOST in .env to deliver mail.');
    console.log(`[Mail] To:      ${to}`);
    console.log(`[Mail] Subject: ${subject}`);
    console.log(`[Mail] Body:\n${text}`);
    return { dev: true };
  }
  return getTransporter().sendMail({ from: FROM, to, subject, text, html });
}

/**
 * Compose + send the password reset email for a system user.
 * @param {{username: string, full_name: string, email: string}} user
 * @param {string} link full reset URL (already contains the signed token)
 */
async function sendPasswordReset(user, link) {
  const subject = 'Reset your AXSYS password';
  const text =
    `Hi ${user.full_name},\n\n` +
    `A password reset was requested for the AXSYS account "${user.username}".\n` +
    `Click the link below to choose a new password. The link expires in 1 hour.\n\n` +
    `${link}\n\n` +
    `If you didn't request this, you can safely ignore this email — your password\n` +
    `won't change unless you click the link.\n`;
  const html =
    `<p>Hi ${user.full_name},</p>` +
    `<p>A password reset was requested for the AXSYS account <b>${user.username}</b>.</p>` +
    `<p><a href="${link}">Choose a new password</a> — this link expires in 1 hour.</p>` +
    `<p style="color:#64748b;font-size:12px">If you didn't request this, ignore this email. ` +
    `Your password won't change unless you use the link.</p>`;

  return sendMail({ to: user.email, subject, text, html });
}

module.exports = { sendMail, sendPasswordReset, smtpConfigured };
