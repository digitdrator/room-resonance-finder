// Room mode finder v2 — pure DSP, no DOM / Web Audio. Testable in Node.
//
// Pipeline:
//   exponential sine sweep (Farina) -> record -> deconvolve -> impulse response
//   -> long-window FFT (sub-Hz resolution) -> frequency response 20..fmax Hz
//   -> optional subtraction of the speaker's own near-field response
//   -> peaks that stand above a smoothed baseline and above the noise floor.
//
// This mirrors what a person does by ear (slide a tone, notice where it gets
// louder), but with ~0.2 Hz resolution and an explicit noise floor, so bands
// the speaker cannot reproduce are marked unreliable instead of producing
// fake "resonances".

// ---------- FFT ----------

export function fft(re, im) {
  const n = re.length;
  if (n & (n - 1)) throw new Error("fft: length must be a power of two");
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const vr = re[b] * cr - im[b] * ci;
        const vi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - vr;
        im[b] = im[a] - vi;
        re[a] += vr;
        im[a] += vi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

export function ifft(re, im) {
  const n = re.length;
  for (let i = 0; i < n; i++) im[i] = -im[i];
  fft(re, im);
  for (let i = 0; i < n; i++) {
    re[i] /= n;
    im[i] = -im[i] / n;
  }
}

export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

// ---------- Sweep ----------

// Exponential sine sweep.
// Short raised-cosine fades avoid clicks (a click is broadband and would
// smear the measurement); they only affect the very edges of the band.
export function generateSweep({ f1 = 12, f2 = 2000, durationSec = 8, sampleRate, fadeInSec = 0.15, fadeOutSec = 0.03 }) {
  const n = Math.round(durationSec * sampleRate);
  const T = durationSec;
  const R = Math.log(f2 / f1);
  const K = (2 * Math.PI * f1 * T) / R;

  const sweep = new Float32Array(n);
  const fin = Math.max(1, Math.round(fadeInSec * sampleRate));
  const fout = Math.max(1, Math.round(fadeOutSec * sampleRate));
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    let g = 1;
    if (i < fin) g = 0.5 - 0.5 * Math.cos((Math.PI * i) / fin);
    else if (i > n - fout) g = 0.5 - 0.5 * Math.cos((Math.PI * (n - i)) / fout);
    sweep[i] = g * Math.sin(K * (Math.exp((t * R) / T) - 1));
  }

  return { sweep, sampleRate, f1, f2, durationSec: T };
}

// Linear convolution via FFT (used by tests to simulate a room).
export function fftConvolve(a, b) {
  const outLen = a.length + b.length - 1;
  const n = nextPow2(outLen);
  const ar = new Float64Array(n);
  const ai = new Float64Array(n);
  const br = new Float64Array(n);
  const bi = new Float64Array(n);
  ar.set(a);
  br.set(b);
  fft(ar, ai);
  fft(br, bi);
  for (let i = 0; i < n; i++) {
    const r = ar[i] * br[i] - ai[i] * bi[i];
    ai[i] = ar[i] * bi[i] + ai[i] * br[i];
    ar[i] = r;
  }
  ifft(ar, ai);
  return ar.subarray(0, outLen);
}

// Regularized spectral division: IR = IFFT( REC * conj(S) / (|S|^2 + eps) ).
// Exact inside the sweep band (the classic time-reversed inverse filter is
// only approximately flat). The optional low-pass removes midrange/treble we
// don't analyze. Time layout matches the inverse-filter method: linear IR
// peak at (sweep length - 1) + delay, harmonic distortion products >1 s
// before it (so a short lead-in window never includes them).
export function deconvolve(recorded, sweepInfo, { lowpassHz = 0 } = {}) {
  const { sweep, sampleRate: sr, f1, f2 } = sweepInfo;
  const ns = sweep.length;
  const outLen = recorded.length + ns - 1;
  const n = nextPow2(outLen);
  const rr = new Float64Array(n);
  const ri = new Float64Array(n);
  const sr_ = new Float64Array(n);
  const si = new Float64Array(n);
  rr.set(recorded);
  sr_.set(sweep);
  fft(rr, ri);
  fft(sr_, si);

  const df = sr / n;
  // In-band power level, used to scale the regularization.
  let sum = 0;
  let cnt = 0;
  for (let k = Math.ceil((f1 * 2) / df); k <= Math.floor(f2 / 2 / df); k++) {
    sum += sr_[k] * sr_[k] + si[k] * si[k];
    cnt++;
  }
  const ref = cnt ? sum / cnt : 1;
  const lo = f1 * 1.5;
  const hi = f2 / 1.2;
  for (let k = 0; k <= n / 2; k++) {
    const f = k * df;
    const inBand = f >= lo && f <= hi;
    const eps = inBand ? ref * 1e-6 : ref * 1e2;
    let g = 1;
    if (lowpassHz > 0) {
      if (f >= 2 * lowpassHz) g = 0;
      else if (f > lowpassHz) g = 0.5 + 0.5 * Math.cos((Math.PI * (f - lowpassHz)) / lowpassHz);
    }
    const sRe = sr_[k];
    const sIm = si[k];
    const den = sRe * sRe + sIm * sIm + eps;
    // REC * conj(S) / den, times a linear-phase delay of (ns - 1) samples so
    // the IR lands where the inverse-filter method would put it.
    let re = ((rr[k] * sRe + ri[k] * sIm) / den) * g;
    let im = ((ri[k] * sRe - rr[k] * sIm) / den) * g;
    const ph = (-2 * Math.PI * k * (ns - 1)) / n;
    const c = Math.cos(ph);
    const s = Math.sin(ph);
    const re2 = re * c - im * s;
    im = re * s + im * c;
    re = re2;
    rr[k] = re;
    ri[k] = im;
    if (k > 0 && k < n / 2) {
      rr[n - k] = re;
      ri[n - k] = -im;
    }
  }
  ifft(rr, ri);
  return rr.subarray(0, outLen);
}

