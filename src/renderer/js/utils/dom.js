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

// Which section titles are currently collapsed — module-level (not tied to
// any one clip or DOM node) so the state survives the properties panel's
// innerHTML being torn down and rebuilt on every selection change. Collapse
// state is intentionally shared across clips: collapsing "Crop Settings"
// once keeps it collapsed the next time any clip's properties are shown.
const collapsedSections = new Set();

/** Flips a section's collapsed state and returns the new value. */
export function toggleSectionCollapsed(title) {
  const collapsed = !collapsedSections.has(title);
  if (collapsed) collapsedSections.add(title);
  else collapsedSections.delete(title);
  return collapsed;
}

/**
 * Wraps a properties-panel section's body in a collapsible header (click the
 * title, or anywhere in the header that isn't itself a control, to toggle).
 * `headerExtraHtml` renders additional controls in the header — a Reset
 * button, an enable checkbox — before the collapse chevron. Pair with a
 * delegated click listener on the panel (see Timeline.js's constructor)
 * that calls toggleSectionCollapsed() and toggles `.is-collapsed` on
 * `.prop-section` to match, ignoring clicks that land on an actual control
 * so those keep working normally.
 */
export function collapsibleSection(title, bodyHtml, headerExtraHtml = '') {
  const collapsed = collapsedSections.has(title);
  return `
    <div class="prop-section${collapsed ? ' is-collapsed' : ''}" data-section-title="${escapeHtml(title)}">
      <div class="prop-section__header">
        <h3>${title}</h3>
        <div class="prop-section__header-actions">
          ${headerExtraHtml}
          <svg class="prop-section__chevron" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </div>
      </div>
      <div class="prop-section__body">${bodyHtml}</div>
    </div>
  `;
}

/**
 * Wires a Unity-Inspector-style numeric field on a text `<input>`: click and
 * drag left/right to "scrub" the value (mouse movement × `step`), or click
 * without dragging to focus it and type an exact value instead. Call once
 * per input, right after it's added to the DOM (e.g. from a property's
 * `wire(clip)` callback).
 *
 * @param {HTMLInputElement} el
 * @param {Object} opts
 * @param {number} [opts.step]  Value change per pixel dragged.
 * @param {number} [opts.min]
 * @param {number} [opts.max]
 * @param {(value: number) => void} opts.onChange  Fires on every scrub step, and once more after typing + Enter/blur.
 */
export function bindScrubInput(el, { step = 1, min = -Infinity, max = Infinity, onChange }) {
  const DRAG_THRESHOLD_PX = 3;
  const clamp = (v) => Math.min(max, Math.max(min, v));
  const round = (v) => Math.round(v * 100) / 100;

  let dragging = false;
  let moved = false;
  let startX = 0;
  let startValue = 0;

  el.addEventListener('pointerdown', (e) => {
    startX = e.clientX;
    startValue = parseFloat(el.value) || 0;
    moved = false;
    dragging = true;
    el.setPointerCapture(e.pointerId);
    e.preventDefault(); // suppress the native text-caret-on-click so a plain click can still mean "focus to type" (handled below) without a drag having already moved the caret
  });

  el.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - startX;
    if (Math.abs(dx) > DRAG_THRESHOLD_PX) moved = true;
    if (!moved) return;
    el.classList.add('is-scrubbing');
    const value = round(clamp(startValue + dx * step));
    el.value = String(value);
    onChange(value);
  });

  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('is-scrubbing');
    if (!moved) {
      el.focus();
      el.select();
    }
  };
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);

  const commitTyped = () => {
    const parsed = parseFloat(el.value);
    const value = clamp(Number.isFinite(parsed) ? parsed : 0);
    el.value = String(value);
    onChange(value);
  };
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') el.blur();
  });
  el.addEventListener('blur', commitTyped);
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
