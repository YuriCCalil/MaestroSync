import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { gccPhat } from '../../dsp/fft.js';
import { registerActiveProcess, unregisterActiveProcess } from '../../media/processRegistry.js';
import {
  clamp,
  escapeFilterPath,
  isProgressNoiseLine,
  parseProgressStats,
  runFfmpegWithProgress
} from './ffmpegProgress.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STAB_OPENCL_KERNEL = path.resolve(__dirname, '..', 'stab_nv12.cl');

const TRACK_W = 256;
const TRACK_H = 144;
const TRACK_FRAME_BYTES = TRACK_W * TRACK_H;
const MAX_SAFE_ZOOM = 1.18;

function medianOf(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

function zeroMean(arr) {
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  const mean = sum / arr.length;
  const out = new Float64Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] - mean;
  return out;
}

function computeQuadrantProjections(frameBuf, offset) {
  const xStart = 20, xMid = 128, xEnd = 236;
  const yStart = 12, yMid = 72, yEnd = 132;
  const qW = xMid - xStart;
  const qH = yMid - yStart;

  const horiz = [new Float64Array(qW), new Float64Array(qW), new Float64Array(qW), new Float64Array(qW)];
  const vert = [new Float64Array(qH), new Float64Array(qH), new Float64Array(qH), new Float64Array(qH)];

  for (let py = yStart; py < yEnd; py++) {
    const rowOff = offset + py * TRACK_W;
    const isBottom = py >= yMid ? 2 : 0;
    const vy = py >= yMid ? py - yMid : py - yStart;
    for (let px = xStart; px < xEnd; px++) {
      const luma = frameBuf[rowOff + px];
      const isRight = px >= xMid ? 1 : 0;
      const hx = px >= xMid ? px - xMid : px - xStart;
      const qi = isBottom + isRight;
      horiz[qi][hx] += luma;
      vert[qi][vy] += luma;
    }
  }

  for (let q = 0; q < 4; q++) {
    horiz[q] = zeroMean(horiz[q]);
    vert[q] = zeroMean(vert[q]);
  }
  return { horiz, vert, qW, qH };
}

export async function trackCameraMotionPass(filePath, {
  videoW = 1920,
  videoH = 1080,
  startSec = 0,
  durationSec = 0,
  targetDurSec = 0,
  onProgress = null
} = {}) {
  const progressDurSec = targetDurSec > 0 ? targetDurSec : durationSec;
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-nostats', '-progress', 'pipe:2'];
    if (startSec > 0) args.push('-ss', startSec.toFixed(4));
    if (durationSec > 0) args.push('-t', durationSec.toFixed(4));
    args.push('-noautorotate', '-i', filePath);
    args.push('-an', '-sn', '-dn', '-vf', `scale=${TRACK_W}:${TRACK_H}:flags=fast_bilinear`, '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1');

    const proc = spawn('ffmpeg', args, { windowsHide: true });
    registerActiveProcess(proc);

    let carry = Buffer.alloc(0);
    let prevProj = null;
    const dxNorm = [];
    const dyNorm = [];
    const dAngle = [];
    const stats = { fps: 0, speed: 0 };
    const errorLines = [];
    let stderrBuf = '';
    let lastEmitMs = 0;
    const aspectHOverW = videoW > 0 ? videoH / videoW : 9 / 16;

    const handleFrame = (buf, offset) => {
      const proj = computeQuadrantProjections(buf, offset);
      if (!prevProj) {
        dxNorm.push(0); dyNorm.push(0); dAngle.push(0);
        prevProj = proj;
        return;
      }

      const validX = [], validY = [];
      const qDx = [null, null, null, null];
      const qDy = [null, null, null, null];

      for (let q = 0; q < 4; q++) {
        const rx = gccPhat(proj.horiz[q], prevProj.horiz[q], { floorFactor: 0.12, minLag: -24, maxLag: 24, excludeRadius: 2 });
        const ry = gccPhat(proj.vert[q], prevProj.vert[q], { floorFactor: 0.12, minLag: -24, maxLag: 24, excludeRadius: 2 });
        if (rx.psr >= 3.0) { qDx[q] = rx.fractionalLag; validX.push(rx.fractionalLag); }
        if (ry.psr >= 3.0) { qDy[q] = ry.fractionalLag; validY.push(ry.fractionalLag); }
      }

      if (validX.length < 2 && validY.length < 2) {
        dxNorm.push(0); dyNorm.push(0); dAngle.push(0);
      } else {
        const mx = validX.length >= 2 ? medianOf(validX) : 0;
        const my = validY.length >= 2 ? medianOf(validY) : 0;
        let da = 0, angVotes = 0;
        if (qDy[1] !== null && qDy[0] !== null) { da += ((qDy[1] - qDy[0]) / proj.qW) * aspectHOverW; angVotes++; }
        if (qDy[3] !== null && qDy[2] !== null) { da += ((qDy[3] - qDy[2]) / proj.qW) * aspectHOverW; angVotes++; }
        if (qDx[2] !== null && qDx[0] !== null) { da -= ((qDx[2] - qDx[0]) / proj.qH) / aspectHOverW; angVotes++; }
        if (qDx[3] !== null && qDx[1] !== null) { da -= ((qDx[3] - qDx[1]) / proj.qH) / aspectHOverW; angVotes++; }
        dxNorm.push(mx / TRACK_W);
        dyNorm.push(my / TRACK_H);
        dAngle.push(angVotes > 0 ? clamp(da / angVotes, -0.02, 0.02) : 0);
      }
      prevProj = proj;
    };

    proc.stdout.on('data', (chunk) => {
      carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let off = 0;
      while (off + TRACK_FRAME_BYTES <= carry.length) {
        handleFrame(carry, off);
        off += TRACK_FRAME_BYTES;
      }
      carry = off < carry.length ? Buffer.from(carry.subarray(off)) : Buffer.alloc(0);
    });

    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        parseProgressStats(stats, trimmed);
        if (trimmed.startsWith('out_time_us=')) {
          const us = Number(trimmed.slice(12));
          if (Number.isFinite(us) && us >= 0 && onProgress) {
            const now = Date.now();
            if (now - lastEmitMs >= 250) {
              lastEmitMs = now;
              const sec = us / 1e6;
              const ratio = progressDurSec > 0 ? Math.min(0.99, sec / progressDurSec) : 0;
              onProgress({ processedSec: sec, ratio, fps: stats.fps, speed: stats.speed });
            }
          }
        } else if (!isProgressNoiseLine(trimmed)) {
          errorLines.push(trimmed);
        }
      }
    });

    proc.on('error', (err) => {
      unregisterActiveProcess(proc);
      reject(new Error(`Failed to spawn ffmpeg tracker: ${err.message}`));
    });

    proc.on('close', (code) => {
      unregisterActiveProcess(proc);
      if (code !== 0) {
        reject(new Error(`ffmpeg tracker exited with code ${code}: ${errorLines.join(' | ')}`));
        return;
      }
      if (onProgress) onProgress({ processedSec: progressDurSec, ratio: 1.0, fps: stats.fps, speed: stats.speed });
      resolve({ dxNorm, dyNorm, dAngle, frameCount: dxNorm.length });
    });
  });
}

