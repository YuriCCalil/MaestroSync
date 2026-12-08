import { spawn } from 'node:child_process';
import { gccPhat } from '../dsp/fft.js';
import { registerActiveProcess, unregisterActiveProcess } from '../media/processRegistry.js';
import { probeVideoRotation, uprightFilters } from '../media/ffprobe.js';

const ANALYZE_W = 160;
const ANALYZE_H = 90;
const FRAME_BYTES = ANALYZE_W * ANALYZE_H * 3;
const PIXEL_COUNT = ANALYZE_W * ANALYZE_H;

function quantile(sortedArr, q) {
  if (!sortedArr.length) return 0;
  const pos = (sortedArr.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (base + 1 < sortedArr.length) {
    return sortedArr[base] + rest * (sortedArr[base + 1] - sortedArr[base]);
  }
  return sortedArr[base];
}

function zeroMean(arr) {
  let sum = 0;
  for (let i = 0; i < arr.length; i++) sum += arr[i];
  const mean = sum / arr.length;
  const out = new Float64Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[i] - mean;
  return out;
}

/**
 * Analyze mobile camera motion, sharpness, exposure, and spatial structure at 4 fps
 * via a single fast FFmpeg rawvideo stream (160x90 RGB24).
 */
export async function analyzeMobileVideo(filePath, options = {}) {
  const rotation = Number.isFinite(options.rotation) ? options.rotation : await probeVideoRotation(filePath);
  return analyzeMobileVideoImpl(filePath, { ...options, rotation });
}

function analyzeMobileVideoImpl(filePath, {
  durationSec = 0,
  fps = 4,
  rotation = 0,
  onProgress = null
} = {}) {
  return new Promise((resolve, reject) => {
    // -noautorotate keeps FFmpeg from rotating every full-res frame on the CPU.
    // We downscale first (to the pre-rotation shape), then rotate the tiny frame upright
    // so floor/sky detection still sees the picture the right way up.
    const sideways = rotation === 90 || rotation === -90;
    const preW = sideways ? ANALYZE_H : ANALYZE_W;
    const preH = sideways ? ANALYZE_W : ANALYZE_H;
    const vf = [`fps=${fps}`, `scale=${preW}:${preH}:flags=fast_bilinear`, ...uprightFilters(rotation)].join(',');
    const args = [
      '-v', 'error',
      '-nostats',
      '-progress', 'pipe:2',
      '-noautorotate',
      '-i', filePath,
      '-an', '-sn', '-dn',
      '-vf', vf,
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1'
    ];

    const proc = spawn('ffmpeg', args, { windowsHide: true });
    registerActiveProcess(proc);

    let carry = Buffer.alloc(0);
    const frames = [];
    const errorLines = [];
    let stderrBuf = '';
    let lastEmitMs = 0;
    let lastFps = 0;
    let lastSpeed = 0;

    let prevY = null;
    let prevHoriz = null;
    let prevVert = null;
    let prevSpeed = 0;

    const processFrame = (buf, offset) => {
      const frameIdx = frames.length;
      const t = frameIdx / fps;
      const yPlane = new Float32Array(PIXEL_COUNT);
      const horiz = new Float64Array(ANALYZE_W);
      const vert = new Float64Array(ANALYZE_H);

      // 6x4 spatial grid sums for color/texture spread (detects uniform floors/walls/pockets)
      const gridW = 6;
      const gridH = 4;
      const gridN = gridW * gridH;
      const gridR = new Float64Array(gridN);
      const gridG = new Float64Array(gridN);
      const gridB = new Float64Array(gridN);
      const gridCnt = new Int32Array(gridN);

      let sumY = 0;
      let sumY2 = 0;
      let upperSum = 0, upperSum2 = 0, upperCnt = 0;
      let lowerSum = 0, lowerSum2 = 0, lowerCnt = 0;
      let skinSubjectPx = 0, subjectZonePx = 0;
      let mad = 0;

      const splitRow = Math.floor(ANALYZE_H * 0.6);
      const subY0 = Math.floor(ANALYZE_H * 0.12);
      const subY1 = Math.floor(ANALYZE_H * 0.78);
      const subX0 = Math.floor(ANALYZE_W * 0.14);
      const subX1 = Math.floor(ANALYZE_W * 0.86);

      for (let py = 0; py < ANALYZE_H; py++) {
        const gy = Math.min(gridH - 1, Math.floor((py * gridH) / ANALYZE_H));
        const inSubY = py >= subY0 && py < subY1;
        for (let px = 0; px < ANALYZE_W; px++) {
          const pIdx = py * ANALYZE_W + px;
          const bOff = offset + pIdx * 3;
          const r = buf[bOff];
          const g = buf[bOff + 1];
          const b = buf[bOff + 2];
          const y = 0.299 * r + 0.587 * g + 0.114 * b;

          yPlane[pIdx] = y;
          sumY += y;
          sumY2 += y * y;
          horiz[px] += y;
          vert[py] += y;

          if (inSubY && px >= subX0 && px < subX1) {
            subjectZonePx++;
            // YCbCr skin-tone cluster heuristic for performer/face presence in subject zone
            if (y > 42 && y < 235) {
              const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
              const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
              if (cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173) {
                skinSubjectPx++;
              }
            }
          }

          if (py < splitRow) {
            upperSum += y;
            upperSum2 += y * y;
            upperCnt++;
          } else {
            lowerSum += y;
            lowerSum2 += y * y;
            lowerCnt++;
          }

          const gx = Math.min(gridW - 1, Math.floor((px * gridW) / ANALYZE_W));
          const gi = gy * gridW + gx;
          gridR[gi] += r;
          gridG[gi] += g;
          gridB[gi] += b;
          gridCnt[gi]++;

          if (prevY) {
            mad += Math.abs(y - prevY[pIdx]);
          }
        }
      }

      const meanLuma = sumY / PIXEL_COUNT;
      const lumaStd = Math.sqrt(Math.max(0, sumY2 / PIXEL_COUNT - meanLuma * meanLuma));
      const upperMean = upperCnt > 0 ? upperSum / upperCnt : 0;
      const upperContrast = upperCnt > 0 ? Math.sqrt(Math.max(0, upperSum2 / upperCnt - upperMean * upperMean)) : 0;
      const lowerMean = lowerCnt > 0 ? lowerSum / lowerCnt : 0;
      const lowerContrast = lowerCnt > 0 ? Math.sqrt(Math.max(0, lowerSum2 / lowerCnt - lowerMean * lowerMean)) : 0;

      // Discrete Laplacian edge sharpness + Tenengrad Sobel gradient variance + rule-of-thirds focus
      let lapSum = 0;
      let tenSum = 0;
      let thirdsLapSum = 0;
      let thirdsLapCnt = 0;
      const tY0 = Math.floor(ANALYZE_H * 0.2);
      const tY1 = Math.floor(ANALYZE_H * 0.72);
      const tX0 = Math.floor(ANALYZE_W * 0.2);
      const tX1 = Math.floor(ANALYZE_W * 0.8);
      for (let py = 1; py < ANALYZE_H - 1; py++) {
        const row = py * ANALYZE_W;
        const inTY = py >= tY0 && py < tY1;
        for (let px = 1; px < ANALYZE_W - 1; px++) {
          const idx = row + px;
          const lap = Math.abs(
            4 * yPlane[idx] - yPlane[idx - 1] - yPlane[idx + 1] - yPlane[idx - ANALYZE_W] - yPlane[idx + ANALYZE_W]
          );
          lapSum += lap;
          const gx = (yPlane[idx - ANALYZE_W + 1] + 2 * yPlane[idx + 1] + yPlane[idx + ANALYZE_W + 1]) -
                     (yPlane[idx - ANALYZE_W - 1] + 2 * yPlane[idx - 1] + yPlane[idx + ANALYZE_W - 1]);
          const gy = (yPlane[idx + ANALYZE_W - 1] + 2 * yPlane[idx + ANALYZE_W] + yPlane[idx + ANALYZE_W + 1]) -
                     (yPlane[idx - ANALYZE_W - 1] + 2 * yPlane[idx - ANALYZE_W] + yPlane[idx - ANALYZE_W + 1]);
          tenSum += Math.hypot(gx, gy);
          if (inTY && px >= tX0 && px < tX1) {
            thirdsLapSum += lap;
            thirdsLapCnt++;
          }
        }
      }
      const innerPx = (ANALYZE_W - 2) * (ANALYZE_H - 2);
      const sharpness = lapSum / innerPx;
      const tenengrad = tenSum / innerPx;
      const thirdsSharp = thirdsLapCnt > 0 ? thirdsLapSum / thirdsLapCnt : 0;
      const thirdsRatio = sharpness > 0.5 ? Math.min(1.5, thirdsSharp / sharpness) : 0;
      const skinFrac = subjectZonePx > 0 ? skinSubjectPx / subjectZonePx : 0;
      // Sweet spot for performer/face presence: 1%..18% skin in subject zone + strong rule-of-thirds detail
      const skinScore = skinFrac < 0.005 ? 0.15 : skinFrac <= 0.22 ? Math.min(1, skinFrac / 0.05) : Math.max(0.25, 1 - (skinFrac - 0.22) * 2.0);
      const framingScore = Math.min(1, thirdsRatio / 1.15);
      const subjectScore = Math.max(0, Math.min(1, 0.55 * skinScore + 0.45 * framingScore));

      // Spatial 6x4 grid RGB variance (low when camera points at uniform ground/wall)
      let mR = 0, mG = 0, mB = 0;
      for (let i = 0; i < gridN; i++) {
        const c = Math.max(1, gridCnt[i]);
        gridR[i] /= c;
        gridG[i] /= c;
        gridB[i] /= c;
        mR += gridR[i];
        mG += gridG[i];
        mB += gridB[i];
      }
      mR /= gridN;
      mG /= gridN;
      mB /= gridN;
      let varSum = 0;
      for (let i = 0; i < gridN; i++) {
        const dr = gridR[i] - mR;
        const dg = gridG[i] - mG;
        const db = gridB[i] - mB;
        varSum += (dr * dr + dg * dg + db * db) / 3;
      }
      const gridColorSpread = Math.sqrt(varSum / gridN);

      const curHoriz = zeroMean(horiz);
      const curVert = zeroMean(vert);

      let dx = 0;
      let dy = 0;
      let speed = 0;
      let jerk = 0;
      let frameMad = 0;

      if (prevHoriz && prevVert) {
        frameMad = mad / PIXEL_COUNT;
        const gxRes = gccPhat(curHoriz, prevHoriz, {
          floorFactor: 0.12,
          minLag: -Math.floor(ANALYZE_W * 0.35),
          maxLag: Math.floor(ANALYZE_W * 0.35),
          excludeRadius: 3
        });
        const gyRes = gccPhat(curVert, prevVert, {
          floorFactor: 0.12,
          minLag: -Math.floor(ANALYZE_H * 0.35),
          maxLag: Math.floor(ANALYZE_H * 0.35),
          excludeRadius: 3
        });

        // Require meaningful correlation peak & frame difference; otherwise fallback to 0
        dx = gxRes.psr >= 4.0 ? gxRes.fractionalLag : 0;
        dy = gyRes.psr >= 4.0 ? gyRes.fractionalLag : 0;
        speed = Math.hypot(dx, dy);
        jerk = Math.abs(speed - prevSpeed);
      }

      // Sliding 1-second directional pan coherence: ~1.0 on intentional smooth pans, ~0.2 on stationary tremor
      let sumDxW = dx;
      let sumDyW = dy;
      let sumSpdW = speed;
      const cohLookback = Math.min(frames.length, Math.max(1, Math.round(fps) - 1));
      for (let k = frames.length - cohLookback; k < frames.length; k++) {
        sumDxW += frames[k].dx;
        sumDyW += frames[k].dy;
        sumSpdW += frames[k].speed;
      }
      const panCoherence = sumSpdW > 0.15 ? Math.min(1, Math.hypot(sumDxW, sumDyW) / (sumSpdW + 1e-6)) : 0;

      frames.push({
        t: Number(t.toFixed(3)),
        dx: Number(dx.toFixed(3)),
        dy: Number(dy.toFixed(3)),
        speed: Number(speed.toFixed(3)),
        jerk: Number(jerk.toFixed(3)),
        panCoherence: Number(panCoherence.toFixed(3)),
        subjectScore: Number(subjectScore.toFixed(3)),
        mad: Number(frameMad.toFixed(3)),
        meanLuma: Number(meanLuma.toFixed(2)),
        lumaStd: Number(lumaStd.toFixed(2)),
        sharpness: Number(sharpness.toFixed(2)),
        tenengrad: Number(tenengrad.toFixed(2)),
        gridColorSpread: Number(gridColorSpread.toFixed(2)),
        upperContrast: Number(upperContrast.toFixed(2)),
        lowerContrast: Number(lowerContrast.toFixed(2))
      });

      prevY = yPlane;
      prevHoriz = curHoriz;
      prevVert = curVert;
      prevSpeed = speed;
    };

    proc.stdout.on('data', (chunk) => {
      carry = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let off = 0;
      while (off + FRAME_BYTES <= carry.length) {
        processFrame(carry, off);
        off += FRAME_BYTES;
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
        if (trimmed.startsWith('fps=')) {
          const f = Number(trimmed.slice(4));
          if (Number.isFinite(f) && f >= 0) lastFps = f;
        } else if (trimmed.startsWith('speed=')) {
          const sp = Number(trimmed.slice(6).replace(/x$/i, '').trim());
          if (Number.isFinite(sp) && sp >= 0) lastSpeed = sp;
        } else if (trimmed.startsWith('out_time_us=')) {
          const us = Number(trimmed.slice(12));
          if (Number.isFinite(us) && us >= 0 && onProgress) {
            const now = Date.now();
            if (now - lastEmitMs >= 250) {
              lastEmitMs = now;
              const sec = us / 1e6;
              const ratio = durationSec > 0 ? Math.min(0.99, sec / durationSec) : 0;
              onProgress({ analyzedSec: sec, ratio, fps: lastFps, speed: lastSpeed });
            }
          }
        } else if (
          !trimmed.startsWith('frame=') &&
          !trimmed.startsWith('fps=') &&
          !trimmed.startsWith('stream_') &&
          !trimmed.startsWith('bitrate=') &&
          !trimmed.startsWith('total_size=') &&
          !trimmed.startsWith('out_time_ms=') &&
          !trimmed.startsWith('out_time=') &&
          !trimmed.startsWith('dup_frames=') &&
          !trimmed.startsWith('drop_frames=') &&
          !trimmed.startsWith('speed=') &&
          !trimmed.startsWith('progress=')
        ) {
          errorLines.push(trimmed);
        }
      }
    });

    proc.on('error', (err) => {
      unregisterActiveProcess(proc);
      reject(new Error(`Failed to spawn ffmpeg motion analyzer for "${filePath}": ${err.message}`));
    });

    proc.on('close', (code) => {
      unregisterActiveProcess(proc);
      if (code !== 0) {
        reject(new Error(`ffmpeg motion analyzer exited with code ${code}: ${errorLines.join(' | ')}`));
        return;
      }

      if (onProgress) onProgress({ analyzedSec: durationSec || frames.length / fps, ratio: 1.0 });

      const sharpVals = frames.map((f) => f.sharpness).sort((a, b) => a - b);
      const tenVals = frames.map((f) => f.tenengrad || 0).sort((a, b) => a - b);
      const contrastVals = frames.map((f) => f.lumaStd).sort((a, b) => a - b);
      const spreadVals = frames.map((f) => f.gridColorSpread).sort((a, b) => a - b);

      const actualDur = durationSec > 0 ? durationSec : frames.length / fps;
      resolve({
        sampleRateHz: fps,
        frameCount: frames.length,
        durationSec: actualDur,
        stats: {
          medianSharpness: Number(quantile(sharpVals, 0.5).toFixed(2)),
          p75Sharpness: Number(quantile(sharpVals, 0.75).toFixed(2)),
          p75Tenengrad: Number(quantile(tenVals, 0.75).toFixed(2)),
          medianContrast: Number(quantile(contrastVals, 0.5).toFixed(2)),
          p75GridSpread: Number(quantile(spreadVals, 0.75).toFixed(2))
        },
        frames
      });
    });
  });
}
