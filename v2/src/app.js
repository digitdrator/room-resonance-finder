import * as audio from "./audio.js";
import {
  generateSweep,
  analyzeRecording,
  applyReference,
  findPeaks,
  roomModes,
  nearestMode,
  countConfirmations,
} from "./dsp.js";
import {
  NOTE_NAMES,
  noteFreq,
  formatNote,
  mergePeaks,
  findSeries,
  tuneToRoom,

} from "./music.js";

// ---------- constants ----------

const SWEEP = { f1: 12, f2: 2000, durationSec: 8 };
const PREROLL_SEC = 0.4;
const TAIL_SEC = 3.6; // room decay (1.5 s) + noise window (1.1 s) + Bluetooth latency margin
const SWEEP_GAIN = 0.5;
const ANALYSIS_FMIN = 15;
const ANALYSIS_FMAX = 1000;
const MIN_SNR_DB = 10;
const STORE_KEY = "rrf2.v1";
const COLORS = ["--c1", "--c2", "--c3", "--c4", "--c5", "--c6"];

// ---------- DOM ----------

const $ = (id) => document.getElementById(id);
const micSelect = $("mic-select");
const micWarning = $("mic-warning");
const micBtn = $("mic-btn");
const toneTestBtn = $("tone-test-btn");
const meterFill = $("meter-fill");
const micStatus = $("mic-status");
const refBtn = $("ref-btn");
const refClearBtn = $("ref-clear-btn");
const refStatus = $("ref-status");
const measureBtn = $("measure-btn");
const progressBox = document.querySelector(".progress");
const progressFill = $("progress-fill");
const measureStatus = $("measure-status");
const resultsCard = $("results");
const summaryEl = $("summary");
const chart = $("chart");
const peaksEl = $("peaks");
const positionsEl = $("positions");
const clearAllBtn = $("clear-all-btn");
const dimL = $("dim-l");
const dimW = $("dim-w");
const dimH = $("dim-h");
const modesSummary = $("modes-summary");
const toneBtn = $("tone-btn");
const toneSlider = $("tone-slider");
const toneFreqOut = $("tone-freq");

// ---------- state ----------

const state = {
  fmax: 300,
  ref: null, // { f0, df, db[] }
  measurements: [], // { id, name, color, time, f0, df, db[], snr[]|null, latencyMs }
  activeId: null,
  dims: { l: "", w: "", h: "" },
  track: { pc: 9, a4: 440, bpm: "", range: 100 },
  busy: false,
};
let sweepCache = null;
const analysisCache = new Map();

function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const s = JSON.parse(raw);
    Object.assign(state, {
      fmax: s.fmax || 300,
      ref: s.ref || null,
      measurements: Array.isArray(s.measurements) ? s.measurements : [],
      activeId: s.activeId ?? null,
      dims: s.dims || state.dims,
      track: { ...state.track, ...(s.track || {}) },
    });
  } catch {
    // storage unavailable or corrupt — start fresh
  }
}

function save() {
  try {
    const { fmax, ref, measurements, activeId, dims, track } = state;
    localStorage.setItem(STORE_KEY, JSON.stringify({ fmax, ref, measurements, activeId, dims, track }));
  } catch {
    // quota / private mode — results still work for this visit
  }
}

const round2 = (arr) => Array.from(arr, (v) => Math.round(v * 100) / 100);

// ---------- helpers ----------

const fmtHz = (f) => (f < 100 ? f.toFixed(1) : f.toFixed(0)) + " Гц";
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const nextFrame = () => new Promise((r) => setTimeout(r, 30));

function freqsOf(rec) {
  const out = new Float64Array(rec.db.length);
  for (let i = 0; i < out.length; i++) out[i] = rec.f0 + i * rec.df;
  return out;
}

function getSweep() {
  const sr = audio.getContext().sampleRate;
  if (!sweepCache || sweepCache.sampleRate !== sr) {
    sweepCache = generateSweep({ ...SWEEP, sampleRate: sr });
  }
  return sweepCache;
}

function refVersion() {
  return state.ref ? `${state.ref.f0}:${state.ref.db.length}:${state.ref.db[10]}` : "none";
}

