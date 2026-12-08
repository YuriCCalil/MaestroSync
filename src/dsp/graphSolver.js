import { matchPair } from './matcher.js';

const SYNC_CONFIDENCE_THRESHOLD = 0.28;
const STRONG_ANCHOR_THRESHOLD = 0.55;

/**
 * Solve global timeline offsets across N media tracks using a Maximum Spanning Tree
 * (for transitive bridging across heterogeneous audio sources) plus multi-segment
 * detection for paused/restarted/rewound react source clips.
 *
 * Sign convention: t_timeline = t_track + offsetSec
 */
export function solveSyncGraph(tracks, options = {}, onProgress = () => {}) {
  const autoDetectReactSegments = options.autoDetectReactSegments !== false;
  const packNonOverlappingMobile = Boolean(options.packNonOverlappingMobile);

  if (!tracks || tracks.length === 0) {
    return { placements: [], unsynced: [], edges: [], anchorId: null, totalDurationSec: 0 };
  }

  const audioTracks = tracks.filter((t) => t.pcm && t.pcm.length > 0 && t.features);
  const noAudioTracks = tracks.filter((t) => !t.pcm || t.pcm.length === 0 || !t.features);

  if (audioTracks.length === 0) {
    return {
      placements: [],
      unsynced: tracks.map((t) => ({ trackId: t.id, fileName: t.fileName, reason: 'No audio stream' })),
      edges: [],
      anchorId: null,
      totalDurationSec: 0
    };
  }

  // Separate explicit react-source tracks from continuous session tracks
  let continuous = audioTracks.filter((t) => t.role !== 'react-source');
  let reactCandidates = audioTracks.filter((t) => t.role === 'react-source');

  if (continuous.length === 0) {
    continuous = [...audioTracks];
    reactCandidates = [];
  }

  // Choose anchor: explicit master -> longest video+audio -> longest audio
  const anchor = selectAnchor(continuous, options.masterId);
  onProgress({ stage: 'graph', message: `Anchor track selected: ${anchor.fileName}`, progress: 0.55 });

  const edges = [];
  const edgeCache = new Map();
  const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

  const computeEdge = (trackA, trackB, opts = {}) => {
    const key = pairKey(trackA.id, trackB.id);
    if (!opts.force && edgeCache.has(key)) return edgeCache.get(key);

    // Match with trackA as reference: t_A = t_B + offsetAB
    const res = matchPair(trackA.features, trackB.features, trackA.pcm, trackB.pcm, opts);
    const edge = {
      aId: trackA.id,
      bId: trackB.id,
      offsetAB: res.offsetSec, // t_A = t_B + offsetAB
      confidence: res.confidence,
      psr: res.psr,
      landmarkVotes: res.landmarkVotes,
      method: res.method,
      driftMs: res.driftMs,
      driftPpm: res.driftPpm,
      segments: res.segments
    };
    if (!opts.force) edgeCache.set(key, edge);
    edges.push(edge);
    return edge;
  };

  // Match all continuous tracks against anchor first
  const lowConfTracks = [];
  const totalAnchorPairs = Math.max(1, continuous.length - 1);
  let donePairs = 0;

  for (const tr of continuous) {
    if (tr.id === anchor.id) continue;
    onProgress({
      stage: 'match',
      message: `Matching ${tr.fileName} to ${anchor.fileName}`,
      progress: 0.55 + 0.18 * (donePairs / totalAnchorPairs)
    });
    // Continuous tracks align via fast global matching first; only react-source or failed/multi-peak tracks run segment scan
    const edge = computeEdge(anchor, tr, { detectSegments: false });
    donePairs++;
    if (edge.confidence < STRONG_ANCHOR_THRESHOLD) {
      lowConfTracks.push(tr);
    }
  }

  // Compute cross-track edges if any track failed strong anchor match (or for N <= 8)
  if (lowConfTracks.length > 0 || (continuous.length > 2 && continuous.length <= 8)) {
    onProgress({
      stage: 'match',
      message: 'Checking cross-track bridges...',
      progress: 0.74
    });
    for (let i = 0; i < continuous.length; i++) {
      for (let j = i + 1; j < continuous.length; j++) {
        const a = continuous[i];
        const b = continuous[j];
        if (a.id === anchor.id || b.id === anchor.id) continue;
        if (continuous.length > 8 && !lowConfTracks.includes(a) && !lowConfTracks.includes(b)) continue;
        computeEdge(a, b, { detectSegments: false });
      }
    }
  }

  // Maximum Spanning Tree rooted at anchor
  const rawOffsets = new Map(); // id -> { offsetSec, confidence, via, method, driftMs, driftPpm }
  rawOffsets.set(anchor.id, {
    offsetSec: 0,
    confidence: 1.0,
    via: 'anchor',
    method: 'anchor',
    driftMs: 0,
    driftPpm: 0
  });

  const visited = new Set([anchor.id]);
  while (visited.size < continuous.length) {
    let bestNext = null;

    for (const e of edges) {
      const aVis = visited.has(e.aId);
      const bVis = visited.has(e.bId);
      if (aVis === bVis) continue;
      if (e.confidence < SYNC_CONFIDENCE_THRESHOLD) continue;

      if (!bestNext || e.confidence > bestNext.edge.confidence) {
        bestNext = { edge: e, knownId: aVis ? e.aId : e.bId, newId: aVis ? e.bId : e.aId };
      }
    }

    if (!bestNext) break;

    const parent = rawOffsets.get(bestNext.knownId);
    const e = bestNext.edge;
    // e.offsetAB satisfies t_A = t_B + offsetAB => t_B = t_A - offsetAB
    const relOffset = bestNext.knownId === e.aId ? e.offsetAB : -e.offsetAB;
    const absOffset = parent.offsetSec + relOffset;

    rawOffsets.set(bestNext.newId, {
      offsetSec: absOffset,
      confidence: Number(Math.min(parent.confidence, e.confidence).toFixed(3)),
      via: bestNext.knownId,
      method: e.method,
      driftMs: e.driftMs,
      driftPpm: e.driftPpm
    });
    visited.add(bestNext.newId);
  }

  // Identify tracks that are react-source OR unsynced continuous candidates that might be multi-segment react clips
  const syncedContinuous = continuous.filter((t) => rawOffsets.has(t.id));
  const unsyncedContinuous = continuous.filter((t) => !rawOffsets.has(t.id));

  if (autoDetectReactSegments) {
    for (const tr of unsyncedContinuous) {
      reactCandidates.push(tr);
    }
  }

  const placements = [];
  const unsynced = noAudioTracks.map((t) => ({
    trackId: t.id,
    fileName: t.fileName,
    reason: 'No audio stream found'
  }));

  // Check if any short non-continuous-role synced track actually contains multiple strong react segments
  // (e.g., an original song file that was NOT explicitly tagged react-source, when autoDetectReactSegments is on)
  const promotedToSegments = new Set();
  if (autoDetectReactSegments) {
    for (const tr of syncedContinuous) {
      if (tr.id === anchor.id) continue;
      if (tr.role === 'master' || tr.role === 'static' || tr.role === 'audio' || tr.role === 'screen') continue;
      if (tr.durationSec > 600) continue;

      // Check edges involving tr for multi-segment landmark matches
      const multiSegEdge = edges.find(
        (e) => (e.aId === tr.id || e.bId === tr.id) && e.segments && e.segments.length >= 2
      );
      if (multiSegEdge && multiSegEdge.aId !== tr.id) {
        const refInfo = rawOffsets.get(multiSegEdge.aId);
        if (refInfo) {
          promotedToSegments.add(tr.id);
          for (let idx = 0; idx < multiSegEdge.segments.length; idx++) {
            const seg = multiSegEdge.segments[idx];
            const globalOffset = refInfo.offsetSec + seg.offsetSec;
            placements.push(createPlacement(tr, {
              segmentIndex: idx + 1,
              totalSegments: multiSegEdge.segments.length,
              rawStartSec: globalOffset + seg.sourceIn,
              sourceInSec: seg.sourceIn,
              sourceOutSec: seg.sourceOut,
              confidence: Number(Math.min(0.99, Math.max(0.55, seg.psr / 12)).toFixed(3)),
              method: 'landmarks+segment',
              driftMs: 0,
              driftPpm: 0
            }));
          }
        }
      }
    }
  }

  // Add standard continuous placements
  for (const tr of syncedContinuous) {
    if (promotedToSegments.has(tr.id)) continue;
    const info = rawOffsets.get(tr.id);
    placements.push(createPlacement(tr, {
      segmentIndex: 1,
      totalSegments: 1,
      rawStartSec: info.offsetSec,
      sourceInSec: 0,
      sourceOutSec: tr.durationSec,
      confidence: info.confidence,
      method: info.method,
      driftMs: info.driftMs,
      driftPpm: info.driftPpm
    }));
  }

  // Resolve react-source (multi-segment) candidates against all synced continuous tracks
  for (let rIdx = 0; rIdx < reactCandidates.length; rIdx++) {
    const rTrack = reactCandidates[rIdx];
    onProgress({
      stage: 'segments',
      message: `Scanning react segments for ${rTrack.fileName}`,
      progress: 0.78 + 0.12 * (rIdx / Math.max(1, reactCandidates.length))
    });

    let bestSegs = [];
    let bestRefInfo = null;
    let bestScore = -1;

    for (const refTrack of syncedContinuous) {
      if (refTrack.id === rTrack.id) continue;
      const res = matchPair(refTrack.features, rTrack.features, refTrack.pcm, rTrack.pcm, {
        detectSegments: true,
        minSegmentSec: 2.0,
        gapSplitSec: 2.5,
        onProgress: ({ doneChunks, totalChunks }) => {
          onProgress({
            stage: 'segments',
            message: `Scanning ${rTrack.fileName} vs ${refTrack.fileName} (${doneChunks}/${totalChunks})`,
            progress: 0.78 + 0.12 * ((rIdx + doneChunks / Math.max(1, totalChunks)) / Math.max(1, reactCandidates.length))
          });
        }
      });

      if (res.segments.length > 0) {
        const totalVotes = res.segments.reduce((s, sg) => s + sg.votes, 0);
        if (totalVotes > bestScore) {
          bestScore = totalVotes;
          bestSegs = res.segments;
          bestRefInfo = rawOffsets.get(refTrack.id);
        }
      } else if (res.confidence >= SYNC_CONFIDENCE_THRESHOLD && bestScore < 0) {
        bestScore = res.landmarkVotes;
        bestSegs = [{
          offsetSec: res.offsetSec,
          sourceIn: 0,
          sourceOut: rTrack.durationSec,
          duration: rTrack.durationSec,
          psr: res.psr,
          votes: res.landmarkVotes
        }];
        bestRefInfo = rawOffsets.get(refTrack.id);
      }
    }

    if (bestSegs.length > 0 && bestRefInfo) {
      for (let idx = 0; idx < bestSegs.length; idx++) {
        const seg = bestSegs[idx];
        const globalOffset = bestRefInfo.offsetSec + seg.offsetSec;
        placements.push(createPlacement(rTrack, {
          segmentIndex: idx + 1,
          totalSegments: bestSegs.length,
          rawStartSec: globalOffset + seg.sourceIn,
          sourceInSec: seg.sourceIn,
          sourceOutSec: seg.sourceOut,
          confidence: Number(Math.min(0.99, Math.max(0.5, seg.psr / 10)).toFixed(3)),
          method: bestSegs.length > 1 ? 'landmarks+segment' : 'landmarks+flux',
          driftMs: 0,
          driftPpm: 0
        }));
      }
    } else {
      unsynced.push({
        trackId: rTrack.id,
        fileName: rTrack.fileName,
        reason: 'No matching audio overlap above threshold'
      });
    }
  }

  // If autoDetectReactSegments was false, still record unsyncedContinuous
  if (!autoDetectReactSegments) {
    for (const tr of unsyncedContinuous) {
      unsynced.push({
        trackId: tr.id,
        fileName: tr.fileName,
        reason: 'No matching audio overlap above threshold'
      });
    }
  }

  if (placements.length === 0) {
    return { placements: [], unsynced, edges, anchorId: anchor.id, totalDurationSec: 0 };
  }

  // Shift timeline so earliest clip starts at 0.0s
  const minStart = Math.min(...placements.map((p) => p.rawStartSec));
  for (const p of placements) {
    p.timelineStartSec = Math.max(0, p.rawStartSec - minStart);
    p.durationSec = Math.max(0.05, p.sourceOutSec - p.sourceInSec);
    p.timelineEndSec = p.timelineStartSec + p.durationSec;
  }

  // Assign video and audio lanes
  assignLanes(placements, { anchorId: anchor.id, packNonOverlappingMobile });

  const totalDurationSec = Math.max(...placements.map((p) => p.timelineEndSec));

  onProgress({ stage: 'done', message: 'Audio synchronization solved', progress: 0.92 });

  return {
    anchorId: anchor.id,
    placements,
    unsynced,
    edges,
    totalDurationSec
  };
}

