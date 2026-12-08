import { fft, gccPhat, multiBandGccPhat, bandpassFilter, nextPow2 } from './fft.js';
import { extractMultiBandFeatures, FINE_HOP, STFT_FFT_SIZE } from './features.js';
import { SYNC_SAMPLE_RATE } from '../media/audioDecoder.js';

/**
 * Match two audio tracks (`ref` and `query`) using:
 *  1. Constellation peak-pair landmark voting (handles speech+music mixes, bleed, multi-segment react clips)
 *  2. 6-band spectral-flux + energy GCC-PHAT (handles pure speech, beats, reverberant rooms)
 *  3. High-resolution in-memory PCM fine refinement (sub-ms waveform or 4ms spectral flux)
 *
 * Sign convention: t_ref = t_query + offsetSec
 */
export function matchPair(refFeat, queryFeat, refPcm, queryPcm, options = {}) {
  const detectSegments = Boolean(options.detectSegments);
  const frameRate = refFeat.frameRate; // 62.5 Hz

  // 1. Landmark Constellation Voting
  const landmarkRes = matchLandmarks(refFeat, queryFeat, {
    frameRate,
    detectSegments
  });

  // 2. Multi-band Spectral Flux + Energy GCC-PHAT
  const refBands = [...refFeat.bandFlux, ...refFeat.bandEnergy];
  const queryBands = [...queryFeat.bandFlux, ...queryFeat.bandEnergy];
  const weights = [
    1.0, 1.0, 1.0, 1.0, 1.0, 1.0,
    0.35, 0.35, 0.35, 0.35, 0.35, 0.35
  ];

  const fluxGcc = multiBandGccPhat(refBands, queryBands, weights, {
    floorFactor: 0.05,
    excludeRadius: 6
  });
  const fluxOffsetSec = fluxGcc.fractionalLag / frameRate;

  // 3. Choose coarse offset candidate(s)
  const topLandmark = landmarkRes.peaks[0] || null;
  let coarseOffsetSec = fluxOffsetSec;
  let coarseSource = 'flux-gcc';

  if (topLandmark && topLandmark.votes >= landmarkRes.threshold) {
    // Check if landmark and flux agree within 0.35s
    if (Math.abs(topLandmark.offsetSec - fluxOffsetSec) <= 0.35 && fluxGcc.psr >= 4.5) {
      coarseSource = 'hybrid';
      coarseOffsetSec = fluxGcc.psr >= 6.0 ? fluxOffsetSec : topLandmark.offsetSec;
    } else if (topLandmark.snr >= 8.0 || fluxGcc.psr < 5.5) {
      coarseSource = 'landmarks';
      coarseOffsetSec = topLandmark.offsetSec;
    } else if (fluxGcc.psr >= 7.0) {
      coarseSource = 'flux-gcc';
      coarseOffsetSec = fluxOffsetSec;
    } else {
      coarseSource = 'landmarks';
      coarseOffsetSec = topLandmark.offsetSec;
    }
  }

  // 4. Fine Refinement on in-memory 16 kHz PCM
  const refined = refineOffsetFine(refPcm, queryPcm, refFeat.totalFlux, coarseOffsetSec, {
    sampleRate: SYNC_SAMPLE_RATE,
    frameRate
  });

  // Also test the alternate coarse hypothesis if landmark & flux disagreed and first didn't lock strongly
  let finalOffsetSec = refined.offsetSec;
  let finalMethod = refined.method === 'coarse-fallback' ? coarseSource : `${coarseSource}+${refined.method}`;
  let finalFinePsr = refined.finePsr;
  let driftMs = refined.driftMs;
  let driftPpm = refined.driftPpm;

  if (
    topLandmark &&
    topLandmark.votes >= landmarkRes.threshold &&
    Math.abs(topLandmark.offsetSec - fluxOffsetSec) > 0.35 &&
    finalFinePsr < 6.0
  ) {
    const altGuess = coarseOffsetSec === fluxOffsetSec ? topLandmark.offsetSec : fluxOffsetSec;
    const altRefined = refineOffsetFine(refPcm, queryPcm, refFeat.totalFlux, altGuess, {
      sampleRate: SYNC_SAMPLE_RATE,
      frameRate
    });
    if (altRefined.finePsr > finalFinePsr + 1.0) {
      finalOffsetSec = altRefined.offsetSec;
      finalFinePsr = altRefined.finePsr;
      driftMs = altRefined.driftMs;
      driftPpm = altRefined.driftPpm;
      finalMethod = `${coarseOffsetSec === fluxOffsetSec ? 'landmarks' : 'flux-gcc'}+${altRefined.method}`;
    }
  }

  // 5. Refine multi-segment hits if requested or if multiple distinct landmark peaks exist
  let segments = [];
  if (detectSegments || landmarkRes.peaks.length > 1) {
    const harmonicSegments = detectSegments
      ? detectSegmentsByHarmonicProfile(refFeat, queryFeat, refPcm, queryPcm, {
          frameRate,
          sampleRate: SYNC_SAMPLE_RATE,
          minSegmentSec: options.minSegmentSec ?? 2.0,
          gapSplitSec: options.gapSplitSec ?? 2.5,
          onProgress: options.onProgress
        })
      : [];
    const lmSegments = buildRefinedSegments(landmarkRes.peaks, refFeat, queryFeat, refPcm, queryPcm, {
      frameRate,
      sampleRate: SYNC_SAMPLE_RATE,
      minSegmentSec: options.minSegmentSec ?? 2.0,
      gapSplitSec: options.gapSplitSec ?? 2.5
    }).filter((seg) => {
      const qCenter = Math.round(((seg.sourceIn + seg.sourceOut) * 0.5) * frameRate);
      const halfWin = Math.max(15, Math.round(1.0 * frameRate));
      const offFrames = Math.round(seg.offsetSec * frameRate);
      return scoreSpectralMatch(refFeat, queryFeat, Math.max(0, qCenter - halfWin), offFrames, halfWin * 2) >= 0.42;
    });
    segments = mergeSegmentCandidates([...harmonicSegments, ...lmSegments]);
  }

  // 6. Compute normalized confidence [0..1]
  const confidence = computeConfidence({
    fluxPsr: fluxGcc.psr,
    finePsr: finalFinePsr,
    landmarkVotes: topLandmark ? topLandmark.votes : 0,
    landmarkSnr: topLandmark ? topLandmark.snr : 0,
    landmarkThreshold: landmarkRes.threshold,
    segments
  });

  return {
    offsetSec: finalOffsetSec,
    confidence,
    psr: Math.max(fluxGcc.psr, finalFinePsr),
    fluxPsr: fluxGcc.psr,
    finePsr: finalFinePsr,
    landmarkVotes: topLandmark ? topLandmark.votes : 0,
    landmarkSnr: topLandmark ? topLandmark.snr : 0,
    method: finalMethod,
    driftMs,
    driftPpm,
    segments
  };
}

