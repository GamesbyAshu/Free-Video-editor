/**
 * PanelResizer.js
 *
 * Makes a panel resizable by dragging a handle element. Reads/writes a
 * CSS custom property (e.g. --panel-w or --timeline-h) on a target
 * element, so the surrounding flexbox layout in layout.css reacts
 * automatically — no layout math duplicated in JS.
 *
 * This is shell-level UI behaviour (part of "resizable panels" in the
 * base layout spec), not an editing feature, so it's implemented now.
 */
export class PanelResizer {
  /**
   * @param {Object} options
   * @param {HTMLElement} options.handle   The draggable divider element.
   * @param {HTMLElement} options.target   The element whose CSS var is resized.
   * @param {string} options.cssVar        e.g. '--panel-w' or '--timeline-h'.
   * @param {'horizontal'|'vertical'} options.axis
   *        'horizontal' = dragging left/right changes width.
   *        'vertical'   = dragging up/down changes height.
   * @param {boolean} [options.invert]     Flip drag direction (for panels
   *        anchored on the right/bottom, where dragging left/up should grow).
   * @param {number} [options.min]         Minimum size in px.
   * @param {number} [options.max]         Maximum size in px.
   */
  constructor({ handle, target, cssVar, axis, invert = false, min = 160, max = 600 }) {
    this.handle = handle;
    this.target = target;
    this.cssVar = cssVar;
    this.axis = axis;
    this.invert = invert;
    this.min = min;
    this.max = max;

    this._startPos = 0;
    this._startSize = 0;

    this._onPointerDown = this._onPointerDown.bind(this);
    this._onPointerMove = this._onPointerMove.bind(this);
    this._onPointerUp = this._onPointerUp.bind(this);

    this.handle.addEventListener('pointerdown', this._onPointerDown);
  }

  _currentSizePx() {
    const raw = getComputedStyle(this.target).getPropertyValue(this.cssVar).trim();
    return parseFloat(raw) || 0;
  }

  _onPointerDown(event) {
    event.preventDefault();
    this._startPos = this.axis === 'horizontal' ? event.clientX : event.clientY;
    this._startSize = this._currentSizePx();

    this.handle.classList.add('is-dragging');
    document.body.style.userSelect = 'none';
    document.body.style.cursor = this.axis === 'horizontal' ? 'col-resize' : 'row-resize';

    window.addEventListener('pointermove', this._onPointerMove);
    window.addEventListener('pointerup', this._onPointerUp, { once: true });
  }

  _onPointerMove(event) {
    const pos = this.axis === 'horizontal' ? event.clientX : event.clientY;
    let delta = pos - this._startPos;
    if (this.invert) delta = -delta;

    const next = Math.min(this.max, Math.max(this.min, this._startSize + delta));
    this.target.style.setProperty(this.cssVar, `${next}px`);
  }

  _onPointerUp() {
    this.handle.classList.remove('is-dragging');
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
    window.removeEventListener('pointermove', this._onPointerMove);
  }
}
