import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { runSyncPipeline, exportSyncToFcpxml } from '../src/sync/syncService.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

function writeWavFloat32(filePath, samples, sampleRate = 16000) {
  const numSamples = samples.length;
  const dataBytes = numSamples * 4;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM/IEEE chunk size
  buf.writeUInt16LE(3, 20);  // IEEE float
  buf.writeUInt16LE(1, 22);  // mono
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

/**
 * Generate expressive non-repeating music signal (varied chord sequence + beat transients + upper harmonics).
 */
function synthMusicSignal(durationSec, sr = 16000) {
  const n = Math.floor(durationSec * sr);
  const out = new Float32Array(n);
  const scale = [
    196.0, 220.0, 246.94, 261.63, 293.66, 329.63, 369.99, 392.0,
    440.0, 493.88, 523.25, 587.33, 659.25, 587.33, 493.88, 440.0,
    349.23, 392.0, 440.0, 523.25, 659.25, 783.99, 698.46, 587.33
  ];

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const step = Math.floor(t * 2); // distinct note every 0.5s
    const f = scale[(step * 5 + (step >> 2)) % scale.length];
    const f2 = f * (step % 3 === 0 ? 1.25 : 1.5);
    const f3 = f * 2.01;
    const env = 0.55 + 0.45 * Math.exp(-((t * 2) % 1) * 5.0);
    const kick = (t % 0.5) < 0.045 ? 0.45 * Math.sin(2 * Math.PI * (140 - 1500 * (t % 0.5)) * (t % 0.5)) : 0;
    const hat = ((t + 0.25) % 0.5) < 0.018 ? 0.18 * Math.sin(2 * Math.PI * 3400 * t) : 0;
    out[i] = env * (
      0.28 * Math.sin(2 * Math.PI * f * t) +
      0.20 * Math.sin(2 * Math.PI * f2 * t) +
      0.14 * Math.sin(2 * Math.PI * f3 * t)
    ) + kick + hat;
  }
  return out;
}

/**
 * Generate speech-like modulated formant syllable bursts (non-periodic across time).
 */
function synthSpeechSignal(durationSec, sr = 16000) {
  const n = Math.floor(durationSec * sr);
  const out = new Float32Array(n);
  let s = 9001;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    s = (s * 1664525 + 1013904223) >>> 0;
    const breath = ((s / 0xffffffff) * 2 - 1) * 0.05;

    // Irregular syllable cadence
    const syll = Math.floor(t * 3.2);
    const active = ((syll * 7 + 3) % 11) < 8 ? 1 : 0.05;
    const f0 = 125 + 45 * Math.sin(2 * Math.PI * 0.43 * t) + 18 * Math.sin(2 * Math.PI * 1.9 * t);
    const formant1 = 520 + 260 * Math.sin(2 * Math.PI * 2.3 * t + syll);
    const formant2 = 1650 + 550 * Math.cos(2 * Math.PI * 1.7 * t);

    const wave =
      0.28 * Math.sin(2 * Math.PI * f0 * t) +
      0.22 * Math.sin(2 * Math.PI * formant1 * t) +
      0.14 * Math.sin(2 * Math.PI * formant2 * t);
    out[i] = active * wave + breath;
  }
  return out;
}

async function runFfmpeg(args) {
  await execFileAsync('ffmpeg', ['-y', '-v', 'error', ...args], { maxBuffer: 8 * 1024 * 1024 });
}