// Room curve + peaks for one measurement, cached per reference/range.
function analyze(m) {
  const key = `${m.id}|${refVersion()}|${state.fmax}`;
  if (analysisCache.has(key)) return analysisCache.get(key);
  const freqs = freqsOf(m);
  const ref = state.ref ? { freqs: freqsOf(state.ref), db: state.ref.db } : null;
  const room = applyReference(freqs, m.db, ref);
  const snr = m.snr ? Float64Array.from(m.snr) : null;
  const { peaks, curve, baseline } = findPeaks(freqs, room, {
    snrDb: snr,
    minSnrDb: MIN_SNR_DB,
    fmin: 18,
    fmax: state.fmax,
    maxPeaks: 8,
  });
  const res = { freqs, room, curve, baseline, peaks, snr };
  analysisCache.set(key, res);
  return res;
}

function currentModes() {
  const l = parseFloat(state.dims.l);
  const w = parseFloat(state.dims.w);
  const h = parseFloat(state.dims.h);
  if (!(l > 0 && w > 0 && h > 0)) return [];
  return roomModes(l, w, h, state.fmax);
}

// ---------- microphone ----------

async function refreshMicList(selectedLabel) {
  try {
    const inputs = await audio.listInputs();
    const prev = micSelect.value;
    micSelect.innerHTML = '<option value="">По умолчанию</option>';
    for (const d of inputs) {
      if (!d.deviceId || d.deviceId === "default") continue;
      const o = document.createElement("option");
      o.value = d.deviceId;
      o.textContent = d.label || "Микрофон";
      if (selectedLabel && d.label === selectedLabel) o.selected = true;
      micSelect.appendChild(o);
    }
    if (!selectedLabel && prev) micSelect.value = prev;
  } catch {
    // enumerateDevices unsupported — keep default
  }
}

function showMicWarning(label) {
  if (audio.looksLikeBluetooth(label)) {
    micWarning.hidden = false;
    micWarning.textContent =
      `Сейчас выбран «${label}» — похоже на Bluetooth-микрофон. Это переключит колонку в режим гарнитуры (звук как в телефоне) и испортит замер. Выбери встроенный микрофон телефона в списке выше.`;
  } else {
    micWarning.hidden = true;
  }
}

async function enableMic() {
  micBtn.disabled = true;
  micStatus.textContent = "Запрашиваю доступ…";
  try {
    const { label, settings } = await audio.openMic(micSelect.value || undefined);
    const processing = [
      settings.echoCancellation && "эхоподавление",
      settings.noiseSuppression && "шумоподавление",
      settings.autoGainControl && "автогромкость",
    ].filter(Boolean);
    micStatus.textContent =
      `Микрофон: ${label || "встроенный"} · ${audio.getContext().sampleRate} Гц` +
      (processing.length ? ` · ⚠ браузер не отключил: ${processing.join(", ")}` : " · обработка звука отключена");
    await refreshMicList(label);
    showMicWarning(label);
    micBtn.textContent = "Микрофон включён";
    toneTestBtn.disabled = false;
    updateButtons();
    requestAnimationFrame(meterLoop);
  } catch (err) {
    micStatus.textContent = `Не удалось включить микрофон: ${err.message}`;
    micBtn.disabled = false;
  }
}

function meterLoop() {
  if (!audio.micOpen()) {
    meterFill.style.width = "0";
    return;
  }
  const db = audio.inputLevelDb();
  const pct = Math.max(0, Math.min(100, ((db + 60) / 60) * 100));
  meterFill.style.width = pct + "%";
  meterFill.classList.toggle("hot", db > -3);
  requestAnimationFrame(meterLoop);
}

micBtn.addEventListener("click", enableMic);
micSelect.addEventListener("change", () => {
  if (audio.micOpen()) enableMic();
});

let testToneOn = false;
toneTestBtn.addEventListener("click", () => {
  if (testToneOn) {
    audio.stopTone();
    testToneOn = false;
    toneTestBtn.textContent = "Тест-тон 100 Гц";
  } else {
    audio.playTone(100, SWEEP_GAIN);
    testToneOn = true;
    toneTestBtn.textContent = "Стоп";
    setToneUi(false);
  }
});

// ---------- measuring ----------

function updateButtons() {
  const ready = audio.micOpen() && !state.busy;
  measureBtn.disabled = !ready;
  refBtn.disabled = !ready;
  refClearBtn.hidden = !state.ref;
  refStatus.textContent = state.ref
    ? "Эталон записан — характер колонки вычитается из замеров."
    : "Эталона нет — кривая будет включать характер колонки.";
}

