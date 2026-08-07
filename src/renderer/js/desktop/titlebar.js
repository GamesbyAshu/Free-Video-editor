/**
 * titlebar.js
 * Wires the custom title bar (index.html's #titlebar, needed because the
 * BrowserWindow is created with frame:false — see src/main/window.js) to
 * the window.api.window bridge exposed by preload.js. No-ops outside
 * Electron so the markup degrades harmlessly if this file is ever loaded
 * in a plain browser tab.
 */
import { qs } from '../utils/dom.js';
import { stateStore } from '../core/StateStore.js';

function setMaximizedState(btn, isMaximized) {
  if (!btn) return;
  btn.classList.toggle('is-maximized', isMaximized);
  btn.title = isMaximized ? 'Restore' : 'Maximize';
}

/** Shows "<project name> — ReelForge" in the title bar, with the full save
 * path (or "Not saved yet") as a hover tooltip — the only place in the UI
 * that surfaces exactly where the current project lives on disk. */
function updateProjectTitle() {
  const titleEl = qs('.titlebar__title');
  if (!titleEl) return;
  const name = (qs('.project-name')?.value || '').trim() || 'Untitled Project';
  const path = stateStore.get('currentProjectPath');
  titleEl.textContent = `${name} — ReelForge`;
  titleEl.title = path || 'Not saved yet';
}

function initTitleBar() {
  if (!window.api?.isElectron) return;

  const minimizeBtn = qs('#titlebar-minimize');
  const maximizeBtn = qs('#titlebar-maximize');
  const closeBtn = qs('#titlebar-close');

  minimizeBtn?.addEventListener('click', () => window.api.window.minimize());
  maximizeBtn?.addEventListener('click', () => window.api.window.toggleMaximize());
  closeBtn?.addEventListener('click', () => window.api.window.close());

  // Double-clicking the drag region is the OS convention for
  // maximize/restore, matching native title bars.
  qs('.titlebar__drag')?.addEventListener('dblclick', () => window.api.window.toggleMaximize());

  window.api.window.isMaximized().then((isMaximized) => setMaximizedState(maximizeBtn, isMaximized));
  window.api.window.onStateChange((state) => setMaximizedState(maximizeBtn, state.isMaximized));

  updateProjectTitle();
  stateStore.subscribe('currentProjectPath', updateProjectTitle);
  qs('.project-name')?.addEventListener('input', updateProjectTitle);
}

initTitleBar();
