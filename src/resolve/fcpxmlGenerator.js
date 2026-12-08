import {
  frameDurationRational,
  normalizeStandardFps,
  pathToFileUrl,
  secToAudioRational,
  secToRational,
  smpteToSeconds
} from './rationalTime.js';
import { buildMulticamXml } from './fcpxmlMulticam.js';

function escXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isPlacementAudioOnly(placement) {
  return placement.effectiveHasVideo === false || !placement.hasVideo || placement.role === 'audio';
}

export function shouldMutePlacementAudio(placement, allPlacements, options = {}) {
  if (typeof placement.muteAudio === 'boolean') return placement.muteAudio;
  if (!options.muteScratchAudio) return false;
  if (isPlacementAudioOnly(placement) || !placement.hasAudio) return false;

  const hasDedicatedAudio = allPlacements.some((p) => isPlacementAudioOnly(p) && p.hasAudio && p.role === 'audio');
  if (placement.role === 'screen' || placement.role === 'react-source') return false;
  if (placement.isAnchor && !hasDedicatedAudio) return false;
  return true;
}

/**
 * Generate FCPXML 1.10 timeline (Stacked multi-track OR Multicam clip) from solved placements.
 */
export function generateFcpxml({
  timelineName = 'MaestroSync Timeline',
  mode = 'stacked',
  tracks = [],
  placements = [],
  options = {}
}) {
  const trackMap = new Map(tracks.map((t) => [t.id, t]));
  const isVideoTrack = (t) => Boolean(t && t.hasVideo && t.role !== 'audio' && !t.ignoreVideo);
  const anchorTrack = tracks.find((t) => t.id === options.anchorId && isVideoTrack(t)) ||
    tracks.find((t) => isVideoTrack(t)) ||
    tracks.find((t) => t.hasVideo) ||
    tracks[0];

  const [tlFpsNum, tlFpsDen] = isVideoTrack(anchorTrack)
    ? normalizeStandardFps(anchorTrack.fpsNum, anchorTrack.fpsDen)
    : [30, 1];
  const tlWidth = isVideoTrack(anchorTrack) ? (anchorTrack.width || 1920) : 1920;
  const tlHeight = isVideoTrack(anchorTrack) ? (anchorTrack.height || 1080) : 1080;
  const tlFrameDur = frameDurationRational(tlFpsNum, tlFpsDen);

  // Apply manual fine nudges (in ms) without altering solved offsets in place
  const effective = placements.map((p) => {
    const nudgeSec = (Number(p.manualNudgeMs) || 0) / 1000;
    const tlStart = Math.max(0, p.timelineStartSec + nudgeSec);
    const dur = Math.max(0.05, p.durationSec);
    return {
      ...p,
      effectiveStartSec: tlStart,
      effectiveEndSec: tlStart + dur,
      durationSec: dur
    };
  });

  const maxEndSec = effective.length > 0
    ? Math.max(...effective.map((p) => p.effectiveEndSec))
    : 10;
  const totalDurRat = secToRational(maxEndSec, tlFpsNum, tlFpsDen);

  // Build unique formats & assets
  const formatDefs = [];
  const formatIdByKey = new Map();
  const mainFormatId = 'r_fmt_tl';
  formatDefs.push(
    `<format id="${mainFormatId}" name="FFVideoFormat${tlHeight}p${Math.round((tlFpsNum / tlFpsDen) * 100) / 100}" frameDuration="${tlFrameDur}" width="${tlWidth}" height="${tlHeight}" colorSpace="1-1-1 (Rec. 709)"/>`
  );

  const getFormatForTrack = (tr) => {
    if (!tr || !tr.hasVideo) return mainFormatId;
    const [trNum, trDen] = normalizeStandardFps(tr.fpsNum, tr.fpsDen);
    const fDur = frameDurationRational(trNum, trDen);
    const key = `${tr.width}x${tr.height}@${fDur}`;
    if (tr.width === tlWidth && tr.height === tlHeight && fDur === tlFrameDur) {
      return mainFormatId;
    }
    if (formatIdByKey.has(key)) return formatIdByKey.get(key);
    const id = `r_fmt_${formatIdByKey.size + 1}`;
    formatIdByKey.set(key, id);
    formatDefs.push(
      `<format id="${id}" name="FFVideoFormatRateUndefined" frameDuration="${fDur}" width="${tr.width || 1920}" height="${tr.height || 1080}" colorSpace="1-1-1 (Rec. 709)"/>`
    );
    return id;
  };

  const assetDefs = [];
  const assetInfoByTrackId = new Map();
  let assetCounter = 1;

  const useStabilized = options.useStabilizedMobile !== false;

  for (const p of effective) {
    if (assetInfoByTrackId.has(p.trackId)) continue;
    const tr = trackMap.get(p.trackId);
    if (!tr) continue;

    const audioOnlyAsset = !tr.hasVideo || tr.role === 'audio' || Boolean(tr.ignoreVideo) || isPlacementAudioOnly(p);
    const assetHasVideo = !audioOnlyAsset;
    const hasSplitAudio = Array.isArray(tr.extractedAudioTracks) && tr.extractedAudioTracks.length > 1;
    const fmtId = assetHasVideo ? getFormatForTrack(tr) : mainFormatId;
    const [fNum, fDen] = assetHasVideo ? normalizeStandardFps(tr.fpsNum, tr.fpsDen) : [tlFpsNum, tlFpsDen];
    let mainAssetId = null;
    const rawTcStartSec = smpteToSeconds(tr.timecode, fNum, fDen);
    const usingStabilizedMain = Boolean(assetHasVideo && useStabilized && tr.stabilizedFilePath);
    const tcStartSec = usingStabilizedMain ? 0 : rawTcStartSec;
    const emitAudioOnMain = !hasSplitAudio && tr.hasAudio;

    if (!hasSplitAudio || assetHasVideo) {
      mainAssetId = `r_asset_${assetCounter++}`;
      const tcStartRat = tcStartSec > 0
        ? (assetHasVideo ? secToRational(tcStartSec, fNum, fDen) : secToAudioRational(tcStartSec, tr.sampleRate || 48000))
        : '0s';
      const durRat = assetHasVideo
        ? secToRational(tr.durationSec, fNum, fDen)
        : secToAudioRational(tr.durationSec, tr.sampleRate || 48000);
      const sourceFilePath = usingStabilizedMain ? tr.stabilizedFilePath : tr.filePath;
      const fileUrl = pathToFileUrl(sourceFilePath);

      const attrs = [
        `id="${mainAssetId}"`,
        `name="${escXml(tr.fileName)}"`,
        `start="${tcStartRat}"`,
        `duration="${durRat}"`,
        `hasVideo="${assetHasVideo ? '1' : '0'}"`,
        `hasAudio="${emitAudioOnMain ? '1' : '0'}"`
      ];
      if (assetHasVideo) attrs.push(`format="${fmtId}"`);
      if (emitAudioOnMain) {
        attrs.push(`audioSources="${Math.max(1, tr.audioTrackCount || tr.audioStreams?.length || 1)}"`);
        attrs.push(`audioChannels="${Math.max(1, tr.totalAudioChannels || tr.channels || 2)}"`);
        attrs.push(`audioRate="${tr.sampleRate || 48000}"`);
      }

      assetDefs.push(
        `        <asset ${attrs.join(' ')}>\n            <media-rep kind="original-media" src="${escXml(fileUrl)}"/>\n        </asset>`
      );
    }

    let stabilizedSegmentAssets = null;
    if (assetHasVideo && useStabilized && !tr.stabilizedFilePath && Array.isArray(tr.stabilizedSegments) && tr.stabilizedSegments.length > 0) {
      stabilizedSegmentAssets = [];
      for (const sSeg of tr.stabilizedSegments) {
        const segDur = Math.max(0.05, Number(sSeg.endSec) - Number(sSeg.startSec));
        const segAssetId = `r_asset_${assetCounter++}`;
        const segDurRat = secToRational(segDur, fNum, fDen);
        const segUrl = pathToFileUrl(sSeg.filePath);
        const segAttrs = [
          `id="${segAssetId}"`,
          `name="${escXml(`${tr.fileName} [Stab]`)}"`,
          'start="0s"',
          `duration="${segDurRat}"`,
          'hasVideo="1"',
          `hasAudio="${emitAudioOnMain ? '1' : '0'}"`,
          `format="${fmtId}"`
        ];
        if (emitAudioOnMain) {
          segAttrs.push(`audioSources="${Math.max(1, tr.audioTrackCount || tr.audioStreams?.length || 1)}"`);
          segAttrs.push(`audioChannels="${Math.max(1, tr.totalAudioChannels || tr.channels || 2)}"`);
          segAttrs.push(`audioRate="${tr.sampleRate || 48000}"`);
        }
        assetDefs.push(
          `        <asset ${segAttrs.join(' ')}>\n            <media-rep kind="original-media" src="${escXml(segUrl)}"/>\n        </asset>`
        );
        stabilizedSegmentAssets.push({
          startSec: Number(sSeg.startSec),
          endSec: Number(sSeg.endSec),
          assetId: segAssetId,
          filePath: sSeg.filePath
        });
      }
    }

    let selectedExtracted = [];
    if (hasSplitAudio) {
      const choice = tr.exportAudioTrack !== undefined ? String(tr.exportAudioTrack) : 'all';
      if (choice === 'all' || choice === '') {
        selectedExtracted = tr.extractedAudioTracks;
      } else {
        const idx = Number.parseInt(choice, 10);
        if (Number.isInteger(idx) && idx >= 0 && idx < tr.extractedAudioTracks.length) {
          selectedExtracted = [tr.extractedAudioTracks[idx]];
        } else {
          selectedExtracted = tr.extractedAudioTracks;
        }
      }
    }

    let splitAssets = null;
    if (hasSplitAudio && selectedExtracted.length > 0) {
      splitAssets = [];
      for (const ext of selectedExtracted) {
        const extAssetId = `r_asset_${assetCounter++}`;
        const sr = ext.sampleRate || tr.sampleRate || 48000;
        const extDurRat = secToAudioRational(tr.durationSec, sr);
        const extUrl = pathToFileUrl(ext.filePath);
        const extAttrs = [
          `id="${extAssetId}"`,
          `name="${escXml(ext.fileName)}"`,
          'start="0s"',
          `duration="${extDurRat}"`,
          'hasVideo="0"',
          'hasAudio="1"',
          'audioSources="1"',
          `audioChannels="${Math.max(1, ext.channels || 2)}"`,
          `audioRate="${sr}"`
        ];
        assetDefs.push(
          `        <asset ${extAttrs.join(' ')}>\n            <media-rep kind="original-media" src="${escXml(extUrl)}"/>\n        </asset>`
        );
        splitAssets.push({ assetId: extAssetId, ext, sampleRate: sr });
      }
    }

    assetInfoByTrackId.set(p.trackId, {
      assetId: mainAssetId,
      fmtId,
      assetHasVideo,
      hasSplitAudio,
      splitAssets,
      stabilizedSegmentAssets,
      tcStartSec,
      fNum,
      fDen,
      track: tr
    });
  }

  // Expand placements so every extracted audio track sits on its own non-colliding audio lane
  // and mobile video tracks slice into kept Smart Director segments (in stacked mode)
  const expandedPlacements = expandMultiTrackPlacements(effective, assetInfoByTrackId, mode === 'stacked' ? options : { ...options, autoCutMobile: false });

  let extraResources = '';
  let spineBody = '';

  if (mode === 'multicam') {
    const mc = buildMulticamXml({
      timelineName,
      mainFormatId,
      tlFpsNum,
      tlFpsDen,
      totalDurRat,
      maxEndSec,
      effective: expandedPlacements,
      assetInfoByTrackId,
      options,
      helpers: { escXml, isPlacementAudioOnly, shouldMutePlacementAudio, buildAudioChannelSourcesXml }
    });
    extraResources = mc.mediaResourceXml;
    spineBody = mc.spineXml;
  } else {
    spineBody = buildStackedSpineXml({
      tlFpsNum,
      tlFpsDen,
      totalDurRat,
      effective: expandedPlacements,
      assetInfoByTrackId,
      options
    });
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE fcpxml>',
    '<fcpxml version="1.10">',
    '    <resources>',
    ...formatDefs.map((f) => `        ${f}`),
    ...assetDefs,
    ...(extraResources ? [extraResources] : []),
    '    </resources>',
    '    <library>',
    `        <event name="${escXml(timelineName)}">`,
    `            <project name="${escXml(timelineName)}">`,
    `                <sequence format="${mainFormatId}" duration="${totalDurRat}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">`,
    '                    <spine>',
    spineBody,
    '                    </spine>',
    '                </sequence>',
    '            </project>',
    '        </event>',
    '    </library>',
    '</fcpxml>',
    ''
  ].join('\n');
}

