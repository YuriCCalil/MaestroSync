import { fft } from './fft.js';
import { SYNC_SAMPLE_RATE } from '../media/audioDecoder.js';

export const STFT_FFT_SIZE = 1024;
export const COARSE_HOP = 256; // 16000 / 256 = 62.5 Hz (16 ms per frame)
export const FINE_HOP = 64;    // 16000 / 64  = 250 Hz (4 ms per frame)

const MIN_BIN = 10;  // ~156 Hz
const MAX_BIN = 352; // ~5500 Hz
const PROFILE_BANDS = 24;

// Precompute 24 geometric (log-octave) frequency bands across [MIN_BIN..MAX_BIN]
const PROFILE_RANGES = Array.from({ length: PROFILE_BANDS }, (_, pb) => {
  const fLo = MIN_BIN * ((MAX_BIN / MIN_BIN) ** (pb / PROFILE_BANDS));
  const fHi = MIN_BIN * ((MAX_BIN / MIN_BIN) ** ((pb + 1) / PROFILE_BANDS));
  const bLo = Math.max(0, Math.floor(fLo) - MIN_BIN);
  const bHi = Math.min(MAX_BIN - MIN_BIN, Math.max(bLo + 1, Math.ceil(fHi) - MIN_BIN));
  return [bLo, bHi];
});

// 6 log-frequency bands across [156..5500 Hz] at 15.625 Hz/bin
const BAND_RANGES = [
  [10, 21],   // 156 - 328 Hz
  [21, 41],   // 328 - 640 Hz
  [41, 82],   // 640 - 1281 Hz
  [82, 141],  // 1281 - 2203 Hz
  [141, 230], // 2203 - 3594 Hz
  [230, 352]  // 3594 - 5500 Hz
];

const hannCache = new Map();
function getHannWindow(size) {
  let w = hannCache.get(size);
  if (w) return w;
  w = new Float64Array(size);
  for (let i = 0; i < size; i++) {
    w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (size - 1)));
  }
  hannCache.set(size, w);
  return w;
}

function zNormalize(arr) {
  const n = arr.length;
  if (n === 0) return arr;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += arr[i];
  const mean = sum / n;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const d = arr[i] - mean;
    sumSq += d * d;
  }
  const std = Math.sqrt(sumSq / n);
  if (std < 1e-9) return new Float64Array(n);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = (arr[i] - mean) / std;
  }
  return out;
}

/**
 * Extract 6-band energy + positive spectral flux envelopes at `hopSize`
 * and optional STFT log-magnitude spectrogram for landmark constellation extraction.
 */
