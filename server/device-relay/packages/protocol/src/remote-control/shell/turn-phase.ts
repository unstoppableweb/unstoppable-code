import type { ChatInputRefusalCode } from './input-delivery';

export type ChatTurnPhase = 'idle' | 'background' | 'foreground';

export type QueuedMessageRetryBlockedReason = 'insufficient_credits';

export type QueuedMessageWaitingReason =
  | 'policy_unavailable'
  | 'approval_unavailable'
  | 'voice_approval'
  | 'pairing_unavailable'
  | 'steer_unavailable'
  | 'background_work'
  | 'settings_change'
  | 'remote_held'
  | 'desktop_app'
  | 'settings_variables'
  | 'gateway_settings'
  | 'sign_in_check'
  | 'worktree_setup'
  | 'model_needed'
  | 'terminal_view'
  | 'terminal_turn'
  | 'plan_mode'
  | 'usage_limit'
  | 'memory'
  | 'turn_limit'
  | 'billing_check';

export const QUEUED_MESSAGE_STALL_REASONS = [
  'turn_not_released',
  'turn_failed',
  'turn_saving',
  'question',
  'approval',
  'dispatch_starting',
  'login_required',
  'editing',
] as const;

export type QueuedMessageStallReason =
  (typeof QUEUED_MESSAGE_STALL_REASONS)[number];

export function isQueuedMessageStallReason(
  value: unknown,
): value is QueuedMessageStallReason {
  return (
    typeof value === 'string' &&
    QUEUED_MESSAGE_STALL_REASONS.some((reason) => reason === value)
  );
}

export function queuedMessageStallAllowsStartNow(
  reason: QueuedMessageStallReason,
): boolean {
  return reason === 'turn_not_released' || reason === 'turn_failed';
}

export interface QueuedMessageQueueStall {
  readonly reason: QueuedMessageStallReason;
  readonly canStartNow?: true;
}

export const QUEUED_MESSAGE_STEER_REFUSALS = [
  'steering-unavailable',
  'session-not-steerable',
  'not-steerable',
  'compact-turn',
  'review-turn',
  'delivery-backlog',
  'handoff-interrupted',
] as const satisfies readonly ChatInputRefusalCode[];

export type QueuedMessageSteerRefusal =
  (typeof QUEUED_MESSAGE_STEER_REFUSALS)[number];

export function isQueuedMessageSteerRefusal(
  value: unknown,
): value is QueuedMessageSteerRefusal {
  return (
    typeof value === 'string' &&
    QUEUED_MESSAGE_STEER_REFUSALS.some((code) => code === value)
  );
}

export const SETTINGS_HELD_CHANGES = [
  'model',
  'thinking_level',
  'agent',
  'plan_mode',
  'plugins',
  'tools',
  'instructions',
  'approval_rules',
  'delegation',
  'codex_preferences',
  'account',
  'organization',
] as const;

export type SettingsHeldChange = (typeof SETTINGS_HELD_CHANGES)[number];

export function orderedSettingsHeldChanges(
  names: Iterable<string>,
): SettingsHeldChange[] {
  const present = new Set(names);
  return SETTINGS_HELD_CHANGES.filter((change) => present.has(change));
}
