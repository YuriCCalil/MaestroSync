import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { analyzeMobileVideo } from '../src/video/motionAnalyzer.js';
import { recommendMobileCuts } from '../src/video/cutRecommender.js';
import { extractAudioCues } from '../src/dsp/audioCues.js';
import { stabilizeMobileVideo } from '../src/video/stabilizer.js';
import { runSyncPipeline, exportSyncToFcpxml } from '../src/sync/syncService.js';

const execFileAsync = promisify(execFile);

async function runFfmpeg(args) {
  await execFileAsync('ffmpeg', ['-y', '-v', 'error', ...args], { maxBuffer: 8 * 1024 * 1024 });
}

function writeWavFloat32(filePath, samples, sampleRate = 16000) {
  const numSamples = samples.length;
  const dataBytes = numSamples * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    buf.writeFloatLE(Math.max(-1, Math.min(1, samples[i])), 44 + i * 4);
  }
  return fs.writeFile(filePath, buf);
}

function synthAudio(dur, sr = 16000) {
  const n = dur * sr;
  const out = new Float32Array(n);
  const notes = [220, 261.63, 293.66, 329.63, 392, 440, 493.88, 523.25, 587.33, 659.25, 523.25, 392];
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const step = Math.floor(t * 2);
    const f = notes[(step * 5 + (step >> 1)) % notes.length];
    const kick = (t % 0.5) < 0.04 ? 0.35 * Math.sin(2 * Math.PI * 110 * t) : 0;
    out[i] = 0.35 * Math.sin(2 * Math.PI * f * t) + 0.2 * Math.sin(2 * Math.PI * f * 1.5 * t) + kick;
  }
  return out;
}