function gaussianSmoothMirrored(arr, radius) {
  const n = arr.length;
  const out = new Float64Array(n);
  if (n === 0 || radius < 1) {
    out.set(arr);
    return out;
  }
  const r = Math.min(radius, Math.max(1, n - 1));
  const sigma = Math.max(0.8, r / 2.2);
  const kernel = new Float64Array(2 * r + 1);
  let kSum = 0;
  for (let k = -r; k <= r; k++) {
    const w = Math.exp(-(k * k) / (2 * sigma * sigma));
    kernel[k + r] = w;
    kSum += w;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= kSum;

  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let k = -r; k <= r; k++) {
      let idx = i + k;
      if (idx < 0) idx = -idx;
      else if (idx >= n) idx = 2 * n - 2 - idx;
      acc += arr[clamp(idx, 0, n - 1)] * kernel[k + r];
    }
    out[i] = acc;
  }
  return out;
}

export function buildStabilizeTransforms(motion, preset, { fps = 30, videoW = 1920, videoH = 1080 } = {}) {
  const n = motion.frameCount;
  if (n === 0) {
    const empty = Buffer.alloc(24);
    empty[0] = 128; empty[2] = 128; empty[4] = 128; empty[6] = 255; empty[7] = 255;
    empty[16] = 128; empty[18] = 128; empty[20] = 128; empty[22] = 255; empty[23] = 255;
    return empty;
  }

  const X = new Float64Array(n);
  const Y = new Float64Array(n);
  const A = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    X[i] = X[i - 1] + motion.dxNorm[i];
    Y[i] = Y[i - 1] + motion.dyNorm[i];
    A[i] = A[i - 1] + motion.dAngle[i];
  }

  const radius = Math.max(3, Math.round(preset.smoothRadiusSec * fps));
  const smoothX = gaussianSmoothMirrored(X, radius);
  const smoothY = gaussianSmoothMirrored(Y, radius);
  const smoothA = gaussianSmoothMirrored(A, radius);

  const txNorm = new Float64Array(n);
  const tyNorm = new Float64Array(n);
  const ang = new Float64Array(n);
  const reqZoom = new Float64Array(n);
  const aspect = videoW > 0 && videoH > 0 ? videoW / videoH : 16 / 9;

  for (let i = 0; i < n; i++) {
    const cx = clamp(X[i] - smoothX[i], -preset.maxShiftFrac, preset.maxShiftFrac);
    const cy = clamp(Y[i] - smoothY[i], -preset.maxShiftFrac, preset.maxShiftFrac);
    const ca = clamp(A[i] - smoothA[i], -preset.maxAngleRad, preset.maxAngleRad);
    txNorm[i] = cx; tyNorm[i] = cy; ang[i] = ca;

    const absA = Math.abs(ca);
    const cosA = Math.cos(absA), sinA = Math.sin(absA);
    const zx = (1 + 2 * Math.abs(cx)) * cosA + (1 / aspect) * sinA;
    const zy = (1 + 2 * Math.abs(cy)) * cosA + aspect * sinA;
    reqZoom[i] = Math.max(preset.baseZoom, zx, zy);
  }

  const smoothZoom = gaussianSmoothMirrored(reqZoom, Math.round(radius * 1.5));
  const buf = Buffer.alloc(n * 24);
  const pack16 = (u01) => Math.max(0, Math.min(65535, Math.round(clamp(u01, 0, 1) * 65535)));

  for (let i = 0; i < n; i++) {
    let cx = txNorm[i], cy = tyNorm[i], ca = ang[i];
    const finalZoom = Math.min(MAX_SAFE_ZOOM, Math.max(reqZoom[i], smoothZoom[i]));
    if (reqZoom[i] > MAX_SAFE_ZOOM && reqZoom[i] > 1.0001) {
      const shrink = (MAX_SAFE_ZOOM - 1) / (reqZoom[i] - 1);
      cx *= shrink; cy *= shrink; ca *= shrink;
    }

    const invScale = 1 / finalZoom;
    const uTx = pack16(cx / 0.5 + 0.5);
    const uTy = pack16(cy / 0.5 + 0.5);
    const uAng = pack16(ca / 0.5 + 0.5);
    const uSc = pack16((invScale - 0.5) / 0.5);

    const off = i * 24;
    buf[off + 0] = (uTx >> 8) & 255; buf[off + 1] = uTx & 255;
    buf[off + 2] = (uTy >> 8) & 255; buf[off + 3] = uTy & 255;
    buf[off + 4] = (uAng >> 8) & 255; buf[off + 5] = uAng & 255;
    buf[off + 6] = (uSc >> 8) & 255; buf[off + 7] = uSc & 255;

    buf[off + 16] = (uTx >> 8) & 255; buf[off + 17] = uTx & 255;
    buf[off + 18] = (uTy >> 8) & 255; buf[off + 19] = uTy & 255;
    buf[off + 20] = (uAng >> 8) & 255; buf[off + 21] = uAng & 255;
    buf[off + 22] = (uSc >> 8) & 255; buf[off + 23] = uSc & 255;
  }

  return buf;
}

