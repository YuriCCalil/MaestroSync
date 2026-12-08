import { spawn } from 'node:child_process';
import {
  registerActiveProcess,
  unregisterActiveProcess,
  killActiveProcesses
} from './processRegistry.js';

export const SYNC_SAMPLE_RATE = 16000;

export function killActiveDecoders() {
  killActiveProcesses();
}

/**
 * Decode audio from any media file directly to 16 kHz mono Float32 PCM in memory,
 * streaming FFmpeg out_time_us progress events and computing downsampled waveform peaks.
 */
export function decodeAudioPcm(filePath, {
  sampleRate = SYNC_SAMPLE_RATE,
  peakBins = 600,
  totalDurationSec = 0,
  audioStreamIndex = '0',
  audioTrackCount = 1,
  onProgress = null
} = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'error',
      '-nostats',
      '-progress', 'pipe:2',
      '-i', filePath,
      '-vn', '-sn', '-dn'
    ];

    if (audioStreamIndex === 'mix' && audioTrackCount > 1) {
      const prep = Array.from(
        { length: audioTrackCount },
        (_, idx) => `[0:a:${idx}]aformat=sample_rates=${sampleRate}:channel_layouts=mono[a${idx}]`
      );
      const inputs = Array.from({ length: audioTrackCount }, (_, idx) => `[a${idx}]`).join('');
      args.push(
        '-filter_complex',
        `${prep.join(';')};${inputs}amix=inputs=${audioTrackCount}:duration=longest:dropout_transition=0:normalize=0[aout]`,
        '-map', '[aout]'
      );
    } else {
      const idx = Math.max(0, Number.parseInt(String(audioStreamIndex ?? '0'), 10) || 0);
      args.push('-map', `0:a:${idx}`);
    }

    args.push(
      '-ac', '1',
      '-ar', String(sampleRate),
      '-f', 'f32le',
      'pipe:1'
    );

    const proc = spawn('ffmpeg', args, { windowsHide: true });
    registerActiveProcess(proc);

    const chunks = [];
    const errorLines = [];
    let stderrBuf = '';
    let lastEmitMs = 0;

    proc.stdout.on('data', (chunk) => chunks.push(chunk));
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith('out_time_us=')) {
          const us = Number(trimmed.slice(12));
          if (Number.isFinite(us) && us >= 0 && onProgress) {
            const now = Date.now();
            if (now - lastEmitMs >= 200) {
              lastEmitMs = now;
              const decodedSec = us / 1e6;
              const ratio = totalDurationSec > 0 ? Math.min(0.99, decodedSec / totalDurationSec) : 0;
              onProgress({ decodedSec, ratio });
            }
          }
        } else if (
          !trimmed.startsWith('frame=') &&
          !trimmed.startsWith('fps=') &&
          !trimmed.startsWith('stream_') &&
          !trimmed.startsWith('bitrate=') &&
          !trimmed.startsWith('total_size=') &&
          !trimmed.startsWith('out_time_ms=') &&
          !trimmed.startsWith('out_time=') &&
          !trimmed.startsWith('dup_frames=') &&
          !trimmed.startsWith('drop_frames=') &&
          !trimmed.startsWith('speed=') &&
          !trimmed.startsWith('progress=')
        ) {
          errorLines.push(trimmed);
        }
      }
    });

    proc.on('error', (err) => {
      unregisterActiveProcess(proc);
      reject(new Error(`Failed to spawn ffmpeg for "${filePath}": ${err.message}`));
    });

    proc.on('close', (code) => {
      unregisterActiveProcess(proc);
      if (code !== 0) {
        reject(new Error(`ffmpeg exited with code ${code} for "${filePath}": ${errorLines.join(' | ')}`));
        return;
      }

      if (onProgress && totalDurationSec > 0) {
        onProgress({ decodedSec: totalDurationSec, ratio: 1.0 });
      }

      const raw = Buffer.concat(chunks);
      const sampleCount = Math.floor(raw.byteLength / 4);
      if (sampleCount === 0) {
        resolve({
          sampleRate,
          pcm: new Float32Array(0),
          peaks: [],
          durationSec: 0
        });
        return;
      }

      // Safely convert concatenated Buffer into an aligned Float32Array.
      let pcm;
      if (raw.byteOffset % 4 === 0 && raw.byteLength === sampleCount * 4) {
        pcm = new Float32Array(raw.buffer, raw.byteOffset, sampleCount);
      } else {
        const ab = new ArrayBuffer(sampleCount * 4);
        const dst = new Uint8Array(ab);
        dst.set(new Uint8Array(raw.buffer, raw.byteOffset, sampleCount * 4));
        pcm = new Float32Array(ab);
      }

      const peaks = computeWaveformPeaks(pcm, peakBins);
      resolve({
        sampleRate,
        pcm,
        peaks,
        durationSec: sampleCount / sampleRate
      });
    });
  });
}

export function computeWaveformPeaks(pcm, numBins = 600) {
  const n = pcm.length;
  if (n === 0 || numBins <= 0) return [];
  const bins = Math.min(numBins, n);
  const peaks = new Array(bins);
  const step = n / bins;
  let globalMax = 1e-6;

  for (let b = 0; b < bins; b++) {
    const start = Math.floor(b * step);
    const end = Math.min(n, Math.floor((b + 1) * step));
    let maxAbs = 0;
    for (let i = start; i < end; i++) {
      const v = Math.abs(pcm[i]);
      if (v > maxAbs) maxAbs = v;
    }
    peaks[b] = maxAbs;
    if (maxAbs > globalMax) globalMax = maxAbs;
  }

  for (let b = 0; b < bins; b++) {
    peaks[b] = Number((peaks[b] / globalMax).toFixed(4));
  }
  return peaks;
}
