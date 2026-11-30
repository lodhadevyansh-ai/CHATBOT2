import { config } from '../config/index.js';

const testSentEmails = [];

/**
 * Send a password reset verification code via email.
 * - In test mode: captures messages in-memory for assertions (no external network call).
 * - In development: logs delivery details to server console (never returned in HTTP responses).
 * - In production: logs a warning until an SMTP/transactional email provider is configured.
 */
export async function sendPasswordResetEmail({ to, username, code, expiresInMinutes = 15 }) {
  const emailPayload = {
    to,
    username,
    subject: 'Password Reset Verification Code',
    code,
    expiresInMinutes,
    sentAt: new Date().toISOString()
  };

  if (config.isTest) {
    testSentEmails.push(emailPayload);
    return { delivered: true, transport: 'test-capture' };
  }

  if (config.isDevelopment) {
    console.info(
      `[Dev Mailer] Password reset code for ${username} (${to}): ${code} (expires in ${expiresInMinutes} min)`
    );
    return { delivered: true, transport: 'dev-console' };
  }

  console.warn(
    `[Mailer Warning] No production email transport configured; password reset email for user "${username}" could not be delivered externally.`
  );
  return { delivered: false, transport: 'unconfigured' };
}

export function getSentEmails() {
  return [...testSentEmails];
}

export function clearSentEmails() {
  testSentEmails.length = 0;
}