async function runMeasurement(kind) {
  if (state.busy) return;
  state.busy = true;
  updateButtons();
  audio.stopTone();
  testToneOn = false;
  toneTestBtn.textContent = "Тест-тон 100 Гц";
  setToneUi(false);
  const statusEl = kind === "ref" ? refStatus : measureStatus;
  progressBox.hidden = kind === "ref";
  progressFill.style.width = "0";

  try {
    const sweep = getSweep();
    statusEl.textContent = "Играет свип — не шуми и не трогай телефон…";
    const { recorded, prerollSec } = await audio.playAndRecord(sweep.sweep, {
      gain: SWEEP_GAIN,
      prerollSec: PREROLL_SEC,
      tailSec: TAIL_SEC,
      onProgress: (p) => {
        progressFill.style.width = `${(p * 100).toFixed(0)}%`;
        if (kind === "ref") statusEl.textContent = `Записываю эталон… ${(p * 100).toFixed(0)}%`;
      },
    });

    statusEl.textContent = "Считаю…";
    await nextFrame();
    const a = analyzeRecording(recorded, sweep, {
      prerollSec: Math.max(0, prerollSec),
      maxLatencySec: 1.5,
      fmin: ANALYSIS_FMIN,
      fmax: ANALYSIS_FMAX,
    });

    const notes = [];
    if (a.clippedSamples > 20) notes.push("⚠ перегруз микрофона — убавь громкость колонки");
    if (a.recPeak < 0.01) notes.push("⚠ очень тихо — прибавь громкость");
    if (!a.snrDb) notes.push("⚠ не хватило хвоста записи для оценки шума");
    const latencyMs = Math.round(a.latencySec * 1000);

    const record = {
      f0: a.freqs[0],
      df: a.df,
      db: round2(a.db),
      snr: a.snrDb ? round2(a.snrDb) : null,
      latencyMs,
    };

    if (kind === "ref") {
      state.ref = record;
      statusEl.textContent = "";
      notes.unshift(`Эталон записан (задержка звука ${latencyMs} мс).`);
      refStatus.textContent = notes.join(" ");
    } else {
      const n = state.measurements.length + 1;
      const used = new Set(state.measurements.map((m) => m.color));
      const color = COLORS.find((c) => !used.has(c)) || COLORS[n % COLORS.length];
      const m = { id: Date.now(), name: `Точка ${n}`, color, time: Date.now(), ...record };
      state.measurements.push(m);
      state.activeId = m.id;
      const reliableFrom = lowestReliableFreq(m);
      notes.unshift(`Готово. Задержка звука ${latencyMs} мс${latencyMs > 80 ? " (Bluetooth — это нормально)" : ""}.`);
      if (reliableFrom > 40) notes.push(`Ниже ~${Math.round(reliableFrom)} Гц сигнал тонет в шуме.`);
      statusEl.textContent = notes.join(" ");
    }
    save();
    render();
    if (kind !== "ref") resultsCard.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (err) {
    statusEl.textContent = `Ошибка: ${err.message}`;
  } finally {
    state.busy = false;
    progressBox.hidden = true;
    updateButtons();
    if (kind === "ref" && state.ref) {
      // keep the detailed status text set above
    }
  }
}

function lowestReliableFreq(m) {
  if (!m.snr) return ANALYSIS_FMIN;
  const run = Math.max(1, Math.round(3 / m.df));
  let ok = 0;
  for (let i = 0; i < m.snr.length; i++) {
    ok = m.snr[i] >= MIN_SNR_DB ? ok + 1 : 0;
    if (ok >= run) return m.f0 + (i - run + 1) * m.df;
  }
  return Infinity;
}

measureBtn.addEventListener("click", () => runMeasurement("room"));
refBtn.addEventListener("click", () => runMeasurement("ref"));
refClearBtn.addEventListener("click", () => {
  state.ref = null;
  save();
  updateButtons();
  render();
});
clearAllBtn.addEventListener("click", () => {
  if (!confirm("Удалить все замеры?")) return;
  state.measurements = [];
  state.activeId = null;
  save();
  render();
});

for (const r of document.querySelectorAll('input[name="mode"]')) {
  r.checked = Number(r.value) === state.fmax;
  r.addEventListener("change", () => {
    state.fmax = Number(r.value);
    toneSlider.max = state.fmax;
    save();
    render();
  });
}

// ---------- rendering ----------

function render() {
  renderModesSummary();
  const ms = state.measurements;
  resultsCard.hidden = ms.length === 0;
  if (!ms.length) {
    renderTrack([]);
    return;
  }
  if (!ms.some((m) => m.id === state.activeId)) state.activeId = ms[ms.length - 1].id;
  const active = ms.find((m) => m.id === state.activeId);
  const act = analyze(active);
  const allPeakLists = ms.map((m) => analyze(m).peaks);
  const modes = currentModes();

  renderSummary(active, act, allPeakLists);
  renderPeaks(act, allPeakLists, modes);
  renderPositions();
  drawChart(act, modes);

  const merged = mergePeaks(allPeakLists);
  const reliableFrom = Math.min(...ms.map(lowestReliableFreq));
  renderSeries(merged, reliableFrom);
  renderTrack(merged);
}

// ---------- harmonic series ----------

const seriesEl = $("series");

function renderSeries(merged, reliableFrom) {
  seriesEl.innerHTML = "";
  const series = findSeries(merged, {
    reliableFromHz: isFinite(reliableFrom) ? reliableFrom : 20,
    maxFreq: Math.min(220, state.fmax),
  });
  if (!series.length) {
    seriesEl.innerHTML = '<p class="muted">Рядов с одинаковым шагом не видно (нужно хотя бы 2 пика, кратных одной частоте).</p>';
    return;
  }
  const dims = [parseFloat(state.dims.l), parseFloat(state.dims.w), parseFloat(state.dims.h)].filter((d) => d > 0);
  for (const s of series) {
    const div = document.createElement("div");
    div.className = "series-item";
    const members = s.members.map((m) => `${fmtHz(m.freq)} (${m.n}×)`).join(", ");
    let txt = `<div class="head">Шаг ~${s.f0.toFixed(1)} Гц → расстояние между стенами ≈ ${s.distanceM.toFixed(2)} м</div>`;
    txt += `<div class="muted">Пики: ${members}.`;
    const closest = dims.length ? dims.reduce((a, b) => (Math.abs(b - s.distanceM) < Math.abs(a - s.distanceM) ? b : a)) : null;
    if (closest && Math.abs(closest - s.distanceM) / closest < 0.08) txt += ` Совпадает с размером ${closest} м.`;
    else if (closest) txt += " Ни с одним размером комнаты не совпадает — возможно, случайное совпадение кратностей разных стен.";
    if (s.missingBelow.length) {
      txt += ` <b>Первая мода ~${s.missingBelow[0].toFixed(1)} Гц</b> (${formatNote(s.missingBelow[0], state.track.a4)}) ниже зоны, где есть сигнал — колонка до неё не достаёт, но по ряду она почти наверняка есть. Её стоит проверить на колонке с басом.`;
    }
    txt += "</div>";
    div.innerHTML = txt;
    seriesEl.appendChild(div);
  }
}

// ---------- track tuning ----------

const trackNote = $("track-note");
const trackA4 = $("track-a4");
const trackBpm = $("track-bpm");
const trackRange = $("track-range");
const trackResult = $("track-result");

for (let i = 0; i < 12; i++) {
  const o = document.createElement("option");
  o.value = i;
  o.textContent = NOTE_NAMES[i];
  trackNote.appendChild(o);
}

function readTrackInputs() {
  state.track.pc = Number(trackNote.value);
  state.track.a4 = parseFloat(trackA4.value) > 300 ? parseFloat(trackA4.value) : 440;
  state.track.bpm = trackBpm.value;
  state.track.range = Number(trackRange.value);
  save();
  render();
}
for (const el of [trackNote, trackA4, trackBpm, trackRange]) el.addEventListener("input", readTrackInputs);

// Drone: the shifted tonic in a low octave (27-55 Hz). Played with
// harmonics, its 2f, 3f, 4f... cover the whole bass range, so whatever
// partial lines up with a mode will make the room ring.
function droneFreq(option, tonicHz) {
  let f = tonicHz * option.ratio;
  while (f >= 55) f /= 2;
  while (f < 27.5) f *= 2;
  return f;
}

// Which degree of the track's key a matched overtone sounds as.
function degreeName(n) {
  let odd = n;
  while (odd % 2 === 0) odd /= 2;
  return { 1: "тоника", 3: "квинта", 5: "терция", 7: "септима" }[odd] || `${n}-я гармоника`;
}

function renderTrack(merged) {
  const t = state.track;
  if (!merged.length) {
    trackResult.innerHTML = '<p class="muted">Сначала сделай замер — нужны найденные резонансы.</p>';
    return;
  }
  const tonicHz = noteFreq(t.pc, 1, t.a4); // octave doesn't matter: all octaves are checked
  const { current, options } = tuneToRoom(merged, tonicHz, { rangeCents: t.range, fmax: state.fmax });
  trackResult.innerHTML = "";
  const bpm = parseFloat(t.bpm);

  const head = document.createElement("p");
  head.innerHTML = `Без изменений тоника ${NOTE_NAMES[t.pc]} попадает в комнату на <b>${Math.round(current.relative * 100)}%</b> от лучшего варианта.`;
  trackResult.appendChild(head);

  if (!options.length) {
    trackResult.insertAdjacentHTML("beforeend", '<p class="muted">В этом диапазоне сдвигов совпадений с резонансами нет.</p>');
    return;
  }

  for (const o of options) {
    const div = document.createElement("div");
    div.className = "tune-option";
    const sign = o.cents > 0 ? "+" : o.cents < 0 ? "−" : "±";
    const speed = `${o.speedPct >= 0 ? "быстрее" : "медленнее"} на ${Math.abs(o.speedPct).toFixed(2)}%`;
    const bpmTxt = bpm > 0 ? ` · ${bpm} → ${(bpm * o.ratio).toFixed(2)} BPM` : "";
    const matches = o.matches
      .slice()
      .sort((a, b) => a.peak.freq - b.peak.freq)
      .map((m) => `<li>${fmtHz(m.peak.freq)} (+${m.peak.prominenceDb.toFixed(1)} дБ) — ${formatNote(m.target.f, t.a4)}, ${degreeName(m.target.n)} трека</li>`)
      .join("");
    div.innerHTML =
      `<div class="head">${sign}${Math.abs(o.cents)} центов — ${o.cents === 0 ? "оставить как есть" : speed}${bpmTxt}</div>` +
      `<div class="fit-bar"><div style="width:${Math.round(o.relative * 100)}%"></div></div>` +
      `<ul class="matches">${matches || "<li>слабые совпадения</li>"}</ul>`;
    const row = document.createElement("div");
    row.className = "row";
    const drone = droneFreq(o, tonicHz);
    const play = document.createElement("button");
    play.className = "small";
    play.textContent = `▶ Гул ${formatNote(drone, t.a4)}`;
    play.addEventListener("click", () => {
      setToneFreq(Math.round(drone * 10) / 10);
      setToneUi(true);
      audio.playTone(drone, SWEEP_GAIN, { rich: true });
    });
    const orig = document.createElement("button");
    orig.className = "small";
    orig.textContent = "▶ Без сдвига";
    orig.addEventListener("click", () => {
      const f = drone / o.ratio;
      setToneFreq(Math.round(f * 10) / 10);
      setToneUi(true);
      audio.playTone(f, SWEEP_GAIN, { rich: true });
    });
    row.append(play, orig);
    div.appendChild(row);
    trackResult.appendChild(div);
  }
  trackResult.insertAdjacentHTML(
    "beforeend",
    '<p class="muted small-text">В DAW: «быстрее/медленнее на X%» — меняется и темп, и тон (как пластинка). Если темп трогать нельзя — pitch shift на те же центы. Сравни «Гул» и «Без сдвига»: со сдвигом комната должна отзываться заметно сильнее.</p>'
  );
}

function renderSummary(m, act, allPeakLists) {
  const parts = [];
  const top = act.peaks.slice(0, 3);
  if (top.length) {
    parts.push(
      `<b>${m.name}:</b> сильнее всего комната усиливает ` +
        top.map((p) => `<b>${fmtHz(p.freq)}</b> (+${p.prominenceDb.toFixed(1)} дБ)`).join(", ") + "."
    );
  } else {
    parts.push(`<b>${m.name}:</b> явных резонансов в достоверной зоне не найдено.`);
  }
  const from = lowestReliableFreq(m);
  if (from === Infinity) parts.push("Сигнал нигде не поднялся над шумом — громче колонку или тише в комнате.");
  else if (from > 25) parts.push(`Ниже ~${Math.round(from)} Гц данных нет (серая зона) — источник туда не достаёт.`);
  if (state.measurements.length < 3) parts.push("Сделай ещё замеры в других точках, чтобы подтвердить пики.");
  else {
    const confirmed = act.peaks.filter((p) => countConfirmations(p.freq, allPeakLists) >= 2);
    if (confirmed.length) parts.push(`Подтверждены в нескольких точках: ${confirmed.map((p) => fmtHz(p.freq)).join(", ")}.`);
  }
  if (!state.ref) parts.push("Без эталона часть пиков может быть «голосом» колонки.");
  summaryEl.innerHTML = parts.join(" ");
}

function renderPeaks(act, allPeakLists, modes) {
  peaksEl.innerHTML = "";
  const total = state.measurements.length;
  if (!act.peaks.length) {
    const li = document.createElement("li");
    li.innerHTML = '<span class="muted">Пиков не найдено.</span>';
    peaksEl.appendChild(li);
    return;
  }
  const sorted = act.peaks.slice().sort((a, b) => a.freq - b.freq);
  for (const p of sorted) {
    const li = document.createElement("li");
    const conf = countConfirmations(p.freq, allPeakLists);
    const mode = modes.length ? nearestMode(p.freq, modes) : null;
    const f = document.createElement("div");
    f.className = "f";
    f.textContent = fmtHz(p.freq);
    if (total > 1) {
      const b = document.createElement("span");
      b.className = "badge" + (conf >= 2 ? " ok" : "");
      b.textContent = `в ${conf} из ${total} точек`;
      f.appendChild(b);
    }
    const meta = document.createElement("div");
    meta.className = "meta";
    const bits = [`+${p.prominenceDb.toFixed(1)} дБ над средним`, `Q ≈ ${p.q.toFixed(0)}`, `гудит ~${p.t60Sec.toFixed(1)} с`];
    if (mode) bits.push(`≈ ${modeName(mode.mode)} (${mode.mode.freq.toFixed(1)} Гц)`);
    meta.textContent = bits.join(" · ");
    const btn = document.createElement("button");
    btn.className = "small";
    btn.textContent = "▶ Послушать";
    btn.addEventListener("click", () => {
      setToneFreq(Math.round(p.freq * 2) / 2);
      setToneUi(true);
      audio.playTone(Number(toneSlider.value), SWEEP_GAIN, toneOpts());
    });
    li.append(f, btn, meta);
    peaksEl.appendChild(li);
  }
}

function modeName(m) {
  const kind = { axial: "осевая мода", tangential: "касательная мода", oblique: "косая мода" }[m.type];
  return `${kind} ${m.n.join("-")}`;
}

function renderPositions() {
  positionsEl.innerHTML = "";
  for (const m of state.measurements) {
    const li = document.createElement("li");
    const sw = document.createElement("span");
    sw.className = "swatch";
    sw.style.background = cssVar(m.color);
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = `${m.name}${m.id === state.activeId ? " · показана" : ""}`;
    const show = document.createElement("button");
    show.className = "small";
    show.textContent = "Показать";
    show.disabled = m.id === state.activeId;
    show.addEventListener("click", () => {
      state.activeId = m.id;
      save();
      render();
    });
    const rename = document.createElement("button");
    rename.className = "small";
    rename.textContent = "Имя";
    rename.addEventListener("click", () => {
      const v = prompt("Название точки", m.name);
      if (v && v.trim()) {
        m.name = v.trim().slice(0, 40);
        save();
        render();
      }
    });
    const del = document.createElement("button");
    del.className = "small";
    del.textContent = "Удалить";
    del.addEventListener("click", () => {
      state.measurements = state.measurements.filter((x) => x.id !== m.id);
      save();
      render();
    });
    li.append(sw, name, show, rename, del);
    positionsEl.appendChild(li);
  }
}

function renderModesSummary() {
  const modes = currentModes();
  if (!modes.length) {
    modesSummary.textContent = "Введи размеры — покажу, где по физике должны быть резонансы (f = 343 / 2L).";
    return;
  }
  const dimsTxt = [
    ["длина", parseFloat(state.dims.l), 0],
    ["ширина", parseFloat(state.dims.w), 1],
    ["высота", parseFloat(state.dims.h), 2],
  ].map(([label, d, axis]) => {
    const ax = modes.filter((m) => m.type === "axial" && m.n[axis] > 0).slice(0, 4);
    return `${label} ${d} м → ${ax.map((m) => m.freq.toFixed(1)).join(", ")} Гц`;
  });
  modesSummary.innerHTML =
    `Осевые (самые сильные) моды: ${dimsTxt.join("; ")}. Всего мод до ${state.fmax} Гц: ${modes.length}. ` +
    `Реальная комната отличается от идеальной коробки (мебель, проёмы), так что совпадение ±2–4 Гц уже хороший знак.`;
}

// ---------- chart ----------

function drawChart(act, modes) {
  const dpr = window.devicePixelRatio || 1;
  const W = chart.clientWidth;
  const H = chart.clientHeight;
  if (!W || !H) return;
  chart.width = Math.round(W * dpr);
  chart.height = Math.round(H * dpr);
  const g = chart.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);

  const pad = { l: 36, r: 8, t: 10, b: 34 };
  const fLo = 20;
  const fHi = state.fmax;
  const x = (f) => pad.l + ((Math.log(f) - Math.log(fLo)) / (Math.log(fHi) - Math.log(fLo))) * (W - pad.l - pad.r);

  // y range from visible part of all curves
  let lo = Infinity;
  let hi = -Infinity;
  const curves = state.measurements.map((m) => ({ m, a: analyze(m) }));
  for (const { a } of curves) {
    for (let i = 0; i < a.freqs.length; i++) {
      const f = a.freqs[i];
      if (f < fLo || f > fHi) continue;
      if (a.snr && a.snr[i] < MIN_SNR_DB) continue;
      lo = Math.min(lo, a.curve[i]);
      hi = Math.max(hi, a.curve[i]);
    }
  }
  if (!isFinite(lo)) { lo = -20; hi = 20; }
  const yMax = Math.ceil((hi + 4) / 5) * 5;
  const yMin = Math.max(yMax - 60, Math.floor((lo - 4) / 5) * 5);
  const y = (db) => pad.t + ((yMax - Math.max(yMin, Math.min(yMax, db))) / (yMax - yMin)) * (H - pad.t - pad.b);

  const text = cssVar("--muted");
  g.font = "11px system-ui, sans-serif";
  g.lineWidth = 1;

  // unreliable zones (active measurement)
  if (act.snr) {
    g.fillStyle = cssVar("--unreliable");
    let start = null;
    for (let i = 0; i <= act.freqs.length; i++) {
      const f = act.freqs[i];
      const bad = i < act.freqs.length && act.snr[i] < MIN_SNR_DB;
      if (bad && start === null) start = f;
      if ((!bad || i === act.freqs.length) && start !== null) {
        const end = i < act.freqs.length ? f : act.freqs[act.freqs.length - 1];
        const a = Math.max(fLo, start);
        const b = Math.min(fHi, end);
        if (b > a) g.fillRect(x(a), pad.t, x(b) - x(a), H - pad.t - pad.b);
        start = null;
      }
    }
  }

  // grid
  g.strokeStyle = cssVar("--grid");
  g.fillStyle = text;
  g.textAlign = "center";
  const ticks = [20, 30, 40, 50, 60, 80, 100, 150, 200, 300, 400, 600, 800, 1000].filter((f) => f >= fLo && f <= fHi);
  for (const f of ticks) {
    g.beginPath();
    g.moveTo(x(f) + 0.5, pad.t);
    g.lineTo(x(f) + 0.5, H - pad.b);
    g.stroke();
    g.fillText(String(f), x(f), H - pad.b + 13);
  }
  g.fillText("Гц", W - pad.r - 8, H - 4);
  g.textAlign = "right";
  for (let d = yMin; d <= yMax; d += 10) {
    g.beginPath();
    g.moveTo(pad.l, y(d) + 0.5);
    g.lineTo(W - pad.r, y(d) + 0.5);
    g.stroke();
    g.fillText(`${d}`, pad.l - 4, y(d) + 4);
  }

  // modes: ticks along the bottom
  for (const m of modes) {
    if (m.freq < fLo || m.freq > fHi) continue;
    const axial = m.type === "axial";
    g.strokeStyle = cssVar(axial ? "--mode-axial" : "--mode-other");
    g.lineWidth = axial ? 2 : 1;
    g.beginPath();
    g.moveTo(x(m.freq), H - pad.b);
    g.lineTo(x(m.freq), H - pad.b - (axial ? 12 : 6));
    g.stroke();
  }

  const plot = (a, color, width, alpha, dash) => {
    g.save();
    g.strokeStyle = color;
    g.globalAlpha = alpha;
    g.lineWidth = width;
    if (dash) g.setLineDash(dash);
    g.beginPath();
    let started = false;
    const step = Math.max(1, Math.floor(a.freqs.length / (W * 2)));
    for (let i = 0; i < a.freqs.length; i += step) {
      const f = a.freqs[i];
      if (f < fLo || f > fHi) continue;
      const px = x(f);
      const py = y(a.vals[i]);
      if (!started) { g.moveTo(px, py); started = true; } else g.lineTo(px, py);
    }
    g.stroke();
    g.restore();
  };

  for (const { m, a } of curves) {
    if (m.id === state.activeId) continue;
    plot({ freqs: a.freqs, vals: a.curve }, cssVar(m.color), 1, 0.45);
  }
  const activeM = state.measurements.find((m) => m.id === state.activeId);
  plot({ freqs: act.freqs, vals: act.baseline }, cssVar("--baseline"), 1, 1, [4, 4]);
  plot({ freqs: act.freqs, vals: act.curve }, cssVar(activeM.color), 2, 1);

  // peak markers
  g.fillStyle = cssVar("--text");
  g.textAlign = "center";
  for (const p of act.peaks) {
    if (p.freq < fLo || p.freq > fHi) continue;
    const px = x(p.freq);
    const py = y(p.levelDb);
    g.beginPath();
    g.arc(px, py, 3.5, 0, Math.PI * 2);
    g.fill();
    g.fillText(p.freq < 100 ? p.freq.toFixed(1) : p.freq.toFixed(0), px, Math.max(pad.t + 10, py - 8));
  }
}