test('Integration: Multi-cam + external mic continuous sync (< 15ms error)', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'msync_int1_'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

  const sr = 16000;
  const masterWav = path.join(tmpDir, 'master_src.wav');
  const mobileWav = path.join(tmpDir, 'mobile_src.wav');
  const micWav = path.join(tmpDir, 'mic_src.wav');

  // 22s master world timeline (music + speech mix)
  const music = synthMusicSignal(22, sr);
  const speech = synthSpeechSignal(22, sr);
  const world = new Float32Array(22 * sr);
  for (let i = 0; i < world.length; i++) {
    world[i] = Math.max(-0.95, Math.min(0.95, 0.55 * music[i] + 0.55 * speech[i]));
  }

  // Master cam starts at world t=2.0s (duration 18s -> world [2..20])
  const masterSamples = world.subarray(2 * sr, 20 * sr);
  // Mobile cam starts at world t=6.35s (duration 10s -> world [6.35..16.35]) -> +4.35s relative to Master
  const mobileSamples = world.subarray(Math.round(6.35 * sr), Math.round(16.35 * sr));
  // External mic starts at world t=0.50s (duration 18s -> world [0.5..18.5]) -> -1.50s relative to Master
  const micSamples = world.subarray(Math.round(0.5 * sr), Math.round(18.5 * sr));

  await writeWavFloat32(masterWav, masterSamples, sr);
  await writeWavFloat32(mobileWav, mobileSamples, sr);
  await writeWavFloat32(micWav, micSamples, sr);

  const masterMp4 = path.join(tmpDir, 'StaticCam_Master.mp4');
  const mobileMp4 = path.join(tmpDir, 'MobileCam_B.mp4');
  const micOutWav = path.join(tmpDir, 'Captured_Mic.wav');

  await runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=640x360:r=30:d=18',
    '-i', masterWav,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '48000', '-shortest', masterMp4
  ]);

  // Pass mobile audio through phone bandpass + slight room echo
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=0x0f172a:s=640x360:r=30:d=10',
    '-i', mobileWav,
    '-af', 'highpass=f=280,lowpass=f=3600,aecho=0.8:0.75:40:0.25',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '48000', '-shortest', mobileMp4
  ]);

  await runFfmpeg([
    '-i', micWav,
    '-ar', '48000', '-ac', '2', micOutWav
  ]);

  const outFcpxml = path.join(tmpDir, 'synced_stacked.fcpxml');
  const res = await runSyncPipeline(
    [masterMp4, mobileMp4, micOutWav],
    {
      timelineName: 'Test_MultiCam',
      mode: 'stacked',
      autoDetectReactSegments: false,
      outPath: outFcpxml
    }
  );

  assert.equal(res.unsynced.length, 0, `Unexpected unsynced clips: ${JSON.stringify(res.unsynced)}`);
  assert.equal(res.placements.length, 3);

  const pMic = res.placements.find((p) => p.fileName === 'Captured_Mic.wav');
  const pMaster = res.placements.find((p) => p.fileName === 'StaticCam_Master.mp4');
  const pMobile = res.placements.find((p) => p.fileName === 'MobileCam_B.mp4');

  // Relative to Mic (which starts earliest at world 0.50s):
  // Master starts at +1.50s, Mobile starts at +5.85s
  const masterRelErrMs = Math.abs((pMaster.timelineStartSec - pMic.timelineStartSec) - 1.50) * 1000;
  const mobileRelErrMs = Math.abs((pMobile.timelineStartSec - pMic.timelineStartSec) - 5.85) * 1000;

  assert.ok(masterRelErrMs < 15, `Master-to-Mic error ${masterRelErrMs.toFixed(2)}ms >= 15ms`);
  assert.ok(mobileRelErrMs < 15, `Mobile-to-Mic error ${mobileRelErrMs.toFixed(2)}ms >= 15ms`);

  const xml = await fs.readFile(outFcpxml, 'utf8');
  assert.ok(xml.includes('<fcpxml version="1.10">'));
  assert.ok(xml.includes('<media-rep kind="original-media"'));
  assert.ok(xml.includes('<adjust-volume amount="-96dB"/>'));
});

