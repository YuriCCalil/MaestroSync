const tableCache = new Map();

export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function getTables(n) {
  let entry = tableCache.get(n);
  if (entry) return entry;

  const bits = Math.round(Math.log2(n));
  const bitRev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let rev = 0;
    let x = i;
    for (let b = 0; b < bits; b++) {
      rev = (rev << 1) | (x & 1);
      x >>= 1;
    }
    bitRev[i] = rev;
  }

  const cosFwd = new Float64Array(n >> 1);
  const sinFwd = new Float64Array(n >> 1);
  for (let k = 0; k < (n >> 1); k++) {
    const angle = (-2 * Math.PI * k) / n;
    cosFwd[k] = Math.cos(angle);
    sinFwd[k] = Math.sin(angle);
  }

  entry = { bitRev, cosFwd, sinFwd };
  tableCache.set(n, entry);
  return entry;
}

/**
 * In-place iterative radix-2 Cooley-Tukey FFT on Float64Array.
 */
export function fft(re, im, inverse = false) {
  const n = re.length;
  if (n <= 1) return;
  if ((n & (n - 1)) !== 0) {
    throw new Error(`FFT length must be a power of 2, got ${n}`);
  }

  const { bitRev, cosFwd, sinFwd } = getTables(n);

  for (let i = 0; i < n; i++) {
    const j = bitRev[i];
    if (i < j) {
      let tmp = re[i];
      re[i] = re[j];
      re[j] = tmp;
      tmp = im[i];
      im[i] = im[j];
      im[j] = tmp;
    }
  }

  const sign = inverse ? -1 : 1;
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let k = 0; k < half; k++) {
        const idx = k * step;
        const wr = cosFwd[idx];
        const wi = sign * sinFwd[idx];
        const evenIdx = i + k;
        const oddIdx = evenIdx + half;

        const tr = wr * re[oddIdx] - wi * im[oddIdx];
        const ti = wr * im[oddIdx] + wi * re[oddIdx];

        re[oddIdx] = re[evenIdx] - tr;
        im[oddIdx] = im[evenIdx] - ti;
        re[evenIdx] += tr;
        im[evenIdx] += ti;
      }
    }
  }

  if (inverse) {
    const invN = 1 / n;
    for (let i = 0; i < n; i++) {
      re[i] *= invN;
      im[i] *= invN;
    }
  }
}

/**
 * Parabolic sub-sample interpolation around peak index in circular array `arr`.
 */
export function parabolicPeak(arr, peakIdx) {
  const n = arr.length;
  const prev = arr[(peakIdx - 1 + n) % n];
  const curr = arr[peakIdx];
  const next = arr[(peakIdx + 1) % n];
  const denom = prev - 2 * curr + next;
  if (Math.abs(denom) < 1e-18) return 0;
  const delta = 0.5 * (prev - next) / denom;
  return Math.max(-0.5, Math.min(0.5, delta));
}

/**
 * Compute regularized GCC-PHAT cross-correlation between `refArr` and `queryArr`.
 * Sign convention: t_ref = t_query + lag / sampleRate
 *   Positive lag k (1..maxLag) => ref[k] aligns with query[0]
 *   Wrapped negative lag N - k => ref[0] aligns with query[k] (lag = -k)
 */
export function gccPhat(refArr, queryArr, options = {}) {
  const refLen = refArr.length;
  const queryLen = queryArr.length;
  if (refLen === 0 || queryLen === 0) {
    return { lag: 0, fractionalLag: 0, peak: 0, psr: 0, corr: new Float64Array(0) };
  }

  const floorFactor = options.floorFactor ?? 0.05;
  const minLag = options.minLag ?? -queryLen + 1;
  const maxLag = options.maxLag ?? refLen - 1;
  const excludeRadius = options.excludeRadius ?? 8;

  const n = nextPow2(refLen + queryLen - 1);
  const aRe = new Float64Array(n);
  const aIm = new Float64Array(n);
  const bRe = new Float64Array(n);
  const bIm = new Float64Array(n);

  aRe.set(refArr);
  bRe.set(queryArr);

  fft(aRe, aIm, false);
  fft(bRe, bIm, false);

  const gRe = new Float64Array(n);
  const gIm = new Float64Array(n);
  const mags = new Float64Array(n);
  let maxMag = 0;

  for (let k = 0; k < n; k++) {
    const ar = aRe[k];
    const ai = aIm[k];
    const br = bRe[k];
    const bi = bIm[k];
    const cr = ar * br + ai * bi;
    const ci = ai * br - ar * bi;
    const m = Math.hypot(cr, ci);
    gRe[k] = cr;
    gIm[k] = ci;
    mags[k] = m;
    if (m > maxMag) maxMag = m;
  }

  const floor = Math.max(1e-12, maxMag * floorFactor);
  for (let k = 0; k < n; k++) {
    const denom = mags[k] + floor;
    gRe[k] /= denom;
    gIm[k] /= denom;
  }

  fft(gRe, gIm, true);

  return extractGccPeak(gRe, refLen, queryLen, { minLag, maxLag, excludeRadius });
}

/**
 * Sum regularized GCC-PHAT cross-correlations across multiple feature bands
 * (e.g., 6-band spectral flux + energy envelopes) before finding the consensus peak.
 */
