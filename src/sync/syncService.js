import fs from 'node:fs/promises';
import path from 'node:path';
import { isSupportedMediaFile, probeMedia } from '../media/ffprobe.js';
import { decodeAudioPcm, SYNC_SAMPLE_RATE } from '../media/audioDecoder.js';
import { extractMultiTrackAudioStreams } from '../media/trackExtractor.js';
import { analyzeMobileVideo } from '../video/motionAnalyzer.js';
import { detectVideoSubjects } from '../video/subjectDetector.js';
import { recommendMobileCuts } from '../video/cutRecommender.js';
import { mergeStabilizeWindows, stabilizeMobileSegments, stabilizeMobileVideo } from '../video/stabilizer.js';
import { extractAudioFeatures } from '../dsp/features.js';
import { extractAudioCues, sliceAudioCuesForOffset } from '../dsp/audioCues.js';
import { solveSyncGraph } from '../dsp/graphSolver.js';
import { generateFcpxml } from '../resolve/fcpxmlGenerator.js';
import { getExportsDir, getExtractedDir, getStabilizedDir, writeFileAtomic, writeLatestSyncState } from '../resolve/stateBridge.js';

export async function expandInputPaths(inputPaths) {
  const seen = new Set();
  const out = [];

  async function walk(p) {
    const abs = path.resolve(p);
    let st;
    try {
      st = await fs.stat(abs);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      const entries = await fs.readdir(abs, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        await walk(path.join(abs, entry.name));
      }
    } else if (st.isFile() && isSupportedMediaFile(abs)) {
      const key = abs.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(abs);
      }
    }
  }

  for (const p of inputPaths) {
    if (typeof p === 'string' && p.trim()) {
      await walk(p.trim());
    }
  }
  return out;
}

