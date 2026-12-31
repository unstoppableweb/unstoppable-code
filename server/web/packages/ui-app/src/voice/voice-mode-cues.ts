import type {
  VoiceCallState,
  VoiceHandoffStatus,
} from '@canopy/protocol/remote-control';

export interface VoiceModeCues {
  connecting(): void;
  connected(): void;
  ended(): void;
  thinking(active: boolean): void;
}

interface Note {
  readonly from: number;
  readonly to: number;
  readonly at: number;
  readonly length: number;
  readonly attack?: number;
  readonly level?: number;
}

const D4 = 293.66;
const A4 = 440;
const D5 = 587.33;
const A5 = 880;
const PEAK_GAIN = 0.14;
const ATTACK_S = 0.012;
const OVERTONE_GAIN = 0.18;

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
const THINKING: readonly Note[] = [
  { from: D4, to: D4, at: 0, length: 0.8, attack: 0.22, level: 0.45 },
];
const THINKING_PULSE_DELAY_MS = 700;
const THINKING_PULSE_PERIOD_MS = 1_500;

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

const WORK_PULSE_MAX_MS = 90_000;

export interface VoiceModeThinking {
  state(state: VoiceCallState): void;
  caption(role: 'user' | 'assistant', final: boolean): void;
  handoff(handoffId: string, status: VoiceHandoffStatus): void;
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
