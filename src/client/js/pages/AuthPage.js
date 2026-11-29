// ============================================================================
// File: src/client/js/pages/AuthPage.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Login and registration against the real API.
// ============================================================================

import { api } from '../api/client.js';
import { store } from '../state.js';
import { showToast } from '../components/Toast.js';
import { escapeHtml } from '../utils/html.js';

const GOOGLE_ICON = `
  <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true" style="flex: 0 0 auto;">
    <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.4 0 24 0 14.6 0 6.4 5.4 2.5 13.2l7.9 6.2C12.3 13.4 17.7 9.5 24 9.5z"/>
    <path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.2-.4-4.7H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.7 6c4.5-4.2 7-10.3 7-17.5z"/>
    <path fill="#FBBC05" d="M10.4 28.6c-.5-1.4-.8-2.9-.8-4.6s.3-3.2.8-4.6l-7.9-6.2C.9 16.3 0 20 0 24s.9 7.7 2.5 10.8l7.9-6.2z"/>
    <path fill="#34A853" d="M24 48c6.4 0 11.8-2.1 15.8-5.8l-7.7-6c-2.1 1.4-4.9 2.3-8.1 2.3-6.3 0-11.7-3.9-13.6-9.9l-7.9 6.2C6.4 42.6 14.6 48 24 48z"/>
  </svg>
`;