export async function runSyncPipeline(fileInputs, options = {}, onProgress = () => {}) {
  const normalizedInputs = [];
  const seen = new Set();

  for (const item of fileInputs) {
    const filePath = typeof item === 'string' ? item : item?.filePath;
    if (!filePath) continue;
    const expanded = await expandInputPaths([filePath]);
    for (const abs of expanded) {
      const key = abs.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      normalizedInputs.push({
        filePath: abs,
        role: typeof item === 'object' ? item.role : undefined,
        syncAudioTrack: typeof item === 'object' ? item.syncAudioTrack : undefined,
        exportAudioTrack: typeof item === 'object' ? item.exportAudioTrack : undefined,
        ignoreVideo: typeof item === 'object' ? item.ignoreVideo : undefined
      });
    }
  }

  if (normalizedInputs.length < 2) {
    throw new Error('At least 2 supported audio/video files are required to synchronize.');
  }

  const tracks = [];
  const total = normalizedInputs.length;

  const fmtMMSS = (sec) => {
    const s = Math.max(0, Math.round(sec || 0));
    const m = Math.floor(s / 60);
    const r = String(s % 60).padStart(2, '0');
    return `${m}:${r}`;
  };

  for (let i = 0; i < total; i++) {
    const input = normalizedInputs[i];
    const baseName = path.basename(input.filePath);
    const fileSlotStart = 0.04 + 0.48 * (i / total);
    const fileSlotSpan = 0.48 / total;

    onProgress({
      stage: 'decode',
      subStage: 'probe',
      fileName: baseName,
      fileIndex: i + 1,
      totalFiles: total,
      fileProgress: 0,
      message: `Probing ${baseName} (${i + 1}/${total})...`,
      progress: fileSlotStart,
      timestamp: Date.now()
    });

    const meta = await probeMedia(input.filePath);
    if (input.role) meta.role = input.role;
    if (input.syncAudioTrack !== undefined) meta.syncAudioTrack = String(input.syncAudioTrack);
    if (input.exportAudioTrack !== undefined) meta.exportAudioTrack = String(input.exportAudioTrack);
    if (typeof input.ignoreVideo === 'boolean') meta.ignoreVideo = input.ignoreVideo;

    let pcm = new Float32Array(0);
    let peaks = [];
    let features = null;

    if (meta.hasAudio) {
      const decoded = await decodeAudioPcm(meta.filePath, {
        sampleRate: SYNC_SAMPLE_RATE,
        peakBins: 600,
        totalDurationSec: meta.durationSec,
        audioStreamIndex: meta.syncAudioTrack ?? (meta.audioTrackCount > 1 ? 'mix' : '0'),
        audioTrackCount: meta.audioTrackCount || 1,
        onProgress: ({ decodedSec, ratio }) => {
          const totalTxt = meta.durationSec > 0 ? ` / ${fmtMMSS(meta.durationSec)}` : '';
          onProgress({
            stage: 'decode',
            subStage: 'ffmpeg',
            fileName: baseName,
            fileIndex: i + 1,
            totalFiles: total,
            fileProgress: ratio,
            message: `Decoding ${baseName} (${i + 1}/${total}) — ${fmtMMSS(decodedSec)}${totalTxt}`,
            progress: fileSlotStart + fileSlotSpan * 0.6 * ratio,
            timestamp: Date.now()
          });
        }
      });
      pcm = decoded.pcm;
      peaks = decoded.peaks;
      if (decoded.durationSec > 0 && meta.durationSec <= 0) {
        meta.durationSec = decoded.durationSec;
      }
      if (pcm.length > 0) {
        onProgress({
          stage: 'fingerprint',
          subStage: 'stft',
          fileName: baseName,
          fileIndex: i + 1,
          totalFiles: total,
          fileProgress: 0,
          message: `Fingerprinting ${baseName} (${i + 1}/${total})...`,
          progress: fileSlotStart + fileSlotSpan * 0.62,
          timestamp: Date.now()
        });
        features = extractAudioFeatures(pcm, SYNC_SAMPLE_RATE, (fRatio) => {
          onProgress({
            stage: 'fingerprint',
            subStage: 'stft',
            fileName: baseName,
            fileIndex: i + 1,
            totalFiles: total,
            fileProgress: fRatio,
            message: `Fingerprinting ${baseName} (${i + 1}/${total}) — ${Math.round(fRatio * 100)}%`,
            progress: fileSlotStart + fileSlotSpan * (0.62 + 0.38 * fRatio),
            timestamp: Date.now()
          });
        });
      }
    }

    tracks.push({
      ...meta,
      peaks,
      pcm,
      features
    });
  }

  const solved = solveSyncGraph(tracks, {
    masterId: options.masterId,
    autoDetectReactSegments: options.autoDetectReactSegments !== false,
    packNonOverlappingMobile: Boolean(options.packNonOverlappingMobile)
  }, (ev) => onProgress({ ...ev, timestamp: Date.now() }));

  // Strip heavy DSP buffers for the returnable session snapshot
  const trackSummaries = tracks.map(({ pcm, features, ...meta }) => ({
    ...meta,
    landmarkCount: features?.landmarkCount || 0
  }));

  // Mobile Camera Smart Director & Stabilization
  const autoCutMobile = options.autoCutMobile !== false;
  const stabilizeMobile = Boolean(options.stabilizeMobile);
  const mobileTargets = trackSummaries.filter(
    (tr) => tr.hasVideo && !tr.ignoreVideo && (tr.role === 'mobile' || tr.enableMobileDirector)
  );

  if (mobileTargets.length > 0 && (autoCutMobile || stabilizeMobile)) {
    // Extract musical phrase & beat cues once from the synced master audio track (zero extra FFmpeg decode!)
    let masterAudioCues = null;
    let masterAudioPlacement = null;
    if (autoCutMobile) {
      const audioCandidate =
        tracks.find((t) => t.role === 'audio' && t.pcm?.length > 0 && solved.placements.some((p) => p.trackId === t.id)) ||
        tracks.find((t) => t.id === solved.anchorId && t.pcm?.length > 0) ||
        tracks.find((t) => t.pcm?.length > 0);
      if (audioCandidate?.pcm?.length > 0) {
        masterAudioCues = extractAudioCues(audioCandidate.pcm, SYNC_SAMPLE_RATE, { hopSec: 0.1 });
        masterAudioPlacement = solved.placements.find((p) => p.trackId === audioCandidate.id) || null;
      }
    }

    const mTotal = mobileTargets.length;
    for (let mIdx = 0; mIdx < mTotal; mIdx++) {
      const tr = mobileTargets[mIdx];
      if (autoCutMobile) {
        onProgress({
          stage: 'director',
          subStage: 'motion',
          fileName: tr.fileName,
          fileIndex: mIdx + 1,
          totalFiles: mTotal,
          message: `Analyzing camera motion & framing for ${tr.fileName}...`,
          progress: 0.90 + 0.03 * (mIdx / mTotal),
          timestamp: Date.now()
        });
        const analysis = await analyzeMobileVideo(tr.filePath, {
          durationSec: tr.durationSec,
          fps: 4,
          onProgress: ({ ratio, fps, speed }) => {
            const rateTag = fps > 0 ? ` (${Math.round(fps)} fps${speed > 0 ? ` · ${speed.toFixed(1)}x` : ''})` : '';
            onProgress({
              stage: 'director',
              subStage: 'motion',
              fileName: tr.fileName,
              fileIndex: mIdx + 1,
              totalFiles: mTotal,
              message: `Analyzing motion/floor/blur in ${tr.fileName} — ${Math.round(ratio * 100)}%${rateTag}`,
              progress: 0.90 + 0.03 * ((mIdx + ratio) / mTotal),
              timestamp: Date.now()
            });
          }
        });
        tr.motionAnalysis = analysis;

        // Signal B: GPU DirectML YOLOv8n performer/subject presence & framing detection (2 fps)
        let subjectAnalysis = null;
        try {
          subjectAnalysis = await detectVideoSubjects(tr.filePath, {
            durationSec: tr.durationSec,
            fps: 2,
            rotation: tr.rotation,
            width: tr.width,
            height: tr.height,
            onProgress: ({ ratio, fps, ep }) => {
              onProgress({
                stage: 'director',
                subStage: 'subjects',
                fileName: tr.fileName,
                fileIndex: mIdx + 1,
                totalFiles: mTotal,
                message: `Detecting performers/framing [${ep?.toUpperCase() || 'GPU'}] in ${tr.fileName} — ${Math.round(ratio * 100)}% (${fps} fps)`,
                progress: 0.915 + 0.015 * ((mIdx + ratio) / mTotal),
                timestamp: Date.now()
              });
            }
          });
        } catch (subjErr) {
          console.warn('[syncService] Subject detector skipped:', subjErr?.message || subjErr);
        }
        tr.subjectAnalysis = subjectAnalysis;

        // Align master musical cues onto this mobile track's local timeline
        let localAudioCues = null;
        const mobPlacement = solved.placements.find((p) => p.trackId === tr.id);
        if (masterAudioCues && masterAudioPlacement && mobPlacement) {
          const offsetOnMaster = (mobPlacement.timelineStartSec - mobPlacement.sourceInSec) -
            (masterAudioPlacement.timelineStartSec - masterAudioPlacement.sourceInSec);
          localAudioCues = sliceAudioCuesForOffset(masterAudioCues, offsetOnMaster, tr.durationSec || analysis.durationSec);
        } else {
          const rawMob = tracks.find((t) => t.id === tr.id);
          if (rawMob?.pcm?.length > 0) {
            localAudioCues = extractAudioCues(rawMob.pcm, SYNC_SAMPLE_RATE, { hopSec: 0.1 });
          }
        }
        tr.audioCues = localAudioCues;
        tr.mobileCuts = recommendMobileCuts(analysis, {
          ...(options.mobileDirector || {}),
          audioCues: localAudioCues,
          subjectAnalysis
        });
      }

      if (stabilizeMobile) {
        const stabilizeKeptOnly = options.stabilizeKeptOnly !== false;
        const keptWindows = (stabilizeKeptOnly && autoCutMobile && tr.mobileCuts?.segments?.length > 0)
          ? mergeStabilizeWindows(tr.mobileCuts.segments, tr.durationSec)
          : null;
        const keptTotalSec = keptWindows ? keptWindows.reduce((a, w) => a + w.durationSec, 0) : 0;
        const useSegMode = Boolean(keptWindows && (keptWindows.length === 0 || keptTotalSec < (tr.durationSec || 0) * 0.85));

        const reportStabProgress = ({ ratio, message }) => {
          onProgress({
            stage: 'stabilize',
            subStage: 'vidstab',
            fileName: tr.fileName,
            fileIndex: mIdx + 1,
            totalFiles: mTotal,
            message,
            progress: 0.93 + 0.04 * ((mIdx + (ratio || 0)) / mTotal),
            timestamp: Date.now()
          });
        };

        if (useSegMode && keptWindows.length === 0) {
          tr.stabilizedFilePath = null;
          tr.stabilizedSegments = [];
          tr.stabilizedEncoder = 'skipped';
          reportStabProgress({ ratio: 1.0, message: `No kept mobile cuts to stabilize for ${tr.fileName}` });
        } else if (useSegMode) {
          reportStabProgress({
            ratio: 0,
            message: `Stabilizing ${keptWindows.length} kept cut(s) (${Math.round(keptTotalSec)}s of ${Math.round(tr.durationSec || 0)}s) in ${tr.fileName}...`
          });
          const segRes = await stabilizeMobileSegments(
            tr,
            tr.mobileCuts.segments,
            {
              preset: options.stabilizePreset || 'balanced',
              stabilizedRootDir: options.stabilizedRootDir || getStabilizedDir()
            },
            reportStabProgress
          );
          tr.stabilizedFilePath = null;
          tr.stabilizedSegments = segRes.segments;
          tr.stabilizedEncoder = segRes.encoder;
        } else {
          reportStabProgress({ ratio: 0, message: `Stabilizing ${tr.fileName}...` });
          const stabRes = await stabilizeMobileVideo(
            tr,
            {
              preset: options.stabilizePreset || 'balanced',
              stabilizedRootDir: options.stabilizedRootDir || getStabilizedDir()
            },
            reportStabProgress
          );
          tr.stabilizedFilePath = stabRes.filePath;
          tr.stabilizedSegments = null;
          tr.stabilizedEncoder = stabRes.encoder;
        }
      }
    }
  }

  const timelineName = options.timelineName || `MaestroSync_${formatTimestamp()}`;
  const mode = options.mode === 'multicam' ? 'multicam' : 'stacked';

  onProgress({ stage: 'export', message: 'Generating FCPXML 1.10 timeline...', progress: 0.97 });

  const exportResult = await exportSyncToFcpxml({
    timelineName,
    mode,
    tracks: trackSummaries,
    placements: solved.placements,
    unsynced: solved.unsynced,
    anchorId: solved.anchorId,
    totalDurationSec: solved.totalDurationSec,
    options: {
      anchorId: solved.anchorId,
      muteScratchAudio: options.muteScratchAudio !== false,
      autoCutMobile,
      useStabilizedMobile: options.useStabilizedMobile !== false,
      extractRootDir: options.extractRootDir
    },
    outPath: options.outPath,
    onProgress
  });

  onProgress({ stage: 'complete', message: 'Sync complete!', progress: 1.0 });

  return {
    timelineName,
    mode,
    anchorId: solved.anchorId,
    totalDurationSec: solved.totalDurationSec,
    tracks: trackSummaries,
    placements: solved.placements,
    unsynced: solved.unsynced,
    edges: solved.edges.map(({ segments, ...rest }) => ({
      ...rest,
      segmentCount: segments ? segments.length : 0
    })),
    fcpxmlPath: exportResult.fcpxmlPath,
    state: exportResult.state
  };
}

