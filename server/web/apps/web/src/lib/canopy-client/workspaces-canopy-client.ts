import type { MarketplaceSourcesClient } from '@canopy/app-core/client';
import type { CloudTerminalControl } from '@/lib/cloud-client/terminal/cloud-terminal-runtime';
// ---------------------------------------------------------------------------
// Composite CanopyClient for the unified Chat tab: cloud workspaces (agentic
// core, always available) + the paired desktop over remote control (available
// only while a session is paired and active), behind ONE `CanopyClient` the
// shared store and UI cannot tell apart.
//
// Routing is by id namespace, not by capability guessing: every id the cloud
// snapshot builder emits is prefixed `cloud:` (`cloud:ws:<workspace>`,
// `cloud:task:<taskChat>`, `cloud:<chat>`), so a query/command carrying a
// target id has exactly one destination. Names with no target id at all
// (`workspace.create`, `pipeline.cancel`, …) declare their destination
// explicitly at the handler, so nothing falls through to the wrong child.
//
// Each child is one authority in the shared authority registry (CAN-4163):
// the `cloud:` namespace maps to the web core authority, everything else to
// the paired desktop's, and every call resolves exactly one destination
// through the registry with no failover.
//
// `session.snapshot` is the one merge point: both children are queried on
// every call and their view models concatenated (cloud workspaces first).
// An authority that errors, or a desktop whose link is not live, contributes
// no rows — nothing is cached — and its availability is reported through
// `onAuthorityAvailability` (browser module: no console, no server logger).
//
// Dispatch uses the same exhaustive typed handler registries as the other
// adapters (no `as` casts).
// ---------------------------------------------------------------------------

import type { FeedbackReportClient } from '@canopy/protocol/feedback-report';
import type { LoadedOrchestratorRemoteSettings } from '@canopy/app-state';
import type {
  CanopyCapabilities,
  CanopyClient,
  ChatWorkflowRunClient,
  ChatWorkflowRunScope,
  ClaudeModSurfaceEvent,
  CommandMap,
  CommandName,
  DomainEventMap,
  DomainEventName,
  QueryMap,
  QueryName,
  SessionViewModel,
  ShellCommandArgs,
  ExternalAgentsClient,
  SubscriptionFilter,
  Unsubscribe,
  TranscriptReadClient,
  TranscriptReadSource,
  VoiceCallChannelClient,
  VoiceModeClient,
} from '@canopy/app-core';
import type { VoiceChatTarget } from '@canopy/protocol/canopy-core';
import {
  createRemoteVoiceMode,
  type RemoteVoiceMode,
} from '@/lib/voice-mode/remote-voice-mode';
import type {
  VoiceCallPeer,
  VoiceCallPeerEvents,
} from '@/lib/voice-mode/voice-call-peer';
import { createWebRtcVoicePeer } from '@/lib/voice-mode/webrtc-voice-peer';
import { createVoiceCallPresence } from '@/lib/voice-mode/voice-call-presence';
import type { RemoteControlConnectionStatus } from '@canopy/protocol/remote-control/shell';
import {
  CanopyClientError,
  createCanopyAuthorityRegistry,
  type CanopyAuthorityConnection,
  type CanopyAuthorityRegistry,
} from '@canopy/core-client';
import { RemoteIpcChannelUnauthorizedError } from '@canopy/ipc-canopy-client';
import {
  webCoreRefused,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { alignShellToSessionViewModel } from '@/lib/canopy-client/shell-view-model';
import {
  WEB_CAPABILITIES,
  WEB_INLINE_CHECKOUT_CAPABILITIES,
} from '@/lib/canopy-client/web-capabilities';
import {
  loadArtifactShareEmailPreference,
  loadInstallUpdateEmailPreference,
  saveArtifactShareEmailPreference,
  saveInstallUpdateEmailPreference,
} from '@/lib/canopy-client/account-notification-preferences';
import { createVoiceModeCues } from '@canopy/ui-app/voice/voice-mode-cues';
import { emptyRemoteControlShellState } from '@/components/remote-control/remote-control-types';
import { buildShellCommandHandlers } from './remote-control-shell-commands';
import {
  sendOrganizationInviteViaSession,
  upgradePersonalOrganizationViaSession,
  organizationInviteStatusViaSession,
} from './organization-operations-lazy';

/** Namespace every cloud-owned local id carries. */
export const CLOUD_ID_PREFIX = 'cloud:';

/** True when `id` addresses a cloud workspace / worktree / chat. */
export function isCloudLocalId(id: string): boolean {
  return id.startsWith(CLOUD_ID_PREFIX);
}

/** Which child a call is bound for. */
type Route = 'cloud' | 'remote';

/**
 * The legacy cloud child's authority, a placeholder that serves the cloud
 * route only with the web core client off (CAN-6096 removes it with that
 * child), or before the web core connection first comes online. Online, the
 * child serves under the connection's handshake id instead (CAN-6092).
 */
export const WEB_CORE_AUTHORITY_ID = 'web-core';

/** The paired computer as one authority: its id and its direct client. */
export interface RemoteAuthority {
  readonly authorityId: string;
  readonly client: CanopyClient;
}

/** A child bound to the authority it serves; aborted once it stops serving. */
interface AuthorityEntry extends CanopyAuthorityConnection {
  readonly identity: CanopyAuthorityConnection['identity'] & {
    readonly authorityId: string;
  };
  readonly client: CanopyClient | null;
  readonly controller: AbortController;
  /** Set only on the web core connection's entry. */
  readonly webCore?: WebCoreConnection;
}

function authorityEntry(
  authorityId: string,
  profile: AuthorityEntry['identity']['profile'],
  client: CanopyClient | null,
): AuthorityEntry {
  const controller = new AbortController();
  return {
    identity: { authorityId, profile },
    signal: controller.signal,
    client,
    controller,
  };
}

/** The child that serves the cloud workspaces (see `createCloudCanopyClient`). */
export type CloudChildClient = CanopyClient & {
  ownsTerminal?(terminalId: string): boolean;
  ownsTerminalScope?(
    scope: NonNullable<CommandMap['terminal.kill']['args']['scope']>,
  ): boolean;
  readonly cloudTerminal?: CloudTerminalControl | null;
};

/** Which authority an availability report is about. */
export type AuthoritySource = Route;

export interface WorkspacesCanopyClient extends CanopyClient {
  readonly cloudTerminal: CloudTerminalControl | null;
  /** Resolve the capability set of the child that owns this local id. */
  capabilitiesFor(localId: string): CanopyCapabilities;
  /** Attach/detach the remote-control authority as pairing comes and goes. */
  setRemoteClient(remote: RemoteAuthority | null): void;
  /** Load a settings draft whose saves stay with this attachment. */
  loadRemoteOrchestratorSettings(
    authorityId: string,
  ): Promise<LoadedOrchestratorRemoteSettings | null>;
  /**
   * Latest remote-control link status, or `null` when no remote child is
   * attached. The composite does NOT relay the remote child's
   * `connection.status` onto the shared subscription channel (see
   * `subscribe`), so this accessor — with `onRemoteStatusChange` — is the
   * unambiguous source for an RC-degradation banner.
   */
  getRemoteConnectionStatus(): RemoteControlConnectionStatus | null;
  /**
   * Registers the web core connection under its handshake authority id once
   * it is online (CAN-6091). With a cloud child, that entry becomes the cloud
   * route and the placeholder leaves the registry (CAN-6092): cloud calls fail
   * closed while the connection is offline, and the cloud rows the child last
   * confirmed stay in `session.snapshot` (CAN-6093). Null restores the
   * placeholder.
   */
  setWebCore(connection: WebCoreConnection | null): void;
  /** The web core connection through the registry; null unless it is online. */
  webCoreConnection(): WebCoreConnection | null;
  /** Tear down both children (page unmount). */
  dispose(): void;
}

export interface WorkspacesCanopyClientInput {
  readonly remote: RemoteAuthority | null;
  readonly cloud: CloudChildClient | null;
  /** true while the RC session is command-eligible (status 'active'). */
  readonly isRemoteCommandEligible: () => boolean;
  /**
   * Reported after each `session.snapshot` read of an authority: the error
   * while it is offline (its rows are withheld), `null` once it answers again.
   * Optional because this module is browser-side: it has neither `console`
   * (lint) nor the server logger.
   */
  readonly onAuthorityAvailability?: (
    source: AuthoritySource,
    error: unknown,
  ) => void;
  /**
   * Called with the remote child's link status whenever it changes, and with
   * `null` when the child is detached. Counterpart of
   * `getRemoteConnectionStatus()`.
   */
  readonly onRemoteStatusChange?: (
    status: RemoteControlConnectionStatus | null,
  ) => void;
  /**
   * The app shell's External agents client. It belongs to the signed-in
   * account, not to either child, so the composite passes it through and
   * reports the capability with it.
   */
  readonly externalAgents?: ExternalAgentsClient;
  /**
   * Reports belong to the signed-in account too, so the account menu's dialog
   * works before a cloud child has bootstrapped and with no desktop paired.
   */
  readonly feedback?: FeedbackReportClient;
  /**
   * Voice mode's media side for each call (CAN-8620). Default: the
   * browser's WebRTC; tests substitute a fake.
   */
  readonly createVoicePeer?: (events: VoiceCallPeerEvents) => VoiceCallPeer;
  /**
   * Reports a voice mode failure the composer already explains. Optional
   * for the same reason as `onAuthorityAvailability`.
   */
  readonly onVoiceModeError?: (error: unknown) => void;
}

type QueryHandlers = {
  [K in QueryName]: (
    args: QueryMap[K]['args'],
  ) => Promise<QueryMap[K]['result']>;
};
type CommandHandlers = {
  [K in CommandName]: (
    args: CommandMap[K]['args'],
  ) => Promise<CommandMap[K]['result']>;
};

/** One live `subscribe` call, re-bindable as the remote child comes and goes. */
interface SubscriptionRecord {
  /** Subscribes this record's handler on an authority's child. */
  readonly attach: (entry: AuthorityEntry) => Unsubscribe | null;
  /** False for events that are routed only to the selected cloud target. */
  readonly relaysCloud: boolean;
  /** False for events the remote child must not relay (`connection.status`). */
  readonly relaysRemote: boolean;
  cloudUnsubscribe: Unsubscribe | null;
  remoteUnsubscribe: Unsubscribe | null;
}

/**
 * Which events the remote child is allowed to fan into the shared channel.
 *
 * `connection.status` is suppressed: the cloud child emits a synthetic,
 * permanent `active`, so relaying the remote link's status onto the same
 * channel makes the two indistinguishable and last-writer-wins. The remote
 * status is surfaced explicitly through `getRemoteConnectionStatus()` /
 * `onRemoteStatusChange` instead, which is also what makes the snapshot's
 * cloud-wins `connectionStatus` policy honest.
 */
const RELAYS_REMOTE: { [K in DomainEventName]: boolean } = {
  'terminal.output': false,
  'terminal.exit': false,
  'terminal.running-changed': false,
  'connection.status': false,
  'session.snapshot-stale': true,
  'onboardingTips.changed': true,
  'chat.message': true,
  // Organization projects (CAN-2944): no web producer yet (CAN-2946), and the
  // workspace context is a per-tab fact that a remote desktop must not drive.
  'workspace-context.changed': false,
  'org-projects.changed': false,
  'org-projects.setup-progress': false,
  'delegation.lifetimeChanged': true,
  // The paired computer's Orchestrator questions (direct Remote Control).
  'appAdvisor.changed': true,
  // A directly controlled computer's panel rows changed (direct Remote Control).
  'worktree.activityChanged': true,
  // A directly controlled computer's automatic-retry state (CAN-7435).
  'chat.transientRetry': true,
  'chat.gatewayTurnFailed': false,
  // A computer's script snapshot changed; the shared review
  // hook reloads on it.
  'scriptActions.changed': true,
  // The controlled computer's clone jobs changed (CAN-7433); a superseded
  // leg's pushes detach with its entry.
  'cloneJobs.changed': true,
  // The controlled computer's installed items changed (CAN-7442).
  'installedItems.changed': true,
  // Relayed by the composite itself (`localTaps`), so it knows every chat a
  // desktop drew for; cloud chats draw no Mod surface.
  'claudeMods.surface': false,
};

/**
 * Handlers the composite itself feeds, beside what its children send: a Mod
 * surface's `ended`, when the paired desktop changes under a mounted chat.
 */
type LocalTaps = {
  readonly [K in DomainEventName]?: (
    handler: (event: DomainEventMap[K]) => void,
    filter?: SubscriptionFilter,
  ) => Unsubscribe;
};

function surfaceChatKey(chat: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): string {
  return [chat.projectId, chat.worktreeId, chat.chatId].join('\u0000');
}

/**
 * Whether a directly controlled computer's Mod surface push may reach this
 * client's views. Defense in depth: never a Mod's composer request or its
 * withdrawal, which only the computer's own windows answer (the computer
 * withholds both from every controller), and never a push whose kind cannot
 * be read.
 */
function relaysRemoteSurfacePush(event: ClaudeModSurfaceEvent): boolean {
  const kind: unknown = Reflect.get(event.push, 'kind');
  return (
    typeof kind === 'string' &&
    kind !== 'composer-request' &&
    kind !== 'composer-withdraw'
  );
}

/** Optional teardown hook the concrete children (cloud / http) expose. */
interface MaybeDisposableClient {
  readonly capabilities: CanopyCapabilities;
  readonly dispose?: () => void;
}

const CLOUD_UNAVAILABLE = 'cloud workspaces are unavailable';
const REMOTE_DISCONNECTED = 'remote control is not connected';
const CLAUDE_MOD_SURFACE_UNAVAILABLE =
  'The Mod surface is unavailable on this host.';
const REMOTE_INELIGIBLE = 'remote control session is not active';
const ORG_PROJECTS_UNAVAILABLE =
  'organization projects are not available on the web portal yet (CAN-2946)';
const TERMINALS_UNAVAILABLE = 'terminals are not available on the web portal';
const REFERENCE_PREVIEWS_UNAVAILABLE =
  'reference previews are not available on the web portal yet';
const CROSS_SECTION_REORDER =
  'reordering a workspace across the cloud and remote sections is not supported';

/** Failure shape the portal adapters produce for a rejected command. */
function commandFailure(name: CommandName, reason: string): Promise<never> {
  return Promise.reject(new Error(`Portal command ${name} failed: ${reason}`));
}

function queryFailure(name: QueryName, reason: string): Promise<never> {
  return Promise.reject(new Error(`Portal query ${name} failed: ${reason}`));
}

/** First non-empty id among the payload's routing fields. */
function firstId(...candidates: readonly (string | undefined)[]): string {
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== '') return candidate;
  }
  return '';
}

