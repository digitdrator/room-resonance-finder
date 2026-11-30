import { test } from "node:test";
import assert from "node:assert/strict";
import { noteFreq, freqToNote, mergePeaks, findSeries, tuneToRoom } from "../src/music.js";

const pk = (freq, prominenceDb = 8, bandwidthHz = 3) => ({ freq, prominenceDb, bandwidthHz });

test("note names and frequencies", () => {
  assert.ok(Math.abs(noteFreq(9, 4) - 440) < 1e-9);
  assert.ok(Math.abs(noteFreq(9, 1) - 55) < 1e-9);
  assert.equal(freqToNote(55).name, "A1");
  const n = freqToNote(57);
  assert.equal(n.name, "A#1");
  assert.ok(n.cents < 0);
});

test("mergePeaks clusters the same mode across positions", () => {
  const merged = mergePeaks([[pk(57.2), pk(120)], [pk(56.8, 10)], [pk(90)]]);
  const m57 = merged.find((m) => Math.abs(m.freq - 57) < 1);
  assert.equal(m57.count, 2);
  assert.equal(merged.length, 3);
});

test("findSeries infers an unreachable first mode from its overtones", () => {
  // Speaker can't go below ~60 Hz; 4 m wall pair gives 42.9, 85.8, 128.6, 171.5.
  const peaks = [pk(85.8), pk(128.6, 6), pk(171.5, 5), pk(68.6, 7)];
  const series = findSeries(peaks, { reliableFromHz: 60 });
  const s = series[0];
  assert.ok(Math.abs(s.f0 - 42.9) < 0.5, `f0 ${s.f0}`);
  assert.ok(Math.abs(s.distanceM - 4) < 0.05);
  assert.equal(s.missingBelow.length, 1);
  // Half of it (21.4 Hz) would also "fit" every second member — must not win.
  assert.ok(!series.some((x) => Math.abs(x.f0 - 21.45) < 0.5 && x.score >= s.score));
});

test("tuneToRoom finds the shift that puts A on a 57 Hz mode", () => {
  // Track in A (A1 = 55 Hz). Room modes at 57.0 and 85.5 (= E2 shifted the same way).
  const peaks = [pk(57.0, 10, 2.5), pk(85.5, 8, 3)];
  const { current, options } = tuneToRoom(peaks, 55, { rangeCents: 100 });
  const best = options[0];
  const expected = 1200 * Math.log2(57 / 55); // ~ +61.8 cents
  assert.ok(Math.abs(best.cents - expected) < 6, `best ${best.cents} vs ${expected}`);
  assert.ok(best.total > current.total * 1.5);
  assert.ok(best.matches.some((m) => Math.abs(m.peak.freq - 57) < 0.1 && m.target.n === 1));
});
