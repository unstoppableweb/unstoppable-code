import { desktopChatHistoryPort } from './desktop-chat-history-port';
import { createChatHistoryActionFamily } from '@canopy/agent-actions/families/chat-history';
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
import { desktopSlackMessagePort } from './desktop-slack-message-port';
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
  createSettingsActionFamily,
  createCapabilityPackageActionFamily,
  createPipelineExecutionsActionFamily,
  createPipelinesActionFamily,
  createPullRequestReviewActionFamily,
  createSharedArtifactActionFamily,
  createSharedRunCommentsActionFamily,
  createSlackMessageActionFamily,
  defineAgentActionHost,
  type AgentActionFamily,
  type AgentActionHostCapabilities,
  type AgentActionLimitsPort,
  type AgentActionReceiptStore,
  type AgentActionSplitPort,
  type AgentChatWatcherPort,
  type AgentEnvironmentPort,
  type AgentTranscriptReadPort,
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

export const DESKTOP_AGENT_ACTION_HOST = defineAgentActionHost({
  id: 'desktop',
  families: [
    'environment',
    'transcript-read',
    'projects',
    'bots',
    'experiments',
    'inventory-sync',
    'remote-control',
    'installed-items',
    'settings',
    'capability-package',
    'pipelines',
    'pipeline-executions',
    'browser',
    'pull-request-review',
    'shared-artifacts',
    'shared-run-comments',
    'slack-message',
    'desktop-legacy',
    'editor-setup',
    'chat-history',
    'cloud-chats',
    'slack-thread',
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

interface DesktopAgentActionPorts {
  environment: AgentEnvironmentPort<CanopyInjectedToolRuntime>;
  transcriptRead: AgentTranscriptReadPort<CanopyInjectedToolRuntime>;
  limits: AgentActionLimitsPort;
  chatWatchers: AgentChatWatcherPort<CanopyInjectedToolRuntime>;
  split: AgentActionSplitPort<CanopyInjectedToolRuntime>;
  receipts: AgentActionReceiptStore<CanopyInjectedToolRuntime>;
}

let defaultPorts: DesktopAgentActionPorts | null = null;

export function desktopAgentActionPorts(): DesktopAgentActionPorts {
  if (!defaultPorts) {
    const receipts = desktopAgentActionReceipts;
    defaultPorts = {
      environment: createDesktopEnvironmentPort(desktopEnvironmentPortDeps()),
      transcriptRead: createDesktopTranscriptReadPort(),
      limits: desktopAgentActionLimits,
      chatWatchers: desktopChatWatcherPort,
      split: createDesktopSplitPort({
        startSplitAgent: startDesktopSplitAgent,
        receipts,
      }),
      receipts,
    };
  }
  return defaultPorts;
}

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
    createChatHistoryActionFamily(desktopChatHistoryPort),
    createProjectActionFamily(desktopProjectBotPort),
    createBotActionFamily(desktopProjectBotPort),
    createInstalledItemsActionFamily({
      port: desktopInstalledItemsPort,
      receipts: ports.receipts,
      limits: capabilities.limits ? ports.limits : null,
    }),
    createExperimentsActionFamily({
      port: desktopExperimentsPort,
      receipts: ports.receipts,
      limits: capabilities.limits ? ports.limits : null,
    }),
    createInventorySyncActionFamily({
      port: desktopInventorySyncPort,
      receipts: ports.receipts,
      limits: capabilities.limits ? ports.limits : null,
    }),
    createRemoteControlActionFamily({
      port: desktopRemoteControlDialogPort,
    }),
    createSettingsActionFamily({
      port: desktopSettingsPort,
    }),
    createCapabilityPackageActionFamily({
      port: desktopCapabilityPackagePort,
    }),
    createPipelinesActionFamily({
      port: desktopPipelinesPort,
      receipts: ports.receipts,
    }),
    createPipelineExecutionsActionFamily({
      port: desktopPipelineExecutionsPort,
    }),
    createBrowserActionFamily({
      port: desktopBrowserPort,
    }),
    createPullRequestReviewActionFamily({
      port: desktopPullRequestReviewPort,
    }),
    createSharedArtifactActionFamily({
      port: desktopSharedArtifactsPort,
    }),
    createSharedRunCommentsActionFamily({
      port: desktopSharedRunCommentsPort,
    }),
    createSlackMessageActionFamily({
      port: desktopSlackMessagePort,
    }),
    desktopLegacyActionFamily,
  ];
}
