import test from 'node:test';
import assert from 'node:assert/strict';
import {PitchDetector} from 'pitchy';
import {PitchTracker} from '../src/pitch-input.js';
import {YinCandidates,transcribeVoice} from '../src/voice-transcription.js';
import {midiFrequency,frequencyToMidi} from '../src/music.js';
test('Pitchy detects synthetic low and high sung fundamentals with harmonics',()=>{
  for(const midi of [48,60,69,76,84]){
    const rate=48000,hz=midiFrequency(midi),samples=Float32Array.from({length:4096},(_,i)=>.3*Math.sin(2*Math.PI*hz*i/rate)+.08*Math.sin(4*Math.PI*hz*i/rate));
    const [pitch,clarity]=PitchDetector.forFloat32Array(samples.length).findPitch(samples,rate);
    assert.ok(clarity>.9);assert.ok(Math.abs(frequencyToMidi(pitch)-midi)<.08);
  }
});
test('stable notes do not split on every frame, silence permits same-pitch rearticulation',()=>{
  const changes=[],tracker=new PitchTracker((midi,time)=>changes.push({midi,time}));
  const frame=(time,frequency=440)=>tracker.push({time,frequency,clarity:.99,rms:frequency?.1:0});
  frame(0);frame(.025);frame(.05);frame(.1);frame(.15);frame(.2,0);frame(.27,0);frame(.3);frame(.36);
  assert.deepEqual(changes.map(c=>c.midi),[69,null,69]);assert.equal(changes[0].time,0);assert.equal(changes[1].time,.2);
});
test('noise and brief octave errors do not become notes',()=>{
  const changes=[],tracker=new PitchTracker(midi=>changes.push(midi));
  for(const time of [0,.1,.2])tracker.push({time,frequency:440,clarity:.4,rms:.2});
  tracker.push({time:.3,frequency:440,clarity:1,rms:.1});tracker.push({time:.35,frequency:440,clarity:1,rms:.1});
  tracker.push({time:.4,frequency:880,clarity:1,rms:.1});tracker.push({time:.42,frequency:440,clarity:1,rms:.1});
  assert.deepEqual(changes,[69]);
});

test('YIN candidates detect a quiet fundamental across device sample rates', () => {
  for (const rate of [16000, 44100, 48000, 96000]) {
    const yin = new YinCandidates(rate);
    for (const midi of [36, 45, 59, 71, 88, 95]) {
      const hz = midiFrequency(midi);
      const samples = Float32Array.from({length: yin.inputSize}, (_, i) => {
        const phase = 2 * Math.PI * hz * i / rate;
        return .002 * (Math.sin(phase) + .8 * Math.sin(2 * phase) + .3 * Math.sin(3 * phase));
      });
      const result = yin.analyze(samples);
      assert(Math.abs(frequencyToMidi(result.candidates[0].frequency) - midi) < .29, `${rate} Hz, MIDI ${midi}`);
      assert(result.rms < .012);
    }
  }
});

test('voice transcription follows quiet notes, same-note rearticulation, and an octave leap', () => {
  const rate = 48000;
  const yin = new YinCandidates(rate);
  const length = 1.4;
  const phrase = [
    {midi: 48, start: 0, end: .28, volume: .003},
    {midi: 48, start: .36, end: .62, volume: .005},
    {midi: 60, start: .62, end: .9, volume: .015},
    {midi: 62, start: .94, end: 1.4, volume: .008},
  ];
  const samples = new Float32Array(Math.round(rate * length));
  let phase = 0;
  let noiseState = 92341;
  for (let i = 0; i < samples.length; i++) {
    const time = i / rate;
    const note = phrase.find(note => note.start <= time && time < note.end);
    noiseState = (1664525 * noiseState + 1013904223) >>> 0;
    let value = (noiseState / 2**32 - .5) * .0008;
    if (note) {
      const level = Math.min(1, (time - note.start) / .012, (note.end - time) / .015);
      const vibrato = Math.sin(time * 2 * Math.PI * 5.6) * .54;
      phase += 2 * Math.PI * midiFrequency(note.midi + vibrato) / rate;
      value += level * note.volume * (Math.sin(phase) + .72 * Math.sin(2 * phase) + .35 * Math.sin(3 * phase));
    }
    samples[i] = value;
  }

  const frames = [];
  for (let time = .028; time <= length - .028; time += .012) {
    const center = Math.round(time * rate);
    const from = center - Math.floor(yin.inputSize / 2);
    frames.push({time, ...yin.analyze(samples.subarray(from, from + yin.inputSize))});
  }
  const notes = transcribeVoice(frames, 0, length);
  assert.deepEqual(notes.map(note => note.midi), phrase.map(note => note.midi));
  for (let i = 0; i < notes.length; i++) {
    assert(Math.abs(notes[i].start - phrase[i].start) < .048, JSON.stringify(notes));
    assert(Math.abs(notes[i].end - phrase[i].end) < .055, JSON.stringify(notes));
  }
});

test('voice transcription rejects noise and bridges a brief octave candidate error', () => {
  const yin = new YinCandidates(48000);
  let random = 98234;
  const frames = Array.from({length: 40}, (_, i) => {
    const noise = Float32Array.from({length: yin.inputSize}, () => {
      random = (1664525 * random + 1013904223) >>> 0;
      return .06 * (random / 2**32 - .5);
    });
    return {time: i * .012, ...yin.analyze(noise)};
  });
  assert.deepEqual(transcribeVoice(frames, 0, .48), []);

  const voiced = frames.map(({time}, i) => ({
    time, rms: .01,
    candidates: i === 19 ? [
      {frequency: 440, clarity: .99, cost: 0},
      {frequency: 220, clarity: .85, cost: .7},
    ] : [{frequency: 220, clarity: .96, cost: 0}],
  }));
  assert.deepEqual(transcribeVoice(voiced, 0, .48), [{midi: 57, start: 0, end: .48}]);
});

test('a brief slide is not stretched into a written grid note', () => {
  const frames = Array.from({length: 61}, (_, i) => ({
    time: i * .01,
    frequency: midiFrequency(i < 25 ? 60 : i < 31 ? 61 : 63),
    clarity: .98,
    rms: .03,
  }));
  const notes = transcribeVoice(frames, 0, .61, .25);
  assert.deepEqual(notes.map(note => note.midi), [60, 63]);
  assert.equal(notes[0].end, notes[1].start);
});

test('a dip in energy separates two hummed attacks at the same pitch', () => {
  const frames = Array.from({length: 61}, (_, i) => ({
    time: i * .01,
    frequency: 440,
    clarity: .98,
    rms: i === 30 ? .007 : .03,
  }));
  const notes = transcribeVoice(frames, 0, .61, .25);
  assert.deepEqual(notes, [
    {midi: 69, start: 0, end: .3},
    {midi: 69, start: .3, end: .61},
  ]);
});
