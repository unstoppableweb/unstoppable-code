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
  RemoteIpcTransport,
  SecretRequestSettleParams,
  SecretRequestSettleResult,
} from '@canopy/protocol/remote-control';
import type { TerminalOutputEvent } from '@canopy/protocol/terminal';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { RemoteIpcMalformedReplyError } from './channel-client';
import type {
  WireFileTreeRoot,
  WireTrackedPlan,
  WireUpdateTrackedPlanRequest,
} from './wire';

/** The active standalone (cowork) chat work this window shows, if any. */
export interface StandaloneChatActiveWork {
  readonly chatProjectId: string | null;
  readonly workEntryId: string | null;
}

/** The file operations a host serves for a work entry outside its IPC host. */
export type ScopedFileOperations = {
  readonly [Method in 'file.read' | 'file.resolveLink' | 'file.roots']: (
    args: QueryMap[Method]['args'],
  ) => Promise<QueryMap[Method]['result']>;
} & {
  readonly 'file.save': (
    args: CommandMap['file.save']['args'],
  ) => Promise<CommandMap['file.save']['result']>;
};

/** Carry the open tabs of a base worktree into a newly branched one. */
export interface WorktreeStateForkRequest {
  readonly projectId: string;
  readonly sourceWorktreeId: string;
  readonly destinationWorktreeId: string;
}

/**
 * Host services the adapter cannot reach over the IPC transport: window
 * state, host-local behavior and the sibling client slices each host serves
 * its own way. Every member is optional except the capability set and
 * `openExternalUrl`; an absent port takes the documented default.
 */
