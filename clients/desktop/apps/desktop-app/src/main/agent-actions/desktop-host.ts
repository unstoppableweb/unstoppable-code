import { desktopChatHistoryPort } from './desktop-chat-history-port';
import {
  createChatHistoryActionFamily,
  type AgentChatHistoryPort,
} from '@canopy/agent-actions/families/chat-history';
import { desktopBrowserPort } from './desktop-browser-port';
import { desktopExperimentsPort } from './desktop-experiments-port';
import { desktopInventorySyncPort } from './desktop-inventory-sync-port';
import { desktopRemoteControlDialogPort } from './desktop-remote-control-dialog-port';
import { desktopInstalledItemsPort } from './desktop-installed-items-port';
import { desktopSettingsPort } from './desktop-settings-port';
import { desktopPipelineExecutionsPort } from './desktop-pipeline-executions-port';
import { desktopPipelinesPort } from './desktop-pipelines-port';
import { desktopCapabilityPackagePort } from './desktop-capability-package-port';
import { desktopPullRequestReviewPort } from './desktop-pull-request-review-port';
import { desktopSharedArtifactsPort } from './desktop-shared-artifacts-port';
import { desktopSharedRunCommentsPort } from './desktop-shared-run-comments-port';
import {
  createBotActionFamily,
  createBrowserActionFamily,
  createEnvironmentActionFamily,
  createTranscriptReadActionFamily,
  createProjectActionFamily,
  createExperimentsActionFamily,
  createInventorySyncActionFamily,
  createRemoteControlActionFamily,
  createInstalledItemsActionFamily,
  type AgentInstalledItemsPort,
  createSettingsActionFamily,
  createCapabilityPackageActionFamily,
  createPipelineExecutionsActionFamily,
  createPipelinesActionFamily,
  createPullRequestReviewActionFamily,
  createSharedArtifactActionFamily,
  type AgentSharedArtifactsPort,
  createSharedRunCommentsActionFamily,
  type AgentBrowserPort,
  type AgentCapabilityPackagePort,
  type AgentExperimentsPort,
  type AgentInventorySyncPort,
  type AgentRemoteControlDialogPort,
  type AgentPipelineExecutionsPort,
  type AgentPipelinesPort,
  type AgentPullRequestReviewPort,
  type AgentSharedRunCommentsPort,
  type AgentSettingsPort,
  defineAgentActionHost,
  type AgentActionFamily,
  type AgentActionHostCapabilities,
  type AgentActionLimitsPort,
  type AgentActionReceiptStore,
  type AgentActionSplitPort,
  type AgentChatWatcherPort,
  type AgentEnvironmentPort,
  type AgentTranscriptReadPort,
  type AgentProjectBotPort,
} from '@canopy/agent-actions';
import type { CanopyInjectedToolRuntime } from '../canopy-tools/core';
import { desktopLegacyActionFamily } from './desktop-legacy-family';
import {
  createDesktopEnvironmentPort,
  desktopEnvironmentPortDeps,
} from './desktop-environment-port';
import {
  desktopAgentActionLimits,
  desktopAgentActionReceipts,
} from './desktop-limits-port';
import {
  createDesktopSplitPort,
  startDesktopSplitAgent,
} from './desktop-split-port';
import { desktopProjectBotPort } from './desktop-project-bot-port';
import { desktopChatWatcherPort } from './desktop-watcher-port';
import { createDesktopTranscriptReadPort } from './desktop-transcript-read-port';

/**
 * The desktop agent action host: its families in surface order, the chat
 * profiles it serves, and how each environment port member reaches the
 * backend. Registered reads and chat writes use the desktop dispatcher; a new
 * chat's first message keeps the retained send service or renderer bridge.
 */