function matchLandmarks(refFeat, queryFeat, { frameRate, detectSegments }) {
  const refIndex = refFeat.index;
  const queryIndex = queryFeat.index;
  if (!refIndex || !queryIndex || refIndex.size === 0 || queryIndex.size === 0) {
    return { peaks: [], threshold: 10 };
  }

  // Map integer frame offset delta = t_r - t_q -> array of { tq, tr }
  const votesByDelta = new Map();
  let minDelta = Infinity;
  let maxDelta = -Infinity;

  for (const [key, qTimes] of queryIndex.entries()) {
    const rTimes = refIndex.get(key);
    if (!rTimes) continue;

    // Avoid quadratic explosion on moderately common hashes
    if (qTimes.length * rTimes.length > 1600) continue;

    for (let i = 0; i < qTimes.length; i++) {
      const tq = qTimes[i];
      for (let j = 0; j < rTimes.length; j++) {
        const tr = rTimes[j];
        const delta = tr - tq;
        if (delta < minDelta) minDelta = delta;
        if (delta > maxDelta) maxDelta = delta;

        let arr = votesByDelta.get(delta);
        if (!arr) {
          arr = [tq];
          votesByDelta.set(delta, arr);
        } else {
          arr.push(tq);
        }
      }
    }
  }

  if (votesByDelta.size === 0) {
    return { peaks: [], threshold: 10 };
  }

  // Build dense histogram across [minDelta..maxDelta] with 3-frame sliding window
  const span = maxDelta - minDelta + 1;
  const rawCounts = new Int32Array(span);
  for (const [delta, arr] of votesByDelta.entries()) {
    rawCounts[delta - minDelta] = arr.length;
  }

  const smoothCounts = new Int32Array(span);
  for (let i = 0; i < span; i++) {
    smoothCounts[i] =
      (i > 0 ? rawCounts[i - 1] : 0) +
      rawCounts[i] +
      (i + 1 < span ? rawCounts[i + 1] : 0);
  }

  // Robust background mean/std ignoring top 2% peak bins so one huge match
  // does not inflate std and hide secondary react segments.
  const sorted = Int32Array.from(smoothCounts).sort();
  const bgCount = Math.max(1, Math.floor(span * 0.98));
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < bgCount; i++) {
    const v = sorted[i];
    sum += v;
    sumSq += v * v;
  }

  const mean = sum / bgCount;
  const std = Math.sqrt(Math.max(0, sumSq / bgCount - mean * mean));
  const threshold = Math.max(5, mean + 5.5 * std);

  // Extract local peaks separated by at least minSepFrames (~1.5s)
  const minSepFrames = Math.round(1.5 * frameRate);
  const candidateIdx = [];
  for (let i = 0; i < span; i++) {
    const v = smoothCounts[i];
    if (v < threshold) continue;
    const prev = i > 0 ? smoothCounts[i - 1] : 0;
    const next = i + 1 < span ? smoothCounts[i + 1] : 0;
    if (v >= prev && v >= next) {
      candidateIdx.push(i);
    }
  }

  candidateIdx.sort((a, b) => smoothCounts[b] - smoothCounts[a]);

  const peaks = [];
  const maxPeaks = detectSegments ? 16 : 4;
  for (const idx of candidateIdx) {
    if (peaks.some((p) => Math.abs(p.delta - (minDelta + idx)) < minSepFrames)) {
      continue;
    }
    const delta = minDelta + idx;
    const votes = smoothCounts[idx];
    const snr = (votes - mean) / (std + 1e-6);

    // Collect query timestamps within +/- 2 frames of peak delta
    const hitTimes = [];
    for (let d = delta - 2; d <= delta + 2; d++) {
      const arr = votesByDelta.get(d);
      if (arr) {
        for (let k = 0; k < arr.length; k++) {
          hitTimes.push(arr[k] / frameRate);
        }
      }
    }
    hitTimes.sort((a, b) => a - b);

    // Weighted sub-frame offset around peak
    let wSum = 0;
    let wTotal = 0;
    for (let d = delta - 1; d <= delta + 1; d++) {
      const w = rawCounts[d - minDelta] || 0;
      wSum += d * w;
      wTotal += w;
    }
    const refinedDelta = wTotal > 0 ? wSum / wTotal : delta;

    peaks.push({
      delta,
      offsetSec: refinedDelta / frameRate,
      votes,
      snr,
      hitTimes
    });

    if (peaks.length >= maxPeaks) break;
  }

  return { peaks, threshold };
}

