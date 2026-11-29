// ============================================================================
// File: src/client/js/pages/OrdersPage.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Kitchen micro-orders, pool progress, UPI payment and order tracking.
// ============================================================================

import { api } from '../api/client.js';
import { showToast, showError } from '../components/Toast.js';
import { renderOrderTracking } from '../components/OrderTracking.js';
import { escapeHtml } from '../utils/html.js';

const money = (value) => Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (value) => Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });

const STATUS_CLASS = {
  ACTIVE: 'badge-status-active',
  FULFILLED: 'badge-status-fulfilled',
  EXPIRED: 'badge-status-expired',
  CANCELLED: 'badge-status-cancelled'
};

const PAYMENT_CLASS = {
  PAID: 'badge-status-paid',
  SUBMITTED: 'badge-status-active',
  PENDING: 'badge-status-pending'
};

export async function renderOrdersPage() {
  const orders = (await api.getMyOrders()).map((order) => ({
    ...order,
    productName: escapeHtml(order.productName),
    supplierName: escapeHtml(order.supplierName),
    unitOfMeasure: escapeHtml(order.unitOfMeasure),
    paymentReference: escapeHtml(order.paymentReference || ''),
    orderId: escapeHtml(order.orderId),
    poolId: escapeHtml(order.poolId)
  }));
  const unpaid = orders.filter((order) => order.paymentStatus !== 'PAID' && order.poolStatus === 'FULFILLED');
  const pendingAmount = unpaid.reduce((sum, order) => sum + order.pledgedAmount, 0);
  const paidAmount = orders
    .filter((order) => order.paymentStatus === 'PAID')
    .reduce((sum, order) => sum + order.pledgedAmount, 0);

  return `
    <div class="container">
      <div style="display: flex; justify-content: space-between; align-items: flex-end; margin-bottom: 2rem; gap: 1rem; flex-wrap: wrap;">
        <div>
          <h1 class="page-title">My Micro-Orders</h1>
          <p style="color: var(--text-2); margin-top: 0.25rem;">
            Pledged quantities, pooling progress, payment and delivery tracking
          </p>
        </div>
        <a href="#/pools" class="btn btn-primary btn-sm">+ Join Another Pool</a>
      </div>

      <div class="grid-4" style="margin-bottom: 2rem;">
        <div class="stat-box">
          <div class="stat-label">Total Orders</div>
          <div class="stat-value">${orders.length}</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Awaiting Payment</div>
          <div class="stat-value" style="color: var(--chip-text);">${unpaid.length}</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Payment Due</div>
          <div class="stat-value" style="color: var(--accent);">₹${money(pendingAmount)}</div>
        </div>
        <div class="stat-box">
          <div class="stat-label">Settled</div>
          <div class="stat-value" style="color: var(--accent);">₹${money(paidAmount)}</div>
        </div>
      </div>

      ${orders.length === 0 ? `
        <div class="card" style="text-align: center; padding: 3rem;">
          <h3>No micro-orders placed yet</h3>
          <p style="color: var(--text-2); margin: 0.75rem 0 1.5rem;">
            Browse active pools in your cluster to start pooling procurement.
          </p>
          <a href="#/pools" class="btn btn-primary">Discover Pools</a>
        </div>
      ` : `
        <div class="table-container">
          <table class="table">
            <thead>
              <tr>
                <th>Product</th>
                <th>Quantity</th>
                <th>Pledged</th>
                <th>Pool</th>
                <th>Payment</th>
                <th>Delivery</th>
                <th>Placed</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              ${orders.map((order) => {
                const paid = order.paymentStatus === 'PAID';
                const submitted = order.paymentStatus === 'SUBMITTED';
                const poolClass = STATUS_CLASS[order.poolStatus] || 'badge-status-active';
                const createdMs = order.createdAt ? new Date(order.createdAt).getTime() : 0;
                const expiryMs = order.poolExpirationTime ? new Date(order.poolExpirationTime).getTime() : Infinity;
                const nowMs = Date.now();
                const canEditQty = order.poolStatus === 'ACTIVE'
                  && order.paymentStatus === 'PENDING'
                  && (nowMs - createdMs <= 15 * 60 * 1000)
                  && (expiryMs - nowMs >= 30 * 60 * 1000);
                return `
                  <tr>
                    <td>
                      <strong>${order.productName}</strong>
                      <div style="font-size: 0.72rem; color: var(--text-2);">
                        ${order.supplierName || 'Wholesale partner'} · pool ${String(order.poolId).slice(0, 8)}…
                      </div>
                    </td>
                    <td><strong>${qty(order.requestedQty)}</strong> ${order.unitOfMeasure}</td>
                    <td style="color: var(--accent); font-weight: 700;">₹${money(order.pledgedAmount)}</td>
                    <td>
                      <span class="badge ${poolClass}">${order.poolStatus || 'ACTIVE'}</span>
                      ${order.poolCurrentQty != null && order.poolTargetMoq
                        ? `<div style="font-size: 0.7rem; color: var(--text-2); margin-top: 0.25rem;">
                             ${qty(order.poolCurrentQty)} / ${qty(order.poolTargetMoq)} ${order.unitOfMeasure}
                           </div>`
                        : ''}
                    </td>
                    <td>
                      <span class="badge ${PAYMENT_CLASS[order.paymentStatus] || 'badge-status-pending'}">${['CANCELLED','EXPIRED'].includes(order.poolStatus) ? 'No payment due' : (order.paymentMode === 'DEMO' ? 'Demo · ' : '') + order.paymentStatus}</span>
                      ${submitted ? `<div style="font-size: 0.68rem; color: var(--text-2); margin-top: 0.25rem;">UTR ${order.paymentReference || ''}</div>` : ''}
                    </td>
                    <td>
                      <span class="badge ${order.deliveryStatus === 'RECEIVED' ? 'badge-status-fulfilled' : order.deliveryStatus === 'DISPATCHED' ? 'badge-status-active' : 'badge-status-pending'}">${order.deliveryStatus}</span>
                    </td>
                    <td style="font-size: 0.78rem; color: var(--text-2);">
                      ${new Date(order.createdAt).toLocaleDateString()}
                    </td>
                    <td>
                      <div style="display: flex; flex-direction: column; gap: 0.35rem; align-items: flex-start;">
                        ${paid
                          ? '<span style="color: var(--accent); font-size: 0.82rem; font-weight: 600;">Settled ✓</span>'
                          : submitted
                            ? '<span style="color: var(--text-2); font-size: 0.76rem;">Verifying your UTR…</span>'
                            : order.poolStatus === 'FULFILLED'
                              ? `<button class="btn btn-primary btn-sm btn-pay" data-order-id="${order.orderId}">
                                   ${order.paymentMode === 'DEMO' ? 'Simulate payment' : 'Pay'} ₹${money(order.pledgedAmount)}
                                 </button>`
                              : `<span style="color: var(--text-2); font-size: 0.76rem;">${['EXPIRED','CANCELLED'].includes(order.poolStatus) ? 'No payment due' : 'Awaiting fulfilment'}</span>`}
                        ${order.poolStatus === 'ACTIVE' && Date.parse(order.editUntil) > Date.now() ? `
                          <form class="edit-pledge" data-id="${order.orderId}" data-revision="${order.revision}">
                            <label>Quantity <input aria-label="New pledged quantity" type="number" min="0.01" step="0.01" value="${order.requestedQty}" required></label>
                            <button class="btn btn-outline btn-sm">Save quantity</button>
                            <small>Edit until ${new Date(order.editUntil).toLocaleTimeString()}</small>
                          </form>` : ''}
                        <small>${escapeHtml([order.supplierContactEmail, order.supplierContactPhone].filter(Boolean).join(' · '))}</small>
                        <button type="button" class="btn btn-outline btn-sm report-order" data-id="${order.orderId}">Report a problem</button>
                        <button class="btn btn-outline btn-sm btn-track" data-order-id="${order.orderId}">Track order</button>
                        ${canEditQty
                          ? `<button class="btn btn-outline btn-sm btn-edit-qty" data-order-id="${order.orderId}" data-current-qty="${order.requestedQty}" data-unit="${order.unitOfMeasure}">Edit Qty</button>`
                          : ''}
                        ${order.deliveryStatus === 'DISPATCHED'
                          ? `<button class="btn btn-primary btn-sm btn-receive" data-order-id="${order.orderId}">Confirm Receipt</button>`
                          : order.deliveryStatus === 'RECEIVED'
                            ? '<span style="color: var(--accent); font-size: 0.78rem; font-weight: 600;">Received ✓</span>'
                            : ''}
                      </div>
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
      `}

      <!-- Track order modal -->
      <div id="modal-track" class="modal-overlay" style="display: none;">
        <div class="modal-content" role="dialog" aria-modal="true" aria-labelledby="track-title">
          <button type="button" class="modal-close" data-close-track>&times;</button>
          <h2 id="track-title" style="font-size: 1.25rem; font-weight: 800; margin-bottom: 0.35rem;">Order tracking</h2>
          <p id="track-subtitle" style="color: var(--text-2); font-size: 0.85rem; margin-bottom: 1.25rem;"></p>
          <div id="track-body"></div>
        </div>
      </div>

      <!-- UPI payment modal -->
      <div id="modal-upi" class="modal-overlay" style="display: none;">
        <div class="modal-content" role="dialog" aria-modal="true" aria-labelledby="upi-title">
          <button type="button" class="modal-close" data-close-upi>&times;</button>
          <h2 id="upi-title" style="font-size: 1.4rem; font-weight: 800; margin-bottom: 0.25rem;">
            Pay ₹<span id="upi-amount">0.00</span>
          </h2>
          <p style="color: var(--text-2); font-size: 0.85rem; margin-bottom: 1.25rem;">
            To <strong id="upi-payee">—</strong> · <span id="upi-vpa">—</span>
            <button type="button" id="btn-copy-vpa" class="btn btn-outline btn-sm" style="margin-left: 0.4rem;">Copy UPI ID</button>
          </p>

          <div id="upi-loading" class="location-picker__status">Preparing your payment…</div>
          <div id="upi-body" style="display: none;">
            <div id="upi-apps" class="upi-apps"></div>
            <p class="form-help" style="margin: 0.75rem 0 1.25rem;">
              On a phone these open your UPI app with the amount pre-filled. On a computer, copy the UPI ID and
              pay from your bank app.
            </p>

            <form id="form-utr">
              <div class="form-group">
                <label class="form-label" for="utr-input">UPI reference / UTR</label>
                <input type="text" id="utr-input" class="form-control" maxlength="40"
                       placeholder="e.g. 412345678901" required>
                <span class="form-help">The 12-digit reference your UPI app shows after paying. Used by the supplier to verify the credit.</span>
              </div>
              <button type="submit" id="btn-submit-utr" class="btn btn-primary" style="width: 100%;">
                I've paid — submit reference
              </button>
            </form>
          </div>

          <div id="upi-error" class="form-alert form-alert--error" style="display: none; margin-top: 1rem;"></div>
        </div>
      </div>
    </div>
  `;
}

export function bindOrdersEvents(router) {
  document.querySelectorAll('.edit-pledge').forEach(form => form.addEventListener('submit', async event => {
    event.preventDefault();
    try {
      await api.request(`/api/orders/${form.dataset.id}/quantity`, { method: 'PATCH', body: {
        requestedQty: form.querySelector('input').value, revision: Number(form.dataset.revision)
      } });
      await router.handleRoute();
    } catch (error) { showError(error); }
  }));
  document.querySelectorAll('.report-order').forEach(button => button.addEventListener('click', async () => {
    const reason = window.prompt('Describe the problem for the reviewer (up to 400 characters).');
    if (!reason?.trim()) return;
    try {
      await api.request(`/api/orders/${button.dataset.id}/report`, { method: 'POST', body: { reason } });
      showToast('Report sent for review.', 'success');
    } catch (error) { showError(error); }
  }));
  let orders = [];
  let activeOrderId = null;
  let activeIntent = null;

  const trackModal = document.getElementById('modal-track');
  const upiModal = document.getElementById('modal-upi');

  const closeTrack = () => {
    if (trackModal) trackModal.style.display = 'none';
  };
  const closeUpi = () => {
    if (upiModal) upiModal.style.display = 'none';
  };

  document.querySelectorAll('[data-close-track]').forEach((button) => button.addEventListener('click', closeTrack));
  document.querySelectorAll('[data-close-upi]').forEach((button) => button.addEventListener('click', closeUpi));
  [trackModal, upiModal].forEach((modal) => {
    modal?.addEventListener('click', (event) => {
      if (event.target === modal) modal.style.display = 'none';
    });
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      closeTrack();
      closeUpi();
    }
  });

  // Load the page's orders once so the modals can render from the same data.
  api.getMyOrders().then((data) => { orders = data; }).catch(() => { orders = []; });

  document.querySelectorAll('.btn-track').forEach((button) => {
    button.addEventListener('click', async () => {
      const orderId = button.getAttribute('data-order-id');
      if (orders.length === 0) {
        try { orders = await api.getMyOrders(); } catch (error) { showError(error); return; }
      }
      const order = orders.find((entry) => entry.orderId === orderId);
      if (!order) return;

      document.getElementById('track-subtitle').textContent =
        `${order.productName} · ${qty(order.requestedQty)} ${order.unitOfMeasure} · ₹${money(order.pledgedAmount)}`;
      document.getElementById('track-body').innerHTML = renderOrderTracking(order);
      trackModal.style.display = 'flex';
    });
  });

  document.querySelectorAll('.btn-edit-qty').forEach((button) => {
    button.addEventListener('click', async () => {
      const orderId = button.getAttribute('data-order-id');
      const currentQty = button.getAttribute('data-current-qty') || '';
      const unit = button.getAttribute('data-unit') || 'units';
      const input = window.prompt(`Enter new pledged quantity (${unit}):`, currentQty);
      if (input === null) return;

      const parsed = Number(input.trim());
      if (!Number.isFinite(parsed) || parsed <= 0) {
        showToast('Please enter a valid positive quantity.', 'error');
        return;
      }

      button.disabled = true;
      button.textContent = 'Updating...';
      try {
        await api.updateOrderQuantity(orderId, parsed);
        showToast('Order quantity updated.', 'success');
        await router.handleRoute();
      } catch (error) {
        showError(error);
        button.disabled = false;
        button.textContent = 'Edit Qty';
      }
    });
  });

  document.querySelectorAll('.btn-receive').forEach((button) => {
    button.addEventListener('click', async () => {
      const orderId = button.getAttribute('data-order-id');
      if (!window.confirm('Confirm that this delivery arrived in good condition? This cannot be undone.')) return;

      button.disabled = true;
      button.textContent = 'Confirming...';
      try {
        await api.updateDeliveryStatus(orderId, 'RECEIVED');
        showToast('Delivery receipt confirmed.', 'success');
        await router.handleRoute();
      } catch (error) {
        showError(error);
        button.disabled = false;
        button.textContent = 'Confirm Receipt';
      }
    });
  });

  function showUpiError(message) {
    const box = document.getElementById('upi-error');
    if (!box) return;
    box.style.display = 'block';
    box.textContent = message;
  }

  function renderApps(intent) {
    const container = document.getElementById('upi-apps');
    if (!container) return;
    container.innerHTML = intent.apps
      .map((app) => `
        <a class="upi-app" href="${app.uri}" rel="noopener">
          ${app.label}
        </a>
      `)
      .join('');
  }

  document.querySelectorAll('.btn-pay').forEach((button) => {
    button.addEventListener('click', async () => {
      activeOrderId = button.getAttribute('data-order-id');
      activeIntent = null;

      const loading = document.getElementById('upi-loading');
      const body = document.getElementById('upi-body');
      const errorBox = document.getElementById('upi-error');
      if (loading) { loading.style.display = 'block'; loading.textContent = 'Preparing your payment…'; }
      if (body) body.style.display = 'none';
      if (errorBox) errorBox.style.display = 'none';
      upiModal.style.display = 'flex';

      try {
        const intent = await api.getPaymentIntent(activeOrderId);
        activeIntent = intent;
        if (intent.mode === 'DEMO') {
          if (window.confirm(`Simulate a payment of ₹${money(intent.amount)}? No money will move.`)) {
            await api.request(`/api/orders/${activeOrderId}/payment`, { method: 'PATCH', body: { paymentStatus: 'SUBMITTED', simulate: true } });
            showToast('Demo payment submitted.', 'success');
            await router.handleRoute();
          }
          closeUpi();
          return;
        }
        document.getElementById('upi-amount').textContent = money(intent.amount);
        document.getElementById('upi-payee').textContent = intent.payeeName;
        document.getElementById('upi-vpa').textContent = intent.payeeVpa;
        renderApps(intent);
        if (loading) loading.style.display = 'none';
        if (body) body.style.display = 'block';
      } catch (error) {
        if (loading) loading.style.display = 'none';
        showUpiError(error.message || 'Could not prepare this payment.');
      }
    });
  });

  document.getElementById('btn-copy-vpa')?.addEventListener('click', async () => {
    if (!activeIntent) return;
    try {
      await navigator.clipboard.writeText(activeIntent.payeeVpa);
      showToast('UPI ID copied.', 'success');
    } catch (error) {
      showToast(`Copy failed. UPI ID: ${activeIntent.payeeVpa}`, 'error');
    }
  });

  document.getElementById('form-utr')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!activeOrderId) return;

    const button = document.getElementById('btn-submit-utr');
    const reference = document.getElementById('utr-input').value.trim();
    button.disabled = true;
    button.textContent = 'Submitting…';

    try {
      await api.submitPaymentReference(activeOrderId, reference);
      showToast('Payment reference submitted. The supplier verifies it next.', 'success');
      closeUpi();
      await router.handleRoute();
    } catch (error) {
      showError(error);
      button.disabled = false;
      button.textContent = "I've paid — submit reference";
    }
  });
}
