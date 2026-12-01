const SAMPLE_RATE = 16000;
const HOP_SIZE = 256;
const scriptUrl = globalThis.document?.currentScript?.src;
export const DEFAULT_VOICE_ASSETS = scriptUrl ? new URL('voice-v1/', scriptUrl).href : null;
const loadedWorklets = new WeakMap();

export async function captureVoice(context, source, assets) {
  const url = new URL('capture.js', assets).href;
  let modules = loadedWorklets.get(context);
  if (!modules) {
    modules = new Map();
    loadedWorklets.set(context, modules);
  }
  if (!modules.has(url)) {
    const load = context.audioWorklet.addModule(url).catch(error => {
      modules.delete(url);
      throw error;
    });
    modules.set(url, load);
  }
  await modules.get(url);
  const node = new AudioWorkletNode(context, 'bar-maker-voice-capture', {
    numberOfInputs: 1,
    numberOfOutputs: 0,
    channelCount: 1,
  });
  const chunks = [];
  node.port.onmessage = ({data}) => chunks.push(data);
  source.connect(node);
  return {
    take(start, end) {
      if (!chunks.length) return null;
      const rate = context.sampleRate;
      const first = Math.max(chunks[0].frame, Math.round((start - .18) * rate));
      const last = Math.round(end * rate);
      if (last <= first) return null;
      const samples = new Float32Array(last - first);
      let captured = 0;
      for (const chunk of chunks) {
        const from = Math.max(first, chunk.frame);
        const to = Math.min(last, chunk.frame + chunk.samples.length);
        if (to <= from) continue;
        samples.set(chunk.samples.subarray(from - chunk.frame, to - chunk.frame), from - first);
        captured += to - from;
      }
      // Ignore incomplete worklet recordings, for example after device loss.
      if ((samples.length - captured) / rate > .07) return null;
      const ratio = rate / SAMPLE_RATE;
      const pcm = new Float32Array(Math.floor(samples.length / ratio));
      for (let i = 0; i < pcm.length; i++) {
        const from = Math.floor(i * ratio);
        const to = Math.floor((i + 1) * ratio);
        if (to === from) {
          pcm[i] = samples[from];
          continue;
        }
        let sum = 0;
        for (let sample = from; sample < to; sample++) sum += samples[sample];
        pcm[i] = sum / (to - from);
      }
      return {pcm, origin: first / rate};
    },
    close() {
      node.port.close();
      try { source.disconnect(node); } catch { /* Already disconnected. */ }
      node.disconnect();
      chunks.length = 0;
    },
  };
}

export class VoiceModel {
  constructor(assets) {
    this.worker = new Worker(new URL('pitch-worker.mjs', assets), {type: 'module'});
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.ready.catch(() => {}); // The model loads while a take is in progress.
    this.worker.onmessage = ({data}) => {
      if (data.type === 'ready') this.resolveReady();
      else if (data.type === 'result') {
        this.request?.resolve(data);
        this.request = null;
      } else this.close();
    };
    this.worker.onerror = () => this.close();
    this.timeout = setTimeout(() => this.close(), 15000);
    this.ready.then(() => clearTimeout(this.timeout), () => clearTimeout(this.timeout));
  }

  async track({pcm, origin}) {
    await this.ready;
    if (!this.worker) throw new Error('Voice model closed.');
    const frames = Math.floor(pcm.length / HOP_SIZE);
    // Use original amplitudes for note boundaries. The model gets a boosted
    // copy only when the microphone signal is unusually quiet.
    const levels = new Float32Array(frames);
    let peak = 0;
    for (let i = 0; i < frames; i++) {
      const first = Math.max(0, i * HOP_SIZE - HOP_SIZE / 2);
      const last = Math.min(pcm.length, i * HOP_SIZE + HOP_SIZE / 2);
      let power = 0;
      for (let j = first; j < last; j++) {
        power += pcm[j] ** 2;
        peak = Math.max(peak, Math.abs(pcm[j]));
      }
      levels[i] = Math.sqrt(power / (last - first));
    }
    if (peak < .0003) return [];
    if (peak < .12) {
      const gain = Math.min(30, .12 / peak);
      for (let i = 0; i < pcm.length; i++) pcm[i] *= gain;
    }

    const result = new Promise((resolve, reject) => {
      this.request = {resolve, reject};
      this.worker.postMessage(pcm, [pcm.buffer]);
    });
    this.timeout = setTimeout(() => this.close(), 12000);
    try {
      const {pitch, confidence} = await result;
      return Array.from(pitch, (frequency, i) => ({
        time: origin + i * HOP_SIZE / SAMPLE_RATE,
        frequency,
        clarity: confidence[i],
        rms: levels[i],
      }));
    } finally {
      clearTimeout(this.timeout);
    }
  }

  close() {
    clearTimeout(this.timeout);
    this.worker?.terminate();
    this.worker = null;
    const error = new Error('Voice model unavailable.');
    this.rejectReady(error);
    this.request?.reject(error);
    this.request = null;
  }
}