function buildRefinedSegments(peaks, refFeat, queryFeat, refPcm, queryPcm, {
  frameRate,
  sampleRate,
  minSegmentSec,
  gapSplitSec
}) {
  const rawSegments = [];
  const queryDur = queryPcm.length / sampleRate;
  const refDur = refPcm.length / sampleRate;

  for (const peak of peaks) {
    const times = peak.hitTimes;
    if (!times || times.length < 4) continue;

    // Split into contiguous clusters whenever gap > gapSplitSec
    let clusterStart = times[0];
    let clusterEnd = times[0];
    let count = 1;

    const flushCluster = () => {
      if (count < 4) return;
      const approxIn = Math.max(0, clusterStart - 0.35);
      const approxOut = Math.min(queryDur, clusterEnd + 0.55);
      if (approxOut - approxIn < 0.8) return;

      // Refine exact offset on this segment slice against ref
      const sliceStartSample = Math.floor(approxIn * sampleRate);
      const sliceEndSample = Math.min(queryPcm.length, Math.floor(approxOut * sampleRate));
      const segQuerySlice = queryPcm.subarray(sliceStartSample, sliceEndSample);

      const expectedRefStart = approxIn + peak.offsetSec;
      const refined = refineSegmentSlice(refPcm, segQuerySlice, expectedRefStart, sampleRate);
      if (refined.psr < 4.5) return;
      const refinedOffsetSec = refined.offsetSec - approxIn;

      // Expand sourceIn / sourceOut boundaries using 6-band spectral flux similarity at refinedOffsetSec
      const expanded = expandSegmentBounds(refFeat, queryFeat, refinedOffsetSec, approxIn, approxOut, frameRate, queryDur, refDur);
      const sourceIn = expanded.sourceIn;
      const sourceOut = expanded.sourceOut;
      const duration = sourceOut - sourceIn;

      if (duration >= minSegmentSec) {
        const timelineStart = sourceIn + refinedOffsetSec;
        const timelineEnd = timelineStart + duration;
        if (timelineEnd > 0 && timelineStart < refDur) {
          rawSegments.push({
            offsetSec: refinedOffsetSec,
            sourceIn,
            sourceOut,
            duration,
            timelineStart,
            timelineEnd,
            votes: count,
            psr: refined.psr,
            snr: peak.snr,
            score: count * Math.max(1, refined.psr)
          });
        }
      }
    };

    for (let i = 1; i < times.length; i++) {
      if (times[i] - clusterEnd > gapSplitSec) {
        flushCluster();
        clusterStart = times[i];
        clusterEnd = times[i];
        count = 1;
      } else {
        clusterEnd = times[i];
        count++;
      }
    }
    flushCluster();
  }

  if (rawSegments.length === 0) return [];

  // Deduplicate overlapping timeline regions keeping highest score
  rawSegments.sort((a, b) => b.score - a.score);
  const kept = [];
  for (const seg of rawSegments) {
    const overlaps = kept.some((k) => {
      const ov = Math.min(k.timelineEnd, seg.timelineEnd) - Math.max(k.timelineStart, seg.timelineStart);
      const minDur = Math.min(k.duration, seg.duration);
      return ov > 0.35 * minDur;
    });
    if (!overlaps) {
      kept.push(seg);
    }
  }

  kept.sort((a, b) => a.timelineStart - b.timelineStart);
  return kept;
}

/**
 * Trim/expand a matched segment's [approxIn, approxOut] using the 24-band harmonic
 * cosine similarity at `offsetSec` (0.25s windows stepped by 0.10s).
 */
