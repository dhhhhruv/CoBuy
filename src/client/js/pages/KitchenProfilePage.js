// ============================================================================
// File: src/client/js/pages/KitchenProfilePage.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Load, create, update or delete the signed-in owner's kitchen profile.
// ============================================================================

import { api } from '../api/client.js';
import { store } from '../state.js';
import { showToast, showError } from '../components/Toast.js';
import { renderLocationPicker, mountLocationPicker } from '../components/LocationPicker.js';
import { escapeHtml } from '../utils/html.js';

export async function renderKitchenProfilePage() {
  const restaurants = await api.getMyRestaurants();
  const existing = restaurants[0] || null;

  if (existing) {
    store.setLocation(
      existing.location?.latitude ?? store.location.latitude,
      existing.location?.longitude ?? store.location.longitude,
      existing.addressText || store.location.address
    );
  }

  const lat = existing?.location?.latitude ?? store.location.latitude;
  const lng = existing?.location?.longitude ?? store.location.longitude;

  return `
    <div class="container" style="max-width: 680px;">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Cloud Kitchen Profile</h2>
            <p class="card-subtitle">
              ${existing
                ? 'Update your kitchen details and 5 km discovery anchor.'
                : 'Create your kitchen profile before pledging into pools.'}
            </p>
          </div>
          ${existing ? '<span class="badge badge-status-active">PROFILE ACTIVE</span>' : '<span class="badge badge-status-pending">SETUP NEEDED</span>'}
        </div>

        <form id="form-kitchen-profile">
          <div class="form-group">
            <label class="form-label" for="business-phone">Business phone</label>
            <input class="form-control" id="business-phone" type="tel" maxlength="24" value="${escapeHtml(existing?.contactPhone || '')}">
          </div>
          ${existing ? `<p>Verification · ${escapeHtml(existing.verificationStatus || 'PENDING')}</p>` : ''}
          <div class="form-group">
            <label class="form-label" for="business-email">Business email</label>
            <input class="form-control" id="business-email" type="email" maxlength="100" value="${escapeHtml(existing?.contactEmail || '')}">
          </div>
          <div class="form-group">
            <label class="form-label" for="kitchen-name">Kitchen Business Name</label>
            <input type="text" id="kitchen-name" class="form-control" required
                   value="${escapeHtml(existing?.businessName || 'Kitchen ' + (store.user?.username || ''))}">
          </div>

          <div class="form-group">
            <label class="form-label" for="kitchen-address">Physical Kitchen Address</label>
            <input type="text" id="kitchen-address" class="form-control" required
                   value="${escapeHtml(existing?.addressText || store.location.address)}">
          </div>

          <div class="form-group">
            <label class="form-label" for="kitchen-wallet">Wallet Balance (₹)</label>
            <input type="number" step="0.01" min="0" id="kitchen-wallet" class="form-control"
                   value="${existing?.walletBalance ?? '0.00'}">
            <span class="form-help">Stored for reporting only; no payment gateway is connected.</span>
          </div>

          ${renderLocationPicker({
            id: 'kitchen-location',
            lat,
            lng,
            label: 'Where is your kitchen?'
          })}

          <details style="margin-bottom: 1.5rem;">
            <summary style="cursor: pointer; font-size: 0.82rem; color: var(--text-2);">
              Advanced: exact coordinates (auto-filled from the map)
            </summary>
            <div class="form-row" style="margin-top: 0.75rem;">
              <div class="form-group">
                <label class="form-label" for="kitchen-lat">Latitude (WGS 84)</label>
                <input type="number" step="0.000001" id="kitchen-lat" class="form-control" value="${lat}" required>
              </div>
              <div class="form-group">
                <label class="form-label" for="kitchen-lng">Longitude (WGS 84)</label>
                <input type="number" step="0.000001" id="kitchen-lng" class="form-control" value="${lng}" required>
              </div>
            </div>
          </details>

          <div class="form-actions">
            ${existing ? '<button type="button" id="btn-delete-kitchen" class="btn btn-outline">Delete Profile</button>' : '<span></span>'}
            <button type="submit" class="btn btn-primary" id="btn-save-kitchen">
              ${existing ? 'Save Kitchen Changes' : 'Create Kitchen Profile'}
            </button>
          </div>
        </form>
      </div>
    </div>
  `;
}

export function bindKitchenProfileEvents(router) {
  const form = document.getElementById('form-kitchen-profile');
  const submit = document.getElementById('btn-save-kitchen');
  const deleteButton = document.getElementById('btn-delete-kitchen');

  mountLocationPicker({
    id: 'kitchen-location',
    latInputId: 'kitchen-lat',
    lngInputId: 'kitchen-lng',
    addressInputId: 'kitchen-address'
  });

  const originalLabel = submit?.textContent;

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const payload = {
      contactPhone: document.getElementById('business-phone').value.trim() || null,
      contactEmail: document.getElementById('business-email').value.trim() || null,
      businessName: document.getElementById('kitchen-name').value.trim(),
      addressText: document.getElementById('kitchen-address').value.trim(),
      walletBalance: Number(document.getElementById('kitchen-wallet').value || 0),
      latitude: Number(document.getElementById('kitchen-lat').value),
      longitude: Number(document.getElementById('kitchen-lng').value)
    };

    submit.disabled = true;
    submit.textContent = 'Saving...';

    try {
      const current = await api.getMyRestaurants();
      if (current.length > 0) {
        await api.updateRestaurant(current[0].restaurantId, payload);
      } else {
        await api.createRestaurant(payload);
      }
      store.setLocation(payload.latitude, payload.longitude, payload.addressText);
      showToast('Kitchen profile saved.', 'success');
      router.navigate('/pools');
    } catch (error) {
      showError(error);
    } finally {
      submit.disabled = false;
      // Restore whatever the button said on arrival: "Create Kitchen Profile"
      // after a failed creation, not the update label.
      submit.textContent = originalLabel || 'Save Kitchen Changes';
    }
  });

  deleteButton?.addEventListener('click', async () => {
    if (!window.confirm('Delete this kitchen profile? Profiles with micro-orders cannot be deleted.')) return;
    try {
      const current = await api.getMyRestaurants();
      if (current.length === 0) return;
      await api.deleteRestaurant(current[0].restaurantId);
      showToast('Kitchen profile deleted.', 'success');
      router.navigate('/dashboard');
    } catch (error) {
      showError(error);
      deleteButton.disabled = false;
    }
  });
}