// ---------- Spectrum helpers ----------

// Window: half-Hann fade-in over `preN` samples (so the peak sits at gain 1),
// flat, then half-Hann fade-out over the last `fadeFrac` of the segment.
function windowedSegment(src, start, length, preN, fadeFrac = 0.3) {
  const out = new Float64Array(length);
  const fadeN = Math.max(1, Math.round(length * fadeFrac));
  for (let i = 0; i < length; i++) {
    const idx = start + i;
    const v = idx >= 0 && idx < src.length ? src[idx] : 0;
    let g = 1;
    if (i < preN) g = 0.5 - 0.5 * Math.cos((Math.PI * i) / preN);
    else if (i > length - fadeN) g = 0.5 - 0.5 * Math.cos((Math.PI * (length - i)) / fadeN);
    out[i] = v * g;
  }
  return out;
}

// Power spectrum in dB for bins between fmin..fmax.
function spectrumDb(segment, sampleRate, nfft, fmin, fmax) {
  const re = new Float64Array(nfft);
  const im = new Float64Array(nfft);
  re.set(segment.subarray(0, Math.min(segment.length, nfft)));
  fft(re, im);
  const df = sampleRate / nfft;
  const i0 = Math.max(1, Math.ceil(fmin / df));
  const i1 = Math.min(nfft / 2 - 1, Math.floor(fmax / df));
  const count = i1 - i0 + 1;
  const freqs = new Float64Array(count);
  const db = new Float64Array(count);
  for (let k = 0; k < count; k++) {
    const i = i0 + k;
    freqs[k] = i * df;
    db[k] = 10 * Math.log10(re[i] * re[i] + im[i] * im[i] + 1e-30);
  }
  return { freqs, db, df };
}

// Fractional-octave smoothing on a uniform frequency grid.
// domain "power": average linear power (standard); "db": average dB values.
export function smoothOctave(freqs, values, fraction, domain = "power") {
  const n = values.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  const f0 = freqs[0];
  const df = n > 1 ? freqs[1] - freqs[0] : 1;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const v = domain === "power" ? Math.pow(10, values[i] / 10) : values[i];
    prefix[i + 1] = prefix[i] + v;
  }
  const half = Math.pow(2, fraction / 2);
  for (let i = 0; i < n; i++) {
    const f = freqs[i];
    let lo = Math.round((f / half - f0) / df);
    let hi = Math.round((f * half - f0) / df);
    lo = Math.max(0, Math.min(i, lo));
    hi = Math.min(n - 1, Math.max(i, hi));
    const mean = (prefix[hi + 1] - prefix[lo]) / (hi - lo + 1);
    out[i] = domain === "power" ? 10 * Math.log10(mean + 1e-30) : mean;
  }
  return out;
}

// Baseline that ignores narrow peaks: smooth, clip the curve to just above
// the smooth, smooth again. Peaks no longer drag the baseline up much.
export function robustBaseline(freqs, db, fraction = 0.5) {
  let base = smoothOctave(freqs, db, fraction, "db");
  for (let pass = 0; pass < 2; pass++) {
    const clipped = new Float64Array(db.length);
    for (let i = 0; i < db.length; i++) clipped[i] = Math.min(db[i], base[i] + 1);
    base = smoothOctave(freqs, clipped, fraction, "db");
  }
  return base;
}

