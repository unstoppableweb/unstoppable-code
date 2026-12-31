import type { DelegationStopReason } from './index';

export const DELEGATION_STOP_REASONS = [
  'parent_cancelled',
  'user_cancelled',
  'deadline_exceeded',
  'shutdown',
  'policy_revoked',
  'stopped_by_parent',
  'ancestor_stopped',
] as const satisfies readonly DelegationStopReason[];

export const AGENT_DELEGATION_TASK_IDS_MAX = 25;

export const AGENT_DELEGATION_TASK_ID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$';

export const DELEGATION_APPLY_ISSUE_REASONS = [
  'parent_changed',
  'too_large',
  'not_text',
  'not_regular_file',
  'protected_path',
  'outside_write_grant',
  'unreconciled',
  'approval_denied',
  'write_failed',
  'not_restored',
] as const;
export type DelegationApplyIssueReason =
  (typeof DELEGATION_APPLY_ISSUE_REASONS)[number];

export const DELEGATION_APPLY_FAILURE_REASONS = [
  'conflict',
  'approval_denied',
  'write_failed',
  'cancelled',
  'interrupted',
  'unavailable',
] as const;
export type DelegationApplyFailureReason =
  (typeof DELEGATION_APPLY_FAILURE_REASONS)[number];

export const AGENT_DELEGATION_LINEAGE_DEPTH_LIMIT = 10;

export const AGENT_DELEGATION_INPUT_LIMITS = Object.freeze({
  idCharacters: 256,
  descriptionCharacters: 200,
  promptCharacters: 32_768,
  nameCharacters: 128,
  waitIds: 16,
  waitTimeoutMs: 1_800_000,
});
