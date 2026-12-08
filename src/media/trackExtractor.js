import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getExtractedDir } from '../resolve/stateBridge.js';
import { registerActiveProcess, unregisterActiveProcess } from './processRegistry.js';

function chooseCodecAndExt(codecName) {
  const codec = String(codecName || '').toLowerCase();
  if (codec === 'aac' || codec === 'alac' || codec === 'mp3') {
    return { ext: '.m4a', codecArg: 'copy' };
  }
  if (codec.startsWith('pcm_')) {
    return { ext: '.wav', codecArg: 'copy' };
  }
  return { ext: '.wav', codecArg: 'pcm_s24le' };
}

function buildTrackDisplayTitle(stream, idx) {
  const raw = String(stream?.title || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '')
    .trim();
  const isGeneric = !raw || /^(obs audio handler|soundhandler|audio handler|track \d+)$/i.test(raw);
  return isGeneric ? `Track ${idx + 1}` : `Track ${idx + 1} - ${raw}`;
}

function runFfmpegExtract(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { windowsHide: true });
    registerActiveProcess(proc);
    const errChunks = [];
    proc.stderr.on('data', (c) => errChunks.push(c.toString('utf8')));
    proc.on('error', (err) => {
      unregisterActiveProcess(proc);
      reject(new Error(`Failed to spawn ffmpeg track extractor: ${err.message}`));
    });
    proc.on('close', (code) => {
      unregisterActiveProcess(proc);
      if (code !== 0) {
        reject(new Error(`ffmpeg track extractor exited with code ${code}: ${errChunks.join('').trim()}`));
        return;
      }
      resolve();
    });
  });
}

/**
 * Losslessly demux every individual audio stream from a multi-track container into sidecar files
 * using atomic .partial staging so cancelled runs never poison the extracted audio cache.
 */
export async function extractMultiTrackAudioStreams(track, options = {}) {
  if (!track || !track.hasAudio || !Array.isArray(track.audioStreams) || track.audioStreams.length <= 1) {
    return [];
  }

  const stat = await fs.stat(track.filePath);
  const rootDir = options.extractRootDir || getExtractedDir();
  const cacheKey = `${track.id}_${stat.size}_${Math.round(stat.mtimeMs)}`;
  const targetDir = path.join(rootDir, cacheKey);
  await fs.mkdir(targetDir, { recursive: true });

  const baseName = path.basename(track.fileName, path.extname(track.fileName))
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .trim() || track.id;

  const plan = track.audioStreams.map((st, idx) => {
    const { ext, codecArg } = chooseCodecAndExt(st.codec);
    const label = buildTrackDisplayTitle(st, idx);
    const outFileName = `${baseName} [${label}]${ext}`;
    const outPath = path.join(targetDir, outFileName);
    const partialPath = path.join(targetDir, `${baseName} [${label}].partial${ext}`);
    return {
      audioIndex: idx,
      filePath: outPath,
      partialPath,
      fileName: outFileName,
      channels: Math.max(1, Number(st.channels) || 2),
      sampleRate: Number(st.sampleRate) || 48000,
      codec: st.codec || '',
      title: label,
      codecArg
    };
  });

  let allCached = true;
  for (const item of plan) {
    try {
      if ((await fs.stat(item.filePath)).size <= 0) { allCached = false; break; }
    } catch {
      allCached = false; break;
    }
  }
  if (allCached) {
    return plan.map(({ codecArg, partialPath, ...rest }) => rest);
  }

  const args = ['-y', '-v', 'error', '-i', track.filePath];
  for (const item of plan) {
    args.push('-vn', '-sn', '-dn', '-map', `0:a:${item.audioIndex}`, '-c:a', item.codecArg, item.partialPath);
  }

  try {
    await runFfmpegExtract(args);
    for (const item of plan) {
      await fs.rm(item.filePath, { force: true }).catch(() => {});
      await fs.rename(item.partialPath, item.filePath);
    }
  } finally {
    for (const item of plan) {
      await fs.rm(item.partialPath, { force: true }).catch(() => {});
    }
  }

  return plan.map(({ codecArg, partialPath, ...rest }) => rest);
}