function expandSegmentBounds(refFeat, queryFeat, offsetSec, approxIn, approxOut, frameRate, queryDur, refDur, targetCos = 0.55) {
  const stepFrames = Math.max(2, Math.round(0.10 * frameRate));
  const winFrames = Math.max(8, Math.round(0.25 * frameRate));
  const halfWin = winFrames >> 1;
  const offsetFrames = Math.round(offsetSec * frameRate);
  const simThreshold = Math.max(0.42, Math.min(0.78, targetCos * 0.86));

  const localSim = (qCenterFrame) => {
    const qStart = Math.max(0, qCenterFrame - halfWin);
    const qEnd = Math.min(queryFeat.numFrames, qStart + winFrames);
    if (qEnd - qStart < 4) return -1;
    const minValid = Math.max(0, -offsetFrames);
    const maxValid = Math.min(queryFeat.numFrames, refFeat.numFrames - offsetFrames);
    if (qCenterFrame < minValid || qCenterFrame >= maxValid) return -1;
    return scoreSpectralMatch(refFeat, queryFeat, qStart, offsetFrames, qEnd - qStart, 1);
  };

  let inFrame = Math.max(0, Math.round(approxIn * frameRate));
  let outFrame = Math.min(queryFeat.numFrames - 1, Math.round(approxOut * frameRate));

  // Trim inward if approxIn/approxOut slightly overhang a pause
  while (inFrame + stepFrames < outFrame && localSim(inFrame + halfWin) < simThreshold) {
    inFrame += stepFrames;
  }
  while (outFrame - stepFrames > inFrame && localSim(outFrame - halfWin) < simThreshold) {
    outFrame -= stepFrames;
  }

  // Expand backward while active
  let misses = 0;
  while (inFrame > 0) {
    const nextFrame = Math.max(0, inFrame - stepFrames);
    const sim = localSim(nextFrame);
    if (sim >= simThreshold) {
      inFrame = nextFrame;
      misses = 0;
    } else {
      misses++;
      if (misses >= 2) break;
      inFrame = nextFrame;
    }
    if (nextFrame === 0) break;
  }
  if (misses > 0) {
    inFrame = Math.min(Math.round(approxIn * frameRate), inFrame + misses * stepFrames);
  }

  // Expand forward while active
  misses = 0;
  while (outFrame < queryFeat.numFrames - 1) {
    const nextFrame = Math.min(queryFeat.numFrames - 1, outFrame + stepFrames);
    const sim = localSim(nextFrame);
    if (sim >= simThreshold) {
      outFrame = nextFrame;
      misses = 0;
    } else {
      misses++;
      if (misses >= 2) break;
      outFrame = nextFrame;
    }
    if (nextFrame === queryFeat.numFrames - 1) break;
  }
  if (misses > 0) {
    outFrame = Math.max(Math.round(approxOut * frameRate), outFrame - misses * stepFrames);
  }

  const sourceIn = Math.max(0, Math.max(-offsetSec, inFrame / frameRate));
  const sourceOut = Math.min(queryDur, Math.min(refDur - offsetSec, (outFrame + 1) / frameRate));
  return { sourceIn, sourceOut };
}

function scoreSpectralMatch(refFeat, queryFeat, qStartFrame, offsetFrames, winFrames, step = 2) {
  const rProf = refFeat.specProfile;
  const qProf = queryFeat.specProfile;
  const bands = refFeat.profileBands || 24;
  if (!rProf || !qProf) return 1.0;

  let simSum = 0;
  let count = 0;
  for (let i = 0; i < winFrames; i += step) {
    const qf = qStartFrame + i;
    const rf = qf + offsetFrames;
    if (qf < 0 || qf >= queryFeat.numFrames || rf < 0 || rf >= refFeat.numFrames) continue;
    const qOff = qf * bands;
    const rOff = rf * bands;
    let dot = 0;
    for (let b = 0; b < bands; b++) {
      dot += qProf[qOff + b] * rProf[rOff + b];
    }
    simSum += dot;
    count++;
  }
  return count > 0 ? simSum / count : 0;
}

/**
 * Detect every paused / resumed / rewound occurrence of `query` inside `ref` using
 * exact FFT cross-correlation of the 24-band unit-normalized harmonic profile (`specProfile`).
 * Dividing the unwhitened cross-power IFFT by `winFrames` yields the exact mean frame-wise
 * cosine similarity C[lag] in [-1, 1], immune to repeating drumbeat-grid aliasing.
 */
