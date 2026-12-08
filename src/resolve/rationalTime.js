import path from 'node:path';

export function gcd(a, b) {
  let x = Math.abs(Math.round(a));
  let y = Math.abs(Math.round(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

export function reduceRational(num, den) {
  const n = Math.round(num);
  const d = Math.round(den);
  if (n === 0) return '0s';
  const g = gcd(n, d);
  const rn = n / g;
  const rd = d / g;
  if (rd === 1) return `${rn}s`;
  return `${rn}/${rd}s`;
}

const STANDARD_FPS_RATES = [
  [24000, 1001],
  [24, 1],
  [25, 1],
  [30000, 1001],
  [30, 1],
  [48, 1],
  [50, 1],
  [60000, 1001],
  [60, 1],
  [120, 1]
];

/**
 * Snap VFR or arbitrary frame rates (e.g. 1888425000/62952511 or 1919133763/32033307)
 * to the nearest standard broadcast/cinema rational rate within 1.5%, or round integer fps.
 */
export function normalizeStandardFps(fpsNum = 30, fpsDen = 1) {
  const num = Number(fpsNum);
  const den = Number(fpsDen);
  if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) {
    return [30, 1];
  }
  const fps = num / den;
  let best = null;
  let bestRel = Infinity;
  for (const [sNum, sDen] of STANDARD_FPS_RATES) {
    const sFps = sNum / sDen;
    const rel = Math.abs(fps - sFps) / sFps;
    if (rel < bestRel) {
      bestRel = rel;
      best = [sNum, sDen];
    }
  }
  if (best && bestRel <= 0.015) {
    return best;
  }
  return [Math.max(1, Math.round(fps)), 1];
}

export function frameDurationRational(fpsNum = 30, fpsDen = 1) {
  return reduceRational(fpsDen, fpsNum);
}

/**
 * Snap seconds to nearest frame boundary at fpsNum/fpsDen and return reduced FCPXML rational string.
 */
export function secToRational(sec, fpsNum = 30, fpsDen = 1) {
  if (!Number.isFinite(sec) || sec <= 0) return '0s';
  const frames = Math.round((sec * fpsNum) / fpsDen);
  if (frames <= 0) return '0s';
  return reduceRational(frames * fpsDen, fpsNum);
}

export function secToAudioRational(sec, sampleRate = 48000) {
  if (!Number.isFinite(sec) || sec <= 0) return '0s';
  const samples = Math.round(sec * sampleRate);
  if (samples <= 0) return '0s';
  return reduceRational(samples, sampleRate);
}

/**
 * Parse SMPTE timecode "HH:MM:SS:FF" or drop-frame "HH:MM:SS;FF" into seconds.
 */
export function smpteToSeconds(tcStr, fpsNum = 30, fpsDen = 1) {
  if (!tcStr || typeof tcStr !== 'string') return 0;
  const match = tcStr.trim().match(/^(\d{2}):(\d{2}):(\d{2})([:;])(\d{2})$/);
  if (!match) return 0;

  const hh = Number(match[1]);
  const mm = Number(match[2]);
  const ss = Number(match[3]);
  const sep = match[4];
  const ff = Number(match[5]);

  const nominalFps = Math.round(fpsNum / fpsDen);
  if (nominalFps <= 0) return 0;

  const isDrop = sep === ';' && (nominalFps === 30 || nominalFps === 60);
  if (!isDrop) {
    const totalFrames = ((hh * 3600 + mm * 60 + ss) * nominalFps) + ff;
    return (totalFrames * fpsDen) / fpsNum;
  }

  const dropFrames = nominalFps === 60 ? 4 : 2;
  const totalMinutes = hh * 60 + mm;
  const rawFrames = ((hh * 3600 + mm * 60 + ss) * nominalFps) + ff;
  const dropped = dropFrames * (totalMinutes - Math.floor(totalMinutes / 10));
  const actualFrames = rawFrames - dropped;
  return (actualFrames * fpsDen) / fpsNum;
}

/**
 * Convert a local Windows or POSIX file path to a strict RFC 8089 file:/// URI
 * with proper percent-encoding for spaces, #, %, parentheses, and Unicode characters.
 */
export function pathToFileUrl(filePath) {
  const abs = path.resolve(filePath);
  const slashPath = abs.replace(/\\/g, '/');
  const parts = slashPath.split('/');
  const encodedParts = parts.map((seg, idx) => {
    // Preserve Windows drive letter like "C:"
    if (idx === 0 && /^[A-Za-z]:$/.test(seg)) {
      return seg;
    }
    return encodeURIComponent(seg).replace(/[!'()*]/g, (c) =>
      '%' + c.charCodeAt(0).toString(16).toUpperCase()
    );
  });
  const joined = encodedParts.join('/');
  return joined.startsWith('/') ? `file://${joined}` : `file:///${joined}`;
}
