import {frequencyToMidi, midiFrequency} from './music.js';

const MIN_NOTE = 36;
const MAX_NOTE = 95;
const MIN_HZ = midiFrequency(MIN_NOTE - .5);
const MAX_HZ = midiFrequency(MAX_NOTE + .5);
export const ANALYSIS_SECONDS = .055;

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

/**
 * YIN's cumulative mean normalized difference. Keep several periodicities
 * so the decoder can reject transient octave errors in context.
 */
export class YinCandidates {
  constructor(sampleRate) {
    // Average adjacent samples before decimation, then compare equal-length
    // slices around the center of the window for every tested period.
    this.stride = Math.max(1, Math.floor(sampleRate / 20000));
    this.rate = sampleRate / this.stride;
    this.samples = new Float32Array(Math.round(ANALYSIS_SECONDS * this.rate));
    this.inputSize = this.samples.length * this.stride;
    this.maxLag = Math.ceil(this.rate / MIN_HZ) + 1;
    this.difference = new Float32Array(this.maxLag + 1);
  }

  analyze(input) {
    const {samples, stride, rate, difference, maxLag} = this;
    let power = 0;
    let mean = 0;
    for (let i = 0; i < samples.length; i++) {
      let sum = 0;
      for (let j = 0; j < stride; j++) sum += input[i * stride + j];
      const value = sum / stride;
      samples[i] = value;
      power += value * value;
      mean += value;
    }
    mean /= samples.length;
    const rms = Math.sqrt(Math.max(0, power / samples.length - mean * mean));
    const candidates = [];
    if (rms < .00015) return {rms, candidates};

    const length = samples.length - maxLag;
    let cumulative = 0;
    for (let lag = 1; lag <= maxLag; lag++) {
      const offset = (maxLag - lag) >> 1;
      let sum = 0;
      for (let i = offset; i < offset + length; i++) {
        const delta = samples[i] - samples[i + lag];
        sum += delta * delta;
      }
      cumulative += sum;
      difference[lag] = cumulative > 0 ? sum * lag / cumulative : 1;
    }

    for (let lag = Math.max(2, Math.floor(rate / MAX_HZ)); lag < maxLag; lag++) {
      const center = difference[lag], previous = difference[lag - 1], next = difference[lag + 1];
      if (center > .42 || center > previous || center >= next) continue;
      const curvature = previous - 2 * center + next;
      const correction = curvature ? .5 * (previous - next) / curvature : 0;
      const frequency = rate / (lag + correction);
      if (frequency < MIN_HZ || frequency > MAX_HZ) continue;
      const minimum = center + .25 * (next - previous) * correction;
      candidates.push({frequency, clarity: clamp(1 - minimum, 0, 1)});
    }
    // YIN prefers the first convincing minimum, since multiples of a true
    // period are also minima. Keep other candidates when their fit is better.
    const reference = candidates.find(candidate => candidate.clarity >= .73)?.frequency;
    for (const candidate of candidates) {
      const longerPeriod = reference ? Math.max(0, Math.log2(reference / candidate.frequency)) : 0;
      candidate.cost = 4 * (1 - candidate.clarity) + .30 * longerPeriod;
    }
    candidates.sort((a, b) => a.cost - b.cost);
    return {rms, candidates: candidates.slice(0, 6)};
  }
}

function bestPath(rows, transition) {
  if (!rows.length) return [];
  let costs = rows[0].map(state => state.cost);
  const backtrack = [];
  for (let i = 1; i < rows.length; i++) {
    const links = [];
    const previous = rows[i - 1];
    costs = rows[i].map(state => {
      let best = Infinity;
      let index = 0;
      previous.forEach((prior, j) => {
        const cost = costs[j] + transition(prior.pitch, state.pitch);
        if (cost < best) {
          best = cost;
          index = j;
        }
      });
      links.push(index);
      return best + state.cost;
    });
    backtrack.push(links);
  }
  let index = costs.indexOf(Math.min(...costs));
  const path = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    path.push(rows[i][index].pitch);
    if (i > 0) index = backtrack[i - 1][index];
  }
  return path.reverse();
}

function findContour(frames) {
  const levels = frames.map(frame => frame.rms).sort((a, b) => a - b);
  const level = fraction => levels[Math.floor((levels.length - 1) * fraction)];
  const reference = Math.max(.0004, level(.9));
  const floor = Math.max(.0003, reference * .025, Math.min(level(.15) * 2, reference * .12));
  const rows = frames.map(frame => {
    const candidates = frame.candidates || (frame.frequency > 0 && frame.clarity >= .58
      ? [{frequency: frame.frequency, clarity: frame.clarity, cost: 4 * (1 - frame.clarity)}]
      : []);
    const states = frame.rms < floor * .35 ? [] : candidates.map(candidate => ({
      pitch: frequencyToMidi(candidate.frequency),
      cost: candidate.cost + Math.max(0, Math.log2(floor / frame.rms)) * .8,
    })).filter(state => state.pitch >= MIN_NOTE - .5 && state.pitch <= MAX_NOTE + .5);
    const silenceCost = states.length ? clamp(Math.log2(1 + frame.rms / floor) * .5, .25, 1.5) : 0;
    return [...states, {pitch: null, cost: silenceCost}];
  });

  return bestPath(rows, (previous, current) => {
    if (previous === current) return 0;
    if (previous === null || current === null) return .65;
    const distance = Math.abs(previous - current);
    return Math.min(1.5, .2 * distance);
  });
}

