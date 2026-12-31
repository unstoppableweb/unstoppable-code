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
import { filesOnlyRootIds } from '@/lib/canopy-client/files-only-root-id';
import { HOST_ORIGIN_GUARD } from '@/lib/canopy-client/host-origin-ids';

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

export const BROWSER_CONTROLLER_CHANNEL_SET: ReadonlySet<string> = new Set(
  BROWSER_CONTROLLER_CHANNELS,
);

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

export function directRemoteCapabilities(): CanopyCapabilities {
  return effectiveDirectCapabilities({
    base: DIRECT_REMOTE_BASE_CAPABILITIES,
    hostSupported: {},
    authorizedChannels: BROWSER_CONTROLLER_CHANNEL_SET,
  });
}

export function directAuthorityId(deviceId: string): string {
  return `direct:${deviceId}`;
}

export interface DirectRemoteChildInput {
  readonly transport: BrowserRemoteIpcTransport;
  readonly appAdvisorTransport: RemoteIpcTransport;
  readonly uploadFile: (fileName: string, bytes: Uint8Array) => Promise<string>;
  readonly settleSecretRequest: (
    params: SecretRequestSettleParams,
  ) => Promise<SecretRequestSettleResult>;
  readonly core?: IpcCanopyClientPorts['core'];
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
  readonly chatWorkflowAgentTranscriptsSupported?: () => boolean;
  readonly slackInterestTermsSupported?: () => boolean;
  readonly planApprovalRevisionSupported?: () => boolean;
  readonly rootRelativeFilesSupported?: () => boolean;
  readonly voiceCallsSupported?: () => boolean;
  readonly filesOnly?: {
    readonly deviceId: string;
    readonly listed: NonNullable<IpcCanopyClientPorts['filesOnly']>;
  };
  readonly deliveryEditTokensSupported?: () => boolean;
  readonly subscribeConnectionStatus: (
    handler: (event: ConnectionStatusEvent) => void,
  ) => Unsubscribe;
  readonly openExternalUrl?: (url: string) => void;
}

export function createDirectRemoteChild(
  input: DirectRemoteChildInput,
): CanopyClient {
  const client = createIpcCanopyClient(input.transport, {
    capabilities: directRemoteCapabilities(),
    authorizedChannels: BROWSER_CONTROLLER_CHANNEL_SET,
    appAdvisorTransport: input.appAdvisorTransport,
    uploadFile: input.uploadFile,
    settleSecretRequest: input.settleSecretRequest,
    hostOrigin: HOST_ORIGIN_GUARD,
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
    ...(input.botModeSupported === undefined
      ? {}
      : { botModeSupported: input.botModeSupported }),
    ...(input.botSignInsSupported === undefined
      ? {}
      : { botSignInsSupported: input.botSignInsSupported }),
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
    ...(input.filesOnly === undefined
      ? {}
      : {
          filesOnly: input.filesOnly.listed,
          filesOnlyRootIds: filesOnlyRootIds(input.filesOnly.deviceId),
        }),
  });
  return client;
}
