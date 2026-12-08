/**
 * Lightweight musical & acoustic cue extractor operating on already-decoded 16 kHz mono PCM.
 * Produces a 10 Hz normalized energy curve and phrase/breath/beat cut-snap points in < 50 ms.
 */

function quantile(arr, q) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return base + 1 < s.length ? s[base] + rest * (s[base + 1] - s[base]) : s[base];
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Extract 10 Hz RMS energy envelope, onset flux, and musical phrase/downbeat cut cues.
 * @param {Float32Array} pcm - 16 kHz mono PCM samples
 * @param {number} sampleRate
 * @param {{ hopSec?: number }} options
 */
export function extractAudioCues(pcm, sampleRate = 16000, { hopSec = 0.1 } = {}) {
  if (!pcm || pcm.length < sampleRate * 0.5) {
    return {
      hopSec,
      durationSec: 0,
      rmsNorm: [],
      cutCues: []
    };
  }

  const hopSamples = Math.max(160, Math.round(sampleRate * hopSec));
  const winSamples = hopSamples * 2;
  const nFrames = Math.max(1, Math.floor((pcm.length - winSamples) / hopSamples) + 1);

  const logRms = new Float32Array(nFrames);
  const hfDiff = new Float32Array(nFrames);

  for (let i = 0; i < nFrames; i++) {
    const start = i * hopSamples;
    const end = Math.min(pcm.length, start + winSamples);
    let sumSq = 0;
    let diffSq = 0;
    let prev = pcm[start] || 0;
    for (let s = start; s < end; s++) {
      const v = pcm[s];
      sumSq += v * v;
      const d = v - prev;
      diffSq += d * d;
      prev = v;
    }
    const len = Math.max(1, end - start);
    logRms[i] = Math.log10(Math.sqrt(sumSq / len) + 1e-5);
    hfDiff[i] = Math.log10(Math.sqrt(diffSq / len) + 1e-5);
  }

  // Normalize log-RMS robustly between p10 and p95
  const p10 = quantile(logRms, 0.1);
  const p95 = quantile(logRms, 0.95);
  const span = Math.max(0.25, p95 - p10);

  const rmsNorm = new Array(nFrames);
  for (let i = 0; i < nFrames; i++) {
    rmsNorm[i] = Number(clamp((logRms[i] - p10) / span, 0, 1).toFixed(3));
  }

  // Smooth RMS with 5-frame (~0.5s) moving average for phrase-dip detection
  const smoothRms = new Float32Array(nFrames);
  for (let i = 0; i < nFrames; i++) {
    let sum = 0;
    let cnt = 0;
    for (let k = Math.max(0, i - 2); k <= Math.min(nFrames - 1, i + 2); k++) {
      sum += rmsNorm[k];
      cnt++;
    }
    smoothRms[i] = sum / Math.max(1, cnt);
  }

  // Half-wave rectified onset strength combining broadband RMS rise + high-frequency attack
  const onset = new Float32Array(nFrames);
  for (let i = 1; i < nFrames; i++) {
    const dRms = Math.max(0, rmsNorm[i] - rmsNorm[i - 1]);
    const dHf = Math.max(0, (hfDiff[i] - hfDiff[i - 1]) / span);
    onset[i] = 0.65 * dRms + 0.35 * dHf;
  }
  const onsetThresh = Math.max(0.08, quantile(onset, 0.85));

  // Collect musical cut cues:
  // 1) Phrase boundaries / breath pauses (local minima in smoothRms after sustained sound)
  // 2) Strong downbeats / solo entries (local maxima in onset >= onsetThresh)
  const rawCues = [];
  for (let i = 2; i < nFrames - 2; i++) {
    const tSec = Number((i * hopSec).toFixed(2));
    // Breath pause / phrase dip
    const isDip =
      smoothRms[i] <= smoothRms[i - 1] &&
      smoothRms[i] <= smoothRms[i + 1] &&
      (Math.max(smoothRms[i - 2], smoothRms[i + 2]) - smoothRms[i]) >= 0.12;
    if (isDip) {
      const depth = Math.max(smoothRms[i - 2], smoothRms[i + 2]) - smoothRms[i];
      rawCues.push({ tSec, strength: Number(clamp(0.5 + depth * 1.5, 0.5, 1.0).toFixed(2)), kind: 'phrase' });
      continue;
    }
    // Strong musical attack / downbeat / chorus entry
    if (
      onset[i] >= onsetThresh &&
      onset[i] >= onset[i - 1] &&
      onset[i] > onset[i + 1]
    ) {
      const str = clamp(onset[i] / (onsetThresh * 2.2), 0.35, 0.95);
      rawCues.push({ tSec, strength: Number(str.toFixed(2)), kind: 'beat' });
    }
  }

  // Non-maximum suppression: keep strongest cue within any 0.30s neighborhood
  const cutCues = [];
  for (const c of rawCues) {
    const prev = cutCues[cutCues.length - 1];
    if (prev && (c.tSec - prev.tSec) < 0.3) {
      if (c.strength > prev.strength) cutCues[cutCues.length - 1] = c;
    } else {
      cutCues.push(c);
    }
  }

  return {
    hopSec,
    durationSec: Number((pcm.length / sampleRate).toFixed(2)),
    rmsNorm,
    cutCues
  };
}

/**
 * Align master audio cues onto a mobile track's local timeline [0..mobileDurationSec],
 * where mobile local time `t_mob` corresponds to master audio time `t_mob + offsetSec`.
 */
export function sliceAudioCuesForOffset(masterCues, offsetSec, mobileDurationSec) {
  if (!masterCues || !Array.isArray(masterCues.rmsNorm) || masterCues.rmsNorm.length === 0) {
    return null;
  }
  const hopSec = masterCues.hopSec || 0.1;
  const nOut = Math.max(1, Math.ceil(mobileDurationSec / hopSec));
  const rmsNorm = new Array(nOut);
  const srcLen = masterCues.rmsNorm.length;

  for (let i = 0; i < nOut; i++) {
    const masterT = i * hopSec + offsetSec;
    const idx = Math.round(masterT / hopSec);
    rmsNorm[i] = idx >= 0 && idx < srcLen ? masterCues.rmsNorm[idx] : 0.5;
  }

  const cutCues = [];
  for (const c of masterCues.cutCues || []) {
    const localT = c.tSec - offsetSec;
    if (localT >= 0 && localT <= mobileDurationSec) {
      cutCues.push({
        tSec: Number(localT.toFixed(2)),
        strength: c.strength,
        kind: c.kind
      });
    }
  }

  return {
    hopSec,
    durationSec: Number(mobileDurationSec.toFixed(2)),
    rmsNorm,
    cutCues
  };
}
