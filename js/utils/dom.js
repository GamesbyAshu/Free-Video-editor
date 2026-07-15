/**
 * dom.js
 * Minimal DOM query helpers to avoid repeating
 * document.querySelector boilerplate across modules.
 */

/** Shorthand for document.querySelector, optionally scoped to a root. */
export const qs = (selector, root = document) => root.querySelector(selector);

/** Shorthand for document.querySelectorAll, returned as a real array. */
export const qsa = (selector, root = document) => Array.from(root.querySelectorAll(selector));

/** Creates an element and applies attributes/props in one call. */
export function createEl(tag, options = {}) {
  const el = document.createElement(tag);
  const { className, text, attrs } = options;
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      el.setAttribute(key, value);
    }
  }
  return el;
}

/** Escapes a string for safe interpolation into an innerHTML template (e.g. user filenames). */
export function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