function hasEffectiveVideo(track) {
  return Boolean(track.hasVideo && track.role !== 'audio' && !track.ignoreVideo);
}

function selectAnchor(tracks, masterId) {
  if (masterId) {
    const explicit = tracks.find((t) => t.id === masterId);
    if (explicit) return explicit;
  }
  const roleMaster = tracks.find((t) => t.role === 'master');
  if (roleMaster) return roleMaster;

  const sorted = [...tracks].sort((a, b) => {
    const aScore = (hasEffectiveVideo(a) ? 1e6 : 0) + a.durationSec;
    const bScore = (hasEffectiveVideo(b) ? 1e6 : 0) + b.durationSec;
    return bScore - aScore;
  });
  return sorted[0];
}

function createPlacement(track, extra) {
  const effectiveHasVideo = hasEffectiveVideo(track);
  return {
    placementId: `${track.id}_seg${extra.segmentIndex}`,
    trackId: track.id,
    fileName: track.fileName,
    filePath: track.filePath,
    role: track.role,
    hasVideo: track.hasVideo,
    effectiveHasVideo,
    hasAudio: track.hasAudio,
    isAnchor: false,
    manualNudgeMs: 0,
    ...extra
  };
}

function assignLanes(placements, { anchorId, packNonOverlappingMobile }) {
  for (const p of placements) {
    p.isAnchor = p.trackId === anchorId;
  }

  // Group placements by trackId so continuous tracks stay consistent, and segments of same react-source share a lane
  const videoTracks = [];
  const audioOnlyTracks = [];
  const seenVideo = new Set();
  const seenAudio = new Set();

  const ordered = [...placements].sort((a, b) => {
    if (a.isAnchor !== b.isAnchor) return a.isAnchor ? -1 : 1;
    const roleOrder = { master: 0, static: 1, screen: 2, mobile: 3, 'react-source': 4, audio: 5 };
    return (roleOrder[a.role] ?? 9) - (roleOrder[b.role] ?? 9);
  });

  for (const p of ordered) {
    const isVid = p.effectiveHasVideo !== undefined ? p.effectiveHasVideo : (p.hasVideo && p.role !== 'audio');
    if (isVid) {
      if (!seenVideo.has(p.trackId)) {
        seenVideo.add(p.trackId);
        videoTracks.push(p.trackId);
      }
    } else if (p.hasAudio) {
      if (!seenAudio.has(p.trackId)) {
        seenAudio.add(p.trackId);
        audioOnlyTracks.push(p.trackId);
      }
    }
  }

  const videoLaneByTrack = new Map();
  let nextVideoLane = 1;

  if (packNonOverlappingMobile) {
    const mobileLanes = []; // array of [{ start, end }]
    for (const trackId of videoTracks) {
      const items = placements.filter((p) => p.trackId === trackId);
      const isMobile = items[0]?.role === 'mobile';
      if (!isMobile) {
        videoLaneByTrack.set(trackId, nextVideoLane++);
      } else {
        let placedLane = -1;
        for (const laneInfo of mobileLanes) {
          const overlaps = items.some((it) =>
            laneInfo.intervals.some((iv) => Math.min(iv.end, it.timelineEndSec) > Math.max(iv.start, it.timelineStartSec))
          );
          if (!overlaps) {
            placedLane = laneInfo.lane;
            for (const it of items) laneInfo.intervals.push({ start: it.timelineStartSec, end: it.timelineEndSec });
            break;
          }
        }
        if (placedLane === -1) {
          placedLane = nextVideoLane++;
          mobileLanes.push({
            lane: placedLane,
            intervals: items.map((it) => ({ start: it.timelineStartSec, end: it.timelineEndSec }))
          });
        }
        videoLaneByTrack.set(trackId, placedLane);
      }
    }
  } else {
    for (const trackId of videoTracks) {
      videoLaneByTrack.set(trackId, nextVideoLane++);
    }
  }

  const audioLaneByTrack = new Map();
  let nextAudioLane = -1;
  for (const trackId of audioOnlyTracks) {
    audioLaneByTrack.set(trackId, nextAudioLane--);
  }

  for (const p of placements) {
    const isVid = p.effectiveHasVideo !== undefined ? p.effectiveHasVideo : (p.hasVideo && p.role !== 'audio');
    if (isVid) {
      p.lane = videoLaneByTrack.get(p.trackId) || 1;
    } else {
      p.lane = audioLaneByTrack.get(p.trackId) || -1;
    }
  }
}