export function interpolateOnto(srcFreqs, srcValues, dstFreqs) {
  const out = new Float64Array(dstFreqs.length);
  let j = 0;
  for (let i = 0; i < dstFreqs.length; i++) {
    const f = dstFreqs[i];
    while (j < srcFreqs.length - 2 && srcFreqs[j + 1] < f) j++;
    const fa = srcFreqs[j];
    const fb = srcFreqs[Math.min(j + 1, srcFreqs.length - 1)];
    const t = fb > fa ? Math.min(1, Math.max(0, (f - fa) / (fb - fa))) : 0;
    out[i] = srcValues[j] + t * (srcValues[Math.min(j + 1, srcValues.length - 1)] - srcValues[j]);
  }
  return out;
}

// ---------- Measurement analysis ----------

// recorded: mic samples. Playback started `prerollSec` after recording began
// (plus unknown output latency, e.g. Bluetooth 0.1-0.5 s).
export function analyzeRecording(recorded, sweepInfo, opts = {}) {
  const {
    prerollSec = 0.3,
    maxLatencySec = 1.5,
    fmin = 15,
    fmax = 400,
    responseSec = 1.0,
    noiseOffsetSec = 1.5,
  } = opts;
  const sr = sweepInfo.sampleRate;
  const n = sweepInfo.sweep.length;

  const ir = deconvolve(recorded, sweepInfo, { lowpassHz: Math.max(2 * fmax, 300) });

  // Linear IR peak = (sweep length - 1) + total delay. Harmonic distortion
  // products land *earlier*, so search only from the scheduled start onward.
  const searchStart = Math.max(0, n - 1 + Math.round((prerollSec - 0.02) * sr));
  const searchEnd = Math.min(ir.length, n - 1 + Math.round((prerollSec + maxLatencySec) * sr));
  let peakIdx = searchStart;
  let peakAbs = 0;
  for (let i = searchStart; i < searchEnd; i++) {
    const a = Math.abs(ir[i]);
    if (a > peakAbs) {
      peakAbs = a;
      peakIdx = i;
    }
  }
  const latencySec = (peakIdx - (n - 1)) / sr - prerollSec;

  const L = Math.round(responseSec * sr) + Math.round(0.1 * sr);
  const preN = Math.round(0.1 * sr); // smooth 100 ms lead-in: harmonic IRs are >1 s earlier, so it only catches filter pre-ringing
  const nfft = nextPow2(L * 4); // zero padding -> fine frequency grid
  const respSeg = windowedSegment(ir, peakIdx - preN, L, preN);
  const resp = spectrumDb(respSeg, sr, nfft, fmin, fmax);

  // Noise floor: same-length window late in the IR, where the room has
  // stopped ringing. What's left there is deconvolved background noise.
  let noiseDb = null;
  const noiseStart = peakIdx + Math.round(noiseOffsetSec * sr);
  if (noiseStart + L <= ir.length) {
    const noiseSeg = windowedSegment(ir, noiseStart, L, preN);
    noiseDb = spectrumDb(noiseSeg, sr, nfft, fmin, fmax).db;
  }

  // Normalize so the median response level in band is 0 dB (absolute level
  // is meaningless without a calibrated mic).
  const sorted = Array.from(resp.db).sort((a, b) => a - b);
  const offset = sorted[Math.floor(sorted.length / 2)] || 0;
  for (let i = 0; i < resp.db.length; i++) resp.db[i] -= offset;
  if (noiseDb) for (let i = 0; i < noiseDb.length; i++) noiseDb[i] -= offset;

  let snrDb = null;
  if (noiseDb) {
    const s = smoothOctave(resp.freqs, resp.db, 1 / 6);
    const nz = smoothOctave(resp.freqs, noiseDb, 1 / 6);
    snrDb = new Float64Array(s.length);
    for (let i = 0; i < s.length; i++) snrDb[i] = s[i] - nz[i];
  }

  // Recording level diagnostics.
  let recPeak = 0;
  let clipped = 0;
  for (let i = 0; i < recorded.length; i++) {
    const a = Math.abs(recorded[i]);
    if (a > recPeak) recPeak = a;
    if (a >= 0.98) clipped++;
  }

  return {
    freqs: resp.freqs,
    db: resp.db,
    noiseDb,
    snrDb,
    df: resp.df,
    latencySec,
    irPeakAbs: peakAbs,
    recPeak,
    clippedSamples: clipped,
  };
}

// Room-only curve: measurement minus the speaker's own (near-field) response.
// The reference is smoothed so it removes the speaker's broad shape and port
// bump, but not any residual room detail captured in it.
export function applyReference(freqs, db, ref) {
  if (!ref) return Float64Array.from(db);
  const refOnGrid = interpolateOnto(ref.freqs, ref.db, freqs);
  const refSmooth = smoothOctave(freqs, refOnGrid, 1 / 6);
  const out = new Float64Array(db.length);
  for (let i = 0; i < db.length; i++) out[i] = db[i] - refSmooth[i];
  const sorted = Array.from(out).sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)] || 0;
  for (let i = 0; i < out.length; i++) out[i] -= med;
  return out;
}

