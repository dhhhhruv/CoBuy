// ============================================================================
// File: src/client/js/pages/AccountPage.js
// Purpose: The signed-in person's account details: sign-in identity, the
//          business profile behind the current role, and security actions.
// ============================================================================

import { api } from '../api/client.js';
import { store } from '../state.js';
import { showToast, showError } from '../components/Toast.js';
import { escapeHtml } from '../utils/html.js';

const ROLE_LABELS = {
  restaurant_owner: 'Cloud Kitchen',
  admin: 'Reviewer',
  supplier: 'Supplier'
};

const ROLE_BADGES = {
  restaurant_owner: 'badge-role-kitchen',
  supplier: 'badge-role-supplier'
};

const money = (value) => Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function row(label, value) {
  return `
    <div class="account-row">
      <span class="account-row-label">${label}</span>
      <span class="account-row-value">${value}</span>
    </div>
  `;
}

function coords(location) {
  if (!location) return '<span style="color: var(--text-2);">Not set</span>';
  return `${Number(location.latitude).toFixed(5)}, ${Number(location.longitude).toFixed(5)}`;
}

function businessSection(role, business) {
  const isSupplier = role === 'supplier';
  const editHref = isSupplier ? '#/supplier/profile' : '#/profile/kitchen';

  if (!business) {
    return `
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">${isSupplier ? 'Supplier company' : 'Kitchen profile'}</h2>
            <p class="card-subtitle">No profile yet for this role.</p>
          </div>
          <span class="badge badge-status-pending">SETUP NEEDED</span>
        </div>
        <p style="font-size: 0.875rem; color: var(--text-2);">
          ${isSupplier
            ? 'A company profile is required before you can publish catalogue offers or launch buying pools.'
            : 'A kitchen profile with GPS coordinates is required before you can pledge into a buying pool.'}
        </p>
        <div>
          <a href="${editHref}" class="btn btn-primary btn-sm">
            ${isSupplier ? 'Create Company Profile' : 'Create Kitchen Profile'}
          </a>
        </div>
      </div>
    `;
  }

  const rows = isSupplier
    ? [
        row('Company name', escapeHtml(business.companyName)),
        row('Contact email', escapeHtml(business.contactEmail)),
        row('Collection UPI', business.upiId ? escapeHtml(business.upiId) : '<span style="color: var(--text-2);">Not set</span>'),
        row('Warehouse', coords(business.warehouseLocation))
      ]
    : [
        row('Business name', escapeHtml(business.businessName)),
        row('Address', business.addressText
          ? escapeHtml(business.addressText)
          : '<span style="color: var(--text-2);">Not set</span>'),
        row('Delivery anchor', coords(business.location)),
        row('Wallet balance', `₹${money(business.walletBalance)}`)
      ];

  return `
    <div class="card">
      <div class="card-header">
        <div>
          <h2 class="card-title">${isSupplier ? 'Supplier company' : 'Kitchen profile'}</h2>
          <p class="card-subtitle">
            The business the ${isSupplier ? 'pools and offers' : 'pledges'} on this account belong to.
          </p>
        </div>
        <span class="badge badge-status-active">ACTIVE</span>
      </div>

      <div class="account-rows">${rows.join('')}</div>

      <div>
        <a href="${editHref}" class="btn btn-outline btn-sm">
          ${isSupplier ? 'Edit Company Profile' : 'Edit Kitchen Profile'}
        </a>
      </div>
    </div>
  `;
}

