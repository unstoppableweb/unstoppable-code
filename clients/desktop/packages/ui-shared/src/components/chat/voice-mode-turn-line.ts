export type VoiceModeRowPhase =
  | 'preparing'
  | 'starting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'muted';

export interface VoiceModeTurnLineInput {
  readonly phase: VoiceModeRowPhase;
  readonly percent: number | null;
  readonly computerName?: string | null;
  readonly proposal: boolean;
  readonly handoffWorking: boolean;
}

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
  if (proposal) return 'Say yes or no, or tap';
  if (phase === 'speaking') return 'Talk to interrupt';
  if (phase === 'thinking') return 'Thinking…';
  if (handoffWorking) return 'The agent is working on it';
  return 'Go ahead';
}