/**
 * A shell command's container id: its navigation target first, then the
 * payload's project, workspace or worktree. Chat ids say nothing about the
 * host (the shell mints them), so they never route.
 */
function shellRoutingId(args: ShellCommandArgs<unknown>): string {
  const payload: unknown = args.payload;
  const read = (key: string): string | undefined => {
    if (typeof payload !== 'object' || payload === null) return undefined;
    const value: unknown = Reflect.get(payload, key);
    return typeof value === 'string' ? value : undefined;
  };
  return firstId(
    args.target?.workspaceLocalId,
    args.target?.worktreeLocalId,
    read('projectId'),
    read('projectLocalId'),
    read('workspaceId'),
    read('worktreeId'),
  );
}

/** `''` (no usable target id) falls back to the caller-declared destination. */
function routeFor(targetId: string, fallback: Route): Route {
  if (targetId === '') return fallback;
  return isCloudLocalId(targetId) ? 'cloud' : 'remote';
}

function disposeChild(client: CanopyClient): void {
  const maybeDisposable: MaybeDisposableClient = client;
  maybeDisposable.dispose?.();
}

function mergeOptionalArray<T>(
  cloud: readonly T[] | undefined,
  remote: readonly T[] | undefined,
): T[] | undefined {
  if (cloud === undefined && remote === undefined) return undefined;
  return [...(cloud ?? []), ...(remote ?? [])];
}

function mergeOptionalRecord<T>(
  cloud: Readonly<Record<string, T>> | undefined,
  remote: Readonly<Record<string, T>> | undefined,
): Record<string, T> | undefined {
  if (cloud === undefined && remote === undefined) return undefined;
  return { ...cloud, ...remote };
}

/**
 * Concatenate two view models. Ids never collide (cloud rows are namespaced),
 * so arrays concatenate and records merge; cloud comes first so its
 * workspaces head the sidebar.
 */
function mergeSnapshots(
  cloudSnapshot: SessionViewModel | null,
  remoteSnapshot: SessionViewModel | null,
): SessionViewModel {
  const cloud = cloudSnapshot ?? emptySnapshot();
  const remote = remoteSnapshot ?? emptySnapshot();
  return {
    providerUsage: remote.providerUsage,
    w5Recovery: remote.w5Recovery,
    backgroundService: remote.backgroundService,
    workspaces: [...cloud.workspaces, ...remote.workspaces],
    worktrees: [...cloud.worktrees, ...remote.worktrees],
    chatProjects: [...cloud.chatProjects, ...remote.chatProjects],
    standaloneChats: [...cloud.standaloneChats, ...remote.standaloneChats],
    scriptDescriptors: [
      ...cloud.scriptDescriptors,
      ...remote.scriptDescriptors,
    ],
    scriptRuns: [...cloud.scriptRuns, ...remote.scriptRuns],
    hookDescriptors: [...cloud.hookDescriptors, ...remote.hookDescriptors],
    hookRuns: [...cloud.hookRuns, ...remote.hookRuns],
    mcpServers: mergeOptionalArray(cloud.mcpServers, remote.mcpServers),
    plans: [...cloud.plans, ...remote.plans],
    pipelines: [...cloud.pipelines, ...remote.pipelines],
    pipelineRuns: [...cloud.pipelineRuns, ...remote.pipelineRuns],
    chatMessages: [...cloud.chatMessages, ...remote.chatMessages],
    chatTranscripts: mergeOptionalRecord(
      cloud.chatTranscripts,
      remote.chatTranscripts,
    ),
    chatSummaries: [...cloud.chatSummaries, ...remote.chatSummaries],
    todoLists: mergeOptionalArray(cloud.todoLists, remote.todoLists),
    terminalSessions: [...cloud.terminalSessions, ...remote.terminalSessions],
    terminalBuffers: { ...cloud.terminalBuffers, ...remote.terminalBuffers },
    changedFiles: { ...cloud.changedFiles, ...remote.changedFiles },
    diffSnapshots: { ...cloud.diffSnapshots, ...remote.diffSnapshots },
    prStatuses: { ...cloud.prStatuses, ...remote.prStatuses },
    fileRoots: [...cloud.fileRoots, ...remote.fileRoots],
    fileTree: { ...cloud.fileTree, ...remote.fileTree },
    fileTreeTruncated: mergeOptionalRecord(
      cloud.fileTreeTruncated,
      remote.fileTreeTruncated,
    ),
    fileTreeRevisionByRoot: mergeOptionalRecord(
      cloud.fileTreeRevisionByRoot,
      remote.fileTreeRevisionByRoot,
    ),
    filePreviews: { ...cloud.filePreviews, ...remote.filePreviews },
    worktreeSummaries: mergeOptionalArray(
      cloud.worktreeSummaries,
      remote.worktreeSummaries,
    ),
    viewMode: cloud.viewMode ?? remote.viewMode,
    refreshing: cloud.refreshing || remote.refreshing,
    // The cloud surface is the always-on one: a dropped RC link must not make
    // the whole tab look disconnected. The remote link's status is reported
    // out-of-band through `getRemoteConnectionStatus()` /
    // `onRemoteStatusChange` (the composite suppresses the remote child's
    // `connection.status` relay so the two can never be confused on the shared
    // channel). With no cloud child there is nothing always-on to speak for,
    // so the remote status stands.
    connectionStatus: cloudSnapshot
      ? cloud.connectionStatus
      : remote.connectionStatus,
  };
}

function emptySnapshot(): SessionViewModel {
  return alignShellToSessionViewModel(emptyRemoteControlShellState('active'));
}

class WorkspacesCanopyClientImpl implements WorkspacesCanopyClient {
  get archiveScheduleImpact(): CanopyClient['archiveScheduleImpact'] {
    const impact =
      this.remoteConnectionStatus === 'active' && this.isRemoteCommandEligible()
        ? this.remote?.archiveScheduleImpact
        : undefined;
    if (!impact) return undefined;
    // Only the paired computer's projects: a cloud task has no local
    // schedules. Cached per child, so callers can depend on its identity.
    if (this.archiveScheduleImpactView?.source !== impact) {
      this.archiveScheduleImpactView = {
        source: impact,
        view: {
          ...impact,
          supports: (projectId) =>
            !isCloudLocalId(projectId) && impact.supports(projectId),
        },
      };
    }
    return this.archiveScheduleImpactView.view;
  }

  private archiveScheduleImpactView:
    | {
        readonly source: NonNullable<CanopyClient['archiveScheduleImpact']>;
        readonly view: NonNullable<CanopyClient['archiveScheduleImpact']>;
      }
    | undefined;

  get autoDeleteAttentionReceipts(): CanopyClient['autoDeleteAttentionReceipts'] {
    return this.remote?.autoDeleteAttentionReceipts;
  }

  openExternalUrl(url: string): void {
    window.open(url, '_blank', 'noopener');
  }

  readonly transcripts: TranscriptReadClient = {
    delegationPage: (request, signal) => {
      const child = this.transcriptOwner(request, 'delegationTranscriptReads');
      return (
        child?.delegationPage(request, signal) ??
        Promise.resolve({ ok: false, kind: 'unavailable' })
      );
    },
    content: (request, signal) => {
      // A primary target needs primary content reads. A delegate's logical
      // field read stays inside the child's stream, so it comes with block
      // reads (CAN-7432); any other delegate read with transcript reads.
      const child = this.transcriptOwner(
        request,
        request.target.kind === 'primary'
          ? 'primaryContentReads'
          : request.fieldSource === 'logical'
            ? 'delegationBlockReads'
            : 'delegationTranscriptReads',
      );
      return (
        child?.content(request, signal) ??
        Promise.resolve({ ok: false, kind: 'unavailable' })
      );
    },
    blocks: (request, signal) => {
      const child = this.transcriptOwner(request, 'delegationBlockReads');
      return (
        child?.blocks(request, signal) ??
        Promise.resolve({ ok: false, kind: 'unavailable' })
      );
    },
  };