export const DESKTOP_AGENT_ACTION_HOST = defineAgentActionHost({
  id: 'desktop',
  // Editor setup and cloud chats mount only in App Advisor's navigation
  // surface, through desktop-editor-setup-port and desktop-cloud-chats-port;
  // scoped chat surfaces keep their current families.
  families: [
    'environment',
    'transcript-read',
    'projects',
    'bots',
    'experiments',
    'inventory-sync',
    // The Remote Control dialog in the calling chat's window (CAN-7298).
    'remote-control',
    'installed-items',
    'settings',
    'capability-package',
    'pipelines',
    'pipeline-executions',
    'browser',
    // Code reviews posted as the GitHub App (CAN-6989).
    'pull-request-review',
    // An automation run's standing artifact republish (CAN-8019).
    'shared-artifacts',
    // The calling chat's shared run comment threads (CAN-4169).
    'shared-run-comments',
    'desktop-legacy',
    'editor-setup',
    // History actions mount on the Orchestrator; scoped chats use the injected tools.
    'chat-history',
    'cloud-chats',
    // Reads of the Slack thread behind a Slack tab's request (CAN-7749).
    // Mounts only in the Orchestrator, through desktop-slack-thread-port,
    // and refuses outside a Slack tab.
    'slack-thread',
    // The other messaging channels' conversation read (CAN-9004). Mounts
    // only in the Orchestrator, through desktop-conversation-port, and is
    // listed only in a channel tab with earlier messages to read.
    'conversation',
  ],
  profiles: {
    worktree: {
      executionScope: 'worktree',
      chatCreatePlacements: ['current', 'new_worktree'],
    },
    cowork: { executionScope: 'directory', chatCreatePlacements: ['current'] },
  },
  transcriptReadPort: {
    authorizeOwner: {
      via: 'retained',
      uses: [
        'core.workspace.get',
        'core.worktree.list',
        'core.chat.list',
        'cowork-work-entries:listWorkEntryChatSummaries',
        'standalone-chat-service:resolveStandaloneChatTarget',
      ],
    },
    page: { via: 'dispatcher', uses: ['core.chat.transcript.page'] },
    content: { via: 'dispatcher', uses: ['core.chat.content.read'] },
    blocks: { via: 'dispatcher', uses: ['core.chat.transcript.blocks.page'] },
  },
  environmentPort: {
    query: {
      via: 'dispatcher',
      uses: [
        'core.workspace.get',
        'core.worktree.list',
        'core.worktree.get',
        'core.chat.list',
      ],
    },
    // Cowork Work Entries have no registered operation yet; getChat reads
    // them from the Work Entry registry and the chats through the dispatcher.
    getChat: {
      via: 'retained',
      uses: [
        'core.workspace.get',
        'core.worktree.list',
        'core.chat.list',
        'core.chat.transcript.page',
        'cowork-work-entries:listWorkEntryChatSummaries',
        'chat-service:listTerminalDrivenChatIds',
      ],
    },
    startChat: { via: 'retained', uses: ['refused: chat.create is retired'] },
    postMessage: {
      via: 'retained',
      uses: ['refused: chat.send_message is retired'],
    },
    listModels: {
      via: 'retained',
      uses: [
        'portal:buildProjectedModelCatalog',
        'work-owner:resolveAiCreditsScopeOwner',
      ],
    },
    callerDepth: {
      via: 'retained',
      uses: ['constant 0: no desktop depth cap'],
    },
    unmessageableChatIds: {
      via: 'retained',
      uses: ['chat-service:listTerminalDrivenChatIds'],
    },
  },
});

export interface DesktopAgentActionPorts {
  chatHistory?: AgentChatHistoryPort<CanopyInjectedToolRuntime>;
  /** Runs browser actions on the calling chat's in-app browser. */
  browser?: AgentBrowserPort<CanopyInjectedToolRuntime>;
  installedItems?: AgentInstalledItemsPort<CanopyInjectedToolRuntime>;
  capabilityPackage?: AgentCapabilityPackagePort<CanopyInjectedToolRuntime>;
  experiments?: AgentExperimentsPort<CanopyInjectedToolRuntime>;
  /** This computer's Sync lists to the web switch; turning off always asks. */
  inventorySync?: AgentInventorySyncPort<CanopyInjectedToolRuntime>;
  /** Opens and closes the Remote Control dialog in the calling chat's window. */
  remoteControlDialog?: AgentRemoteControlDialogPort<CanopyInjectedToolRuntime>;
  /** Opens hosted account and organization settings in the main window. */
  settings?: AgentSettingsPort<CanopyInjectedToolRuntime>;
  /** Starts pipeline runs through the main-process start path. */
  pipelines?: AgentPipelinesPort<CanopyInjectedToolRuntime>;
  /** Lists, reads and controls runs on the worktree action path. */
  pipelineExecutions?: AgentPipelineExecutionsPort<CanopyInjectedToolRuntime>;
  /** Posts code reviews as the GitHub App over the web core. */
  pullRequestReview?: AgentPullRequestReviewPort<CanopyInjectedToolRuntime>;
  /** Republishes an automation's bound artifact through its grant. */
  sharedArtifacts?: AgentSharedArtifactsPort<CanopyInjectedToolRuntime>;
  /** The calling chat's shared run comments; writes ask first. */
  sharedRunComments?: AgentSharedRunCommentsPort<CanopyInjectedToolRuntime>;
  environment: AgentEnvironmentPort<CanopyInjectedToolRuntime>;
  transcriptRead: AgentTranscriptReadPort<CanopyInjectedToolRuntime>;
  /** Explicit-target project and bot reads through project discovery. */
  projectBot?: AgentProjectBotPort<CanopyInjectedToolRuntime>;
  limits: AgentActionLimitsPort;
  chatWatchers: AgentChatWatcherPort<CanopyInjectedToolRuntime>;
  split: AgentActionSplitPort<CanopyInjectedToolRuntime>;
  /** Shared by the environment family and the split port. */
  receipts: AgentActionReceiptStore<CanopyInjectedToolRuntime>;
}

