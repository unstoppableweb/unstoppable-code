/**
 * The web composite's direct Remote Control child (CAN-5985): the portable
 * CanopyClient adapter over one computer's direct transport, limited to the
 * browser controller allowlist and the web capabilities.
 *
 * `WEB_DIRECT_REMOTE_OPERATIONS` names every operation the composite
 * (`workspaces-canopy-client.ts`) can route to its remote child. Operations
 * it answers itself or keeps on web-side clients (billing, external agents,
 * account and organization operations, install-update emails, terminals,
 * rule import, reference previews, the organization projects catalog) are
 * left out. The repository owner lookup (CAN-7433) is routed to the child.
 * `BROWSER_CONTROLLER_CHANNELS` in `@canopy/protocol` is the channel
 * derivation of this selection under `directRemoteCapabilities()`;
 * the direct allowlist golden keeps the two equal and proves the composite
 * routes nothing else to the child.
 */
import type {
  CanopyCapabilities,
  CanopyClient,
  ConnectionStatusEvent,
  Unsubscribe,
} from '@canopy/app-core';
import {
  createIpcCanopyClient,
  type IpcCanopyClientPorts,
} from '@canopy/ipc-canopy-client';
import type {
  BrowserRemoteIpcTransport,
  RemoteIpcTransport,
  SecretRequestSettleParams,
  SecretRequestSettleResult,
} from '@canopy/protocol/remote-control';
import {
  BROWSER_CONTROLLER_CHANNELS,
  type RemoteCommandOperation,
  type RemoteEventOperation,
  type RemoteMemberOperation,
  type RemoteQueryOperation,
} from '@canopy/protocol/remote-control/channels';
import { effectiveDirectCapabilities } from '@/lib/canopy-client/direct-capabilities';
import { WEB_CAPABILITIES } from '@/lib/canopy-client/web-capabilities';

