// ============================================================================
// File: src/client/js/pages/SupplierProfilePage.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Load, create, update or delete the signed-in supplier company profile.
// ============================================================================

import { api } from '../api/client.js';
import { store } from '../state.js';
import { showToast, showError } from '../components/Toast.js';
import { renderLocationPicker, mountLocationPicker } from '../components/LocationPicker.js';
import { escapeHtml } from '../utils/html.js';

export async function renderSupplierProfilePage() {
  const existing = await api.getMySupplier();

  return `
    <div class="container" style="max-width: 680px;">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Wholesale Supplier Profile</h2>
            <p class="card-subtitle">
              ${existing
                ? 'Manage company details and the warehouse coordinate used for clusters.'
                : 'Create your company profile before publishing catalogue offers.'}
            </p>
          </div>
          ${existing ? '<span class="badge badge-status-active">COMPANY ACTIVE</span>' : '<span class="badge badge-status-pending">SETUP NEEDED</span>'}
        </div>

        <form id="form-supplier-profile">
          <div class="form-group">
            <label class="form-label" for="business-phone">Business phone</label>
            <input class="form-control" id="business-phone" type="tel" maxlength="24" value="${escapeHtml(existing?.contactPhone || '')}">
          </div>
          ${existing ? `<p>Verification · ${escapeHtml(existing.verificationStatus || 'PENDING')}</p>` : ''}
          <div class="form-group">
            <label class="form-label" for="sup-name">Company Name</label>
            <input type="text" id="sup-name" class="form-control" required
                   value="${escapeHtml(existing?.companyName || 'Supplier ' + (store.user?.username || ''))}">
          </div>

          <div class="form-group">
            <label class="form-label" for="sup-email">Contact / Billing Email</label>
            <input type="email" id="sup-email" class="form-control" required
                   value="${escapeHtml(existing?.contactEmail || store.user?.email || '')}">
          </div>

          <div class="form-group">
            <label class="form-label" for="sup-upi">UPI ID for Collections</label>
            <input type="text" id="sup-upi" class="form-control" placeholder="freshfoods@okicici"
                   value="${escapeHtml(existing?.upiId || '')}">
            <span class="form-help">
              Kitchens pay this VPA once a pool fills up. The app builds the payment link from it,
              then you verify the credit by marking the order paid.
            </span>
          </div>

          ${renderLocationPicker({
            id: 'supplier-location',
            lat: existing?.warehouseLocation?.latitude ?? 12.9600,
            lng: existing?.warehouseLocation?.longitude ?? 77.6300,
            label: 'Where is your warehouse?'
          })}

          <details style="margin-bottom: 1.5rem;">
            <summary style="cursor: pointer; font-size: 0.82rem; color: var(--text-2);">
              Advanced: exact coordinates (auto-filled from the map)
            </summary>
            <div class="form-row" style="margin-top: 0.75rem;">
              <div class="form-group">
                <label class="form-label" for="wh-lat">Warehouse Latitude (WGS 84)</label>
                <input type="number" step="0.000001" id="wh-lat" class="form-control" required
                       value="${existing?.warehouseLocation?.latitude ?? 12.9600}">
              </div>
              <div class="form-group">
                <label class="form-label" for="wh-lng">Warehouse Longitude (WGS 84)</label>
                <input type="number" step="0.000001" id="wh-lng" class="form-control" required
                       value="${existing?.warehouseLocation?.longitude ?? 77.6300}">
              </div>
            </div>
          </details>

          <div class="form-actions">
            ${existing ? '<button type="button" id="btn-delete-supplier" class="btn btn-outline">Delete Company</button>' : '<span></span>'}
            <button type="submit" class="btn btn-primary" id="btn-save-supplier">
              ${existing ? 'Save Company Changes' : 'Create Company Profile'}
            </button>
          </div>
        </form>
      </div>
    </div>
  `;
}

export function bindSupplierProfileEvents(router) {
  const form = document.getElementById('form-supplier-profile');
  const submit = document.getElementById('btn-save-supplier');
  const deleteButton = document.getElementById('btn-delete-supplier');

  mountLocationPicker({
    id: 'supplier-location',
    latInputId: 'wh-lat',
    lngInputId: 'wh-lng'
  });

  const originalLabel = submit?.textContent;

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const payload = {
      contactPhone: document.getElementById('business-phone').value.trim() || null,
      companyName: document.getElementById('sup-name').value.trim(),
      contactEmail: document.getElementById('sup-email').value.trim(),
      upiId: document.getElementById('sup-upi').value.trim() || null,
      latitude: Number(document.getElementById('wh-lat').value),
      longitude: Number(document.getElementById('wh-lng').value)
    };

    submit.disabled = true;
    submit.textContent = 'Saving...';

    try {
      const existing = await api.getMySupplier();
      if (existing) {
        await api.updateSupplier(existing.supplierId, payload);
      } else {
        await api.createSupplier(payload);
      }
      showToast('Supplier company profile saved.', 'success');
      router.navigate('/supplier/dashboard');
    } catch (error) {
      showError(error);
    } finally {
      submit.disabled = false;
      submit.textContent = originalLabel || 'Save Company Changes';
    }
  });

  deleteButton?.addEventListener('click', async () => {
    if (!window.confirm('Delete this company profile? Companies with catalogue offers cannot be deleted.')) return;
    try {
      const existing = await api.getMySupplier();
      if (!existing) return;
      await api.deleteSupplier(existing.supplierId);
      showToast('Supplier company deleted.', 'success');
      router.navigate('/supplier/dashboard');
    } catch (error) {
      showError(error);
      deleteButton.disabled = false;
    }
  });
}
