// ============================================================================
// File: src/client/js/components/OrderTracking.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Food-delivery-style order timeline built from the order's recorded
//          state transitions (pledge, pool fulfilment, payment, dispatch, receipt).
//
// Viva Note: every step is derived from persisted columns, never from a client
// timer. There is no GPS feed, so this is milestone tracking, not live location.
// ============================================================================

import { escapeHtml } from '../utils/html.js';

const dateTime = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '');

function stepState(done, current) {
  if (done) return 'done';
  if (current) return 'current';
  return 'pending';
}

export function renderOrderTracking(order) {
  if (['EXPIRED','CANCELLED'].includes(order.poolStatus)) {
    return `<p><strong>${order.poolStatus === 'EXPIRED' ? 'Expired' : 'Cancelled'}</strong> · No payment due.</p>`;
  }
  const paid = order.paymentStatus === 'PAID';
  const submitted = order.paymentStatus === 'SUBMITTED';
  const dispatched = order.deliveryStatus === 'DISPATCHED' || order.deliveryStatus === 'RECEIVED';
  const received = order.deliveryStatus === 'RECEIVED';
  const fulfilled = order.poolStatus === 'FULFILLED';

  const steps = [
    {
      label: 'Order pledged',
      detail: `${Number(order.requestedQty || 0)} ${escapeHtml(order.unitOfMeasure)} · ₹${Number(order.pledgedAmount || 0).toFixed(2)}`,
      at: order.createdAt,
      state: 'done'
    },
    {
      label: 'Pool fulfilled',
      detail: fulfilled ? 'Supplier minimum covered — terms locked' : `Waiting for the pool to fill (${order.poolStatus || 'ACTIVE'})`,
      at: null,
      state: stepState(fulfilled, !fulfilled)
    },
    {
      label: order.paymentMode === 'DEMO' ? 'Simulated payment' : 'Payment',
      detail: paid
        ? `Verified${order.paymentReference ? ` · UTR ${escapeHtml(order.paymentReference)}` : ''}`
        : submitted
          ? `Submitted · UTR ${escapeHtml(order.paymentReference) || '—'} · awaiting supplier verification`
          : 'Not paid yet',
      at: order.paidAt,
      state: stepState(paid, submitted || (!paid && fulfilled))
    },
    {
      label: 'Dispatched',
      detail: dispatched ? 'Handed over to delivery' : paid ? 'Ready for the supplier to dispatch' : 'Unlocks after payment',
      at: order.dispatchedAt,
      state: stepState(dispatched, paid && !dispatched)
    },
    {
      label: 'Delivered & received',
      detail: received ? 'Kitchen confirmed receipt' : dispatched ? 'Awaiting your confirmation' : 'Not delivered yet',
      at: order.receivedAt,
      state: stepState(received, dispatched && !received)
    }
  ];

  return `
    <ol class="order-track">
      ${steps
        .map(
          (step) => `
            <li class="order-track__step order-track__step--${step.state}">
              <span class="order-track__dot"></span>
              <div>
                <div class="order-track__label">${step.label}</div>
                <div class="order-track__detail">${step.detail}</div>
                ${step.at ? `<div class="order-track__time">${dateTime(step.at)}</div>` : ''}
              </div>
            </li>
          `
        )
        .join('')}
    </ol>
  `;
}