test('Video Director: detects smooth pans, cuts long pauses, rejects floor shots, stabilizes, and exports Stacked + Multicam FCPXML', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'msync_vdir_'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

  const sr = 16000;
  const fullAudio = synthAudio(26, sr);
  const staticWav = path.join(tmpDir, 'static.wav');
  const mobileWav = path.join(tmpDir, 'mobile.wav');
  await writeWavFloat32(staticWav, fullAudio.subarray(0, 25 * sr), sr);
  await writeWavFloat32(mobileWav, fullAudio.subarray(1 * sr, 24 * sr), sr); // +1.0s offset, 23s duration

  const staticMp4 = path.join(tmpDir, 'Static_Cam.mp4');
  const seg1 = path.join(tmpDir, 'seg1_pan.mp4');
  const seg2 = path.join(tmpDir, 'seg2_pause.mp4');
  const seg3 = path.join(tmpDir, 'seg3_floor.mp4');
  const seg4 = path.join(tmpDir, 'seg4_pan2.mp4');
  const mobileSilent = path.join(tmpDir, 'mobile_silent.mp4');
  const mobileMp4 = path.join(tmpDir, 'Mobile_Cam.mp4');

  // Static cam (25s)
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=25',
    '-i', staticWav,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '48000', '-shortest', staticMp4
  ]);

  // Phase 1 (0..5s): Smooth horizontal pan over high-texture testsrc2
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=s=1280x480:r=30:d=5',
    '-vf', "crop=640:360:x='t*50':y=60",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', seg1
  ]);

  // Phase 2 (5..13s): 8s completely static pause (loop single frame)
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=1',
    '-vf', 'trim=end_frame=1,loop=loop=239:size=1:start=0',
    '-t', '8', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', seg2
  ]);

  // Phase 3 (13..18s): 5s uniform dark floor shot
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=0x161618:s=640x360:r=30:d=5',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', seg3
  ]);

  // Phase 4 (18..23s): 5s smooth horizontal pan back
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=s=1280x480:r=30:d=5',
    '-vf', "crop=640:360:x='300-t*50':y=60",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', seg4
  ]);

  const concatTxt = path.join(tmpDir, 'concat.txt');
  await fs.writeFile(concatTxt, [seg1, seg2, seg3, seg4].map((p) => `file '${p.replace(/\\/g, '/')}'`).join('\n'), 'utf8');
  await runFfmpeg(['-f', 'concat', '-safe', '0', '-i', concatTxt, '-c', 'copy', mobileSilent]);
  await runFfmpeg([
    '-i', mobileSilent, '-i', mobileWav,
    '-c:v', 'copy', '-c:a', 'aac', '-ar', '48000', '-shortest', mobileMp4
  ]);

  // 1. Direct motion analysis & cut recommendations
  const analysis = await analyzeMobileVideo(mobileMp4, { durationSec: 23, fps: 4 });
  assert.ok(analysis.frameCount >= 85, `Expected ~92 frames at 4fps, got ${analysis.frameCount}`);

  const cuts = recommendMobileCuts(analysis, { maxPauseSec: 4.0, minShotSec: 2.0, sensitivity: 'normal' });
  const kept = cuts.segments.filter((s) => s.status === 'keep');
  const skippedPause = cuts.segments.filter((s) => s.reason === 'paused_too_long');
  const skippedFloor = cuts.segments.filter((s) => s.reason === 'floor_or_uniform');

  assert.ok(kept.length >= 2, `Expected >=2 kept pan segments, got ${JSON.stringify(cuts.segments)}`);
  assert.ok(skippedPause.length >= 1, `Expected >=1 skipped long pause, got ${JSON.stringify(cuts.segments)}`);
  assert.ok(skippedFloor.length >= 1, `Expected >=1 skipped floor shot, got ${JSON.stringify(cuts.segments)}`);
  assert.ok(kept[0].startSec < 1.0 && kept[0].endSec >= 4.0, `Expected first pan ~0..5s, got ${JSON.stringify(kept[0])}`);
  assert.ok(kept[kept.length - 1].startSec >= 17.5 && kept[kept.length - 1].endSec >= 21.5, `Expected final pan ~18..23s, got ${JSON.stringify(kept[kept.length - 1])}`);

  // 2. Direct 2-pass stabilization + caching check
  const stabDir = path.join(tmpDir, 'stabilized');
  const stab1 = await stabilizeMobileVideo(
    { id: 'mob1', filePath: mobileMp4, fileName: 'Mobile_Cam.mp4', durationSec: 23, hasAudio: true },
    { preset: 'balanced', stabilizedRootDir: stabDir }
  );
  const stStat = await fs.stat(stab1.filePath);
  assert.ok(stStat.size > 10000, 'Stabilized mp4 should be non-empty');

  const stab2 = await stabilizeMobileVideo(
    { id: 'mob1', filePath: mobileMp4, fileName: 'Mobile_Cam.mp4', durationSec: 23, hasAudio: true },
    { preset: 'balanced', stabilizedRootDir: stabDir }
  );
  assert.equal(stab2.cached, true, 'Second stabilize call should hit disk cache');

  // 3. Full pipeline run with kept-cuts-only GPU stabilization + Smart Cut Director (Stacked + Multicam)
  const outStacked = path.join(tmpDir, 'director_stacked.fcpxml');
  const res = await runSyncPipeline(
    [
      { filePath: staticMp4, role: 'static' },
      { filePath: mobileMp4, role: 'mobile' }
    ],
    {
      timelineName: 'Director_Test',
      mode: 'stacked',
      autoDetectReactSegments: false,
      autoCutMobile: true,
      stabilizeMobile: true,
      stabilizeKeptOnly: true,
      stabilizePreset: 'balanced',
      stabilizedRootDir: stabDir,
      mobileDirector: { maxPauseSec: 4.0, minShotSec: 2.0, sensitivity: 'normal' },
      outPath: outStacked
    }
  );

  const mobTrack = res.tracks.find((tr) => tr.fileName === 'Mobile_Cam.mp4');
  assert.ok(Array.isArray(mobTrack.stabilizedSegments) && mobTrack.stabilizedSegments.length >= 2, 'Expected kept-only stabilizedSegments on mobile track');
  assert.ok(mobTrack.mobileCuts?.segments?.length >= 3, 'Expected director segments on mobile track');

  const stackedXml = await fs.readFile(outStacked, 'utf8');
  assert.ok(stackedXml.includes('Stab_balanced_seg'), 'Stacked FCPXML should reference stabilized kept segment files');
  assert.ok(stackedXml.includes('MaestroSync Keep:'), 'Stacked FCPXML should include Smart Director keep markers');

  // Re-export same sync as Multicam without re-syncing
  const outMc = path.join(tmpDir, 'director_multicam.fcpxml');
  await exportSyncToFcpxml({
    timelineName: 'Director_Multicam',
    mode: 'multicam',
    tracks: res.tracks,
    placements: res.placements,
    anchorId: res.anchorId,
    totalDurationSec: res.totalDurationSec,
    options: { anchorId: res.anchorId, muteScratchAudio: true, autoCutMobile: true, useStabilizedMobile: true },
    outPath: outMc
  });
  const mcXml = await fs.readFile(outMc, 'utf8');
  const mcClipCount = (mcXml.match(/<mc-clip /g) || []).length;
  assert.ok(mcClipCount >= 3, `Expected Multicam spine pre-cut into >=3 <mc-clip> switches, got ${mcClipCount}`);
  assert.ok(mcXml.includes('Stab_balanced_seg'), 'Multicam FCPXML should reference stabilized kept segment files');
});

