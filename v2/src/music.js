// Musical side of room modes: harmonic series of modes, note names, and
// "tune the track to the room" — find a small pitch/speed change that lands
// a track's tonic (and its overtones) on the room's resonances.
// Pure functions, no DOM.

export const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const C = 343;

export function noteFreq(pitchClass, octave, a4 = 440) {
  const midi = (octave + 1) * 12 + pitchClass;
  return a4 * Math.pow(2, (midi - 69) / 12);
}

export function freqToNote(f, a4 = 440) {
  const midiF = 69 + 12 * Math.log2(f / a4);
  const midi = Math.round(midiF);
  const cents = Math.round((midiF - midi) * 100);
  const name = NOTE_NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
  return { name, cents, midi };
}

export function formatNote(f, a4 = 440) {
  const { name, cents } = freqToNote(f, a4);
  if (cents === 0) return name;
  return `${name} ${cents > 0 ? "+" : "−"}${Math.abs(cents)}¢`;
}

const tolHz = (f) => Math.max(1.5, 0.025 * f);

// Merge peak lists from several positions into one list of room resonances.
// A mode keeps its frequency across positions, so peaks within tolerance are
// the same resonance; its strength is averaged over positions where it shows.
export function mergePeaks(peakLists) {
  const all = [];
  peakLists.forEach((list, pos) => list.forEach((p) => all.push({ ...p, pos })));
  all.sort((a, b) => a.freq - b.freq);
  const clusters = [];
  for (const p of all) {
    const c = clusters[clusters.length - 1];
    if (c && Math.abs(p.freq - c.freq) <= tolHz(c.freq) && !c.positions.has(p.pos)) {
      c.items.push(p);
      c.positions.add(p.pos);
      const w = c.items.reduce((s, x) => s + x.prominenceDb, 0);
      c.freq = c.items.reduce((s, x) => s + x.freq * x.prominenceDb, 0) / w;
    } else {
      clusters.push({ freq: p.freq, items: [p], positions: new Set([p.pos]) });
    }
  }
  return clusters
    .map((c) => ({
      freq: c.freq,
      prominenceDb: c.items.reduce((s, x) => s + x.prominenceDb, 0) / c.items.length,
      bandwidthHz: c.items.reduce((s, x) => s + x.bandwidthHz, 0) / c.items.length,
      count: c.items.length,
    }))
    .sort((a, b) => a.freq - b.freq);
}

// Look for harmonic series n*f0 among the peaks (one wall pair gives f0, 2f0,
// 3f0...). Lets us infer a first mode the speaker could not reproduce, e.g.
// peaks at 86/129/172 Hz -> f0 ~ 43 Hz, wall distance ~ 4 m.
// reliableFromHz: below it there's no data, so missing members there are not
// counted against a series.
export function findSeries(peaks, { reliableFromHz = 20, maxFreq = 220, f0Min = 15, f0Max = 130, minRatio = 0.66 } = {}) {
  const usable = peaks.filter((p) => p.freq <= maxFreq);
  if (usable.length < 2) return [];
  const top = Math.max(...usable.map((p) => p.freq));
  const found = [];
  for (let f0 = f0Min; f0 <= f0Max; f0 += 0.1) {
    const members = [];
    let expected = 0;
    let score = 0;
    for (let n = 1; n * f0 <= top + tolHz(top); n++) {
      const f = n * f0;
      const hit = usable.find((p) => Math.abs(p.freq - f) <= tolHz(f));
      if (hit) {
        members.push({ n, freq: hit.freq, prominenceDb: hit.prominenceDb });
        score += hit.prominenceDb;
        expected++;
      } else if (f >= reliableFromHz) {
        expected++;
        score -= 3;
      }
    }
    if (members.length < 2 || members.length / expected < minRatio || score <= 0) continue;
    // Refine f0 by least squares over members: f = n * f0.
    const num = members.reduce((s, m) => s + m.n * m.freq, 0);
    const den = members.reduce((s, m) => s + m.n * m.n, 0);
    found.push({ f0: num / den, members, score, ratio: members.length / expected });
  }
  // Keep the best f0 per neighbourhood; drop series that are just a
  // subharmonic of a stronger one with the same members.
  found.sort((a, b) => b.score - a.score);
  const out = [];
  for (const s of found) {
    if (out.some((o) => Math.abs(o.f0 - s.f0) / o.f0 < 0.05)) continue;
    const key = s.members.map((m) => m.freq.toFixed(1)).join(",");
    if (out.some((o) => o.members.map((m) => m.freq.toFixed(1)).join(",") === key)) continue;
    const missingBelow = [];
    for (let n = 1; n * s.f0 < reliableFromHz; n++) missingBelow.push(n * s.f0);
    out.push({ ...s, distanceM: C / (2 * s.f0), missingBelow });
    if (out.length >= 3) break;
  }
  return out;
}

