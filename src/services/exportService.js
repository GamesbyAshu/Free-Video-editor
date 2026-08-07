/**
 * exportService.js
 * Runs the bundled FFmpeg binary (ffmpeg-static) to transcode the
 * renderer's recorded intermediate file — a real-time canvas+MediaRecorder
 * capture, see js/export/FFmpegEngine.js's RecordingEngine, left completely
 * unchanged — into the user's actually-requested output format (MP4, MOV,
 * AVI, WEBM, GIF, or a PNG image sequence), with progress and cancel.
 *
 * The intermediate file is always a browser-native webm (VP8/VP9+Opus);
 * FFmpeg's job here is purely the final transcode/mux, which is also why
 * every format below is achievable from that one source regardless of what
 * the browser's MediaRecorder itself can produce.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { log } = require('../main/logger');

/**
 * ffmpeg-static resolves its own binary path with a plain
 * `path.join(__dirname, 'ffmpeg.exe')` (see node_modules/ffmpeg-static/index.js)
 * with no awareness of asar packaging. In a packaged build that code runs
 * from inside app.asar, so the naive path it returns points *inside* the
 * archive (".../resources/app.asar/node_modules/ffmpeg-static/ffmpeg.exe")
 * even though electron-builder's `asarUnpack` config correctly extracted
 * the real, executable file to the ".asar.unpacked" mirror next to it —
 * `child_process.spawn()` needs a real on-disk path, which an asar-internal
 * path never is. Rewriting the archive segment to its unpacked counterpart
 * is the standard fix for this exact, well-known ffmpeg-static + asar
 * interaction. In dev (unpackaged) this path never contains "app.asar", so
 * the replace is a no-op there.
 */
const ffmpegPath = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');

// jobId -> { process, cancelled }
const activeJobs = new Map();

// Parses `-progress pipe:1`'s "out_time=HH:MM:SS.ffffff" line. Deliberately
// not using the also-present `out_time_ms` field — despite its name, that
// field is actually in *microseconds* in most ffmpeg builds (a long-standing
// naming quirk), which would silently misreport progress by 1000x if relied
// on. Parsing the human-readable timestamp instead sidesteps that entirely.
const OUT_TIME_RE = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/;

function parseOutTime(value) {
  const m = OUT_TIME_RE.exec(value.trim());
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** Builds the format-specific portion of the ffmpeg command line (codecs,
 * filters, and the output path/pattern) — everything after `-i <input>`. */
function buildFormatArgs(format, { outputPath, sourceFps, gifFps }) {
  switch (format) {
    case 'mp4':
      return ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'medium', '-crf', '20', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outputPath];
    case 'mov':
      return ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'medium', '-crf', '20', '-c:a', 'aac', '-b:a', '192k', outputPath];
    case 'avi':
      return ['-c:v', 'mpeg4', '-q:v', '3', '-c:a', 'libmp3lame', '-b:a', '192k', outputPath];
    case 'webm':
      return ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '32', '-c:a', 'libopus', outputPath];
    case 'gif':
      // Two-pass-in-one-filtergraph palette generation — much better color
      // quality than a naive fixed-palette GIF conversion, still one process.
      return ['-vf', `fps=${gifFps},split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer`, '-loop', '0', outputPath];
    case 'image-sequence':
      // `outputPath` is a directory here, chosen via a folder picker rather
      // than a save-file dialog — see src/main/export.js.
      return ['-vf', `fps=${sourceFps}`, path.join(outputPath, 'frame_%05d.png')];
    default:
      throw new Error(`Unsupported export format: ${format}`);
  }
}

/**
 * Runs one export job to completion. Resolves on success; rejects with
 * Error('cancelled') if cancelExport(jobId) was called, or with the
 * underlying ffmpeg failure otherwise. `onProgress(fraction, elapsedSeconds,
 * totalSeconds)` is called as ffmpeg reports progress.
 */
async function runExport({ jobId, tempInputPath, outputPath, format, totalDurationSeconds, sourceFps, gifFps = 12 }, onProgress) {
  if (format === 'image-sequence') {
    await fs.mkdir(outputPath, { recursive: true });
  }

  const args = [
    '-y',
    '-i', tempInputPath,
    '-progress', 'pipe:1',
    '-nostats',
    ...buildFormatArgs(format, { outputPath, sourceFps, gifFps }),
  ];

  const proc = spawn(ffmpegPath, args, { windowsHide: true });
  activeJobs.set(jobId, { process: proc, cancelled: false });

  let stderrTail = '';
  proc.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-4000);
  });

  let stdoutRemainder = '';
  proc.stdout.on('data', (chunk) => {
    stdoutRemainder += chunk.toString();
    const lines = stdoutRemainder.split('\n');
    stdoutRemainder = lines.pop(); // last line may be incomplete — keep it buffered
    for (const line of lines) {
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq);
      const value = line.slice(eq + 1);
      if (key === 'out_time' && totalDurationSeconds > 0) {
        const elapsed = parseOutTime(value);
        if (elapsed !== null) {
          const frac = Math.min(1, Math.max(0, elapsed / totalDurationSeconds));
          onProgress?.(frac, elapsed, totalDurationSeconds);
        }
      }
    }
  });

  return new Promise((resolve, reject) => {
    proc.on('error', (err) => {
      activeJobs.delete(jobId);
      reject(new Error(`Failed to start FFmpeg: ${err.message}`));
    });

    proc.on('close', (code) => {
      const job = activeJobs.get(jobId);
      const wasCancelled = job?.cancelled ?? false;
      activeJobs.delete(jobId);

      if (wasCancelled) {
        reject(new Error('cancelled'));
      } else if (code === 0) {
        onProgress?.(1, totalDurationSeconds, totalDurationSeconds);
        resolve();
      } else {
        const tail = stderrTail.split('\n').filter(Boolean).slice(-3).join(' ');
        log.error(`FFmpeg exited with code ${code}: ${tail}`);
        reject(new Error(`FFmpeg failed (exit code ${code}). ${tail}`));
      }
    });
  });
}

/** Kills the ffmpeg process for `jobId`, if it's still running. */
function cancelExport(jobId) {
  const job = activeJobs.get(jobId);
  if (!job) return false;
  job.cancelled = true;
  job.process.kill();
  return true;
}

module.exports = { runExport, cancelExport };