window.addEventListener("resize", () => {
  if (state.measurements.length) render();
});

// ---------- room dimensions ----------

for (const [el, key] of [[dimL, "l"], [dimW, "w"], [dimH, "h"]]) {
  el.value = state.dims[key] || "";
  el.addEventListener("input", () => {
    state.dims[key] = el.value;
    save();
    render();
  });
}

// ---------- manual tone ----------

function setToneFreq(f) {
  toneSlider.value = f;
  toneFreqOut.textContent = `${Number(toneSlider.value)} Гц`;
}

function setToneUi(on) {
  toneBtn.textContent = on ? "■ Стоп" : "▶ Тон";
  toneBtn.dataset.on = on ? "1" : "";
}

toneBtn.addEventListener("click", () => {
  if (toneBtn.dataset.on) {
    audio.stopTone();
    setToneUi(false);
  } else {
    audio.playTone(Number(toneSlider.value), SWEEP_GAIN, toneOpts());
    setToneUi(true);
    testToneOn = false;
    toneTestBtn.textContent = "Тест-тон 100 Гц";
  }
});

toneSlider.addEventListener("input", () => {
  setToneFreq(Number(toneSlider.value));
  if (toneBtn.dataset.on) audio.playTone(Number(toneSlider.value), SWEEP_GAIN, toneOpts());
});

