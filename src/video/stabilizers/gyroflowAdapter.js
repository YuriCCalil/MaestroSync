import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { registerActiveProcess, unregisterActiveProcess } from '../../media/processRegistry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..', '..');
const DEFAULT_GYROFLOW_EXE = path.join(PROJECT_ROOT, 'tools', 'gyroflow', 'Gyroflow.exe');

export const GYROFLOW_PRESETS = {
  gentle: {
    label: 'Light',
    smoothness: 0.30,
    adaptiveZoomWindow: 3.0,
    maxZoom: 112.0
  },
  balanced: {
    label: 'Balanced',
    smoothness: 0.55,
    adaptiveZoomWindow: 4.5,
    maxZoom: 118.0
  },
  cinematic: {
    label: 'Cinema Gimbal',
    smoothness: 0.85,
    adaptiveZoomWindow: 6.0,
    maxZoom: 125.0
  }
};

export async function findGyroflowExecutable() {
  const candidates = [
    process.env.MAESTROSYNC_GYROFLOW_PATH,
    DEFAULT_GYROFLOW_EXE
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      const st = await fs.stat(p);
      if (st.isFile()) return p;
    } catch {
      // continue
    }
  }
  return null;
}

function buildPresetJson(presetKey) {
  const cfg = GYROFLOW_PRESETS[presetKey] || GYROFLOW_PRESETS.balanced;
  return JSON.stringify({
    version: 2,
    stabilization: {
      fov: 1.0,
      method: 'Default',
      smoothing_params: [
        { name: 'smoothness', value: cfg.smoothness },
        { name: 'smoothness_pitch', value: cfg.smoothness },
        { name: 'smoothness_yaw', value: cfg.smoothness },
        { name: 'smoothness_roll', value: cfg.smoothness },
        { name: 'per_axis', value: 0.0 },
        { name: 'max_smoothness', value: 1.0 },
        { name: 'alpha_0_1s', value: 0.1 }
      ],
      adaptive_zoom_window: cfg.adaptiveZoomWindow,
      adaptive_zoom_method: 1,
      max_zoom: cfg.maxZoom,
      max_zoom_iterations: 5
    }
  });
}

function runSubprocess(exe, args, { onLine = null } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(exe, args, { windowsHide: true });
    registerActiveProcess(proc);

    const errLines = [];
    let outBuf = '';
    let errBuf = '';

    const handleChunk = (buf, chunk, isErr) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n|\r/);
      const rem = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (onLine) onLine(line);
        if (isErr && /(error|failed|panic|invalid)/i.test(line)) {
          errLines.push(line);
        }
      }
      return rem;
    };

    proc.stdout.on('data', (c) => { outBuf = handleChunk(outBuf, c, false); });
    proc.stderr.on('data', (c) => { errBuf = handleChunk(errBuf, c, true); });

    proc.on('error', (err) => {
      unregisterActiveProcess(proc);
      reject(new Error(`Failed to spawn ${path.basename(exe)}: ${err.message}`));
    });

    proc.on('close', (code) => {
      unregisterActiveProcess(proc);
      if (code !== 0) {
        reject(new Error(`${path.basename(exe)} exited with code ${code}: ${errLines.slice(-4).join(' | ')}`));
        return;
      }
      resolve();
    });
  });
}

/**
 * Cinema-grade GPU stabilization via Gyroflow CLI (optical-flow + rolling-shutter + adaptive dynamic zoom).
 * Handles both landscape and portrait phone footage cleanly by passing upright output_width/output_height.
 */