  /**
   * A chat's workflow run (CAN-9286): read from the controlled computer, for
   * that computer's chats only. A cloud chat's run, or a scope that mixes
   * cloud and computer ids, reads as unsupported.
   */
  readonly workflowRuns: ChatWorkflowRunClient = {
    supports: (scope) => this.workflowRunOwner(scope)?.supports(scope) === true,
    read: async (scope, runId) => {
      const owner = this.workflowRunOwner(scope);
      const entry = this.remoteEntry;
      if (!owner || !entry) return { kind: 'unsupported' };
      const generation = this.remoteInventoryGeneration;
      const result = await owner.read(scope, runId);
      // A reply from a computer since detached or reconnected isn't this
      // selection's run, as for the snapshot read.
      return entry.signal.aborted ||
        generation !== this.remoteInventoryGeneration
        ? { kind: 'failed' }
        : result;
    },
    agentTranscripts: {
      supports: (scope) =>
        this.workflowRunOwner(scope)?.agentTranscripts?.supports(scope) ===
        true,
      read: async (scope, runId, agentId) => {
        const agents = this.workflowRunOwner(scope)?.agentTranscripts;
        const entry = this.remoteEntry;
        if (!agents || !entry) return { kind: 'unsupported' };
        const generation = this.remoteInventoryGeneration;
        const result = await agents.read(scope, runId, agentId);
        // As for the run: a reply from a computer since detached or
        // reconnected isn't this selection's agent.
        return entry.signal.aborted ||
          generation !== this.remoteInventoryGeneration
          ? { kind: 'failed' }
          : result;
      },
    },
  };

  /**
   * Voice mode (CAN-8620): a voice call to the controlled computer, which
   * runs the conversation in the composer's chat. Offered only in that
   * computer's chats, while its session is live, may take commands and
   * announces voice calls; never in a cloud chat.
   */
  private readonly voiceModeOfferListeners = new Set<() => void>();
  private readonly voiceModeSession: RemoteVoiceMode;
  readonly voiceMode: VoiceModeClient;

  private voiceModeOffered(target: VoiceChatTarget | null): boolean {
    if (target === null) return false;
    if (
      [target.projectId, target.worktreeId, target.chatId].some(isCloudLocalId)
    )
      return false;
    // A composer whose session runs, or just ended with a failure, keeps its
    // controls while the link is down, so the person sees why or can stop.
    return (
      this.remoteVoiceCalls() !== null || this.voiceModeSession.concerns(target)
    );
  }

  /** The controlled computer's call signaling while it may take a call. */
  private remoteVoiceCalls(): VoiceCallChannelClient | null {
    const remote = this.destination('remote');
    const calls =
      remote?.capabilities.voiceCalls === true ? remote.voiceCalls : undefined;
    return calls !== undefined &&
      calls.supported() &&
      this.remoteConnectionStatus === 'active' &&
      this.isRemoteCommandEligible()
      ? calls
      : null;
  }

  private notifyVoiceModeOffers(): void {
    for (const listener of this.voiceModeOfferListeners) listener();
  }

  private workflowRunOwner(
    scope: ChatWorkflowRunScope,
  ): ChatWorkflowRunClient | undefined {
    if (Object.values(scope).some(isCloudLocalId)) return undefined;
    if (this.capabilitiesFor(scope.worktreeId).chatWorkflowRuns !== true)
      return undefined;
    return this.destination('remote')?.workflowRuns;
  }

  private transcriptOwner(
    source: TranscriptReadSource,
    capability:
      | 'delegationTranscriptReads'
      | 'delegationBlockReads'
      | 'primaryContentReads',
  ): TranscriptReadClient | undefined {
    if (this.capabilitiesFor(source.scope.worktreeId)[capability] !== true)
      return undefined;
    const ids = Object.values(source.scope);
    // A cloud chat's delegates read over the cloud child (CAN-6303); a scope
    // that mixes cloud and Portal ids belongs to neither.
    if (ids.every(isCloudLocalId)) return this.cloud?.transcripts;
    if (ids.some(isCloudLocalId)) return undefined;
    return this.destination('remote')?.transcripts;
  }

  get mcpRemoval(): CanopyClient['mcpRemoval'] {
    return this.isRemoteCommandEligible() &&
      this.remote?.capabilities.mcpRemoval === true
      ? this.remote.mcpRemoval
      : undefined;
  }

  /**
   * The controlled computer's harness setup (gap 1 of CAN-6718), only while
   * its leg is live and may take commands. Cloud chats have no harnesses.
   */
  get harnessSetup(): CanopyClient['harnessSetup'] {
    return this.remoteLive('harnessSetup')
      ? this.remote?.harnessSetup
      : undefined;
  }

  /**
   * The paired computer's Bot registry (BOTS-08), read-only (CAN-8318).
   * Cloud chats keep no Bots. The direct child reads it only from a
   * computer that announces Bots, and answers its last list read-only while
   * the computer is offline, so this is not gated on the live leg.
   */
  get bots(): CanopyClient['bots'] {
    return this.remote?.capabilities.bots === true
      ? this.remote.bots
      : undefined;
  }

  /**
   * An agent's Slack interest terms on the controlled computer (CAN-9847),
   * only while its leg is live and may take commands. Cloud chats have none.
   */
  get slackInterestTerms(): CanopyClient['slackInterestTerms'] {
    return this.remoteLive('slackInterestTerms')
      ? this.remote?.slackInterestTerms
      : undefined;
  }

  get sharedMultiRepo(): CanopyClient['sharedMultiRepo'] {
    return this.isRemoteCommandEligible() &&
      this.remote?.capabilities.sharedMultiRepo === true
      ? this.remote.sharedMultiRepo
      : undefined;
  }

  get feedback(): FeedbackReportClient | undefined {
    return (
      this.accountFeedback ?? this.cloud?.feedback ?? this.remote?.feedback
    );
  }

  get marketplaceSources(): MarketplaceSourcesClient | undefined {
    const cloud = this.cloud;
    if (
      cloud?.capabilities.marketplaceSources === true &&
      cloud.marketplaceSources
    )
      return cloud.marketplaceSources;
    const remote = this.remote;
    return remote?.capabilities.marketplaceSources === true
      ? remote.marketplaceSources
      : undefined;
  }

  get billing(): import('@canopy/app-core').BillingClient | undefined {
    return this.cloud?.capabilities.inlineCheckout === true
      ? this.cloud.billing
      : this.remote?.capabilities.inlineCheckout === true
        ? this.remote.billing
        : undefined;
  }
  /** Own provider keys are an account setting, served by the cloud child. */
  get providerKeys():
    | import('@canopy/app-core').ProviderKeysClient
    | undefined {
    return this.cloud?.providerKeys;
  }
  // The union across both children. Non-row-scoped consumers (panel gating,
  // Overview, and WorktreeTopBar) need the full web surface; row
  // consumers resolve the owning child's narrower set through
  // `capabilitiesFor`.
  get capabilities(): CanopyCapabilities {
    const cloud = this.cloud?.capabilities;
    const remote = this.remote?.capabilities;
    const sidebarActivityMode =
      remote?.sidebarActivityMode === true &&
      this.remoteConnectionStatus === 'active' &&
      this.isRemoteCommandEligible();
    // Script review is the controlled computer's; cloud chats have none. It
    // follows the leg, not its eligibility: this getter is read during render,
    // and a reconnect flap must not unmount an open review or drop notice
    // polls. `routeCommand` refuses writes while the leg is ineligible.
    const scriptActions = remote?.scriptActions === true;
    // The controlled computer's clone jobs (CAN-7433): rows and their Cancel
    // and Dismiss, only while the leg is live and may take commands.
    const cloneJobs = this.remoteCloneJobsAvailable();
    // The controlled computer's installed items and plugin installs
    // (CAN-7442), on the same terms: status changes are writes, so a
    // view-only leg keeps the synced inventory read-only.
    const installedItemStatus = this.remoteLive('installedItemStatus');
    const installedItemUninstall = this.remoteLive('installedItemUninstall');
    const marketplacePluginInstall = this.remoteLive(
      'marketplacePluginInstall',
    );
    // The controlled computer's archive recovery list (CAN-7439), only while
    // the leg is live and may take commands: `routeCommand` refuses the list
    // (a read modeled as a command) otherwise, which would read as a failed
    // check. Cloud reports none; cloud workspaces are not recovery workspaces.
    const worktreeRecoveryReads = this.remoteRecoveryReadsAvailable();
    // The controlled computer's agents' Slack interest terms (CAN-9847), only
    // while the leg is live and may take commands: a removal is a write.
    // Cloud chats keep none, so their settings show no Slack tab.
    const slackInterestTerms = this.slackInterestTerms !== undefined;
    // Its recovery actions (CAN-7444): Resolve, Finish and pending-recovery
    // discard, and the recovery-aware discard and Try again. They mean
    // nothing without the list, so both follow it and are never reported on
    // a dead or view-only leg.
    const worktreeRecoveryResolution =
      worktreeRecoveryReads && remote?.worktreeRecoveryResolution === true;
    const worktreeRecoverySetAside =
      worktreeRecoveryResolution && remote?.worktreeRecoverySetAside === true;
    const worktreeRecovery =
      worktreeRecoveryReads && this.remoteLive('worktreeRecovery');
    if (
      remote?.itemGrouping !== true &&
      cloud?.itemGrouping !== true &&
      remote?.personalOrganizationUpgrade !== true &&
      cloud?.personalOrganizationUpgrade !== true &&
      remote?.organizationInvites !== true &&
      cloud?.organizationInvites !== true &&
      remote?.personalProjectConversion !== true &&
      remote?.delegationLifetimeStatusReads !== true &&
      cloud?.delegationLifetimeStatusReads !== true &&
      remote?.delegationLifetimeLimitExtension !== true &&
      cloud?.delegationLifetimeLimitExtension !== true &&
      remote?.backgroundTaskStop !== true &&
      cloud?.backgroundTaskStop !== true &&
      remote?.nativeSubagentInterrupt !== true &&
      cloud?.nativeSubagentInterrupt !== true &&
      remote?.chatVisuals !== true &&
      remote?.onboardingTips !== true &&
      remote?.claudeModAdmission !== true &&
      remote?.claudeModSurface !== true &&
      remote?.suggestions !== true &&
      remote?.lifecycleJournalQuarantine !== true &&
      remote?.worktreeDiscard !== true &&
      !worktreeRecovery &&
      !worktreeRecoveryResolution &&
      !worktreeRecoverySetAside &&
      remote?.projectDeletionDiscard !== true &&
      remote?.appAdvisorChats !== true &&
      remote?.worktreeActivityRows !== true &&
      remote?.archivedWorkEntries !== true &&
      remote?.voiceCalls !== true &&
      cloud?.providerApiKeys !== true &&
      !scriptActions &&
      !cloneJobs &&
      !installedItemStatus &&
      !installedItemUninstall &&
      !marketplacePluginInstall &&
      !worktreeRecoveryReads &&
      !slackInterestTerms &&
      this.feedback === undefined &&
      this.marketplaceSources === undefined &&
      this.billing === undefined &&
      this.externalAgents === undefined &&
      this.sharedMultiRepo === undefined &&
      this.harnessSetup === undefined &&
      !sidebarActivityMode
    )
      return WEB_CAPABILITIES;
    return {
      mcpRemoval: this.mcpRemoval !== undefined,
      mcpRemovalForce:
        this.mcpRemoval !== undefined &&
        this.remote?.capabilities.mcpRemovalForce === true,
      ...WEB_CAPABILITIES,
      ...(this.feedback ? { feedbackReports: true } : {}),
      ...(this.sharedMultiRepo ? { sharedMultiRepo: true } : {}),
      ...(this.harnessSetup ? { harnessSetup: true } : {}),
      ...(this.externalAgents === undefined ? {} : { externalAgents: true }),
      ...(this.marketplaceSources
        ? {
            marketplaceSources: true,
            marketplaceSourceAdd:
              (this.marketplaceSources === this.cloud?.marketplaceSources
                ? cloud?.marketplaceSourceAdd
                : remote?.marketplaceSourceAdd) === true &&
              typeof this.marketplaceSources.createAddSession === 'function',
          }
        : {}),
      ...(sidebarActivityMode ? { sidebarActivityMode: true } : {}),
      ...(this.billing === undefined ? {} : WEB_INLINE_CHECKOUT_CAPABILITIES),
      ...(remote?.itemGrouping === true || cloud?.itemGrouping === true
        ? { itemGrouping: true }
        : {}),
      ...(cloud?.personalOrganizationUpgrade === true ||
      remote?.personalOrganizationUpgrade === true
        ? { personalOrganizationUpgrade: true }
        : {}),
      ...(cloud?.organizationInvites === true ||
      remote?.organizationInvites === true
        ? { organizationInvites: true }
        : {}),
      ...(remote?.personalProjectConversion === true
        ? { personalProjectConversion: true }
        : {}),
      ...(remote?.delegationLifetimeStatusReads === true ||
      cloud?.delegationLifetimeStatusReads === true
        ? { delegationLifetimeStatusReads: true }
        : {}),
      ...(remote?.delegationLifetimeLimitExtension === true ||
      cloud?.delegationLifetimeLimitExtension === true
        ? { delegationLifetimeLimitExtension: true }
        : {}),
      // Shared rows render Stop only for a task their host targets; the
      // Portal's rows never do, so the cloud leg's stops stay its own.
      ...(remote?.backgroundTaskStop === true ||
      cloud?.backgroundTaskStop === true
        ? { backgroundTaskStop: true }
        : {}),
      ...(remote?.nativeSubagentInterrupt === true ||
      cloud?.nativeSubagentInterrupt === true
        ? { nativeSubagentInterrupt: true }
        : {}),
      ...(remote?.chatVisuals === true ? { chatVisuals: true } : {}),
      ...(remote?.watchedGitHubItems === true
        ? { watchedGitHubItems: true }
        : {}),
      ...(remote?.chatWatchers === true ? { chatWatchers: true } : {}),
      // Tip dismissals live on the paired desktop; cloud chats keep none.
      ...(remote?.onboardingTips === true ? { onboardingTips: true } : {}),
      // Mod admission is the paired desktop's; cloud chats load no Mods.
      ...(remote?.claudeModAdmission === true
        ? { claudeModAdmission: true }
        : {}),
      // So is a Mod's surface: only the paired desktop's Claude chats draw one.
      ...(remote?.claudeModSurface === true ? { claudeModSurface: true } : {}),
      // Suggestion preferences are the paired desktop's; cloud chats keep none.
      ...(remote?.suggestions === true ? { suggestions: true } : {}),
      // The journal is the paired desktop's; cloud workspaces keep none.
      ...(remote?.lifecycleJournalQuarantine === true
        ? { lifecycleJournalQuarantine: true }
        : {}),
      // Discard is the paired desktop's; cloud worktrees keep their own removal.
      ...(remote?.worktreeDiscard === true ? { worktreeDiscard: true } : {}),
      ...(worktreeRecovery ? { worktreeRecovery: true } : {}),
      ...(worktreeRecoveryResolution
        ? { worktreeRecoveryResolution: true }
        : {}),
      ...(worktreeRecoverySetAside ? { worktreeRecoverySetAside: true } : {}),
      ...(remote?.projectDeletionDiscard === true
        ? { projectDeletionDiscard: true }
        : {}),
      // A directly controlled computer serves its Orchestrator (CAN-5985).
      ...(remote?.appAdvisorChats === true ? { appAdvisorChats: true } : {}),
      // ...and its Bot registry, read-only (BOTS-08, CAN-8318).
      ...(remote?.bots === true && this.remote?.bots !== undefined
        ? { bots: true }
        : {}),
      // ...and its worktrees' panel rows (CAN-5985).
      ...(remote?.worktreeActivityRows === true
        ? { worktreeActivityRows: true }
        : {}),
      // ...and its cowork projects' archive overview (CAN-5986).
      ...(remote?.archivedWorkEntries === true
        ? { archivedWorkEntries: true }
        : {}),
      // Voice mode calls the controlled computer (CAN-8620); each composer
      // asks `voiceMode.offers` whether its chat can take one now.
      ...(remote?.voiceCalls === true ? { voiceMode: true } : {}),
      ...(scriptActions ? { scriptActions: true } : {}),
      ...(cloneJobs ? { cloneJobs: true } : {}),
      // Own provider keys are the cloud account's (CAN-7502); a paired
      // desktop never saves one.
      ...(cloud?.providerApiKeys === true ? { providerApiKeys: true } : {}),
      ...(installedItemStatus ? { installedItemStatus: true } : {}),
      ...(installedItemUninstall ? { installedItemUninstall: true } : {}),
      ...(marketplacePluginInstall ? { marketplacePluginInstall: true } : {}),
      ...(worktreeRecoveryReads ? { worktreeRecoveryReads: true } : {}),
      ...(slackInterestTerms ? { slackInterestTerms: true } : {}),
    };
  }

