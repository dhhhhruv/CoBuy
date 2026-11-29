// ============================================================================
// File: src/auth/mailer.js
// Purpose: Outbound transactional email for password resets.
//
// Viva Note: the API talks to an email provider over plain HTTPS (Resend's REST
// API) rather than an SMTP socket. No extra npm dependency is needed, and hosts
// that block outbound SMTP - Render's free tier does - still work.
//
// If RESEND_API_KEY is unset the mailer does not fail the request: it reports
// that nothing was delivered so the caller can log the link in development.
// ============================================================================

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
const DEFAULT_FROM = 'CoBuy <onboarding@resend.dev>';
const DEFAULT_PORT = 5055;

function isConfigured() {
  return Boolean((process.env.RESEND_API_KEY || '').trim());
}

/**
 * Public origin used to build links that land in a user's inbox.
 * A reset link must point at the deployed site, never at localhost, so it is
 * read from APP_BASE_URL and falls back to the local port for development.
 */
function getAppBaseUrl() {
  const configured = (process.env.APP_BASE_URL || '').trim();
  // PORT=0 means "let the OS choose a port" (the test suites use it), which
  // would produce an unusable localhost:0 link, so it falls back to the default.
  const configuredPort = (process.env.PORT || '').trim();
  const port = configuredPort && configuredPort !== '0' ? configuredPort : DEFAULT_PORT;
  const base = configured || `http://localhost:${port}`;
  return base.replace(/\/+$/, '');
}

function buildPasswordResetEmail({ username, resetUrl }) {
  const name = username || 'there';
  const minutes = Number(process.env.PASSWORD_RESET_TTL_MINUTES || 30);

  return {
    subject: 'Reset your CoBuy password',
    text: [
      `Hi ${name},`,
      '',
      'We received a request to reset the password for your CoBuy account.',
      `Open this link to choose a new password (valid for ${minutes} minutes):`,
      resetUrl,
      '',
      'If you did not ask for this, ignore this email - your password stays unchanged.',
      '',
      'CoBuy'
    ].join('\n'),
    html: `
      <div style="font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; line-height: 1.6; color: #1f2937; max-width: 520px;">
        <h2 style="margin: 0 0 1rem; font-size: 1.25rem;">Reset your CoBuy password</h2>
        <p>Hi ${name},</p>
        <p>We received a request to reset the password for your CoBuy account.</p>
        <p style="margin: 1.5rem 0;">
          <a href="${resetUrl}" style="background: #16a34a; color: #ffffff; padding: 0.75rem 1.25rem; border-radius: 8px; text-decoration: none; font-weight: 700; display: inline-block;">
            Choose a new password
          </a>
        </p>
        <p style="font-size: 0.85rem; color: #6b7280;">
          This link is valid for ${minutes} minutes and can be used once. If you did not ask for this,
          ignore this email - your password stays unchanged.
        </p>
      </div>
    `
  };
}

/**
 * Sends one email through Resend. Never throws for "no provider configured";
 * that is reported as { delivered: false, reason: 'EMAIL_NOT_CONFIGURED' } so
 * development and the demo can still be used without an email account.
 */
async function sendEmail({ to, subject, text, html }) {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  if (!apiKey) {
    return { delivered: false, reason: 'EMAIL_NOT_CONFIGURED' };
  }

  let response;
  try {
    response = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: (process.env.MAIL_FROM || '').trim() || DEFAULT_FROM,
        to: [to],
        subject,
        text,
        html
      })
    });
  } catch (error) {
    const err = new Error('Could not reach the email provider. Try again shortly.');
    err.code = 'EMAIL_SEND_FAILED';
    throw err;
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    const err = new Error(`Email provider rejected the message (HTTP ${response.status}).`);
    err.code = 'EMAIL_SEND_FAILED';
    err.detail = detail.slice(0, 300);
    throw err;
  }

  return { delivered: true };
}

async function sendPasswordResetEmail({ to, username, resetUrl }) {
  const { subject, text, html } = buildPasswordResetEmail({ username, resetUrl });
  return sendEmail({ to, subject, text, html });
}

module.exports = {
  isConfigured,
  getAppBaseUrl,
  buildPasswordResetEmail,
  sendEmail,
  sendPasswordResetEmail
};