/** Every operation the composite may route to its remote child. */
export const WEB_DIRECT_REMOTE_OPERATIONS: {
  readonly queries: readonly RemoteQueryOperation[];
  readonly commands: readonly RemoteCommandOperation[];
  readonly events: readonly RemoteEventOperation[];
  readonly members: readonly RemoteMemberOperation[];
} = {
  queries: [
    'appAdvisor.chats',
    'appAdvisor.settings.get',
    'chat.checkFailedTurnRetry',
    'chat.getTabSettings',
    'chat.history',
    'chat.readVisual',
    'claudeMods.get',
    'cloneJobs.list',
    'delegation.lifetimeStatus',
    'diff.read',
    'editor.fileMentions',
    'editor.invocables',
    'editor.pluginCatalog',
    'editor.slashCommands',
    'file.directory',
    'file.index',
    'file.read',
    'file.resolveLink',
    'file.roots',
    'installedItems.listStatus',
    'onboardingTips.get',
    'orgProjects.findRepositoryOwner',
    'personalOrganization.operationStatus',
    'personalOrganization.projects',
    'pipeline.execution',
    'pipeline.executions',
    'pipeline.get',
    'plan.get',
    'providerUsage.get',
    'scriptActions.list',
    'scriptActions.receipt',
    'session.snapshot',
    'suggestions.get',
    'turnFeedback.list',
    'workEntries.archived',
    'workspace.claudeMd.get',
    'workspace.scripts.get',
    'worktree.activity',
    'worktree.baseBranches',
  ],
  commands: [
    'activity.setSectionOrder',
    'activity.stopBackgroundTask',
    'appAdvisor.answerQuestion',
    'appAdvisor.cancel',
    'appAdvisor.createTab',
    'appAdvisor.dismissQuestion',
    'appAdvisor.send',
    'appAdvisor.setModel',
    'appAdvisor.settings.save',
    'chat.answerQuestion',
    'chat.attachments.upload',
    'chat.cancel',
    'chat.cancelTurn',
    'chat.closeTab',
    'chat.createTab',
    'chat.dismissQuestion',
    'chat.inputDelivery',
    'chat.markRead',
    'chat.persistTabSettings',
    'chat.queue.cancel',
    'chat.queue.edit',
    'chat.queue.force',
    'chat.queue.move',
    'chat.queue.set_edit_lock',
    'chat.queue.steer',
    'chat.resolvePlanExit',
    'chat.retryFailedTurn',
    'chat.secretRequest.settle',
    'chat.send',
    'chat.setFastMode',
    'chat.setModel',
    'chat.setPlanMode',
    'chat.setPluginSelections',
    'chat.setThinkingLevel',
    'chat.setUnread',
    'claudeMods.surfaceCommand',
    'claudeMods.update',
    'cloneJobs.cancel',
    'cloneJobs.dismiss',
    'delegation.extendLifetimeLimit',
    'editor.resolveInvocable',
    'file.create',
    'file.delete',
    'file.mkdir',
    'file.rename',
    'file.save',
    'hook.cancel',
    'hook.pause',
    'hook.resume',
    'hook.run',
    'installedItems.setStatus',
    'installedItems.uninstall',
    'lifecycleJournal.inspect',
    'lifecycleJournal.quarantine',
    'models.refresh',
    'onboardingTips.update',
    'personalOrganization.convertProjects',
    'pipeline.cancel',
    'pipeline.installCurated',
    'pipeline.requestLog',
    'pipeline.rerun',
    'pipeline.resume',
    'pipeline.retry',
    'pipeline.run',
    'plan.delete',
    'plan.update',
    'plugins.install',
    'plugins.installBuiltIn',
    'pr.action',
    'pr.create',
    'pr.refresh',
    'providerUsage.refresh',
    'script.cancel',
    'script.requestLog',
    'script.run',
    'scriptActions.enableShellAliasScan',
    'scriptActions.rescan',
    'scriptActions.review',
    'scriptActions.setPinned',
    'scriptActions.setShortcut',
    'session.end',
    'sidebar.itemGroups.create',
    'sidebar.itemGroups.moveGroup',
    'sidebar.itemGroups.moveItem',
    'sidebar.itemGroups.ungroup',
    'sidebar.itemGroups.update',
    'standaloneChat.archive',
    'standaloneChat.cancel',
    'standaloneChat.create',
    'standaloneChat.send',
    'standaloneChat.setModel',
    'standaloneChat.setPluginSelections',
    'suggestions.update',
    'summary.refresh',
    'turnFeedback.clear',
    'turnFeedback.detail',
    'turnFeedback.rate',
    'watcher.delete',
    'workspace.claudeMd.save',
    'workspace.create',
    'workspace.delete',
    'workspace.delete.discard.describe',
    'workspace.reorder',
    'workspace.scripts.save',
    'workspace.setArchiveRetention',
    'workspace.update',
    'worktree.archive',
    'worktree.create',
    'worktree.discard',
    'worktree.discard.describe',
    'worktree.recovery.list',
    'worktree.recovery.finish',
    'worktree.recovery.resolve',
    'worktree.recovery.setAside',
    'worktree.reorder',
    'worktree.update',
  ],
  // `connection.status` is the composite's own subscription, served by the
  // `subscribeConnectionStatus` port below, never by a channel.
  events: [
    'appAdvisor.changed',
    'chat.message',
    'chat.transientRetry',
    'cloneJobs.changed',
    'claudeMods.surface',
    'connection.status',
    'delegation.lifetimeChanged',
    'installedItems.changed',
    'scriptActions.changed',
    'session.snapshot-stale',
    'onboardingTips.changed',
    'worktree.activityChanged',
  ],
  members: [
    'archiveScheduleImpact',
    'bots',
    'harnessSetup',
    'sharedMultiRepo',
    'slackInterestTerms',
    'transcripts',
    'voiceCalls',
    'workflowAgentTranscripts',
    'workflowRuns',
  ],
};

/** The channels a browser controller may use, as a set. */
export const BROWSER_CONTROLLER_CHANNEL_SET: ReadonlySet<string> = new Set(
  BROWSER_CONTROLLER_CHANNELS,
);

