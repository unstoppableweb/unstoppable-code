import type {
  VoiceCallState,
  VoiceHandoffStatus,
} from '@canopy/protocol/remote-control';

/**
 * The short sounds voice mode plays as it connects, listens, thinks and
 * ends, on every host that runs it: the desktop's own voice mode and
 * dictation, web Remote Control's voice calls (CAN-8620), and the phone
 * (`voice_cues.dart`, which plays the same tones on the same timing).
 */
export interface VoiceModeCues {
  /** Voice mode is connecting: one low, soft note that swells and fades. */
  connecting(): void;
  /** Voice mode is listening: a soft rising pair of notes. */
  connected(): void;
  /** Voice mode ended: the same pair, falling. */
  ended(): void;
  /**
   * Whether the voice agent is working on a reply. While it is, a soft low
   * pulse repeats so the caller can hear the other end is still there; a
   * reply that comes quickly plays none. A pulse already sounding when the
   * reply starts fades out on its own. Calling it again with the same value
   * changes nothing.
   */
  thinking(active: boolean): void;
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

const D4 = 293.66;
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
// One slow, quiet swell an octave below the connected pair's root, so its
// overtone sits on that pair's first note: a breath, not a beep.
const THINKING: readonly Note[] = [
  { from: D4, to: D4, at: 0, length: 0.8, attack: 0.22, level: 0.45 },
];
/** How long a reply may take before the first pulse: most quick replies play none. */
const THINKING_PULSE_DELAY_MS = 700;
/** From one pulse's start to the next. */
const THINKING_PULSE_PERIOD_MS = 1_500;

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
function playCue(
  notes: readonly Note[],
  reportError: (error: unknown) => void,
): void {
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
    let closed = false;
    const finish = (): void => {
      if (closed) return;
      closed = true;
      close(open, reportError);
    };
    if (last === null) {
      finish();
      return;
    }
    last.voice.onended = finish;
    // A browser can hold a context opened outside a gesture suspended (a web
    // cue follows the call's events, not a click). Its notes then never end,
    // so it closes once the cue would have finished; the resume may still
    // let it play, and a refused one leaves it to that close.
    if (open.state === 'suspended') open.resume().catch(() => undefined);
    setTimeout(finish, (last.ends + 1) * 1_000);
  } catch (error) {
    reportError(error);
    if (context) close(context, reportError);
  }
}

function close(
  context: AudioContext,
  reportError: (error: unknown) => void,
): void {
  context.close().catch(reportError);
}

/**
 * Voice mode's connecting, connected, thinking and end sounds, synthesized
 * with Web Audio. `reportError` hears a cue the audio device couldn't play.
 * One set serves one voice mode session at a time, as each host runs.
 */
export function createVoiceModeCues(
  reportError: (error: unknown) => void,
): VoiceModeCues {
  let pulse: ReturnType<typeof setTimeout> | null = null;
  const stopPulse = (): void => {
    if (pulse !== null) clearTimeout(pulse);
    pulse = null;
  };
  const schedulePulse = (ms: number): void => {
    pulse = setTimeout(() => {
      playCue(THINKING, reportError);
      schedulePulse(THINKING_PULSE_PERIOD_MS);
    }, ms);
  };
  return {
    connecting: (): void => playCue(CONNECTING, reportError),
    connected: (): void => playCue(CONNECTED, reportError),
    ended: (): void => {
      stopPulse();
      playCue(ENDED, reportError);
    },
    thinking: (active: boolean): void => {
      if (!active) {
        stopPulse();
        return;
      }
      if (pulse === null) schedulePulse(THINKING_PULSE_DELAY_MS);
    },
  };
}

/** Handed-off work this long running stops the pulse: the call moved on. */
const WORK_PULSE_MAX_MS = 90_000;

/**
 * When the thinking pulse plays, from a voice call's events, on every host
 * that runs voice mode. It plays while the voice agent works on a reply,
 * and while work it handed to the chat's agent runs and the call is quiet:
 * not while the person talks, while the call speaks or is muted, or for
 * work waiting on the person. Each piece of work pulses for a while at
 * most, so a long task doesn't pulse for its whole run.
 */
export interface VoiceModeThinking {
  /** The call's state. */
  state(state: VoiceCallState): void;
  /** A caption; the person's partial ones mean they are talking. */
  caption(role: 'user' | 'assistant', final: boolean): void;
  /** A handoff's progress. */
  handoff(handoffId: string, status: VoiceHandoffStatus): void;
  /** The call ended: forgets its work and stops the pulse. */
  reset(): void;
}

export function createVoiceModeThinking(
  cues: Pick<VoiceModeCues, 'thinking'>,
): VoiceModeThinking {
  let state: VoiceCallState | null = null;
  let talking = false;
  const work = new Map<string, ReturnType<typeof setTimeout>>();
  const update = (): void => {
    cues.thinking(
      state === 'thinking' ||
        (state === 'listening' && !talking && work.size > 0),
    );
  };
  const forget = (handoffId: string): void => {
    const timer = work.get(handoffId);
    if (timer !== undefined) clearTimeout(timer);
    work.delete(handoffId);
  };
  return {
    state: (next) => {
      state = next;
      if (next !== 'listening') talking = false;
      update();
    },
    caption: (role, final) => {
      if (role !== 'user') return;
      talking = !final;
      update();
    },
    handoff: (handoffId, status) => {
      if (status === 'sent' || status === 'working') {
        if (!work.has(handoffId))
          work.set(
            handoffId,
            setTimeout(() => {
              work.delete(handoffId);
              update();
            }, WORK_PULSE_MAX_MS),
          );
      } else forget(handoffId);
      update();
    },
    reset: () => {
      for (const handoffId of [...work.keys()]) forget(handoffId);
      state = null;
      talking = false;
      update();
    },
  };
}