export function multiBandGccPhat(refBands, queryBands, weights, options = {}) {
  if (!refBands.length || !queryBands.length) {
    return { lag: 0, fractionalLag: 0, peak: 0, psr: 0, corr: new Float64Array(0) };
  }
  const refLen = refBands[0].length;
  const queryLen = queryBands[0].length;
  if (refLen === 0 || queryLen === 0) {
    return { lag: 0, fractionalLag: 0, peak: 0, psr: 0, corr: new Float64Array(0) };
  }

  const floorFactor = options.floorFactor ?? 0.05;
  const minLag = options.minLag ?? -queryLen + 1;
  const maxLag = options.maxLag ?? refLen - 1;
  const excludeRadius = options.excludeRadius ?? 6;
  const n = nextPow2(refLen + queryLen - 1);

  const sumRe = new Float64Array(n);
  const sumIm = new Float64Array(n);
  const aRe = new Float64Array(n);
  const aIm = new Float64Array(n);
  const bRe = new Float64Array(n);
  const bIm = new Float64Array(n);
  const mags = new Float64Array(n);
  let totalWeight = 0;

  for (let band = 0; band < refBands.length; band++) {
    const w = weights ? (weights[band] ?? 1) : 1;
    if (w <= 0) continue;
    aRe.fill(0);
    aIm.fill(0);
    bRe.fill(0);
    bIm.fill(0);
    aRe.set(refBands[band]);
    bRe.set(queryBands[band]);

    fft(aRe, aIm, false);
    fft(bRe, bIm, false);

    let maxMag = 0;
    for (let k = 0; k < n; k++) {
      const cr = aRe[k] * bRe[k] + aIm[k] * bIm[k];
      const ci = aIm[k] * bRe[k] - aRe[k] * bIm[k];
      const m = Math.hypot(cr, ci);
      aRe[k] = cr;
      aIm[k] = ci;
      mags[k] = m;
      if (m > maxMag) maxMag = m;
    }

    const floor = Math.max(1e-12, maxMag * floorFactor);
    for (let k = 0; k < n; k++) {
      const denom = mags[k] + floor;
      sumRe[k] += w * (aRe[k] / denom);
      sumIm[k] += w * (aIm[k] / denom);
    }
    totalWeight += w;
  }

  if (totalWeight > 0) {
    const invW = 1 / totalWeight;
    for (let k = 0; k < n; k++) {
      sumRe[k] *= invW;
      sumIm[k] *= invW;
    }
  }

  fft(sumRe, sumIm, true);
  return extractGccPeak(sumRe, refLen, queryLen, { minLag, maxLag, excludeRadius });
}

function extractGccPeak(corr, refLen, queryLen, { minLag, maxLag, excludeRadius }) {
  const n = corr.length;
  const lo = Math.max(-queryLen + 1, minLag);
  const hi = Math.min(refLen - 1, maxLag);

  let bestLag = 0;
  let bestIdx = 0;
  let bestVal = -Infinity;

  for (let lag = lo; lag <= hi; lag++) {
    const idx = lag >= 0 ? lag : n + lag;
    const val = corr[idx];
    if (val > bestVal) {
      bestVal = val;
      bestLag = lag;
      bestIdx = idx;
    }
  }

  if (!Number.isFinite(bestVal)) {
    return { lag: 0, fractionalLag: 0, peak: 0, psr: 0, corr };
  }

  let sum = 0;
  let sumSq = 0;
  let count = 0;
  // Measure background mean/std across the full valid correlation span so narrow
  // search windows (e.g., +/-0.35s) do not artificially shrink the PSR denominator.
  const bgLo = -queryLen + 1;
  const bgHi = refLen - 1;
  for (let lag = bgLo; lag <= bgHi; lag++) {
    if (Math.abs(lag - bestLag) <= excludeRadius) continue;
    const idx = lag >= 0 ? lag : n + lag;
    const v = corr[idx];
    sum += v;
    sumSq += v * v;
    count++;
  }

  const mean = count > 0 ? sum / count : 0;
  const variance = count > 0 ? Math.max(0, sumSq / count - mean * mean) : 1e-12;
  const std = Math.sqrt(variance);
  const psr = (bestVal - mean) / (std + 1e-12);
  const sub = parabolicPeak(corr, bestIdx);

  return {
    lag: bestLag,
    fractionalLag: bestLag + sub,
    peak: bestVal,
    psr,
    corr
  };
}

/**
 * Simple 2-pole Butterworth bandpass filter (highpass @ lowHz -> lowpass @ highHz)
 * for isolating speech/music transients in fine waveform alignment.
 */
export function bandpassFilter(signal, sampleRate = 16000, lowHz = 200, highHz = 4500) {
  const hp = biquadHighpass(signal, sampleRate, lowHz, 0.7071);
  return biquadLowpass(hp, sampleRate, highHz, 0.7071);
}

function biquadHighpass(input, sr, freq, q) {
  const w0 = (2 * Math.PI * freq) / sr;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  const b0 = ((1 + cosW0) / 2) / a0;
  const b1 = (-(1 + cosW0)) / a0;
  const b2 = ((1 + cosW0) / 2) / a0;
  const a1 = (-2 * cosW0) / a0;
  const a2 = (1 - alpha) / a0;
  return applyBiquad(input, b0, b1, b2, a1, a2);
}

function biquadLowpass(input, sr, freq, q) {
  const w0 = (2 * Math.PI * freq) / sr;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  const b0 = ((1 - cosW0) / 2) / a0;
  const b1 = (1 - cosW0) / a0;
  const b2 = ((1 - cosW0) / 2) / a0;
  const a1 = (-2 * cosW0) / a0;
  const a2 = (1 - alpha) / a0;
  return applyBiquad(input, b0, b1, b2, a1, a2);
}

function applyBiquad(input, b0, b1, b2, a1, a2) {
  const out = new Float64Array(input.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < input.length; i++) {
    const x0 = input[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    out[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  return out;
}
