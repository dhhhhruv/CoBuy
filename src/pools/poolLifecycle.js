// ============================================================================
// File: src/pools/poolLifecycle.js
// Owner: Shaaz (Aggregation Engine)
// Purpose: Single source of truth for buying-pool status values, allowed
//          transitions, expiry handling and MOQ/overfill rules.
//
// Viva Note: Pool lifecycle rules live in exactly one module so that the
// order endpoint, discovery endpoint and pool CRUD cannot disagree about what
// "ACTIVE", "FULFILLED", "EXPIRED" or "CANCELLED" mean.
// ============================================================================

const { Prisma } = require('@prisma/client');
const { AppError } = require('../middleware/errorHandler');

/** Final status list (Decision 7 in docs/DECISIONS.md). */
const POOL_STATUSES = Object.freeze({
  ACTIVE: 'ACTIVE',
  FULFILLED: 'FULFILLED',
  EXPIRED: 'EXPIRED',
  CANCELLED: 'CANCELLED'
});

const POOL_STATUS_VALUES = Object.freeze(Object.values(POOL_STATUSES));

/**
 * Finite state machine for pools.
 * - ACTIVE is the only state that accepts new micro-orders.
 * - FULFILLED, EXPIRED and CANCELLED are terminal: no further transitions.
 */
const ALLOWED_TRANSITIONS = Object.freeze({
  ACTIVE: Object.freeze([POOL_STATUSES.FULFILLED, POOL_STATUSES.EXPIRED, POOL_STATUSES.CANCELLED]),
  FULFILLED: Object.freeze([]),
  EXPIRED: Object.freeze([]),
  CANCELLED: Object.freeze([])
});

/** Returns true when the pool is in a closed (non-orderable) state. */
function isTerminal(status) {
  return status !== POOL_STATUSES.ACTIVE;
}

/** Pure predicate used by controllers and tests. */
function canTransition(fromStatus, toStatus) {
  const allowed = ALLOWED_TRANSITIONS[fromStatus];
  if (!allowed) return false;
  return allowed.includes(toStatus);
}

/**
 * Throws a 409 when the requested status change is not part of the state machine.
 * Viva Note: 409 Conflict (not 400) because the request is well formed but
 * conflicts with the current state of the resource.
 */
function assertTransition(fromStatus, toStatus) {
  if (!canTransition(fromStatus, toStatus)) {
    throw new AppError(
      `Invalid pool status transition: ${fromStatus} -> ${toStatus}`,
      409,
      'INVALID_STATUS_TRANSITION'
    );
  }
}

/** True when the pool's expiration timestamp is at or before `now`. */
function isExpired(pool, now = new Date()) {
  if (!pool || !pool.expiration_time) return false;
  return new Date(pool.expiration_time).getTime() <= now.getTime();
}

const EXPIRE_SWEEP_INTERVAL_MS = 30 * 1000;
let lastSweepAtMs = 0;
let inFlightSweep = null;

/**
 * Expiry policy (Decision 7): lazy sweep checked whenever pools are read or
 * ordered on. A scheduled job is intentionally out of scope - the plan allowed
 * either approach and lazy checking needs no extra infrastructure.
 *
 * Security / Bot Resilience: Normal read traffic is throttled to at most one
 * UPDATE every 30 seconds (and concurrent calls share the same in-flight
 * promise) so a bot hitting GET /api/pools/nearby cannot flood MySQL with
 * write queries. Explicit `now` overrides or `{ force: true }` bypass the
 * throttle for deterministic tests and order-placement checks.
 *
 * Viva Note: the UPDATE is guarded by status = 'ACTIVE', so a FULFILLED pool
 * can never be flipped to EXPIRED by a late sweep.
 *
 * @returns {number} number of pools moved to EXPIRED (0 when throttled)
 */
