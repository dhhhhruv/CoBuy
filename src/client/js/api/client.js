// ============================================================================
// File: src/client/js/api/client.js
// Owner: Debangshu (Frontend Lead)
// Purpose: HTTP client for docs/API_CONTRACT.md. Same-origin requests, Bearer
//          access tokens, automatic refresh-token rotation on 401, and
//          response normalisation so pages never depend on backend nesting.
// ============================================================================

const API_BASE_URL = window.location.protocol.startsWith('http')
  ? window.location.origin
  : 'http://localhost:5055';

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'NETWORK_ERROR', details = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function num(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeProduct(product) {
  return {
    productId: product.productId,
    productName: product.productName || product.name || '',
    unitOfMeasure: product.unitOfMeasure || '',
    category: product.category || '',
    supplierOfferCount: product.supplierOfferCount ?? 0
  };
}

function normalizeOffer(offer) {
  return {
    catalogueId: offer.catalogueId,
    supplierId: offer.supplierId,
    supplierName: offer.supplierName || '',
    productId: offer.productId,
    productName: offer.productName || '',
    unitOfMeasure: offer.unitOfMeasure || '',
    category: offer.category || '',
    pricePerUnit: num(offer.pricePerUnit),
    minOrderQty: num(offer.minOrderQty)
  };
}

function normalizeOrder(order, pool = null) {
  const product = pool?.product || {};
  return {
    orderId: order.orderId,
    revision: order.revision,
    editUntil: order.editUntil,
    paymentMode: order.paymentMode,
    supplierContactEmail: order.supplierContactEmail,
    supplierContactPhone: order.supplierContactPhone,
    kitchenContactEmail: order.kitchenContactEmail,
    kitchenContactPhone: order.kitchenContactPhone,
    poolId: order.poolId,
    restaurantId: order.restaurantId,
    restaurantName: order.restaurantName || '',
    productName: order.productName || product.productName || '',
    supplierName: order.supplierName || '',
    unitOfMeasure: order.unitOfMeasure || product.unitOfMeasure || '',
    pricePerUnit: num(order.pricePerUnit, num(pool?.pricePerUnit)),
    requestedQty: num(order.requestedQty),
    pledgedAmount: num(order.pledgedAmount),
    paymentStatus: order.paymentStatus || 'PENDING',
    paymentReference: order.paymentReference || null,
    deliveryStatus: order.deliveryStatus || 'PENDING',
    paidAt: order.paidAt || null,
    dispatchedAt: order.dispatchedAt || null,
    receivedAt: order.receivedAt || null,
    poolStatus: order.poolStatus || pool?.status || '',
    poolCurrentQty: order.poolCurrentQty === undefined ? null : num(order.poolCurrentQty),
    poolTargetMoq: order.poolTargetMoq === undefined ? null : num(order.poolTargetMoq),
    poolExpirationTime: order.poolExpirationTime || pool?.expirationTime || null,
    createdAt: order.createdAt
  };
}

function normalizePool(pool) {
  const product = pool.product || {};
  const supplier = pool.supplier || {};
  const normalized = {
    poolId: pool.poolId,
    catalogueId: pool.catalogueId,
    status: pool.status,
    productId: product.productId || pool.productId,
    productName: product.productName || pool.productName || '',
    unitOfMeasure: product.unitOfMeasure || pool.unitOfMeasure || '',
    category: product.category || '',
    supplierId: supplier.supplierId || pool.supplierId,
    supplierName: supplier.companyName || pool.supplierName || '',
    pricePerUnit: num(pool.pricePerUnit),
    targetMoq: num(pool.targetMoq),
    minimumAtClose: num(pool.minimumAtClose ?? pool.targetMoq),
    currentQty: num(pool.currentQty),
    progressPercentage: num(pool.progressPercentage),
    expirationTime: pool.expirationTime || null,
    distanceMeters: pool.distanceMeters === null || pool.distanceMeters === undefined
      ? null
      : num(pool.distanceMeters),
    isEligible: pool.isEligible !== false,
    participantCount: pool.participantCount ?? (pool.orders ? pool.orders.length : 0),
    supplierContactEmail: pool.supplierContactEmail || '',
    orders: []
  };

  normalized.orders = (pool.orders || []).map((order) => normalizeOrder(order, normalized));
  return normalized;
}

class ApiClient {
  constructor() {
    this.baseUrl = API_BASE_URL;
  }

  getToken() {
    return sessionStorage.getItem('cobuy_access') || localStorage.getItem('cobuy_token');
  }

  hasSession() {
    return Boolean(localStorage.getItem('cobuy_session') || localStorage.getItem('cobuy_refresh_token'));
  }

  setTokens({ token, accessToken } = {}) {
    const access = accessToken || token;
    if (!access) return;
    sessionStorage.setItem('cobuy_access', access);
    localStorage.setItem('cobuy_session', '1');
    localStorage.removeItem('cobuy_token');
    localStorage.removeItem('cobuy_refresh_token');
  }

  clearTokens() {
    sessionStorage.removeItem('cobuy_access');
    localStorage.removeItem('cobuy_session');
    localStorage.removeItem('cobuy_token');
    localStorage.removeItem('cobuy_refresh_token');
  }

  buildHeaders(withAuth = true) {
    const headers = { 'Content-Type': 'application/json', 'X-CoBuy-Session': 'browser' };
    const token = this.getToken();
    if (withAuth && token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  buildQuery(params = {}) {
    const query = new URLSearchParams();
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') query.set(key, value);
    });
    const encoded = query.toString();
    return encoded ? `?${encoded}` : '';
  }

  /**
   * Single request path for every endpoint.
   * On 401 it rotates the refresh token once and replays the request.
   */
  async request(path, { method = 'GET', body, auth = true, retry = true } = {}) {
    let response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.buildHeaders(auth),
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (error) {
      throw new ApiError(
        'Cannot reach the CoBuy API. Start the backend with "npm start".',
        { code: 'NETWORK_ERROR' }
      );
    }

    if (response.status === 401 && auth && retry && this.hasSession()) {
      const refreshed = await this.refreshSession();
      if (refreshed) {
        return this.request(path, { method, body, auth, retry: false });
      }
    }

    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch (error) {
        payload = null;
      }
    }

    if (!response.ok) {
      const apiError = payload?.error || {};
      if (response.status === 401 && auth) {
        this.clearTokens();
        window.dispatchEvent(new CustomEvent('cobuy:session-expired'));
      }
      throw new ApiError(apiError.message || `Request failed (HTTP ${response.status})`, {
        status: response.status,
        code: apiError.code || 'REQUEST_FAILED',
        details: apiError.details || null
      });
    }

    return payload ? payload.data : null;
  }

  async refreshSession() {
    const rotate = async () => {
      if (!this.hasSession()) return false;
      const legacy = localStorage.getItem('cobuy_refresh_token');
      const response = await fetch(`${this.baseUrl}/api/users/refresh`, {
        method: 'POST', headers: this.buildHeaders(false),
        body: JSON.stringify(legacy ? { refreshToken: legacy } : {})
      });
      if (!response.ok) {
        if ([400, 401].includes(response.status)) this.clearTokens();
        return false;
      }
      const payload = await response.json();
      this.setTokens(payload.data);
      return true;
    };
    return navigator.locks ? navigator.locks.request('cobuy-refresh', rotate) : rotate();
  }

  // --- Health ---------------------------------------------------------------
  /**
   * GET /health is intentionally outside the {data} envelope, so it is parsed
   * directly instead of going through request().
   */
  async getHealth() {
    try {
      const response = await fetch(`${this.baseUrl}/health`, { method: 'GET' });
      const payload = await response.json();
      return {
        status: payload.status || (response.ok ? 'healthy' : 'degraded'),
        database: payload.services?.database || 'UNKNOWN',
        apiServer: payload.services?.apiServer || 'UNKNOWN',
        uptimeSeconds: payload.uptimeSeconds ?? null,
        databaseError: payload.databaseError || null,
        httpStatus: response.status
      };
    } catch (error) {
      throw new ApiError('Cannot reach the CoBuy API.', { code: 'NETWORK_ERROR' });
    }
  }

  // --- Authentication -------------------------------------------------------
  /**
   * Resolves the provider's authorization URL. Throws with the API's message
   * (e.g. OAUTH_NOT_CONFIGURED) instead of bouncing the browser into JSON.
   */
  async startGoogleOAuth(role = 'restaurant_owner') {
    const data = await this.request(
      `/api/users/oauth/authorize${this.buildQuery({ provider: 'google', role })}`,
      { auth: false }
    );
    return data.authorizationUrl;
  }

  /** Redeems the one-time code the OAuth callback redirected back with. */
  async exchangeOAuthHandoff(handoff) {
    const data = await this.request('/api/users/oauth/handoff', {
      method: 'POST',
      auth: false,
      body: { handoff }
    });
    this.setTokens({ token: data.accessToken || data.token, refreshToken: data.refreshToken });
    return data;
  }

  async login(email, password) {
    const data = await this.request('/api/users/login', {
      method: 'POST',
      auth: false,
      body: { email, password }
    });
    this.setTokens({ token: data.accessToken || data.token, refreshToken: data.refreshToken });
    return data;
  }

  async register(username, email, password, roles) {
    return this.request('/api/users/register', {
      method: 'POST',
      auth: false,
      body: { username, email, password, roles }
    });
  }

  /**
   * Starts the forgot-password flow. The API answers the same way whether or
   * not the address exists, so the UI must not imply that an account was found.
   */
  async requestPasswordReset(email) {
    return this.request('/api/users/password-reset/request', {
      method: 'POST',
      auth: false,
      body: { email }
    });
  }

  /**
   * Public account deletion. No bearer token: a locked-out or uninstalled user
   * still has to be able to delete, so the email and password prove ownership.
   */
  async deleteAccount(email, password) {
    return this.request('/api/users/account-deletion', {
      method: 'POST',
      auth: false,
      body: { email, password }
    });
  }

  /** Redeems the single-use token from the emailed link. */
  async confirmPasswordReset(token, password) {
    return this.request('/api/users/password-reset/confirm', {
      method: 'POST',
      auth: false,
      body: { token, password }
    });
  }

  async getMe() {
    const data = await this.request('/api/users/me');
    return data.user;
  }

  async logout() {
    const refreshToken = localStorage.getItem('cobuy_refresh_token');
    if (this.hasSession()) {
      try {
        await this.request('/api/users/logout', {
          method: 'POST',
          auth: false,
          body: { refreshToken }
        });
      } catch (error) {
        // Local sign-out must succeed even if the revoke call fails.
      }
    }
    this.clearTokens();
  }

  // --- Profiles ------------------------------------------------------------
  async getMyRestaurants() {
    return this.request('/api/restaurants/me');
  }

  async createRestaurant(payload) {
    return this.request('/api/restaurants', { method: 'POST', body: payload });
  }

  async updateRestaurant(restaurantId, payload) {
    return this.request(`/api/restaurants/${restaurantId}`, { method: 'PATCH', body: payload });
  }

  async deleteRestaurant(restaurantId) {
    return this.request(`/api/restaurants/${restaurantId}`, { method: 'DELETE' });
  }

  async getMySupplier() {
    try {
      return await this.request('/api/suppliers/me');
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }

  async createSupplier(payload) {
    return this.request('/api/suppliers', { method: 'POST', body: payload });
  }

  async updateSupplier(supplierId, payload) {
    return this.request(`/api/suppliers/${supplierId}`, { method: 'PATCH', body: payload });
  }

  async deleteSupplier(supplierId) {
    return this.request(`/api/suppliers/${supplierId}`, { method: 'DELETE' });
  }

  // --- Products & catalogue ------------------------------------------------
  async getProducts() {
    const products = await this.request('/api/products', { auth: false });
    return products.map(normalizeProduct);
  }

  async createProduct(payload) {
    const product = await this.request('/api/products', { method: 'POST', body: payload });
    return normalizeProduct(product);
  }

  async updateProduct(productId, payload) {
    const product = await this.request(`/api/products/${productId}`, { method: 'PATCH', body: payload });
    return normalizeProduct(product);
  }

  async deleteProduct(productId) {
    return this.request(`/api/products/${productId}`, { method: 'DELETE' });
  }

  async getCatalogue(params = {}) {
    const offers = await this.request(`/api/catalogue${this.buildQuery(params)}`, { auth: false });
    return offers.map(normalizeOffer);
  }

  async getMyCatalogue() {
    const offers = await this.request('/api/catalogue/me');
    return offers.map(normalizeOffer);
  }

  async createOffer(payload) {
    const offer = await this.request('/api/catalogue', { method: 'POST', body: payload });
    return normalizeOffer(offer);
  }

  async updateOffer(catalogueId, payload) {
    const offer = await this.request(`/api/catalogue/${catalogueId}`, { method: 'PATCH', body: payload });
    return normalizeOffer(offer);
  }

  async deleteOffer(catalogueId) {
    return this.request(`/api/catalogue/${catalogueId}`, { method: 'DELETE' });
  }

  // --- Pools ---------------------------------------------------------------
  async getPools(params = {}) {
    const pools = await this.request(`/api/pools${this.buildQuery(params)}`, { auth: false });
    return pools.map(normalizePool);
  }

  // 5200 m is the pledge radius: browsing never hides a pool a kitchen may join.
  async getNearbyPools(lat = 12.9716, lng = 77.5946, radius = 5200, status = 'ACTIVE') {
    const pools = await this.request(
      `/api/pools/nearby${this.buildQuery({ lat, lng, radius, status })}`,
      { auth: false }
    );
    return pools.map(normalizePool);
  }

  /**
   * Pool detail. Coordinates let the API return distanceMeters/isEligible so
   * the UI can gate pledging before the order is attempted, and the bearer
   * token lets a participant or the supplier read the micro-order list.
   */
  async getPoolById(poolId, coords = {}) {
    const query = this.buildQuery({ lat: coords.lat, lng: coords.lng });
    const pool = await this.request(`/api/pools/${poolId}${query}`);
    return normalizePool(pool);
  }

  async createPool(payload) {
    const pool = await this.request('/api/pools', { method: 'POST', body: payload });
    return normalizePool(pool);
  }

  async cancelPool(poolId) {
    const pool = await this.request(`/api/pools/${poolId}/cancel`, { method: 'POST' });
    return normalizePool(pool);
  }

  // --- Micro-orders --------------------------------------------------------
  async placeMicroOrder(poolId, requestedQty) {
    return this.request('/api/orders', {
      method: 'POST',
      body: { poolId, requestedQty: Number(requestedQty) }
    });
  }

  async updateOrderQuantity(orderId, requestedQty) {
    const order = await this.request(`/api/orders/${orderId}`, {
      method: 'PATCH',
      body: { requestedQty: Number(requestedQty) }
    });
    return normalizeOrder(order);
  }

  async getMyOrders() {
    const orders = await this.request('/api/orders/my');
    return orders.map((order) => normalizeOrder(order));
  }

  async getPoolOrders(poolId) {
    const data = await this.request(`/api/orders/pool/${poolId}`);
    return {
      ...data,
      orders: (data.orders || []).map((order) => normalizeOrder(order))
    };
  }

  /** UPI payee details plus app deep links for one order's exact amount. */
  async getPaymentIntent(orderId) {
    return this.request(`/api/orders/${orderId}/payment-intent`, { method: 'POST' });
  }

  async updatePaymentStatus(orderId, paymentStatus, paymentReference) {
    const order = await this.request(`/api/orders/${orderId}/payment`, {
      method: 'PATCH',
      body: paymentReference ? { paymentStatus, paymentReference } : { paymentStatus }
    });
    return normalizeOrder(order);
  }

  /** Kitchen declares the UPI transfer it already made (stored as SUBMITTED). */
  async submitPaymentReference(orderId, paymentReference) {
    return this.updatePaymentStatus(orderId, 'SUBMITTED', paymentReference);
  }

  async updateDeliveryStatus(orderId, deliveryStatus) {
    const order = await this.request(`/api/orders/${orderId}/delivery`, {
      method: 'PATCH',
      body: { deliveryStatus }
    });
    return normalizeOrder(order);
  }
}

export const api = new ApiClient();