// ---------- Peaks ----------

export function findPeaks(freqs, db, opts = {}) {
  const {
    snrDb = null,
    minProminenceDb = 5,
    minSnrDb = 10,
    maxPeaks = 10,
    fmin = 18,
    fmax = Infinity,
  } = opts;
  const n = db.length;
  if (n < 5) return { peaks: [], curve: Float64Array.from(db), baseline: Float64Array.from(db) };
  const df = freqs[1] - freqs[0];

  const curve = smoothOctave(freqs, db, 1 / 48);
  const baseline = robustBaseline(freqs, curve, 0.5);

  const span = Math.max(1, Math.round(1.0 / df)); // local max over +-1 Hz
  const raw = [];
  for (let i = span; i < n - span; i++) {
    const f = freqs[i];
    if (f < fmin || f > fmax) continue;
    const v = curve[i];
    let isMax = true;
    for (let k = 1; k <= span && isMax; k++) {
      if (curve[i - k] > v || curve[i + k] >= v) isMax = false;
    }
    if (!isMax) continue;
    const prominence = v - baseline[i];
    if (prominence < minProminenceDb) continue;
    const snr = snrDb ? snrDb[i] : null;
    if (snr !== null && snr < minSnrDb) continue;

    // Parabolic interpolation for sub-bin frequency.
    const a = curve[i - 1];
    const b = curve[i];
    const c = curve[i + 1];
    const denom = a - 2 * b + c;
    const shift = denom !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom)) : 0;
    const freq = f + shift * df;

    // -3 dB bandwidth -> Q and an estimated decay time.
    const target = v - 3;
    let l = i;
    while (l > 0 && curve[l] > target) l--;
    let r = i;
    while (r < n - 1 && curve[r] > target) r++;
    const fl = freqs[l] + ((target - curve[l]) / (curve[l + 1] - curve[l] || 1)) * df;
    const fr = freqs[r - 1] + ((curve[r - 1] - target) / (curve[r - 1] - curve[r] || 1)) * df;
    const bw = Math.max(df, fr - fl);
    raw.push({
      freq,
      prominenceDb: prominence,
      levelDb: v,
      snrDb: snr,
      bandwidthHz: bw,
      q: freq / bw,
      t60Sec: 2.2 / bw,
    });
  }

  raw.sort((p, q) => q.prominenceDb - p.prominenceDb);
  const peaks = [];
  for (const p of raw) {
    const tol = Math.max(1.5, 0.03 * p.freq);
    if (peaks.some((q) => Math.abs(q.freq - p.freq) < tol)) continue;
    peaks.push(p);
    if (peaks.length >= maxPeaks) break;
  }
  return { peaks, curve, baseline };
}

// ---------- Room geometry ----------

export function roomModes(lengthM, widthM, heightM, fmax = 300, c = 343) {
  const dims = [lengthM, widthM, heightM];
  if (dims.some((d) => !(d > 0))) return [];
  const maxN = dims.map((d) => Math.floor((2 * d * fmax) / c));
  const modes = [];
  for (let a = 0; a <= maxN[0]; a++) {
    for (let b = 0; b <= maxN[1]; b++) {
      for (let d = 0; d <= maxN[2]; d++) {
        if (a + b + d === 0) continue;
        const f = (c / 2) * Math.sqrt((a / dims[0]) ** 2 + (b / dims[1]) ** 2 + (d / dims[2]) ** 2);
        if (f > fmax) continue;
        const zeros = [a, b, d].filter((x) => x === 0).length;
        const type = zeros === 2 ? "axial" : zeros === 1 ? "tangential" : "oblique";
        modes.push({ freq: f, n: [a, b, d], type });
      }
    }
  }
  return modes.sort((x, y) => x.freq - y.freq);
}

export function nearestMode(freq, modes) {
  let best = null;
  for (const m of modes) {
    const d = Math.abs(m.freq - freq);
    if (!best || d < best.dist) best = { mode: m, dist: d };
  }
  if (!best) return null;
  return best.dist <= Math.max(2, 0.04 * freq) ? best : null;
}

// How many measurement positions show a peak at (about) this frequency.
// A real room mode keeps its frequency across positions; only its level
// changes. A one-off peak is more likely noise or a position artifact.
export function countConfirmations(freq, peakLists) {
  const tol = Math.max(1.5, 0.025 * freq);
  let count = 0;
  for (const list of peakLists) {
    if (list.some((p) => Math.abs(p.freq - freq) <= tol)) count++;
  }
  return count;
}
