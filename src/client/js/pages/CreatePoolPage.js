// ============================================================================
// File: src/client/js/pages/CreatePoolPage.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Launch a buying pool from one of the supplier's catalogue offers,
//          including a brand-new item created inline.
// ============================================================================

import { api } from '../api/client.js';
import { showToast, showError } from '../components/Toast.js';
import { renderLocationPicker, mountLocationPicker } from '../components/LocationPicker.js';
import { escapeHtml } from '../utils/html.js';

const money = (value) => Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function inlineItemForm() {
  return `
    <div class="card" style="margin-bottom: 1.5rem; background: var(--bg);">
      <div style="display: flex; justify-content: space-between; align-items: center; gap: 1rem; margin-bottom: 1rem;">
        <div>
          <h3 style="font-size: 1rem; font-weight: 700;">Add a new item</h3>
          <p style="font-size: 0.8rem; color: var(--text-2); margin-top: 0.2rem;">
            Defines the base product, publishes your offer, then lets you launch a pool for it.
          </p>
        </div>
        <button type="button" id="btn-toggle-inline" class="btn btn-outline btn-sm">New Item</button>
      </div>

      <form id="form-inline-item" style="display: none;">
        <div class="form-row">
          <div class="form-group">
            <label class="form-label" for="inline-item-name">Product Name</label>
            <input type="text" id="inline-item-name" class="form-control" placeholder="e.g. Tomatoes" maxlength="100" required>
          </div>
          <div class="form-group">
            <label class="form-label" for="inline-item-unit">Unit</label>
            <input type="text" id="inline-item-unit" class="form-control" placeholder="kg, litre, crate" maxlength="20" required>
          </div>
        </div>

        <div class="form-row">
          <div class="form-group">
            <label class="form-label" for="inline-item-price">Your Price / Unit (₹)</label>
            <input type="number" id="inline-item-price" class="form-control" min="0.01" step="0.01" required>
          </div>
          <div class="form-group">
            <label class="form-label" for="inline-item-moq">Your MOQ</label>
            <input type="number" id="inline-item-moq" class="form-control" min="0.01" step="0.01" required>
          </div>
        </div>

        <div class="form-group">
          <label class="form-label" for="inline-item-category">Category (optional)</label>
          <input type="text" id="inline-item-category" class="form-control" placeholder="Produce, Oils, Dairy…" maxlength="50">
        </div>

        <p class="form-help" style="margin-bottom: 1rem;">
          Product names are shared across the platform. If the name already exists with a different unit,
          the API refuses it (<code>PRODUCT_NAME_TAKEN</code>) so the catalogue cannot split into
          “Tomato” and “Tomatoes”.
        </p>

        <button type="submit" id="btn-create-item" class="btn btn-primary btn-sm">Save Item & Offer</button>
      </form>
    </div>
  `;
}

export async function renderCreatePoolPage(params, query) {
  const [rawOffers, supplier] = await Promise.all([api.getMyCatalogue(), api.getMySupplier()]);
  const offers = rawOffers.map((offer) => ({
    ...offer,
    catalogueId: escapeHtml(offer.catalogueId),
    productName: escapeHtml(offer.productName),
    unitOfMeasure: escapeHtml(offer.unitOfMeasure)
  }));
  const preselected = query?.get?.('catalogueId');
  const selected = offers.find((offer) => offer.catalogueId === preselected) || offers[0] || null;
  const warehouse = supplier?.warehouseLocation || { latitude: 12.9716, longitude: 77.5946 };

  const offerField = offers.length === 0
    ? `
      <div class="card" style="border-color: var(--chip-text); margin-bottom: 1.5rem;">
        <h3 style="font-size: 1rem; font-weight: 700; margin-bottom: 0.35rem;">Catalogue empty</h3>
        <p style="font-size: 0.85rem; color: var(--text-2);">
          Add your first item below: it creates the shared product definition and your wholesale offer,
          then comes back here ready to launch a pool.
        </p>
      </div>
    `
    : `
      <div class="form-group">
        <label class="form-label" for="pool-catalogue-id">Catalogue Offer</label>
        <select id="pool-catalogue-id" class="form-control" required>
          ${offers.map((offer) => `
            <option value="${offer.catalogueId}"
                    data-product="${offer.productName}"
                    data-unit="${offer.unitOfMeasure}"
                    data-price="${offer.pricePerUnit}"
                    data-moq="${offer.minOrderQty}"
                    ${selected && offer.catalogueId === selected.catalogueId ? 'selected' : ''}>
              ${offer.productName} — ₹${money(offer.pricePerUnit)}/${offer.unitOfMeasure} (MOQ ${money(offer.minOrderQty)})
            </option>
          `).join('')}
        </select>
        <span class="form-help">Only your company's offers are listed.</span>
      </div>
    `;

  return `
    <div class="container" style="max-width: 720px;">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">Launch Buying Pool</h2>
            <p class="card-subtitle">Open a collective purchasing window for kitchens within 5 km of the zone centre.</p>
          </div>
        </div>

        ${inlineItemForm()}

        <form id="form-create-pool">
          ${offerField}

          ${renderLocationPicker({
            id: 'pool-location',
            lat: warehouse.latitude,
            lng: warehouse.longitude,
            label: 'Which area should this pool serve? (5 km radius)'
          })}

          <details style="margin-bottom: 1.5rem;">
            <summary style="cursor: pointer; font-size: 0.82rem; color: var(--text-2);">
              Advanced: exact zone coordinates (auto-filled from the map)
            </summary>
            <div class="form-row" style="margin-top: 0.75rem;">
              <div class="form-group">
                <label class="form-label" for="pool-lat">Zone Centre Latitude</label>
                <input type="number" step="0.000001" min="-90" max="90" id="pool-lat" class="form-control"
                       value="${warehouse.latitude}" required>
              </div>
              <div class="form-group">
                <label class="form-label" for="pool-lng">Zone Centre Longitude</label>
                <input type="number" step="0.000001" min="-180" max="180" id="pool-lng" class="form-control"
                       value="${warehouse.longitude}" required>
              </div>
            </div>
          </details>

          <div class="form-group">
            <label class="form-label" for="pool-duration">Collection Window (Days)</label>
            <input type="number" id="pool-duration" class="form-control" value="7" min="1" max="90" required>
            <span class="form-help">After this window the pool stops accepting pledges (1–90 days).</span>
          </div>

          <label class="form-label" for="closing-minimum">Minimum accepted at deadline (optional)</label>
          <input class="form-control" id="closing-minimum" type="number" min="0.01" step="0.01" placeholder="Use full MOQ">
          <div id="pool-preview" style="background-color: var(--bg); padding: 1rem; border-radius: var(--radius-card); margin-bottom: 1.5rem; font-size: 0.85rem;">
            <div style="display: flex; justify-content: space-between; margin-bottom: 0.35rem;">
              <span style="color: var(--text-2);">Target MOQ</span>
              <strong id="preview-moq">—</strong>
            </div>
            <div style="display: flex; justify-content: space-between;">
              <span style="color: var(--text-2);">Wholesale price</span>
              <strong id="preview-price">—</strong>
            </div>

          </div>

          <button type="submit" id="btn-create-pool" class="btn btn-primary" style="width: 100%;"
                  ${offers.length === 0 ? 'disabled' : ''}>
            ${offers.length === 0 ? 'Add an item to launch a pool' : 'Create & Activate Pool'}
          </button>
        </form>
      </div>
    </div>
  `;
}