  private remoteCloneJobsAvailable(): boolean {
    return this.remoteLive('cloneJobs');
  }

  /**
   * A remote capability that is on only while the leg is live and may take
   * commands (CAN-7433, CAN-7442, CAN-7444).
   */
  private remoteLive(
    capability:
      | 'cloneJobs'
      | 'harnessSetup'
      | 'installedItemStatus'
      | 'installedItemUninstall'
      | 'marketplacePluginInstall'
      | 'slackInterestTerms'
      | 'worktreeRecovery',
  ): boolean {
    return (
      this.remote?.capabilities[capability] === true &&
      this.remoteConnectionStatus === 'active' &&
      this.isRemoteCommandEligible()
    );
  }

  private remoteRecoveryReadsAvailable(): boolean {
    return (
      this.remote?.capabilities.worktreeRecoveryReads === true &&
      this.remoteConnectionStatus === 'active' &&
      this.isRemoteCommandEligible()
    );
  }

  capabilitiesFor(localId: string): CanopyCapabilities {
    const owner = isCloudLocalId(localId) ? this.cloud : this.remote;
    return (
      owner?.capabilitiesFor?.(localId) ??
      owner?.capabilities ??
      WEB_CAPABILITIES
    );
  }

  get cloudTerminal(): CloudTerminalControl | null {
    return this.cloud?.cloudTerminal ?? null;
  }

  readonly externalAgents: ExternalAgentsClient | undefined;
  private readonly accountFeedback: FeedbackReportClient | undefined;
  private readonly cloud: CloudChildClient | null;
  private readonly cloudEntry: AuthorityEntry;
  private remoteEntry: AuthorityEntry | null = null;
  private webCore: WebCoreConnection | null = null;
  private webCoreEntry: AuthorityEntry | null = null;
  /** The connection has been online or offline at least once. */
  private webCoreSettled = false;
  private webCoreUnsubscribe: Unsubscribe | null = null;
  private readonly registry: CanopyAuthorityRegistry<AuthorityEntry>;
  private readonly isRemoteCommandEligible: () => boolean;
  private readonly onAuthorityAvailability?: (
    source: AuthoritySource,
    error: unknown,
  ) => void;
  private readonly onRemoteStatusChange?: (
    status: RemoteControlConnectionStatus | null,
  ) => void;

  /** Remote link status, tracked out-of-band (never on the shared channel). */
  private remoteConnectionStatus: RemoteControlConnectionStatus | null = null;
  private remoteInventoryGeneration = 0;
  private remoteStatusUnsubscribe: Unsubscribe | null = null;

  private readonly subscriptions = new Set<SubscriptionRecord>();
  private readonly onboardingTipsSourceListeners = new Set<() => void>();
  private readonly onboardingTipsChangeHandlers = new Set<
    (event: DomainEventMap['onboardingTips.changed']) => void
  >();
  private readonly suggestionsSourceListeners = new Set<() => void>();
  private readonly surfaceHandlers = new Map<
    (event: ClaudeModSurfaceEvent) => void,
    SubscriptionFilter | undefined
  >();
  /**
   * Chats the paired desktop sent a surface update for, or a surface command
   * went to it for, by key: what the composite must tell when it changes.
   */
  private readonly surfaceChats = new Map<
    string,
    { projectId: string; worktreeId: string; chatId: string }
  >();
  /** The composite's one subscription on the desktop child's surface. */
  private remoteSurfaceUnsubscribe: Unsubscribe | null = null;
  private readonly localTaps: LocalTaps = {
    'onboardingTips.changed': (handler) => {
      this.onboardingTipsChangeHandlers.add(handler);
      return (): void => {
        this.onboardingTipsChangeHandlers.delete(handler);
      };
    },
    'claudeMods.surface': (handler, filter) => {
      this.surfaceHandlers.set(handler, filter);
      if (this.remoteSurfaceUnsubscribe === null && this.remoteEntry) {
        this.watchRemoteSurface(this.remoteEntry);
      }
      return (): void => {
        this.surfaceHandlers.delete(handler);
        if (this.surfaceHandlers.size === 0) this.unwatchRemoteSurface();
      };
    },
  };

  constructor(input: WorkspacesCanopyClientInput) {
    this.cloud = input.cloud;
    // The cloud route is the primary: the placeholder until the web core
    // connects (`setWebCore`). Without a cloud child it stays registered but
    // disconnected, so cloud-bound calls fail instead of moving elsewhere.
    // Snapshots and events read the child through this entry either way.
    this.cloudEntry = authorityEntry(
      WEB_CORE_AUTHORITY_ID,
      'core+worker',
      input.cloud,
    );
    this.registry = createCanopyAuthorityRegistry({ primary: this.cloudEntry });
    if (input.cloud === null) this.cloudEntry.controller.abort();
    this.isRemoteCommandEligible = input.isRemoteCommandEligible;
    this.onAuthorityAvailability = input.onAuthorityAvailability;
    this.onRemoteStatusChange = input.onRemoteStatusChange;
    this.externalAgents = input.externalAgents;
    this.accountFeedback = input.feedback;
    const reportVoiceModeError = input.onVoiceModeError ?? ((): void => {});
    this.voiceModeSession = createRemoteVoiceMode({
      calls: () => this.remoteVoiceCalls(),
      createPeer: input.createVoicePeer ?? createWebRtcVoicePeer,
      newCallId: newVoiceCallId,
      reportError: reportVoiceModeError,
      presence: createVoiceCallPresence(),
      // The same sounds desktop voice mode plays, where the page can play
      // sound at all.
      ...(typeof AudioContext === 'undefined'
        ? {}
        : { cues: createVoiceModeCues(reportVoiceModeError) }),
    });
    const session = this.voiceModeSession;
    // Only the shared voice mode members; the session's link hooks stay here.
    this.voiceMode = {
      snapshot: () => session.snapshot(),
      subscribe: (listener) => session.subscribe(listener),
      level: () => session.level(),
      outputLevel: () => session.outputLevel(),
      answerProposal: (send) => session.answerProposal(send),
      dismissFailure: () => session.dismissFailure(),
      attach: (composer) => session.attach(composer),
      start: (composer) => session.start(composer),
      stop: () => session.stop(),
      setMuted: (muted) => session.setMuted(muted),
      interrupt: () => session.interrupt(),
      onHomeTurn: (listener) => session.onHomeTurn(listener),
      continueInNextChat: () => session.continueInNextChat(),
      reportHomeSend: (outcome) => session.reportHomeSend(outcome),
      offers: (target) => this.voiceModeOffered(target),
      subscribeOffers: (listener) => {
        this.voiceModeOfferListeners.add(listener);
        return (): void => {
          this.voiceModeOfferListeners.delete(listener);
        };
      },
    };
    if (input.remote) this.attachRemote(input.remote);
  }

