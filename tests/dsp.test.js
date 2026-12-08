import test from 'node:test';
import assert from 'node:assert/strict';

import { fft, gccPhat, bandpassFilter } from '../src/dsp/fft.js';
import { extractAudioFeatures } from '../src/dsp/features.js';
import { matchPair } from '../src/dsp/matcher.js';
import {
  normalizeStandardFps,
  reduceRational,
  secToRational,
  secToAudioRational,
  smpteToSeconds,
  pathToFileUrl
} from '../src/resolve/rationalTime.js';

test('FFT round-trip preserves signal within numerical precision', () => {
  const n = 256;
  const orig = new Float64Array(n);
  const re = new Float64Array(n);
  const im = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    orig[i] = Math.sin((2 * Math.PI * 7 * i) / n) + 0.5 * Math.cos((2 * Math.PI * 23 * i) / n);
    re[i] = orig[i];
  }

  fft(re, im, false);
  fft(re, im, true);

  let maxErr = 0;
  for (let i = 0; i < n; i++) {
    maxErr = Math.max(maxErr, Math.abs(re[i] - orig[i]));
  }
  assert.ok(maxErr < 1e-10, `Expected maxErr < 1e-10, got ${maxErr}`);
});

test('GCC-PHAT obeys sign convention t_ref = t_query + offset for positive and negative lags', () => {
  const sr = 16000;
  const refLen = 4096;
  const queryLen = 2048;

  // Deterministic broadband noise-like pulse train
  const base = new Float64Array(8192);
  let seed = 1337;
  for (let i = 0; i < base.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    base[i] = ((seed / 0xffffffff) * 2 - 1) * (0.2 + 0.8 * ((i % 97) < 12 ? 1 : 0));
  }

  // Case A: query starts at sample +650 of ref => ref[650] == query[0] => lag = +650
  const refA = base.subarray(0, refLen);
  const queryA = base.subarray(650, 650 + queryLen);
  const resA = gccPhat(refA, queryA, { floorFactor: 0.04 });
  assert.ok(Math.abs(resA.fractionalLag - 650) < 0.1, `Expected +650, got ${resA.fractionalLag}`);
  assert.ok(resA.psr > 15, `Expected high PSR, got ${resA.psr}`);

  // Case B: ref starts 420 samples AFTER query starts => ref[0] == query[420] => lag = -420
  const refB = base.subarray(420, 420 + refLen);
  const queryB = base.subarray(0, queryLen);
  const resB = gccPhat(refB, queryB, { floorFactor: 0.04 });
  assert.ok(Math.abs(resB.fractionalLag - (-420)) < 0.1, `Expected -420, got ${resB.fractionalLag}`);
  assert.ok(resB.psr > 15, `Expected high PSR, got ${resB.psr}`);

  // Bandpass filter smoke check
  const filtered = bandpassFilter(refA, sr, 200, 4500);
  assert.equal(filtered.length, refA.length);
});

test('Constellation landmarks + matcher align shifted music+speech signal accurately', () => {
  const sr = 16000;
  const durRef = 14;
  const ref = new Float32Array(durRef * sr);

  // Rich non-repeating multi-harmonic melody + rhythmic impulses across 14s
  const notes = [
    196, 220, 246.94, 261.63, 293.66, 329.63, 369.99, 392,
    440, 493.88, 523.25, 587.33, 659.25, 739.99, 783.99, 698.46,
    622.25, 554.37, 466.16, 415.30, 349.23, 311.13, 277.18, 233.08,
    207.65, 261.63, 329.63, 415.30
  ];
  for (let i = 0; i < ref.length; i++) {
    const t = i / sr;
    const note = Math.floor(t * 2); // chord changes every 0.5s
    const f0 = notes[note % notes.length];
    const beat = (t % 0.5) < 0.04 ? Math.sin(2 * Math.PI * 95 * t) * 0.6 : 0;
    const mel = 0.35 * Math.sin(2 * Math.PI * f0 * t) +
                0.22 * Math.sin(2 * Math.PI * f0 * 1.5 * t) +
                0.15 * Math.sin(2 * Math.PI * f0 * 2.02 * t);
    ref[i] = mel + beat;
  }

  // Query starts at t_ref = 3.625s, duration 8s, with slight noise
  const trueOffsetSec = 3.625;
  const qStart = Math.round(trueOffsetSec * sr);
  const query = new Float32Array(8 * sr);
  let s = 42;
  for (let i = 0; i < query.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const noise = ((s / 0xffffffff) * 2 - 1) * 0.03;
    query[i] = ref[qStart + i] * 0.8 + noise;
  }

  const refFeat = extractAudioFeatures(ref, sr);
  const queryFeat = extractAudioFeatures(query, sr);
  assert.ok(refFeat.landmarkCount > 50, 'Should extract landmarks');

  const match = matchPair(refFeat, queryFeat, ref, query, { detectSegments: false });
  const errMs = Math.abs(match.offsetSec - trueOffsetSec) * 1000;
  assert.ok(errMs < 5, `Expected offset error < 5ms, got ${errMs.toFixed(2)}ms (offset=${match.offsetSec})`);
  assert.ok(match.confidence > 0.6, `Expected confidence > 0.6, got ${match.confidence}`);
});

test('Rational time, SMPTE timecode, and Windows file URI encoding', () => {
  assert.equal(reduceRational(1001, 30000), '1001/30000s');
  assert.equal(reduceRational(60, 30), '2s');
  assert.equal(secToRational(2.0, 30000, 1001), '60060/30000s'.replace('60060/30000s', '1001/500s'));
  assert.equal(secToAudioRational(1.5, 48000), '3/2s');

  const tcSec = smpteToSeconds('01:00:00:15', 30, 1);
  assert.ok(Math.abs(tcSec - 3600.5) < 1e-6);

  const uri = pathToFileUrl('C:\\Shoots\\Maestro #1\\Café (Take 2).mp4');
  assert.equal(uri, 'file:///C:/Shoots/Maestro%20%231/Caf%C3%A9%20%28Take%202%29.mp4');

  assert.deepEqual(normalizeStandardFps(1888425000, 62952511), [30, 1]);
  assert.deepEqual(normalizeStandardFps(1919133763, 32033307), [60000, 1001]);
  assert.deepEqual(normalizeStandardFps(23976, 1000), [24000, 1001]);
});