function buildAudioChannelSourcesXml(track, indent) {
  if (!track || !track.hasAudio || !Array.isArray(track.audioStreams) || track.audioStreams.length <= 1) {
    return [];
  }
  const nodes = [];
  let chCursor = 1;
  for (let i = 0; i < track.audioStreams.length; i++) {
    const st = track.audioStreams[i];
    const chCount = Math.max(1, Number(st.channels) || 2);
    const chList = [];
    for (let c = 0; c < chCount; c++) {
      chList.push(chCursor++);
    }
    const srcCh = chList.join(', ');
    const safeTitle = String(st.title || '')
      .replace(/[^a-zA-Z0-9 _-]+/g, '')
      .trim();
    const isGeneric = !safeTitle || /^(obs audio handler|soundhandler|audio handler|track \d+)$/i.test(safeTitle);
    const roleName = isGeneric ? `dialogue.Track-${i + 1}` : `dialogue.Track-${i + 1}-${safeTitle}`;
    const outChAttr = chCount === 1 ? ' outCh="L"' : chCount === 2 ? ' outCh="L, R"' : '';
    nodes.push(
      `${indent}<audio-channel-source srcCh="${srcCh}" role="${escXml(roleName)}"${outChAttr}/>`
    );
  }
  return nodes;
}

