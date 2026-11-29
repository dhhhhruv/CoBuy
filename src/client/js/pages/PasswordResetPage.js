// ============================================================================
// File: src/client/js/pages/PasswordResetPage.js
// Purpose: Forgot-password request and the "choose a new password" screen the
//          emailed link opens. Both are public: a signed-out user is taken here
//          from the sign-in form.
// ============================================================================

import { api } from '../api/client.js';
import { showToast } from '../components/Toast.js';
import { escapeHtml } from '../utils/html.js';

function alertBox(id) {
  return `<div id="${id}" class="form-alert" style="display: none;"></div>`;
}

export function renderForgotPasswordPage() {
  return `
    <div class="container" style="max-width: 480px; padding-top: 3rem;">
      <div class="card" style="padding: 2.25rem;">
        <h1 class="page-title" style="font-size: 1.5rem;">Reset your password</h1>
        <p style="color: var(--text-2); font-size: 0.9rem; margin: 0.5rem 0 1.5rem;">
          Enter the email address on your CoBuy account and we will send you a link to choose a new password.
        </p>

        ${alertBox('reset-alert')}

        <form id="form-forgot-password">
          <div class="form-group">
            <label class="form-label" for="forgot-email">Email Address</label>
            <input type="email" id="forgot-email" class="form-control" placeholder="name@kitchen.com" autocomplete="email" required>
          </div>

          <button type="submit" id="btn-forgot-submit" class="btn btn-primary" style="width: 100%; margin-top: 0.5rem;">
            Send reset link
          </button>
        </form>

        <p class="form-help" style="margin-top: 1.25rem; text-align: center;">
          <a href="#/auth">Back to sign in</a>
        </p>
      </div>
    </div>
  `;
}

export function bindForgotPasswordEvents() {
  const form = document.getElementById('form-forgot-password');
  const alertElement = document.getElementById('reset-alert');
  const button = document.getElementById('btn-forgot-submit');

  function showAlert(html, isError = false) {
    if (!alertElement) return;
    alertElement.style.display = 'block';
    alertElement.className = `form-alert ${isError ? 'form-alert--error' : 'form-alert--success'}`;
    alertElement.innerHTML = html;
  }

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (alertElement) alertElement.style.display = 'none';

    const email = document.getElementById('forgot-email').value.trim();
    button.disabled = true;
    button.textContent = 'Sending...';

    try {
      const data = await api.requestPasswordReset(email);
      let html = escapeHtml(data.message);

      // Development only: the API echoes the link when no email provider is set,
      // so the flow stays usable (and demoable) without an email account.
      // Only an http(s) URL may become an href: a javascript: or data: value
      // would execute in this origin if the API response were ever tampered with.
      const rawResetUrl = String(data.devResetUrl || '');
      if (/^https?:\/\//i.test(rawResetUrl)) {
        const href = escapeHtml(rawResetUrl);
        html += `<br><br><span style="font-size: 0.8rem;">No email provider configured, so here is the link directly:</span>
          <br><a href="${href}">Open reset link</a>`;
      }

      showAlert(html);
      form.reset();
    } catch (error) {
      showAlert(escapeHtml(error.message || 'Could not send the reset email.'), true);
    } finally {
      button.disabled = false;
      button.textContent = 'Send reset link';
    }
  });
}

export function renderResetPasswordPage(params, query) {
  const token = (query?.get('token') || '').trim();

  if (!token) {
    return `
      <div class="container" style="max-width: 480px; padding-top: 3rem;">
        <div class="card" style="padding: 2.25rem; text-align: center;">
          <h1 class="page-title" style="font-size: 1.35rem;">This link is incomplete</h1>
          <p style="color: var(--text-2); margin-top: 0.5rem;">
            The password reset link is missing its token. Request a new one and use the link from that email.
          </p>
          <a href="#/forgot-password" class="btn btn-primary" style="margin-top: 1.5rem;">Request a new link</a>
        </div>
      </div>
    `;
  }

  return `
    <div class="container" style="max-width: 480px; padding-top: 3rem;">
      <div class="card" style="padding: 2.25rem;">
        <h1 class="page-title" style="font-size: 1.5rem;">Choose a new password</h1>
        <p style="color: var(--text-2); font-size: 0.9rem; margin: 0.5rem 0 1.5rem;">
          Pick something at least 6 characters long. This link works once and then stops working.
        </p>

        ${alertBox('reset-alert')}

        <form id="form-reset-password">
          <div class="form-group">
            <label class="form-label" for="reset-password">New password</label>
            <input type="password" id="reset-password" class="form-control" placeholder="At least 6 characters" minlength="6" autocomplete="new-password" required>
          </div>

          <div class="form-group">
            <label class="form-label" for="reset-password-confirm">Confirm new password</label>
            <input type="password" id="reset-password-confirm" class="form-control" placeholder="Repeat the password" minlength="6" autocomplete="new-password" required>
          </div>

          <button type="submit" id="btn-reset-submit" class="btn btn-primary" style="width: 100%; margin-top: 0.5rem;">
            Save new password
          </button>
        </form>

        <p class="form-help" style="margin-top: 1.25rem; text-align: center;">
          <a href="#/forgot-password">Request a new link</a>
        </p>
      </div>
    </div>
  `;
}

export function bindResetPasswordEvents(router, query) {
  const form = document.getElementById('form-reset-password');
  const alertElement = document.getElementById('reset-alert');
  const button = document.getElementById('btn-reset-submit');
  const token = (query?.get('token') || '').trim();

  function showAlert(message, isError = true) {
    if (!alertElement) return;
    alertElement.style.display = 'block';
    alertElement.className = `form-alert ${isError ? 'form-alert--error' : 'form-alert--success'}`;
    alertElement.textContent = message;
  }

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (alertElement) alertElement.style.display = 'none';

    const password = document.getElementById('reset-password').value;
    const confirmation = document.getElementById('reset-password-confirm').value;

    if (password !== confirmation) {
      showAlert('The two passwords do not match.');
      return;
    }

    button.disabled = true;
    button.textContent = 'Saving...';

    try {
      await api.confirmPasswordReset(token, password);
      showToast('Password updated. Sign in with your new password.', 'success');
      router.navigate('/auth');
    } catch (error) {
      showAlert(error.message || 'Could not reset the password.');
      button.disabled = false;
      button.textContent = 'Save new password';
    }
  });
}
