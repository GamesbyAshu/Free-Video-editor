/**
 * app.js
 * Application entry point. Wires up the structural UI behaviour described
 * in the layout spec (sidebar panel tabs, panel resizers) and pulls in the
 * feature modules: timeline editing, video/audio/text import, effects,
 * autosave (core/SaveManager.js) and export (export/ExportManager.js).
 */

import { qs, qsa } from './utils/dom.js';
import { PanelResizer } from './utils/PanelResizer.js';
import { Timeline } from './timeline/Timeline.js';

/** Wires sidebar rail buttons to their matching panel view. */
function initSidebarTabs() {
  const tabs = qsa('.rail-tab');
  const views = qsa('.panel-view');

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.dataset.panel;

      tabs.forEach((t) => t.classList.toggle('is-active', t === tab));
      views.forEach((view) => {
        view.classList.toggle('is-active', view.dataset.panelView === target);
      });
    });
  });
}

/** Sets up drag-to-resize behaviour for the sidebar, properties panel and timeline. */
function initPanelResizers() {
  const sidebar = qs('#sidebar');
  const properties = qs('#properties');
  const timeline = qs('#timeline');

  const sidebarHandle = qs('.resizer--vertical', sidebar);
  const propertiesHandle = qs('[data-resizer-for="properties"]');
  const timelineHandle = qs('[data-resizer-for="timeline"]');

  // Sidebar: --panel-w is the panel width excluding the fixed icon rail.
  new PanelResizer({
    handle: sidebarHandle,
    target: sidebar,
    cssVar: '--panel-w',
    axis: 'horizontal',
    min: 180,
    max: 420,
  });

  // Properties panel is anchored on the right, so dragging left should grow it.
  new PanelResizer({
    handle: propertiesHandle,
    target: properties,
    cssVar: '--panel-w',
    axis: 'horizontal',
    invert: true,
    min: 220,
    max: 480,
  });

  // Timeline is anchored at the bottom, so dragging up should grow it.
  new PanelResizer({
    handle: timelineHandle,
    target: timeline,
    cssVar: '--timeline-h',
    axis: 'vertical',
    invert: true,
    min: 140,
    max: 560,
  });
}

/** App bootstrap. */
function init() {
  initSidebarTabs();
  initPanelResizers();
  new Timeline();
}

document.addEventListener('DOMContentLoaded', init);

import './videoImporter.js';
import './text/TextOverlay.js';
import './audio/AudioImporter.js';
import './effects/ImageAnimations.js';
import './templates/Templates.js';
import './core/SaveManager.js';
import './export/ExportManager.js';
import './desktop/titlebar.js';
import './desktop/shortcuts.js';
import './desktop/crashReporter.js';
import './desktop/dragDropImport.js';