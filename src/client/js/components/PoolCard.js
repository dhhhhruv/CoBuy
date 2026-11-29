// ============================================================================
// File: src/client/js/components/PoolCard.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Pool summary card for discovery and dashboards.
// ============================================================================

import { renderMOQProgressBar } from './MOQProgressBar.js';
import { escapeHtml } from '../utils/html.js';

const fmtMoney = (value) => Number(value || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
const fmtDistance = (meters) => {
  const m = Number(meters || 0);
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
};

function expiryLabel(iso) {
  if (!iso) return 'No expiry set';
  const ms = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(ms)) return 'No expiry set';
  if (ms <= 0) return 'Expired';
  const hours = Math.floor(ms / 3600000);
  if (hours < 1) return `Closes in ${Math.max(1, Math.floor(ms / 60000))} min`;
  if (hours < 48) return `Closes in ${hours} h`;
  return `Closes ${new Date(iso).toLocaleDateString()}`;
}

export function renderPoolCard(pool) {
  const status = escapeHtml(pool.status || 'ACTIVE');
  const productName = escapeHtml(pool.productName);
  const supplierName = escapeHtml(pool.supplierName);
  const unitOfMeasure = escapeHtml(pool.unitOfMeasure);
  const poolId = escapeHtml(pool.poolId);
  const detailPath = escapeHtml(pool.detailPath || `/pools/${pool.poolId}`);

  const statusClass = `badge-status-${String(pool.status || 'ACTIVE').toLowerCase()}`;
  const isActive = pool.status === 'ACTIVE';
  // Discovery can be widened to 10 km, but pledging stays a 5 km rule (plus the
  // 200 m GPS buffer the server also applies). Saying so on the card avoids a
  // filled pledge form that the API then rejects.
  const outsidePledgeZone = pool.distanceMeters != null && Number(pool.distanceMeters) > 5200;

  return `
    <div class="card" data-pool-id="${poolId}" style="display: flex; flex-direction: column; gap: 0.9rem;">
      <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 0.75rem;">
        <div>
          <h3 style="font-size: 1.15rem; font-weight: 800; letter-spacing: -0.01em;">${productName}</h3>
          <div style="font-size: 0.78rem; color: var(--text-2); margin-top: 0.15rem;">
            ${supplierName}
          </div>
        </div>
        <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 0.4rem;">
          <span class="badge ${statusClass}">${status}</span>
          ${pool.distanceMeters != null ? `<span style="font-size: 0.72rem; color: var(--text-2);">${fmtDistance(pool.distanceMeters)} away</span>` : ''}
        </div>
      </div>

      <div style="display: flex; align-items: baseline; gap: 0.4rem;">
        <span style="font-size: 1.45rem; font-weight: 800; color: var(--accent);">₹${fmtMoney(pool.pricePerUnit)}</span>
        <span style="font-size: 0.78rem; color: var(--text-2);">per ${unitOfMeasure}</span>
      </div>

      ${renderMOQProgressBar(pool)}

      <div style="display: flex; justify-content: space-between; align-items: center; font-size: 0.78rem; color: var(--text-2);">
        <span>${supplierName ? `${supplierName} wholesale offer` : 'Wholesale offer'}</span>
        <span>${expiryLabel(pool.expirationTime)}</span>
      </div>

      ${outsidePledgeZone
        ? '<div class="form-help" style="color: var(--chip-text);">Outside the 5 km pledge zone — viewing only.</div>'
        : ''}

      <a href="#${detailPath}" class="btn ${isActive && !outsidePledgeZone ? 'btn-primary' : 'btn-outline'}" style="text-align: center;">
        ${isActive
          ? (outsidePledgeZone ? 'View Pool (outside 5 km)' : 'Join Pool & Pledge Qty')
          : 'View Pool Details'}
      </a>
    </div>
  `;
}
