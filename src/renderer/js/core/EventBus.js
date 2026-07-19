/**
 * EventBus.js
 * Simple publish/subscribe event bus used for decoupled communication between modules (timeline, preview, properties, etc).
 */
export class EventBus {
  constructor() {
    this._listeners = new Map();
  }

  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return () => this.off(event, fn);
  }

  off(event, fn) {
    this._listeners.get(event)?.delete(fn);
  }

  emit(event, payload) {
    this._listeners.get(event)?.forEach((fn) => fn(payload));
  }
}

/** Shared singleton — most modules just need one bus for the whole app. */
export const eventBus = new EventBus();