export function renderAuthPage() {
  if (store.user) {
    const home = store.role === 'supplier' ? '/supplier/dashboard' : '/dashboard';
    return `
      <div class="container" style="max-width: 480px; padding-top: 3rem;">
        <div class="card" style="padding: 2.25rem; text-align: center;">
          <h1 style="font-size: 1.5rem; font-weight: 800; margin-bottom: 0.5rem;">Already signed in</h1>
          <p style="color: var(--text-2);">
            You are signed in as <strong>${escapeHtml(store.user.username || store.user.email)}</strong>.
          </p>
          <div style="display: flex; gap: 0.75rem; justify-content: center; margin-top: 1.5rem;">
            <a href="#${home}" class="btn btn-primary">Continue</a>
            <button type="button" id="btn-switch-account" class="btn btn-outline">Sign out</button>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="container" style="max-width: 500px; padding-top: 2rem;">
      <div class="card" style="padding: 2.25rem;">
        <div style="text-align: center; margin-bottom: 2rem;">
          <h1 class="page-title">
            Welcome to CoBuy
          </h1>
          <p style="color: var(--text-2); font-size: 0.9rem; margin-top: 0.5rem;">
            B2B localized group buying for cloud kitchens & wholesale suppliers
          </p>
        </div>

        <div style="display: flex; border-bottom: 2px solid var(--border); margin-bottom: 1.5rem;">
          <button id="tab-login" class="btn" style="flex: 1; border-radius: 0; border-bottom: 3px solid var(--accent); font-weight: 700; color: var(--accent); background: transparent;">
            Sign In
          </button>
          <button id="tab-register" class="btn" style="flex: 1; border-radius: 0; border-bottom: 3px solid transparent; font-weight: 600; color: var(--text-2); background: transparent;">
            Create Account
          </button>
        </div>

        <div id="auth-alert" class="form-alert" style="display: none;"></div>

        <div style="margin-bottom: 1.5rem;">
          <label class="form-label" for="oauth-role">I am signing in as</label>
          <select id="oauth-role" class="form-control" style="margin-bottom: 0.75rem;">
            <option value="restaurant_owner">Cloud Kitchen — buy pooled stock</option>
            <option value="supplier">Wholesale Supplier — sell &amp; open pools</option>
          </select>

          <button type="button" id="btn-google" class="btn btn-google">
            ${GOOGLE_ICON}
            <span>Continue with Google</span>
          </button>
          <p class="form-help" style="margin-top: 0.5rem; text-align: center;">
            One tap, no password to remember. We only receive your verified name and email.
            Password reset only applies to email accounts; Google accounts are recovered from Google.
          </p>
        </div>

        <div class="auth-divider"><span>or continue with email</span></div>

        <form id="form-login">
          <div class="form-group">
            <label class="form-label" for="login-email">Email Address</label>
            <input type="email" id="login-email" class="form-control" placeholder="name@kitchen.com" autocomplete="email" required>
          </div>

          <div class="form-group">
            <label class="form-label" for="login-password">Password</label>
            <input type="password" id="login-password" class="form-control" placeholder="••••••••" autocomplete="current-password" required>
          </div>

          <p class="form-help" style="text-align: right; margin: -0.25rem 0 0.75rem;">
            <a href="#/forgot-password">Forgot password?</a>
          </p>

          <button type="submit" id="btn-submit-login" class="btn btn-primary" style="width: 100%; margin-top: 0.5rem;">
            Sign In to CoBuy
          </button>
        </form>

        <form id="form-register" style="display: none;">
          <div class="form-group">
            <label class="form-label" for="reg-username">Username</label>
            <input type="text" id="reg-username" class="form-control" placeholder="spicy_bowl_admin" required>
          </div>

          <div class="form-group">
            <label class="form-label" for="reg-email">Email Address</label>
            <input type="email" id="reg-email" class="form-control" placeholder="owner@cloudkitchen.com" required>
          </div>

          <div class="form-group">
            <label class="form-label" for="reg-password">Password</label>
            <input type="password" id="reg-password" class="form-control" placeholder="At least 6 characters" minlength="6" required>
          </div>

          <div class="form-group">
            <label class="form-label">Primary Role</label>
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem;">
              <label style="border: 1px solid var(--border); padding: 0.75rem; border-radius: var(--radius-card); cursor: pointer; display: flex; align-items: center; gap: 0.5rem;">
                <input type="radio" name="role_name" value="restaurant_owner" checked>
                <div>
                  <div style="font-weight: 700; font-size: 0.85rem;">Cloud Kitchen</div>
                  <div style="font-size: 0.7rem; color: var(--text-2);">Pool orders</div>
                </div>
              </label>

              <label style="border: 1px solid var(--border); padding: 0.75rem; border-radius: var(--radius-card); cursor: pointer; display: flex; align-items: center; gap: 0.5rem;">
                <input type="radio" name="role_name" value="supplier">
                <div>
                  <div style="font-weight: 700; font-size: 0.85rem;">Supplier</div>
                  <div style="font-size: 0.7rem; color: var(--text-2);">List bulk offers</div>
                </div>
              </label>
            </div>
          </div>

          <button type="submit" id="btn-submit-reg" class="btn btn-primary" style="width: 100%; margin-top: 0.5rem;">
            Create Account
          </button>
        </form>

        <p class="auth-legal">
          By continuing you agree to our
          <a href="#/terms">Terms of Service</a> and
          <a href="#/privacy">Privacy Policy</a>.
        </p>

      </div>
    </div>
  `;
}

export function bindAuthEvents(router) {
  document.getElementById('btn-switch-account')?.addEventListener('click', async () => {
    try {
      await api.logout();
    } catch (error) {
      // Clear locally even if revoke fails.
    }
    store.setUser(null);
    if (window.location.hash === '#/auth') router.handleRoute();
    else router.navigate('/auth');
  });

  const tabLogin = document.getElementById('tab-login');
  const tabRegister = document.getElementById('tab-register');
  const formLogin = document.getElementById('form-login');
  const formRegister = document.getElementById('form-register');
  const alertBox = document.getElementById('auth-alert');
  const googleButton = document.getElementById('btn-google');

  function showAlert(message, isError = true) {
    if (!alertBox) return;
    alertBox.style.display = 'block';
    alertBox.className = `form-alert ${isError ? 'form-alert--error' : 'form-alert--success'}`;
    alertBox.textContent = message;
  }

  function hideAlert() {
    if (alertBox) alertBox.style.display = 'none';
  }

  function activateTab(tab) {
    const loginActive = tab === 'login';
    tabLogin.style.borderBottomColor = loginActive ? 'var(--accent)' : 'transparent';
    tabLogin.style.color = loginActive ? 'var(--accent)' : 'var(--text-2)';
    tabRegister.style.borderBottomColor = loginActive ? 'transparent' : 'var(--accent)';
    tabRegister.style.color = loginActive ? 'var(--text-2)' : 'var(--accent)';
    formLogin.style.display = loginActive ? 'block' : 'none';
    formRegister.style.display = loginActive ? 'none' : 'block';
    hideAlert();
  }

  tabLogin?.addEventListener('click', () => activateTab('login'));
  tabRegister?.addEventListener('click', () => activateTab('register'));

  // A failed Google sign-in comes back as ?oauthMessage=... on this route.
  const hashQuery = new URLSearchParams((window.location.hash.split('?')[1] || ''));
  if (hashQuery.get('oauthMessage')) {
    showAlert(`${hashQuery.get('oauthMessage')} (${hashQuery.get('oauthError') || 'OAUTH_ERROR'})`);
  }

  googleButton?.addEventListener('click', async () => {
    hideAlert();
    const role = document.getElementById('oauth-role')?.value || 'restaurant_owner';
    const original = googleButton.innerHTML;
    googleButton.disabled = true;
    googleButton.innerHTML = `${GOOGLE_ICON}<span>Redirecting to Google…</span>`;

    try {
      const authorizationUrl = await api.startGoogleOAuth(role);
      window.location.href = authorizationUrl;
    } catch (error) {
      // e.g. OAUTH_NOT_CONFIGURED while the Google client ID is unset.
      showAlert(
        error.code === 'OAUTH_NOT_CONFIGURED'
          ? 'Google sign-in is not configured on this server yet. Set OAUTH_GOOGLE_CLIENT_ID and OAUTH_GOOGLE_CLIENT_SECRET, then restart the API. You can still use email and password.'
          : (error.message || 'Could not start Google sign-in.')
      );
      googleButton.disabled = false;
      googleButton.innerHTML = original;
    }
  });

  async function signIn(email, password) {
    const data = await api.login(email, password);
    store.setUser(data.user, data.token);
    const dest = data.user.roles.includes('supplier') ? '/supplier/dashboard' : '/dashboard';
    router.navigate(dest);
  }

  formLogin?.addEventListener('submit', async (event) => {
    event.preventDefault();
    hideAlert();
    const email = document.getElementById('login-email').value.trim();
    const password = document.getElementById('login-password').value;

    const button = document.getElementById('btn-submit-login');
    button.disabled = true;
    button.textContent = 'Authenticating...';

    try {
      await signIn(email, password);
      showToast('Signed in successfully.', 'success');
    } catch (error) {
      showAlert(error.message || 'Login failed. Check your credentials.');
    } finally {
      button.disabled = false;
      button.textContent = 'Sign In to CoBuy';
    }
  });

  formRegister?.addEventListener('submit', async (event) => {
    event.preventDefault();
    hideAlert();
    const username = document.getElementById('reg-username').value.trim();
    const email = document.getElementById('reg-email').value.trim();
    const password = document.getElementById('reg-password').value;
    const role = document.querySelector('input[name="role_name"]:checked')?.value || 'restaurant_owner';

    const button = document.getElementById('btn-submit-reg');
    button.disabled = true;
    button.textContent = 'Creating account...';

    try {
      await api.register(username, email, password, [role]);
      await signIn(email, password);
      showToast('Account created. Welcome to CoBuy.', 'success');
    } catch (error) {
      showAlert(error.message || 'Registration failed.');
    } finally {
      button.disabled = false;
      button.textContent = 'Create Account';
    }
  });
}
