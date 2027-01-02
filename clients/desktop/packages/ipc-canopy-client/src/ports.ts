import type {
  CanopyCapabilities,
  CanopyClient,
  CommandMap,
  ConnectionStatusEvent,
  QueryMap,
  TranscriptReadClient,
  Unsubscribe,
} from '@canopy/app-core';
import type { MarketplaceSourcesClient } from '@canopy/app-core/client';
import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type { ToolFamilyResolver } from '@canopy/agent-transcript/remote-control/persisted-chat-projection';
import type { FeedbackReportClient } from '@canopy/protocol/feedback-report';
import type {
  CoreCallResult,
  RemoteFilesOnlyFeature,
  RemoteIpcTransport,
  SecretRequestSettleParams,
  SecretRequestSettleResult,
} from '@canopy/protocol/remote-control';
import type { TerminalOutputEvent } from '@canopy/protocol/terminal';
import type {
  RemoteControlAppAdvisorChatSummary,
  RemoteControlAppAdvisorWorkEntry,
  RemoteControlEntityEnvelope,
} from '@canopy/protocol/remote-control/shell';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { RemoteIpcMalformedReplyError } from './channel-client';
import type {
  WireFileTreeRoot,
  WireTrackedPlan,
  WireUpdateTrackedPlanRequest,
} from './wire';

export interface StandaloneChatActiveWork {
  readonly chatProjectId: string | null;
  readonly workEntryId: string | null;
}

export type ScopedFileOperations = {
  readonly [Method in 'file.read' | 'file.resolveLink' | 'file.roots']: (
    args: QueryMap[Method]['args'],
  ) => Promise<QueryMap[Method]['result']>;
} & {
  readonly 'file.save': (
    args: CommandMap['file.save']['args'],
  ) => Promise<CommandMap['file.save']['result']>;
};

export interface WorktreeStateForkRequest {
  readonly projectId: string;
  readonly sourceWorktreeId: string;
  readonly destinationWorktreeId: string;
}

export interface IpcCanopyClientPorts {
  readonly capabilities: CanopyCapabilities;
  readonly authorizedChannels?: ReadonlySet<string>;
  readonly openExternalUrl: (url: string) => void;
  readonly workspaceContext?: () => WorkspaceContext;
  readonly standaloneChatActiveWork?: () => StandaloneChatActiveWork;
  readonly isCoworkChatTarget?: (projectId: string) => boolean;
  readonly forkWorktreeState?: (
    request: WorktreeStateForkRequest,
  ) => Promise<void>;
  readonly resolveLocalFileRoot?: (
    rootId: string,
  ) => WireFileTreeRoot | undefined;
  readonly scopedFiles?: (
    worktreeId: string,
  ) => ScopedFileOperations | undefined;
  readonly core?: {
    lists(operation: string, version: number): Promise<boolean>;
    call(
      operation: string,
      version: number,
      params: unknown,
      options: { deadlineMs: number },
    ): Promise<CoreCallResult>;
  };
  readonly logError?: (message: string, details: { error: unknown }) => void;
  readonly onContractMismatch?: (error: RemoteIpcMalformedReplyError) => void;
  readonly toolFamilyFor?: ToolFamilyResolver;
  readonly requestChatEventOutputReset?: (epoch: string) => Promise<void>;
  readonly chatEventsDecoded?: boolean;
  readonly subscribeConnectionStatus?: (
    handler: (event: ConnectionStatusEvent) => void,
  ) => Unsubscribe;
  readonly observeTerminalOutput?: (
    event: TerminalOutputEvent,
    deliver: () => void,
  ) => void;
  readonly now?: () => string;
  readonly randomId?: () => string;
  readonly uploadFile?: (
    fileName: string,
    bytes: Uint8Array,
  ) => Promise<string>;
  readonly settleSecretRequest?: (
    params: SecretRequestSettleParams,
  ) => Promise<SecretRequestSettleResult>;
  readonly appAdvisorTransport?: RemoteIpcTransport;
  readonly botsSupport?: () => 'supported' | 'unsupported' | 'unknown';
  readonly botsArchiveSupport?: () => 'supported' | 'unsupported' | 'unknown';
  readonly suggestedBotsSupported?: () => boolean;
  readonly botTriggersSupported?: () => boolean;
  readonly botSchedulesSupported?: () => boolean;
  readonly botWorkSupported?: () => boolean;
  readonly botModeSupported?: () => boolean;
  readonly botSignInsSupported?: () => boolean;
  readonly archiveScheduleImpactSupported?: () => boolean;
  readonly chatWorkflowRunsSupported?: () => boolean;
  readonly slackInterestTermsSupported?: () => boolean;
  readonly chatWorkflowAgentTranscriptsSupported?: () => boolean;
  readonly planApprovalRevisionSupported?: () => boolean;
  readonly rootRelativeFilesSupported?: () => boolean;
  readonly filesOnly?: () => RemoteFilesOnlyFeature | undefined;
  readonly filesOnlyRootIds?: {
    readonly isPageRoot: (rootId: string | undefined) => boolean;
    readonly toPage: (worktreeId: string, rootId: string) => string;
    readonly toComputer: (
      worktreeId: string,
      pageRootId: string,
    ) => string | undefined;
  };
  readonly hostOrigin?: {
    readonly snapshot: (
      view: QueryMap['session.snapshot']['result'],
    ) => QueryMap['session.snapshot']['result'];
    readonly admitsEvent: (event: unknown) => boolean;
    readonly admitsEntity: (entity: RemoteControlEntityEnvelope) => boolean;
    readonly admitsOrchestratorChat: (
      chat: RemoteControlAppAdvisorChatSummary,
    ) => boolean;
    readonly admitsOrchestratorEntry: (
      entry: RemoteControlAppAdvisorWorkEntry,
    ) => boolean;
    readonly admitsChatId: (chatId: string) => boolean;
  };
  readonly voiceCallsSupported?: () => boolean;
  readonly deliveryEditTokensSupported?: () => boolean;
  readonly transcripts?: TranscriptReadClient;
  readonly plans?: PlanClient;
  readonly feedback?: FeedbackReportClient;
  readonly marketplaceSources?: MarketplaceSourcesClient;
  readonly settings?: AccountOrganizationSettingsClient;
}

interface PlanRef {
  projectId: string;
  worktreeId: string;
  planId: string;
}

export interface PlanClient {
  get(request: PlanRef): Promise<WireTrackedPlan | null>;
  update(
    request: WireUpdateTrackedPlanRequest,
  ): Promise<WireTrackedPlan | null>;
  delete(request: PlanRef): Promise<void>;
}

export type IpcCanopyClient = CanopyClient;
