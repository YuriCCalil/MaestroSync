const SENSITIVITY_PRESETS = {
  relaxed: {
    blurRatio: 0.24,
    floorGridThresh: 5.5,
    floorLumaThresh: 14,
    maxPanSpeed: 28,
    maxJerk: 20,
    stillSpeedThresh: 0.9,
    stillMadThresh: 1.8,
    panCoherenceMin: 0.52
  },
  normal: {
    blurRatio: 0.34,
    floorGridThresh: 9.0,
    floorLumaThresh: 20,
    maxPanSpeed: 22,
    maxJerk: 15,
    stillSpeedThresh: 1.15,
    stillMadThresh: 2.2,
    panCoherenceMin: 0.58
  },
  strict: {
    blurRatio: 0.45,
    floorGridThresh: 13.0,
    floorLumaThresh: 26,
    maxPanSpeed: 16,
    maxJerk: 11,
    stillSpeedThresh: 1.45,
    stillMadThresh: 2.6,
    panCoherenceMin: 0.65
  }
};

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function sampleAudioEnergy(audioCues, tSec) {
  if (!audioCues?.rmsNorm?.length) return 0.5;
  const hop = audioCues.hopSec || 0.1;
  const idx = clamp(Math.round(tSec / hop), 0, audioCues.rmsNorm.length - 1);
  return audioCues.rmsNorm[idx];
}

function sampleSubjectFrame(subjectAnalysis, tSec) {
  if (!subjectAnalysis?.available || !subjectAnalysis.frames?.length) return null;
  const sFps = subjectAnalysis.sampleRateHz || 2;
  const idx = clamp(Math.round(tSec * sFps), 0, subjectAnalysis.frames.length - 1);
  return subjectAnalysis.frames[idx];
}

