// Forwards raw mic samples to the main thread, each chunk tagged with the
// audio-clock frame it started at, so playback/recording alignment is known
// exactly instead of guessed from setTimeout timing.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = false;
    this.port.onmessage = (e) => {
      if (e.data === "start") this.active = true;
      if (e.data === "stop") this.active = false;
    };
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (this.active && ch && ch.length) {
      this.port.postMessage({ frame: currentFrame, data: ch.slice() });
    }
    return true;
  }
}

registerProcessor("rrf2-capture", CaptureProcessor);
