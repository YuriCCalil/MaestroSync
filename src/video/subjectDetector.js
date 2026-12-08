import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probeVideoRotation, uprightFilters } from '../media/ffprobe.js';
import { registerActiveProcess, unregisterActiveProcess } from '../media/processRegistry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_MODEL_PATH = path.join(PROJECT_ROOT, 'tools', 'models', 'yolov8n.onnx');

const INPUT_SIZE = 640;
const FRAME_BYTES = INPUT_SIZE * INPUT_SIZE * 3;
const PLANE_PIXELS = INPUT_SIZE * INPUT_SIZE;

let ortModulePromise = null;

async function loadOrt() {
  if (!ortModulePromise) {
    ortModulePromise = import('onnxruntime-node').then((m) => m.default || m).catch(() => null);
  }
  return ortModulePromise;
}

export async function findSubjectModelPath() {
  const candidates = [process.env.MAESTROSYNC_YOLO_MODEL, DEFAULT_MODEL_PATH].filter(Boolean);
  for (const p of candidates) {
    try {
      if ((await fs.stat(p)).isFile()) return p;
    } catch {
      // continue
    }
  }
  return null;
}

function greedyNms(boxes, iouThresh = 0.45) {
  boxes.sort((a, b) => b.conf - a.conf);
  const kept = [];
  for (const b of boxes) {
    const overlaps = kept.some((k) => {
      const ix = Math.max(0, Math.min(b.x2, k.x2) - Math.max(b.x1, k.x1));
      const iy = Math.max(0, Math.min(b.y2, k.y2) - Math.max(b.y1, k.y1));
      const inter = ix * iy;
      const aB = Math.max(1, (b.x2 - b.x1) * (b.y2 - b.y1));
      const aK = Math.max(1, (k.x2 - k.x1) * (k.y2 - k.y1));
      return inter / (aB + aK - inter + 1e-6) > iouThresh;
    });
    if (!overlaps) kept.push(b);
  }
  return kept;
}

function scoreFraming(persons, contentBox) {
  if (!persons.length) {
    return { personCount: 0, maxPersonConf: 0, subjectAreaFrac: 0, framingScore: 0 };
  }
  const cw = Math.max(1, contentBox.x2 - contentBox.x1);
  const ch = Math.max(1, contentBox.y2 - contentBox.y1);
  const contentArea = cw * ch;

  let areaSum = 0;
  let maxConf = 0;
  let bestComposition = 0;

  for (const p of persons) {
    if (p.conf > maxConf) maxConf = p.conf;
    const x1 = Math.max(contentBox.x1, p.x1);
    const y1 = Math.max(contentBox.y1, p.y1);
    const x2 = Math.min(contentBox.x2, p.x2);
    const y2 = Math.min(contentBox.y2, p.y2);
    const bw = Math.max(0, x2 - x1);
    const bh = Math.max(0, y2 - y1);
    const areaFrac = (bw * bh) / contentArea;
    areaSum += areaFrac;

    // Normalized center inside visible content area [0..1]
    const ncx = ((x1 + x2) * 0.5 - contentBox.x1) / cw;
    const ncy = ((y1 + y2) * 0.5 - contentBox.y1) / ch;

    // Penalize extreme edge-huggers & tiny distant specs
    const edgeDist = Math.min(ncx, 1 - ncx, ncy, 1 - ncy);
    const edgeScore = Math.min(1, edgeDist / 0.16);
    const sizeScore = areaFrac < 0.015 ? areaFrac / 0.015 : (areaFrac > 0.85 ? Math.max(0.3, 1 - (areaFrac - 0.85) * 3) : 1.0);
    // Rule-of-thirds / upper-middle framing bonus
    const vertScore = ncy >= 0.18 && ncy <= 0.78 ? 1.0 : 0.65;
    const comp = p.conf * (0.45 * edgeScore + 0.35 * sizeScore + 0.20 * vertScore);
    if (comp > bestComposition) bestComposition = comp;
  }

  return {
    personCount: persons.length,
    maxPersonConf: Number(maxConf.toFixed(3)),
    subjectAreaFrac: Number(Math.min(1, areaSum).toFixed(3)),
    framingScore: Number(Math.max(0, Math.min(1, bestComposition)).toFixed(3))
  };
}

/**
 * Run GPU DirectML (with CPU fallback) YOLOv8n person/performer detection on sampled frames.
 * Explicitly releases ONNX Runtime session in finally so 0 MB VRAM leaks between runs.
 */