let defaultPorts: DesktopAgentActionPorts | null = null;

/** The production ports, built once per process. */
export function desktopAgentActionPorts(): DesktopAgentActionPorts {
  if (!defaultPorts) {
    const receipts = desktopAgentActionReceipts;
    defaultPorts = {
      chatHistory: desktopChatHistoryPort,
      environment: createDesktopEnvironmentPort(desktopEnvironmentPortDeps()),
      transcriptRead: createDesktopTranscriptReadPort(),
      limits: desktopAgentActionLimits,
      chatWatchers: desktopChatWatcherPort,
      split: createDesktopSplitPort({
        startSplitAgent: startDesktopSplitAgent,
        receipts,
      }),
      receipts,
      experiments: desktopExperimentsPort,
      inventorySync: desktopInventorySyncPort,
      remoteControlDialog: desktopRemoteControlDialogPort,
      settings: desktopSettingsPort,
      capabilityPackage: desktopCapabilityPackagePort,
      pipelines: desktopPipelinesPort,
      pipelineExecutions: desktopPipelineExecutionsPort,
      browser: desktopBrowserPort,
      pullRequestReview: desktopPullRequestReviewPort,
      sharedArtifacts: desktopSharedArtifactsPort,
      sharedRunComments: desktopSharedRunCommentsPort,
    };
  }
  return defaultPorts;
}

/** The desktop families, in {@link DESKTOP_AGENT_ACTION_HOST} order. */
export function desktopAgentActionFamilies(
  capabilities: AgentActionHostCapabilities,
  ports: DesktopAgentActionPorts,
): readonly AgentActionFamily<CanopyInjectedToolRuntime>[] {
  return [
    createEnvironmentActionFamily<CanopyInjectedToolRuntime>({
      capabilities,
      port: ports.environment,
      limits: capabilities.limits ? ports.limits : null,
      watchers: capabilities.watcherTriggers.includes(
        'worktree_chat_completion',
      )
        ? ports.chatWatchers
        : null,
      receipts: ports.receipts,
    }),
    createTranscriptReadActionFamily({ port: ports.transcriptRead }),
    createChatHistoryActionFamily(ports.chatHistory ?? desktopChatHistoryPort),
    createProjectActionFamily(ports.projectBot ?? desktopProjectBotPort),
    createBotActionFamily(ports.projectBot ?? desktopProjectBotPort),
    createInstalledItemsActionFamily({
      port: ports.installedItems ?? desktopInstalledItemsPort,
      receipts: ports.receipts,
      limits: capabilities.limits ? ports.limits : null,
    }),
    createExperimentsActionFamily({
      port: ports.experiments ?? desktopExperimentsPort,
      receipts: ports.receipts,
      limits: capabilities.limits ? ports.limits : null,
    }),
    createInventorySyncActionFamily({
      port: ports.inventorySync ?? desktopInventorySyncPort,
      receipts: ports.receipts,
      limits: capabilities.limits ? ports.limits : null,
    }),
    createRemoteControlActionFamily({
      port: ports.remoteControlDialog ?? desktopRemoteControlDialogPort,
    }),
    createSettingsActionFamily({
      port: ports.settings ?? desktopSettingsPort,
    }),
    createCapabilityPackageActionFamily({
      port: ports.capabilityPackage ?? desktopCapabilityPackagePort,
    }),
    createPipelinesActionFamily({
      port: ports.pipelines ?? desktopPipelinesPort,
      receipts: ports.receipts,
    }),
    createPipelineExecutionsActionFamily({
      port: ports.pipelineExecutions ?? desktopPipelineExecutionsPort,
    }),
    createBrowserActionFamily({
      port: ports.browser ?? desktopBrowserPort,
    }),
    createPullRequestReviewActionFamily({
      port: ports.pullRequestReview ?? desktopPullRequestReviewPort,
    }),
    createSharedArtifactActionFamily({
      port: ports.sharedArtifacts ?? desktopSharedArtifactsPort,
    }),
    createSharedRunCommentsActionFamily({
      port: ports.sharedRunComments ?? desktopSharedRunCommentsPort,
    }),
    desktopLegacyActionFamily,
  ];
}
