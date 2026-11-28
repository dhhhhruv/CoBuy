// ============================================================================
// File: src/client/js/components/LocationPicker.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Map-based location selection with address search, used instead of
//          asking people to type latitude/longitude by hand.
//
// Provider: Leaflet + OpenStreetMap tiles + Nominatim geocoding. They need no
// API key or billing account, so the demo works out of the box. The component
// only writes into the existing numeric inputs, so swapping the tile layer (or
// Google Maps, with a key) does not change how the forms submit.
//
// If the CDN cannot be reached, the map area explains that and the numeric
// lat/lng inputs below remain the fallback, so a form is never unusable.
// ============================================================================

import { escapeHtml } from '../utils/html.js';

const LEAFLET_CSS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
const LEAFLET_JS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
const NOMINATIM = 'https://nominatim.openstreetmap.org';

let leafletPromise = null;

function loadLeaflet() {
  if (window.L) return Promise.resolve(window.L);
  if (leafletPromise) return leafletPromise;

  leafletPromise = new Promise((resolve, reject) => {
    if (!document.querySelector(`link[data-cobuy-leaflet]`)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = LEAFLET_CSS;
      link.dataset.cobuyLeaflet = 'css';
      document.head.appendChild(link);
    }

    const script = document.createElement('script');
    script.src = LEAFLET_JS;
    script.async = true;
    script.onload = () => (window.L ? resolve(window.L) : reject(new Error('Leaflet failed to initialise')));
    script.onerror = () => reject(new Error('Could not load the map library'));
    document.head.appendChild(script);
  });

  return leafletPromise;
}

/** Markup for a picker. `lat`/`lng` pre-fill the pin. */
export function renderLocationPicker({ id, lat, lng, label = 'Pick your location on the map' }) {
  return `
    <div class="location-picker" id="${id}-picker">
      <div class="location-picker__heading">
        <span class="form-label" style="margin-bottom: 0;">${label}</span>
        <button type="button" class="btn btn-outline btn-sm" id="${id}-locate">Use my location</button>
      </div>

      <div class="location-picker__search">
        <input type="text" id="${id}-search" class="form-control"
               placeholder="Search an area, street or landmark" autocomplete="off">
        <button type="button" class="btn btn-outline btn-sm" id="${id}-search-btn">Search</button>
      </div>
      <div class="location-picker__results" id="${id}-results"></div>

      <div class="location-picker__map" id="${id}-map" data-lat="${lat}" data-lng="${lng}">
        <div class="location-picker__placeholder">Loading map…</div>
      </div>

      <div class="location-picker__meta">
        <span id="${id}-readout">Pinned: ${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}</span>
        <a id="${id}-external" href="#" target="_blank" rel="noopener">Open in Google Maps ↗</a>
      </div>
      <p class="location-picker__hint">
        Tap the map or drag the pin to fine-tune. Address search and tiles by
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>.
      </p>
    </div>
  `;
}

/**
 * Wires a rendered picker to the lat/lng inputs and (optionally) an address input.
 * @param {object} options
 * @param {string} options.id                picker id used in renderLocationPicker
 * @param {string} options.latInputId        id of the numeric latitude input
 * @param {string} options.lngInputId        id of the numeric longitude input
 * @param {string} [options.addressInputId]  id of a text address input to fill
 */
