import * as ort from './ort.wasm.min.mjs';

const HOP = 256;
const CHUNK = 500; // Eight seconds, with the model's receptive-field padding.
const url = name => new URL(name, import.meta.url).href;

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = {
  mjs: url('ort-wasm-simd-threaded.mjs'),
  wasm: url('ort-wasm-simd-threaded.wasm'),
};

async function loadSession() {
  const response = await fetch(url('model.onnx'));
  if (!response.ok) throw new Error('Voice model could not be loaded.');
  return ort.InferenceSession.create(new Uint8Array(await response.arrayBuffer()), {executionProviders: ['wasm']});
}

const sessionPromise = loadSession();
sessionPromise.then(() => self.postMessage({type: 'ready'}),
  () => self.postMessage({type: 'error'}));

self.onmessage = async ({data: samples}) => {
  try {
    const session = await sessionPromise;
    const total = Math.floor(samples.length / HOP);
    const pitch = new Float32Array(total);
    const confidence = new Float32Array(total);
    for (let first = 0; first < total; first += CHUNK) {
      const last = Math.min(first + CHUNK, total);
      const left = Math.max(first - 11, 0);
      const window = samples.subarray(left * HOP, (last + 10) * HOP);
      const output = await session.run({
        audio: new ort.Tensor('float32', window, [1, window.length]),
        fmin: new ort.Tensor('float32', Float32Array.of(63.5), []),
        fmax: new ort.Tensor('float32', Float32Array.of(2035), []),
      });
      const begin = first - left;
      const end = begin + last - first;
      pitch.set(output.pitch.data.subarray(begin, end), first);
      confidence.set(output.confidence.data.subarray(begin, end), first);
      output.pitch.dispose();
      output.confidence.dispose();
    }
    self.postMessage({type: 'result', pitch, confidence}, [pitch.buffer, confidence.buffer]);
  } catch {
    self.postMessage({type: 'error'});
  }
};