function expandMultiTrackPlacements(effective, assetInfoByTrackId, options = {}) {
  const expanded = [];
  const audioLaneMap = new Map();
  let nextAudioLane = -1;
  const autoCutMobile = options.autoCutMobile !== false;

  const getAudioLane = (key) => {
    if (!audioLaneMap.has(key)) audioLaneMap.set(key, nextAudioLane--);
    return audioLaneMap.get(key);
  };

  for (const p of effective) {
    const info = assetInfoByTrackId.get(p.trackId);
    if (!info) continue;

    const pushVideoOrSingle = (item) => {
      const segs = info.track?.mobileCuts?.segments;
      if (autoCutMobile && info.assetHasVideo && Array.isArray(segs) && segs.length > 0) {
        const keptSegs = segs.filter((s) => (s.userOverride ?? s.status) === 'keep');
        for (const seg of keptSegs) {
          const segIn = Math.max(item.sourceInSec, seg.startSec);
          const segOut = Math.min(item.sourceOutSec, seg.endSec);
          const segDur = segOut - segIn;
          if (segDur < 0.05) continue;
          const tlStart = item.effectiveStartSec + (segIn - item.sourceInSec);
          const stabWin = info.stabilizedSegmentAssets?.find(
            (w) => w.startSec <= segIn + 0.05 && w.endSec >= segOut - 0.05
          );
          expanded.push({
            ...item,
            effectiveStartSec: tlStart,
            effectiveEndSec: tlStart + segDur,
            sourceInSec: segIn,
            sourceOutSec: segOut,
            durationSec: segDur,
            ...(stabWin ? {
              overrideAssetId: stabWin.assetId,
              overrideSourceInSec: Math.max(0, segIn - stabWin.startSec),
              overrideTcStartSec: 0
            } : {}),
            overrideName: `${item.fileName} [${seg.label}]`,
            overrideMarkerLabel: `MaestroSync Keep: ${seg.label} (${segDur.toFixed(1)}s)`
          });
        }
      } else {
        expanded.push(item);
      }
    };

    if (!info.hasSplitAudio) {
      if (!info.assetHasVideo) {
        expanded.push({ ...p, lane: getAudioLane(`single:${p.trackId}`) });
      } else {
        pushVideoOrSingle(p);
      }
      continue;
    }

    // Video-only clip on its V-lane when source also keeps video (e.g. OBS React Screen)
    if (info.assetHasVideo && info.assetId) {
      pushVideoOrSingle({
        ...p,
        hasAudio: false,
        overrideAssetId: info.assetId,
        overrideHasVideo: true
      });
    }

    // One independent audio clip & lane per extracted audio stream (Tracks 1..N)
    for (const sa of info.splitAssets) {
      const audioLane = getAudioLane(`split:${p.trackId}:${sa.ext.audioIndex}`);
      const segSuffix = p.totalSegments > 1 ? ` [Seg ${p.segmentIndex}/${p.totalSegments}]` : '';
      expanded.push({
        ...p,
        hasVideo: false,
        effectiveHasVideo: false,
        hasAudio: true,
        lane: audioLane,
        overrideAssetId: sa.assetId,
        overrideHasVideo: false,
        overrideSampleRate: sa.sampleRate,
        overrideName: `${sa.ext.fileName}${segSuffix}`,
        overrideAudioRole: `dialogue.Track-${sa.ext.audioIndex + 1}`,
        overrideMute: false
      });
    }
  }
  return expanded;
}