function detectSegmentsByHarmonicProfile(refFeat, queryFeat, refPcm, queryPcm, {
  frameRate,
  sampleRate,
  minSegmentSec,
  gapSplitSec,
  onProgress = null
}) {
  const rProf = refFeat.specProfile;
  const qProf = queryFeat.specProfile;
  const bands = refFeat.profileBands || 24;
  const refLen = refFeat.numFrames;
  const queryLen = queryFeat.numFrames;
  if (!rProf || !qProf || refLen < 30 || queryLen < 30) return [];

  // Decimate by 4x (15.625 Hz) on long (> ~3 min) references so FFT stays 4x smaller & faster,
  // while short clips use full 62.5 Hz resolution. Stage 2 still refines at 250 Hz / 62.5 Hz!
  const decim = refLen > 12000 ? 4 : 1;
  const cFrameRate = frameRate / decim;
  const rLenC = Math.floor(refLen / decim);
  const qLenC = Math.floor(queryLen / decim);
  const queryDurSec = queryLen / frameRate;

  const winSec = Math.min(3.5, queryDurSec);
  const stepSec = queryDurSec <= 45 ? 1.0 : queryDurSec <= 180 ? 2.5 : 4.0;
  const winFrames = Math.max(8, Math.round(winSec * cFrameRate));
  const stepFrames = Math.max(4, Math.round(stepSec * cFrameRate));
  if (rLenC < winFrames || qLenC < winFrames) return [];

  const n = nextPow2(rLenC + winFrames - 1);

  // Extract 24 per-band time series (decimated if needed) and pre-FFT reference bands once
  const refFfts = [];
  for (let b = 0; b < bands; b++) {
    const re = new Float64Array(n);
    const im = new Float64Array(n);
    for (let t = 0; t < rLenC; t++) {
      re[t] = rProf[(t * decim) * bands + b];
    }
    fft(re, im, false);
    refFfts.push({ re, im });
  }

  const qBandSeries = Array.from({ length: bands }, (_, b) => {
    const arr = new Float64Array(qLenC);
    for (let t = 0; t < qLenC; t++) {
      arr[t] = qProf[(t * decim) * bands + b];
    }
    return arr;
  });

  const qRe = new Float64Array(n);
  const qIm = new Float64Array(n);
  const sumRe = new Float64Array(n);
  const sumIm = new Float64Array(n);

  const chunkHits = [];
  const starts = [];
  for (let s = 0; s + winFrames <= qLenC; s += stepFrames) {
    starts.push(s);
  }
  if (starts.length === 0 || starts[starts.length - 1] + winFrames < qLenC) {
    starts.push(Math.max(0, qLenC - winFrames));
  }

  const minPeakSep = Math.max(2, Math.round(0.5 * cFrameRate));
  const invWin = 1 / winFrames;

  for (let cIdx = 0; cIdx < starts.length; cIdx++) {
    const qStart = starts[cIdx];
    sumRe.fill(0);
    sumIm.fill(0);

    for (let b = 0; b < bands; b++) {
      qRe.fill(0);
      qIm.fill(0);
      qRe.set(qBandSeries[b].subarray(qStart, qStart + winFrames));
      fft(qRe, qIm, false);

      const rF = refFfts[b];
      for (let k = 0; k < n; k++) {
        sumRe[k] += rF.re[k] * qRe[k] + rF.im[k] * qIm[k];
        sumIm[k] += rF.im[k] * qRe[k] - rF.re[k] * qIm[k];
      }
    }

    fft(sumRe, sumIm, true);

    const lo = -winFrames + 1;
    const hi = rLenC - 1;
    let bgSum = 0;
    let bgSq = 0;
    let bgN = 0;
    const localPeaks = [];

    for (let lag = lo; lag <= hi; lag++) {
      const idx = lag >= 0 ? lag : n + lag;
      const cosSim = sumRe[idx] * invWin;
      bgSum += cosSim;
      bgSq += cosSim * cosSim;
      bgN++;
      const prev = lag > lo ? sumRe[(lag - 1) >= 0 ? lag - 1 : n + lag - 1] * invWin : -Infinity;
      const next = lag < hi ? sumRe[(lag + 1) >= 0 ? lag + 1 : n + lag + 1] * invWin : -Infinity;
      if (cosSim >= prev && cosSim >= next && cosSim >= 0.45) {
        localPeaks.push({ lag, cosSim });
      }
    }

    const bgMean = bgN > 0 ? bgSum / bgN : 0;
    const bgStd = bgN > 0 ? Math.sqrt(Math.max(0, bgSq / bgN - bgMean * bgMean)) : 1e-12;

    localPeaks.sort((a, b) => b.cosSim - a.cosSim);
    const qStartSec = qStart / cFrameRate;
    const qEndSec = (qStart + winFrames) / cFrameRate;
    const picked = [];

    for (const lp of localPeaks) {
      const psr = (lp.cosSim - bgMean) / (bgStd + 1e-12);
      const passes = (lp.cosSim >= 0.80 && psr >= 3.6) || (lp.cosSim >= 0.48 && psr >= 4.8);
      if (!passes) continue;
      if (picked.some((p) => Math.abs(p.lag - lp.lag) < minPeakSep)) continue;
      picked.push(lp);

      const offsetSec = (lp.lag / cFrameRate) - qStartSec;
      chunkHits.push({
        qStartSec,
        qEndSec,
        offsetSec,
        cosSim: lp.cosSim,
        psr
      });
      if (picked.length >= 6) break;
    }

    if (onProgress && ((cIdx + 1) % 5 === 0 || cIdx === starts.length - 1)) {
      onProgress({
        doneChunks: cIdx + 1,
        totalChunks: starts.length
      });
    }
  }

  if (chunkHits.length === 0) return [];

  // Cluster chunkHits with matching offsetSec (within 0.25s) and contiguous time
  const clusters = [];
  for (const hit of chunkHits) {
    const match = clusters.find((c) =>
      Math.abs(c.offsetSec - hit.offsetSec) <= 0.25 &&
      hit.qStartSec <= c.qEndSec + gapSplitSec &&
      hit.qEndSec >= c.qStartSec - gapSplitSec
    );
    if (match) {
      match.qStartSec = Math.min(match.qStartSec, hit.qStartSec);
      match.qEndSec = Math.max(match.qEndSec, hit.qEndSec);
      match.hits.push(hit);
      const wSum = match.hits.reduce((s, h) => s + h.cosSim, 0);
      match.offsetSec = match.hits.reduce((s, h) => s + h.offsetSec * h.cosSim, 0) / wSum;
    } else {
      clusters.push({
        qStartSec: hit.qStartSec,
        qEndSec: hit.qEndSec,
        offsetSec: hit.offsetSec,
        hits: [hit]
      });
    }
  }

  const queryDur = queryPcm.length / sampleRate;
  const refDur = refPcm.length / sampleRate;
  const out = [];

  for (const cl of clusters) {
    const sliceStart = Math.floor(cl.qStartSec * sampleRate);
    const sliceEnd = Math.min(queryPcm.length, Math.floor(cl.qEndSec * sampleRate));
    const qSlice = queryPcm.subarray(sliceStart, sliceEnd);
    const expectedRefStart = cl.qStartSec + cl.offsetSec;
    const refined = refineSegmentSlice(refPcm, qSlice, expectedRefStart, sampleRate);
    const refinedOffsetSec = refined.offsetSec - cl.qStartSec;
    const avgCos = cl.hits.reduce((s, h) => s + h.cosSim, 0) / cl.hits.length;

    const expanded = expandSegmentBounds(
      refFeat,
      queryFeat,
      refinedOffsetSec,
      cl.qStartSec,
      cl.qEndSec,
      frameRate,
      queryDur,
      refDur,
      avgCos
    );
    const duration = expanded.sourceOut - expanded.sourceIn;
    if (duration >= minSegmentSec) {
      const timelineStart = expanded.sourceIn + refinedOffsetSec;
      const timelineEnd = timelineStart + duration;
      if (timelineEnd > 0 && timelineStart < refDur) {
        const avgPsr = cl.hits.reduce((s, h) => s + h.psr, 0) / cl.hits.length;
        out.push({
          offsetSec: refinedOffsetSec,
          sourceIn: expanded.sourceIn,
          sourceOut: expanded.sourceOut,
          duration,
          timelineStart,
          timelineEnd,
          votes: cl.hits.length * 12,
          psr: Math.max(refined.psr, avgPsr),
          snr: avgPsr,
          score: cl.hits.reduce((s, h) => s + h.cosSim * h.psr, 0) * (1 + avgCos)
        });
      }
    }
  }

  return out;
}