test('Portrait phone clip (rotation flag): stays on GPU path, keeps native pixels + rotation flag, no autorotate', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'msync_rot_'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

  const flat = path.join(tmpDir, 'flat.mp4');
  const rotated = path.join(tmpDir, 'portrait_phone.mp4');
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=4',
    '-vf', "crop=640:360:x='320+20*sin(t*14)':y='180+12*cos(t*17)'",
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
    flat
  ]);
  // Same as a phone held upright: landscape pixels + "rotate -90" display flag
  await runFfmpeg(['-display_rotation:v:0', '-90', '-i', flat, '-c', 'copy', rotated]);

  const probeRot = async (file) => {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height,nb_frames:stream_side_data=rotation:format=duration', '-of', 'json', file
    ]);
    const info = JSON.parse(stdout);
    const st = info.streams[0];
    return {
      w: st.width,
      h: st.height,
      nbFrames: Number(st.nb_frames || 0),
      dur: Number(info.format?.duration || 0),
      rot: Number(st.side_data_list?.find((d) => d.rotation !== undefined)?.rotation || 0)
    };
  };
  assert.equal((await probeRot(rotated)).rot, -90, 'fixture should carry a -90 rotation flag');

  // Motion analysis still sees an upright 160x90 frame stream
  const analysis = await analyzeMobileVideo(rotated, { durationSec: 4, fps: 4 });
  assert.ok(analysis.frameCount >= 14, `Expected ~16 analysis frames, got ${analysis.frameCount}`);

  const stab = await stabilizeMobileVideo(
    { id: 'rot1', filePath: rotated, fileName: 'portrait_phone.mp4', durationSec: 4, width: 640, height: 360, fpsNum: 30, fpsDen: 1, hasAudio: false },
    { preset: 'balanced', stabilizedRootDir: path.join(tmpDir, 'stab') }
  );
  assert.match(stab.encoder, /^(gyroflow|opencl)\+/, `Expected GPU stabilizer path (no CPU fallback), got ${stab.encoder}`);
  const out = await probeRot(stab.filePath);
  if (stab.encoder.startsWith('gyroflow+')) {
    assert.equal(out.w, 360, 'Gyroflow outputs native upright portrait width');
    assert.equal(out.h, 640, 'Gyroflow outputs native upright portrait height');
  } else {
    assert.equal(out.w, 640, 'OpenCL output keeps native (pre-rotation) width');
    assert.equal(out.h, 360, 'OpenCL output keeps native (pre-rotation) height');
    assert.equal(out.rot, -90, 'OpenCL output must keep the phone rotation flag');
  }
  assert.ok(out.nbFrames >= 115 && out.nbFrames <= 125, `Expected ~120 frames (1:1, no 2x dup), got ${out.nbFrames}`);
  assert.ok(Math.abs(out.dur - 4.0) < 0.25, `Expected ~4.0s duration (no PTS stretch), got ${out.dur}s`);

  const leftovers = (await fs.readdir(path.dirname(stab.filePath))).filter((f) => f.includes('.partial'));
  assert.deepEqual(leftovers, [], 'No .partial files may remain after a successful render');
});

test('GPU OpenCL Stabilizer: significantly reduces synthetic high-frequency camera shake (verifying sign convention)', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'msync_shake_'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

  const shakyMp4 = path.join(tmpDir, 'shaky.mp4');
  // High-contrast static scene shaken sinusoidally +/-24 px horizontally & +/-16 px vertically at ~2.5 Hz
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=1',
    '-vf', "trim=end_frame=1,loop=loop=179:size=1:start=0,crop=640:360:x='320+24*sin(t*15)':y='180+16*cos(t*18)'",
    '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', shakyMp4
  ]);

  const rawMotion = await analyzeMobileVideo(shakyMp4, { durationSec: 6, fps: 10 });
  const rawMeanSpeed = rawMotion.frames.slice(2).reduce((a, b) => a + b.speed, 0) / Math.max(1, rawMotion.frames.length - 2);

  const stabDir = path.join(tmpDir, 'stab_out');
  const stab = await stabilizeMobileVideo(
    { id: 'shk', filePath: shakyMp4, fileName: 'shaky.mp4', durationSec: 6, width: 640, height: 360, fpsNum: 30, fpsDen: 1, hasAudio: false },
    { preset: 'cinematic', stabilizedRootDir: stabDir }
  );
  assert.ok(stab.filePath && stab.encoder, `Expected stabilized output & encoder name, got ${JSON.stringify(stab)}`);

  const stabMotion = await analyzeMobileVideo(stab.filePath, { durationSec: 6, fps: 10 });
  const stabMeanSpeed = stabMotion.frames.slice(2).reduce((a, b) => a + b.speed, 0) / Math.max(1, stabMotion.frames.length - 2);

  assert.ok(
    stabMeanSpeed < rawMeanSpeed * 0.55,
    `Expected stabilized shake speed (${stabMeanSpeed.toFixed(2)}) < 55% of raw shaky speed (${rawMeanSpeed.toFixed(2)}), encoder=${stab.encoder}`
  );
});

