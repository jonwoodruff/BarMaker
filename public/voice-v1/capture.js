// Capture bounded chunks with audio-clock timestamps. No audio is played back.
class VoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(1024);
    this.used = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    let offset = 0;
    while (offset < channel.length) {
      if (!this.used) this.frame = currentFrame + offset;
      const count = Math.min(channel.length - offset, this.buffer.length - this.used);
      this.buffer.set(channel.subarray(offset, offset + count), this.used);
      this.used += count;
      offset += count;
      if (this.used === this.buffer.length) {
        this.port.postMessage({frame: this.frame, samples: this.buffer}, [this.buffer.buffer]);
        this.buffer = new Float32Array(1024);
        this.used = 0;
      }
    }
    return true;
  }
}
registerProcessor('bar-maker-voice-capture', VoiceCapture);