/**
 * The web baseline for a directly controlled computer, before the allowlist
 * narrows it. `standaloneChatCreate` is on: the adapter creates a new chat's
 * Work Entry before its first send, as a Portal desktop announcing that
 * handshake does. `chatAttachments` is on: the composer stores attachments
 * on the computer (`upload.put`) before the send that names them.
 * `appAdvisorChats` is on: the child serves the computer's Orchestrator over
 * its App Advisor surface. `worktreeActivityRows` is on: the child reads a
 * worktree's plan, script, hook, pipeline and summary rows from the computer.
 * `scriptActions` is on: the child reviews the computer's detected scripts
 * and edits its shortcut and pin preferences; execution also needs
 * `terminalPty`, which stays off. `archivedWorkEntries` is on: the child reads
 * a cowork project's archive overview from the computer (CAN-5986).
 * `onboardingTips` is on: the child reads and writes the computer's tip
 * dismissals through their narrow channels, never `preferences:load`
 * (CAN-7434). `suggestions` is on: the child reads the computer's master
 * switch and dismissals, and saves a dismissal there, the same way.
 * `chatCreateTabSettings` is on: `chat.create_tab` commits a new chat's
 * model, provider and plugins. `deferredPluginPolicy` is on:
 * `chat.patch_tab_settings` commits plugin selections with their deferred
 * loading policy. `planProposalReview` and `chatWorkflows.planReview` are
 * on: an OpenCode proposal is approved by its atomic send, and a
 * Claude/Codex/Ollama plan exit by `chat.resolvePlanExit`. `chatFailureRetry`
 * is on: a failed worktree turn's Retry runs `chat.retryFailedTurn`, and a
 * computer without the CAN-7435 retry-cancel fix may start a second turn if
 * Retry is clicked during an automatic retry the browser didn't see
 * (CAN-7435).
 * `standaloneChatArchive` is on: the child archives a standalone chat's Work
 * Entry locked, as the desktop sidebar's Archive does (CAN-7438).
 * `workspaceArchiveRetention` is on: the child saves a code project's
 * deletion retention days, as desktop project settings do (CAN-7438).
 * `worktreeRetention` is `'archive-or-delete'`: a worktree row offers Archive
 * and Delete (kept for the project's retention days), matching desktop.
 * `chatVisuals` is on: the child reads a visual's byte ranges from the
 * computer (`chat:read-visual`). `delegationTranscriptReads` and
 * `delegationBlockReads` are on: the child reads a delegate's stream pages,
 * field bodies and block pages over the narrow delegation channels
 * (CAN-7432). `primaryContentReads` stays off, so primary tool outputs keep
 * their preview.
 * `voiceCalls` is on: the child signals voice calls to a computer that
 * announces `features.voiceCall` (CAN-8620); the composite runs voice mode
 * over it, and offers none for any other computer.
 * `chatWorkflowRuns` is on: the child reads a chat's workflow run by the
 * chat's ids from a computer that announces `features.chatWorkflowRuns`
 * (CAN-9286); against any other computer the read reports unsupported.
 * `chatWorkflowAgentTranscripts` is on: it also reads a run agent's
 * transcript from a computer that announces
 * `features.chatWorkflowAgentTranscripts`; elsewhere the agent keeps its
 * result preview.
 * `slackInterestTerms` is on: the child lists an agent's Slack interest terms
 * and removes one on a computer that announces `features.slackInterestTerms`
 * (CAN-9847); against any other computer the read reports unsupported.
 * `cloneJobs` is on: the child lists the computer's Add project clones and
 * cancels or dismisses them (CAN-7433). `providerQuotas` is on: the child
 * reads the computer's curated quota projection and refreshes it (CAN-7433).
 * `sidebarActivityMode` is on: the sidebar's Activity mode reads the
 * computer's complete chat inventory through `session.snapshot` with chat
 * summaries, which needs no channel beyond `desktop:session-snapshot`
 * (CAN-7433).
 * `claudeModAdmission` is on: the child reads and changes the computer's Mod
 * admission state. `claudeModSurface` is on: the child receives a chat's Mod
 * surface pushes and sends its commands; the computer withholds composer
 * requests and refuses composer answers (CAN-7436). Both stay on against an
 * older host or one with its Mod flags off: the first read or `resend` fails
 * and the UI stays hidden.
 * `personalProjectConversion` is on: the child lists the computer's Personal
 * projects and converts them into an organization project as the computer's
 * signed-in account, then reads the run's status (CAN-7440). A computer on an
 * older build refuses those channels with `remote_channel_unavailable`; the
 * host advertises no fact this child could narrow on beforehand. The web
 * upgrade port classifies the list refusal, and the team dialog's project
 * step asks to update the desktop app (CAN-7469).
 * `installedItemStatus`, `installedItemUninstall` and
 * `marketplacePluginInstall` are on: the child reads the computer's
 * installed-item status and its change push, turns items on and off,
 * uninstalls them behind the shared confirmation, and installs marketplace
 * plugins from the source the computer has stored, or from its built-in and
 * curated marketplaces (CAN-7442). It never sends a source URL. The computer
 * sends a browser only the path-free install result and its fixed messages.
 * An older computer refuses these channels with `remote_channel_unavailable`,
 * which the adapter reports as an update-the-desktop message.
 * `worktreeBaseBranch` is on: the child lists the computer's branch bases for
 * New Task (`home:list-branch-targets`) and forwards an exact `baseBranch` on
 * `worktree.create` (CAN-7437). The browser offers the exact base-branch mode
 * in hello. Only this build's browser allowlist narrows it; the host
 * advertises no fact to narrow on. An older computer refuses the read with
 * `remote_channel_unavailable`, and New Task remembers that per computer and
 * keeps worktree bases only.
 * `worktreeDiscard`, `projectDeletionDiscard` and
 * `lifecycleJournalQuarantine` are on (CAN-7443): the child describes and
 * discards a stranded worktree, describes and discards the worktrees and
 * retained archives that block a project's deletion, and inspects the
 * computer's lifecycle journal and quarantines an unreadable entry. The
 * computer accepts a browser's `recovery` on the discard description and
 * `discardPendingRecovery` on deletion only in the exact shapes the adapter
 * sends (CAN-7444).
 * An older computer refuses all five channels with
 * `remote_channel_unavailable`, which the adapter reports as an
 * update-the-desktop message; describe-first flows fall back to the
 * refusal's own message.
 * `worktreeRecoveryReads` is on: the child lists the computer's unfinished
 * archives (CAN-7439). An older computer refuses the list with
 * `remote_channel_unavailable`, which the adapter reports as an unsupported
 * operation, and the panel stays hidden.
 * `worktreeRecovery` and `worktreeRecoveryResolution` are on (CAN-7444): the
 * child resolves and finishes an archive recovery entry, discards one through
 * a recovery-aware description, discards pending recovery while deleting a
 * project, and retries an interrupted archive. The composite reports both only
 * while the recovery list is live. A CAN-7439 to CAN-7443 computer lists
 * entries but refuses the actions and arguments with
 * `remote_channel_unavailable`. Only this build's browser allowlist narrows
 * them; the host advertises no fact to narrow on.
 * `worktreeRecoverySetAside` (CAN-7014) follows resolution and the live list
 * on the composite, using the same shared confirmation and bridge reviewer.
 * An older host refusing it produces the update message, never another action.
 *
 * `harnessSetup` is on (gap 1 of CAN-6718): the child reads and drives the
 * computer's provider rows (runtime installs, Cursor, Copilot and OpenCode
 * connections, Claude and Codex sign-in status), the Codex device-code
 * sign-in and the fixed sign-in text stream, under the browser argument
 * policies. An older computer refuses those channels with
 * `remote_channel_unavailable`; the shared rows show that as an
 * update-the-desktop message. The host advertises no fact to narrow on.
 *
 * `bots` is on (CAN-8318): the child's read-only Bots member reads the
 * computer's visible Bots over `bots:list`, only while its session announces
 * `features.bots`; an older computer answers `unavailable` and is never
 * read, so the Bots section stays hidden and the Orchestrator row stays.
 * While the computer is offline the member answers the last list it read,
 * read-only. Bots writes are never sent.
 */
