// ============================================================================
// File: src/client/js/pages/PoolDetailPage.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Pool detail for kitchens (pledge) and suppliers (orders + payments).
// ============================================================================

import { api } from '../api/client.js';
import { store } from '../state.js';
import { renderMOQProgressBar } from '../components/MOQProgressBar.js';
import { showToast, showError } from '../components/Toast.js';
import { escapeHtml } from '../utils/html.js';

let activeKeyHandler = null;

const STATUS_BADGE = {
  ACTIVE: 'badge-status-active',
  FULFILLED: 'badge-status-fulfilled',
  EXPIRED: 'badge-status-expired',
  CANCELLED: 'badge-status-cancelled'
};

const money = (value) => Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (value) => Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const dateLabel = (iso) => (iso ? new Date(iso).toLocaleString() : '—');

export async function renderPoolDetailPage(params) {
  const poolId = params.id;
  const isSupplier = store.role === 'supplier';

  // Kitchens send their own position so the view can show the real distance and
  // refuse a pledge outside 5 km before the modal is filled in.
  const pool = await api.getPoolById(
    poolId,
    isSupplier ? {} : { lat: store.location.latitude, lng: store.location.longitude }
  );

  // User-supplied text is escaped once, at the data boundary.
  pool.productName = escapeHtml(pool.productName);
  pool.supplierName = escapeHtml(pool.supplierName);
  pool.unitOfMeasure = escapeHtml(pool.unitOfMeasure);
  for (const order of pool.orders) {
    order.restaurantName = escapeHtml(order.restaurantName);
    order.paymentReference = escapeHtml(order.paymentReference || '');
    order.orderId = escapeHtml(order.orderId);
  }

  let kitchenProfile = null;
  let myOrder = null;
  if (!isSupplier) {
    const [restaurants, myOrders] = await Promise.all([api.getMyRestaurants(), api.getMyOrders()]);
    kitchenProfile = restaurants[0] || null;
    myOrder = myOrders.find((order) => order.poolId === poolId) || null;
  }

  const canPledge = pool.status === 'ACTIVE'
    && !isSupplier
    && Boolean(kitchenProfile)
    && !myOrder
    && pool.isEligible !== false;
  const overfill = pool.currentQty > pool.targetMoq
    ? (pool.currentQty - pool.targetMoq).toFixed(2)
    : null;
  const suggestedQty = Math.max(0.01, Math.min(150, Number((pool.targetMoq - pool.currentQty).toFixed(2)) || 150));

  const pledgePanel = isSupplier
    ? `<p style="color: var(--text-2); font-size: 0.85rem;">
         You are viewing this pool as its supplier. Settle payments from the order list below.
       </p>`
    : `
      ${!kitchenProfile ? `
        <div class="form-alert form-alert--error" style="margin-bottom: 1rem;">
          Create your kitchen profile before pledging.
          <a href="#/profile/kitchen" style="color: inherit; text-decoration: underline;">Open profile</a>
        </div>
      ` : ''}
      ${myOrder ? `
        <div class="form-alert form-alert--success" style="margin-bottom: 1rem;">
          Your kitchen already pledged <strong>${qty(myOrder.requestedQty)} ${pool.unitOfMeasure}</strong>
          (₹${money(myOrder.pledgedAmount)}) · payment ${myOrder.paymentStatus}.
          <a href="#/orders" style="color: inherit; text-decoration: underline;">View order</a>
        </div>
      ` : ''}
      ${pool.isEligible === false ? `
        <div class="form-alert form-alert--error" style="margin-bottom: 1rem;">
          This pool is ${(Number(pool.distanceMeters) / 1000).toFixed(1)} km from your kitchen.
          Pledging is limited to a 5 km delivery cluster.
        </div>
      ` : ''}
      <div style="display: flex; justify-content: flex-end; gap: 1rem;">
        <button id="btn-open-order-modal" class="btn btn-primary"
                ${canPledge ? '' : 'disabled'}
                data-price="${pool.pricePerUnit}" data-unit="${pool.unitOfMeasure}"
                data-suggested="${suggestedQty}">
          ${pool.status === 'ACTIVE'
            ? (myOrder ? 'Already Pledged' : 'Pledge Micro-Order')
            : `Pool ${pool.status}`}
        </button>
      </div>
    `;

  return `
    <div class="container" style="max-width: 960px;">
      <div style="margin-bottom: 1.5rem;">
        <a href="${isSupplier ? '#/supplier/dashboard' : '#/pools'}" style="color: var(--text-2); text-decoration: none; font-size: 0.9rem;">
          ← Back to ${isSupplier ? 'Supplier Hub' : 'Pool Discovery'}
        </a>
      </div>

      <div class="card" style="padding: 2.5rem; margin-bottom: 2rem;">
        <div class="card-header">
          <div>
            <span class="badge ${STATUS_BADGE[pool.status] || STATUS_BADGE.ACTIVE}" style="margin-bottom: 0.5rem;">${pool.status}</span>
            <h1 class="page-title">${pool.productName}</h1>
            <p class="card-subtitle" style="font-size: 1rem; margin-top: 0.25rem;">
              Wholesale partner: <strong>${pool.supplierName}</strong>
            </p>
          </div>
          <div style="text-align: right;">
            <div style="font-size: 0.85rem; color: var(--text-2); text-transform: uppercase;">Wholesale Price</div>
            <div style="font-size: 1.75rem; font-weight: 800; color: var(--accent);">
              ₹${money(pool.pricePerUnit)}
              <span style="font-size: 1rem; color: var(--text-2);">/ ${pool.unitOfMeasure}</span>
            </div>
          </div>
        </div>

        ${renderMOQProgressBar(pool)}
        ${pool.minimumAtClose < pool.targetMoq ? `<p>Supplier accepts ${qty(pool.minimumAtClose)} ${pool.unitOfMeasure} at the deadline for the same unit price.</p>` : ''}
        ${['CANCELLED','EXPIRED'].includes(pool.status) ? '<p>No payment due.</p>' : ''}

        <div class="grid-4" style="margin: 2rem 0; padding: 1.25rem; background: var(--bg); border-radius: var(--radius-card);">
          <div>
            <div style="font-size: 0.72rem; color: var(--text-2); text-transform: uppercase;">Target MOQ</div>
            <div style="font-weight: 700; font-size: 1.05rem;">${qty(pool.targetMoq)} ${pool.unitOfMeasure}</div>
          </div>
          <div>
            <div style="font-size: 0.72rem; color: var(--text-2); text-transform: uppercase;">Pooled</div>
            <div style="font-weight: 700; font-size: 1.05rem; color: var(--accent);">${qty(pool.currentQty)} ${pool.unitOfMeasure}</div>
          </div>
          <div>
            <div style="font-size: 0.72rem; color: var(--text-2); text-transform: uppercase;">Participants</div>
            <div style="font-weight: 700; font-size: 1.05rem;">${pool.participantCount}</div>
          </div>
          <div>
            <div style="font-size: 0.72rem; color: var(--text-2); text-transform: uppercase;">Closes</div>
            <div style="font-weight: 700; font-size: 0.95rem;">${dateLabel(pool.expirationTime)}</div>
          </div>
        </div>

        ${overfill ? `
          <p style="color: var(--chip-text); font-size: 0.85rem; margin-bottom: 1rem;">
            This pool is overfilled by ${overfill} ${pool.unitOfMeasure}; the supplier minimum is already covered.
          </p>
        ` : ''}

        ${pledgePanel}
      </div>

      <div class="card">
        <h3 style="font-size: 1.2rem; font-weight: 700; margin-bottom: 1rem;">
          Micro-Orders (${pool.orders.length})
        </h3>
        ${pool.orders.length === 0 ? `
          <p style="color: var(--text-2);">No contributions yet.</p>
        ` : `
          <div class="table-container">
            <table class="table">
              <thead>
                <tr>
                  <th>Kitchen</th>
                  <th>Quantity</th>
                  <th>Pledged Amount</th>
                  <th>Payment</th>
                  <th>Delivery</th>
                  <th>Placed</th>
                  ${isSupplier ? '<th>Action</th>' : ''}
                </tr>
              </thead>
              <tbody>
                ${pool.orders.map((order) => `
                  <tr>
                    <td><strong>${order.restaurantName || 'Kitchen'}</strong></td>
                    <td>${qty(order.requestedQty)} ${pool.unitOfMeasure}</td>
                    <td>₹${money(order.pledgedAmount)}</td>
                    <td>
                      <span class="badge ${order.paymentStatus === 'PAID' ? 'badge-status-paid' : order.paymentStatus === 'SUBMITTED' ? 'badge-status-active' : 'badge-status-pending'}">
                        ${order.paymentMode === 'DEMO' ? 'Demo · ' : ''}${order.paymentStatus}
                      </span>
                      ${order.paymentReference
                        ? `<div style="font-size: 0.68rem; color: var(--text-2); margin-top: 0.25rem;">UTR ${order.paymentReference}</div>`
                        : ''}
                    </td>
                    <td>
                      <span class="badge ${order.deliveryStatus === 'RECEIVED' ? 'badge-status-fulfilled' : order.deliveryStatus === 'DISPATCHED' ? 'badge-status-active' : 'badge-status-pending'}">
                        ${order.deliveryStatus}
                      </span>
                    </td>
                    <td style="font-size: 0.78rem; color: var(--text-2);">${new Date(order.createdAt).toLocaleDateString()}</td>
                    ${isSupplier ? `
                      <td>
                        ${order.paymentStatus === 'PAID'
                          ? '<span style="color: var(--accent); font-size: 0.82rem; font-weight: 600;">Settled</span>'
                          : order.paymentStatus === 'SUBMITTED'
                            ? `<button class="btn btn-primary btn-sm btn-verify-payment" data-order-id="${order.orderId}">Verify Payment</button>
                               <div style="font-size: 0.7rem; color: var(--text-2); margin-top: 0.25rem;">UTR ${order.paymentReference || '—'}</div>`
                            : pool.status === 'FULFILLED' && order.paymentMode === 'DEMO'
                              ? `<button class="btn btn-outline btn-sm btn-mark-paid" data-order-id="${order.orderId}">Record demo payment</button>`
                              : `<span>${['EXPIRED','CANCELLED'].includes(pool.status) ? 'No payment due' : pool.status === 'FULFILLED' ? 'Awaiting transfer' : 'Awaiting fulfilment'}</span>`}
                        ${pool.status === 'FULFILLED' && order.deliveryStatus !== 'RECEIVED'
                          ? order.deliveryStatus === 'PENDING'
                            ? `<button class="btn btn-primary btn-sm btn-dispatch" data-order-id="${order.orderId}"
                                       style="margin-top: 0.35rem;"
                                       ${order.paymentStatus === 'PAID' ? '' : 'disabled title="Dispatch unlocks after payment is verified"'}>
                                 ${order.paymentStatus === 'PAID' ? 'Mark Dispatched' : 'Unpaid — cannot dispatch'}
                               </button>`
                            : '<div style="color: var(--text-2); font-size: 0.78rem; margin-top: 0.35rem;">In transit</div>'
                          : order.deliveryStatus === 'RECEIVED'
                            ? '<div style="color: var(--accent); font-size: 0.78rem; font-weight: 600; margin-top: 0.35rem;">Delivered ✓</div>'
                            : ''}
                      </td>
                    ` : ''}
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        `}
      </div>

      ${isSupplier ? '' : `
        <div id="modal-order" class="modal-overlay" style="display: none;">
          <div class="modal-content">
            <button type="button" id="btn-close-modal" class="modal-close">&times;</button>

            <h2 style="font-size: 1.4rem; font-weight: 800; margin-bottom: 0.5rem;">Pledge Micro-Order</h2>
            <p style="color: var(--text-2); font-size: 0.875rem; margin-bottom: 1.5rem;">
              Review your quantity and total.
            </p>

            <form id="form-micro-order">
              <div class="form-group">
                <label class="form-label" for="order-qty">Requested Quantity (${pool.unitOfMeasure})</label>
                <input type="number" id="order-qty" class="form-control" min="0.01" step="0.01" required
                       value="${suggestedQty.toFixed(2)}">
                <span class="form-help">Enter the volume your kitchen actually needs</span>
              </div>

              <div style="background-color: var(--bg); padding: 1rem; border-radius: var(--radius-card); margin-bottom: 1.5rem;">
                <div style="display: flex; justify-content: space-between; font-size: 0.85rem; margin-bottom: 0.4rem;">
                  <span style="color: var(--text-2);">Unit price:</span>
                  <span>₹${money(pool.pricePerUnit)} / ${pool.unitOfMeasure}</span>
                </div>
                <div style="display: flex; justify-content: space-between; font-size: 0.85rem; margin-bottom: 0.4rem;">
                  <span style="color: var(--text-2);">Your quantity:</span>
                  <span id="calc-qty">0.00 ${pool.unitOfMeasure}</span>
                </div>
                <div style="border-top: 1px solid var(--border); padding-top: 0.6rem; display: flex; justify-content: space-between; font-weight: 700;">
                  <span>Pledged liability:</span>
                  <span id="calc-total" style="color: var(--accent); font-size: 1.15rem;">₹0.00</span>
                </div>
                <div class="form-help" style="margin-top: 0.5rem;">
                  Pledge total
                </div>
              </div>

              <label class="form-check" style="display: flex; gap: 0.6rem; align-items: flex-start; margin-bottom: 1.25rem; font-size: 0.85rem; line-height: 1.5;">
                <input type="checkbox" id="confirm-final" style="margin-top: 0.2rem;" required>
                <span>
                  I confirm this quantity and total. <strong id="edit-terms" data-closes="${pool.expirationTime}" data-remaining="${pool.targetMoq - pool.currentQty}"></strong>
                </span>
              </label>

              <div style="display: flex; justify-content: flex-end; gap: 0.75rem;">
                <button type="button" id="btn-cancel-modal" class="btn btn-outline">Cancel</button>
                <button type="submit" id="btn-submit-order" class="btn btn-primary" disabled>Confirm & Pledge</button>
              </div>
            </form>
          </div>
        </div>
      `}
    </div>
  `;
}

export function bindPoolDetailEvents(params, router) {
  const poolId = params.id;
  const modal = document.getElementById('modal-order');
  const openButton = document.getElementById('btn-open-order-modal');
  const form = document.getElementById('form-micro-order');
  const qtyInput = document.getElementById('order-qty');
  const calcQty = document.getElementById('calc-qty');
  const calcTotal = document.getElementById('calc-total');
  const unit = openButton?.dataset.unit || '';
  const price = Number(openButton?.dataset.price || 0);
  const confirmInput = document.getElementById('confirm-final');
  const submitButton = document.getElementById('btn-submit-order');

  const closeModal = () => {
    if (modal) modal.style.display = 'none';
  };

  const syncSubmitState = () => {
    if (!submitButton) return;
    if (submitButton.textContent === 'Committing...') return;
    submitButton.disabled = !confirmInput?.checked;
  };

  confirmInput?.addEventListener('change', syncSubmitState);

  openButton?.addEventListener('click', () => {
    // Every opening starts unconfirmed: the kitchen must re-read the warning.
    if (confirmInput) confirmInput.checked = false;
    syncSubmitState();
    if (modal) modal.style.display = 'flex';
  });
  document.getElementById('btn-close-modal')?.addEventListener('click', closeModal);
  document.getElementById('btn-cancel-modal')?.addEventListener('click', closeModal);
  modal?.addEventListener('click', (event) => {
    if (event.target === modal) closeModal();
  });
  if (activeKeyHandler) document.removeEventListener('keydown', activeKeyHandler);
  activeKeyHandler = (event) => {
    if (event.key === 'Escape' && modal && modal.style.display === 'flex') closeModal();
  };
  document.addEventListener('keydown', activeKeyHandler);

  function refreshCalculation() {
    const value = parseFloat(qtyInput?.value) || 0;
    const terms = document.getElementById('edit-terms');
    if (terms) {
      const deadline = Date.parse(terms.dataset.closes) - 30 * 60000;
      terms.textContent = value >= Number(terms.dataset.remaining) || Date.now() >= deadline
        ? 'This pledge will be final immediately.'
        : 'Editable for up to 15 minutes, until the pool fills or the final 30 minutes begin.';
    }
    if (calcQty) calcQty.textContent = `${value.toFixed(2)} ${unit}`;
    if (calcTotal) calcTotal.textContent = `₹${money(value * price)}`;
  }

  qtyInput?.addEventListener('input', refreshCalculation);
  refreshCalculation();

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = document.getElementById('btn-submit-order');
    submit.disabled = true;
    submit.textContent = 'Committing...';

    try {
      const result = await api.placeMicroOrder(poolId, parseFloat(qtyInput.value));
      closeModal();
      const overfill = Number(result.overfillBy || 0);
      showToast(
        overfill > 0
          ? `Order placed. Pool overfilled by ${overfill.toFixed(2)} ${unit}.`
          : 'Micro-order placed successfully.',
        'success'
      );
      router.navigate('/orders');
    } catch (error) {
      showError(error);
      submit.textContent = 'Confirm & Pledge';
      submit.disabled = !confirmInput?.checked;
    }
  });

  document.querySelectorAll('.btn-dispatch').forEach((button) => {
    button.addEventListener('click', async () => {
      const orderId = button.getAttribute('data-order-id');
      button.disabled = true;
      button.textContent = 'Saving...';
      try {
        await api.updateDeliveryStatus(orderId, 'DISPATCHED');
        showToast('Order marked dispatched. The kitchen confirms receipt.', 'success');
        await router.handleRoute();
      } catch (error) {
        showError(error);
        button.disabled = false;
        button.textContent = 'Mark Dispatched';
      }
    });
  });

  document.querySelectorAll('.btn-verify-payment').forEach((button) => {
    button.addEventListener('click', async () => {
      const orderId = button.getAttribute('data-order-id');
      if (!window.confirm('Confirm that this UTR has credited your account? The order will be marked PAID.')) return;
      button.disabled = true;
      button.textContent = 'Verifying...';
      try {
        await api.updatePaymentStatus(orderId, 'PAID');
        showToast('Payment verified and marked PAID.', 'success');
        await router.handleRoute();
      } catch (error) {
        showError(error);
        button.disabled = false;
        button.textContent = 'Verify Payment';
      }
    });
  });

  document.querySelectorAll('.btn-mark-paid').forEach((button) => {
    button.addEventListener('click', async () => {
      const orderId = button.getAttribute('data-order-id');
      button.disabled = true;
      button.textContent = 'Saving...';
      try {
        await api.updatePaymentStatus(orderId, 'PAID');
        showToast('Payment marked as PAID.', 'success');
        await router.handleRoute();
      } catch (error) {
        showError(error);
        button.disabled = false;
        button.textContent = 'Mark Paid';
      }
    });
  });
}
