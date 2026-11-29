// ============================================================================
// File: src/client/js/components/LocationPicker.js
// Owner: Debangshu (Frontend Lead)
// Purpose: Map-based location selection with address autocomplete, used instead
//          of asking people to type latitude/longitude by hand.
//
// Provider: Leaflet + OpenStreetMap tiles + Photon (photon.komoot.io) for
// geocoding. None of them need an API key or a billing account, so the demo and
// production both work without Google Maps.
//
// The interaction model is the one Swiggy and Zomato use: the pin is fixed to
// the centre of the map and you drag the map underneath it, so a lane that has
// no address in the geocoder still produces exact coordinates from
// map.getCenter(). The picker only writes into the existing numeric inputs, so
// the forms submit exactly what they did before.
//
// If the CDN cannot be reached, the map area explains that and the numeric
// lat/lng inputs below remain the fallback, so a form is never unusable.
// ============================================================================

import { escapeHtml } from '../utils/html.js';

const LEAFLET_CSS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
const LEAFLET_JS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
// Photon is OSM-based, free and keyless. It is a fair-use public endpoint: fine
// for this app's traffic, but heavy production traffic should self-host it or
// point PHOTON at a paid/self-hosted instance.
const PHOTON = 'https://photon.komoot.io';
// OpenStreetMap's own tile server (tile.openstreetmap.org) answers requests
// carrying a Referer with a cacheable "Access blocked" placeholder, which is
// what the map used to show. The French OSM community's HOT tiles are the same
// OSM data, need no key, and serve normally, so use those instead.
const TILE_URL = 'https://{s}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png';
const SEARCH_DEBOUNCE_MS = 300;
const ADDRESS_DEBOUNCE_MS = 400;
const MIN_QUERY_LENGTH = 3;
const MAX_RESULTS = 5;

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

/** Turns a Photon GeoJSON feature into one readable line. */
function featureLabel(feature) {
  const props = feature?.properties || {};
  const parts = [
    props.name,
    props.housenumber && props.street ? `${props.housenumber} ${props.street}` : props.street,
    props.locality,
    props.suburb,
    props.district,
    props.city || props.town || props.village,
    props.county,
    props.state,
    props.postcode,
    props.country
  ].filter(Boolean);
  return [...new Set(parts)].join(', ');
}