export async function detectVideoSubjects(filePath, {
  durationSec = 0,
  fps = 2,
  rotation = null,
  width = 1920,
  height = 1080,
  confThresh = 0.32,
  onProgress = null
} = {}) {
  const ort = await loadOrt();
  const modelPath = await findSubjectModelPath();
  if (!ort || !modelPath) {
    return { available: false, ep: 'none', sampleRateHz: fps, frames: [] };
  }

  const rot = Number.isFinite(rotation) ? rotation : await probeVideoRotation(filePath);
  const sideways = Math.abs(rot) === 90;
  const dispW = sideways ? (height || 1080) : (width || 1920);
  const dispH = sideways ? (width || 1920) : (height || 1080);

  // Compute exact visible content rect inside 640x640 letterbox
  const scale = Math.min(INPUT_SIZE / Math.max(1, dispW), INPUT_SIZE / Math.max(1, dispH));
  const scaledW = Math.round(dispW * scale);
  const scaledH = Math.round(dispH * scale);
  const padX = Math.floor((INPUT_SIZE - scaledW) / 2);
  const padY = Math.floor((INPUT_SIZE - scaledH) / 2);
  const contentBox = { x1: padX, y1: padY, x2: padX + scaledW, y2: padY + scaledH };

  let ep = 'dml';
  let session = null;
  try {
    session = await ort.InferenceSession.create(modelPath, { executionProviders: ['dml'] });
  } catch {
    ep = 'cpu';
    session = await ort.InferenceSession.create(modelPath, { executionProviders: ['cpu'] });
  }

  const inputName = session.inputNames[0];
  const outputName = session.outputNames[0];
  const inBuf = new Float32Array(3 * PLANE_PIXELS);

  // Downscale on pre-rotation axes first, then rotate tiny frames upright + letterbox to 640x640
  const preScaleW = sideways ? scaledH : scaledW;
  const preScaleH = sideways ? scaledW : scaledH;
  const vf = [
    `fps=${fps}`,
    `scale=${Math.max(2, preScaleW & ~1)}:${Math.max(2, preScaleH & ~1)}:flags=fast_bilinear`,
    ...uprightFilters(rot),
    `pad=${INPUT_SIZE}:${INPUT_SIZE}:(ow-iw)/2:(oh-ih)/2:black`
  ].join(',');

  const frames = [];
  let frameQueue = [];
  let streamEnded = false;
  let streamErr = null;
  let wakeWorker = null;

  const proc = spawn(
    'ffmpeg',
    ['-v', 'error', '-noautorotate', '-i', filePath, '-an', '-sn', '-dn', '-vf', vf, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
    { windowsHide: true }
  );
  registerActiveProcess(proc);

  let carry = Buffer.alloc(0);
  const errChunks = [];

  proc.stdout.on('data', (chunk) => {
    carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    let off = 0;
    while (off + FRAME_BYTES <= carry.length) {
      frameQueue.push(Buffer.from(carry.subarray(off, off + FRAME_BYTES)));
      off += FRAME_BYTES;
    }
    carry = off < carry.length ? Buffer.from(carry.subarray(off)) : Buffer.alloc(0);
    if (frameQueue.length >= 6) proc.stdout.pause();
    if (wakeWorker) { const fn = wakeWorker; wakeWorker = null; fn(); }
  });
  proc.stderr.on('data', (c) => errChunks.push(c.toString('utf8')));
  proc.on('error', (err) => {
    streamErr = err;
    streamEnded = true;
    if (wakeWorker) { const fn = wakeWorker; wakeWorker = null; fn(); }
  });
  proc.on('close', (code) => {
    unregisterActiveProcess(proc);
    if (code !== 0 && !streamErr) {
      streamErr = new Error(`ffmpeg subject proxy exited with code ${code}: ${errChunks.join('').trim()}`);
    }
    streamEnded = true;
    if (wakeWorker) { const fn = wakeWorker; wakeWorker = null; fn(); }
  });

  const t0 = Date.now();
  let lastEmitMs = 0;

  try {
    while (true) {
      if (frameQueue.length === 0) {
        if (streamEnded) break;
        await new Promise((r) => { wakeWorker = r; });
        continue;
      }

      const rgb = frameQueue.shift();
      if (frameQueue.length <= 2) proc.stdout.resume();

      for (let i = 0; i < PLANE_PIXELS; i++) {
        inBuf[i] = rgb[i * 3] / 255;
        inBuf[PLANE_PIXELS + i] = rgb[i * 3 + 1] / 255;
        inBuf[2 * PLANE_PIXELS + i] = rgb[i * 3 + 2] / 255;
      }

      const out = await session.run({ [inputName]: new ort.Tensor('float32', inBuf, [1, 3, INPUT_SIZE, INPUT_SIZE]) });
      const oT = out[outputName];
      const data = oT.data;
      const numAnchors = oT.dims[2];

      const cands = [];
      for (let a = 0; a < numAnchors; a++) {
        const conf = data[4 * numAnchors + a]; // COCO class 0 = person
        if (conf >= confThresh) {
          const cx = data[0 * numAnchors + a];
          const cy = data[1 * numAnchors + a];
          const w = data[2 * numAnchors + a];
          const h = data[3 * numAnchors + a];
          cands.push({ x1: cx - w * 0.5, y1: cy - h * 0.5, x2: cx + w * 0.5, y2: cy + h * 0.5, conf });
        }
      }

      const persons = greedyNms(cands, 0.45);
      const t = Number((frames.length / fps).toFixed(3));
      frames.push({ t, ...scoreFraming(persons, contentBox) });

      if (onProgress) {
        const now = Date.now();
        if (now - lastEmitMs >= 300) {
          lastEmitMs = now;
          const ratio = durationSec > 0 ? Math.min(0.99, t / durationSec) : 0;
          const infFps = Math.round(frames.length / Math.max(0.1, (now - t0) / 1000));
          onProgress({ ratio, analyzedSec: t, fps: infFps, ep });
        }
      }
    }

    if (streamErr) throw streamErr;
    if (onProgress) onProgress({ ratio: 1.0, analyzedSec: durationSec, fps: Math.round(frames.length / Math.max(0.1, (Date.now() - t0) / 1000)), ep });

    return { available: true, ep, sampleRateHz: fps, frameCount: frames.length, frames };
  } finally {
    unregisterActiveProcess(proc);
    try { await session.release(); } catch { /* ignore */ }
  }
}
