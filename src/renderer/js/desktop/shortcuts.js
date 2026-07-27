/**
 * shortcuts.js
 * App-level keyboard shortcuts. Deliberately drives the *existing* toolbar
 * buttons rather than duplicating their logic, so Ctrl+S/Ctrl+N/Ctrl+E stay
 * in lockstep with whatever SaveManager.js/ExportManager.js already do
 * (including their disabled-state checks) with zero risk of drifting out
 * of sync with a second implementation.
 */
import { qs } from '../utils/dom.js';

function initShortcuts() {
  window.addEventListener('keydown', (e) => {
    if (e.key === 'F11') {
      e.preventDefault();
      window.api?.window?.toggleFullscreen();
      return;
    }

    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;

    const key = e.key.toLowerCase();

    if (key === 's' && e.shiftKey) {
      e.preventDefault();
      qs('#btn-save-as')?.click();
    } else if (key === 's') {
      e.preventDefault();
      qs('#btn-save')?.click();
    } else if (key === 'o') {
      e.preventDefault();
      qs('#btn-open-project')?.click();
    } else if (key === 'n') {
      e.preventDefault();
      qs('#btn-new-project')?.click();
    } else if (key === 'e') {
      const exportBtn = qs('#btn-export');
      if (exportBtn && !exportBtn.disabled) {
        e.preventDefault();
        exportBtn.click();
      }
    }
  });
}

initShortcuts();
