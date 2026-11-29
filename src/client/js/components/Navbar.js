// ============================================================================
// File: src/client/js/components/Navbar.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Role-aware navigation, account dropdown (details + logout) and theme switch.
// ============================================================================

import { store } from '../state.js';
import { api } from '../api/client.js';
import { showToast } from './Toast.js';
import { escapeHtml } from '../utils/html.js';

const ROLE_LABELS = {
  restaurant_owner: 'Cloud Kitchen',
  supplier: 'Supplier'
};

const ROLE_BADGES = {
  restaurant_owner: 'badge-role-kitchen',
  supplier: 'badge-role-supplier'
};

const NAV_LINKS = {
  restaurant_owner: [
    { href: '/dashboard', label: 'Dashboard' },
    { href: '/pools', label: 'Discover Pools' },
    { href: '/compare', label: 'Compare Prices' },
    { href: '/orders', label: 'My Orders' },
    { href: '/profile/kitchen', label: 'Kitchen Profile' }
  ],
  supplier: [
    { href: '/supplier/dashboard', label: 'Dashboard' },
    { href: '/supplier/catalogue', label: 'Catalogue' },
    { href: '/supplier/pools/new', label: 'Create Pool' },
    { href: '/supplier/profile', label: 'Supplier Profile' }
  ]
};

function displayName(user) {
  return escapeHtml(user?.username || user?.name || user?.email || 'Account');
}

function initial(user) {
  const name = String(user?.username || user?.email || '?').trim();
  return escapeHtml((name.charAt(0) || '?').toUpperCase());
}

function currentRoute() {
  return (window.location.hash || '#/').replace('#', '') || '/';
}

function themeLabel() {
  return document.documentElement.dataset.theme === 'dark' ? 'Light mode' : 'Dark mode';
}

/**
 * The dropdown is rebuilt on every store change, so it is addressed by id at
 * event time rather than captured once: a captured node would be the detached
 * copy from a previous render.
 */
function accountParts() {
  const root = document.getElementById('nav-account');
  if (!root) return null;
  return {
    menu: root.querySelector('#account-menu'),
    trigger: root.querySelector('#btn-account-menu')
  };
}

function setMenuOpen(open) {
  const parts = accountParts();
  if (!parts || !parts.menu || !parts.trigger) return;
  parts.menu.hidden = !open;
  parts.trigger.setAttribute('aria-expanded', String(open));
}

export function closeAccountMenu() {
  setMenuOpen(false);
}

let documentListenersBound = false;

function bindDocumentListeners() {
  if (documentListenersBound) return;
  documentListenersBound = true;

  document.addEventListener('click', (event) => {
    const root = document.getElementById('nav-account');
    const parts = accountParts();
    if (!root || !parts || !parts.menu || parts.menu.hidden) return;
    if (!root.contains(event.target)) setMenuOpen(false);
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') setMenuOpen(false);
  });

  // Navigating inside the app (including link clicks in the menu) closes it.
  window.addEventListener('hashchange', () => setMenuOpen(false));
}

export function renderNavbar() {
  const { user, role } = store;
  const route = currentRoute();
  const isActive = (prefix) => route === prefix || route.startsWith(`${prefix}/`);

  const links = !user
    ? ''
    : (NAV_LINKS[role] || [])
        .map(({ href, label }) => `
          <a href="#${href}" class="nav-link${isActive(href) ? ' active' : ''}">${label}</a>
        `)
        .join('');

  const otherRoles = (user?.roles || []).filter((candidate) => candidate !== role);
  const switchRole = otherRoles.length > 0
    ? `<button type="button" id="btn-switch-role" class="account-menu-item" role="menuitem"
               data-role="${otherRoles[0]}">Switch to ${ROLE_LABELS[otherRoles[0]] || otherRoles[0]}</button>`
    : '';

  const identity = user
    ? `<div class="nav-account" id="nav-account">
         <button type="button" id="btn-account-menu" class="nav-account-trigger"
                 aria-haspopup="true" aria-expanded="false" aria-controls="account-menu"
                 aria-label="Account menu for ${displayName(user)}">
           <span class="nav-avatar" aria-hidden="true">${initial(user)}</span>
           <span class="nav-account-name">${displayName(user)}</span>
           <span class="nav-caret" aria-hidden="true">▾</span>
         </button>

         <div class="account-menu" id="account-menu" role="menu" hidden>
           <div class="account-menu-identity">
             <strong class="account-menu-name">${displayName(user)}</strong>
             <span class="account-menu-email">${escapeHtml(user.email || '')}</span>
             <span class="badge ${ROLE_BADGES[role] || 'badge'}">${ROLE_LABELS[role] || role || ''}</span>
           </div>

           <a href="#/account" class="account-menu-item" role="menuitem">Account details</a>
           ${switchRole}
           <div class="account-menu-sep" role="none"></div>
           <button type="button" id="btn-logout" class="account-menu-item account-menu-item--danger" role="menuitem">
             Sign out
           </button>
         </div>
       </div>`
    : `<a href="#/auth" class="btn btn-primary btn-sm">Sign In / Register</a>`;

  return `
    <header class="navbar">
      <div class="container navbar-inner">
        <a href="#/" class="brand">
          <span class="brand-badge">C</span>
          CoBuy
        </a>

        <nav class="nav-links">
          ${links}
        </nav>

        <div class="nav-actions">
          <button type="button" id="btn-theme" class="btn btn-outline btn-sm"
                  title="Toggle colour theme" aria-label="Toggle colour theme">
            <span class="theme-label">${themeLabel()}</span>
          </button>
          ${identity}
        </div>
      </div>
    </header>
  `;
}

export function bindNavbarEvents(router) {
  bindDocumentListeners();

  document.getElementById('btn-theme')?.addEventListener('click', (event) => {
    const root = document.documentElement;
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    root.dataset.theme = next;
    const label = event.currentTarget.querySelector('.theme-label');
    if (label) label.textContent = themeLabel();
    try {
      localStorage.setItem('cobuy-theme', next);
    } catch (e) {
      /* private mode — theme simply won't persist */
    }
  });

  document.getElementById('btn-account-menu')?.addEventListener('click', (event) => {
    event.stopPropagation();
    const parts = accountParts();
    if (!parts || !parts.menu) return;
    setMenuOpen(parts.menu.hidden);
  });

  document.getElementById('btn-switch-role')?.addEventListener('click', (event) => {
    const nextRole = event.currentTarget.getAttribute('data-role');
    closeAccountMenu();
    store.switchRole(nextRole);
    router.navigate(nextRole === 'supplier' ? '/supplier/dashboard' : '/dashboard');
  });

  document.getElementById('btn-logout')?.addEventListener('click', async () => {
    closeAccountMenu();
    try {
      await api.logout();
    } catch (error) {
      // The server session may already be gone (expired token); still clear locally.
      console.warn('[Navbar] Logout request failed:', error.message);
    }
    store.setUser(null);
    showToast('Signed out.');
    // If we are already on /auth the hash does not change, so re-render directly.
    if (window.location.hash === '#/auth') router.handleRoute();
    else router.navigate('/auth');
  });
}