test('Integration: Transitive 3-track MST bridge (VoiceMic <-> RoomCam <-> ScreenSong, < 20ms)', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'msync_int2_'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

  const sr = 16000;
  // Ground truth world [0..22s]:
  // VoiceMic records speech [0..18s] (timeline start = 0.00s)
  // RoomCam records speech + (-14 dB) echoed music [1.00..21.00s] (timeline start = 1.00s)
  // ScreenSong records pure music [2.20..20.20s] (timeline start = 2.20s)
  const fullSpeech = synthSpeechSignal(22, sr);
  const fullMusic = synthMusicSignal(22, sr);

  const voiceOnly = fullSpeech.subarray(0, 18 * sr);
  const screenMusicOnly = fullMusic.subarray(Math.round(2.2 * sr), Math.round(20.2 * sr));

  const roomStart = 1 * sr;
  const roomLen = 20 * sr;
  const roomMix = new Float32Array(roomLen);
  const bleedGain = Math.pow(10, -14 / 20); // -14 dB song bleed into room mic
  for (let i = 0; i < roomLen; i++) {
    const worldIdx = roomStart + i;
    const speechPart = worldIdx < 18 * sr ? fullSpeech[worldIdx] : 0;
    const musicPart = (worldIdx >= 2.2 * sr && worldIdx < 20.2 * sr) ? fullMusic[worldIdx] * bleedGain : 0;
    roomMix[i] = Math.max(-0.95, Math.min(0.95, 0.7 * speechPart + musicPart));
  }

  const voiceWav = path.join(tmpDir, 'Voice_Mic.wav');
  const roomRawWav = path.join(tmpDir, 'room_raw.wav');
  const screenRawWav = path.join(tmpDir, 'screen_raw.wav');

  await writeWavFloat32(voiceWav, voiceOnly, sr);
  await writeWavFloat32(roomRawWav, roomMix, sr);
  await writeWavFloat32(screenRawWav, screenMusicOnly, sr);

  const roomMp4 = path.join(tmpDir, 'Room_StaticCam.mp4');
  const screenMp4 = path.join(tmpDir, 'Screen_Capture.mp4');

  await runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=0x18181b:s=640x360:r=30:d=20',
    '-i', roomRawWav,
    '-af', 'aecho=0.8:0.75:35:0.2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '48000', '-shortest', roomMp4
  ]);

  await runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=0x09090b:s=640x360:r=30:d=18',
    '-i', screenRawWav,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '48000', '-shortest', screenMp4
  ]);

  const res = await runSyncPipeline(
    [
      { filePath: voiceWav, role: 'audio' },
      { filePath: roomMp4, role: 'master' },
      { filePath: screenMp4, role: 'screen' }
    ],
    {
      timelineName: 'Test_TransitiveBridge',
      mode: 'multicam',
      autoDetectReactSegments: false,
      outPath: path.join(tmpDir, 'bridge_multicam.fcpxml')
    }
  );

  assert.equal(res.unsynced.length, 0, `Expected all 3 bridged, unsynced=${JSON.stringify(res.unsynced)}`);

  const pVoice = res.placements.find((p) => p.fileName === 'Voice_Mic.wav');
  const pRoom = res.placements.find((p) => p.fileName === 'Room_StaticCam.mp4');
  const pScreen = res.placements.find((p) => p.fileName === 'Screen_Capture.mp4');

  const roomErrMs = Math.abs((pRoom.timelineStartSec - pVoice.timelineStartSec) - 1.00) * 1000;
  const screenErrMs = Math.abs((pScreen.timelineStartSec - pVoice.timelineStartSec) - 2.20) * 1000;

  assert.ok(roomErrMs < 20, `RoomCam error ${roomErrMs.toFixed(2)}ms >= 20ms`);
  assert.ok(screenErrMs < 20, `ScreenSong transitive bridge error ${screenErrMs.toFixed(2)}ms >= 20ms`);

  const mcXml = await fs.readFile(res.fcpxmlPath, 'utf8');
  assert.ok(mcXml.includes('<multicam'));
  assert.ok(mcXml.includes('<mc-angle'));
  assert.ok(mcXml.includes('<mc-clip'));
});

