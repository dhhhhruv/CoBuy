// ============================================================================
// File: src/client/js/pages/OAuthCallbackPage.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Landing point after Google sign-in. The server redirected here with
//          a single-use handoff code (never tokens); this page exchanges it for
//          the access + refresh pair and sends the person to their dashboard.
// ============================================================================

import { api } from '../api/client.js';
import { store } from '../state.js';

export function renderOAuthCallbackPage() {
  return `
    <div class="container" style="max-width: 480px; padding-top: 4rem; text-align: center;">
      <div class="card" style="padding: 2.5rem;">
        <div class="spinner" style="margin: 0 auto 1.25rem;"></div>
        <h1 style="font-size: 1.35rem; font-weight: 800; margin-bottom: 0.5rem;">Signing you in…</h1>
        <p id="oauth-callback-status" style="color: var(--text-2); font-size: 0.9rem;">
          Completing Google sign-in. This takes a moment.
        </p>
        <p id="oauth-callback-actions" style="margin-top: 1.25rem; display: none;">
          <a href="#/auth" class="btn btn-primary">Back to sign in</a>
        </p>
      </div>
    </div>
  `;
}

export async function bindOAuthCallbackEvents(router, query) {
  const status = document.getElementById('oauth-callback-status');
  const actions = document.getElementById('oauth-callback-actions');
  const handoff = query?.get?.('handoff') || '';

  const fail = (message) => {
    if (status) status.textContent = message;
    if (actions) actions.style.display = 'block';
    document.querySelector('.spinner')?.remove();
  };

  if (!handoff) {
    fail('This sign-in link is missing its verification code. Please start again.');
    return;
  }

  try {
    const data = await api.exchangeOAuthHandoff(handoff);
    store.setUser(data.user, data.token);
    const destination = data.user.roles.includes('supplier') ? '/supplier/dashboard' : '/dashboard';
    router.navigate(destination);
  } catch (error) {
    fail(error.message || 'Google sign-in could not be completed. Please try again.');
  }
}