export function extractMultiBandFeatures(pcm, {
  sampleRate = SYNC_SAMPLE_RATE,
  fftSize = STFT_FFT_SIZE,
  hopSize = COARSE_HOP,
  keepProfile = false,
  extractPeaks = false,
  onProgress = null
} = {}) {
  const n = pcm.length;
  const numFrames = n >= fftSize ? Math.floor((n - fftSize) / hopSize) + 1 : 0;
  const numBands = BAND_RANGES.length;
  const binSpan = MAX_BIN - MIN_BIN;

  const bandEnergy = Array.from({ length: numBands }, () => new Float64Array(numFrames));
  const bandFlux = Array.from({ length: numBands }, () => new Float64Array(numFrames));
  const totalFlux = new Float64Array(numFrames);
  const specProfile = keepProfile ? new Float32Array(numFrames * PROFILE_BANDS) : null;
  const framePeaks = extractPeaks ? new Array(numFrames) : null;
  let peakCount = 0;

  if (numFrames === 0) {
    return {
      sampleRate,
      hopSize,
      frameRate: sampleRate / hopSize,
      numFrames,
      bandEnergy,
      bandFlux,
      totalFlux,
      specProfile,
      framePeaks,
      peakCount,
      profileBands: PROFILE_BANDS,
      binSpan
    };
  }

  const win = getHannWindow(fftSize);
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const prevLogMag = new Float64Array(binSpan);

  // 3-row rolling ring buffer (~4 KB instead of ~240 MB full spectrogram on 45-min recordings)
  const ringRows = (keepProfile || extractPeaks)
    ? [new Float32Array(binSpan), new Float32Array(binSpan), new Float32Array(binSpan)]
    : null;
  const rowMeans = extractPeaks ? new Float64Array(3) : null;
  const maxPeaksPerFrame = numFrames > 18000 ? 4 : 8;
  const freqRadius = 2;

  for (let t = 0; t < numFrames; t++) {
    const start = t * hopSize;
    for (let i = 0; i < fftSize; i++) {
      re[i] = pcm[start + i] * win[i];
      im[i] = 0;
    }
    fft(re, im, false);

    const curRing = ringRows ? ringRows[t % 3] : null;
    let curRowSum = 0;
    let frameFlux = 0;

    for (let b = 0; b < numBands; b++) {
      const [lo, hi] = BAND_RANGES[b];
      let eSum = 0;
      let fSum = 0;
      for (let k = lo; k < hi; k++) {
        const mag = Math.hypot(re[k], im[k]);
        const lm = Math.log1p(100 * mag);
        const rel = k - MIN_BIN;
        if (curRing) {
          curRing[rel] = lm;
          curRowSum += lm;
        }
        eSum += lm;
        const diff = lm - prevLogMag[rel];
        if (diff > 0 && t > 0) {
          fSum += diff;
          frameFlux += diff;
        }
        prevLogMag[rel] = lm;
      }
      const count = hi - lo;
      bandEnergy[b][t] = eSum / count;
      bandFlux[b][t] = fSum / count;
    }
    totalFlux[t] = frameFlux;
    if (rowMeans) rowMeans[t % 3] = curRowSum / binSpan;

    if (specProfile && curRing) {
      // 24-band geometric (log-octave) normalized spectral profile for verse/chorus disambiguation
      const profOff = t * PROFILE_BANDS;
      let pMean = 0;
      for (let pb = 0; pb < PROFILE_BANDS; pb++) {
        const [bLo, bHi] = PROFILE_RANGES[pb];
        let maxVal = 0;
        for (let f = bLo; f < bHi; f++) {
          if (curRing[f] > maxVal) maxVal = curRing[f];
        }
        specProfile[profOff + pb] = maxVal;
        pMean += maxVal;
      }
      pMean /= PROFILE_BANDS;
      let normSq = 0;
      for (let pb = 0; pb < PROFILE_BANDS; pb++) {
        const v = specProfile[profOff + pb] - pMean;
        specProfile[profOff + pb] = v;
        normSq += v * v;
      }
      const norm = Math.sqrt(normSq);
      if (norm > 1e-6) {
        const inv = 1 / norm;
        for (let pb = 0; pb < PROFILE_BANDS; pb++) {
          specProfile[profOff + pb] *= inv;
        }
      }
    }

    // Detect 2D local maxima for frame (t - 1) once prev, curr, and next rows are in the ring buffer
    if (extractPeaks && t >= 2) {
      const centerT = t - 1;
      const prevRow = ringRows[(t - 2) % 3];
      const centerRow = ringRows[centerT % 3];
      const nextRow = curRing;
      const minAmp = Math.max(0.28, rowMeans[centerT % 3] * 0.95);

      const candidates = [];
      for (let f = freqRadius; f < binSpan - freqRadius; f++) {
        const val = centerRow[f];
        if (val < minAmp) continue;

        let isMax = true;
        for (let df = -freqRadius; df <= freqRadius; df++) {
          if (
            prevRow[f + df] >= val ||
            nextRow[f + df] > val ||
            (df !== 0 && centerRow[f + df] > val)
          ) {
            isMax = false;
            break;
          }
        }
        if (isMax) {
          candidates.push({ f, val });
        }
      }

      if (candidates.length > 0) {
        const picked = selectDistributedPeaks(candidates, binSpan, maxPeaksPerFrame);
        framePeaks[centerT] = picked;
        peakCount += picked.length;
      }
    }

    if (onProgress && t > 0 && (t % 2500 === 0 || t === numFrames - 1)) {
      onProgress(0.85 * ((t + 1) / numFrames));
    }
  }

  for (let b = 0; b < numBands; b++) {
    bandEnergy[b] = zNormalize(bandEnergy[b]);
    bandFlux[b] = zNormalize(bandFlux[b]);
  }

  return {
    sampleRate,
    hopSize,
    frameRate: sampleRate / hopSize,
    numFrames,
    bandEnergy,
    bandFlux,
    totalFlux,
    specProfile,
    framePeaks,
    peakCount,
    profileBands: PROFILE_BANDS,
    binSpan
  };
}