export const DIRECT_REMOTE_BASE_CAPABILITIES: CanopyCapabilities = {
  ...WEB_CAPABILITIES,
  standaloneChatCreate: true,
  chatAttachments: true,
  appAdvisorChats: true,
  worktreeActivityRows: true,
  scriptActions: true,
  archivedWorkEntries: true,
  onboardingTips: true,
  suggestions: true,
  chatCreateTabSettings: true,
  chatQueueSteerAndMove: true,
  deferredPluginPolicy: true,
  planProposalReview: true,
  chatWorkflows: { ...WEB_CAPABILITIES.chatWorkflows, planReview: true },
  chatFailureRetry: true,
  standaloneChatArchive: true,
  workspaceArchiveRetention: true,
  worktreeRetention: 'archive-or-delete',
  chatVisuals: true,
  delegationTranscriptReads: true,
  delegationBlockReads: true,
  chatWorkflowRuns: true,
  slackInterestTerms: true,
  chatWorkflowAgentTranscripts: true,
  voiceCalls: true,
  cloneJobs: true,
  providerQuotas: true,
  sidebarActivityMode: true,
  claudeModAdmission: true,
  claudeModSurface: true,
  personalProjectConversion: true,
  installedItemStatus: true,
  installedItemUninstall: true,
  marketplacePluginInstall: true,
  worktreeBaseBranch: true,
  worktreeDiscard: true,
  projectDeletionDiscard: true,
  lifecycleJournalQuarantine: true,
  worktreeRecoveryReads: true,
  worktreeRecovery: true,
  worktreeRecoveryResolution: true,
  harnessSetup: true,
  worktreeRecoverySetAside: true,
  bots: true,
};

