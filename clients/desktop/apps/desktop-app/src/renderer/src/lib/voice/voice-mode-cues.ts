import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

/** The short sounds voice mode plays as it connects, listens and ends. */
export interface VoiceModeCues {
  /** Voice mode is connecting: one low, soft note that swells and fades. */
  connecting(): void;
  /** Voice mode is listening: a soft rising pair of notes. */
  connected(): void;
  /** Voice mode ended: the same pair, falling. */
  ended(): void;
}

interface Note {
  /** Hz at the note's start. */
  readonly from: number;
  /** Hz it glides to by its end. */
  readonly to: number;
  /** Seconds after the cue starts. */
  readonly at: number;
  /** Seconds until it has faded out. */
  readonly length: number;
  /** Seconds to reach full volume; a short pluck by default. */
  readonly attack?: number;
  /** Full volume, as a share of the cues' peak. */
  readonly level?: number;
}

const A4 = 440;
const D5 = 587.33;
const A5 = 880;
const PEAK_GAIN = 0.14;
const ATTACK_S = 0.012;
/** A quiet octave above each note gives it a little shimmer. */
const OVERTONE_GAIN = 0.18;

// Below the connected pair and quieter, so the two read as one phrase
// when connecting is quick.
const CONNECTING: readonly Note[] = [
  { from: A4, to: A4, at: 0, length: 0.42, attack: 0.09, level: 0.6 },
];
const CONNECTED: readonly Note[] = [
  { from: D5, to: D5, at: 0, length: 0.18 },
  { from: A5, to: A5 * 1.01, at: 0.085, length: 0.34 },
];
const ENDED: readonly Note[] = [
  { from: A5, to: A5, at: 0, length: 0.16 },
  { from: D5, to: D5 * 0.97, at: 0.08, length: 0.32 },
];

/** Schedules one note; returns its fundamental, which stops with it. */
function playNote(
  context: AudioContext,
  output: AudioNode,
  note: Note,
  start: number,
): OscillatorNode {
  const begin = start + note.at;
  const end = begin + note.length;
  const envelope = context.createGain();
  envelope.gain.setValueAtTime(0, begin);
  envelope.gain.linearRampToValueAtTime(
    PEAK_GAIN * (note.level ?? 1),
    begin + (note.attack ?? ATTACK_S),
  );
  envelope.gain.exponentialRampToValueAtTime(0.0001, end);
  envelope.connect(output);
  const voice = (multiple: number, level: number): OscillatorNode => {
    const oscillator = context.createOscillator();
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(note.from * multiple, begin);
    oscillator.frequency.exponentialRampToValueAtTime(note.to * multiple, end);
    const mix = context.createGain();
    mix.gain.value = level;
    oscillator.connect(mix).connect(envelope);
    oscillator.start(begin);
    oscillator.stop(end + 0.02);
    return oscillator;
  };
  voice(2, OVERTONE_GAIN);
  return voice(1, 1);
}

/**
 * Plays one cue on this computer's default output. Each cue opens its own
 * short-lived audio context and closes it when its last note ends (however
 * late the output device started), so it holds no audio device between cues
 * and never touches voice mode's own microphone or speech graph.
 *
 * A cue is decoration: when the audio device can't play it, the failure is
 * reported and voice mode carries on without the sound.
 */
function playCue(notes: readonly Note[]): void {
  let context: AudioContext | null = null;
  try {
    const open = new AudioContext();
    context = open;
    const soften = open.createBiquadFilter();
    soften.type = 'lowpass';
    soften.frequency.value = 4_000;
    soften.connect(open.destination);
    const start = open.currentTime + 0.01;
    let last: { voice: OscillatorNode; ends: number } | null = null;
    for (const note of notes) {
      const voice = playNote(open, soften, note, start);
      const ends = note.at + note.length;
      if (last === null || ends >= last.ends) last = { voice, ends };
    }
    if (last) last.voice.onended = (): void => close(open);
    else close(open);
  } catch (error) {
    reportClientAppError(error);
    if (context) close(context);
  }
}

function close(context: AudioContext): void {
  context.close().catch(reportClientAppError);
}

/** Voice mode's connecting, connected and end sounds, synthesized with Web Audio. */
export function createVoiceModeCues(): VoiceModeCues {
  return {
    connecting: (): void => playCue(CONNECTING),
    connected: (): void => playCue(CONNECTED),
    ended: (): void => playCue(ENDED),
  };
}
