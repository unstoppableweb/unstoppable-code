import type {
  AgentDelegationError,
  AgentDelegationEvent,
  AgentDelegationSpawnRequest,
  DelegationStopReason,
  ManagedDelegationSurface,
  PersistedAgentOverlaySummary,
  PersistedAgentRouteSnapshot,
} from '@canopy/protocol/delegation';
import { AGENT_DELEGATION_LINEAGE_DEPTH_LIMIT } from '@canopy/protocol/delegation';
import type { ChatInputAdmission } from '@canopy/protocol/remote-control/shell/input-delivery';
import type { DelegationCapabilityGrant } from './capability-grant';
import type { DelegationTranscriptTarget } from './transcript-port';

export type { DelegationStopReason } from '@canopy/protocol/delegation';

export const DELEGATION_TRANSCRIPT_LIMITS = Object.freeze({
  items: 2048,
  itemBytes: 1024 * 1024,
  totalBytes: 16 * 1024 * 1024,
});

export interface DelegationParentContext {
  readonly harnessId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly sessionKey: string;
  readonly turnId: string;
  readonly userMessageId?: string;
  readonly toolCallId: string;
  readonly runtimeGeneration: number;
  readonly depth: number;
  readonly controlAuthor?: 'user' | 'agent';
  readonly parentDelegationId?: string;
  readonly parentRunGeneration?: number;
  readonly parentDescription?: string;
}

export function hasValidDelegationLineage(
  parent: Pick<
    DelegationParentContext,
    'depth' | 'parentDelegationId' | 'parentRunGeneration'
  >,
): boolean {
  return (
    Number.isInteger(parent.depth) &&
    parent.depth >= 0 &&
    parent.depth < AGENT_DELEGATION_LINEAGE_DEPTH_LIMIT &&
    (parent.depth === 0
      ? parent.parentDelegationId === undefined &&
        parent.parentRunGeneration === undefined
      : typeof parent.parentDelegationId === 'string' &&
        parent.parentDelegationId.length > 0 &&
        parent.parentDelegationId.length <= 256 &&
        Number.isSafeInteger(parent.parentRunGeneration) &&
        (parent.parentRunGeneration ?? 0) > 0)
  );
}

export interface ResolvedAgentOverlaySnapshot extends PersistedAgentOverlaySummary {
  readonly systemPromptAppend?: string;
  readonly artifact: {
    readonly artifactId: string;
    readonly formatVersion: 1 | 2;
    readonly manifestHash: string;
  };
}

export interface ResolvedCapabilityOverlaySnapshot {
  readonly capabilityProjectionHash: string;
  readonly artifact: {
    readonly artifactId: string;
    readonly formatVersion: 3;
    readonly manifestHash: string;
  };
}

export interface ResolvedAgentRouteSnapshot extends Omit<
  PersistedAgentRouteSnapshot,
  'agentOverlay'
> {
  readonly authAccountKey?: string;
  readonly agentOverlay?: ResolvedAgentOverlaySnapshot;
  readonly capabilityOverlay?: ResolvedCapabilityOverlaySnapshot;
}

export interface ResolvedDelegationRoute extends ResolvedAgentRouteSnapshot {
  readonly capabilityGrant?: DelegationCapabilityGrant;
}

export interface AgentRunRequest {
  readonly surface?: ManagedDelegationSurface;
  readonly delegationId: string;
  readonly runGeneration: number;
  readonly launchKey: string;
  readonly resumeSessionId?: string;
  readonly parent: DelegationParentContext;
  readonly task: AgentDelegationSpawnRequest;
  readonly route: ResolvedAgentRouteSnapshot;
  readonly cwd: string;
  readonly effectivePermission: 'read-only';
  readonly signal: AbortSignal;
  readonly transcriptStream?: { readonly target: DelegationTranscriptTarget };
}

export type DelegatedEventSink = (event: AgentDelegationEvent) => Promise<void>;

export interface NativeRunHandle {
  readonly runId: string;
}

export interface AgentSteeringRequest {
  readonly delegationId: string;
  readonly runGeneration: number;
  readonly attemptId: string;
  readonly message: string;
}

export type RunnerAvailability =
  | { readonly available: true }
  | { readonly available: false; readonly error: AgentDelegationError };

export type DelegationStopReceipt =
  | { readonly stopped: true }
  | { readonly stopped: false; readonly error: AgentDelegationError };

export interface AgentRunnerAdapter {
  readonly harnessId: string;
  readonly runtimeKind: string;
  readonly adapterVersion: string;
  canRun(route: ResolvedAgentRouteSnapshot): Promise<RunnerAvailability>;
  start(
    request: AgentRunRequest,
    sink: DelegatedEventSink,
  ): Promise<NativeRunHandle>;
  stop(
    handle: NativeRunHandle,
    reason: DelegationStopReason,
  ): Promise<DelegationStopReceipt>;
  steer?(
    handle: NativeRunHandle,
    request: AgentSteeringRequest,
  ): Promise<ChatInputAdmission>;
  close(handle: NativeRunHandle): Promise<void>;
}

export type DelegationDeliveryState =
  | { readonly status: 'unclaimed' }
  | { readonly status: 'queued'; readonly channel: 'foreground' | 'background' }
  | {
      readonly status: 'dispatching';
      readonly channel: 'foreground' | 'background';
    }
  | {
      readonly status: 'acknowledged';
      readonly channel: 'foreground' | 'background';
      readonly receiptId: string;
    }
  | {
      readonly status: 'uncertain';
      readonly channel: 'foreground' | 'background';
    }
  | {
      readonly status: 'suppressed';
      readonly reason:
        | 'parent_gone'
        | 'user_cancelled'
        | 'automatic_delivery_removed';
    };

export type DelegationDeliveryReceipt =
  | {
      readonly deliveryId: string;
      readonly status: 'acknowledged';
      readonly receiptId: string;
    }
  | { readonly deliveryId: string; readonly status: 'uncertain' };

export interface DelegationToolSurfaceAdapter<
  TCall,
  TProjection,
  TNotification,
> {
  readonly harnessId: string;
  getParentContext(call: TCall): DelegationParentContext;
  replaceTools(
    projection: TProjection,
    generation: number,
    signal: AbortSignal,
  ): Promise<{ committedGeneration: number }>;
  deliverNotification(
    parent: DelegationParentContext,
    notification: TNotification,
  ): Promise<DelegationDeliveryReceipt>;
}