/**
 * What a direct child reports: the web baseline narrowed by the browser
 * allowlist. A host that passed the session's feature gate (protocol 17 and
 * controller profiles) serves every adapter operation, so it adds no limit
 * of its own today; a future host-advertised limit joins `hostSupported`.
 */
export function directRemoteCapabilities(): CanopyCapabilities {
  return effectiveDirectCapabilities({
    base: DIRECT_REMOTE_BASE_CAPABILITIES,
    hostSupported: {},
    authorizedChannels: BROWSER_CONTROLLER_CHANNEL_SET,
  });
}

/** The composite authority id of one directly controlled computer. */
export function directAuthorityId(deviceId: string): string {
  return `direct:${deviceId}`;
}

export interface DirectRemoteChildInput {
  /** The computer's transport; one per computer, stable for its life. */
  readonly transport: BrowserRemoteIpcTransport;
  /** The same session's App Advisor surface, for Orchestrator questions. */
  readonly appAdvisorTransport: RemoteIpcTransport;
  /** Stores a composer attachment on the computer; resolves its path there. */
  readonly uploadFile: (fileName: string, bytes: Uint8Array) => Promise<string>;
  /** Answers a waiting secret form on the computer, over its session. */
  readonly settleSecretRequest: (
    params: SecretRequestSettleParams,
  ) => Promise<SecretRequestSettleResult>;
  /** Core calls on the same session (CAN-8398 4b-1). Absent: the channels. */
  readonly core?: IpcCanopyClientPorts['core'];
  /**
   * Whether the computer's open session serves Bot targets
   * (`features.bots`, CAN-7400), read at call time.
   */
  readonly botsSupport?: () => 'supported' | 'unsupported' | 'unknown';
  /**
   * Whether the computer's open session serves Archive and Unarchive of a
   * custom Bot (`features.botsArchive`, CAN-8299), read at call time.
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
   * (`features.botWork`), read at call time.
   */
  readonly botWorkSupported?: () => boolean;
  /**
   * Whether the computer's open session reads the schedules a chat archive
   * would break (`features.archiveScheduleImpact`), read at call time.
   */
  readonly archiveScheduleImpactSupported?: () => boolean;
  /**
   * Whether the computer's open session serves a chat's workflow run by its
   * ids (`features.chatWorkflowRuns`, CAN-9286), read at call time.
   */
  readonly chatWorkflowRunsSupported?: () => boolean;
  /**
   * Whether it also serves a run agent's transcript by those ids
   * (`features.chatWorkflowAgentTranscripts`, CAN-9286), read at call time.
   */
  readonly chatWorkflowAgentTranscriptsSupported?: () => boolean;
  /**
   * Whether the computer's open session serves an agent's Slack interest
   * terms (`features.slackInterestTerms`, CAN-9847), read at call time.
   */
  readonly slackInterestTermsSupported?: () => boolean;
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
   * Whether the computer's open session takes voice calls from this browser
   * (`features.voiceCall`, CAN-8620), read at call time.
   */
  readonly voiceCallsSupported?: () => boolean;
  /**
   * Whether the computer's open session checks a delivery row editor's
   * session token (protocol 31, CAN-8815), read at call time.
   */
  readonly deliveryEditTokensSupported?: () => boolean;
  /** The computer's link status for the composite's liveness gate. */
  readonly subscribeConnectionStatus: (
    handler: (event: ConnectionStatusEvent) => void,
  ) => Unsubscribe;
  readonly openExternalUrl?: (url: string) => void;
}