function mergeSegmentCandidates(candidates) {
  if (candidates.length === 0) return [];
  const sorted = [...candidates].sort((a, b) => b.score - a.score);
  const kept = [];
  for (const seg of sorted) {
    const overlaps = kept.some((k) => {
      const ov = Math.min(k.timelineEnd, seg.timelineEnd) - Math.max(k.timelineStart, seg.timelineStart);
      const minDur = Math.min(k.duration, seg.duration);
      return ov > 0.35 * minDur;
    });
    if (!overlaps) kept.push(seg);
  }
  kept.sort((a, b) => a.timelineStart - b.timelineStart);
  return kept;
}

function refineSegmentSlice(refPcm, segQuerySlice, expectedRefStart, sampleRate) {
  const searchPadSec = 0.35;
  const maxSliceSamples = Math.min(segQuerySlice.length, 10 * sampleRate);
  const qSub = segQuerySlice.subarray(0, maxSliceSamples);

  const refWinStart = Math.max(0, Math.floor((expectedRefStart - searchPadSec) * sampleRate));
  const refWinEnd = Math.min(
    refPcm.length,
    Math.ceil((expectedRefStart + maxSliceSamples / sampleRate + searchPadSec) * sampleRate)
  );
  if (refWinEnd - refWinStart < Math.min(qSub.length, sampleRate)) {
    return { offsetSec: expectedRefStart, psr: 0 };
  }

  const rSub = refPcm.subarray(refWinStart, refWinEnd);

  // Try 250Hz 6-band spectral flux on the segment slice (robust to voice-over!)
  const rFine = extractMultiBandFeatures(rSub, { sampleRate, fftSize: STFT_FFT_SIZE, hopSize: FINE_HOP });
  const qFine = extractMultiBandFeatures(qSub, { sampleRate, fftSize: STFT_FFT_SIZE, hopSize: FINE_HOP });
  if (rFine.numFrames >= 20 && qFine.numFrames >= 20) {
    const expectedLagFrames = Math.round((expectedRefStart - refWinStart / sampleRate) * rFine.frameRate);
    const padFrames = Math.round(searchPadSec * rFine.frameRate);
    const gcc = multiBandGccPhat(
      [...rFine.bandFlux, ...rFine.bandEnergy],
      [...qFine.bandFlux, ...qFine.bandEnergy],
      [1, 1, 1, 1, 1, 1, 0.35, 0.35, 0.35, 0.35, 0.35, 0.35],
      {
        floorFactor: 0.05,
        minLag: Math.max(-qFine.numFrames + 1, expectedLagFrames - padFrames),
        maxLag: Math.min(rFine.numFrames - 1, expectedLagFrames + padFrames),
        excludeRadius: 10
      }
    );
    if (gcc.psr >= 4.5) {
      const refinedStart = (refWinStart / sampleRate) + (gcc.fractionalLag / rFine.frameRate);
      return { offsetSec: refinedStart, psr: gcc.psr };
    }
  }

  return { offsetSec: expectedRefStart, psr: 3.0 };
}