test('Integration: React paused/resumed/rewound song detects all 3 segments (< 0.25s) and CLI works end-to-end', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'msync_int3_'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

  const sr = 16000;
  const songDur = 24;
  const sessionDur = 48;

  const song = synthMusicSignal(songDur, sr);
  const voice = synthSpeechSignal(sessionDur, sr);
  const session = new Float32Array(sessionDur * sr);

  // Voice talks softly throughout; louder during pause [11..19s]
  for (let i = 0; i < session.length; i++) {
    const t = i / sr;
    const isPause = t >= 11 && t < 19;
    session[i] = voice[i] * (isPause ? 0.85 : 0.22);
  }

  // Segment 1: song [0..7s] played at session [4..11s]
  for (let i = 0; i < 7 * sr; i++) {
    session[4 * sr + i] += song[i] * 0.75;
  }
  // Segment 2: song [7..15s] resumed at session [19..27s]
  for (let i = 0; i < 8 * sr; i++) {
    session[19 * sr + i] += song[7 * sr + i] * 0.75;
  }
  // Segment 3: song [4..10s] rewound & replayed at session [33..39s]
  for (let i = 0; i < 6 * sr; i++) {
    session[33 * sr + i] += song[4 * sr + i] * 0.75;
  }

  const songRaw = path.join(tmpDir, 'song_raw.wav');
  const sessionRaw = path.join(tmpDir, 'session_raw.wav');
  await writeWavFloat32(songRaw, song, sr);
  await writeWavFloat32(sessionRaw, session, sr);

  const songMp4 = path.join(tmpDir, 'Original_Song_ReactSource.mp4');
  const sessionMp4 = path.join(tmpDir, 'Maestro_Master_Session.mp4');

  await runFfmpeg([
    '-f', 'lavfi', '-i', `color=c=0x312e81:s=640x360:r=30:d=${songDur}`,
    '-i', songRaw,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '48000', '-shortest', songMp4
  ]);

  await runFfmpeg([
    '-f', 'lavfi', '-i', `color=c=0x18181b:s=640x360:r=30:d=${sessionDur}`,
    '-i', sessionRaw,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '48000', '-shortest', sessionMp4
  ]);

  // Run via CLI to verify CLI end-to-end execution
  const outFcpxml = path.join(tmpDir, 'react_cli.fcpxml');
  const outReport = path.join(tmpDir, 'react_report.json');
  await execFileAsync('node', [
    path.join(PROJECT_ROOT, 'src', 'cli', 'syncCli.js'),
    '--files', sessionMp4, songMp4,
    '--mode', 'stacked',
    '--react-segments', 'true',
    '--timeline-name', 'React_Test',
    '--out', outFcpxml,
    '--report', outReport
  ]);

  const report = JSON.parse(await fs.readFile(outReport, 'utf8'));
  const songSegs = report.placements
    .filter((p) => p.fileName === 'Original_Song_ReactSource.mp4')
    .sort((a, b) => a.timelineStartSec - b.timelineStartSec);

  assert.equal(songSegs.length, 3, `Expected 3 react segments, got ${songSegs.length}: ${JSON.stringify(songSegs)}`);

  const expected = [
    { tlStart: 4.0, srcIn: 0.0 },
    { tlStart: 19.0, srcIn: 7.0 },
    { tlStart: 33.0, srcIn: 4.0 }
  ];

  for (let i = 0; i < 3; i++) {
    const tlErr = Math.abs(songSegs[i].timelineStartSec - expected[i].tlStart);
    const inErr = Math.abs(songSegs[i].sourceInSec - expected[i].srcIn);
    assert.ok(tlErr < 0.25, `Seg ${i + 1} timelineStartSec=${songSegs[i].timelineStartSec}, expected ~${expected[i].tlStart}`);
    assert.ok(inErr < 0.45, `Seg ${i + 1} sourceInSec=${songSegs[i].sourceInSec}, expected ~${expected[i].srcIn}`);
  }
});

