/**
 * Where voice mode stands in its composer (CAN-8468), as the view and the
 * bar show it. `preparing`: the speech models are downloading. `starting`:
 * the engines and the microphone are opening, or the call is connecting.
 */
export type VoiceModeRowPhase =
  | 'preparing'
  | 'starting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'muted';

export interface VoiceModeTurnLineInput {
  readonly phase: VoiceModeRowPhase;
  /** Download progress while `preparing`; null before the first. */
  readonly percent: number | null;
  /** The computer the call connects to; omitted for this computer. */
  readonly computerName?: string | null;
  /** A handoff waits for the person's yes or no. */
  readonly proposal: boolean;
  /** Work the person handed to the chat's agent is still running. */
  readonly handoffWorking: boolean;
}

/**
 * The one sentence that says whose turn it is, from the highest-priority
 * state down: getting ready, connecting, muted, a proposal waiting for an
 * answer, the agent speaking, the agent thinking, handed-off work running,
 * and otherwise the person's turn. Pure, so every host shows the same words.
 */
export function voiceModeTurnLine({
  phase,
  percent,
  computerName,
  proposal,
  handoffWorking,
}: VoiceModeTurnLineInput): string {
  if (phase === 'preparing') {
    return percent === null
      ? 'Getting voice ready…'
      : `Getting voice ready, ${percent}%`;
  }
  if (phase === 'starting') {
    const name = computerName?.trim();
    return name ? `Connecting to ${name}…` : 'Connecting…';
  }
  if (phase === 'muted') return 'Muted';
  // The agent asked a question; a spoken answer works as well as a tap.
  if (proposal) return 'Say yes or no, or tap';
  // Talking over the agent stops its reply, so say that while it talks.
  if (phase === 'speaking') return 'Talk to interrupt';
  if (phase === 'thinking') return 'Thinking…';
  if (handoffWorking) return 'The agent is working on it';
  return 'Go ahead';
}