/**
 * Refine coarse offset using 1..3 high-energy 8-second slices directly from in-memory 16 kHz PCM.
 */
function refineOffsetFine(refPcm, queryPcm, refTotalFlux, coarseOffsetSec, { sampleRate, frameRate }) {
  const refDur = refPcm.length / sampleRate;
  const queryDur = queryPcm.length / sampleRate;

  // Overlap in query coordinates:
  // t_ref = t_query + coarseOffsetSec in [0, refDur]  => t_query in [-coarseOffsetSec, refDur - coarseOffsetSec]
  const ovQueryStart = Math.max(0, -coarseOffsetSec);
  const ovQueryEnd = Math.min(queryDur, refDur - coarseOffsetSec);
  const ovDur = ovQueryEnd - ovQueryStart;

  if (ovDur < 1.5) {
    return {
      offsetSec: coarseOffsetSec,
      finePsr: 0,
      method: 'coarse-fallback',
      driftMs: 0,
      driftPpm: 0
    };
  }

  const sliceDur = Math.min(8.0, Math.max(2.0, ovDur * 0.45));
  const candidates = [];

  if (ovDur > 60) {
    candidates.push(pickBestSliceStart(refTotalFlux, frameRate, coarseOffsetSec, ovQueryStart, ovQueryStart + ovDur * 0.33, sliceDur));
    candidates.push(pickBestSliceStart(refTotalFlux, frameRate, coarseOffsetSec, ovQueryStart + ovDur * 0.33, ovQueryStart + ovDur * 0.66, sliceDur));
    candidates.push(pickBestSliceStart(refTotalFlux, frameRate, coarseOffsetSec, ovQueryStart + ovDur * 0.66, ovQueryEnd, sliceDur));
  } else {
    candidates.push(pickBestSliceStart(refTotalFlux, frameRate, coarseOffsetSec, ovQueryStart, ovQueryEnd, sliceDur));
  }

  const searchRadiusSec = 0.4;
  const searchRadiusSamples = Math.round(searchRadiusSec * sampleRate);
  const waveformResults = [];
  const fluxFineResults = [];

  for (const qStartSec of candidates) {
    const qStartSample = Math.max(0, Math.floor(qStartSec * sampleRate));
    const qLen = Math.min(Math.floor(sliceDur * sampleRate), queryPcm.length - qStartSample);
    if (qLen < sampleRate) continue;

    const expectedRefStartSample = Math.round((qStartSec + coarseOffsetSec) * sampleRate);
    const rWinStart = Math.max(0, expectedRefStartSample - searchRadiusSamples);
    const rWinEnd = Math.min(refPcm.length, expectedRefStartSample + qLen + searchRadiusSamples);
    if (rWinEnd - rWinStart < qLen) continue;

    const qSlice = queryPcm.subarray(qStartSample, qStartSample + qLen);
    const rSlice = refPcm.subarray(rWinStart, rWinEnd);

    // A) Bandpass waveform GCC-PHAT
    const qFilt = bandpassFilter(qSlice, sampleRate, 200, 4500);
    const rFilt = bandpassFilter(rSlice, sampleRate, 200, 4500);

    const expectedLagInWin = expectedRefStartSample - rWinStart;
    const minLag = Math.max(-qLen + 1, expectedLagInWin - searchRadiusSamples);
    const maxLag = Math.min(rSlice.length - 1, expectedLagInWin + searchRadiusSamples);

    const wGcc = gccPhat(rFilt, qFilt, {
      floorFactor: 0.04,
      minLag,
      maxLag,
      excludeRadius: 32
    });

    const wOffsetSec = (rWinStart + wGcc.fractionalLag - qStartSample) / sampleRate;
    waveformResults.push({
      qStartSec,
      offsetSec: wOffsetSec,
      psr: wGcc.psr
    });

    // B) 250 Hz (4 ms hop) 6-band spectral flux GCC-PHAT
    const rFine = extractMultiBandFeatures(rSlice, { sampleRate, fftSize: STFT_FFT_SIZE, hopSize: FINE_HOP });
    const qFine = extractMultiBandFeatures(qSlice, { sampleRate, fftSize: STFT_FFT_SIZE, hopSize: FINE_HOP });
    if (rFine.numFrames >= 20 && qFine.numFrames >= 20) {
      const fGcc = multiBandGccPhat(
        [...rFine.bandFlux, ...rFine.bandEnergy],
        [...qFine.bandFlux, ...qFine.bandEnergy],
        [1, 1, 1, 1, 1, 1, 0.35, 0.35, 0.35, 0.35, 0.35, 0.35],
        {
          floorFactor: 0.05,
          minLag: Math.max(-qFine.numFrames + 1, Math.floor((expectedLagInWin / FINE_HOP) - searchRadiusSec * rFine.frameRate)),
          maxLag: Math.min(rFine.numFrames - 1, Math.ceil((expectedLagInWin / FINE_HOP) + searchRadiusSec * rFine.frameRate)),
          excludeRadius: 10
        }
      );
      const fOffsetSec = (rWinStart / sampleRate) + (fGcc.fractionalLag / rFine.frameRate) - (qStartSample / sampleRate);
      fluxFineResults.push({
        qStartSec,
        offsetSec: fOffsetSec,
        psr: fGcc.psr
      });
    }
  }

  // Prefer sub-ms waveform lock when PSR >= 7.0
  const strongWave = waveformResults.filter((r) => r.psr >= 7.0);
  if (strongWave.length > 0) {
    const best = strongWave.reduce((a, b) => (b.psr > a.psr ? b : a));
    const { driftMs, driftPpm } = computeDrift(strongWave);
    const meanOffset = strongWave.reduce((s, r) => s + r.offsetSec, 0) / strongWave.length;
    return {
      offsetSec: strongWave.length >= 2 ? meanOffset : best.offsetSec,
      finePsr: best.psr,
      method: 'waveform-gcc',
      driftMs,
      driftPpm
    };
  }

  // Otherwise use 250Hz fine spectral flux
  const strongFlux = fluxFineResults.filter((r) => r.psr >= 4.5);
  if (strongFlux.length > 0) {
    const best = strongFlux.reduce((a, b) => (b.psr > a.psr ? b : a));
    const { driftMs, driftPpm } = computeDrift(strongFlux);
    const meanOffset = strongFlux.reduce((s, r) => s + r.offsetSec, 0) / strongFlux.length;
    return {
      offsetSec: strongFlux.length >= 2 ? meanOffset : best.offsetSec,
      finePsr: best.psr,
      method: 'flux-250hz',
      driftMs,
      driftPpm
    };
  }

  const bestWave = waveformResults.sort((a, b) => b.psr - a.psr)[0];
  const bestFlux = fluxFineResults.sort((a, b) => b.psr - a.psr)[0];
  const bestPsr = Math.max(bestWave?.psr || 0, bestFlux?.psr || 0);

  return {
    offsetSec: coarseOffsetSec,
    finePsr: bestPsr,
    method: 'coarse-fallback',
    driftMs: 0,
    driftPpm: 0
  };
}

