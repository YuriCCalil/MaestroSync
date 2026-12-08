import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { getStabilizedDir } from '../resolve/stateBridge.js';
import { findGyroflowExecutable, renderGyroflowStabilized } from './stabilizers/gyroflowAdapter.js';
import {
  clamp,
  formatRateTag,
  probeDecodedVideoDims,
  runFfmpegWithProgress
} from './stabilizers/ffmpegProgress.js';
import {
  buildStabilizeTransforms,
  renderOpenClStabilized,
  trackCameraMotionPass
} from './stabilizers/openclFallback.js';
import { renderVidstabFallback } from './stabilizers/vidstabFallback.js';

export const STABILIZE_PRESETS = {
  gentle: {
    smoothRadiusSec: 0.35,
    maxShiftFrac: 0.04,
    maxAngleRad: 0.03,
    baseZoom: 1.02,
    shakiness: 5,
    accuracy: 6,
    smoothing: 10,
    zoom: 1
  },
  balanced: {
    smoothRadiusSec: 0.65,
    maxShiftFrac: 0.06,
    maxAngleRad: 0.05,
    baseZoom: 1.04,
    shakiness: 7,
    accuracy: 6,
    smoothing: 20,
    zoom: 2
  },
  cinematic: {
    smoothRadiusSec: 1.1,
    maxShiftFrac: 0.08,
    maxAngleRad: 0.07,
    baseZoom: 1.06,
    shakiness: 9,
    accuracy: 8,
    smoothing: 32,
    zoom: 4
  }
};

function isCancelError(err) {
  return /cancel/i.test(String(err?.message || err));
}

async function appendStabilizeLog(logDir, line) {
  try {
    const dir = logDir || path.dirname(getStabilizedDir());
    await fs.mkdir(dir, { recursive: true });
    await fs.appendFile(path.join(dir, 'stabilize.log'), `[${new Date().toISOString()}] ${line}\n`, 'utf8');
  } catch {
    // logging must never break stabilization
  }
}

async function finalizeStabilizedOutput(partialPath, outPath, rotation) {
  await fs.rm(outPath, { force: true }).catch(() => {});
  if (!rotation) {
    await fs.rename(partialPath, outPath);
    return;
  }
  await runFfmpegWithProgress([
    '-y', '-v', 'error', '-nostats', '-progress', 'pipe:2',
    '-display_rotation:v:0', String(rotation),
    '-i', partialPath,
    '-map', '0', '-c', 'copy',
    '-movflags', '+faststart',
    outPath
  ]);
}