function estimateTuning(contour, frames) {
  let sine = 0, cosine = 0, weight = 0;
  for (let i = 1; i < contour.length - 1; i++) {
    const previous = contour[i - 1], pitch = contour[i], next = contour[i + 1];
    if (pitch === null || previous === null || next === null
        || Math.abs(pitch - previous) > .22 || Math.abs(next - pitch) > .22) continue;
    const level = frames[i].rms;
    sine += Math.sin(2 * Math.PI * pitch) * level;
    cosine += Math.cos(2 * Math.PI * pitch) * level;
    weight += level;
  }
  return weight && Math.hypot(sine, cosine) / weight > .35
    ? clamp(Math.atan2(sine, cosine) / (2 * Math.PI), -.27, .27) : 0;
}

function stabilizeNotes(contour, minimum) {
  const rows = contour.map(pitch => {
    if (pitch === null) return [{pitch, cost: 0}];
    const center = Math.round(pitch);
    return [center - 1, center, center + 1]
      .filter(note => note >= MIN_NOTE && note <= MAX_NOTE)
      .map(note => ({pitch: note, cost: 1.5 * (note - pitch) ** 2}));
  });
  // Prefer holding the note through vibrato and sliding transitions.
  const changeCost = minimum * 42;
  return bestPath(rows, (a, b) => a === b || a === null || b === null ? 0 : changeCost);
}

/** Decode one voice take into unquantized, non-overlapping MIDI note events. */
export function transcribeVoice(input, start, end, tickSeconds) {
  const minimum = tickSeconds ? clamp(tickSeconds * .65, .055, .115) : .1;
  const frames = input.filter(frame => Number.isFinite(frame.time) && Number.isFinite(frame.rms)
    && frame.rms >= 0 && frame.time >= start - .05 && frame.time <= end + .025);
  if (!frames.length || end <= start) return [];
  const contour = findContour(frames);
  const tuning = estimateTuning(contour, frames);
  const notes = stabilizeNotes(contour.map(pitch => pitch === null ? null : pitch - tuning), minimum);
  const spans = [];
  const boundaries = frames.map((frame, i) => {
    const previous = frames[i - 1];
    return previous ? (previous.time + frame.time) / 2 : frame.time - .012;
  });
  const lastTime = frames.at(-1).time;
  boundaries.push(end - lastTime < ANALYSIS_SECONDS ? end : lastTime + .012);

  for (let i = 0; i < notes.length; i++) {
    const midi = notes[i];
    const previous = spans.at(-1);
    const from = clamp(boundaries[i], start, end) - start;
    const to = clamp(boundaries[i + 1], start, end) - start;
    if (to <= from) continue;
    if (previous?.midi === midi) previous.end = to;
    else spans.push({midi, start: from, end: to});
  }

  // Bridge detector dropouts and short pitch slips within a held note. An
  // actual unvoiced gap (around 40 ms or more) still separates repeated notes.
  for (let i = 1; i < spans.length - 1; i++) {
    const left = spans[i - 1], middle = spans[i], right = spans[i + 1];
    if (left.midi !== null && left.midi === right.midi && middle.end - middle.start < .04) {
      left.end = right.end;
      spans.splice(i, 2);
      i--;
    }
  }
  // Brief slides between different notes are part of their transition,
  // instead of a new note (which the quantizer would stretch to a full tick).
  for (let i = 1; i < spans.length - 1; i++) {
    const left = spans[i - 1], middle = spans[i], right = spans[i + 1];
    if (left.midi !== null && middle.midi !== null && right.midi !== null
        && middle.end - middle.start < minimum) {
      left.end = right.start = (middle.start + middle.end) / 2;
      spans.splice(i--, 1);
    }
  }

  const events = [];
  let frame = 3;
  for (const span of spans) {
    if (span.midi === null || span.end - span.start < minimum) continue;
    let onset = span.start;
    // A brief drop in energy can mark a repeated syllable even when the
    // pitch never changes and the detector stays voiced.
    while (frame < frames.length - 3 && frames[frame].time - start < span.end) {
      const time = frames[frame].time - start;
      const rms = frames[frame].rms;
      const left = Math.max(frames[frame - 3].rms, frames[frame - 2].rms);
      const right = Math.max(frames[frame + 2].rms, frames[frame + 3].rms);
      if (time - onset >= minimum && span.end - time >= minimum && rms < .5 * Math.min(left, right)
          && rms <= frames[frame - 1].rms && rms < frames[frame + 1].rms) {
        events.push({midi: span.midi, start: onset, end: time});
        onset = time;
      }
      frame++;
    }
    events.push({midi: span.midi, start: onset, end: span.end});
  }
  return events;
}