/**
 * Extract Shazam-style 2D spectrogram peak-pair landmarks + inverted index.
 * Uses a 3-row rolling ring buffer to keep memory tiny even on hour-long files.
 */
export function extractAudioFeatures(pcm, sampleRate = SYNC_SAMPLE_RATE, onProgress = null) {
  const mb = extractMultiBandFeatures(pcm, {
    sampleRate,
    fftSize: STFT_FFT_SIZE,
    hopSize: COARSE_HOP,
    keepProfile: true,
    extractPeaks: true,
    onProgress
  });

  const landmarks = buildConstellationLandmarks(mb.framePeaks, mb.numFrames, mb.peakCount);
  mb.framePeaks = null;
  if (onProgress) onProgress(1.0);

  return {
    ...mb,
    ...landmarks
  };
}

function buildConstellationLandmarks(framePeaks, numFrames, peakCount) {
  const index = new Map();
  if (!framePeaks || numFrames < 10) {
    return { index, landmarkCount: 0, peakCount: 0 };
  }

  // Pair each anchor peak (t1, f1) with target peaks (t2, f2) in target zone.
  // Reduce fan-out on long (>5 min) recordings to keep index compact.
  const minDt = 2;
  const maxDt = 63;
  const maxDf = 140;
  const maxTargets = numFrames > 18000 ? 5 : 8;
  const maxPostingSize = 700;
  let landmarkCount = 0;

  for (let t1 = 1; t1 < numFrames - 1; t1++) {
    const anchors = framePeaks[t1];
    if (!anchors) continue;

    for (let a = 0; a < anchors.length; a++) {
      const f1 = anchors[a].f;
      const f1q = Math.floor(f1 / 3); // 0..113 (7 bits)
      let paired = 0;

      const tEnd = Math.min(numFrames - 2, t1 + maxDt);
      for (let t2 = t1 + minDt; t2 <= tEnd && paired < maxTargets; t2++) {
        const targets = framePeaks[t2];
        if (!targets) continue;
        const dtq = (t2 - t1) >> 1; // 1..31 (5 bits)

        for (let b = 0; b < targets.length && paired < maxTargets; b++) {
          const f2 = targets[b].f;
          if (Math.abs(f2 - f1) > maxDf) continue;
          const f2q = Math.floor(f2 / 3); // 0..113 (7 bits)
          const key = (f1q << 12) | (f2q << 5) | dtq;

          let list = index.get(key);
          if (!list) {
            list = [t1];
            index.set(key, list);
            landmarkCount++;
          } else if (list.length < maxPostingSize) {
            list.push(t1);
            landmarkCount++;
          }
          paired++;
        }
      }
    }
  }

  // Prune saturated posting lists (stationary tones / hum)
  for (const [key, list] of index.entries()) {
    if (list.length >= maxPostingSize) {
      index.delete(key);
    }
  }

  return { index, landmarkCount, peakCount };
}

function selectDistributedPeaks(candidates, binSpan, maxPerFrame) {
  if (candidates.length <= maxPerFrame) {
    return candidates.map((c) => ({ f: c.f, val: c.val }));
  }
  // Divide spectrum into 4 zones, pick strongest in each, then fill remaining by amplitude
  const zoneSize = Math.ceil(binSpan / 4);
  const bestInZone = [null, null, null, null];
  for (const c of candidates) {
    const z = Math.min(3, Math.floor(c.f / zoneSize));
    if (!bestInZone[z] || c.val > bestInZone[z].val) {
      bestInZone[z] = c;
    }
  }

  const chosen = new Set();
  const out = [];
  for (const b of bestInZone) {
    if (b) {
      chosen.add(b);
      out.push({ f: b.f, val: b.val });
    }
  }

  if (out.length < maxPerFrame) {
    candidates.sort((x, y) => y.val - x.val);
    for (const c of candidates) {
      if (chosen.has(c)) continue;
      out.push({ f: c.f, val: c.val });
      if (out.length >= maxPerFrame) break;
    }
  }
  return out;
}