async function expireStalePools(prisma, now, { force = false } = {}) {
  const hasExplicitNow = now !== undefined && now !== null;
  const effectiveNow = hasExplicitNow ? now : new Date();
  const bypassThrottle = force || hasExplicitNow;

  if (!bypassThrottle) {
    if (inFlightSweep) return inFlightSweep;
    const currentMs = Date.now();
    if (currentMs - lastSweepAtMs < EXPIRE_SWEEP_INTERVAL_MS) {
      return 0;
    }
  }

  const runSweep = async () => {
    // Compare expiration_time against the cutoff in epoch-second space so the
    // result is independent of the MySQL session timezone (TIMESTAMP columns are
    // read back as local wall-clock time, which a JS Date parameter would be
    // reinterpreted in — breaking the <= comparison on some hosts).
    const effectiveNowEpochSeconds = hasExplicitNow
      ? Math.floor(effectiveNow.getTime() / 1000)
      : Math.floor(Date.now() / 1000);
    const affected = hasExplicitNow
      ? await prisma.$executeRaw`
          UPDATE buying_pools
          SET status = CASE WHEN current_qty >= COALESCE(minimum_at_close, target_moq)
                            THEN 'FULFILLED' ELSE 'EXPIRED' END
          WHERE status = 'ACTIVE' AND UNIX_TIMESTAMP(expiration_time) <= ${effectiveNowEpochSeconds}
        `
      : await prisma.$executeRaw`
          UPDATE buying_pools
          SET status = CASE WHEN current_qty >= COALESCE(minimum_at_close, target_moq)
                            THEN 'FULFILLED' ELSE 'EXPIRED' END
          WHERE status = 'ACTIVE' AND expiration_time <= NOW()
        `;
    if (Number(affected) > 0) {
      const expiredIds = hasExplicitNow
        ? await prisma.$queryRaw`
            SELECT pool_id FROM buying_pools
            WHERE status = 'EXPIRED' AND UNIX_TIMESTAMP(expiration_time) <= ${effectiveNowEpochSeconds}
          `
        : await prisma.$queryRaw`
            SELECT pool_id FROM buying_pools
            WHERE status = 'EXPIRED' AND expiration_time <= NOW()
          `;
      if (expiredIds.length > 0) {
        const ids = expiredIds.map((r) => r.pool_id);
        await prisma.$executeRaw`
          UPDATE micro_orders
          SET fulfillment_state = 'POOL_EXPIRED'
          WHERE pool_id IN (${Prisma.join(ids)})
            AND fulfillment_state = 'PENDING_PLEDGE'
        `;
      }
    }
    if (!bypassThrottle) {
      lastSweepAtMs = Date.now();
    }
    return Number(affected) || 0;
  };

  if (bypassThrottle) {
    return runSweep();
  }

  inFlightSweep = runSweep().finally(() => {
    inFlightSweep = null;
  });
  return inFlightSweep;

}

/** Status implied by the aggregate quantity against the target MOQ. */
function statusForQuantity(currentQty, targetMoq) {
  return Number(currentQty) >= Number(targetMoq)
    ? POOL_STATUSES.FULFILLED
    : POOL_STATUSES.ACTIVE;
}

/**
 * Overfill policy (Decision 6): overfill is ALLOWED.
 *
 * Rationale: the MOQ is a supplier *minimum*, not a maximum. Rejecting a
 * kitchen because another kitchen's order landed first makes the outcome
 * dependent on request timing, and it would make the plan's own concurrency
 * example (350 kg + 100 kg + 100 kg) impossible. The pool simply becomes
 * FULFILLED and the surplus is reported as `overfillBy` so the UI can warn.
 */
function overfillBy(requestedQty, currentQty, targetMoq) {
  const projected = Number(currentQty) + Number(requestedQty);
  const surplus = projected - Number(targetMoq);
  return surplus > 0 ? Number(surplus.toFixed(2)) : 0;
}

/** Percentage of the target MOQ collected, capped at 100 for display. */
function progressPercentage(currentQty, targetMoq) {
  const target = Number(targetMoq);
  if (!target || target <= 0) return 0;
  const pct = (Number(currentQty) / target) * 100;
  return Number(Math.min(pct, 100).toFixed(1));
}

module.exports = {
  POOL_STATUSES,
  POOL_STATUS_VALUES,
  ALLOWED_TRANSITIONS,
  canTransition,
  assertTransition,
  isTerminal,
  isExpired,
  expireStalePools,
  statusForQuantity,
  overfillBy,
  progressPercentage
};