  private get remote(): CanopyClient | null {
    return this.remoteEntry?.client ?? null;
  }

  private attachRemote(remote: RemoteAuthority): AuthorityEntry {
    const entry = authorityEntry(remote.authorityId, 'core', remote.client);
    this.registry.add(entry);
    this.remoteEntry = entry;
    this.watchRemoteStatus(entry, remote.client);
    return entry;
  }

  /** The one place a route maps to an authority id. */
  private authorityIdFor(route: Route): string | null {
    if (route === 'cloud')
      return this.placeholderFenced() ? null : this.registry.primaryAuthorityId;
    return this.remoteEntry?.identity.authorityId ?? null;
  }

  /**
   * An offline start (CAN-6092): the connection settled without ever coming
   * online, so the placeholder no longer serves, and no cloud row is listed.
   */
  private placeholderFenced(): boolean {
    return (
      this.webCore !== null && this.webCoreSettled && this.webCoreEntry === null
    );
  }

  /** The route's child, resolved through the registry; never a failover. */
  private destination(route: Route): CanopyClient | null {
    const authorityId = this.authorityIdFor(route);
    if (authorityId === null) return null;
    try {
      return this.registry.resolve({ mode: 'authority', authorityId }).client
        .client;
    } catch (error) {
      if (error instanceof CanopyClientError) return null;
      throw error;
    }
  }

  /**
   * The composite's own `connection.status` subscription on the remote child.
   * Kept off the shared channel; it is the feed for the accessor + callback.
   */
  private watchRemoteStatus(entry: AuthorityEntry, client: CanopyClient): void {
    this.remoteStatusUnsubscribe = client.subscribe(
      'connection.status',
      (event) => {
        if (entry.signal.aborted) return;
        const changed = this.remoteConnectionStatus !== event.status;
        if (changed) this.remoteInventoryGeneration++;
        this.remoteConnectionStatus = event.status;
        this.onRemoteStatusChange?.(event.status);
        if (changed) {
          // A session that ended has no call left on the computer (CAN-8620).
          // A reconnecting one keeps the call: the call's media has its own
          // connection, and the computer's end event or the peer's failure
          // ends it if the session doesn't come back.
          if (event.status === 'inactive' || event.status === 'ended')
            this.voiceModeSession.connectionLost();
          this.notifyVoiceModeOffers();
        }
        // Remote link status stays off the shared connection stream. Recover
        // preference commits missed offline through the narrow invalidation.
        if (changed && event.status === 'active') {
          for (const handler of this.onboardingTipsChangeHandlers) {
            handler({ occurredAt: event.occurredAt });
          }
        }
      },
    );
  }

  private unwatchRemoteStatus(): void {
    this.remoteInventoryGeneration++;
    this.remoteStatusUnsubscribe?.();
    this.remoteStatusUnsubscribe = null;
    this.remoteConnectionStatus = null;
    // Detaching (another computer, or the page closing): hang up, so the
    // computer doesn't hold the call until its media times out.
    this.voiceModeSession.stop();
  }

  // -------------------------------------------------------------------------
  // Routing
  // -------------------------------------------------------------------------

  private routeQuery<K extends QueryName>(
    name: K,
    targetId: string,
    args: QueryMap[K]['args'],
    fallback: Route,
  ): Promise<QueryMap[K]['result']> {
    const route = routeFor(targetId, fallback);
    const client = this.destination(route);
    if (client) return client.query(name, args);
    return queryFailure(
      name,
      route === 'cloud' ? CLOUD_UNAVAILABLE : REMOTE_DISCONNECTED,
    );
  }

  private routeCommand<K extends CommandName>(
    name: K,
    targetId: string,
    args: CommandMap[K]['args'],
    fallback: Route,
  ): Promise<CommandMap[K]['result']> {
    // Group commands honor the target workspace's own capability, so a cloud
    // workspace that reports grouping unavailable stays read-only here too.
    if (name.startsWith('sidebar.itemGroups.')) {
      if (this.capabilitiesFor(targetId).itemGrouping !== true)
        return commandFailure(
          name,
          'Sidebar item grouping is unavailable on this host.',
        );
    }
    const route = routeFor(targetId, fallback);
    const client = this.destination(route);
    if (!client)
      return commandFailure(
        name,
        route === 'cloud' ? CLOUD_UNAVAILABLE : REMOTE_DISCONNECTED,
      );
    if (route === 'remote' && !this.isRemoteCommandEligible()) {
      return commandFailure(name, REMOTE_INELIGIBLE);
    }
    return client.command(name, args);
  }

  async loadRemoteOrchestratorSettings(
    authorityId: string,
  ): Promise<LoadedOrchestratorRemoteSettings | null> {
    const entry = this.remoteEntry;
    if (entry?.identity.authorityId !== authorityId) return null;
    const client = this.destination('remote');
    if (!client) return null;
    const { signal } = entry;
    const settings = await client.query('appAdvisor.settings.get', {});
    if (!settings || signal.aborted) return null;
    return {
      settings,
      signal,
      save: async (patch) => {
        signal.throwIfAborted();
        if (!this.isRemoteCommandEligible()) {
          return commandFailure('appAdvisor.settings.save', REMOTE_INELIGIBLE);
        }
        const revision = await client.command(
          'appAdvisor.settings.save',
          patch,
        );
        signal.throwIfAborted();
        return revision;
      },
    };
  }

  private async mergedSnapshot(
    args: QueryMap['session.snapshot']['args'],
  ): Promise<SessionViewModel> {
    const inventoryRemote = this.remoteEntry;
    const inventoryGeneration = this.remoteInventoryGeneration;
    if (
      args.includeChatSummaries === true &&
      this.capabilities.sidebarActivityMode !== true
    )
      throw new Error('Complete Activity inventory is unavailable.');
    // Both legs run on every call. `args` passes through unchanged — both
    // children serve their whole shell regardless of scope.
    const [cloud, remote] = await Promise.all([
      this.placeholderFenced()
        ? Promise.resolve(null)
        : this.authoritySnapshot('cloud', this.cloudEntry, args),
      inventoryRemote
        ? this.authoritySnapshot('remote', inventoryRemote, args)
        : Promise.resolve(null),
    ]);
    const remoteIsCurrent =
      inventoryRemote === this.remoteEntry &&
      inventoryGeneration === this.remoteInventoryGeneration;
    if (
      args.includeChatSummaries === true &&
      (!remoteIsCurrent || this.capabilities.sidebarActivityMode !== true)
    )
      throw new Error('Complete Activity inventory was superseded.');
    // A desktop whose link is not live is offline: its rows are withheld, as
    // `admitRemoteControlLeg` withholds them from the sidebar.
    const remoteLive =
      remoteIsCurrent &&
      remote?.connectionStatus === 'active' &&
      (this.remoteConnectionStatus === null ||
        this.remoteConnectionStatus === 'active');
    const snapshot = mergeSnapshots(cloud, remoteLive ? remote : null);
    if (cloud === null && remote !== null && remoteIsCurrent)
      snapshot.connectionStatus =
        this.remoteConnectionStatus ?? remote.connectionStatus;
    // Account quotas leave with the live link and with command eligibility.
    if (!this.isRemoteCommandEligible() || !remoteLive)
      snapshot.providerUsage = undefined;
    return snapshot;
  }

