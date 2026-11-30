import { test } from "node:test";
import assert from "node:assert/strict";
import {
  generateSweep,
  fftConvolve,
  analyzeRecording,
  applyReference,
  findPeaks,
  roomModes,
  countConfirmations,
} from "../src/dsp.js";

const SR = 48000;
const PREROLL = 0.3;
const TAIL = 3.5;

function rng(seed) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647 - 0.5;
  };
}

// Synthetic small room: direct sound, a few early reflections (broad comb
// ripple, like a real room), and decaying modes at known frequencies.
function roomIR(modes, { reflections = true } = {}) {
  const n = Math.round(2.0 * SR);
  const h = new Float64Array(n);
  h[0] = 1;
  if (reflections) {
    for (const [ms, g] of [[3.1, 0.5], [6.7, -0.35], [9.4, 0.3], [14.2, 0.2], [21.5, -0.15]]) {
      h[Math.round((ms / 1000) * SR)] += g;
    }
  }
  for (const { f, amp, tau } of modes) {
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      h[i] += amp * Math.exp(-t / tau) * Math.sin(2 * Math.PI * f * t);
    }
  }
  return h;
}

// 4th-order high-pass (two biquads), imitates a small speaker's bass roll-off.
function highpass(x, fc) {
  let y = Float64Array.from(x);
  for (let pass = 0; pass < 2; pass++) {
    const w = (2 * Math.PI * fc) / SR;
    const al = Math.sin(w) / (2 * 0.707);
    const c = Math.cos(w);
    const b0 = (1 + c) / 2, b1 = -(1 + c), b2 = b0, a0 = 1 + al, a1 = -2 * c, a2 = 1 - al;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    const o = new Float64Array(y.length);
    for (let i = 0; i < y.length; i++) {
      const v = (b0 * y[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      x2 = x1; x1 = y[i]; y2 = y1; y1 = v; o[i] = v;
    }
    y = o;
  }
  return y;
}

function simulate(sweepInfo, ir, { latencySec = 0.2, noiseRms = 1e-4, speakerHp = 0, gain = 0.05 } = {}) {
  let played = Float64Array.from(sweepInfo.sweep, (v) => v * gain);
  if (speakerHp) played = highpass(played, speakerHp);
  const wet = fftConvolve(played, ir);
  const total = Math.round((PREROLL + sweepInfo.durationSec + TAIL) * SR);
  const offset = Math.round((PREROLL + latencySec) * SR);
  const rec = new Float32Array(total);
  const r = rng(42);
  for (let i = 0; i < total; i++) {
    const j = i - offset;
    rec[i] = (j >= 0 && j < wet.length ? wet[j] : 0) + noiseRms * r() * 3.46;
  }
  return rec;
}

const MODES = [
  { f: 43.0, amp: 0.0012, tau: 0.4 },
  { f: 57.0, amp: 0.0010, tau: 0.35 },
  { f: 86.0, amp: 0.0008, tau: 0.3 },
  { f: 143.0, amp: 0.0008, tau: 0.25 },
];

const sweepInfo = generateSweep({ f1: 12, f2: 2000, durationSec: 8, sampleRate: SR });

test("roomModes: axial modes of a 4 m room", () => {
  const modes = roomModes(4, 3, 2.5, 120);
  const axialL = modes.filter((m) => m.type === "axial" && m.n[1] === 0 && m.n[2] === 0);
  assert.ok(Math.abs(axialL[0].freq - 42.875) < 0.01);
  assert.ok(Math.abs(axialL[1].freq - 85.75) < 0.01);
});

test("finds known modes to within 1 Hz with a full-range speaker", () => {
  const rec = simulate(sweepInfo, roomIR(MODES));
  const a = analyzeRecording(rec, sweepInfo, { prerollSec: PREROLL, fmax: 300 });
  assert.ok(Math.abs(a.latencySec - 0.2) < 0.005, `latency ${a.latencySec}`);
  const { peaks } = findPeaks(a.freqs, a.db, { snrDb: a.snrDb });
  for (const m of MODES) {
    const hit = peaks.find((p) => Math.abs(p.freq - m.f) < 1);
    assert.ok(hit, `mode ${m.f} Hz not found; got ${peaks.map((p) => p.freq.toFixed(1)).join(", ")}`);
  }
  // No invented peaks: everything reported is one of the real modes.
  for (const p of peaks) {
    assert.ok(MODES.some((m) => Math.abs(p.freq - m.f) < 1.5), `false peak at ${p.freq.toFixed(1)} Hz`);
  }
});

test("decay estimate from bandwidth is in the right ballpark", () => {
  const rec = simulate(sweepInfo, roomIR(MODES));
  const a = analyzeRecording(rec, sweepInfo, { prerollSec: PREROLL, fmax: 300 });
  const { peaks } = findPeaks(a.freqs, a.db, { snrDb: a.snrDb });
  const p = peaks.find((x) => Math.abs(x.freq - 57) < 1);
  // tau 0.35 s -> T60 = 6.91 * tau ~= 2.4 s. A 1 s analysis window widens
  // the peak, so we only require the right order of magnitude.
  assert.ok(p.t60Sec > 0.6 && p.t60Sec < 4, `t60 ${p.t60Sec}`);
});

test("phone-like speaker: bass marked as low SNR, no fake peaks there", () => {
  const rec = simulate(sweepInfo, roomIR(MODES), { speakerHp: 400, noiseRms: 3e-4 });
  const a = analyzeRecording(rec, sweepInfo, { prerollSec: PREROLL, fmax: 300 });
  const at = (f) => a.snrDb[Math.round((f - a.freqs[0]) / a.df)];
  assert.ok(at(45) < 10, `SNR at 45 Hz should be poor, got ${at(45).toFixed(1)}`);
  const { peaks } = findPeaks(a.freqs, a.db, { snrDb: a.snrDb });
  for (const p of peaks) {
    assert.ok(at(p.freq) >= 10, `peak reported in unreliable band at ${p.freq.toFixed(1)} Hz`);
  }
});

test("speaker reference removes speaker's own resonance, keeps room modes", () => {
  // Speaker with a strong port/cabinet bump at 70 Hz (a peak that is NOT the room).
  const speakerBump = roomIR([{ f: 70, amp: 0.004, tau: 0.03 }], { reflections: false });
  const roomPlusSpeaker = fftConvolve(speakerBump, roomIR(MODES)).slice(0, 2 * SR);

  const refRec = simulate(sweepInfo, speakerBump, { noiseRms: 2e-5 });
  const ref = analyzeRecording(refRec, sweepInfo, { prerollSec: PREROLL, fmax: 300 });

  const rec = simulate(sweepInfo, roomPlusSpeaker);
  const a = analyzeRecording(rec, sweepInfo, { prerollSec: PREROLL, fmax: 300 });
  const roomOnly = applyReference(a.freqs, a.db, ref);
  const { peaks } = findPeaks(a.freqs, roomOnly, { snrDb: a.snrDb });
  for (const m of MODES) {
    assert.ok(peaks.some((p) => Math.abs(p.freq - m.f) < 1), `mode ${m.f} lost after reference`);
  }
  assert.ok(!peaks.some((p) => Math.abs(p.freq - 70) < 3), "speaker bump at 70 Hz reported as room mode");
});

test("countConfirmations across positions", () => {
  const lists = [[{ freq: 57.2 }, { freq: 120 }], [{ freq: 56.8 }], [{ freq: 90 }]];
  assert.equal(countConfirmations(57, lists), 2);
  assert.equal(countConfirmations(120, lists), 1);
});