export function mountLocationPicker({ id, latInputId, lngInputId, addressInputId }) {
  const mapEl = document.getElementById(`${id}-map`);
  const searchInput = document.getElementById(`${id}-search`);
  const resultsEl = document.getElementById(`${id}-results`);
  const readout = document.getElementById(`${id}-readout`);
  const external = document.getElementById(`${id}-external`);
  const latInput = document.getElementById(latInputId);
  const lngInput = document.getElementById(lngInputId);
  const addressInput = addressInputId ? document.getElementById(addressInputId) : null;

  if (!mapEl || !latInput || !lngInput) return;

  let lat = Number(latInput.value);
  let lng = Number(lngInput.value);
  let map = null;
  let marker = null;
  let settled = false;

  const sync = (nextLat, nextLng, { reverse = false } = {}) => {
    lat = Number(nextLat);
    lng = Number(nextLng);
    latInput.value = lat.toFixed(6);
    lngInput.value = lng.toFixed(6);
    if (readout) readout.textContent = `Pinned: ${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    if (external) {
      external.href = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
    }
    if (map && marker) marker.setLatLng([lat, lng]);
    if (map) map.panTo([lat, lng]);
    if (reverse) reverseLookup(lat, lng);
  };

  async function reverseLookup(latitude, longitude) {
    // Only fill an empty street address: never overwrite what the person typed.
    if (!addressInput || addressInput.value.trim()) return;
    try {
      const res = await fetch(
        `${NOMINATIM}/reverse?format=jsonv2&lat=${latitude}&lon=${longitude}&zoom=18`,
        { headers: { Accept: 'application/json' } }
      );
      if (!res.ok) return;
      const data = await res.json();
      if (data?.display_name && addressInput.value.trim() === '') {
        addressInput.value = data.display_name;
      }
    } catch (error) {
      // Reverse geocoding is a convenience; the pinned coordinates still work.
    }
  }

  function clearResults() {
    if (resultsEl) resultsEl.innerHTML = '';
  }

  async function search(query) {
    if (!query || !resultsEl) return;
    resultsEl.innerHTML = '<div class="location-picker__status">Searching…</div>';
    try {
      const res = await fetch(
        `${NOMINATIM}/search?format=jsonv2&limit=5&addressdetails=0&q=${encodeURIComponent(query)}`,
        { headers: { Accept: 'application/json' } }
      );
      if (!res.ok) throw new Error('Search failed');
      const places = await res.json();
      if (!Array.isArray(places) || places.length === 0) {
        resultsEl.innerHTML = '<div class="location-picker__status">No matches. Try a nearby landmark or street.</div>';
        return;
      }
      resultsEl.innerHTML = places
        .map(
          (place, index) => `
            <button type="button" class="location-picker__result" data-index="${index}">
              ${escapeHtml(place.display_name)}
            </button>
          `
        )
        .join('');
      resultsEl.querySelectorAll('.location-picker__result').forEach((button, index) => {
        button.addEventListener('click', () => {
          const place = places[index];
          sync(place.lat, place.lon);
          if (map) map.setZoom(16);
          if (addressInput) addressInput.value = place.display_name;
          clearResults();
        });
      });
    } catch (error) {
      resultsEl.innerHTML = '<div class="location-picker__status">Address search is unavailable. Tap the map instead.</div>';
    }
  }

  const runSearch = () => search(searchInput?.value.trim());
  document.getElementById(`${id}-search-btn`)?.addEventListener('click', runSearch);
  searchInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      runSearch();
    }
  });

  document.getElementById(`${id}-locate`)?.addEventListener('click', () => {
    if (!navigator.geolocation) {
      if (resultsEl) resultsEl.innerHTML = '<div class="location-picker__status">This browser does not share location.</div>';
      return;
    }
    if (resultsEl) resultsEl.innerHTML = '<div class="location-picker__status">Finding you…</div>';
    navigator.geolocation.getCurrentPosition(
      (position) => {
        sync(position.coords.latitude, position.coords.longitude, { reverse: true });
        if (map) map.setZoom(16);
        clearResults();
      },
      () => {
        if (resultsEl) {
          resultsEl.innerHTML = '<div class="location-picker__status">Location permission was declined. Search or tap the map instead.</div>';
        }
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  });

  loadLeaflet()
    .then((L) => {
      if (settled) return;
      mapEl.innerHTML = '';
      map = L.map(mapEl, { scrollWheelZoom: false }).setView([lat, lng], 15);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors'
      }).addTo(map);
      marker = L.marker([lat, lng], { draggable: true }).addTo(map);

      marker.on('dragend', () => {
        const position = marker.getLatLng();
        sync(position.lat, position.lng, { reverse: true });
      });
      map.on('click', (event) => sync(event.latlng.lat, event.latlng.lng, { reverse: true }));
      // The card may start hidden/animating; Leaflet needs a nudge to size.
      setTimeout(() => map && map.invalidateSize(), 200);
      sync(lat, lng);
    })
    .catch(() => {
      settled = true;
      mapEl.innerHTML = `
        <div class="location-picker__placeholder">
          The map could not load. Enter the latitude and longitude below, or retry when you are online.
        </div>
      `;
    });
}
