import type {
  RemoteControlChatMessage,
  RemoteControlConnectionStatus,
} from '@canopy/protocol/remote-control/shell';
import type { OrgProjectSetupProgress } from '@canopy/protocol/org-projects';
import type { PortableCloneJob } from '@canopy/protocol/clone-jobs';
import type {
  WorkspaceContext,
  WorkspaceContextState,
} from '@canopy/protocol/workspace-context';
import type {
  TerminalExitEvent,
  TerminalOutputEvent,
  TerminalRunningChangedEvent,
} from '@canopy/protocol/terminal';
import type { ManagedDelegationLifetimeChangedEvent } from '@canopy/protocol/delegation';
import type { ClaudeModSurfacePushEvent } from '@canopy/protocol/extension-ui';
import type { GatewayTurnFailure } from '@canopy/protocol/llm-gateway';

export type ChatGatewayTurnFailedEvent = DomainEventBase &
  GatewayTurnFailure & {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };

export interface DomainEventBase {
  readonly eventId?: string;
  readonly occurredAt: string;
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly baseRevision?: number;
  readonly revision?: number;
}

export interface ConnectionStatusEvent extends DomainEventBase {
  readonly status: RemoteControlConnectionStatus;
}

export type SessionSnapshotStaleEvent = DomainEventBase;

export interface ChatMessageEvent extends DomainEventBase {
  readonly scope: 'worktree' | 'standalone' | 'app_advisor';
  readonly workspaceLocalId?: string;
  readonly worktreeLocalId?: string;
  readonly chatId: string;
  readonly message: RemoteControlChatMessage;
}

export interface ChatTransientRetryEvent extends DomainEventBase {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly active: boolean;
  readonly exhausted: boolean;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly nextRetryAt: number | null;
}

export interface ChatStateRevisionEvent<
  TChange = unknown,
> extends DomainEventBase {
  readonly eventId: string;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly baseRevision: number;
  readonly revision: number;
  readonly changes: readonly TChange[];
}

export interface WorkspaceContextChangedEvent extends DomainEventBase {
  readonly reason: 'switch' | 'account-change' | 'departed' | 'organizations';
  readonly state: WorkspaceContextState;
}

export interface OrgProjectsChangedEvent extends DomainEventBase {
  readonly context: WorkspaceContext;
  readonly reason: 'catalog' | 'preference' | 'instance';
}

export interface OrgProjectSetupProgressEvent extends DomainEventBase {
  readonly progress: OrgProjectSetupProgress;
}

export type DelegationLifetimeChangedEvent =
  ManagedDelegationLifetimeChangedEvent & DomainEventBase;

export interface CloneJobsChangedEvent extends DomainEventBase {
  readonly jobs: readonly PortableCloneJob[];
}

export interface InstalledItemsChangedEvent extends DomainEventBase {
  readonly installRefreshToken?: string;
}

export interface ScriptActionsChangedEvent extends DomainEventBase {
  readonly projectId: string;
  readonly worktreeId: string;
}

export type ClaudeModSurfaceEvent = ClaudeModSurfacePushEvent & DomainEventBase;

export interface AppAdvisorChangedEvent extends DomainEventBase {
  readonly reason: 'question';
}

export interface WorktreeActivityChangedEvent extends DomainEventBase {
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly reason: 'pipelines' | 'plans' | 'hooks' | 'scripts' | 'summary';
}

export interface DomainEventMap {
  'terminal.output': TerminalOutputEvent;
  'terminal.exit': TerminalExitEvent & DomainEventBase;
  'terminal.running-changed': TerminalRunningChangedEvent & DomainEventBase;
  'connection.status': ConnectionStatusEvent;
  'session.snapshot-stale': SessionSnapshotStaleEvent;
  'onboardingTips.changed': DomainEventBase;
  'chat.message': ChatMessageEvent;
  'chat.transientRetry': ChatTransientRetryEvent;
  'chat.gatewayTurnFailed': ChatGatewayTurnFailedEvent;
  'workspace-context.changed': WorkspaceContextChangedEvent;
  'org-projects.changed': OrgProjectsChangedEvent;
  'org-projects.setup-progress': OrgProjectSetupProgressEvent;
  'delegation.lifetimeChanged': DelegationLifetimeChangedEvent;
  'scriptActions.changed': ScriptActionsChangedEvent;
  'cloneJobs.changed': CloneJobsChangedEvent;
  'installedItems.changed': InstalledItemsChangedEvent;
  'claudeMods.surface': ClaudeModSurfaceEvent;
  'appAdvisor.changed': AppAdvisorChangedEvent;
  'worktree.activityChanged': WorktreeActivityChangedEvent;
}

export type DomainEventName = keyof DomainEventMap;

export type DomainEvent<K extends DomainEventName = DomainEventName> =
  DomainEventMap[K];

export type Unsubscribe = () => void;

export interface SubscriptionFilter {
  readonly projectId?: string;
  readonly worktreeId?: string;
  readonly workspaceLocalId?: string;
  readonly worktreeLocalId?: string;
  readonly chatLocalId?: string;
  readonly terminalId?: string;
}
