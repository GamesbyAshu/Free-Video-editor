/**
 * window.js
 * Creates and configures the app's BrowserWindows (splash + main editor
 * window), and persists the main window's size/position/maximized state
 * across launches.
 *
 * Security posture (required by the project's threat model — the renderer
 * runs an existing web app, so it must never get raw Node/Electron access):
 *   - contextIsolation: true   -> renderer's `window` is isolated from the
 *                                 preload script's privileged context.
 *   - sandbox: true            -> renderer process is a standard Chromium
 *                                 sandbox; no Node APIs exist in it at all.
 *   - nodeIntegration: false   -> (default under sandbox, set explicitly
 *                                 for clarity) no `require()` in the page.
 *   - preload: preload.js      -> the ONLY bridge into the renderer, and it
 *                                 only exposes an explicit, narrow API via
 *                                 contextBridge (see src/preload/preload.js).
 */
const { BrowserWindow, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { app } = require('electron');

const DEFAULT_WIDTH = 1600;
const DEFAULT_HEIGHT = 900;
const MIN_WIDTH = 1280;
const MIN_HEIGHT = 720;

const STATE_FILE = path.join(app.getPath('userData'), 'window-state.json');
const ICON_PATH = path.join(__dirname, '../../assets/icons/icon.png');

/** Reads the last saved window bounds, falling back to sane defaults if
 * this is the first launch, the file is missing, or it's corrupt. */
function loadWindowState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    const state = JSON.parse(raw);
    if (typeof state.width === 'number' && typeof state.height === 'number') {
      return state;
    }
  } catch {
    // No saved state yet (first run) or the file is unreadable — use defaults.
  }
  return { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT, x: undefined, y: undefined, isMaximized: false };
}

/** Clamps saved bounds to whatever displays are currently connected, so a
 * window last seen on a monitor that's now unplugged doesn't open off-screen. */
function fitToVisibleDisplay(state) {
  const displays = screen.getAllDisplays();
  if (typeof state.x !== 'number' || typeof state.y !== 'number') return state;

  const onScreen = displays.some((d) => {
    const { x, y, width, height } = d.workArea;
    return state.x >= x && state.y >= y && state.x < x + width && state.y < y + height;
  });

  if (onScreen) return state;
  return { ...state, x: undefined, y: undefined };
}

function saveWindowState(win) {
  if (win.isDestroyed()) return;
  const isMaximized = win.isMaximized();
  const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
  const state = { ...bounds, isMaximized };
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  } catch (err) {
    console.error('Failed to persist window state:', err);
  }
}

/** Small always-on-top, frameless splash shown while the main window and
 * its (larger, editor-heavy) renderer bundle spin up. */
function createSplashWindow() {
  const splash = new BrowserWindow({
    width: 420,
    height: 280,
    frame: false,
    resizable: false,
    movable: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    icon: ICON_PATH,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  splash.loadFile(path.join(__dirname, '../renderer/splash.html'));
  splash.once('ready-to-show', () => splash.show());
  return splash;
}

function createMainWindow() {
  const savedState = fitToVisibleDisplay(loadWindowState());

  const win = new BrowserWindow({
    width: savedState.width,
    height: savedState.height,
    x: savedState.x,
    y: savedState.y,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    frame: false, // custom title bar is added in Phase 2
    backgroundColor: '#141417', // matches the editor's dark theme (--bg-void), avoids a white flash on load
    autoHideMenuBar: true,
    icon: ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Export (see ExportManager.js/FFmpegEngine.js's RecordingEngine)
      // drives its real-time render loop with requestAnimationFrame, which
      // Chromium throttles hard the moment this window loses focus or gets
      // covered — exactly what happens if a user alt-tabs away during a
      // multi-minute export. Without this, "keep this open" silently turns
      // into "keep this focused," and the export can take drastically
      // longer than the video's own duration, or appear to hang.
      backgroundThrottling: false,
    },
  });

  if (savedState.isMaximized) win.maximize();

  win.loadFile(path.join(__dirname, '../renderer/index.html'));

  let saveStateTimer = null;
  const scheduleSave = () => {
    clearTimeout(saveStateTimer);
    saveStateTimer = setTimeout(() => saveWindowState(win), 300);
  };
  win.on('resize', scheduleSave);
  win.on('move', scheduleSave);
  win.on('close', () => saveWindowState(win));

  return win;
}

module.exports = { createMainWindow, createSplashWindow, MIN_WIDTH, MIN_HEIGHT, DEFAULT_WIDTH, DEFAULT_HEIGHT };