function pickBestSliceStart(refTotalFlux, frameRate, coarseOffsetSec, qMin, qMax, sliceDur) {
  const usableEnd = qMax - sliceDur;
  if (usableEnd <= qMin) return Math.max(0, qMin);

  const sliceFrames = Math.max(1, Math.round(sliceDur * frameRate));
  const stepSec = Math.max(1.0, (usableEnd - qMin) / 16);
  let bestQ = qMin;
  let bestEnergy = -1;

  for (let q = qMin; q <= usableEnd; q += stepSec) {
    const rStartFrame = Math.max(0, Math.round((q + coarseOffsetSec) * frameRate));
    const rEndFrame = Math.min(refTotalFlux.length, rStartFrame + sliceFrames);
    let e = 0;
    for (let f = rStartFrame; f < rEndFrame; f++) {
      e += refTotalFlux[f];
    }
    if (e > bestEnergy) {
      bestEnergy = e;
      bestQ = q;
    }
  }
  return bestQ;
}

function computeDrift(results) {
  if (results.length < 2) return { driftMs: 0, driftPpm: 0 };
  const sorted = [...results].sort((a, b) => a.qStartSec - b.qStartSec);
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const dt = last.qStartSec - first.qStartSec;
  if (dt < 10) return { driftMs: 0, driftPpm: 0 };
  const diffSec = last.offsetSec - first.offsetSec;
  const driftMs = Number((diffSec * 1000).toFixed(2));
  const driftPpm = Number(((diffSec / dt) * 1e6).toFixed(1));
  return { driftMs, driftPpm };
}

function computeConfidence({ fluxPsr, finePsr, landmarkVotes, landmarkSnr, landmarkThreshold, segments }) {
  const fluxScore = Math.max(0, Math.min(1, (fluxPsr - 3.0) / 10.0));
  const fineScore = Math.max(0, Math.min(1, (finePsr - 3.5) / 12.0));
  const lmScore = landmarkVotes >= landmarkThreshold
    ? Math.max(0, Math.min(1, (landmarkSnr - 5.0) / 15.0))
    : 0;
  const segScore = segments.length > 0 ? Math.min(1, Math.max(lmScore, 0.72)) : 0;
  const combined = Math.max(
    fineScore * 0.65 + fluxScore * 0.35,
    lmScore * 0.6 + fineScore * 0.4,
    fluxScore * 0.9,
    segScore
  );
  return Number(Math.max(0, Math.min(1, combined)).toFixed(3));
}
