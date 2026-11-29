// ============================================================================
// File: src/client/js/pages/AccountDeletionPage.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Public, sign-in-free account deletion page.
//
// Google Play requires a web-reachable deletion route for any app with accounts,
// and it has to work for someone who has already uninstalled the app or lost
// access to their session. So this screen is readable signed out, at both
// #/account-deletion and the real path /account-deletion, and it deletes after
// the person proves ownership with their email and password.
// ============================================================================

import { api } from '../api/client.js';
import { store } from '../state.js';
import { escapeHtml } from '../utils/html.js';

// Same mailbox as the legal pages; replace with a monitored address before the
// Play Store listing.
const CONTACT_EMAIL = 'support@cobuy.in';

function errorPanel(message) {
  return `
    <div class="card" id="deletion-error" style="border-color: var(--chip-text); margin-bottom: 1.25rem;">
      <p style="font-size: 0.875rem; color: var(--chip-text); line-height: 1.55;">${escapeHtml(message)}</p>
    </div>
  `;
}

export function renderAccountDeletionPage() {
  return `
    <div class="container legal-doc" style="max-width: 760px;">
      <a href="#/auth" class="legal-back">&larr; Back to CoBuy</a>
      <h1>Delete your CoBuy account</h1>
      <p class="legal-updated">Works without the app installed and without being signed in.</p>

      <p class="legal-intro">
        This page deletes the CoBuy account for a cloud kitchen or a supplier. It is the
        same deletion you get from inside the app — there is nothing extra to install or
        email us for.
      </p>

      <section class="legal-section">
        <h2>What deletion removes</h2>
        <ul>
          <li>Your login: email address, username and password are erased, and the account can never be signed into again.</li>
          <li>Every active session on every device, and any unused password-reset links.</li>
          <li>Your business profile as a person: kitchen business name and address text, or supplier company name, contact email and UPI id.</li>
          <li>Your role assignments, so the account no longer acts as a kitchen or a supplier.</li>
        </ul>
      </section>

      <section class="legal-section">
        <h2>What is kept, and why</h2>
        <p>
          Pledges, orders, delivery milestones and payment references stay in the system
          without your identity attached. The other businesses in a pool rely on those
          records for accounting, delivery and disputes, and the UPI reference is the
          supplier's proof of payment. They are no longer linked to a person.
        </p>
      </section>

      <section class="legal-section">
        <h2>Before you delete</h2>
        <ul>
          <li><strong>Suppliers:</strong> close or cancel your active buying pools. Deletion is refused while a pool is still accepting pledges, so the kitchens that joined are not stranded.</li>
          <li><strong>Kitchens:</strong> settle or cancel any pledge that is still awaiting payment.</li>
        </ul>
        <p>If either is open, the form below tells you exactly what to clear first.</p>
      </section>

      <section class="legal-section">
        <h2>Delete my account</h2>
        <div id="deletion-alert"></div>
        <form id="form-account-deletion" autocomplete="off">
          <div class="form-group">
            <label class="form-label" for="deletion-email">Account email</label>
            <input type="email" id="deletion-email" class="form-control" required
                   placeholder="owner@cloudkitchen.com" autocomplete="email">
          </div>

          <div class="form-group">
            <label class="form-label" for="deletion-password">Password</label>
            <input type="password" id="deletion-password" class="form-control" required
                   placeholder="Your current password" autocomplete="current-password">
            <span class="form-help">Used only to prove the account is yours. It is not stored.</span>
          </div>

          <label style="display: flex; gap: 0.6rem; align-items: flex-start; margin-bottom: 1.25rem; font-size: 0.85rem; color: var(--text-2);">
            <input type="checkbox" id="deletion-confirm" style="margin-top: 0.2rem;" required>
            <span>I understand this is permanent and cannot be undone.</span>
          </label>

          <button type="submit" id="btn-delete-account" class="btn btn-primary" style="width: 100%;">
            Delete my account permanently
          </button>
        </form>
        <p class="form-help" style="margin-top: 0.9rem;">
          Signed in with Google instead of a password? Set a password through
          <a href="#/forgot-password">forgot password</a> first, or write to us and we
          will delete the account for you.
        </p>
      </section>

      <section class="legal-section">
        <h2>Deleting on someone else's behalf</h2>
        <p>
          A business owner can ask us to delete an account created for their business by
          emailing <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a> from the account's
          address. We reply within 30 days and may ask for proof that you control the
          business.
        </p>
      </section>

      <p class="legal-footer-links">
        <a href="#/privacy">Privacy Policy</a>
        <span aria-hidden="true">·</span>
        <a href="#/terms">Terms of Service</a>
      </p>
    </div>
  `;
}

export function bindAccountDeletionEvents() {
  const form = document.getElementById('form-account-deletion');
  const alertBox = document.getElementById('deletion-alert');
  if (!form) return;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();

    const button = document.getElementById('btn-delete-account');
    const email = document.getElementById('deletion-email').value.trim();
    const password = document.getElementById('deletion-password').value;
    const confirmed = document.getElementById('deletion-confirm').checked;

    if (!confirmed) {
      if (alertBox) alertBox.innerHTML = errorPanel('Tick the confirmation box to continue.');
      return;
    }

    button.disabled = true;
    button.textContent = 'Deleting…';
    if (alertBox) alertBox.innerHTML = '';

    try {
      await api.deleteAccount(email, password);

      // The account no longer exists, so any tokens in this browser are dead.
      api.clearTokens();
      store.setUser(null);

      const container = document.getElementById('view-container') || document.body;
      container.innerHTML = `
        <div class="container" style="max-width: 640px; padding-top: 2rem;">
          <div class="card" style="padding: 2.5rem; text-align: center;">
            <h1 style="font-weight: 800; margin-bottom: 0.75rem;">Your account has been deleted</h1>
            <p style="color: var(--text-2); line-height: 1.6;">
              Your login and personal details are gone, and you have been signed out on every device.
              Order records that both sides relied on are kept without your identity.
            </p>
            <p style="color: var(--text-2); line-height: 1.6; margin-top: 0.75rem;">
              You can create a new account at any time — deleting this one does not block it.
            </p>
            <div style="display: flex; gap: 0.75rem; justify-content: center; margin-top: 1.75rem; flex-wrap: wrap;">
              <a href="#/auth" class="btn btn-primary">Back to sign in</a>
              <a href="#/privacy" class="btn btn-outline">Privacy Policy</a>
            </div>
          </div>
        </div>
      `;
    } catch (error) {
      if (alertBox) alertBox.innerHTML = errorPanel(error.message || 'The account could not be deleted.');
      button.disabled = false;
      button.textContent = 'Delete my account permanently';
    }
  });
}
