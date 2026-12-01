import {PitchDetector} from 'pitchy';
import {frequencyToMidi} from './music.js';
import {YinCandidates} from './voice-transcription.js';
import {captureVoice} from './voice-model.js';
/** Stable monophonic note transitions, rather than treating every detector frame as a note. */
export class PitchTracker {
  constructor(onNote,{clarity=.9,rms=.012,stable=.04,silence=.06}={}) {
    Object.assign(this,{onNote,clarity,rms,stable,silence});this.current=null;this.candidate=undefined;this.since=0;
  }
  push(frame) {
    const {frequency,clarity,rms,time}=frame;
    const midi=frequency>65&&frequency<2000&&clarity>=this.clarity&&rms>=this.rms?Math.round(frequencyToMidi(frequency)):null;
    if(midi===this.current){this.candidate=undefined;return;}
    if(midi!==this.candidate){this.candidate=midi;this.since=time;return;}
    if(time-this.since>=(midi===null?this.silence:this.stable)) {
      this.current=midi;this.candidate=undefined;this.onNote(midi,this.since);
    }
  }
}
/** Plugin contract: start(audioContext, onFrame) -> Promise; stop() releases capture. */
class MicrophonePitchInput {
  constructor(createDetector, voiceAssets) {
    this.createDetector = createDetector;
    this.voiceAssets = voiceAssets;
    this.generation = 0;
  }

  async start(context, onFrame) {
    if (!globalThis.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone input needs HTTPS or localhost.');
    }
    const generation = ++this.generation;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {channelCount: {ideal: 1}, echoCancellation: false, noiseSuppression: false, autoGainControl: false},
    });
    if (generation !== this.generation) {
      stream.getTracks().forEach(track => track.stop());
      throw new Error('Microphone request cancelled.');
    }
    this.stream = stream;
    this.source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    this.analyser = analyser;
    const detector = this.createDetector(context.sampleRate);
    analyser.fftSize = 2 ** Math.ceil(Math.log2(detector.inputSize));
    this.source.connect(analyser);
    if (this.voiceAssets && context.audioWorklet && globalThis.AudioWorkletNode) {
      try {
        const capture = await captureVoice(context, this.source, this.voiceAssets);
        if (generation !== this.generation) {
          capture.close();
          return;
        }
        this.capture = capture;
      } catch { /* The live detector remains available without a worklet. */ }
      if (generation !== this.generation) return;
    }
    const samples = new Float32Array(analyser.fftSize);
    const window = samples.subarray(samples.length - detector.inputSize);
    const halfWindow = window.length / (2 * context.sampleRate);
    let lastTime = -Infinity;
    const update = () => {
      if (generation !== this.generation) return;
      const now = context.currentTime;
      if (now - lastTime >= .009) {
        lastTime = now;
        analyser.getFloatTimeDomainData(samples);
        onFrame({...detector.analyze(window), time: now - halfWindow});
      }
      this.frame = requestAnimationFrame(update);
    };
    update();
  }

  stop() {
    this.generation++;
    cancelAnimationFrame(this.frame);
    this.capture?.close();
    this.capture = null;
    this.stream?.getTracks().forEach(track => track.stop());
    this.stream = null;
    this.source?.disconnect();
    this.analyser?.disconnect();
    this.source = this.analyser = null;
  }
}

export class YinInput extends MicrophonePitchInput {
  constructor(voiceAssets) {
    super(rate => {
      const detector = new YinCandidates(rate);
      return {
        inputSize: detector.inputSize,
        analyze(samples) {
          const {rms, candidates} = detector.analyze(samples);
          const best = candidates[0];
          return {frequency: best?.frequency || 0, clarity: best?.clarity || 0, rms, candidates};
        },
      };
    }, voiceAssets);
  }
}

/** Legacy detector for hosts that explicitly select it. */
export class PitchyInput extends MicrophonePitchInput {
  constructor() {
    super(rate => {
      const inputSize = 2048;
      const detector = PitchDetector.forFloat32Array(inputSize);
      return {
        inputSize,
        analyze(samples) {
          let power = 0;
          for (const sample of samples) power += sample * sample;
          const rms = Math.sqrt(power / inputSize);
          const [frequency, clarity] = rms > .003 ? detector.findPitch(samples, rate) : [0, 0];
          return {frequency, clarity, rms};
        },
      };
    });
  }
}
