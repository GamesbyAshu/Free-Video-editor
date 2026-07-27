/**
 * ExportManager.js
 * Export modal: pick resolution/format/quality, render the project via
 * FFmpegEngine's RecordingEngine (real-time canvas+MediaRecorder capture,
 * unchanged), then hand that intermediate file to the bundled FFmpeg
 * process (see src/main/export.js, src/services/exportService.js) to
 * transcode into the user's actually-chosen desktop format. Also owns
 * enabling/disabling the toolbar's Export button based on whether there's
 * anything on the timeline to export.
 */
import { qs, qsa, createEl, escapeHtml } from '../utils/dom.js';
import { eventBus } from '../core/EventBus.js';
import { stateStore } from '../core/StateStore.js';
import { projectModel } from '../core/ProjectModel.js';
import { RecordingEngine, getSupportedFormats } from './FFmpegEngine.js';

const ASPECT_RATIOS = {
  '16:9': { w: 16, h: 9 },
  '9:16': { w: 9, h: 16 },
  '1:1': { w: 1, h: 1 },
  '4:5': { w: 4, h: 5 },
};

const RESOLUTION_TIERS = [
  { id: '1080', label: '1080p', longSide: 1080 },
  { id: '720', label: '720p', longSide: 720 },
  { id: '480', label: '480p', longSide: 480 },
];

const QUALITY_PRESETS = [
  { id: 'high', label: 'High', bitsPerPixel: 0.12 },
  { id: 'medium', label: 'Medium', bitsPerPixel: 0.07 },
  { id: 'low', label: 'Low', bitsPerPixel: 0.035 },
];

// The final, desktop-side output formats — always all available regardless
// of what the browser's MediaRecorder supports, since FFmpeg (not the
// browser) produces these from the recorded intermediate file.
const OUTPUT_FORMATS = [
  { id: 'mp4', label: 'MP4' },
  { id: 'mov', label: 'MOV' },
  { id: 'webm', label: 'WebM' },
  { id: 'avi', label: 'AVI' },
  { id: 'gif', label: 'GIF' },
  { id: 'image-sequence', label: 'Image Sequence' },
];

const FPS = 30;
const GIF_FPS = 12;

function resolutionFor(aspectRatioId, tierId) {
  const { w: rw, h: rh } = ASPECT_RATIOS[aspectRatioId] || ASPECT_RATIOS['16:9'];
  const tier = RESOLUTION_TIERS.find((t) => t.id === tierId) || RESOLUTION_TIERS[0];
  const long = tier.longSide;
  let width;
  let height;
  if (rw >= rh) {
    width = long;
    height = Math.round((long * rh) / rw);
  } else {
    height = long;
    width = Math.round((long * rw) / rh);
  }
  // Most encoders require even dimensions (4:2:0 chroma subsampling).
  width += width % 2;
  height += height % 2;
  return { width, height };
}