test('Integration: OBS black-video 2-track audio (NVIDIA Broadcast + Raw Mic) syncs audio-only (< 15ms)', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'msync_obs2_'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

  const sr = 16000;
  const fullSpeech = synthSpeechSignal(20, sr);
  const fullMusic = synthMusicSignal(20, sr);
  const world = new Float32Array(20 * sr);
  for (let i = 0; i < world.length; i++) {
    world[i] = Math.max(-0.95, Math.min(0.95, 0.65 * fullSpeech[i] + 0.35 * fullMusic[i]));
  }

  // Static cam covers world [0..16s]
  const camSamples = world.subarray(0, 16 * sr);

  // OBS file covers world [2.40..16.40s] (14s duration -> +2.40s relative to StaticCam)
  // Track 1 (NVIDIA Broadcast): heavily gated/silent on first 6s, then cleaned speech [6..14s]
  // Track 2 (Raw Mic): full continuous speech+room bleed [0..14s]
  const obsStart = Math.round(2.40 * sr);
  const obsLen = 14 * sr;
  const obsTrack1 = new Float32Array(obsLen);
  const obsTrack2 = new Float32Array(obsLen);
  for (let i = 0; i < obsLen; i++) {
    const tLocal = i / sr;
    const idx = obsStart + i;
    obsTrack1[i] = tLocal < 6 ? 0 : fullSpeech[idx] * 0.85;
    obsTrack2[i] = world[idx] * 0.85;
  }

  const camWav = path.join(tmpDir, 'cam.wav');
  const obs1Wav = path.join(tmpDir, 'obs_t1.wav');
  const obs2Wav = path.join(tmpDir, 'obs_t2.wav');
  await writeWavFloat32(camWav, camSamples, sr);
  await writeWavFloat32(obs1Wav, obsTrack1, sr);
  await writeWavFloat32(obs2Wav, obsTrack2, sr);

  const camMp4 = path.join(tmpDir, 'Static_Cam.mp4');
  const obsMp4 = path.join(tmpDir, 'OBS_Black_2Track.mp4');

  await runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=640x360:r=30:d=16',
    '-i', camWav,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '48000', '-shortest', camMp4
  ]);

  // Black video + 2 separate stereo AAC audio streams
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=60:d=14',
    '-i', obs1Wav,
    '-i', obs2Wav,
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ac', '2', '-ar', '48000', '-shortest', obsMp4
  ]);

  const outFcpxml = path.join(tmpDir, 'obs_2track.fcpxml');
  const extractDir = path.join(tmpDir, 'extracted');
  const res = await runSyncPipeline(
    [
      { filePath: camMp4, role: 'static' },
      { filePath: obsMp4, role: 'audio', syncAudioTrack: 'mix' }
    ],
    {
      timelineName: 'OBS_2Track_Test',
      mode: 'stacked',
      autoDetectReactSegments: false,
      outPath: outFcpxml,
      extractRootDir: extractDir
    }
  );

  assert.equal(res.unsynced.length, 0);
  const obsTrack = res.tracks.find((tr) => tr.fileName === 'OBS_Black_2Track.mp4');
  assert.equal(obsTrack.audioTrackCount, 2);
  assert.equal(obsTrack.audioStreams.length, 2);
  assert.equal(obsTrack.extractedAudioTracks.length, 2);
  for (const ext of obsTrack.extractedAudioTracks) {
    const st = await fs.stat(ext.filePath);
    assert.ok(st.size > 0, `Expected extracted track file ${ext.filePath}`);
  }

  const pCam = res.placements.find((p) => p.fileName === 'Static_Cam.mp4');
  const pObs = res.placements.find((p) => p.fileName === 'OBS_Black_2Track.mp4');
  assert.ok(pObs.lane < 0, `Expected OBS audio-only track on negative audio lane, got lane ${pObs.lane}`);
  assert.ok(pCam.lane > 0, `Expected Static Cam on positive video lane, got lane ${pCam.lane}`);

  const errMs = Math.abs((pObs.timelineStartSec - pCam.timelineStartSec) - 2.40) * 1000;
  assert.ok(errMs < 15, `OBS 2-track sync error ${errMs.toFixed(2)}ms >= 15ms`);

  const xml = await fs.readFile(outFcpxml, 'utf8');
  assert.ok(!xml.includes('name="OBS_Black_2Track.mp4"'), 'Should omit black-video container asset when split into separate audio tracks');
  assert.ok(xml.includes('[Track 1].m4a') && xml.includes('[Track 2].m4a'));
  assert.ok(xml.includes('lane="-1"') && xml.includes('lane="-2"'));

  // Re-export keeping ONLY Track 2 (index '1') without re-running sync
  obsTrack.exportAudioTrack = '1';
  const outOnly2 = path.join(tmpDir, 'obs_2track_only2.fcpxml');
  await exportSyncToFcpxml({
    timelineName: 'OBS_2Track_Only2',
    mode: 'stacked',
    tracks: res.tracks,
    placements: res.placements,
    anchorId: res.anchorId,
    totalDurationSec: res.totalDurationSec,
    options: { anchorId: res.anchorId, muteScratchAudio: true, extractRootDir: extractDir },
    outPath: outOnly2
  });
  const xmlOnly2 = await fs.readFile(outOnly2, 'utf8');
  assert.ok(!xmlOnly2.includes('[Track 1].m4a'), 'Track 1 should be omitted when Keep Only Track 2 is selected');
  assert.ok(xmlOnly2.includes('[Track 2].m4a'), 'Track 2 should be exported');
  assert.ok(xmlOnly2.includes('lane="-1"') && !xmlOnly2.includes('lane="-2"'));
});

