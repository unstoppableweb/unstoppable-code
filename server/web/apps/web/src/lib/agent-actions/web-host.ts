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

/**
 * The cloud agent action surface over a backend, a limits port, the chat
 * watcher port, and the one receipt store its chat writes and forks replay
 * from.
 */
export function createWebAgentActionSurface(options: {
  backend: WebAgentBackend;
  limits: AgentActionLimitsPort;
  watchers: AgentChatWatcherPort<WebAgentActionHost>;
  receipts: AgentActionReceiptStore<WebAgentActionHost>;
  brand: AgentActionBrand;
  /** The environment port; defaults to the cloud port over `backend`. */
  environment?: AgentEnvironmentPort<WebAgentActionHost>;
  /**
   * The transcript-read family's port; defaults to the web core's reads of
   * the owner's chats in the calling chat's workspace.
   */
  transcripts?: AgentTranscriptReadPort<WebAgentActionHost>;
  /**
   * The projects family's port; defaults to the cloud discovery and reads
   * over the owner's cloud projects.
   */
  projects?: AgentProjectBotPort<WebAgentActionHost>;
  /**
   * The projects family's writes; defaults to the cloud sends and creations
   * over `backend`, behind `receipts` and `limits`.
   */
  projectWrites?: AgentProjectWrites<WebAgentActionHost>;
  /** The pipelines port; defaults to cloud runs through the web core. */
  pipelines?: AgentPipelinesPort<WebAgentActionHost>;
  /** The execution actions' port; defaults to the chat's own cloud runs. */
  pipelineExecutions?: AgentPipelineExecutionsPort<WebAgentActionHost>;
  /**
   * GetGitHubPullRequestStatus's port; defaults to the owner's GitHub
   * connection behind the process's shared read cache.
   */
  pullRequestStatus?: AgentPullRequestStatusPort<WebAgentActionHost>;
  /**
   * The Feed tools' port, or nothing to leave them out: the endpoint passes
   * one only while the chat owner's `canopy-cloud-agent-feed` flag is on.
   */
  feed?: AgentFeedPort<WebAgentActionHost>;
  /**
   * The settings actions' port (CAN-6315), or nothing to leave them out: the
   * endpoint passes one only while the chat owner's
   * `canopy-cloud-agent-settings` flag is on.
   */
  settings?: AgentSettingsPort<WebAgentActionHost>;
  /**
   * Which managed delegation tools the calling chat gets (CAN-6301): the
   * parent tools for a chat that may delegate, RequestSteering for a
   * delegate. Omitted offers none. `port` defaults to the web core
   * operations, called in process.
   */
  managedDelegation?: {
    readonly parentTools: boolean;
    readonly requestSteering: boolean;
    readonly port?: AgentManagedDelegationPort<WebAgentActionHost>;
  };
  /**
   * Commits the limits reservation an idempotency key holds, once a fork
   * exists, so it stays counted if the follow-up post fails. Defaults to
   * nothing, for limits that are not durable.
   */
  keepReservation?: (
    host: WebAgentActionHost,
    idempotencyKey: string,
  ) => Promise<void>;
  /**
   * The durable record of posts whose outcome was unknown, so a retried
   * write recovers the turn Core may have accepted. Required: a host that
   * retries writes must say where that record lives.
   */
  postOutcomes: WebPostOutcomes;
  /**
   * The memory tools' port: the owner's synced user memory. Omitted, the
   * surface offers no memory tools; the endpoint passes it only while the
   * memory sync rollout serves the chat's owner (CAN-6314).
   */
  memory?: AgentMemoryPort<WebAgentActionHost>;
  /** The admitted, paged read-only slice over resolver-authorized scopes. */
  memoryReads?: boolean;
  memoryWrites?: boolean;
  /**
   * Whether to offer earlier-chat search and excerpt beside the memory reads.
   * Separate from `memoryReads`, whose admission reads the calling chat: no
   * caller sets it while those web-core operations hold a standing refusal
   * (CAN-5640), so the tools stay out of discovery.
   */
  chatHistory?: boolean;
  /**
   * The grant of a managed delegation child calling the surface. The child
   * gets only what the grant allows, and every other call is refused with
   * `policy_blocked` (CAN-6302).
   */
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
      // Recognize the portable schema for conformance, while the cloud
      // capability list keeps this type unsupported before dispatch.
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
      // A cloud chat has no window to navigate: `settings.open` answers a
      // web settings link, and the gateway actions read but never change
      // (CAN-6315). Without a port (the owner's rollout flag is off) the
      // capability list drops the types before dispatch, and this port is
      // never reached.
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
      // Cloud chats have no pipeline executor: every run they start runs in
      // the cloud, with no project (CAN-6339).
      createPipelinesActionFamily({
        receipts: options.receipts,
        capabilities,
        port: options.pipelines ?? createWebPipelinesPort(),
      }),
      // The cloud runs the chat's task started (CAN-6339).
      createPipelineExecutionsActionFamily({
        capabilities,
        port: options.pipelineExecutions ?? createWebPipelineExecutionsPort(),
      }),
      createPullRequestActionFamily({ port: webPullRequestPort }),
      // Code reviews posted as the GitHub App (CAN-6989).
      createPullRequestReviewActionFamily({ port: webPullRequestReviewPort }),
      createTranscriptReadActionFamily({
        port: options.transcripts ?? createWebTranscriptReadPort(),
      }),
      // Discovery, reads, and the writes the cloud capability list offers
      // (send, create a task, create a chat), each write behind the
      // session's receipts and limits, a send's inline watchers through the
      // chat watcher port. Steering and scheduling stay unsupported before
      // dispatch.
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
    // ScheduleWakeup is a write like the others: its retries replay from the
    // session's receipts, and each new wakeup counts against its limits.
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
    // SaveMemory replays a retried call from the session's receipts; it
    // starts no work, so it takes no agent action limits slot.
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