function formatTime(seconds) {
  const m = Math.floor(seconds / 60).toString().padStart(2, '0');
  const s = Math.floor(seconds % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

/** Bridges the main process's fire-and-forget export:done/export:error
 * events into a promise for one specific jobId, cleaning up both
 * subscriptions once either fires. */
function waitForJobCompletion(jobId) {
  return new Promise((resolve, reject) => {
    const offDone = window.api.export.onDone((data) => {
      if (data.jobId !== jobId) return;
      cleanup();
      resolve(data);
    });
    const offError = window.api.export.onError((data) => {
      if (data.jobId !== jobId) return;
      cleanup();
      reject(new Error(data.message));
    });
    function cleanup() {
      offDone();
      offError();
    }
  });
}

class ExportModal {
  constructor() {
    this.root = createEl('div', { className: 'export-modal' });
    this.root.hidden = true;
    this.root.innerHTML = `
      <div class="export-modal__backdrop"></div>
      <div class="export-modal__dialog" role="dialog" aria-modal="true" aria-labelledby="export-modal-title">
        <div class="export-modal__header">
          <h2 id="export-modal-title">Export Video</h2>
          <button class="icon-btn" id="export-modal-close" type="button" title="Close">
            <svg viewBox="0 0 24 24" width="16" height="16"><path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
          </button>
        </div>
        <div class="export-modal__body" id="export-modal-body"></div>
      </div>
    `;
    document.body.appendChild(this.root);

    this.bodyEl = qs('#export-modal-body', this.root);
    qs('#export-modal-close', this.root).addEventListener('click', () => this.close());
    qs('.export-modal__backdrop', this.root).addEventListener('click', () => this.close());
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.root.hidden) this.close();
    });

    this.engine = null;
    this.selectedResolution = '1080';
    this.selectedQuality = 'high';
    this.selectedFormat = OUTPUT_FORMATS[0].id;

    this.currentJobId = null; // set once ffmpeg actually starts encoding
    this.pendingTempPath = null; // set once the intermediate file exists, cleared once a job owns cleaning it up
    this.outputPath = null; // where the finished export landed, for "Show in Folder"
    this._offProgress = null;
  }

  open() {
    this.root.hidden = false;
    this._renderSettings();
  }

  close() {
    if (this.engine) {
      this.engine.cancel();
      this.engine = null;
    }
    if (this.currentJobId) {
      window.api.export.cancel(this.currentJobId);
      this.currentJobId = null;
    }
    this._offProgress?.();
    this._offProgress = null;
    if (this.pendingTempPath) {
      window.api.export.discardIntermediate(this.pendingTempPath);
      this.pendingTempPath = null;
    }
    this.root.hidden = true;
  }

  _renderSettings() {
    // The intermediate recording still goes through the browser's
    // MediaRecorder — this only fails if literally no codec is supported,
    // which is what this guards against (the *output* format list below is
    // independent of this and always fully available).
    if (!getSupportedFormats().length) {
      this.bodyEl.innerHTML = `
        <div class="export-modal__notice">
          This system's browser engine doesn't support in-app video recording (MediaRecorder), which the export
          pipeline needs to capture the timeline before encoding it. This shouldn't happen in a normal install.
        </div>
      `;
      return;
    }

    const aspectRatioId = stateStore.get('aspectRatioId');

    this.bodyEl.innerHTML = `
      <div class="export-field">
        <h3>Resolution</h3>
        <div class="export-option-row" data-role="resolution">
          ${RESOLUTION_TIERS.map((t) => {
            const { width, height } = resolutionFor(aspectRatioId, t.id);
            return `<button type="button" class="export-option${t.id === this.selectedResolution ? ' is-active' : ''}" data-value="${t.id}">
              <span class="export-option__title">${t.label}</span>
              <span class="export-option__sub">${width}×${height}</span>
            </button>`;
          }).join('')}
        </div>
      </div>

      <div class="export-field">
        <h3>Format</h3>
        <div class="export-option-row" data-role="format">
          ${OUTPUT_FORMATS.map((f) => `<button type="button" class="export-option${f.id === this.selectedFormat ? ' is-active' : ''}" data-value="${f.id}">
            <span class="export-option__title">${escapeHtml(f.label)}</span>
          </button>`).join('')}
        </div>
      </div>

      <div class="export-field">
        <h3>Quality</h3>
        <div class="export-option-row" data-role="quality">
          ${QUALITY_PRESETS.map((q) => `<button type="button" class="export-option${q.id === this.selectedQuality ? ' is-active' : ''}" data-value="${q.id}">
            <span class="export-option__title">${q.label}</span>
          </button>`).join('')}
        </div>
      </div>

      <p class="export-modal__hint">Exporting renders the project in real time, then encodes it to your chosen format — both happen right here, no need to leave the app.</p>

      <div class="export-modal__actions">
        <button class="btn btn--primary" id="export-start-btn" type="button">Start Export</button>
      </div>
    `;

    qsa('[data-role="resolution"] .export-option', this.bodyEl).forEach((btn) => {
      btn.addEventListener('click', () => {
        this.selectedResolution = btn.dataset.value;
        this._renderSettings();
      });
    });
    qsa('[data-role="format"] .export-option', this.bodyEl).forEach((btn) => {
      btn.addEventListener('click', () => {
        this.selectedFormat = btn.dataset.value;
        this._renderSettings();
      });
    });
    qsa('[data-role="quality"] .export-option', this.bodyEl).forEach((btn) => {
      btn.addEventListener('click', () => {
        this.selectedQuality = btn.dataset.value;
        this._renderSettings();
      });
    });

    qs('#export-start-btn', this.bodyEl).addEventListener('click', () => this._startExport());
  }

  async _startExport() {
    const { width, height } = resolutionFor(stateStore.get('aspectRatioId'), this.selectedResolution);
    const quality = QUALITY_PRESETS.find((q) => q.id === this.selectedQuality) || QUALITY_PRESETS[0];
    const videoBitsPerSecond = Math.round(width * height * FPS * quality.bitsPerPixel);
    const volumeSlider = qs('.volume-control input[type="range"]');
    const masterVolume = volumeSlider ? volumeSlider.value / 100 : 0.8;

    // The intermediate capture format is an implementation detail (nobody
    // picks it) — always use the best one this system's MediaRecorder
    // supports; FFmpeg re-encodes it to the user's actual chosen format.
    const intermediateFormat = getSupportedFormats()[0];

    this._renderRendering();
    this.engine = new RecordingEngine({ width, height, fps: FPS, mimeType: intermediateFormat.mimeType, videoBitsPerSecond, masterVolume });

    let blob;
    try {
      blob = await this.engine.run({
        onProgress: (frac, elapsed, total) => this._updateProgress(frac, elapsed, total, 'Rendering'),
      });
    } catch (err) {
      this.engine = null;
      if (err?.message === 'cancelled') {
        this._renderSettings();
        return;
      }
      console.error('Export (rendering phase) failed:', err);
      window.api?.log?.('error', 'Export rendering failed:', err.message);
      this._renderError(err);
      return;
    }
    this.engine = null;

    const totalDurationSeconds = projectModel.getTotalDuration();

    try {
      this._renderPreparing();
      const arrayBuffer = await blob.arrayBuffer();
      this.pendingTempPath = await window.api.export.saveIntermediate(arrayBuffer);

      const projectName = (qs('.project-name')?.value || 'export').trim() || 'export';
      const outputPath = await window.api.export.chooseOutputPath(this.selectedFormat, projectName);
      if (!outputPath) {
        // User cancelled the save/folder dialog — nothing left to encode.
        await window.api.export.discardIntermediate(this.pendingTempPath);
        this.pendingTempPath = null;
        this._renderSettings();
        return;
      }

      this._renderEncoding();
      this.currentJobId = await window.api.export.start({
        tempInputPath: this.pendingTempPath,
        outputPath,
        format: this.selectedFormat,
        totalDurationSeconds,
        sourceFps: FPS,
        gifFps: GIF_FPS,
      });
      this.pendingTempPath = null; // the job now owns cleaning up the temp file

      this._offProgress = window.api.export.onProgress((data) => {
        if (data.jobId !== this.currentJobId) return;
        this._updateProgress(data.frac, data.elapsed, data.total, 'Encoding');
      });

      await waitForJobCompletion(this.currentJobId);
      this._offProgress?.();
      this._offProgress = null;
      this.currentJobId = null;

      this.outputPath = outputPath;
      this._renderDone();
    } catch (err) {
      this._offProgress?.();
      this._offProgress = null;
      this.currentJobId = null;
      if (err?.message === 'cancelled') {
        this._renderSettings();
        return;
      }
      console.error('Export (encoding phase) failed:', err);
      window.api?.log?.('error', 'Export encoding failed:', err.message);
      this._renderError(err);
    }
  }

  _renderRendering() {
    this.bodyEl.innerHTML = `
      <div class="export-progress">
        <div class="export-progress__bar"><div class="export-progress__fill" id="export-progress-fill" style="width:0%"></div></div>
        <div class="export-progress__meta">
          <span id="export-progress-time">00:00 / 00:00</span>
          <span id="export-progress-pct">0%</span>
        </div>
        <p class="export-modal__hint" id="export-progress-hint">Rendering — keep this open. This can take as long as the video itself.</p>
        <div class="export-modal__actions">
          <button class="btn btn--ghost" id="export-cancel-btn" type="button">Cancel</button>
        </div>
      </div>
    `;
    qs('#export-cancel-btn', this.bodyEl).addEventListener('click', () => this.engine?.cancel());
  }

  _renderPreparing() {
    this.bodyEl.innerHTML = `
      <div class="export-progress">
        <p class="export-modal__hint">Preparing to encode…</p>
      </div>
    `;
  }

  _renderEncoding() {
    this.bodyEl.innerHTML = `
      <div class="export-progress">
        <div class="export-progress__bar"><div class="export-progress__fill" id="export-progress-fill" style="width:0%"></div></div>
        <div class="export-progress__meta">
          <span id="export-progress-time">00:00 / 00:00</span>
          <span id="export-progress-pct">0%</span>
        </div>
        <p class="export-modal__hint" id="export-progress-hint">Encoding to ${escapeHtml(OUTPUT_FORMATS.find((f) => f.id === this.selectedFormat)?.label || this.selectedFormat)}…</p>
        <div class="export-modal__actions">
          <button class="btn btn--ghost" id="export-cancel-btn" type="button">Cancel</button>
        </div>
      </div>
    `;
    qs('#export-cancel-btn', this.bodyEl).addEventListener('click', () => {
      if (this.currentJobId) window.api.export.cancel(this.currentJobId);
    });
  }

  _updateProgress(frac, elapsed, total) {
    const fill = qs('#export-progress-fill', this.bodyEl);
    const timeEl = qs('#export-progress-time', this.bodyEl);
    const pctEl = qs('#export-progress-pct', this.bodyEl);
    if (fill) fill.style.width = `${Math.round(frac * 100)}%`;
    if (timeEl) timeEl.textContent = `${formatTime(elapsed)} / ${formatTime(total)}`;
    if (pctEl) pctEl.textContent = `${Math.round(frac * 100)}%`;
  }

  _renderDone() {
    const isFolder = this.selectedFormat === 'image-sequence';
    this.bodyEl.innerHTML = `
      <div class="export-done">
        <div class="export-done__icon">
          <svg viewBox="0 0 24 24" width="32" height="32"><path d="m5 13 4 4L19 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </div>
        <p>Export complete</p>
        <span class="export-modal__hint">${escapeHtml(this.outputPath)}</span>
        <div class="export-modal__actions">
          <button class="btn btn--primary" id="export-show-btn" type="button">${isFolder ? 'Open Folder' : 'Show in Folder'}</button>
          <button class="btn btn--ghost" id="export-again-btn" type="button">Export Again</button>
        </div>
      </div>
    `;
    qs('#export-show-btn', this.bodyEl).addEventListener('click', () => window.api.export.showInFolder(this.outputPath));
    qs('#export-again-btn', this.bodyEl).addEventListener('click', () => this._renderSettings());
  }

  _renderError(err) {
    this.bodyEl.innerHTML = `
      <div class="export-modal__notice">Export failed: ${escapeHtml(err?.message || 'Unknown error')}</div>
      <div class="export-modal__actions">
        <button class="btn btn--ghost" id="export-back-btn" type="button">Back</button>
      </div>
    `;
    qs('#export-back-btn', this.bodyEl).addEventListener('click', () => this._renderSettings());
  }
}

const exportModal = new ExportModal();
const exportBtn = qs('#btn-export');

function updateExportButtonState() {
  if (exportBtn) exportBtn.disabled = projectModel.getTotalDuration() <= 0;
}

['clip:added', 'clip:updated', 'clip:removed', 'track:added', 'track:removed', 'project:loaded'].forEach((evt) => {
  eventBus.on(evt, updateExportButtonState);
});
updateExportButtonState();

exportBtn?.addEventListener('click', () => exportModal.open());
