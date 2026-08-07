/**
 * StateStore.js
 * Centralized, observable application state (selected clip, playhead position, zoom level, project settings).
 */
import { eventBus } from './EventBus.js';

const defaultState = {
  selectedClipId: null,
  playheadTime: 0,
  zoomPxPerSec: 40,
  isPlaying: false,
  aspectRatioId: '16:9',
  // The current project's file path — null until the first Save/Save As (or
  // until one is opened/restored). See core/SaveManager.js (source of
  // truth) and desktop/titlebar.js (shows it in the title bar).
  currentProjectPath: null,
};

export class StateStore {
  constructor(initial = {}) {
    this._state = { ...defaultState, ...initial };
  }

  get(key) {
    return key === undefined ? this._state : this._state[key];
  }

  set(patch) {
    this._state = { ...this._state, ...patch };
    // Always emit, even if the value didn't change — re-selecting the same
    // clip (say, after the properties panel was overwritten by a media
    // preview) still needs to re-trigger listeners like the properties panel.
    for (const key of Object.keys(patch)) {
      eventBus.emit(`state:${key}`, this._state[key]);
    }
    eventBus.emit('state:change', this._state);
  }

  subscribe(key, fn) {
    return eventBus.on(`state:${key}`, fn);
  }
}

/** Shared singleton — the whole app reads/writes one state store. */
export const stateStore = new StateStore();