// Frequencies a note "occupies": its fundamental in every octave plus the
// first overtones of each (overtone n weighted 1/sqrt(n)). Real instruments and
// synths have overtones, which is exactly how a note can make the room sing
// even when its fundamental is below a mode or the speaker can't play it.
function noteTargets(pitchHz, fmin, fmax, partials) {
  const targets = [];
  // Lowest octave of the note at or above 10 Hz: even a fundamental nobody can
  // hear or reproduce still puts its overtones into the measured range.
  let base = pitchHz;
  while (base / 2 >= 10) base /= 2;
  while (base < 10) base *= 2;
  for (let p = base; p <= fmax; p *= 2) {
    for (let n = 1; n <= partials; n++) {
      const f = p * n;
      if (f < fmin || f > fmax) continue;
      targets.push({ f, fundamental: p, n, w: 1 / Math.sqrt(n) });
    }
  }
  return targets;
}

function matchScore(peaks, targets) {
  let total = 0;
  const matches = [];
  for (const pk of peaks) {
    const hw = Math.max(0.6, pk.bandwidthHz / 2);
    let best = null;
    for (const t of targets) {
      const d = (t.f - pk.freq) / hw;
      const v = t.w * Math.exp(-d * d);
      if (!best || v > best.v) best = { v, t };
    }
    if (!best) continue;
    const contrib = best.v * pk.prominenceDb;
    total += contrib;
    if (best.v > 0.35) matches.push({ peak: pk, target: best.t, strength: best.v });
  }
  return { total, matches };
}

// Search pitch changes (in cents) that make the tonic line up with the room.
// Returns the current alignment and the best few shifts.
export function tuneToRoom(peaks, tonicHz, { rangeCents = 100, partials = 8, fmin = 18, fmax = 300 } = {}) {
  if (!peaks.length || !(tonicHz > 0)) return { current: null, options: [] };
  const evalAt = (cents) => {
    const ratio = Math.pow(2, cents / 1200);
    const res = matchScore(peaks, noteTargets(tonicHz * ratio, fmin, fmax, partials));
    return { cents, ratio, speedPct: (ratio - 1) * 100, ...res };
  };
  const scores = [];
  for (let c = -rangeCents; c <= rangeCents; c++) scores.push(evalAt(c));
  const current = scores[rangeCents];
  const maxTotal = Math.max(...scores.map((s) => s.total)) || 1;
  const localMax = scores.filter((s, i) => {
    const l = scores[i - 1];
    const r = scores[i + 1];
    return (!l || s.total >= l.total) && (!r || s.total > r.total) && s.total > 0.2 * maxTotal;
  });
  localMax.sort((a, b) => b.total - a.total);
  const options = [];
  for (const s of localMax) {
    if (options.some((o) => Math.abs(o.cents - s.cents) < 15)) continue;
    options.push({ ...s, relative: s.total / maxTotal });
    if (options.length >= 3) break;
  }
  return { current: { ...current, relative: current.total / maxTotal }, options };
}

export function partialName(n) {
  return (
    {
      1: "сама нота",
      2: "октава",
      3: "квинта через октаву",
      4: "2 октавы",
      5: "терция через 2 октавы",
      6: "квинта через 2 октавы",
    }[n] || `${n}-я гармоника`
  );
}
