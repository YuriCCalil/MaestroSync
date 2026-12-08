import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import crypto from 'node:crypto';

const execFileAsync = promisify(execFile);

export const SUPPORTED_EXTENSIONS = new Set([
  '.mp4', '.mov', '.mkv', '.avi', '.mxf', '.webm', '.m4v', '.mts', '.m2ts', '.ts',
  '.wav', '.mp3', '.aac', '.m4a', '.flac', '.ogg', '.opus', '.aif', '.aiff', '.wma'
]);

export function isSupportedMediaFile(filePath) {
  return SUPPORTED_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function parseFraction(str) {
  if (!str || typeof str !== 'string') return null;
  const parts = str.split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return { num, den, value: num / den };
    }
  }
  const v = Number(str);
  if (Number.isFinite(v) && v > 0) {
    return { num: Math.round(v * 1000), den: 1000, value: v };
  }
  return null;
}

export function guessRole({ fileName, hasVideo, hasAudio, durationSec, isShortestOrReact }) {
  const lower = fileName.toLowerCase();
  if (!hasVideo && hasAudio) return 'audio';
  if (/(screen|obs|desktop|capture|display|pc|comp|browser)/.test(lower)) return 'screen';
  if (/(song|music|track|original|react[_ -]?src|source|mv|youtube)/.test(lower)) return 'react-source';
  if (/(mobile|phone|iphone|android|pixel|galaxy|cam2|cam_b|bcam)/.test(lower)) return 'mobile';
  if (/(master|main|static|studio|a[-_]?cam|cam1|cam_a)/.test(lower)) return 'master';
  if (isShortestOrReact && durationSec > 0 && durationSec < 45) return 'mobile';
  return hasVideo ? 'static' : 'audio';
}

export async function probeMedia(filePath) {
  const resolved = path.resolve(filePath);
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', resolved],
    { maxBuffer: 8 * 1024 * 1024 }
  );

  const info = JSON.parse(stdout || '{}');
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const format = info.format || {};

  const videoStream = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const audioStreamList = streams.filter((s) => s.codec_type === 'audio');
  const audioStream = audioStreamList[0];
  const tmcdStream = streams.find((s) => s.codec_type === 'data' && s.tags?.timecode);

  const audioStreams = audioStreamList.map((s, audioIndex) => ({
    index: s.index,
    audioIndex,
    channels: Number(s.channels) || 2,
    sampleRate: Number(s.sample_rate) || 48000,
    codec: s.codec_name || '',
    title: s.tags?.title || s.tags?.handler_name || `Track ${audioIndex + 1}`
  }));

  const totalAudioChannels = audioStreams.reduce((sum, s) => sum + s.channels, 0);

  const hasVideo = Boolean(videoStream);
  const hasAudio = audioStreams.length > 0;

  let durationSec = Number(format.duration);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    durationSec = Number(videoStream?.duration || audioStream?.duration || 0);
  }
  if (!Number.isFinite(durationSec)) durationSec = 0;

  let fpsNum = 30;
  let fpsDen = 1;
  let fps = 30;
  let isVfr = false;

  if (videoStream) {
    const rFps = parseFraction(videoStream.r_frame_rate);
    const avgFps = parseFraction(videoStream.avg_frame_rate);
    const chosen = (avgFps && avgFps.value > 1 && avgFps.value <= 240)
      ? avgFps
      : (rFps && rFps.value > 1 && rFps.value <= 240 ? rFps : null);
    if (chosen) {
      fpsNum = chosen.num;
      fpsDen = chosen.den;
      fps = chosen.value;
    }
    if (rFps && avgFps && rFps.value > 0 && avgFps.value > 0) {
      isVfr = Math.abs(rFps.value - avgFps.value) / rFps.value > 0.02;
    }
  }

  const timecode =
    videoStream?.tags?.timecode ||
    tmcdStream?.tags?.timecode ||
    format.tags?.timecode ||
    null;

  const fileName = path.basename(resolved);
  const id = crypto.createHash('sha1').update(resolved.toLowerCase()).digest('hex').slice(0, 12);

  return {
    id,
    filePath: resolved,
    fileName,
    hasVideo,
    hasAudio,
    durationSec,
    width: videoStream ? Number(videoStream.width) || 1920 : 0,
    height: videoStream ? Number(videoStream.height) || 1080 : 0,
    fpsNum,
    fpsDen,
    fps,
    isVfr,
    sampleRate: audioStream ? Number(audioStream.sample_rate) || 48000 : 48000,
    channels: audioStream ? Number(audioStream.channels) || 2 : 0,
    totalAudioChannels,
    audioTrackCount: audioStreams.length,
    audioStreams,
    syncAudioTrack: audioStreams.length > 1 ? 'mix' : '0',
    exportAudioTrack: 'all',
    timecode,
    rotation: videoStream ? readStreamRotation(videoStream) : 0,
    role: guessRole({ fileName, hasVideo, hasAudio, durationSec })
  };
}

/**
 * Phone display-matrix rotation in degrees (ffprobe convention: -90, 90, 180 or 0).
 * This is only playback metadata; the stored pixels stay in their recorded layout.
 */
export function readStreamRotation(videoStream) {
  const sd = (videoStream?.side_data_list || []).find((d) => d.rotation !== undefined);
  const raw = Number(sd?.rotation ?? videoStream?.tags?.rotate ?? 0);
  if (!Number.isFinite(raw)) return 0;
  let r = Math.round(raw / 90) * 90;
  r = ((r % 360) + 360) % 360; // 0, 90, 180, 270
  return r === 270 ? -90 : r;
}

export async function probeVideoRotation(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream_side_data=rotation:stream_tags=rotate', '-of', 'json', filePath],
      { maxBuffer: 1024 * 1024 }
    );
    return readStreamRotation(JSON.parse(stdout || '{}').streams?.[0]);
  } catch {
    return 0;
  }
}

/**
 * Filters that turn already-downscaled frames upright, matching FFmpeg's autorotate,
 * so we can run with -noautorotate and only rotate tiny analysis frames.
 */
export function uprightFilters(rotation) {
  if (rotation === -90) return ['transpose=clock'];
  if (rotation === 90) return ['transpose=cclock'];
  if (rotation === 180) return ['hflip', 'vflip'];
  return [];
}

export async function checkFfmpegAvailable() {
  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-version'], { timeout: 4000 });
    const firstLine = (stdout || '').split(/\r?\n/)[0] || '';
    return { ok: true, version: firstLine.trim() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
