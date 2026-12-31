import {
  CHAT_HISTORY_ACTION_TYPES,
  createChatHistoryActionFamily,
} from '@canopy/agent-actions';
import { createWebChatHistoryPort } from './web-chat-history-port';
import {
  createAgentActionSurface,
  createChatControlActionFamily,
  createChatWatcherTools,
  createEnvironmentActionFamily,
  createExperimentsActionFamily,
  createInstalledItemsActionFamily,
  createPipelineExecutionsActionFamily,
  createPipelinesActionFamily,
  createProjectActionFamily,
  createPullRequestActionFamily,
  createPullRequestReviewActionFamily,
  createSettingsActionFamily,
  createTranscriptReadActionFamily,
  AgentPortError,
  createForkSplitPort,
  createMemoryTools,
  createMemoryActionFamily,
  MEMORY_READ_ACTION_TYPES,
  MEMORY_WRITE_ACTION_TYPES,
  delegatedChildCapabilities,
  restrictAgentActionSurfaceForDelegatedChild,
  type DelegatedChildGrant,
  type AgentActionBrand,
  type AgentActionHostCapabilities,
  type AgentActionLimitsPort,
  type AgentActionReceiptStore,
  type AgentActionSurface,
  type AgentChatWatcherPort,
  type AgentEnvironmentPort,
  type AgentMemoryPort,
  type AgentFeedPort,
  type AgentManagedDelegationPort,
  type AgentPipelineExecutionsPort,
  type AgentPipelinesPort,
  type AgentPullRequestStatusPort,
  type AgentTranscriptReadPort,
  type AgentProjectBotPort,
  type AgentProjectWrites,
  type AgentSettingsPort,
} from '@canopy/agent-actions';
import type { WebAgentActionHost } from './host-context';
import { createWebChatControlPort } from './web-chat-control-port';
import { webAgentActionCapabilities } from './web-capabilities';
import {
  createWebEnvironmentPort,
  type WebAgentBackend,
  type WebPostOutcomes,
} from './web-environment-port';
import { createWebPipelineExecutionsPort } from './web-pipeline-executions-port';
import { createWebPipelinesPort } from './web-pipelines-port';
import { createWebProjectReadPort } from './web-project-read-port';
import { createWebProjectWrites } from './web-project-write-port';
import { webPullRequestPort } from './web-pull-request-port';
import { webPullRequestReviewPort } from './web-pull-request-review-port';
import { createWebPullRequestStatusPort } from './web-pull-request-status-port';
import { createWebTranscriptReadPort } from './web-transcript-read-port';
import { createWebForkPort } from './web-split-port';
import { createWebManagedDelegationPort } from './web-managed-delegation-port';

export function createWebAgentActionSurface(options: {
  backend: WebAgentBackend;
  limits: AgentActionLimitsPort;
  watchers: AgentChatWatcherPort<WebAgentActionHost>;
  receipts: AgentActionReceiptStore<WebAgentActionHost>;
  brand: AgentActionBrand;
  environment?: AgentEnvironmentPort<WebAgentActionHost>;
  transcripts?: AgentTranscriptReadPort<WebAgentActionHost>;
  projects?: AgentProjectBotPort<WebAgentActionHost>;
  projectWrites?: AgentProjectWrites<WebAgentActionHost>;
  pipelines?: AgentPipelinesPort<WebAgentActionHost>;
  pipelineExecutions?: AgentPipelineExecutionsPort<WebAgentActionHost>;
  pullRequestStatus?: AgentPullRequestStatusPort<WebAgentActionHost>;
  feed?: AgentFeedPort<WebAgentActionHost>;
  settings?: AgentSettingsPort<WebAgentActionHost>;
  managedDelegation?: {
    readonly parentTools: boolean;
    readonly requestSteering: boolean;
    readonly port?: AgentManagedDelegationPort<WebAgentActionHost>;
  };
  keepReservation?: (
    host: WebAgentActionHost,
    idempotencyKey: string,
  ) => Promise<void>;
  postOutcomes: WebPostOutcomes;
  memory?: AgentMemoryPort<WebAgentActionHost>;
  memoryReads?: boolean;
  memoryWrites?: boolean;
  chatHistory?: boolean;
  delegatedChild?: DelegatedChildGrant;
}): AgentActionSurface<WebAgentActionHost> {
  const baseCapabilities = webAgentActionCapabilities({
    settings: options.settings !== undefined,
  });
  const capabilities: AgentActionHostCapabilities =
    (options.memoryReads || options.memoryWrites) && options.memory
      ? {
          ...baseCapabilities,
          memory: 'synced_scopes',
          memoryPagination: true,
          chatHistory:
            options.chatHistory === true &&
            options.memoryReads === true &&
            options.delegatedChild === undefined,
          memoryReadOnly: !options.memoryWrites,
          memoryWriteOnly: !options.memoryReads,
          actionTypes: [
            ...baseCapabilities.actionTypes,
            ...(options.memoryReads
              ? [
                  ...MEMORY_READ_ACTION_TYPES,
                  ...(options.chatHistory === true &&
                  options.delegatedChild === undefined
                    ? CHAT_HISTORY_ACTION_TYPES
                    : []),
                ]
              : []),
            ...(options.memoryWrites ? MEMORY_WRITE_ACTION_TYPES : []),
          ],
        }
      : baseCapabilities;
  const surface = createUnrestrictedWebSurface(
    options,
    options.delegatedChild === undefined
      ? capabilities
      : delegatedChildCapabilities(capabilities, options.delegatedChild),
  );
  return options.delegatedChild === undefined
    ? surface
    : restrictAgentActionSurfaceForDelegatedChild(
        surface,
        options.delegatedChild,
      );
}