test('Integration: OBS React Screen 4-track mixed mono/stereo (Screen + Raw Mic + NVIDIA + Aux) syncs (< 15ms)', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'msync_obs4_'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

  const sr = 16000;
  const fullSpeech = synthSpeechSignal(20, sr);
  const fullMusic = synthMusicSignal(20, sr);
  const world = new Float32Array(20 * sr);
  for (let i = 0; i < world.length; i++) {
    world[i] = Math.max(-0.95, Math.min(0.95, 0.55 * fullSpeech[i] + 0.45 * fullMusic[i]));
  }

  // Static cam covers world [0..16s]
  const camSamples = world.subarray(0, 16 * sr);

  // OBS React Screen capture covers world [1.75..15.75s] (14s duration -> +1.75s relative to Static Cam)
  // Track 1 (stereo): Desktop/Song audio
  // Track 2 (mono): Raw Mic audio
  // Track 3 (stereo): NVIDIA Broadcast Mic (gated silent first 5s)
  // Track 4 (stereo): Silent auxiliary track
  const obsStart = Math.round(1.75 * sr);
  const obsLen = 14 * sr;
  const obsDesktop = new Float32Array(obsLen);
  const obsRawMic = new Float32Array(obsLen);
  const obsNvidia = new Float32Array(obsLen);
  const obsAux = new Float32Array(obsLen);

  for (let i = 0; i < obsLen; i++) {
    const tLocal = i / sr;
    const idx = obsStart + i;
    obsDesktop[i] = fullMusic[idx] * 0.8;
    obsRawMic[i] = fullSpeech[idx] * 0.8;
    obsNvidia[i] = tLocal < 5 ? 0 : fullSpeech[idx] * 0.8;
    obsAux[i] = 0;
  }

  const camWav = path.join(tmpDir, 'cam.wav');
  const t1Wav = path.join(tmpDir, 'obs4_desktop.wav');
  const t2Wav = path.join(tmpDir, 'obs4_rawmic.wav');
  const t3Wav = path.join(tmpDir, 'obs4_nvidia.wav');
  const t4Wav = path.join(tmpDir, 'obs4_aux.wav');
  await Promise.all([
    writeWavFloat32(camWav, camSamples, sr),
    writeWavFloat32(t1Wav, obsDesktop, sr),
    writeWavFloat32(t2Wav, obsRawMic, sr),
    writeWavFloat32(t3Wav, obsNvidia, sr),
    writeWavFloat32(t4Wav, obsAux, sr)
  ]);

  const camMp4 = path.join(tmpDir, 'Static_Cam.mp4');
  const obsMp4 = path.join(tmpDir, 'OBS_React_4Tracks.mp4');

  await runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=0x1e293b:s=640x360:r=30:d=16',
    '-i', camWav,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-ar', '48000', '-shortest', camMp4
  ]);

  // 60fps OBS screen video + 4 mixed audio streams (2ch, 1ch, 2ch, 2ch => 7 total channels)
  await runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=0x0f172a:s=640x360:r=60:d=14',
    '-i', t1Wav, '-i', t2Wav, '-i', t3Wav, '-i', t4Wav,
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-map', '3:a:0', '-map', '4:a:0',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a:0', 'aac', '-ac:a:0', '2',
    '-c:a:1', 'aac', '-ac:a:1', '1',
    '-c:a:2', 'aac', '-ac:a:2', '2',
    '-c:a:3', 'aac', '-ac:a:3', '2',
    '-ar', '48000', '-shortest', obsMp4
  ]);

  // 1) Test Auto-Mix across all 4 mixed mono/stereo streams
  const outFcpxml = path.join(tmpDir, 'obs_4track.fcpxml');
  const extractDir = path.join(tmpDir, 'extracted');
  const resMix = await runSyncPipeline(
    [
      { filePath: camMp4, role: 'static' },
      { filePath: obsMp4, role: 'screen', syncAudioTrack: 'mix' }
    ],
    {
      timelineName: 'OBS_4Track_Test',
      mode: 'stacked',
      autoDetectReactSegments: false,
      outPath: outFcpxml,
      extractRootDir: extractDir
    }
  );

  assert.equal(resMix.unsynced.length, 0);
  const obsMeta = resMix.tracks.find((tr) => tr.fileName === 'OBS_React_4Tracks.mp4');
  assert.equal(obsMeta.audioTrackCount, 4);
  assert.equal(obsMeta.totalAudioChannels, 7);
  assert.equal(obsMeta.extractedAudioTracks.length, 4);
  assert.deepEqual(obsMeta.extractedAudioTracks.map((x) => x.channels), [2, 1, 2, 2]);
  for (const ext of obsMeta.extractedAudioTracks) {
    const st = await fs.stat(ext.filePath);
    assert.ok(st.size > 0, `Expected extracted track file ${ext.filePath}`);
  }

  const pCam = resMix.placements.find((p) => p.fileName === 'Static_Cam.mp4');
  const pObs = resMix.placements.find((p) => p.fileName === 'OBS_React_4Tracks.mp4');
  assert.ok(pObs.lane > 0, `Expected OBS screen recording on positive video lane, got lane ${pObs.lane}`);

  const errMixMs = Math.abs((pObs.timelineStartSec - pCam.timelineStartSec) - 1.75) * 1000;
  assert.ok(errMixMs < 15, `OBS 4-track mix sync error ${errMixMs.toFixed(2)}ms >= 15ms`);

  const xml = await fs.readFile(outFcpxml, 'utf8');
  assert.ok(
    xml.includes('name="OBS_React_4Tracks.mp4"') &&
    xml.includes('hasVideo="1" hasAudio="0"'),
    'Expected video-only main asset for split-audio screen recording'
  );
  assert.ok(xml.includes('[Track 1].m4a') && xml.includes('[Track 2].m4a') && xml.includes('[Track 3].m4a') && xml.includes('[Track 4].m4a'));
  assert.ok(xml.includes('lane="-1"') && xml.includes('lane="-2"') && xml.includes('lane="-3"') && xml.includes('lane="-4"'));

  // Re-export keeping ONLY Track 2 (index '1') without re-running sync -> video + Track 2 only
  obsMeta.exportAudioTrack = '1';
  const outScreenOnly2 = path.join(tmpDir, 'obs_4track_only2.fcpxml');
  await exportSyncToFcpxml({
    timelineName: 'OBS_4Track_Only2',
    mode: 'stacked',
    tracks: resMix.tracks,
    placements: resMix.placements,
    anchorId: resMix.anchorId,
    totalDurationSec: resMix.totalDurationSec,
    options: { anchorId: resMix.anchorId, muteScratchAudio: true, extractRootDir: extractDir },
    outPath: outScreenOnly2
  });
  const xmlScreenOnly2 = await fs.readFile(outScreenOnly2, 'utf8');
  assert.ok(xmlScreenOnly2.includes('name="OBS_React_4Tracks.mp4"') && xmlScreenOnly2.includes('hasVideo="1" hasAudio="0"'));
  assert.ok(xmlScreenOnly2.includes('[Track 2].m4a'));
  assert.ok(!xmlScreenOnly2.includes('[Track 1].m4a') && !xmlScreenOnly2.includes('[Track 3].m4a') && !xmlScreenOnly2.includes('[Track 4].m4a'));
  assert.ok(xmlScreenOnly2.includes('lane="-1"') && !xmlScreenOnly2.includes('lane="-2"'));

  // 2) Test explicit single-track selection (Track 2 = mono Raw Mic at index '1')
  const resSingle = await runSyncPipeline(
    [
      { filePath: camMp4, role: 'static' },
      { filePath: obsMp4, role: 'screen', syncAudioTrack: '1' }
    ],
    {
      timelineName: 'OBS_4Track_SingleTrack',
      mode: 'stacked',
      autoDetectReactSegments: false,
      outPath: path.join(tmpDir, 'obs_4track_single.fcpxml'),
      extractRootDir: extractDir
    }
  );
  assert.equal(resSingle.unsynced.length, 0);
  const pCamS = resSingle.placements.find((p) => p.fileName === 'Static_Cam.mp4');
  const pObsS = resSingle.placements.find((p) => p.fileName === 'OBS_React_4Tracks.mp4');
  const errSingleMs = Math.abs((pObsS.timelineStartSec - pCamS.timelineStartSec) - 1.75) * 1000;
  assert.ok(errSingleMs < 15, `OBS 4-track single-stream sync error ${errSingleMs.toFixed(2)}ms >= 15ms`);
});
