# Room Resonance Finder v2

Phone web app: a speaker plays an exponential sine sweep, the phone's
microphone records it, and the app computes the room's frequency response
(15–1000 Hz, ~0.2 Hz grid) and lists the peaks the room amplifies.

## Why v2

v1 ranked 20 fixed third-octave bands by decay slope using 50 ms Goertzel
windows (20 Hz resolution, no leakage control, noise-only bands ranked as
"ringing"). On a synthetic room with known modes at 57 and 143 Hz it found
neither. v2 measures the steady-state response directly, which is what a
person does by ear.

## Pipeline (`src/dsp.js`)

1. ESS sweep 12–2000 Hz, 8 s; recording is aligned to the audio clock, so
   Bluetooth latency (100–500 ms) is measured, not guessed.
2. Regularized spectral division -> impulse response.
3. 1.1 s window (100 ms smooth lead-in) -> zero-padded FFT -> response.
4. Same window 1.5 s later -> noise floor -> per-frequency SNR. Bands with
   SNR < 10 dB are marked unreliable and never produce peaks (this is
   where a phone speaker's missing bass goes).
5. Optional speaker reference (mic 1–2 cm from the speaker), smoothed
   1/6 octave and subtracted, so the speaker's own bumps are not
   reported as room modes.
6. Peaks: >= 5 dB above a peak-robust 1/2-octave baseline; frequency by
   parabolic interpolation, Q and T60 from the -3 dB bandwidth.
7. Confirmation across positions (a real mode keeps its frequency) and a
   comparison with modes computed from room dimensions.

## Run

Static files, no build. Needs HTTPS (or localhost) for the microphone.

```
python -m http.server 8765   # then open http://localhost:8765/v2/
node --test v2/tests/dsp.test.js v2/tests/music.test.js
```

## Hardware

- Speaker with real bass (Bluetooth is fine) in a room corner.
- Phone's **built-in** mic. A Bluetooth speaker with its own mic switches
  to hands-free mode if its mic is opened; the app warns about this.
- Phone speaker only: useful above roughly 150–300 Hz (small rooms,
  bathrooms). Below that the app shows a grey "no data" zone.

## Music tools (`src/music.js`)

- **Series**: looks for peaks that are multiples of one step f0 (one wall
  pair gives f0, 2f0, 3f0...). Infers a first mode below the speaker's
  range and the wall distance (343 / 2f0).
- **Track to room**: given the track's tonic, searches pitch shifts
  (±50...300 cents) where the tonic in any octave, or its overtones
  (n = 1..8, weighted 1/sqrt(n)), land on the room's resonances. Shows the
  speed change (and BPM) and plays a harmonic-rich drone, shifted and
  unshifted, to compare by ear.
