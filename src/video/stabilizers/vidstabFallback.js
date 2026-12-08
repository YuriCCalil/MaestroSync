import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { escapeFilterPath, runFfmpegWithProgress } from './ffmpegProgress.js';

export async function renderVidstabFallback(track, outPath, preset, {
  evenW,
  evenH,
  hasAudio = false,
  startSec = 0,
  durationSec = 0,
  targetDurSec = 0,
  onLog = null,
  onProgress = null
}) {
  const trfPath = path.join(os.tmpdir(), `msync_trf_${track.id}_${Date.now()}.trf`);
  const trfEsc = escapeFilterPath(trfPath);
  const isSegment = startSec > 0 || durationSec > 0;
  let coarseSeek = 0;
  let fineSeek = 0;
  if (startSec > 0) {
    coarseSeek = Math.max(0, startSec - 4);
    fineSeek = Math.max(0, startSec - coarseSeek);
  }

  const trimFilter = [];
  if (isSegment && durationSec > 0) {
    const tArgs = [];
    if (fineSeek > 0) tArgs.push(`start=${fineSeek.toFixed(4)}`);
    tArgs.push(`duration=${durationSec.toFixed(4)}`);
    trimFilter.push(`trim=${tArgs.join(':')}`, 'setpts=PTS-STARTPTS');
  }

  try {
    const p1Args = ['-y', '-v', 'error', '-nostats', '-progress', 'pipe:2', '-hwaccel', 'cuda', '-noautorotate'];
    if (coarseSeek > 0) p1Args.push('-ss', coarseSeek.toFixed(4));
    p1Args.push(
      '-i', track.filePath,
      '-vf', [...trimFilter, `vidstabdetect=shakiness=${preset.shakiness}:accuracy=${preset.accuracy}:stepsize=32:mincontrast=0.35:result='${trfEsc}'`].join(','),
      '-an', '-sn', '-dn',
      '-f', 'null', '-'
    );
    await runFfmpegWithProgress(p1Args, {
      durationSec: targetDurSec,
      onProgress: (ev) => onProgress?.({ ...ev, pass: 1, ratio: ev.ratio * 0.4 })
    });

    const p2Args = ['-y', '-v', 'error', '-nostats', '-progress', 'pipe:2', '-hwaccel', 'cuda', '-noautorotate'];
    if (coarseSeek > 0) p2Args.push('-ss', coarseSeek.toFixed(4));
    p2Args.push('-i', track.filePath);

    const vTrans = `vidstabtransform=input='${trfEsc}':smoothing=${preset.smoothing}:optzoom=1:zoom=${preset.zoom}:interpol=bilinear`;
    const vfP2 = [...trimFilter, `scale=${evenW}:${evenH}:flags=bilinear`, vTrans].join(',');
    const fcParts = [`[0:v]${vfP2}[vout]`];
    if (isSegment && hasAudio && durationSec > 0) {
      const aArgs = [];
      if (fineSeek > 0) aArgs.push(`start=${fineSeek.toFixed(4)}`);
      aArgs.push(`duration=${durationSec.toFixed(4)}`);
      fcParts.push(`[0:a]atrim=${aArgs.join(':')},asetpts=PTS-STARTPTS[aout]`);
    }

    const commonTail = hasAudio
      ? (isSegment ? ['-map', '[aout]', '-c:a', 'aac', '-b:a', '192k'] : ['-map', '0:a?', '-c:a', 'copy'])
      : ['-an'];

    const gpuCodec = (evenW > 4096 || evenH > 4096) ? 'hevc_nvenc' : 'h264_nvenc';
    try {
      await runFfmpegWithProgress(
        [
          ...p2Args,
          '-filter_complex', fcParts.join(';'),
          '-map', '[vout]',
          ...commonTail,
          '-c:v', gpuCodec, '-preset', 'p2', '-rc', 'vbr', '-cq', '20', '-pix_fmt', 'yuv420p',
          '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart',
          outPath
        ],
        {
          durationSec: targetDurSec,
          onProgress: (ev) => onProgress?.({ ...ev, pass: 2, ratio: 0.4 + ev.ratio * 0.6 })
        }
      );
      return `vidstab+${gpuCodec}`;
    } catch (nvencErr) {
      if (onLog) await onLog(`vidstab ${gpuCodec} failed (${nvencErr?.message || nvencErr}); falling back to libx264`);
      await runFfmpegWithProgress(
        [
          ...p2Args,
          '-filter_complex', fcParts.join(';'),
          '-map', '[vout]',
          ...commonTail,
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-pix_fmt', 'yuv420p',
          '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart',
          outPath
        ],
        {
          durationSec: targetDurSec,
          onProgress: (ev) => onProgress?.({ ...ev, pass: 2, ratio: 0.4 + ev.ratio * 0.6 })
        }
      );
      return 'vidstab+libx264';
    }
  } finally {
    await fs.rm(trfPath, { force: true }).catch(() => {});
  }
}
