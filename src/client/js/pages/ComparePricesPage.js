// ============================================================================
// File: src/client/js/pages/ComparePricesPage.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Read-only "cheapest near me" view grouped by product, so kitchens
//          can see competing suppliers for the same item side by side.
// ============================================================================

import { api } from '../api/client.js';
import { store } from '../state.js';
import { escapeHtml } from '../utils/html.js';

const money = (value) => Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const distanceLabel = (meters) => {
  const value = Number(meters);
  if (!Number.isFinite(value)) return '—';
  return value >= 1000 ? `${(value / 1000).toFixed(1)} km` : `${Math.round(value)} m`;
};

export async function renderComparePricesPage() {
  const pools = (await api.getNearbyPools(store.location.latitude, store.location.longitude, 10000, 'ACTIVE'))
    .map((pool) => ({
      ...pool,
      poolId: escapeHtml(pool.poolId),
      productName: escapeHtml(pool.productName),
      supplierName: escapeHtml(pool.supplierName),
      unitOfMeasure: escapeHtml(pool.unitOfMeasure)
    }));

  // One group per shared product definition. Different suppliers' pools for the
  // same product land here together; nothing merges across companies.
  const groups = new Map();
  for (const pool of pools) {
    const key = pool.productId || pool.productName.toLowerCase();
    if (!groups.has(key)) {
      groups.set(key, {
        productId: pool.productId,
        productName: pool.productName,
        unitOfMeasure: pool.unitOfMeasure,
        offers: []
      });
    }
    groups.get(key).offers.push(pool);
  }

  const rows = [...groups.values()]
    .map((group) => ({
      ...group,
      offers: group.offers.sort((a, b) => a.pricePerUnit - b.pricePerUnit)
    }))
    .sort((a, b) => a.offers[0].pricePerUnit - b.offers[0].pricePerUnit);

  return `
    <div class="container">
      <div style="margin-bottom: 2rem;">
        <h1 class="page-title">Cheapest Near Me</h1>
        <p style="color: var(--text-2); margin-top: 0.25rem;">
          Active pools within 10 km of <strong>${escapeHtml(store.location.address)}</strong>, grouped by product and sorted by unit price.
        </p>
      </div>

      ${rows.length === 0 ? `
        <div class="card" style="text-align: center; padding: 3rem;">
          <h3>No active pools nearby</h3>
          <p style="color: var(--text-2); margin-top: 0.5rem;">Widen your search from Pool Discovery, or ask a supplier to launch a pool.</p>
          <a href="#/pools" class="btn btn-primary" style="margin-top: 1.25rem;">Open Pool Discovery</a>
        </div>
      ` : `
        <div style="display: flex; flex-direction: column; gap: 1.25rem;">
          ${rows.map((group) => {
            const cheapest = group.offers[0];
            const highest = group.offers[group.offers.length - 1];
            return `
              <div class="card">
                <div style="display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; flex-wrap: wrap; margin-bottom: 0.9rem;">
                  <div>
                    <h3 style="font-size: 1.15rem; font-weight: 800;">${group.productName}</h3>
                    <p style="font-size: 0.78rem; color: var(--text-2); margin-top: 0.15rem;">
                      ${group.offers.length} active pool${group.offers.length === 1 ? '' : 's'} · per ${group.unitOfMeasure}
                    </p>
                  </div>
                  <div style="text-align: right;">
                    <div style="font-size: 0.72rem; color: var(--text-2); text-transform: uppercase;">Cheapest</div>
                    <div style="font-size: 1.35rem; font-weight: 800; color: var(--accent);">₹${money(cheapest.pricePerUnit)}</div>
                    ${group.offers.length > 1
                      ? `<div style="font-size: 0.72rem; color: var(--text-2);">Saves ₹${money(highest.pricePerUnit - cheapest.pricePerUnit)} / ${group.unitOfMeasure} vs the top offer</div>`
                      : ''}
                  </div>
                </div>

                <div class="table-container">
                  <table class="table">
                    <thead>
                      <tr>
                        <th>Supplier</th>
                        <th>Price / ${group.unitOfMeasure}</th>
                        <th>Distance</th>
                        <th>Pool Progress</th>
                        <th>Closes</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      ${group.offers.map((pool, index) => `
                        <tr>
                          <td>
                            <strong>${pool.supplierName}</strong>
                            ${index === 0 ? '<span class="badge badge-status-fulfilled" style="margin-left: 0.4rem;">CHEAPEST</span>' : ''}
                          </td>
                          <td style="font-weight: 700; color: ${index === 0 ? 'var(--accent)' : 'var(--text)'};">
                            ₹${money(pool.pricePerUnit)}
                          </td>
                          <td>${distanceLabel(pool.distanceMeters)}</td>
                          <td>${Number(pool.progressPercentage || 0).toFixed(0)}% of MOQ</td>
                          <td style="font-size: 0.78rem; color: var(--text-2);">
                            ${pool.expirationTime ? new Date(pool.expirationTime).toLocaleDateString() : '—'}
                          </td>
                          <td>
                            <a href="#/pools/${pool.poolId}" class="btn btn-outline btn-sm">View Pool</a>
                          </td>
                        </tr>
                      `).join('')}
                    </tbody>
                  </table>
                </div>
              </div>
            `;
          }).join('')}
        </div>

        <div class="card" style="margin-top: 2rem; background: var(--bg);">
          <p style="font-size: 0.825rem; color: var(--text-2); line-height: 1.6;">
            This view is read-only. Each row is a separate pool owned by a separate company — prices are shown side by
            side but pools never merge across suppliers. A kitchen may pledge into two pools for the same product.
          </p>
        </div>
      `}
    </div>
  `;
}
