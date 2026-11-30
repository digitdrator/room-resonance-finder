// Web Audio I/O: mic selection, live level, sweep playback + synchronized
// recording, test tone. No analysis here.

let ctx = null;
let stream = null;
let source = null;
let analyser = null;
let workletReady = false;
let toneOsc = null;
let toneGain = null;

export function getContext() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  return ctx;
}

export async function listInputs() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === "audioinput");
}

// Bluetooth headsets/speakers with a built-in mic switch the whole link to
// "hands-free" mode when their mic is opened: 8-16 kHz mono, awful quality,
// and the speaker output degrades too. We always want the phone's own mic.
export function looksLikeBluetooth(label = "") {
  // Android's own mics show up as e.g. "Speakerphone" / "Headset earpiece",
  // so don't match the bare word "headset".
  return /bluetooth|hands-?free|\bbt\b|airpods|buds|sco\b/i.test(label);
}

export async function openMic(deviceId) {
  const c = getContext();
  if (c.state === "suspended") await c.resume();
  closeMic();
  stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 1,
    },
  });
  source = c.createMediaStreamSource(stream);
  analyser = c.createAnalyser();
  analyser.fftSize = 2048;
  source.connect(analyser);
  if (!workletReady) {
    await c.audioWorklet.addModule(new URL("./capture-worklet.js", import.meta.url));
    workletReady = true;
  }
  const track = stream.getAudioTracks()[0];
  return { label: track.label, settings: track.getSettings() };
}

export function closeMic() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  if (source) source.disconnect();
  stream = null;
  source = null;
  analyser = null;
}

export function micOpen() {
  return !!source;
}

const levelBuf = new Float32Array(2048);
export function inputLevelDb() {
  if (!analyser) return -Infinity;
  analyser.getFloatTimeDomainData(levelBuf);
  let peak = 0;
  for (let i = 0; i < levelBuf.length; i++) peak = Math.max(peak, Math.abs(levelBuf[i]));
  return 20 * Math.log10(peak + 1e-9);
}

// Plays `samples` once and records the mic around it.
// Returns { recorded, prerollSec } where prerollSec is the exact time between
// the first recorded sample and the scheduled playback start (audio clock).
export async function playAndRecord(samples, { gain = 0.5, prerollSec = 0.4, tailSec = 3.6, onProgress } = {}) {
  if (!source) throw new Error("Микрофон не включён");
  const c = getContext();
  if (c.state === "suspended") await c.resume();
  stopTone();

  const chunks = [];
  let firstFrame = null;
  const node = new AudioWorkletNode(c, "rrf2-capture");
  node.port.onmessage = (e) => {
    if (firstFrame === null) firstFrame = e.data.frame;
    chunks.push(e.data.data);
  };
  const mute = c.createGain();
  mute.gain.value = 0;
  source.connect(node);
  node.connect(mute).connect(c.destination);
  node.port.postMessage("start");

  const buf = c.createBuffer(1, samples.length, c.sampleRate);
  buf.getChannelData(0).set(samples);
  const player = c.createBufferSource();
  player.buffer = buf;
  const g = c.createGain();
  g.gain.value = gain;
  player.connect(g).connect(c.destination);
  const startTime = c.currentTime + prerollSec;
  player.start(startTime);

  const totalSec = prerollSec + samples.length / c.sampleRate + tailSec;
  const t0 = performance.now();
  await new Promise((resolve) => {
    const tick = () => {
      const el = (performance.now() - t0) / 1000;
      if (onProgress) onProgress(Math.min(1, el / totalSec));
      if (el >= totalSec) resolve();
      else setTimeout(tick, 100);
    };
    tick();
  });

  node.port.postMessage("stop");
  try { player.stop(); } catch {}
  player.disconnect();
  g.disconnect();
  source.disconnect(node);
  node.disconnect();
  mute.disconnect();

  const len = chunks.reduce((s, ch) => s + ch.length, 0);
  const recorded = new Float32Array(len);
  let off = 0;
  for (const ch of chunks) {
    recorded.set(ch, off);
    off += ch.length;
  }
  if (firstFrame === null || len === 0) throw new Error("Запись пустая — микрофон не отдал звук");
  const actualPreroll = (Math.round(startTime * c.sampleRate) - firstFrame) / c.sampleRate;
  return { recorded, prerollSec: actualPreroll, sampleRate: c.sampleRate };
}

let toneRich = false;
let richWave = null;

// rich: note with harmonics 1..8 at 1/n amplitude (saw-like, band-limited),
// so its overtones can excite modes even when the fundamental can't.
export function playTone(freq, gain = 0.3, { rich = false } = {}) {
  const c = getContext();
  if (c.state === "suspended") c.resume();
  if (toneOsc && toneRich === rich) {
    toneOsc.frequency.setTargetAtTime(freq, c.currentTime, 0.02);
    return;
  }
  if (toneOsc) stopTone();
  toneOsc = c.createOscillator();
  toneRich = rich;
  if (rich) {
    if (!richWave) {
      const re = new Float32Array(9);
      const im = new Float32Array(9);
      for (let n = 1; n <= 8; n++) im[n] = 1 / n;
      richWave = c.createPeriodicWave(re, im);
    }
    toneOsc.setPeriodicWave(richWave);
  }
  toneOsc.frequency.value = freq;
  toneGain = c.createGain();
  toneGain.gain.value = 0;
  toneGain.gain.setTargetAtTime(gain, c.currentTime, 0.05);
  toneOsc.connect(toneGain).connect(c.destination);
  toneOsc.start();
}

export function stopTone() {
  if (!toneOsc) return;
  const c = getContext();
  const o = toneOsc;
  const g = toneGain;
  g.gain.setTargetAtTime(0, c.currentTime, 0.03);
  o.stop(c.currentTime + 0.2);
  setTimeout(() => { o.disconnect(); g.disconnect(); }, 300);
  toneOsc = null;
  toneGain = null;
}

export function toneFrequency() {
  return toneOsc ? toneOsc.frequency.value : null;
}