function createUnrestrictedWebSurface(
  options: Parameters<typeof createWebAgentActionSurface>[0],
  capabilities: AgentActionHostCapabilities,
): AgentActionSurface<WebAgentActionHost> {
  const keepReservation =
    options.keepReservation ?? ((): Promise<void> => Promise.resolve());
  const port =
    options.environment ??
    createWebEnvironmentPort(
      options.backend,
      keepReservation,
      options.postOutcomes,
    );
  return createAgentActionSurface<WebAgentActionHost, never>({
    brand: options.brand,
    capabilities,
    families: [
      ...(capabilities.chatHistory
        ? [createChatHistoryActionFamily(createWebChatHistoryPort())]
        : []),
      ...((options.memoryReads || options.memoryWrites) && options.memory
        ? [
            createMemoryActionFamily(
              createMemoryTools({
                port: options.memory,
                receipts: options.receipts,
              }),
            ),
          ]
        : []),
      createInstalledItemsActionFamily({
        receipts: options.receipts,
        limits: options.limits,
        port: {
          listStatus: async () => {
            throw new AgentPortError(
              'unsupported_action',
              'Installed-item management requires a paired desktop.',
            );
          },
          setStatus: async () => {
            throw new AgentPortError(
              'unsupported_action',
              'Installed-item management requires a paired desktop.',
            );
          },
          uninstall: async () => {
            throw new AgentPortError(
              'unsupported_action',
              'Installed-item management requires a paired desktop.',
            );
          },
        },
      }),
      createEnvironmentActionFamily({
        capabilities,
        port,
        limits: options.limits,
        receipts: options.receipts,
        watchers: options.watchers,
      }),
      createExperimentsActionFamily({
        receipts: options.receipts,
        limits: options.limits,
        port: {
          getChoice: (): Promise<never> =>
            Promise.reject(
              new AgentPortError(
                'unsupported_action',
                'Local sandbox is not available on cloud.',
              ),
            ),
          setEnabled: (): Promise<never> =>
            Promise.reject(
              new AgentPortError(
                'unsupported_action',
                'Experiment evaluation is not available on cloud.',
              ),
            ),
        },
      }),
      createSettingsActionFamily({
        port: options.settings ?? {
          open: (): Promise<never> =>
            Promise.reject(
              new AgentPortError(
                'unsupported_action',
                'Account settings actions are not available in this chat.',
              ),
            ),
        },
      }),
      createPipelinesActionFamily({
        receipts: options.receipts,
        capabilities,
        port: options.pipelines ?? createWebPipelinesPort(),
      }),
      createPipelineExecutionsActionFamily({
        capabilities,
        port: options.pipelineExecutions ?? createWebPipelineExecutionsPort(),
      }),
      createPullRequestActionFamily({ port: webPullRequestPort }),
      createPullRequestReviewActionFamily({ port: webPullRequestReviewPort }),
      createTranscriptReadActionFamily({
        port: options.transcripts ?? createWebTranscriptReadPort(),
      }),
      createProjectActionFamily(
        options.projects ?? createWebProjectReadPort(),
        options.projectWrites ??
          createWebProjectWrites({
            backend: options.backend,
            receipts: options.receipts,
            limits: options.limits,
            watchers: options.watchers,
            keepReservation,
          }),
      ),
      createChatControlActionFamily({
        environment: port,
        port: createWebChatControlPort(options.backend),
        receipts: options.receipts,
      }),
    ],
    watchers: createChatWatcherTools({
      capabilities,
      environment: port,
      watchers: options.watchers,
      receipts: options.receipts,
      limits: options.limits,
    }),
    split: createForkSplitPort({
      fork: createWebForkPort(
        options.backend,
        keepReservation,
        options.postOutcomes,
      ),
      environment: port,
      limits: options.limits,
      receipts: options.receipts,
    }),
    pullRequestStatus:
      options.pullRequestStatus ?? createWebPullRequestStatusPort(),
    ...(options.memory === undefined
      ? {}
      : {
          memory: createMemoryTools({
            port: options.memory,
            receipts: options.receipts,
          }),
        }),
    ...(options.feed === undefined ? {} : { feed: options.feed }),
    ...(options.managedDelegation === undefined
      ? {}
      : {
          managedDelegation: {
            parentTools: options.managedDelegation.parentTools,
            requestSteering: options.managedDelegation.requestSteering,
            port:
              options.managedDelegation.port ??
              createWebManagedDelegationPort(),
          },
        }),
  });
}