export async function exportSyncToFcpxml({
  timelineName,
  mode,
  tracks,
  placements,
  unsynced = [],
  anchorId,
  totalDurationSec = 0,
  options = {},
  outPath,
  onProgress = () => {}
}) {
  if (options.recomputeCuts && options.mobileDirector) {
    for (const tr of tracks) {
      if (tr.motionAnalysis) {
        tr.mobileCuts = recommendMobileCuts(tr.motionAnalysis, {
          ...options.mobileDirector,
          audioCues: tr.audioCues || null,
          subjectAnalysis: tr.subjectAnalysis || null,
          previousSegments: tr.mobileCuts?.segments
        });
      }
    }
  }

  const extractRootDir = options.extractRootDir || getExtractedDir();
  for (const tr of tracks) {
    const streamCount = tr.audioTrackCount || tr.audioStreams?.length || 0;
    if (
      tr.hasAudio &&
      streamCount > 1 &&
      (!Array.isArray(tr.extractedAudioTracks) || tr.extractedAudioTracks.length !== streamCount)
    ) {
      onProgress({
        stage: 'export',
        message: `Extracting ${streamCount} audio tracks from ${tr.fileName}...`,
        progress: 0.94,
        timestamp: Date.now()
      });
      tr.extractedAudioTracks = await extractMultiTrackAudioStreams(tr, { extractRootDir });
    }
  }

  const xml = generateFcpxml({
    timelineName,
    mode,
    tracks,
    placements,
    options: {
      ...options,
      anchorId
    }
  });

  const exportsDir = getExportsDir();
  await fs.mkdir(exportsDir, { recursive: true });
  const safeName = timelineName.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'MaestroSync';
  const targetPath = outPath
    ? path.resolve(outPath)
    : path.join(exportsDir, `${safeName}_${mode}.fcpxml`);

  await writeFileAtomic(targetPath, xml);

  const maxEnd = placements.length > 0
    ? Math.max(...placements.map((p) => Math.max(0, p.timelineStartSec + (Number(p.manualNudgeMs) || 0) / 1000) + p.durationSec))
    : totalDurationSec;

  const state = await writeLatestSyncState({
    fcpxmlPath: targetPath,
    timelineName,
    mode,
    clipCount: placements.length,
    unsyncedCount: unsynced.length,
    totalDurationSec: maxEnd
  });

  return { fcpxmlPath: targetPath, state, tracks };
}

function formatTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