function buildStackedSpineXml({
  tlFpsNum,
  tlFpsDen,
  totalDurRat,
  effective,
  assetInfoByTrackId,
  options
}) {
  const sorted = [...effective].sort((a, b) => {
    if (a.lane !== b.lane) return b.lane - a.lane;
    return a.effectiveStartSec - b.effectiveStartSec;
  });

  const clipNodes = [];
  for (const p of sorted) {
    const info = assetInfoByTrackId.get(p.trackId);
    if (!info) continue;

    const clipAssetId = p.overrideAssetId || info.assetId;
    const clipHasVideo = p.overrideHasVideo !== undefined ? p.overrideHasVideo : info.assetHasVideo;
    const clipSampleRate = p.overrideSampleRate || info.track.sampleRate || 48000;
    const clipTcStartSec = p.overrideTcStartSec !== undefined
      ? p.overrideTcStartSec
      : (p.overrideAssetId && !clipHasVideo ? 0 : info.tcStartSec);

    const offsetRat = secToRational(p.effectiveStartSec, tlFpsNum, tlFpsDen);
    const effectiveSourceInSec = p.overrideSourceInSec !== undefined ? p.overrideSourceInSec : p.sourceInSec;
    const sourceStartSec = clipTcStartSec + effectiveSourceInSec;
    const startRat = clipHasVideo
      ? secToRational(sourceStartSec, info.fNum, info.fDen)
      : secToAudioRational(sourceStartSec, clipSampleRate);
    const durRat = clipHasVideo
      ? secToRational(p.durationSec, info.fNum, info.fDen)
      : secToAudioRational(p.durationSec, clipSampleRate);

    const clipName = p.overrideName || (
      p.totalSegments > 1
        ? `${p.fileName} [Seg ${p.segmentIndex}/${p.totalSegments}]`
        : p.fileName
    );

    const mute = p.overrideMute !== undefined ? p.overrideMute : shouldMutePlacementAudio(p, effective, options);
    const confPct = Math.round((p.confidence || 0) * 100);
    const driftTxt = p.driftMs ? ` | drift ${p.driftMs > 0 ? '+' : ''}${p.driftMs}ms` : '';
    const markerText = p.overrideMarkerLabel || `MaestroSync: ${p.effectiveStartSec.toFixed(3)}s | ${confPct}% | ${p.method}${driftTxt}`;
    const markerDur = frameDurationRational(tlFpsNum, tlFpsDen);

    const children = [];
    if (mute) {
      children.push('                                <adjust-volume amount="-96dB"/>');
    }
    if (!info.hasSplitAudio) {
      children.push(...buildAudioChannelSourcesXml(info.track, '                                '));
    }
    children.push(
      `                                <marker start="${startRat}" duration="${markerDur}" value="${escXml(markerText)}"/>`
    );

    const fmtAttr = clipHasVideo ? ` format="${info.fmtId}"` : '';
    const audioRoleAttr = !clipHasVideo ? ` audioRole="${escXml(p.overrideAudioRole || 'dialogue')}"` : '';
    clipNodes.push([
      `                            <asset-clip ref="${clipAssetId}" lane="${p.lane}" offset="${offsetRat}" name="${escXml(clipName)}" start="${startRat}" duration="${durRat}"${fmtAttr}${audioRoleAttr} tcFormat="NDF">`,
      ...children,
      '                            </asset-clip>'
    ].join('\n'));
  }

  return [
    `                        <gap name="Sync Base" offset="0s" start="0s" duration="${totalDurRat}">`,
    ...clipNodes,
    '                        </gap>'
  ].join('\n');
}