export interface IpcCanopyClientPorts {
  /**
   * The capabilities this client reports, already narrowed for the host
   * (platform and voice, settings bridge, organization operations) and for
   * the controller (`intersectCanopyCapabilities`).
   */
  readonly capabilities: CanopyCapabilities;
  /**
   * Channels this controller may use. When set, the adapter refuses any
   * other channel before the transport with
   * `RemoteIpcChannelUnauthorizedError`. Absent: the transport's policy.
   */
  readonly authorizedChannels?: ReadonlySet<string>;
  /** Open a URL on the device the person is using. */
  readonly openExternalUrl: (url: string) => void;
  /**
   * The workspace context this window is looking at. `orgProjects.setPreference`
   * files the preference under it. Default: Personal.
   */
  readonly workspaceContext?: () => WorkspaceContext;
  /**
   * The active standalone chat work. A standalone `chat.persistTabSettings`
   * without a Work Entry id falls back to it, then to the legacy home id.
   */
  readonly standaloneChatActiveWork?: () => StandaloneChatActiveWork;
  /**
   * Whether a project id is a cowork chat target (standalone chats, App
   * Advisor, cowork workspaces). Default: only the standalone project id.
   */
  readonly isCoworkChatTarget?: (projectId: string) => boolean;
  /** Carry open tabs for `worktree.create` with `forkOpenTabs`. Absent: skipped. */
  readonly forkWorktreeState?: (
    request: WorktreeStateForkRequest,
  ) => Promise<void>;
  /**
   * A host-local, read-only file root (archived attachments) by id. It wins
   * over the host's catalog roots for reads.
   */
  readonly resolveLocalFileRoot?: (
    rootId: string,
  ) => WireFileTreeRoot | undefined;
  /**
   * File reads for a work entry the host serves elsewhere, such as a cloud
   * chat over the web core (CAN-6175). Undefined keeps the IPC reads.
   */
  readonly scopedFiles?: (
    worktreeId: string,
  ) => ScopedFileOperations | undefined;
  /**
   * Core calls on the paired computer's session (CAN-8398 4b-1). A read
   * whose operation the open session's hello listed (`lists`) goes over
   * `call` and never its channel, even after a refusal; otherwise the
   * channel serves it. Absent: the channels.
   */
  readonly core?: {
    lists(operation: string, version: number): Promise<boolean>;
    call(
      operation: string,
      version: number,
      params: unknown,
      options: { deadlineMs: number },
    ): Promise<CoreCallResult>;
  };
  /** Report a recovered, non-fatal failure. Default: dropped. */
  readonly logError?: (message: string, details: { error: unknown }) => void;
  /**
   * Observes a reply that broke its channel's contract where the adapter
   * settles a result instead of throwing (`worktree.archive` recovery), so a
   * host can record it apart from a transport failure. Default: dropped.
   */
  readonly onContractMismatch?: (error: RemoteIpcMalformedReplyError) => void;
  /** Stamps `toolFamily` on projected `tool_use` parts. Absent leaves it unset. */
  readonly toolFamilyFor?: ToolFamilyResolver;
  /**
   * Host-local `chat:event-output-reset` for transports that deliver
   * encoded `chat:event` outputs. Never tunneled; see `createChatEventSource`.
   */
  readonly requestChatEventOutputReset?: (epoch: string) => Promise<void>;
  /**
   * The transport delivers `chat:event` already decoded (the desktop preload
   * decodes once per page), so the adapter only fans out. Default: decode.
   */
  readonly chatEventsDecoded?: boolean;
  /**
   * `connection.status`. Default: the link is always active (the local
   * desktop), emitted once.
   */
  readonly subscribeConnectionStatus?: (
    handler: (event: ConnectionStatusEvent) => void,
  ) => Unsubscribe;
  /** Wraps each `terminal.output` delivery; must call `deliver`. */
  readonly observeTerminalOutput?: (
    event: TerminalOutputEvent,
    deliver: () => void,
  ) => void;
  /** ISO time for derived `occurredAt` fields. Default: now. */
  readonly now?: () => string;
  /** A fresh command id. Default: `crypto.randomUUID()`. */
  readonly randomId?: () => string;
  /**
   * Stores a composer attachment on the computer and returns its path there
   * (a remote session's `upload.put`, CAN-5985). Absent: attachment uploads
   * and sends that carry them are refused.
   */
  readonly uploadFile?: (
    fileName: string,
    bytes: Uint8Array,
  ) => Promise<string>;
  /**
   * Answers a waiting RequestSecrets form on the computer (a remote
   * session's `secret-request.settle`, U7). The values go only here, never
   * through a channel. Absent: `chat.secretRequest.settle` is refused.
   */
  readonly settleSecretRequest?: (
    params: SecretRequestSettleParams,
  ) => Promise<SecretRequestSettleResult>;
  /**
   * The controller's App Advisor surface on the same session: where the
   * computer delivers Orchestrator questions and expects their answers
   * (CAN-5985). Calls on it use the same channel authorization. Absent: the
   * Orchestrator operations are refused.
   */
  readonly appAdvisorTransport?: RemoteIpcTransport;
  /**
   * Whether the computer's open session announced Bot targets
   * (`features.bots`, CAN-7400), read at call time: the client is created
   * before its session opens. `supported` lets an Orchestrator operation
   * name a custom Bot, routed to that Bot's project; anything else, or an
   * absent port, keeps the default Bot only.
   */
  readonly botsSupport?: () => 'supported' | 'unsupported' | 'unknown';
  /**
   * Whether the computer's open session announced Archive and Unarchive of a
   * custom Bot (`features.botsArchive`, CAN-8299), read at call time.
   * Anything but `supported`, or an absent port, sends no archive request.
   */
  readonly botsArchiveSupport?: () => 'supported' | 'unsupported' | 'unknown';
  /**
   * Whether the computer's open session lists the organization's suggested
   * Bots (`features.suggestedBots`, CAN-9877), read at call time.
   */
  readonly suggestedBotsSupported?: () => boolean;
  /**
   * Whether the computer's open session reads a custom Bot's triggers
   * (`features.botTriggers`, CAN-10466), read at call time.
   */
  readonly botTriggersSupported?: () => boolean;
  /**
   * Whether the computer's open session reads a custom Bot's schedules
   * (`features.botSchedules`, CAN-10512), read at call time.
   */
  readonly botSchedulesSupported?: () => boolean;
  /**
   * Whether the computer's open session reads a Bot's work record
   * (`features.botWork`), read at call time. Absent: the client never asks.
   */
  readonly botWorkSupported?: () => boolean;
  /**
   * Whether the computer's open session announced the archive schedule
   * impact read (`features.archiveScheduleImpact`), read at call time. With
   * the port, the client serves `archiveScheduleImpact`; without it, the
   * member stays unset.
   */
  readonly archiveScheduleImpactSupported?: () => boolean;
  /**
   * Whether the computer's open session announced a chat's workflow run read
   * (`features.chatWorkflowRuns`, CAN-9286), read at call time. With the
   * port, the client serves `workflowRuns`; without it, the member stays
   * unset.
   */
  readonly chatWorkflowRunsSupported?: () => boolean;
  /**
   * Whether the computer serves an agent's Slack interest terms
   * (`features.slackInterestTerms`, CAN-9847), read at call time. With the
   * port and the `slackInterestTerms` capability, the client serves
   * `slackInterestTerms`; without either, the member stays unset.
   */
  readonly slackInterestTermsSupported?: () => boolean;
  /**
   * Whether it also announced a workflow agent's transcript read
   * (`features.chatWorkflowAgentTranscripts`, CAN-9286), read at call time.
   */
  readonly chatWorkflowAgentTranscriptsSupported?: () => boolean;
  /**
   * Whether the computer's open session takes a plan approval's revision
   * guard (`features.planApprovalRevision`, CAN-9483), read at call time.
   */
  readonly planApprovalRevisionSupported?: () => boolean;
  /**
   * Whether the computer's open session reads a file by its root and path
   * alone (`features.rootRelativeFiles`, CAN-8398), read at call time.
   */
  readonly rootRelativeFilesSupported?: () => boolean;
  /**
   * Whether the computer's open session announced voice calls
   * (`features.voiceCall`, CAN-8620), read at call time. With the port and
   * the `voiceCalls` capability, the client serves `voiceCalls`; without
   * them, the member stays unset.
   */
  readonly voiceCallsSupported?: () => boolean;
  /**
   * Whether the computer's open session checks a delivery row editor's
   * session token (protocol 31, CAN-8815), read at call time.
   */
  readonly deliveryEditTokensSupported?: () => boolean;
  /** Sibling slices served by the host. Absent members stay unset. */
  readonly transcripts?: TranscriptReadClient;
  /**
   * The host's own plan reads and writes (CAN-4165 PRs 7a and 7b): the desktop
   * reaches its local core. Absent: `plan.get`, `plan.update`, `plan.delete`
   * and a plan-exit approval's plan write use the tracked-plans channels.
   */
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
  /** A plan by id, or null when the scope has none by that id. */
  get(request: PlanRef): Promise<WireTrackedPlan | null>;
  /** The updated plan, or null when the scope has none by that id. */
  update(
    request: WireUpdateTrackedPlanRequest,
  ): Promise<WireTrackedPlan | null>;
  delete(request: PlanRef): Promise<void>;
}

/** The client `createIpcCanopyClient` returns. */
export type IpcCanopyClient = CanopyClient;