function findBestCueInWindow(cutCues, targetSec, windowSec, minSec, maxSec) {
  if (!Array.isArray(cutCues) || cutCues.length === 0 || windowSec <= 0) return null;
  let best = null;
  let bestScore = -1;
  for (const c of cutCues) {
    if (c.tSec < minSec || c.tSec > maxSec) continue;
    const dist = Math.abs(c.tSec - targetSec);
    if (dist > windowSec) continue;
    // Prefer closer cues and phrase/breath pauses slightly over raw beats
    const proximity = 1 - dist / (windowSec + 1e-6);
    const kindBonus = c.kind === 'phrase' ? 1.15 : 1.0;
    const score = c.strength * kindBonus * (0.55 + 0.45 * proximity);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

/**
 * Pure synchronous 3-Signal Smart Mobile Cut Director (< 15 ms).
 * Signal 1: Optical & kinematic stability + directional pan coherence + subject/rule-of-thirds framing.
 * Signal 2: Musical & acoustic cue alignment (RMS energy boost + ±0.35s phrase/beat cut snapping).
 * Signal 3: Editorial pacing, pause-to-static-cam hysteresis, and 0..100 shot quality scoring.
 */
export function recommendMobileCuts(analysis, options = {}) {
  const frames = analysis?.frames || [];
  const fps = analysis?.sampleRateHz || 4;
  const durationSec = analysis?.durationSec || (frames.length / fps);

  if (frames.length === 0 || durationSec <= 0) {
    return {
      segments: [],
      summary: { totalSegments: 0, keptCount: 0, keptSec: 0, pausedCount: 0, badCount: 0, snappedCuts: 0 }
    };
  }

  const maxPauseSec = Number.isFinite(Number(options.maxPauseSec)) ? Math.max(1.0, Number(options.maxPauseSec)) : 4.0;
  const minShotSec = Number.isFinite(Number(options.minShotSec)) ? Math.max(0.5, Number(options.minShotSec)) : 2.5;
  const excludeBadShots = options.excludeBadShots !== false;
  const transitionTrimSec = Number.isFinite(Number(options.transitionTrimSec)) ? Number(options.transitionTrimSec) : 0.35;
  const snapWindowSec = Number.isFinite(Number(options.snapWindowSec)) ? Math.max(0, Number(options.snapWindowSec)) : 0.35;
  const audioCues = options.audioCues || null;
  const subjectAnalysis = options.subjectAnalysis?.available ? options.subjectAnalysis : null;
  const preset = SENSITIVITY_PRESETS[options.sensitivity] || SENSITIVITY_PRESETS.normal;

  const p75Sharp = analysis.stats?.p75Sharpness || 8;
  const sharpMin = Math.max(1.5, p75Sharp * preset.blurRatio);
  const p75Ten = analysis.stats?.p75Tenengrad || 0;
  const tenMin = p75Ten > 0 ? Math.max(4.0, p75Ten * preset.blurRatio) : 0;

  // Only enforce YOLO "no subject" rejection if the clip actually contains performers (>=12% of frames)
  const subjectFrames = subjectAnalysis?.frames || [];
  const framesWithPerson = subjectFrames.filter((sf) => sf.personCount > 0).length;
  const enforceSubjectPresence = Boolean(
    subjectAnalysis && subjectFrames.length > 0 && (framesWithPerson / subjectFrames.length) >= 0.12
  );

  // 1. Per-frame classification (Signals 1-4 -> continuous usabilityScore 0..1)
  const n = frames.length;
  const labels = new Array(n);
  const frameScores = new Float32Array(n);
  const frameUsability = new Float32Array(n);
  const frameAudioEnergy = new Float32Array(n);
  let tiltedDown = false;
  let noPersonStreak = 0;
  const noPersonStreakMin = Math.max(2, Math.round(1.0 * fps));

  for (let i = 0; i < n; i++) {
    const f = frames[i];
    const nextF = i + 1 < n ? frames[i + 1] : null;
    const prevF = i > 0 ? frames[i - 1] : null;
    const tSec = f.t ?? (i / fps);
    const coh = f.panCoherence ?? (f.speed >= preset.stillSpeedThresh ? 0.75 : 0.2);
    const sf = sampleSubjectFrame(subjectAnalysis, tSec);
    const subj = sf ? (sf.personCount > 0 ? Math.max(0.35, sf.framingScore) : 0.05) : (f.subjectScore ?? 0.6);
    const energy = sampleAudioEnergy(audioCues, tSec);
    frameAudioEnergy[i] = energy;

    if (enforceSubjectPresence) {
      if (sf && sf.personCount === 0) noPersonStreak++;
      else noPersonStreak = 0;
    }

    // Track sustained vertical tilt-down into uniform floor/ground
    if (Math.abs(f.dy) > 3.0 && f.upperContrast < preset.floorLumaThresh * 0.85) {
      tiltedDown = true;
    } else if (f.upperContrast >= preset.floorLumaThresh * 1.1 && f.gridColorSpread >= preset.floorGridThresh * 1.15) {
      tiltedDown = false;
    }

    const isDarkOrGlare = f.meanLuma < 24 || f.meanLuma > 235;
    const isUniformFloor =
      f.gridColorSpread < preset.floorGridThresh &&
      f.lumaStd < preset.floorLumaThresh;
    const isTiltedFloor = tiltedDown && f.upperContrast < preset.floorLumaThresh * 0.75 && f.gridColorSpread < preset.floorGridThresh * 1.25;
    const isNoSubject = enforceSubjectPresence && noPersonStreak >= noPersonStreakMin;
    const sustainedHighSpeed =
      f.speed > preset.maxPanSpeed &&
      ((prevF && prevF.speed > preset.maxPanSpeed * 0.75) || (nextF && nextF.speed > preset.maxPanSpeed * 0.75));
    const sustainedJerk =
      f.jerk > preset.maxJerk &&
      ((prevF && prevF.jerk > preset.maxJerk * 0.65) || (nextF && nextF.jerk > preset.maxJerk * 0.65));
    const isOutOfFocus = f.sharpness < sharpMin || (tenMin > 0 && typeof f.tenengrad === 'number' && f.tenengrad < tenMin);
    const isBlurryOrWhip = isOutOfFocus || sustainedHighSpeed || sustainedJerk;

    // Continuous shot_usability_score (0.0..1.0) & 0..100 editorial score
    const sharpNorm = clamp(f.sharpness / Math.max(4, p75Sharp), 0, 1);
    const stabilityNorm = clamp(1 - f.jerk / Math.max(4, preset.maxJerk), 0, 1);
    const panNorm = f.speed >= preset.stillSpeedThresh && f.speed <= preset.maxPanSpeed * 0.85
      ? clamp(coh * 0.75 + 0.25, 0, 1)
      : 0.35;
    const usability = clamp(
      0.30 * (0.55 * sharpNorm + 0.45 * stabilityNorm) + 0.20 * panNorm + 0.35 * subj + 0.15 * energy,
      0,
      1
    );
    frameUsability[i] = usability;
    frameScores[i] = Math.round(usability * 100);

    const isCameraStill =
      (f.speed < preset.stillSpeedThresh && coh < preset.panCoherenceMin) ||
      (f.speed < preset.stillSpeedThresh * 1.25 && f.mad < preset.stillMadThresh);
    const isIntentionalPan =
      f.speed >= preset.stillSpeedThresh &&
      (coh >= preset.panCoherenceMin || f.speed >= preset.stillSpeedThresh * 1.8);

    if (excludeBadShots && (isDarkOrGlare || isUniformFloor || isTiltedFloor || isNoSubject)) {
      labels[i] = isNoSubject && !isDarkOrGlare && !isUniformFloor ? 'bad_no_subject' : 'bad_floor';
    } else if (excludeBadShots && isBlurryOrWhip) {
      labels[i] = 'bad_blur';
    } else if (isCameraStill) {
      labels[i] = 'paused';
    } else if (isIntentionalPan) {
      labels[i] = 'panning';
    } else {
      labels[i] = 'active';
    }
  }

  // 2. Build bad-frame mask with hysteresis expansion & short-blip bridging
  const isBad = new Uint8Array(n);
  const expandFrames = Math.round(transitionTrimSec * fps);

  for (let i = 0; i < n; i++) {
    if (labels[i] === 'bad_floor' || labels[i] === 'bad_blur' || labels[i] === 'bad_no_subject') {
      const lo = Math.max(0, i - expandFrames);
      const hi = Math.min(n - 1, i + expandFrames);
      for (let j = lo; j <= hi; j++) isBad[j] = 1;
    }
  }

  // Bridge < 0.75s clean blips trapped inside bad spans
  const bridgeMaxFrames = Math.round(0.75 * fps);
  let i = 0;
  while (i < n) {
    if (isBad[i] === 0) {
      let j = i;
      while (j < n && isBad[j] === 0) j++;
      if (i > 0 && j < n && (j - i) <= bridgeMaxFrames) {
        for (let k = i; k < j; k++) isBad[k] = 1;
      }
      i = j;
    } else {
      i++;
    }
  }

  // 3. Classify every frame into final decision: 'keep' | 'skip_paused' | 'skip_floor' | 'skip_blur'
  const frameState = new Array(n);
  let idx = 0;
  while (idx < n) {
    if (isBad[idx] === 1) {
      frameState[idx] = labels[idx] === 'bad_blur'
        ? 'skip_blur'
        : labels[idx] === 'bad_no_subject'
          ? 'skip_no_subject'
          : 'skip_floor';
      idx++;
      continue;
    }

    if (labels[idx] === 'paused') {
      let endIdx = idx;
      // Allow tiny 1-frame micro-tremor blips inside a stationary hold without breaking the pause span
      while (endIdx < n && isBad[endIdx] === 0) {
        if (labels[endIdx] === 'paused') {
          endIdx++;
        } else if (
          labels[endIdx] === 'active' &&
          endIdx + 1 < n &&
          labels[endIdx + 1] === 'paused'
        ) {
          endIdx++;
        } else {
          break;
        }
      }
      const pauseDur = (endIdx - idx) / fps;

      // Energy boost: during high-energy chorus/solo swells with strong subject framing, allow longer steady hold
      let avgEnergy = 0;
      let avgSubj = 0;
      for (let k = idx; k < endIdx; k++) {
        avgEnergy += frameAudioEnergy[k];
        avgSubj += frames[k].subjectScore ?? 0.6;
      }
      const spanLen = Math.max(1, endIdx - idx);
      avgEnergy /= spanLen;
      avgSubj /= spanLen;
      const effectiveMaxPause = (audioCues && avgEnergy >= 0.72 && avgSubj >= 0.5)
        ? maxPauseSec * 1.45
        : maxPauseSec;

      if (pauseDur > effectiveMaxPause) {
        const leadInFrames = Math.min(endIdx - idx, Math.round(1.5 * fps));
        for (let k = idx; k < idx + leadInFrames; k++) frameState[k] = 'keep';
        for (let k = idx + leadInFrames; k < endIdx; k++) frameState[k] = 'skip_paused';
      } else {
        for (let k = idx; k < endIdx; k++) frameState[k] = 'keep';
      }
      idx = endIdx;
    } else {
      frameState[idx] = 'keep';
      idx++;
    }
  }

  // 4. Coalesce runs into raw segments with composite score & audio energy stats
  const rawSegments = [];
  let sStart = 0;
  while (sStart < n) {
    const st = frameState[sStart];
    let sEnd = sStart + 1;
    while (sEnd < n && frameState[sEnd] === st) sEnd++;

    const startSec = Number((sStart / fps).toFixed(3));
    const endSec = Number(Math.min(durationSec, sEnd / fps).toFixed(3));
    const segDur = Number((endSec - startSec).toFixed(3));

    let panCount = 0;
    let speedSum = 0;
    let scoreSum = 0;
    let usabilitySum = 0;
    let energySum = 0;
    let floorCount = 0;
    let blurCount = 0;
    let noSubjCount = 0;
    for (let k = sStart; k < sEnd; k++) {
      if (labels[k] === 'panning') panCount++;
      if (labels[k] === 'bad_floor') floorCount++;
      if (labels[k] === 'bad_blur') blurCount++;
      if (labels[k] === 'bad_no_subject') noSubjCount++;
      speedSum += frames[k].speed;
      scoreSum += frameScores[k];
      usabilitySum += frameUsability[k];
      energySum += frameAudioEnergy[k];
    }
    const len = Math.max(1, sEnd - sStart);
    const avgSpeed = Number((speedSum / len).toFixed(2));
    const score = Math.round(scoreSum / len);
    const usabilityScore = Number((usabilitySum / len).toFixed(2));
    const audioEnergy = Number((energySum / len).toFixed(2));

    if (st === 'keep') {
      const isPan = panCount >= Math.max(2, len * 0.25);
      const highEnergy = Boolean(audioCues && audioEnergy >= 0.72);
      const baseLabel = isPan
        ? 'Smooth Pan / Motion'
        : highEnergy
          ? 'High-Energy Shot'
          : 'Active Shot';
      rawSegments.push({
        startSec,
        endSec,
        durationSec: segDur,
        status: 'keep',
        reason: isPan ? 'panning' : 'active_shot',
        label: baseLabel,
        avgSpeed,
        score,
        usabilityScore,
        audioEnergy,
        snappedIn: null,
        snappedOut: null
      });
    } else if (st === 'skip_paused') {
      rawSegments.push({
        startSec,
        endSec,
        durationSec: segDur,
        status: 'skip',
        reason: 'paused_too_long',
        label: 'Long Pause -> Static Cam',
        avgSpeed,
        score,
        usabilityScore,
        audioEnergy,
        snappedIn: null,
        snappedOut: null
      });
    } else if (st === 'skip_no_subject' || (noSubjCount > blurCount && noSubjCount >= floorCount && noSubjCount > 0)) {
      rawSegments.push({
        startSec,
        endSec,
        durationSec: segDur,
        status: 'skip',
        reason: 'no_subject',
        label: 'No Subject / Floor / Empty',
        avgSpeed,
        score,
        usabilityScore,
        audioEnergy,
        snappedIn: null,
        snappedOut: null
      });
    } else {
      const isBlur = blurCount > floorCount;
      rawSegments.push({
        startSec,
        endSec,
        durationSec: segDur,
        status: 'skip',
        reason: isBlur ? 'blur_or_whip' : 'floor_or_uniform',
        label: isBlur ? 'Motion Blur / Whip Pan' : 'Floor / Uniform Shot',
        avgSpeed,
        score,
        usabilityScore,
        audioEnergy,
        snappedIn: null,
        snappedOut: null
      });
    }
    sStart = sEnd;
  }

  // Drop keep segments shorter than minShotSec and merge adjacent identical segments
  for (const seg of rawSegments) {
    if (seg.status === 'keep' && seg.durationSec < minShotSec) {
      seg.status = 'skip';
      seg.reason = 'too_short';
      seg.label = 'Brief Clip -> Static Cam';
    }
  }

  const merged = [];
  for (const seg of rawSegments) {
    const prev = merged[merged.length - 1];
    if (prev && prev.status === seg.status && prev.reason === seg.reason) {
      const wPrev = Math.max(0.1, prev.durationSec);
      const wCur = Math.max(0.1, seg.durationSec);
      prev.endSec = seg.endSec;
      prev.durationSec = Number((prev.endSec - prev.startSec).toFixed(3));
      prev.avgSpeed = Number(((prev.avgSpeed * wPrev + seg.avgSpeed * wCur) / (wPrev + wCur)).toFixed(2));
      prev.score = Math.round((prev.score * wPrev + seg.score * wCur) / (wPrev + wCur));
      prev.audioEnergy = Number(((prev.audioEnergy * wPrev + seg.audioEnergy * wCur) / (wPrev + wCur)).toFixed(2));
    } else {
      merged.push({ ...seg });
    }
  }

  // 5. Signal 2 Musical Beat / Phrase-Boundary Cut Snapping (±snapWindowSec)
  // Snap boundary between adjacent keep <-> skip segments without entering any bad frame
  let snappedCuts = 0;
  if (audioCues?.cutCues?.length > 0 && snapWindowSec > 0) {
    const isRangeClean = (tA, tB) => {
      const fLo = clamp(Math.floor(Math.min(tA, tB) * fps), 0, n - 1);
      const fHi = clamp(Math.ceil(Math.max(tA, tB) * fps), 0, n - 1);
      for (let k = fLo; k <= fHi; k++) {
        if (isBad[k] === 1) return false;
      }
      return true;
    };

    for (let m = 0; m < merged.length - 1; m++) {
      const left = merged[m];
      const right = merged[m + 1];
      if (left.status === right.status) continue;

      const boundary = left.endSec;
      const minB = left.startSec + (left.status === 'keep' ? minShotSec : 0.25);
      const maxB = right.endSec - (right.status === 'keep' ? minShotSec : 0.25);
      if (minB >= maxB) continue;

      const cue = findBestCueInWindow(audioCues.cutCues, boundary, snapWindowSec, minB, maxB);
      if (!cue) continue;

      // Never pull a keep segment across a bad blur/floor frame
      const expandingKeep =
        (left.status === 'keep' && cue.tSec > boundary) ||
        (right.status === 'keep' && cue.tSec < boundary);
      if (expandingKeep && !isRangeClean(boundary, cue.tSec)) continue;

      const snappedT = Number(cue.tSec.toFixed(3));
      left.endSec = snappedT;
      left.durationSec = Number((left.endSec - left.startSec).toFixed(3));
      right.startSec = snappedT;
      right.durationSec = Number((right.endSec - right.startSec).toFixed(3));

      if (left.status === 'keep') left.snappedOut = cue.kind;
      if (right.status === 'keep') right.snappedIn = cue.kind;
      snappedCuts++;
    }
  }

  // Re-preserve any previous userOverride matching startSec/endSec closely
  const prevOverrides = Array.isArray(options.previousSegments) ? options.previousSegments : [];
  const segments = merged.map((seg, idxSeg) => {
    const prevMatch = prevOverrides.find((p) =>
      p.userOverride &&
      Math.abs(p.startSec - seg.startSec) < 0.75 &&
      Math.abs(p.endSec - seg.endSec) < 0.75
    );
    return {
      id: `mseg_${idxSeg + 1}`,
      ...seg,
      userOverride: prevMatch ? prevMatch.userOverride : null
    };
  });

  const effectiveKept = segments.filter((s) => (s.userOverride ?? s.status) === 'keep');
  const summary = {
    totalSegments: segments.length,
    keptCount: effectiveKept.length,
    keptSec: Number(effectiveKept.reduce((sum, s) => sum + s.durationSec, 0).toFixed(2)),
    pausedCount: segments.filter((s) => s.reason === 'paused_too_long').length,
    badCount: segments.filter((s) => s.reason === 'floor_or_uniform' || s.reason === 'blur_or_whip' || s.reason === 'no_subject').length,
    noSubjectCount: segments.filter((s) => s.reason === 'no_subject').length,
    snappedCuts
  };

  return { segments, summary };
}
