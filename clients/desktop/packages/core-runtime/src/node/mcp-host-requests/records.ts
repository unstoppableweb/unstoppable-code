export const REACH_BACK_DECISIONS = [
  'server_not_allowed',
  'tool_not_allowed',
  'read_only',
  'allowed_without_asking',
  'asked_allowed',
  'asked_denied',
  'approval_timeout',
  'no_window',
] as const;

export type ReachBackDecision = (typeof REACH_BACK_DECISIONS)[number];

export interface ReachBackServer {
  readonly serverId: string;
  readonly configId: string;
  readonly connectionId: string;
  readonly displayName: string;
  readonly enabledTools: readonly string[] | null;
  readonly allowWithoutAsking: readonly string[];
  readonly allowedAt: string;
}

export interface ReachBackActivityEntry {
  readonly at: string;
  readonly chat: { readonly id: string; readonly title: string } | null;
  readonly serverId: string;
  readonly configId: string;
  readonly toolName: string | null;
  readonly decision: ReachBackDecision;
  readonly status: number | null;
}
