// ============================================================================
// File: src/client/js/utils/html.js
// Owner: Debangshu (Frontend Lead)
// Purpose: HTML escaping for values interpolated into template strings.
//
// Every page renders with innerHTML. Product names, company names, addresses,
// usernames and categories are user-supplied, so they must be escaped before
// they reach the DOM — otherwise a supplier could store a script tag that runs
// in every kitchen's session (stored XSS). Escape at the data boundary right
// after fetching, then the template stays readable.
// ============================================================================

const ENTITIES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
};

/** Escapes a value for both text nodes and double/single-quoted attributes. */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (char) => ENTITIES[char]);
}

/** Escapes the user-supplied string fields of an object, returning a copy. */
export function escapeFields(object, fields) {
  if (!object) return object;
  const copy = { ...object };
  for (const field of fields) {
    if (typeof copy[field] === 'string') copy[field] = escapeHtml(copy[field]);
  }
  return copy;
}