async function runStabilizeWindow(track, outPath, preset, {
  presetKey = 'balanced',
  startSec = 0,
  durationSec = 0,
  label = null,
  dims = null,
  logDir = null,
  onProgress = () => {}
} = {}) {
  const probe = dims || await probeDecodedVideoDims(track.filePath, track);
  const evenW = Math.max(2, probe.width & ~1);
  const evenH = Math.max(2, probe.height & ~1);
  const targetDurSec = durationSec > 0 ? durationSec : Math.max(0.1, (track.durationSec || 0) - startSec);
  const prefix = label || `Stabilizing ${track.fileName}`;
  const partialPath = outPath.replace(/\.mp4$/i, '') + '.partial.mp4';
  await fs.rm(partialPath, { force: true }).catch(() => {});

  // Primary cinema-grade GPU stabilizer: Gyroflow CLI (optical-flow + rolling shutter + dynamic zoom)
  const gyroflowExe = await findGyroflowExecutable();
  if (gyroflowExe) {
    try {
      const gfEncoder = await renderGyroflowStabilized(track, partialPath, {
        presetKey,
        evenW,
        evenH,
        rotation: probe.rotation || 0,
        hasAudio: Boolean(track.hasAudio),
        startSec,
        durationSec,
        prefix,
        onProgress
      });
      await finalizeStabilizedOutput(partialPath, outPath, 0);
      return gfEncoder;
    } catch (gfErr) {
      if (isCancelError(gfErr)) throw gfErr;
      await appendStabilizeLog(logDir, `Gyroflow GPU failed for ${track.fileName} [${startSec}s +${durationSec || 'full'}]: ${gfErr?.message || gfErr}`);
      await fs.rm(partialPath, { force: true }).catch(() => {});
      onProgress({ pass: 1, ratio: 0.05, message: `${prefix} (Gyroflow unavailable; falling back to OpenCL GPU...)` });
    }
  }

  // Fallback 1: Native GPU OpenCL warp + NVENC
  const prmPath = path.join(os.tmpdir(), `msync_prm_${track.id}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.nv12`);
  try {
    onProgress({ pass: 1, ratio: 0, message: `${prefix} (Pass 1/2: fast motion track)...` });
    const motion = await trackCameraMotionPass(track.filePath, {
      videoW: evenW,
      videoH: evenH,
      startSec,
      durationSec,
      targetDurSec,
      onProgress: (ev) => {
        onProgress({
          pass: 1,
          ratio: ev.ratio * 0.25,
          fps: ev.fps,
          speed: ev.speed,
          message: `${prefix} (Pass 1/2: ${Math.round(ev.ratio * 100)}%)${formatRateTag(ev)}`
        });
      }
    });

    const effectiveFps = (targetDurSec > 0 && motion.frameCount > 10)
      ? clamp(motion.frameCount / targetDurSec, 1, 240)
      : probe.fps;

    await fs.writeFile(prmPath, buildStabilizeTransforms(motion, preset, { fps: effectiveFps, videoW: evenW, videoH: evenH }));

    let usedEncoder = 'opencl+h264_nvenc';
    let gpuOk = false;
    let lastGpuErr = null;
    for (let attempt = 1; attempt <= 2 && !gpuOk; attempt++) {
      try {
        onProgress({ pass: 2, ratio: 0.25, message: `${prefix} (Pass 2/2 GPU OpenCL + NVENC${attempt > 1 ? ', retry' : ''})...` });
        usedEncoder = await renderOpenClStabilized(track, partialPath, {
          rawW: probe.width,
          rawH: probe.height,
          evenW,
          evenH,
          paramFps: effectiveFps,
          paramsNv12Path: prmPath,
          hasAudio: Boolean(track.hasAudio),
          startSec,
          durationSec,
          targetDurSec,
          onProgress: (ev) => {
            onProgress({
              pass: 2,
              ratio: 0.25 + ev.ratio * 0.75,
              fps: ev.fps,
              speed: ev.speed,
              message: `${prefix} [GPU OpenCL + NVENC] — ${Math.round(ev.ratio * 100)}%${formatRateTag(ev)}`
            });
          }
        });
        gpuOk = true;
      } catch (gpuErr) {
        lastGpuErr = gpuErr;
        if (isCancelError(gpuErr)) throw gpuErr;
        await appendStabilizeLog(logDir, `OpenCL GPU attempt ${attempt} failed for ${track.fileName}: ${gpuErr?.message || gpuErr}`);
      }
    }

    // Fallback 2: Fast vidstab
    if (!gpuOk) {
      const shortErr = String(lastGpuErr?.message || lastGpuErr).split('|')[0].slice(0, 90);
      onProgress({ pass: 2, ratio: 0.25, message: `${prefix} (GPU failed: ${shortErr} — see stabilize.log; using fallback vidstab...)` });
      usedEncoder = await renderVidstabFallback(track, partialPath, preset, {
        evenW,
        evenH,
        hasAudio: Boolean(track.hasAudio),
        startSec,
        durationSec,
        targetDurSec,
        onLog: (msg) => appendStabilizeLog(logDir, msg),
        onProgress: (ev) => {
          onProgress({
            pass: ev.pass || 2,
            ratio: 0.25 + ev.ratio * 0.75,
            fps: ev.fps,
            speed: ev.speed,
            message: `${prefix} [Fallback vidstab] — ${Math.round(ev.ratio * 100)}%${formatRateTag(ev)}`
          });
        }
      });
    }

    await finalizeStabilizedOutput(partialPath, outPath, probe.rotation || 0);
    return usedEncoder;
  } finally {
    await fs.rm(prmPath, { force: true }).catch(() => {});
    await fs.rm(partialPath, { force: true }).catch(() => {});
  }
}

export function mergeStabilizeWindows(segments, durationSec, { handleSec = 2.0, mergeGapSec = 1.0 } = {}) {
  if (!Array.isArray(segments) || segments.length === 0) return [];
  const maxDur = Number(durationSec) > 0 ? Number(durationSec) : Infinity;
  const raw = [];
  for (const s of segments) {
    if ((s.userOverride ?? s.status) !== 'keep') continue;
    const startSec = Math.max(0, Number(s.startSec) - handleSec);
    const endSec = Math.min(maxDur, Number(s.endSec) + handleSec);
    if (endSec - startSec >= 0.1) raw.push({ startSec, endSec });
  }
  if (raw.length === 0) return [];
  raw.sort((a, b) => a.startSec - b.startSec);

  const merged = [];
  for (const w of raw) {
    const prev = merged[merged.length - 1];
    if (prev && w.startSec <= prev.endSec + mergeGapSec) {
      prev.endSec = Math.max(prev.endSec, w.endSec);
    } else {
      merged.push({ ...w });
    }
  }
  return merged.map((w, index) => ({
    index: index + 1,
    startSec: Number(w.startSec.toFixed(3)),
    endSec: Number(w.endSec.toFixed(3)),
    durationSec: Number((w.endSec - w.startSec).toFixed(3))
  }));
}