export function bindCreatePoolEvents(router) {
  const form = document.getElementById('form-create-pool');
  const select = document.getElementById('pool-catalogue-id');
  const previewMoq = document.getElementById('preview-moq');
  const previewPrice = document.getElementById('preview-price');
  const inlinePanel = document.getElementById('form-inline-item');
  const inlineToggle = document.getElementById('btn-toggle-inline');

  mountLocationPicker({
    id: 'pool-location',
    latInputId: 'pool-lat',
    lngInputId: 'pool-lng'
  });

  function refreshPreview() {
    if (!select) return;
    const option = select.options[select.selectedIndex];
    if (!option) return;
    previewMoq.textContent = `${money(option.dataset.moq)} ${option.dataset.unit}`;
    previewPrice.textContent = `₹${money(option.dataset.price)} / ${option.dataset.unit}`;
  }

  select?.addEventListener('change', refreshPreview);
  refreshPreview();

  inlineToggle?.addEventListener('click', () => {
    if (!inlinePanel) return;
    const open = inlinePanel.style.display !== 'none';
    inlinePanel.style.display = open ? 'none' : 'block';
    inlineToggle.textContent = open ? 'New Item' : 'Hide';
    if (!open) document.getElementById('inline-item-name')?.focus();
  });

  inlinePanel?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = document.getElementById('btn-create-item');
    button.disabled = true;
    button.textContent = 'Saving Item...';

    try {
      const product = await api.createProduct({
        productName: document.getElementById('inline-item-name').value.trim(),
        unitOfMeasure: document.getElementById('inline-item-unit').value.trim(),
        category: document.getElementById('inline-item-category').value.trim() || null
      });
      const offer = await api.createOffer({
        productId: product.productId,
        pricePerUnit: Number(document.getElementById('inline-item-price').value),
        minOrderQty: Number(document.getElementById('inline-item-moq').value)
      });
      showToast(`${offer.productName} added and offered. Now choose the pool window.`, 'success');
      router.navigate(`/supplier/pools/new?catalogueId=${offer.catalogueId}`);
    } catch (error) {
      showError(error);
      button.disabled = false;
      button.textContent = 'Save Item & Offer';
    }
  });

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!select) return;
    const button = document.getElementById('btn-create-pool');
    button.disabled = true;
    button.textContent = 'Creating Pool...';

    try {
      const pool = await api.createPool({
        catalogueId: select.value,
        latitude: Number(document.getElementById('pool-lat').value),
        longitude: Number(document.getElementById('pool-lng').value),
        minimumAtClose: document.getElementById('closing-minimum').value || null,
        durationDays: Number(document.getElementById('pool-duration').value)
      });
      showToast('Buying pool activated. Nearby kitchens can now join.', 'success');
      router.navigate(`/supplier/pools/${pool.poolId}`);
    } catch (error) {
      showError(error);
      button.disabled = false;
      button.textContent = 'Create & Activate Pool';
    }
  });
}
