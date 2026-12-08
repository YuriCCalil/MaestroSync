import { secToAudioRational, secToRational } from './rationalTime.js';

export function buildMulticamXml({
  timelineName,
  mainFormatId,
  tlFpsNum,
  tlFpsDen,
  totalDurRat,
  maxEndSec,
  effective,
  assetInfoByTrackId,
  options,
  helpers
}) {
  const { escXml, isPlacementAudioOnly, shouldMutePlacementAudio, buildAudioChannelSourcesXml } = helpers;

  const angleGroups = new Map();
  for (const p of effective) {
    const isVid = !isPlacementAudioOnly(p);
    const key = isVid ? `v:${p.lane}` : `a:${p.lane}`;
    if (!angleGroups.has(key)) angleGroups.set(key, []);
    angleGroups.get(key).push(p);
  }

  const orderedGroups = [...angleGroups.entries()].sort((a, b) => {
    const aIsVid = a[0].startsWith('v:');
    const bIsVid = b[0].startsWith('v:');
    if (aIsVid !== bIsVid) return aIsVid ? -1 : 1;
    return Number(b[0].split(':')[1]) - Number(a[0].split(':')[1]);
  });

  const anglesXml = [];
  let primaryVideoAngleId = null;
  let staticVideoAngleId = null;
  let primaryAudioAngleId = null;
  const mobileCutIntervals = [];

  orderedGroups.forEach(([, items], idx) => {
    const angleId = `angle-${idx + 1}`;
    const sortedItems = [...items].sort((a, b) => a.effectiveStartSec - b.effectiveStartSec);
    const first = sortedItems[0];
    const angleName = first.overrideName || (first.totalSegments > 1 ? `${first.fileName} (React)` : first.fileName);

    if (!primaryVideoAngleId && !isPlacementAudioOnly(first)) primaryVideoAngleId = angleId;
    if (!isPlacementAudioOnly(first) && (first.isAnchor || first.role === 'master' || first.role === 'static')) {
      if (!staticVideoAngleId) staticVideoAngleId = angleId;
    }
    if (first.role === 'audio' && !primaryAudioAngleId) primaryAudioAngleId = angleId;
    if (first.isAnchor && !primaryAudioAngleId) primaryAudioAngleId = angleId;

    if (options.autoCutMobile !== false && !isPlacementAudioOnly(first)) {
      for (const p of sortedItems) {
        const info = assetInfoByTrackId.get(p.trackId);
        const segs = info?.track?.mobileCuts?.segments;
        if (Array.isArray(segs) && segs.length > 0) {
          for (const seg of segs) {
            if ((seg.userOverride ?? seg.status) !== 'keep') continue;
            const segIn = Math.max(p.sourceInSec, seg.startSec);
            const segOut = Math.min(p.sourceOutSec, seg.endSec);
            if (segOut - segIn < 0.05) continue;
            const tlStart = p.effectiveStartSec + (segIn - p.sourceInSec);
            mobileCutIntervals.push({ startSec: tlStart, endSec: tlStart + (segOut - segIn), angleId });
          }
        }
      }
    }

    const seqItems = [];
    let cursorSec = 0;
    let gapIdx = 1;

    for (const p of sortedItems) {
      const info = assetInfoByTrackId.get(p.trackId);
      if (!info) continue;

      const startSec = Math.max(cursorSec, p.effectiveStartSec);
      const gapDur = startSec - cursorSec;
      if (gapDur > 0.001) {
        const gapRat = secToRational(gapDur, tlFpsNum, tlFpsDen);
        seqItems.push(
          `                    <gap name="Gap ${gapIdx++}" offset="${secToRational(cursorSec, tlFpsNum, tlFpsDen)}" start="0s" duration="${gapRat}"/>`
        );
      }

      const clipHasVideo = p.overrideHasVideo !== undefined ? p.overrideHasVideo : info.assetHasVideo;
      const clipSampleRate = p.overrideSampleRate || info.track.sampleRate || 48000;
      const clipName = p.overrideName || p.fileName;

      const subSlices = [];
      const stabList = clipHasVideo && options.useStabilizedMobile !== false && Array.isArray(info.stabilizedSegmentAssets) && info.stabilizedSegmentAssets.length > 0
        ? [...info.stabilizedSegmentAssets].sort((a, b) => a.startSec - b.startSec)
        : null;

      if (stabList) {
        let srcCursor = p.sourceInSec;
        for (const sw of stabList) {
          if (sw.endSec <= srcCursor + 0.02 || sw.startSec >= p.sourceOutSec - 0.02) continue;
          if (sw.startSec > srcCursor + 0.02) {
            const subEnd = Math.min(sw.startSec, p.sourceOutSec);
            subSlices.push({
              assetId: p.overrideAssetId || info.assetId,
              tcStartSec: p.overrideAssetId && !clipHasVideo ? 0 : info.tcStartSec,
              tlStartSec: startSec + (srcCursor - p.sourceInSec),
              sourceInSec: srcCursor,
              durationSec: subEnd - srcCursor
            });
            srcCursor = subEnd;
          }
          const subEnd = Math.min(sw.endSec, p.sourceOutSec);
          if (subEnd - srcCursor >= 0.05) {
            subSlices.push({
              assetId: sw.assetId,
              tcStartSec: 0,
              tlStartSec: startSec + (srcCursor - p.sourceInSec),
              sourceInSec: Math.max(0, srcCursor - sw.startSec),
              durationSec: subEnd - srcCursor
            });
            srcCursor = subEnd;
          }
        }
        if (p.sourceOutSec - srcCursor >= 0.05) {
          subSlices.push({
            assetId: p.overrideAssetId || info.assetId,
            tcStartSec: p.overrideAssetId && !clipHasVideo ? 0 : info.tcStartSec,
            tlStartSec: startSec + (srcCursor - p.sourceInSec),
            sourceInSec: srcCursor,
            durationSec: p.sourceOutSec - srcCursor
          });
        }
      } else {
        subSlices.push({
          assetId: p.overrideAssetId || info.assetId,
          tcStartSec: p.overrideAssetId && !clipHasVideo ? 0 : info.tcStartSec,
          tlStartSec: startSec,
          sourceInSec: p.sourceInSec,
          durationSec: p.durationSec
        });
      }

      const mute = p.overrideMute !== undefined ? p.overrideMute : shouldMutePlacementAudio(p, effective, options);
      const fmtAttr = clipHasVideo ? ` format="${info.fmtId}"` : '';

      for (const sl of subSlices) {
        if (sl.durationSec < 0.05) continue;
        const sourceStartSec = sl.tcStartSec + sl.sourceInSec;
        const startRat = clipHasVideo
          ? secToRational(sourceStartSec, info.fNum, info.fDen)
          : secToAudioRational(sourceStartSec, clipSampleRate);
        const durRat = secToRational(sl.durationSec, tlFpsNum, tlFpsDen);
        const offsetRat = secToRational(sl.tlStartSec, tlFpsNum, tlFpsDen);

        const mcChildren = [];
        if (mute) mcChildren.push('                        <adjust-volume amount="-96dB"/>');
        if (!info.hasSplitAudio) mcChildren.push(...buildAudioChannelSourcesXml(info.track, '                        '));

        if (mcChildren.length > 0) {
          seqItems.push([
            `                    <asset-clip ref="${sl.assetId}" offset="${offsetRat}" name="${escXml(clipName)}" start="${startRat}" duration="${durRat}"${fmtAttr} tcFormat="NDF">`,
            ...mcChildren,
            '                    </asset-clip>'
          ].join('\n'));
        } else {
          seqItems.push(
            `                    <asset-clip ref="${sl.assetId}" offset="${offsetRat}" name="${escXml(clipName)}" start="${startRat}" duration="${durRat}"${fmtAttr} tcFormat="NDF"/>`
          );
        }
      }
      cursorSec = startSec + p.durationSec;
    }

    if (maxEndSec - cursorSec > 0.01) {
      seqItems.push(
        `                    <gap name="Tail Gap" offset="${secToRational(cursorSec, tlFpsNum, tlFpsDen)}" start="0s" duration="${secToRational(maxEndSec - cursorSec, tlFpsNum, tlFpsDen)}"/>`
      );
    }

    anglesXml.push([
      `                <mc-angle name="${escXml(angleName)}" angleID="${angleId}">`,
      ...seqItems,
      '                </mc-angle>'
    ].join('\n'));
  });

  if (!primaryVideoAngleId) primaryVideoAngleId = 'angle-1';
  if (!staticVideoAngleId) staticVideoAngleId = primaryVideoAngleId;
  if (!primaryAudioAngleId) primaryAudioAngleId = primaryVideoAngleId;

  const mediaResourceXml = [
    `        <media id="r_mc" name="${escXml(timelineName)} Multicam">`,
    `            <multicam format="${mainFormatId}" tcStart="0s" tcFormat="NDF">`,
    ...anglesXml,
    '            </multicam>',
    '        </media>'
  ].join('\n');

  let spineXml = '';
  if (mobileCutIntervals.length > 0 && staticVideoAngleId !== mobileCutIntervals[0].angleId) {
    mobileCutIntervals.sort((a, b) => a.startSec - b.startSec);
    const mergedCuts = [];
    for (const iv of mobileCutIntervals) {
      const prev = mergedCuts[mergedCuts.length - 1];
      if (prev && iv.startSec <= prev.endSec + 0.05) {
        prev.endSec = Math.max(prev.endSec, iv.endSec);
      } else {
        mergedCuts.push({ ...iv });
      }
    }

    const mcClips = [];
    let curSec = 0;
    const emitMcSlice = (startSec, endSec, videoAngleId) => {
      const dur = endSec - startSec;
      if (dur < 0.05) return;
      const offRat = secToRational(startSec, tlFpsNum, tlFpsDen);
      const durRat = secToRational(dur, tlFpsNum, tlFpsDen);
      mcClips.push([
        `                        <mc-clip ref="r_mc" offset="${offRat}" name="${escXml(timelineName)} Multicam" start="${offRat}" duration="${durRat}">`,
        `                            <mc-source angleID="${videoAngleId}" srcEnable="video"/>`,
        `                            <mc-source angleID="${primaryAudioAngleId}" srcEnable="audio"/>`,
        '                        </mc-clip>'
      ].join('\n'));
    };

    for (const iv of mergedCuts) {
      const s = Math.max(curSec, iv.startSec);
      const e = Math.min(maxEndSec, iv.endSec);
      if (s - curSec >= 0.05) emitMcSlice(curSec, s, staticVideoAngleId);
      if (e - s >= 0.05) {
        emitMcSlice(s, e, iv.angleId);
        curSec = e;
      }
    }
    if (maxEndSec - curSec >= 0.05) emitMcSlice(curSec, maxEndSec, staticVideoAngleId);
    spineXml = mcClips.join('\n');
  } else {
    spineXml = [
      `                        <mc-clip ref="r_mc" offset="0s" name="${escXml(timelineName)} Multicam" start="0s" duration="${totalDurRat}">`,
      `                            <mc-source angleID="${primaryVideoAngleId}" srcEnable="video"/>`,
      `                            <mc-source angleID="${primaryAudioAngleId}" srcEnable="audio"/>`,
      '                        </mc-clip>'
    ].join('\n');
  }

  return { mediaResourceXml, spineXml };
}