export async function renderAccountPage() {
  const user = await api.getMe();
  store.setUser(user);

  const roles = Array.isArray(user.roles) ? user.roles : [];
  const reviews = roles.includes('admin') ? await api.request('/api/reviews') : null;
  const role = store.role;
  const isSupplier = role === 'supplier';

  let business = null;
  try {
    business = isSupplier ? await api.getMySupplier() : (await api.getMyRestaurants())[0] || null;
  } catch (error) {
    // A profile is optional; the account itself still renders without one.
    console.warn('[Account] Could not load business profile:', error.message);
  }

  return `
    <div class="container" style="max-width: 760px;">
      <div style="margin-bottom: 1.5rem;">
        <h1 class="page-title">Account details</h1>
        ${reviews ? `<section><h2>Business verification</h2>
          ${reviews.businesses.map(b => `<form class="business-review" data-kind="${b.kind}" data-id="${escapeHtml(b.id)}"
            data-expected="${escapeHtml(b.version)}">
            <p><strong>${escapeHtml(b.name)}</strong> · ${b.kind} · ${escapeHtml(b.status)}</p>
            <p>${escapeHtml([b.email, b.phone, b.payee].filter(Boolean).join(' · '))}</p>
            <label>Decision <select name="decision"><option>VERIFIED</option><option>SUSPENDED</option><option>PENDING</option></select></label>
            <label>Review note <input name="note" maxlength="400" placeholder="Independent check performed" required></label>
            <button class="btn btn-outline">Save review</button></form>`).join('')}
          <h3>Order reports</h3>${reviews.reports.map(r => `<p>Order ${escapeHtml(r.orderId)} · Supplier ${escapeHtml(r.supplierId)} · ${escapeHtml(r.reason)}</p>`).join('') || 'No reports'}
          </section>` : ''}
      </div>

      <div class="card" style="margin-bottom: 1.5rem;">
        <div class="card-header">
          <div>
            <h2 class="card-title">Sign-in</h2>
            <p class="card-subtitle">Credentials and roles attached to your login.</p>
          </div>
          <span class="badge ${ROLE_BADGES[role] || 'badge'}">${ROLE_LABELS[role] || escapeHtml(role || '')}</span>
        </div>

        <div class="account-rows">
          ${row('Username', escapeHtml(user.username || '—'))}
          ${row('Email', escapeHtml(user.email || '—'))}
          ${row('Roles', roles.length > 0
            ? roles.map((name) => `<span class="badge ${ROLE_BADGES[name] || 'badge'}">${ROLE_LABELS[name] || escapeHtml(name)}</span>`).join(' ')
            : '—')}
          ${row('Account ID', `<code style="font-size: 0.78rem;">${escapeHtml(user.userId || '—')}</code>`)}
        </div>
      </div>

      <div style="margin-bottom: 1.5rem;">
        ${businessSection(role, business)}
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Security &amp; data</h2>
            <p class="card-subtitle">Password help and the public policies for this account.</p>
          </div>
        </div>

        <p style="font-size: 0.875rem; color: var(--text-2);">
          We never show or export your password. Choose a new one through an emailed single-use link,
          which also signs out every other device.
        </p>

        <div style="display: flex; gap: 0.75rem; flex-wrap: wrap;">
          <button type="button" id="btn-account-reset" class="btn btn-outline btn-sm">
            Email me a password reset link
          </button>
          <a href="#/account-deletion" class="btn btn-outline btn-sm">Delete my account</a>
        </div>

        <div style="display: flex; gap: 1.25rem; flex-wrap: wrap; font-size: 0.82rem;">
          <a href="#/privacy" style="color: var(--text-2);">Privacy Policy</a>
          <a href="#/terms" style="color: var(--text-2);">Terms of Service</a>
        </div>
      </div>
    </div>
  `;
}

export function bindAccountPageEvents() {
  document.querySelectorAll('.business-review').forEach(form => form.addEventListener('submit', async event => {
    event.preventDefault();
    const values = new FormData(form);
    try {
      await api.request(`/api/reviews/${form.dataset.kind}/${form.dataset.id}`, {
        method: 'POST', body: { decision: values.get('decision'), note: values.get('note'), expected: form.dataset.expected }
      });
      window.location.reload();
    } catch (error) { showError(error); }
  }));
  const button = document.getElementById('btn-account-reset');

  button?.addEventListener('click', async () => {
    const email = store.user?.email;
    if (!email) {
      showToast('This account has no email address on file.', 'error');
      return;
    }

    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Sending…';

    try {
      const data = await api.requestPasswordReset(email);
      showToast(data?.message || 'If an account exists for that address, a reset link is on its way.', 'success');
    } catch (error) {
      showError(error);
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  });
}
