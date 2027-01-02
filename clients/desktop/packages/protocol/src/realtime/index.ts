import type { FeedItem } from '../feed';

export const REALTIME_EVENT_TYPES = [
  'feed.item',
  'plan.detail',
  'run.detail',
  'credit.pool',
  'sharedcontainer.detail',
  'cloud.workspace',
  'cloud.attention',
  'memory.scope',
  'project.lifecycle',
] as const satisfies readonly string[];
export type RealtimeEventType = (typeof REALTIME_EVENT_TYPES)[number];

export const REALTIME_OWNER_SCOPES = [
  'private',
  'team',
  'organization',
] as const satisfies readonly string[];
export type RealtimeOwnerScopeKind = (typeof REALTIME_OWNER_SCOPES)[number];

export const REALTIME_OWNER_TYPES = [
  'USER',
  'TEAM',
  'ORGANIZATION',
] as const satisfies readonly string[];
export type RealtimeOwnerType = (typeof REALTIME_OWNER_TYPES)[number];

export const REALTIME_OWNER_SCOPE_TO_OWNER_TYPE = {
  private: 'USER',
  team: 'TEAM',
  organization: 'ORGANIZATION',
} as const satisfies Record<RealtimeOwnerScopeKind, RealtimeOwnerType>;

export type RealtimeOwnerScope =
  | { scope: 'private'; userId: string }
  | { scope: 'team'; teamId: string }
  | { scope: 'organization'; organizationId: string };

export interface RealtimeEventEnvelope<TPayload = unknown> {
  type: RealtimeEventType;
  eventId: string;
  occurredAt: string;
  sequence: number;
  payload: TPayload;
}

export type RealtimeFeedEnvelope = RealtimeEventEnvelope<FeedItem>;

export interface PlanRealtimeSignal {
  planId: string;
  revision: number;
}

export type RealtimePlanEnvelope = RealtimeEventEnvelope<PlanRealtimeSignal>;

export interface RunRealtimeSignal {
  runId: string;
  commentRevision: number;
}

export type RealtimeRunEnvelope = RealtimeEventEnvelope<RunRealtimeSignal>;

export interface CreditPoolRealtimeSignal {
  balanceCredits: number;
  modelLibraryAccessChanged?: true;
}

export type RealtimeCreditPoolEnvelope =
  RealtimeEventEnvelope<CreditPoolRealtimeSignal>;

export interface SharedContainerRealtimeSignal {
  containerId: string;
  revision: number;
}

export type RealtimeSharedContainerEnvelope =
  RealtimeEventEnvelope<SharedContainerRealtimeSignal>;

export interface CloudWorkspaceRealtimeSignal {
  workspaceId: string;
  chatId: string;
}

export type RealtimeCloudWorkspaceEnvelope =
  RealtimeEventEnvelope<CloudWorkspaceRealtimeSignal>;

export interface CloudAttentionRealtimeSignal {
  workspaceId: string;
  chatId: string;
  interactionId: string;
  kind: 'question' | 'approval';
  state: 'requested' | 'resolved';
  expiresAt: string | null;
}

export type RealtimeCloudAttentionEnvelope =
  RealtimeEventEnvelope<CloudAttentionRealtimeSignal>;

export interface ProjectLifecycleRealtimeSignal {
  projectId: string;
  cursor: string;
}

export type RealtimeProjectLifecycleEnvelope =
  RealtimeEventEnvelope<ProjectLifecycleRealtimeSignal>;

export const REALTIME_NOTIFY_MAX_BYTES = 7000;
