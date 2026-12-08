import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readStreamRotation } from '../../media/ffprobe.js';
import { registerActiveProcess, unregisterActiveProcess } from '../../media/processRegistry.js';

const execFileAsync = promisify(execFile);

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function escapeFilterPath(p) {
  return path.resolve(p).replace(/\\/g, '/').replace(/:/g, '\\:');
}

export function parseProgressStats(state, line) {
  if (line.startsWith('fps=')) {
    const f = Number(line.slice(4));
    if (Number.isFinite(f) && f >= 0) state.fps = f;
  } else if (line.startsWith('speed=')) {
    const sp = line.slice(6).replace(/x$/i, '').trim();
    const s = Number(sp);
    if (Number.isFinite(s) && s >= 0) state.speed = s;
  }
}

export function formatRateTag(stats) {
  const parts = [];
  if (stats?.fps > 0) parts.push(`${Math.round(stats.fps)} fps`);
  if (stats?.speed > 0) parts.push(`${stats.speed.toFixed(stats.speed >= 2 ? 1 : 2)}x`);
  return parts.length > 0 ? ` (${parts.join(' · ')})` : '';
}

export function isProgressNoiseLine(trimmed) {
  return (
    trimmed.startsWith('frame=') ||
    trimmed.startsWith('fps=') ||
    trimmed.startsWith('stream_') ||
    trimmed.startsWith('bitrate=') ||
    trimmed.startsWith('total_size=') ||
    trimmed.startsWith('out_time_ms=') ||
    trimmed.startsWith('out_time=') ||
    trimmed.startsWith('dup_frames=') ||
    trimmed.startsWith('drop_frames=') ||
    trimmed.startsWith('speed=') ||
    trimmed.startsWith('progress=')
  );
}

export function runFfmpegWithProgress(args, { durationSec = 0, onProgress = null } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { windowsHide: true });
    registerActiveProcess(proc);

    const errorLines = [];
    const stats = { fps: 0, speed: 0 };
    let stderrBuf = '';
    let lastEmitMs = 0;

    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        parseProgressStats(stats, trimmed);
        if (trimmed.startsWith('out_time_us=')) {
          const us = Number(trimmed.slice(12));
          if (Number.isFinite(us) && us >= 0 && onProgress) {
            const now = Date.now();
            if (now - lastEmitMs >= 250) {
              lastEmitMs = now;
              const sec = us / 1e6;
              const ratio = durationSec > 0 ? Math.min(0.99, sec / durationSec) : 0;
              onProgress({ processedSec: sec, ratio, fps: stats.fps, speed: stats.speed });
            }
          }
        } else if (!isProgressNoiseLine(trimmed)) {
          errorLines.push(trimmed);
        }
      }
    });

    proc.on('error', (err) => {
      unregisterActiveProcess(proc);
      reject(new Error(`Failed to spawn ffmpeg: ${err.message}`));
    });

    proc.on('close', (code) => {
      unregisterActiveProcess(proc);
      if (code !== 0) {
        reject(new Error(`ffmpeg exited with code ${code}: ${errorLines.join(' | ')}`));
        return;
      }
      if (onProgress) onProgress({ processedSec: durationSec, ratio: 1.0, fps: stats.fps, speed: stats.speed });
      resolve();
    });
  });
}

export async function probeDecodedVideoDims(filePath, fallbackTrack = {}) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,r_frame_rate,avg_frame_rate:stream_side_data=rotation:stream_tags=rotate',
        '-of', 'json',
        filePath
      ],
      { maxBuffer: 2 * 1024 * 1024 }
    );
    const info = JSON.parse(stdout || '{}');
    const st = info.streams?.[0] || {};
    const w = Number(st.width) || fallbackTrack.width || 1920;
    const h = Number(st.height) || fallbackTrack.height || 1080;
    const rotation = readStreamRotation(st);
    const fpsStr = st.avg_frame_rate && st.avg_frame_rate !== '0/0' ? st.avg_frame_rate : st.r_frame_rate;
    let fps = 30;
    if (fpsStr && fpsStr.includes('/')) {
      const [n, d] = fpsStr.split('/').map(Number);
      if (n > 0 && d > 0) fps = n / d;
    }
    if ((!Number.isFinite(fps) || fps <= 1 || fps > 240) && fallbackTrack.fpsNum && fallbackTrack.fpsDen) {
      fps = fallbackTrack.fpsNum / fallbackTrack.fpsDen;
    }
    return { width: w, height: h, fps: clamp(fps, 1, 240), rotation };
  } catch {
    const w = fallbackTrack.width || 1920;
    const h = fallbackTrack.height || 1080;
    const fps = fallbackTrack.fpsNum && fallbackTrack.fpsDen ? fallbackTrack.fpsNum / fallbackTrack.fpsDen : 30;
    return { width: w, height: h, fps: clamp(fps, 1, 240), rotation: Number(fallbackTrack.rotation) || 0 };
  }
}
