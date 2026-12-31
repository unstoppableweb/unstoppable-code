export const IDLE_QUIET_MS = 1_000;

export type PresentationBlocker =
  | 'not-queued'
  | 'overlay'
  | 'background'
  | 'resume-pending'
  | 'composer-focus'
  | 'composer-draft'
  | 'composing';

export interface PresentationGateInput {
  readonly blockers: readonly PresentationBlocker[];
  readonly deferred: boolean;
  readonly milestoneArmed: boolean;
  readonly lastInteractionAt: number | null;
  readonly now: number;
}

export type PresentationGateDecision =
  | { readonly action: 'present' }
  | { readonly action: 'defer' }
  | { readonly action: 'wait'; readonly delayMs?: number };

export function decidePresentation(
  input: PresentationGateInput,
): PresentationGateDecision {
  if (input.deferred && !input.milestoneArmed) return { action: 'defer' };
  if (input.blockers.length > 0) return { action: 'wait' };
  if (!input.deferred) return { action: 'present' };
  const quietFor =
    input.lastInteractionAt === null
      ? Number.POSITIVE_INFINITY
      : input.now - input.lastInteractionAt;
  if (quietFor >= IDLE_QUIET_MS) return { action: 'present' };
  return { action: 'wait', delayMs: IDLE_QUIET_MS - quietFor };
}