/**
 * The composite's remote child for one computer. The adapter refuses any
 * channel outside the browser allowlist before the transport; the host
 * enforces the same list for browser-kind controllers.
 */
export function createDirectRemoteChild(
  input: DirectRemoteChildInput,
): CanopyClient {
  const client = createIpcCanopyClient(input.transport, {
    capabilities: directRemoteCapabilities(),
    authorizedChannels: BROWSER_CONTROLLER_CHANNEL_SET,
    appAdvisorTransport: input.appAdvisorTransport,
    uploadFile: input.uploadFile,
    settleSecretRequest: input.settleSecretRequest,
    ...(input.core === undefined ? {} : { core: input.core }),
    ...(input.botsSupport === undefined
      ? {}
      : { botsSupport: input.botsSupport }),
    ...(input.botsArchiveSupport === undefined
      ? {}
      : { botsArchiveSupport: input.botsArchiveSupport }),
    ...(input.suggestedBotsSupported === undefined
      ? {}
      : { suggestedBotsSupported: input.suggestedBotsSupported }),
    ...(input.botTriggersSupported === undefined
      ? {}
      : { botTriggersSupported: input.botTriggersSupported }),
    ...(input.botSchedulesSupported === undefined
      ? {}
      : { botSchedulesSupported: input.botSchedulesSupported }),
    ...(input.botWorkSupported === undefined
      ? {}
      : { botWorkSupported: input.botWorkSupported }),
    openExternalUrl:
      input.openExternalUrl ??
      ((url) => {
        window.open(url, '_blank', 'noopener');
      }),
    subscribeConnectionStatus: input.subscribeConnectionStatus,
    ...(input.deliveryEditTokensSupported === undefined
      ? {}
      : { deliveryEditTokensSupported: input.deliveryEditTokensSupported }),
    ...(input.archiveScheduleImpactSupported === undefined
      ? {}
      : {
          archiveScheduleImpactSupported: input.archiveScheduleImpactSupported,
        }),
    ...(input.chatWorkflowRunsSupported === undefined
      ? {}
      : { chatWorkflowRunsSupported: input.chatWorkflowRunsSupported }),
    ...(input.slackInterestTermsSupported === undefined
      ? {}
      : { slackInterestTermsSupported: input.slackInterestTermsSupported }),
    ...(input.chatWorkflowAgentTranscriptsSupported === undefined
      ? {}
      : {
          chatWorkflowAgentTranscriptsSupported:
            input.chatWorkflowAgentTranscriptsSupported,
        }),
    ...(input.planApprovalRevisionSupported === undefined
      ? {}
      : {
          planApprovalRevisionSupported: input.planApprovalRevisionSupported,
        }),
    ...(input.rootRelativeFilesSupported === undefined
      ? {}
      : { rootRelativeFilesSupported: input.rootRelativeFilesSupported }),
    ...(input.voiceCallsSupported === undefined
      ? {}
      : { voiceCallsSupported: input.voiceCallsSupported }),
  });
  return client;
}