  /** One authority's snapshot, or `null` while it is offline or superseded. */
  private async authoritySnapshot(
    source: AuthoritySource,
    entry: AuthorityEntry,
    args: QueryMap['session.snapshot']['args'],
  ): Promise<SessionViewModel | null> {
    const client = entry.client;
    if (client === null) return null;
    const generation = this.remoteInventoryGeneration;
    const isCurrent = (): boolean =>
      !entry.signal.aborted &&
      (source === 'cloud' || generation === this.remoteInventoryGeneration);
    try {
      const snapshot = await client.query('session.snapshot', args);
      if (!isCurrent()) return null;
      this.onAuthorityAvailability?.(source, null);
      return snapshot;
    } catch (error) {
      if (!isCurrent()) return null;
      this.onAuthorityAvailability?.(source, error);
      if (args.includeChatSummaries === true) throw error;
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Handler registries
  // -------------------------------------------------------------------------

  /** Shell commands route by their container id; id-less ones are the computer's. */
  private readonly shell = buildShellCommandHandlers(
    (name) => (args) =>
      this.routeCommand(name, shellRoutingId(args), args, 'remote'),
    (name) => (args) =>
      this.routeQuery(name, shellRoutingId(args), args, 'remote'),
  );

  private readonly queryHandlers: QueryHandlers = {
    ...this.shell.queries,
    // New Task's branch bases are the controlled computer's (CAN-7437). A
    // cloud id reaches the cloud child, which answers the typed unsupported
    // result; with no computer paired the read fails as disconnected.
    'worktree.baseBranches': (args) =>
      this.routeQuery(
        'worktree.baseBranches',
        args.workspaceId,
        args,
        'remote',
      ),
    // Before a project is chosen the read has no id: it goes to the cloud
    // unless a computer is paired, whose composer keeps its own `/` rows.
    'catalog.invocables.list': (args) =>
      this.routeQuery(
        'catalog.invocables.list',
        args.workspaceLocalId,
        args,
        this.remote === null ? 'cloud' : 'remote',
      ),
    'delegation.lifetimeStatus': (args) =>
      this.routeQuery(
        'delegation.lifetimeStatus',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    // Script review is the controlled computer's: an empty or unclassified
    // ID (a just-cloned workspace) resolves to the remote leg.
    'scriptActions.list': (args) =>
      this.routeQuery('scriptActions.list', args.projectId, args, 'remote'),
    'scriptActions.receipt': (args) =>
      this.routeQuery('scriptActions.receipt', args.projectId, args, 'remote'),
    'repoRules.scan': () =>
      queryFailure(
        'repoRules.scan',
        'Cursor rule import is unavailable on this host.',
      ),
    'repoRules.status': () =>
      queryFailure(
        'repoRules.status',
        'Cursor rule import is unavailable on this host.',
      ),
    'repoRules.check': () =>
      queryFailure(
        'repoRules.check',
        'Cursor rule import is unavailable on this host.',
      ),
    'repoRules.preview': () =>
      queryFailure(
        'repoRules.preview',
        'Cursor rule import is unavailable on this host.',
      ),
    'editorSetup.presence': () =>
      queryFailure(
        'editorSetup.presence',
        'Cursor rule import is unavailable on this host.',
      ),
    'organization.inviteStatus': (args) =>
      organizationInviteStatusViaSession(args.organizationId, args.email),
    'terminal.list': (args) =>
      this.cloud &&
      routeFor(firstId(args.projectId, args.worktreeId), 'cloud') === 'cloud'
        ? this.routeQuery('terminal.list', '', args, 'cloud')
        : queryFailure('terminal.list', TERMINALS_UNAVAILABLE),
    'terminal.worktreeState.get': (args) =>
      this.cloud &&
      routeFor(firstId(args.projectId, args.worktreeId), 'cloud') === 'cloud'
        ? this.routeQuery('terminal.worktreeState.get', '', args, 'cloud')
        : queryFailure('terminal.worktreeState.get', TERMINALS_UNAVAILABLE),
    'orgProjects.catalog': () =>
      queryFailure('orgProjects.catalog', ORG_PROJECTS_UNAVAILABLE),
    // The controlled computer's cached catalog answers by remote URL only
    // (CAN-7433); the catalog itself stays web-side.
    'orgProjects.findRepositoryOwner': (args) =>
      this.routeQuery('orgProjects.findRepositoryOwner', '', args, 'remote'),
    // No live, command-eligible computer: no clone rows.
    'cloneJobs.list': (args) =>
      this.remoteCloneJobsAvailable()
        ? this.routeQuery('cloneJobs.list', '', args, 'remote')
        : Promise.resolve([]),
    // CAN-7442: only a live, command-eligible computer answers.
    'installedItems.listStatus': (args) =>
      this.remoteLive('installedItemStatus')
        ? this.routeQuery('installedItems.listStatus', '', args, 'remote')
        : queryFailure('installedItems.listStatus', REMOTE_DISCONNECTED),
    'providerUsage.get': (args) => {
      const target = args.workspaceLocalId ?? '';
      if (this.capabilitiesFor(target).providerQuotas !== true)
        return queryFailure(
          'providerUsage.get',
          'Provider quotas are unavailable for the selected host.',
        );
      return this.routeQuery('providerUsage.get', target, args, 'remote');
    },
    'workspaceContext.get': () =>
      queryFailure('workspaceContext.get', ORG_PROJECTS_UNAVAILABLE),
    // CAN-3706: Personal projects live on the paired desktop.
    'personalOrganization.projects': (args) =>
      this.routeQuery('personalOrganization.projects', '', args, 'remote'),
    'personalOrganization.operationStatus': (args) =>
      this.routeQuery(
        'personalOrganization.operationStatus',
        '',
        args,
        'remote',
      ),
    'referencePreview.linearScope': () =>
      queryFailure(
        'referencePreview.linearScope',
        REFERENCE_PREVIEWS_UNAVAILABLE,
      ),
    'referencePreview.linearIssue': () =>
      queryFailure(
        'referencePreview.linearIssue',
        REFERENCE_PREVIEWS_UNAVAILABLE,
      ),
    'referencePreview.linearTeams': () =>
      queryFailure(
        'referencePreview.linearTeams',
        REFERENCE_PREVIEWS_UNAVAILABLE,
      ),
    'referencePreview.githubScope': () =>
      queryFailure(
        'referencePreview.githubScope',
        REFERENCE_PREVIEWS_UNAVAILABLE,
      ),
    'referencePreview.githubOrigin': () =>
      queryFailure(
        'referencePreview.githubOrigin',
        REFERENCE_PREVIEWS_UNAVAILABLE,
      ),
    'referencePreview.github': () =>
      queryFailure('referencePreview.github', REFERENCE_PREVIEWS_UNAVAILABLE),
    'session.snapshot': (args) => this.mergedSnapshot(args),
    'chat.history': (args) =>
      this.routeQuery(
        'chat.history',
        firstId(args.workspaceLocalId, args.worktreeLocalId, args.chatId),
        args,
        'remote',
      ),
    'chat.getTabSettings': (args) =>
      this.routeQuery(
        'chat.getTabSettings',
        firstId(args.chatId),
        args,
        'remote',
      ),
    'file.read': (args) =>
      this.routeQuery(
        'file.read',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'file.resolveLink': (args) =>
      this.routeQuery(
        'file.resolveLink',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'diff.read': (args) =>
      this.routeQuery(
        'diff.read',
        firstId(args.workspaceId, args.worktreeId),
        args,
        'remote',
      ),
    'file.roots': (args) =>
      this.routeQuery(
        'file.roots',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'file.index': (args) =>
      this.routeQuery(
        'file.index',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'file.directory': (args) =>
      this.routeQuery(
        'file.directory',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    // Failed-turn retry (CAN-7435): a paired computer's worktree chats only.
    'chat.checkFailedTurnRetry': (args) =>
      this.routeQuery(
        'chat.checkFailedTurnRetry',
        firstId(args.projectId, args.worktreeId, args.chatId),
        args,
        'remote',
      ),
    'plan.get': (args) =>
      this.routeQuery(
        'plan.get',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'workspace.claudeMd.get': (args) =>
      this.routeQuery(
        'workspace.claudeMd.get',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    'workspace.scripts.get': (args) =>
      this.routeQuery(
        'workspace.scripts.get',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    'appAdvisor.settings.get': (args) =>
      this.routeQuery('appAdvisor.settings.get', 'app-advisor', args, 'remote'),
    'appAdvisor.chats': (args) =>
      this.routeQuery('appAdvisor.chats', 'app-advisor', args, 'remote'),
    'worktree.activity': (args) =>
      this.routeQuery('worktree.activity', args.projectId, args, 'remote'),
    'chat.readVisual': (args) =>
      this.routeQuery('chat.readVisual', args.projectId, args, 'remote'),
    'onboardingTips.get': (args) =>
      this.routeQuery('onboardingTips.get', '', args, 'remote'),
    // Mod admission is the paired desktop's; cloud chats load no Mods.
    'claudeMods.get': (args) =>
      this.routeQuery('claudeMods.get', '', args, 'remote'),
    'suggestions.get': (args) =>
      this.routeQuery('suggestions.get', '', args, 'remote'),
    // Turn feedback (CAN-1521) routes on the chat id like the rest of the chat
    // surface. Neither leg stores ratings today and the capability is
    // default-deny, so this exists to satisfy the contract rather than to run.
    'turnFeedback.list': (args) =>
      this.routeQuery(
        'turnFeedback.list',
        firstId(args.clientChatId),
        args,
        'remote',
      ),
    // Account-level: neither leg owns it, so it goes straight to the session
    // route instead of being routed (CAN-2334).
    'account.installUpdateEmails.get': () => loadInstallUpdateEmailPreference(),
    'account.artifactShareEmails.get': () => loadArtifactShareEmailPreference(),
  };

  private readonly commandHandlers: CommandHandlers = {
    ...this.shell.commands,
    'delegation.extendLifetimeLimit': (args) =>
      this.routeCommand(
        'delegation.extendLifetimeLimit',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'providerUsage.refresh': (args) => {
      const target = args.workspaceLocalId ?? '';
      if (this.capabilitiesFor(target).providerQuotas !== true)
        return commandFailure(
          'providerUsage.refresh',
          'Provider quotas are unavailable for the selected host.',
        );
      return this.routeCommand('providerUsage.refresh', target, args, 'remote');
    },
    // The paired computer's own providers; cloud chats have none to probe.
    'models.refresh': (args) =>
      this.routeCommand(
        'models.refresh',
        args.workspaceLocalId ?? '',
        args,
        'remote',
      ),
    'cloneJobs.cancel': (args) =>
      this.remoteCloneJobsAvailable()
        ? this.routeCommand('cloneJobs.cancel', '', args, 'remote')
        : commandFailure('cloneJobs.cancel', REMOTE_DISCONNECTED),
    'cloneJobs.dismiss': (args) =>
      this.remoteCloneJobsAvailable()
        ? this.routeCommand('cloneJobs.dismiss', '', args, 'remote')
        : commandFailure('cloneJobs.dismiss', REMOTE_DISCONNECTED),
    // CAN-7442: installed-item changes and plugin installs go to the live
    // computer only.
    'installedItems.setStatus': (args) =>
      this.remoteLive('installedItemStatus')
        ? this.routeCommand('installedItems.setStatus', '', args, 'remote')
        : commandFailure('installedItems.setStatus', REMOTE_DISCONNECTED),
    'installedItems.uninstall': (args) =>
      this.remoteLive('installedItemUninstall')
        ? this.routeCommand('installedItems.uninstall', '', args, 'remote')
        : commandFailure('installedItems.uninstall', REMOTE_DISCONNECTED),
    'plugins.install': (args) =>
      this.remoteLive('marketplacePluginInstall')
        ? this.routeCommand('plugins.install', '', args, 'remote')
        : commandFailure('plugins.install', REMOTE_DISCONNECTED),
    'plugins.installBuiltIn': (args) =>
      this.remoteLive('marketplacePluginInstall')
        ? this.routeCommand('plugins.installBuiltIn', '', args, 'remote')
        : commandFailure('plugins.installBuiltIn', REMOTE_DISCONNECTED),
    'repoRules.apply': () =>
      Promise.reject(
        new Error('Cursor rule import is unavailable on this host.'),
      ),
    'scriptActions.rescan': (args) =>
      this.routeCommand('scriptActions.rescan', args.projectId, args, 'remote'),
    'scriptActions.review': (args) =>
      this.routeCommand('scriptActions.review', args.projectId, args, 'remote'),
    'scriptActions.setShortcut': (args) =>
      this.routeCommand(
        'scriptActions.setShortcut',
        args.projectId,
        args,
        'remote',
      ),
    'scriptActions.setPinned': (args) =>
      this.routeCommand(
        'scriptActions.setPinned',
        args.projectId,
        args,
        'remote',
      ),
    'scriptActions.enableShellAliasScan': (args) =>
      this.routeCommand(
        'scriptActions.enableShellAliasScan',
        args.projectId,
        args,
        'remote',
      ),
    'sidebar.itemGroups.create': (args) =>
      this.routeCommand(
        'sidebar.itemGroups.create',
        args.scope.workspaceLocalId ?? 'app-advisor',
        args,
        'remote',
      ),
    'sidebar.itemGroups.update': (args) =>
      this.routeCommand(
        'sidebar.itemGroups.update',
        args.scope.workspaceLocalId ?? 'app-advisor',
        args,
        'remote',
      ),
    'sidebar.itemGroups.ungroup': (args) =>
      this.routeCommand(
        'sidebar.itemGroups.ungroup',
        args.scope.workspaceLocalId ?? 'app-advisor',
        args,
        'remote',
      ),
    'sidebar.itemGroups.moveItem': (args) =>
      this.routeCommand(
        'sidebar.itemGroups.moveItem',
        args.scope.workspaceLocalId ?? 'app-advisor',
        args,
        'remote',
      ),
    'sidebar.itemGroups.moveGroup': (args) =>
      this.routeCommand(
        'sidebar.itemGroups.moveGroup',
        args.scope.workspaceLocalId ?? 'app-advisor',
        args,
        'remote',
      ),
    'terminal.spawn': (args) =>
      this.cloud &&
      routeFor(firstId(args.projectId, args.worktreeId), 'cloud') === 'cloud'
        ? this.routeCommand('terminal.spawn', '', args, 'cloud')
        : commandFailure('terminal.spawn', TERMINALS_UNAVAILABLE),
    'terminal.attach': (args) =>
      this.cloud?.ownsTerminal?.(args.terminalId)
        ? this.routeCommand('terminal.attach', '', args, 'cloud')
        : commandFailure('terminal.attach', TERMINALS_UNAVAILABLE),
    'terminal.write': (args) =>
      this.cloud?.ownsTerminal?.(args.terminalId)
        ? this.routeCommand('terminal.write', '', args, 'cloud')
        : commandFailure('terminal.write', TERMINALS_UNAVAILABLE),
    'terminal.resize': (args) =>
      this.cloud?.ownsTerminal?.(args.terminalId)
        ? this.routeCommand('terminal.resize', '', args, 'cloud')
        : commandFailure('terminal.resize', TERMINALS_UNAVAILABLE),
    'terminal.kill': (args) =>
      this.cloud &&
      (this.cloud.ownsTerminal?.(args.terminalId) ||
        (args.scope && this.cloud.ownsTerminalScope?.(args.scope)))
        ? this.routeCommand('terminal.kill', '', args, 'cloud')
        : commandFailure('terminal.kill', TERMINALS_UNAVAILABLE),
    'terminal.restore': (args) =>
      this.cloud?.ownsTerminal?.(args.terminalId)
        ? this.routeCommand('terminal.restore', '', args, 'cloud')
        : commandFailure('terminal.restore', TERMINALS_UNAVAILABLE),
    'terminal.worktreeState.save': (args) =>
      this.cloud &&
      routeFor(firstId(args.projectId, args.worktreeId), 'cloud') === 'cloud'
        ? this.routeCommand('terminal.worktreeState.save', '', args, 'cloud')
        : commandFailure('terminal.worktreeState.save', TERMINALS_UNAVAILABLE),
    'orgProjects.setPreference': () =>
      commandFailure('orgProjects.setPreference', ORG_PROJECTS_UNAVAILABLE),
    'orgProjects.setupStart': () =>
      commandFailure('orgProjects.setupStart', ORG_PROJECTS_UNAVAILABLE),
    'orgProjects.setupCancel': () =>
      commandFailure('orgProjects.setupCancel', ORG_PROJECTS_UNAVAILABLE),
    'workspaceContext.set': () =>
      commandFailure('workspaceContext.set', ORG_PROJECTS_UNAVAILABLE),
    // CAN-3706: account operations use the browser session, not a child.
    'personalOrganization.upgrade': (args) =>
      upgradePersonalOrganizationViaSession(args),
    'organization.invite': (args) =>
      sendOrganizationInviteViaSession(args.organizationId, args.invite),
    'personalOrganization.convertProjects': (args) =>
      this.routeCommand(
        'personalOrganization.convertProjects',
        '',
        args,
        'remote',
      ),
    // Lifecycle: not addressed to a workspace — every attached child ends.
    'session.end': async (args) => {
      await Promise.all([
        this.cloud?.command('session.end', args),
        this.remote?.command('session.end', args),
      ]);
    },
    'chat.persistTabSettings': (args) =>
      this.routeCommand(
        'chat.persistTabSettings',
        firstId(args.workspaceLocalId, args.worktreeLocalId, args.chatId),
        args,
        'remote',
      ),
    'chat.queue.cancel': (args) =>
      this.routeCommand(
        'chat.queue.cancel',
        firstId(args.projectId, args.worktreeId, args.chatId),
        args,
        'remote',
      ),
    'chat.queue.edit': (args) =>
      this.routeCommand(
        'chat.queue.edit',
        firstId(args.projectId, args.worktreeId, args.chatId),
        args,
        'remote',
      ),
    'chat.queue.force': (args) =>
      this.routeCommand(
        'chat.queue.force',
        firstId(args.projectId, args.worktreeId, args.chatId),
        args,
        'remote',
      ),
    'chat.queue.move': (args) =>
      this.routeCommand(
        'chat.queue.move',
        firstId(args.projectId, args.worktreeId, args.chatId),
        args,
        'remote',
      ),
    'chat.queue.steer': (args) =>
      this.routeCommand(
        'chat.queue.steer',
        firstId(args.projectId, args.worktreeId, args.chatId),
        args,
        'remote',
      ),
    'chat.inputDelivery': (args) =>
      this.routeCommand(
        'chat.inputDelivery',
        firstId(args.projectId, args.worktreeId, args.chatId),
        args,
        'remote',
      ),
    // Plan-exit approval and failed-turn retry (CAN-7435) compose a paired
    // computer's own chat reads and commands.
    'chat.resolvePlanExit': (args) =>
      this.routeCommand(
        'chat.resolvePlanExit',
        firstId(args.projectId, args.worktreeId, args.chatId),
        args,
        'remote',
      ),
    'chat.retryFailedTurn': (args) =>
      this.routeCommand(
        'chat.retryFailedTurn',
        firstId(args.projectId, args.worktreeId, args.chatId),
        args,
        'remote',
      ),
    'chat.queue.set_edit_lock': (args) =>
      this.routeCommand(
        'chat.queue.set_edit_lock',
        firstId(args.projectId, args.worktreeId, args.chatId),
        args,
        'remote',
      ),
    'file.create': (args) =>
      this.routeCommand(
        'file.create',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'file.mkdir': (args) =>
      this.routeCommand(
        'file.mkdir',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'file.rename': (args) =>
      this.routeCommand(
        'file.rename',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'file.delete': (args) =>
      this.routeCommand(
        'file.delete',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'file.save': (args) =>
      this.routeCommand(
        'file.save',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'activity.setSectionOrder': (args) =>
      this.routeCommand(
        'activity.setSectionOrder',
        firstId(args.workspaceLocalId),
        args,
        'remote',
      ),
    'activity.stopBackgroundTask': (args) =>
      this.routeCommand(
        'activity.stopBackgroundTask',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    // Untargeted by contract (`remote-clone` of a git remote): local execution
    // only, so it is always the desktop's. Cloud workspaces are created
    // through the /api/cloud REST surface, not this command.
    'workspace.create': (args) =>
      this.routeCommand('workspace.create', '', args, 'remote'),
    'workspace.update': (args) =>
      this.routeCommand(
        'workspace.update',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    // A code project's deletion retention (CAN-7438): the computer's
    // setting, so a cloud workspace refuses it.
    'workspace.setArchiveRetention': (args) =>
      this.routeCommand(
        'workspace.setArchiveRetention',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    'workspace.delete': (args) =>
      this.routeCommand(
        'workspace.delete',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    // The paired desktop's journal, never a cloud workspace's.
    'lifecycleJournal.inspect': (args) =>
      this.routeCommand('lifecycleJournal.inspect', '', args, 'remote'),
    'lifecycleJournal.quarantine': (args) =>
      this.routeCommand('lifecycleJournal.quarantine', '', args, 'remote'),
    // A cloud workspace routes to the cloud client, which refuses.
    'worktree.recovery.list': (args) =>
      this.routeCommand(
        'worktree.recovery.list',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    'worktree.recovery.resolve': (args) =>
      this.routeCommand(
        'worktree.recovery.resolve',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    'worktree.recovery.finish': (args) =>
      this.routeCommand(
        'worktree.recovery.finish',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    'worktree.recovery.setAside': (args) =>
      this.routeCommand(
        'worktree.recovery.setAside',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    'worktree.discard.describe': (args) =>
      this.routeCommand(
        'worktree.discard.describe',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    'worktree.discard': (args) =>
      this.routeCommand(
        'worktree.discard',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    'workspace.delete.discard.describe': (args) =>
      this.routeCommand(
        'workspace.delete.discard.describe',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    // Reorder names TWO workspaces. A drag that crosses the cloud/remote
    // boundary has no destination — neither host knows both ids — so it is
    // rejected here rather than routed on whichever id came first.
    'workspace.reorder': (args) => {
      if (
        isCloudLocalId(args.activeWorkspaceId) !==
        isCloudLocalId(args.overWorkspaceId)
      ) {
        return commandFailure('workspace.reorder', CROSS_SECTION_REORDER);
      }
      return this.routeCommand(
        'workspace.reorder',
        firstId(args.activeWorkspaceId, args.overWorkspaceId),
        args,
        'remote',
      );
    },
    'worktree.create': (args) =>
      this.routeCommand(
        'worktree.create',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    'worktree.update': (args) =>
      this.routeCommand(
        'worktree.update',
        firstId(args.workspaceId, args.worktreeId),
        args,
        'remote',
      ),
    'worktree.archive': (args) =>
      this.routeCommand(
        'worktree.archive',
        firstId(args.workspaceId, args.worktreeId),
        args,
        'remote',
      ),
    'worktree.reorder': (args) =>
      this.routeCommand(
        'worktree.reorder',
        firstId(args.workspaceId, args.activeWorktreeId, args.overWorktreeId),
        args,
        'remote',
      ),
    'workspace.claudeMd.save': (args) =>
      this.routeCommand(
        'workspace.claudeMd.save',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    'workspace.scripts.save': (args) =>
      this.routeCommand(
        'workspace.scripts.save',
        firstId(args.workspaceId),
        args,
        'remote',
      ),
    'chat.attachments.upload': (args) =>
      this.routeCommand(
        'chat.attachments.upload',
        args.workspaceLocalId,
        args,
        'remote',
      ),
    // A computer's stored copy expires on its own: only cloud storage deletes.
    'chat.attachments.delete': (args) =>
      isCloudLocalId(args.workspaceLocalId)
        ? this.routeCommand(
            'chat.attachments.delete',
            args.workspaceLocalId,
            args,
            'cloud',
          )
        : Promise.resolve(),
    // Only a paired computer takes secret values (U7); the composite never
    // keeps them.
    'chat.secretRequest.settle': (args) =>
      this.routeCommand(
        'chat.secretRequest.settle',
        args.workspaceLocalId,
        args,
        'remote',
      ),
    'appAdvisor.settings.save': (args) =>
      this.routeCommand(
        'appAdvisor.settings.save',
        'app-advisor',
        args,
        'remote',
      ),
    'onboardingTips.update': (args) => {
      const remote = this.destination('remote');
      return remote
        ? remote.command('onboardingTips.update', args)
        : commandFailure('onboardingTips.update', REMOTE_DISCONNECTED);
    },
    'claudeMods.update': (args) => {
      const remote = this.destination('remote');
      return remote
        ? remote.command('claudeMods.update', args)
        : commandFailure('claudeMods.update', REMOTE_DISCONNECTED);
    },
    'claudeMods.surfaceCommand': (args) => {
      if (isCloudLocalId(args.projectId) || isCloudLocalId(args.worktreeId)) {
        return Promise.reject(new Error(CLAUDE_MOD_SURFACE_UNAVAILABLE));
      }
      const { projectId, worktreeId, chatId } = args;
      this.surfaceChats.set(surfaceChatKey(args), {
        projectId,
        worktreeId,
        chatId,
      });
      const remote = this.destination('remote');
      return remote
        ? remote.command('claudeMods.surfaceCommand', args)
        : commandFailure('claudeMods.surfaceCommand', REMOTE_DISCONNECTED);
    },
    'suggestions.update': (args) => {
      const remote = this.destination('remote');
      return remote
        ? remote.command('suggestions.update', args)
        : commandFailure('suggestions.update', REMOTE_DISCONNECTED);
    },
    // Scripts / hooks / pipelines are local execution: an untargeted payload
    // can only mean the desktop.
    'script.run': (args) =>
      this.routeCommand(
        'script.run',
        firstId(args.workspaceId, args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'script.cancel': (args) =>
      this.routeCommand(
        'script.cancel',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'hook.run': (args) =>
      this.routeCommand(
        'hook.run',
        firstId(args.workspaceId, args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'hook.cancel': (args) =>
      this.routeCommand(
        'hook.cancel',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    'pipeline.run': (args) =>
      this.routeCommand(
        'pipeline.run',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    // Addresses a pipeline execution id, never a workspace — desktop-only.
    'pipeline.cancel': (args) =>
      this.routeCommand('pipeline.cancel', '', args, 'remote'),
    'pr.action': (args) =>
      this.routeCommand(
        'pr.action',
        firstId(args.workspaceLocalId, args.worktreeLocalId),
        args,
        'remote',
      ),
    'pr.create': (args) =>
      this.routeCommand(
        'pr.create',
        firstId(args.workspaceLocalId, args.worktreeLocalId),
        args,
        'remote',
      ),
    'pr.refresh': (args) =>
      this.routeCommand(
        'pr.refresh',
        firstId(args.workspaceLocalId, args.worktreeLocalId),
        args,
        'remote',
      ),
    'plan.update': (args) =>
      this.routeCommand(
        'plan.update',
        firstId(args.projectId, args.worktreeId),
        args,
        'remote',
      ),
    // The star runs with the desktop's own GitHub CLI account; neither leg
    // offers it, and the star prompt opens the URL instead.
    'sourceRepository.star': () =>
      commandFailure(
        'sourceRepository.star',
        'starring in app is only available on desktop',
      ),
    // See the query-side note. `detail`/`clear` carry no workspace-scoped id,
    // so they fall through to the remote leg exactly as the shared UI expects.
    'turnFeedback.rate': (args) =>
      this.routeCommand(
        'turnFeedback.rate',
        firstId(args.clientChatId),
        args,
        'remote',
      ),
    'turnFeedback.detail': (args) =>
      this.routeCommand('turnFeedback.detail', '', args, 'remote'),
    'turnFeedback.clear': (args) =>
      this.routeCommand('turnFeedback.clear', '', args, 'remote'),
    'account.installUpdateEmails.set': (args) =>
      saveInstallUpdateEmailPreference({ enabled: args.enabled }),
    'account.artifactShareEmails.set': (args) =>
      saveArtifactShareEmailPreference({ enabled: args.enabled }),
  };

  // -------------------------------------------------------------------------
  // CanopyClient surface
  // -------------------------------------------------------------------------

  activateChat(chatId: string): void {
    this.destination(routeFor(chatId, 'remote'))?.activateChat?.(chatId);
  }

  query<K extends QueryName>(
    name: K,
    args: QueryMap[K]['args'],
  ): Promise<QueryMap[K]['result']> {
    return this.queryHandlers[name](args);
  }

  command<K extends CommandName>(
    name: K,
    args: CommandMap[K]['args'],
  ): Promise<CommandMap[K]['result']> {
    return this.commandHandlers[name](args);
  }

  subscribe<K extends DomainEventName>(
    name: K,
    handler: (event: DomainEventMap[K]) => void,
    filter?: SubscriptionFilter,
  ): Unsubscribe {
    // The closure keeps `K` bound, so re-attaching to a newly paired remote
    // child stays type-safe without a cast. A late event from an authority
    // that no longer serves this entry is dropped.
    // A direct child refuses a push channel its controller may not use (an
    // event behind a capability the web leaves off); that authority then
    // contributes nothing to this subscription instead of failing it.
    const attach = (entry: AuthorityEntry): Unsubscribe | null => {
      try {
        return (
          entry.client?.subscribe(
            name,
            (event) => {
              if (!entry.signal.aborted) handler(event);
            },
            filter,
          ) ?? null
        );
      } catch (error) {
        if (error instanceof RemoteIpcChannelUnauthorizedError) return null;
        throw error;
      }
    };
    const lifetimeTargetId =
      name === 'delegation.lifetimeChanged'
        ? firstId(filter?.projectId, filter?.worktreeId)
        : undefined;
    const lifetimeTargetRoute =
      lifetimeTargetId === undefined
        ? undefined
        : routeFor(lifetimeTargetId, 'remote');
    const relaysCloud =
      lifetimeTargetRoute === undefined || lifetimeTargetRoute === 'cloud';
    const relaysRemote =
      lifetimeTargetRoute === undefined
        ? RELAYS_REMOTE[name]
        : lifetimeTargetRoute === 'remote' && RELAYS_REMOTE[name];
    const record: SubscriptionRecord = {
      attach,
      relaysCloud,
      relaysRemote,
      cloudUnsubscribe: relaysCloud ? attach(this.cloudEntry) : null,
      remoteUnsubscribe:
        this.remoteEntry && relaysRemote ? attach(this.remoteEntry) : null,
    };
    this.subscriptions.add(record);
    const untap = this.localTaps[name]?.(handler, filter);
    return (): void => {
      untap?.();
      record.cloudUnsubscribe?.();
      record.remoteUnsubscribe?.();
      record.cloudUnsubscribe = null;
      record.remoteUnsubscribe = null;
      this.subscriptions.delete(record);
    };
  }

  subscribeOnboardingTipsSourceChange(listener: () => void): Unsubscribe {
    this.onboardingTipsSourceListeners.add(listener);
    return () => {
      this.onboardingTipsSourceListeners.delete(listener);
    };
  }

  subscribeSuggestionsSourceChange(listener: () => void): Unsubscribe {
    this.suggestionsSourceListeners.add(listener);
    return () => {
      this.suggestionsSourceListeners.delete(listener);
    };
  }

  private watchRemoteSurface(entry: AuthorityEntry): void {
    this.unwatchRemoteSurface();
    if (entry.client?.capabilities.claudeModSurface !== true) return;
    this.remoteSurfaceUnsubscribe =
      entry.client?.subscribe('claudeMods.surface', (event) => {
        if (entry.signal.aborted) return;
        // Dropped at this receive boundary, before any view's handler.
        if (!relaysRemoteSurfacePush(event)) return;
        this.surfaceChats.set(surfaceChatKey(event), {
          projectId: event.projectId,
          worktreeId: event.worktreeId,
          chatId: event.chatId,
        });
        this.emitSurface(event);
      }) ?? null;
  }

  private unwatchRemoteSurface(): void {
    this.remoteSurfaceUnsubscribe?.();
    this.remoteSurfaceUnsubscribe = null;
  }

  private emitSurface(event: ClaudeModSurfaceEvent): void {
    for (const [handler, filter] of this.surfaceHandlers) {
      if (
        (filter?.projectId !== undefined &&
          filter.projectId !== event.projectId) ||
        (filter?.worktreeId !== undefined &&
          filter.worktreeId !== event.worktreeId) ||
        (filter?.chatLocalId !== undefined &&
          filter.chatLocalId !== event.chatId)
      ) {
        continue;
      }
      handler(event);
    }
  }

  setRemoteClient(remote: RemoteAuthority | null): void {
    const current = this.remoteEntry;
    if (
      remote?.client === current?.client &&
      remote?.authorityId === current?.identity.authorityId
    )
      return;
    // Detach every remote leg first; the cloud legs are untouched, so cloud
    // streams keep flowing across a pairing drop mid-turn. Dropping the last
    // remote subscription is also what stops the relay's SSE/long-poll
    // transport (`stopIfIdle`), so a detached child leaves nothing running —
    // but it is NOT disposed: detach is reversible, `dispose()` is not.
    for (const record of this.subscriptions) {
      record.remoteUnsubscribe?.();
      record.remoteUnsubscribe = null;
    }
    this.unwatchRemoteStatus();
    this.unwatchRemoteSurface();
    // The old entry stops serving before the next registers, so its late
    // results and events are dropped even when the desktop keeps its id.
    if (current) {
      current.controller.abort();
      this.registry.remove(current.identity.authorityId);
      this.remoteEntry = null;
      // A detached desktop is no longer anyone's offline authority.
      this.onAuthorityAvailability?.('remote', null);
    }
    if (remote) {
      const entry = this.attachRemote(remote);
      for (const record of this.subscriptions)
        if (record.relaysRemote)
          record.remoteUnsubscribe = record.attach(entry);
    } else {
      // A detached child's last known link status is no longer anyone's status.
      this.onRemoteStatusChange?.(null);
    }
    for (const listener of this.onboardingTipsSourceListeners) listener();
    for (const listener of this.suggestionsSourceListeners) listener();
    this.notifyVoiceModeOffers();
    // What the last desktop drew of a chat's Mod surface is no longer
    // current: each chat's views forget it and ask the new desktop.
    const occurredAt = new Date().toISOString();
    const chats = [...this.surfaceChats.values()];
    this.surfaceChats.clear();
    if (this.remoteEntry && this.surfaceHandlers.size > 0) {
      this.watchRemoteSurface(this.remoteEntry);
    }
    for (const chat of chats) {
      this.emitSurface({ ...chat, push: { kind: 'ended' }, occurredAt });
    }
  }

  getRemoteConnectionStatus(): RemoteControlConnectionStatus | null {
    return this.remoteConnectionStatus;
  }

  setWebCore(connection: WebCoreConnection | null): void {
    if (connection === this.webCore) return;
    this.webCoreUnsubscribe?.();
    this.webCoreUnsubscribe = null;
    this.dropWebCoreEntry();
    this.webCore = connection;
    this.webCoreSettled = false;
    if (!connection) return;
    const sync = (): void => {
      const snapshot = connection.getSnapshot();
      const { state, authorityId } = snapshot;
      // Refused for good, the placeholder serves the routes again, even after
      // an earlier retryable failure fenced it (CAN-6859).
      if (webCoreRefused(snapshot)) this.webCoreSettled = false;
      else if (state !== 'connecting') this.webCoreSettled = true;
      // Offline, the entry stays registered on the connection's ended signal:
      // it fails closed, and serves again once the connection is back.
      if (state !== 'online' || authorityId === null) return;
      if (this.webCoreEntry?.identity.authorityId === authorityId) return;
      this.dropWebCoreEntry();
      const controller = new AbortController();
      const entry: AuthorityEntry = {
        identity: { authorityId, profile: 'core+worker' },
        get signal(): AbortSignal {
          return controller.signal.aborted
            ? controller.signal
            : connection.signal;
        },
        client: this.cloud,
        controller,
        webCore: connection,
      };
      this.registry.add(entry);
      this.webCoreEntry = entry;
      if (this.cloud === null) return;
      this.registry.setPrimary(authorityId);
      this.registry.remove(WEB_CORE_AUTHORITY_ID);
    };
    this.webCoreUnsubscribe = connection.subscribe(sync);
    sync();
  }

  webCoreConnection(): WebCoreConnection | null {
    const authorityId = this.webCoreEntry?.identity.authorityId;
    if (authorityId === undefined) return null;
    try {
      return (
        this.registry.resolve({ mode: 'authority', authorityId }).client
          .webCore ?? null
      );
    } catch (error) {
      if (error instanceof CanopyClientError) return null;
      throw error;
    }
  }

  private dropWebCoreEntry(): void {
    const entry = this.webCoreEntry;
    if (!entry) return;
    entry.controller.abort();
    // The cloud route was this entry's: the placeholder takes it back.
    if (this.registry.primaryAuthorityId === entry.identity.authorityId) {
      this.registry.add(this.cloudEntry);
      this.registry.setPrimary(WEB_CORE_AUTHORITY_ID);
    }
    this.registry.remove(entry.identity.authorityId);
    this.webCoreEntry = null;
  }

  dispose(): void {
    for (const record of this.subscriptions) {
      record.cloudUnsubscribe?.();
      record.remoteUnsubscribe?.();
    }
    this.subscriptions.clear();
    this.onboardingTipsSourceListeners.clear();
    this.onboardingTipsChangeHandlers.clear();
    this.suggestionsSourceListeners.clear();
    this.voiceModeOfferListeners.clear();
    this.unwatchRemoteStatus();
    this.unwatchRemoteSurface();
    this.surfaceHandlers.clear();
    // The connection is the page's; the composite only forgets it.
    this.setWebCore(null);
    this.cloudEntry.controller.abort();
    this.remoteEntry?.controller.abort();
    if (this.cloud) disposeChild(this.cloud);
    if (this.remote) disposeChild(this.remote);
  }
}

/** A voice call's id: 16 random bytes, URL-safe base64 (22 characters). */
function newVoiceCallId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/gu, '-')
    .replace(/\//gu, '_')
    .replace(/=+$/u, '');
}

export function createWorkspacesCanopyClient(
  input: WorkspacesCanopyClientInput,
): WorkspacesCanopyClient {
  return new WorkspacesCanopyClientImpl(input);
}