test('3-Signal Cut Director: detects handheld stationary hold despite stage motion and snaps cuts to musical phrase cues', () => {
  const sr = 16000;
  const pcm = new Float32Array(20 * sr);
  for (let i = 0; i < pcm.length; i++) {
    const t = i / sr;
    const inBreath = Math.abs(t - 6.2) < 0.22;
    const amp = inBreath ? 0.02 : (t >= 14.0 ? 0.65 : 0.35);
    pcm[i] = amp * Math.sin(2 * Math.PI * 330 * t);
  }
  const cues = extractAudioCues(pcm, sr, { hopSec: 0.1 });
  assert.ok(cues.cutCues.length >= 1, 'Expected musical phrase/beat cues');

  const frames = [];
  for (let i = 0; i < 80; i++) {
    const t = i / 4;
    const isPan = t < 6.0 || t >= 14.0;
    frames.push({
      t,
      dx: isPan ? 3.2 : (i % 2 === 0 ? 0.3 : -0.3),
      dy: 0.05,
      speed: isPan ? 3.2 : 0.35,
      jerk: 0.2,
      panCoherence: isPan ? 0.96 : 0.15,
      subjectScore: 0.78,
      mad: 8.0,
      meanLuma: 120,
      lumaStd: 48,
      sharpness: 24,
      gridColorSpread: 36,
      upperContrast: 50,
      lowerContrast: 44
    });
  }

  const cuts = recommendMobileCuts(
    { sampleRateHz: 4, durationSec: 20, stats: { p75Sharpness: 25 }, frames },
    { maxPauseSec: 4.0, minShotSec: 2.0, sensitivity: 'normal', audioCues: cues, snapWindowSec: 0.35 }
  );
  assert.ok(cuts.summary.pausedCount >= 1, `Expected handheld stationary hold to trigger paused_too_long despite mad=8.0, got ${JSON.stringify(cuts.summary)}`);
  assert.ok(cuts.summary.keptCount >= 2, `Expected >=2 kept pan shots, got ${JSON.stringify(cuts.segments)}`);
  assert.ok(cuts.segments.every((s) => typeof s.score === 'number' && s.score > 0), 'Every segment should carry a 0..100 quality score');
});

test('Semantic Subject Detector + Tenengrad Focus: rejects textured floor shots with 0 performers and out-of-focus blur', () => {
  const frames = [];
  const subjFrames = [];
  for (let i = 0; i < 80; i++) {
    const t = i / 4;
    const isFloorNoSubject = t >= 6.0 && t < 11.0;
    const isFocusBlur = t >= 14.0 && t < 17.0;
    frames.push({
      t,
      dx: 2.0,
      dy: 0.05,
      speed: 2.0,
      jerk: 0.15,
      panCoherence: 0.92,
      subjectScore: 0.7,
      mad: 6.0,
      meanLuma: 120,
      lumaStd: 46, // textured wood floor still has high lumaStd & gridColorSpread!
      sharpness: isFocusBlur ? 4.0 : 24.0,
      tenengrad: isFocusBlur ? 10.0 : 95.0,
      gridColorSpread: 34,
      upperContrast: 48,
      lowerContrast: 44
    });
    if (i % 2 === 0) {
      subjFrames.push({
        t,
        personCount: isFloorNoSubject ? 0 : 2,
        maxPersonConf: isFloorNoSubject ? 0 : 0.88,
        subjectAreaFrac: isFloorNoSubject ? 0 : 0.32,
        framingScore: isFloorNoSubject ? 0 : 0.85
      });
    }
  }
  const cuts = recommendMobileCuts(
    { sampleRateHz: 4, durationSec: 20, stats: { p75Sharpness: 24, p75Tenengrad: 95 }, frames },
    {
      maxPauseSec: 4.0,
      minShotSec: 2.0,
      sensitivity: 'normal',
      subjectAnalysis: { available: true, sampleRateHz: 2, frames: subjFrames }
    }
  );
  assert.ok(cuts.summary.noSubjectCount >= 1, `Expected textured floor shot with 0 performers to be rejected as no_subject, got ${JSON.stringify(cuts.summary)}`);
  assert.ok(cuts.segments.some((s) => s.reason === 'blur_or_whip'), 'Expected out-of-focus Tenengrad drop to be rejected as blur_or_whip');
  assert.ok(cuts.segments.every((s) => typeof s.usabilityScore === 'number' && s.usabilityScore >= 0 && s.usabilityScore <= 1), 'Expected 0..1 usabilityScore on all segments');
});