export async function renderOpenClStabilized(track, outPath, {
  rawW = 0,
  rawH = 0,
  evenW,
  evenH,
  paramFps,
  paramsNv12Path,
  hasAudio = false,
  startSec = 0,
  durationSec = 0,
  targetDurSec = 0,
  onProgress = null
}) {
  const kernelEsc = escapeFilterPath(STAB_OPENCL_KERNEL);
  const useHevc = evenW > 4096 || evenH > 4096;
  const codec = useHevc ? 'hevc_nvenc' : 'h264_nvenc';

  const args = [
    '-y', '-v', 'error', '-nostats', '-progress', 'pipe:2',
    '-hwaccel', 'cuda',
    '-init_hw_device', 'opencl=ocl',
    '-filter_hw_device', 'ocl'
  ];

  const isSegment = startSec > 0 || durationSec > 0;
  if (startSec > 0) args.push('-ss', startSec.toFixed(4));
  if (isSegment && durationSec > 0) args.push('-t', durationSec.toFixed(4));

  args.push('-noautorotate', '-i', track.filePath);
  const rawInputFps = Math.max(1, Math.round(paramFps));
  args.push('-f', 'rawvideo', '-pix_fmt', 'nv12', '-s', '8x2', '-r', String(rawInputFps), '-i', paramsNv12Path);

  const ptsStep = (90000 / Math.max(1, paramFps)).toFixed(4);
  const syncAndMeta = `settb=1/90000,setpts=N*${ptsStep},format=nv12,setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709,setsar=1,hwupload`;

  const vFilters = [];
  if ((rawW && rawW !== evenW) || (rawH && rawH !== evenH)) {
    vFilters.push(`scale=${evenW}:${evenH}:flags=bilinear`);
  }
  vFilters.push(syncAndMeta);

  const filterComplexParts = [
    `[0:v]${vFilters.join(',')}[v0]`,
    `[1:v]${syncAndMeta}[v1]`,
    `[v0][v1]program_opencl=source='${kernelEsc}':kernel=stab_nv12:inputs=2:size=${evenW}x${evenH}:shortest=1:ts_sync_mode=default:eof_action=repeat,hwdownload,format=nv12[vout]`
  ];

  args.push('-filter_complex', filterComplexParts.join(';'));
  args.push('-map', '[vout]');

  if (hasAudio) {
    args.push('-map', '0:a?', ...(isSegment ? ['-c:a', 'aac', '-b:a', '192k'] : ['-c:a', 'copy']));
  } else {
    args.push('-an');
  }

  args.push(
    '-c:v', codec,
    '-preset', 'p2',
    '-rc', 'vbr',
    '-cq', '23',
    '-pix_fmt', 'nv12',
    '-fps_mode', 'passthrough',
    '-avoid_negative_ts', 'make_zero',
    '-movflags', '+faststart',
    outPath
  );

  await runFfmpegWithProgress(args, { durationSec: targetDurSec, onProgress });
  return `opencl+${codec}`;
}
