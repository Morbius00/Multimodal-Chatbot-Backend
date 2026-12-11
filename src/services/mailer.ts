import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../config/env';
import { logger } from '../utils/logger';

let transporter: Transporter | null | undefined;

function getTransporter(): Transporter | null {
  if (transporter !== undefined) return transporter;
  transporter = env.SMTP_HOST
    ? nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_SECURE,
        ...(env.SMTP_USER ? { auth: { user: env.SMTP_USER, pass: env.SMTP_PASS ?? '' } } : {}),
        // Fail fast rather than holding a request open on a dead mail server
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 15_000,
      })
    : null;
  return transporter;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export async function sendPasswordResetEmail(to: string, name: string, link: string): Promise<void> {
  const subject = 'Reset your Axora password';
  const text =
    `Hi ${name},\n\nWe received a request to reset your Axora password. ` +
    `Use this link within 1 hour:\n\n${link}\n\n` +
    `If you didn't ask for this, you can ignore this email; your password won't change.\n`;
  const html =
    `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:auto;line-height:1.5">` +
    `<h2>Reset your password</h2><p>Hi ${escapeHtml(name)},</p>` +
    `<p>We received a request to reset your Axora password. This link works for <b>1 hour</b>.</p>` +
    `<p><a href="${escapeHtml(link)}" style="display:inline-block;padding:10px 18px;background:#111;color:#fff;border-radius:8px;text-decoration:none">Choose a new password</a></p>` +
    `<p style="color:#666;font-size:13px">If the button doesn't work, paste this into your browser:<br>${escapeHtml(link)}</p>` +
    `<p style="color:#666;font-size:13px">If you didn't request this, ignore this email; your password won't change.</p></div>`;

  const t = getTransporter();
  if (!t) {
    if (env.NODE_ENV === 'production') {
      logger.error('Password reset requested but SMTP is not configured (set SMTP_HOST/SMTP_USER/SMTP_PASS)');
    } else {
      // Development convenience: no mail server needed to try the flow.
      logger.warn(`\n📧 SMTP not configured. Password reset link for ${to}:\n   ${link}\n`);
      console.log(`\n📧 Password reset link for ${to}:\n   ${link}\n`);
    }
    return;
  }
  await t.sendMail({ from: env.MAIL_FROM, to, subject, text, html });
  logger.info({ to }, 'Password reset email sent');
}