for (const b of document.querySelectorAll("[data-nudge]")) {
  b.addEventListener("click", () => {
    setToneFreq(Number(toneSlider.value) + Number(b.dataset.nudge));
    if (toneBtn.dataset.on) audio.playTone(Number(toneSlider.value), SWEEP_GAIN, toneOpts());
  });
}

function toneOpts() {
  const w = document.querySelector('input[name="wave"]:checked');
  return { rich: !!w && w.value === "rich" };
}
for (const r of document.querySelectorAll('input[name="wave"]')) {
  r.addEventListener("change", () => {
    if (toneBtn.dataset.on) audio.playTone(Number(toneSlider.value), SWEEP_GAIN, toneOpts());
  });
}

window.addEventListener("pagehide", () => audio.stopTone());

// ---------- init ----------

load();
for (const r of document.querySelectorAll('input[name="mode"]')) r.checked = Number(r.value) === state.fmax;
for (const [el, key] of [[dimL, "l"], [dimW, "w"], [dimH, "h"]]) el.value = state.dims[key] || "";
trackNote.value = String(state.track.pc);
trackA4.value = state.track.a4;
trackBpm.value = state.track.bpm;
trackRange.value = String(state.track.range);
toneSlider.max = state.fmax;
setToneFreq(Number(toneSlider.value));
refreshMicList();
updateButtons();
render();