export async function renderGyroflowStabilized(track, outPath, {
  presetKey = 'balanced',
  evenW = 1920,
  evenH = 1080,
  rotation = 0,
  hasAudio = false,
  startSec = 0,
  durationSec = 0,
  prefix = null,
  onProgress = () => {}
} = {}) {
  const exe = await findGyroflowExecutable();
  if (!exe) {
    throw new Error('Gyroflow.exe not installed');
  }

  const label = prefix || `Stabilizing ${track.fileName}`;
  const isSideways = Math.abs(rotation) === 90;
  const outW = isSideways ? evenH : evenW;
  const outH = isSideways ? evenW : evenH;
  const useHevc = outW > 4096 || outH > 4096;
  const codecName = useHevc ? 'H.265/HEVC' : 'H.264/AVC';
  const targetBitrateMbps = Math.max(25, Math.min(80, Math.round((outW * outH) / 130000)));

  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'msync_gf_'));
  const presetPath = path.join(workDir, `${presetKey}.gyroflow`);
  await fs.writeFile(presetPath, buildPresetJson(presetKey), 'utf8');

  let inputPath = track.filePath;
  const isSegment = startSec > 0 || durationSec > 0;

  try {
    // For kept-cuts-only segments, slice a fast frame-accurate GPU intermediate at exact startSec..startSec+dur
    if (isSegment && durationSec > 0) {
      const slicePath = path.join(workDir, 'slice.mp4');
      onProgress({ pass: 1, ratio: 0.02, message: `${label} [Gyroflow GPU] — preparing cut window...` });
      const sliceArgs = [
        '-y', '-v', 'error', '-hwaccel', 'cuda',
        '-ss', startSec.toFixed(4),
        '-t', durationSec.toFixed(4),
        '-i', track.filePath,
        '-c:v', useHevc ? 'hevc_nvenc' : 'h264_nvenc',
        '-preset', 'p1', '-rc', 'vbr', '-cq', '17',
        '-pix_fmt', 'yuv420p',
        ...(hasAudio ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an']),
        '-avoid_negative_ts', 'make_zero',
        slicePath
      ];
      await runSubprocess('ffmpeg', sliceArgs);
      inputPath = slicePath;
    }

    const outPosix = path.resolve(outPath).replace(/\\/g, '/');
    const outParams = JSON.stringify({
      codec: codecName,
      use_gpu: true,
      audio: Boolean(hasAudio),
      audio_codec: 'Copy',
      output_width: outW,
      output_height: outH,
      bitrate: targetBitrateMbps,
      output_path: outPosix
    }).replace(/"/g, "'");

    const gfArgs = [
      inputPath,
      '-f',
      '--ignore-file-motion',
      '--optical-correction', '100',
      '--stdout-progress',
      '--preset', presetPath,
      '-p', outParams
    ];

    onProgress({ pass: 1, ratio: 0.05, message: `${label} [Gyroflow GPU] — optical flow & rolling shutter analysis...` });
    const renderStartMs = Date.now();
    let renderFramesSeen = 0;
    let lastEmitMs = 0;

    await runSubprocess(exe, gfArgs, {
      onLine: (line) => {
        const now = Date.now();
        // Match optical flow / analysis progress if emitted
        const optMatch = line.match(/(?:Optical|Analyzing|Sync)[^\d]*(\d+(?:\.\d+)?)%/i);
        if (optMatch && now - lastEmitMs >= 250) {
          lastEmitMs = now;
          const pct = Math.min(99, Math.max(0, Number(optMatch[1])));
          onProgress({
            pass: 1,
            ratio: 0.05 + (pct / 100) * 0.30,
            message: `${label} [Gyroflow GPU] — Pass 1/2 optical flow ${Math.round(pct)}%`
          });
          return;
        }
        // Match: [id] Rendering progress: 350/360 frames (97.2%) ETA 0.1s
        const rendMatch = line.match(/Rendering progress:\s*(\d+)\/(\d+)\s*frames\s*\((\d+(?:\.\d+)?)%\)(?:\s*ETA\s*([^\s]+))?/i);
        if (rendMatch && now - lastEmitMs >= 250) {
          lastEmitMs = now;
          const curF = Number(rendMatch[1]);
          const pct = Math.min(100, Math.max(0, Number(rendMatch[3])));
          const eta = rendMatch[4] ? ` · ETA ${rendMatch[4]}` : '';
          if (renderFramesSeen === 0) renderFramesSeen = Math.max(1, curF);
          const elapsedS = Math.max(0.25, (now - renderStartMs) / 1000);
          const fps = Math.round(curF / elapsedS);
          onProgress({
            pass: 2,
            ratio: 0.35 + (pct / 100) * 0.65,
            fps,
            message: `${label} [Gyroflow GPU] — ${Math.round(pct)}% (${fps} fps${eta})`
          });
        }
      }
    });

    onProgress({ pass: 2, ratio: 1.0, message: `${label} [Gyroflow GPU] — 100%` });
    return `gyroflow+${useHevc ? 'hevc_gpu' : 'h264_gpu'}`;
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