function featureCoordinates(feature) {
  const [lng, lat] = feature?.geometry?.coordinates || [];
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

/** One Photon query. The lat/lon bias is soft, so far-away matches still come back. */
async function fetchPhoton(query, centre, limit) {
  const url = `${PHOTON}/api/?q=${encodeURIComponent(query)}` +
    `&lat=${centre.lat.toFixed(5)}&lon=${centre.lng.toFixed(5)}&limit=${limit}`;
  const response = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error('Search failed');
  const data = await response.json();
  return Array.isArray(data?.features) ? data.features : [];
}

/** Photon returns the same place from several layers; keep one row per coordinate. */
function dedupeFeatures(features) {
  const seen = new Set();
  return features.filter((feature) => {
    const coordinates = featureCoordinates(feature);
    if (!coordinates) return false;
    const key = `${coordinates.lat.toFixed(5)},${coordinates.lng.toFixed(5)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Markup for a picker. `lat`/`lng` pre-fill the map centre. */
export function renderLocationPicker({ id, lat, lng, label = 'Pick your location on the map' }) {
  return `
    <div class="location-picker" id="${id}-picker">
      <div class="location-picker__heading">
        <span class="form-label" style="margin-bottom: 0;">${label}</span>
        <button type="button" class="btn btn-outline btn-sm" id="${id}-locate">Use my location</button>
      </div>

      <div class="location-picker__search">
        <input type="text" id="${id}-search" class="form-control"
               placeholder="Search an area, street or landmark" autocomplete="off"
               role="combobox" aria-autocomplete="list" aria-expanded="false"
               aria-controls="${id}-results">
        <button type="button" class="btn btn-outline btn-sm" id="${id}-search-btn">Search</button>
      </div>
      <div class="location-picker__results" id="${id}-results" role="listbox"></div>

      <div class="location-picker__map" id="${id}-map" data-lat="${lat}" data-lng="${lng}">
        <div class="location-picker__placeholder">Loading map…</div>
        <div class="location-picker__pin" aria-hidden="true">
          <span class="location-picker__pin-head"></span>
          <span class="location-picker__pin-tip"></span>
        </div>
        <div class="location-picker__crosshair" aria-hidden="true"></div>
      </div>

      <div class="location-picker__meta">
        <span id="${id}-readout">Pinned: ${Number(lat).toFixed(5)}, ${Number(lng).toFixed(5)}</span>
        <span id="${id}-accuracy"></span>
        <a id="${id}-external" href="#" target="_blank" rel="noopener">Open in Google Maps ↗</a>
      </div>
      <p class="location-picker__hint">
        Drag the map — the pin marks the exact spot you picked. Address search and
        tiles by <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>,
        search by <a href="https://photon.komoot.io" target="_blank" rel="noopener">Photon</a>.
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
 * @param {boolean} [options.autoLocate]     ask the browser for position on mount
 */
export function mountLocationPicker({ id, latInputId, lngInputId, addressInputId, autoLocate = true }) {
  const mapEl = document.getElementById(`${id}-map`);
  const searchInput = document.getElementById(`${id}-search`);
  const resultsEl = document.getElementById(`${id}-results`);
  const readout = document.getElementById(`${id}-readout`);
  const accuracyEl = document.getElementById(`${id}-accuracy`);
  const external = document.getElementById(`${id}-external`);
  const latInput = document.getElementById(latInputId);
  const lngInput = document.getElementById(lngInputId);
  const addressInput = addressInputId ? document.getElementById(addressInputId) : null;

  if (!mapEl || !latInput || !lngInput) return;

  let lat = Number(latInput.value);
  let lng = Number(lngInput.value);
  let map = null;
  let accuracyCircle = null;
  let accuracyMeters = null;
  // Set while we write the address ourselves, so a moveend refresh never
  // stomps text the person typed by hand.
  let addressIsOurs = !addressInput || !addressInput.value.trim();
  // When the user picks a search result, the map pans to that coordinate and
  // fires `moveend`. Skip one reverse lookup so Photon /reverse does not
  // overwrite the exact place name the user just selected.
  let skipNextReverseLookup = false;

  const setStatus = (message) => {
    if (resultsEl) resultsEl.innerHTML = `<div class="location-picker__status">${escapeHtml(message)}</div>`;
  };

  const clearResults = () => {
    if (!resultsEl) return;
    resultsEl.innerHTML = '';
    searchInput?.setAttribute('aria-expanded', 'false');
  };

  /** Writes coordinates everywhere except the map — the map owns the centre. */
  const applyCentre = (nextLat, nextLng) => {
    if (!Number.isFinite(nextLat) || !Number.isFinite(nextLng)) return;
    lat = Number(nextLat);
    lng = Number(nextLng);
    latInput.value = lat.toFixed(6);
    lngInput.value = lng.toFixed(6);
    if (readout) readout.textContent = `Pinned: ${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    if (accuracyEl) {
      accuracyEl.textContent = accuracyMeters ? `GPS accuracy ±${Math.round(accuracyMeters)} m` : '';
    }
    if (external) {
      external.href = `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
    }
  };

  /** Moves the map; moveend then calls applyCentre, so there is one source of truth. */
  const moveTo = (nextLat, nextLng, zoom) => {
    if (!Number.isFinite(nextLat) || !Number.isFinite(nextLng)) return;
    if (map) {
      const target = [nextLat, nextLng];
      if (zoom) map.setView(target, zoom);
      else map.panTo(target);
    } else {
      applyCentre(nextLat, nextLng);
    }
  };

  let addressTimer = null;
  const scheduleAddressLookup = (latitude, longitude) => {
    if (!addressInput) return;
    if (!addressIsOurs && addressInput.value.trim()) return;
    clearTimeout(addressTimer);
    addressTimer = setTimeout(() => reverseLookup(latitude, longitude), ADDRESS_DEBOUNCE_MS);
  };

  async function reverseLookup(latitude, longitude) {
    try {
      const res = await fetch(
        `${PHOTON}/reverse?lat=${latitude}&lon=${longitude}&limit=1`,
        { headers: { Accept: 'application/json' } }
      );
      if (!res.ok) return;
      const data = await res.json();
      const label = featureLabel((data?.features || [])[0]);
      if (label && addressInput && (addressIsOurs || !addressInput.value.trim())) {
        addressInput.value = label;
        addressIsOurs = true;
      }
    } catch (error) {
      // Reverse geocoding is a convenience; the pinned coordinates still work.
    }
  }

  /** Photon autocomplete, biased to wherever the map is currently looking. */
  async function search(query) {
    if (!resultsEl) return;
    const trimmed = query.trim();
    if (trimmed.length < MIN_QUERY_LENGTH) {
      clearResults();
      return;
    }

    const centre = map ? map.getCenter() : { lat, lng };
    setStatus('Searching…');
    try {
      const tokens = trimmed.toLowerCase().split(/[\s,]+/).filter((token) => token.length >= 3);
      const primary = dedupeFeatures(await fetchPhoton(trimmed, centre, 10));
      let features = primary;

      // Photon silently drops words it cannot match: "stanza living huelva
      // house" comes back as unrelated Stanza Living houses, because no branch
      // in Huelva is indexed. When a typed word appears in none (or almost
      // none) of the results, it is the word doing the discriminating - the
      // city - so query it on its own and show those hits first.
      const completeMatch = primary.some((feature) => {
        const label = featureLabel(feature).toLowerCase();
        return tokens.every((token) => label.includes(token));
      });

      if (tokens.length > 1 && primary.length > 0 && !completeMatch) {
        const presence = tokens.map((token) => ({
          token,
          hits: primary.reduce(
            (count, feature) => count + (featureLabel(feature).toLowerCase().includes(token) ? 1 : 0),
            0
          )
        }));
        // Ties go to the later word: usually the most specific part of an address.
        const rarest = presence.reduce((worst, item) => (item.hits <= worst.hits ? item : worst));

        if (rarest.hits < primary.length) {
          const fallback = dedupeFeatures(await fetchPhoton(rarest.token, centre, 10));
          if (fallback.length) features = dedupeFeatures([...fallback, ...primary]);
        }
      }

      features = features.slice(0, MAX_RESULTS);

      if (features.length === 0) {
        setStatus('No matches. Drag the map instead — the pin still gives exact coordinates.');
        return;
      }
      resultsEl.innerHTML = features
        .map((feature, index) => `
          <button type="button" class="location-picker__result" data-index="${index}" role="option">
            ${escapeHtml(featureLabel(feature) || 'Unnamed place')}
          </button>
        `)
        .join('');
      searchInput?.setAttribute('aria-expanded', 'true');

      resultsEl.querySelectorAll('.location-picker__result').forEach((button, index) => {
        button.addEventListener('click', () => {
          const coordinates = featureCoordinates(features[index]);
          if (!coordinates) return;
          const label = featureLabel(features[index]);
          if (label && addressInput) {
            addressInput.value = label;
            addressIsOurs = true;
            skipNextReverseLookup = true;
            clearTimeout(addressTimer);
          }
          moveTo(coordinates.lat, coordinates.lng, 17);
          clearResults();
        });
      });
    } catch (error) {
      setStatus('Address search is unavailable. Drag the map instead.');
    }
  }

  // --- debounced typing -------------------------------------------------------
  let searchTimer = null;
  searchInput?.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const value = searchInput.value;
    searchTimer = setTimeout(() => search(value), SEARCH_DEBOUNCE_MS);
  });

  searchInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(searchTimer);
      search(searchInput.value);
    }
    if (event.key === 'Escape') clearResults();
  });

  document.getElementById(`${id}-search-btn`)?.addEventListener('click', () => {
    clearTimeout(searchTimer);
    search(searchInput?.value || '');
  });

  if (addressInput) {
    addressInput.addEventListener('input', () => {
      // Once the person edits the address themselves, stop overwriting it.
      addressIsOurs = false;
    });
  }

  // --- geolocation ------------------------------------------------------------
  function locate({ quiet = false } = {}) {
    if (!navigator.geolocation) {
      if (!quiet) setStatus('This browser does not share location. Search or drag the map instead.');
      return;
    }
    if (!quiet) setStatus('Finding you…');

    navigator.geolocation.getCurrentPosition(
      (position) => {
        accuracyMeters = position.coords.accuracy || null;
        const nextLat = position.coords.latitude;
        const nextLng = position.coords.longitude;
        moveTo(nextLat, nextLng, 17);
        // Without a map (CDN blocked) applyCentre still has to run.
        if (!map) applyCentre(nextLat, nextLng);
        clearResults();
        if (map && window.L) {
          if (accuracyCircle) map.removeLayer(accuracyCircle);
          if (accuracyMeters) {
            accuracyCircle = window.L.circle([nextLat, nextLng], {
              radius: accuracyMeters,
              color: '#2563eb',
              weight: 1,
              fillColor: '#2563eb',
              fillOpacity: 0.1
            }).addTo(map);
          }
        }
        if (accuracyEl) accuracyEl.textContent = accuracyMeters ? `GPS accuracy ±${Math.round(accuracyMeters)} m` : '';
      },
      () => {
        if (!quiet) setStatus('Location permission was declined. Search or drag the map instead.');
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
  }

  document.getElementById(`${id}-locate`)?.addEventListener('click', () => locate());

  // --- map --------------------------------------------------------------------
  loadLeaflet()
    .then((L) => {
      mapEl.innerHTML = `
        <div class="location-picker__pin" aria-hidden="true">
          <span class="location-picker__pin-head"></span>
          <span class="location-picker__pin-tip"></span>
        </div>
        <div class="location-picker__crosshair" aria-hidden="true"></div>
      `;
      map = L.map(mapEl, { scrollWheelZoom: false, zoomControl: true }).setView([lat, lng], 16);
      L.tileLayer(TILE_URL, {
        subdomains: 'abc',
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors, tiles: HOT'
      }).addTo(map);

      // The centre is the answer: no marker to drag, so dragging to an unmapped
      // lane always yields coordinates.
      map.on('moveend', () => {
        const centre = map.getCenter();
        applyCentre(centre.lat, centre.lng);
        if (skipNextReverseLookup) {
          skipNextReverseLookup = false;
          return;
        }
        scheduleAddressLookup(centre.lat, centre.lng);
      });

      // The card may start hidden/animating; Leaflet needs a nudge to size.
      setTimeout(() => map && map.invalidateSize(), 200);
      applyCentre(lat, lng);

      if (autoLocate) locate({ quiet: true });
    })
    .catch(() => {
      mapEl.innerHTML = `
        <div class="location-picker__placeholder">
          The map could not load. Enter the latitude and longitude below, or retry when you are online.
        </div>
      `;
    });
}