export async function stabilizeMobileVideo(track, options = {}, onProgress = () => {}) {
  const presetKey = STABILIZE_PRESETS[options.preset] ? options.preset : 'balanced';
  const preset = STABILIZE_PRESETS[presetKey];

  const stat = await fs.stat(track.filePath);
  const rootDir = options.stabilizedRootDir || getStabilizedDir();
  await fs.mkdir(rootDir, { recursive: true });

  const baseName = path.basename(track.fileName, path.extname(track.fileName))
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .trim() || track.id;
  const outName = `${baseName} [Stabilized_${presetKey}].mp4`;
  const cacheSubDir = path.join(rootDir, `${track.id}_${stat.size}_${Math.round(stat.mtimeMs)}_${presetKey}_gf1`);
  await fs.mkdir(cacheSubDir, { recursive: true });
  const outPath = path.join(cacheSubDir, outName);

  try {
    const existing = await fs.stat(outPath);
    if (existing.size > 0) {
      onProgress({ pass: 2, ratio: 1.0, message: `Using cached GPU stabilized video for ${track.fileName}` });
      return { filePath: outPath, encoder: 'cached', cached: true };
    }
  } catch {
    // not cached yet
  }

  const usedEncoder = await runStabilizeWindow(track, outPath, preset, { presetKey, onProgress });
  return { filePath: outPath, encoder: usedEncoder, cached: false };
}

export async function stabilizeMobileSegments(track, segments, options = {}, onProgress = () => {}) {
  const presetKey = STABILIZE_PRESETS[options.preset] ? options.preset : 'balanced';
  const preset = STABILIZE_PRESETS[presetKey];
  const windows = mergeStabilizeWindows(segments, track.durationSec, {
    handleSec: options.handleSec ?? 2.0,
    mergeGapSec: options.mergeGapSec ?? 1.0
  });
  if (windows.length === 0) return { segments: [], totalStabilizedSec: 0, encoder: 'none' };

  const stat = await fs.stat(track.filePath);
  const rootDir = options.stabilizedRootDir || getStabilizedDir();
  const baseName = path.basename(track.fileName, path.extname(track.fileName))
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .trim() || track.id;
  const cacheSubDir = path.join(rootDir, `${track.id}_${stat.size}_${Math.round(stat.mtimeMs)}_${presetKey}_gf1_segs`);
  await fs.mkdir(cacheSubDir, { recursive: true });

  const dims = await probeDecodedVideoDims(track.filePath, track);
  const totalSec = Math.max(0.1, windows.reduce((s, w) => s + w.durationSec, 0));
  const results = [];
  let doneSec = 0;
  let lastEncoder = 'cached';
  const fmtMMSS = (sec) => {
    const s = Math.max(0, Math.round(sec));
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };

  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    const segName = `${baseName} [Stab_${presetKey}_seg${w.index}_${Math.round(w.startSec * 1000)}-${Math.round(w.endSec * 1000)}].mp4`;
    const outPath = path.join(cacheSubDir, segName);
    const label = `Stabilizing cut ${i + 1}/${windows.length} (${fmtMMSS(w.startSec)}–${fmtMMSS(w.endSec)})`;

    let cached = false;
    let enc = 'cached';
    try {
      if ((await fs.stat(outPath)).size > 0) cached = true;
    } catch {
      // not cached yet
    }

    if (cached) {
      onProgress({ pass: 2, ratio: (doneSec + w.durationSec) / totalSec, message: `${label} — cached` });
    } else {
      enc = await runStabilizeWindow(track, outPath, preset, {
        presetKey,
        startSec: w.startSec,
        durationSec: w.durationSec,
        label,
        dims,
        onProgress: (ev) => {
          onProgress({
            ...ev,
            ratio: clamp((doneSec + w.durationSec * (ev.ratio || 0)) / totalSec, 0, 1)
          });
        }
      });
      lastEncoder = enc;
    }

    doneSec += w.durationSec;
    results.push({ startSec: w.startSec, endSec: w.endSec, filePath: outPath, encoder: enc, cached });
  }

  return { segments: results, totalStabilizedSec: Number(totalSec.toFixed(2)), encoder: lastEncoder };
}
