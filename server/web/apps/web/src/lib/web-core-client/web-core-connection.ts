import {
  CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core/core/integration/mcp-scope-claims';
import type { RecommendedConnectorsClient } from '@canopy/app-core/client';
import {
  CoreCoworkRequestError,
  type CanopyCoreRelayLikeReply,
  type CoreCoworkInvoker,
  type CoreCoworkStream,
} from '@canopy/app-state/core-cowork';
import {
  CANOPY_CONNECTION_DEFAULTS,
  CanopyClientError,
  createCanopyClient,
  createCanopyClientLease,
  toCanopyClientError,
  type CanopyClient,
  type CanopyClientLease,
} from '@canopy/core-client';
import { connectCanopyHttp } from '@canopy/core-transport/http';
import {
  CANOPY_STREAM_DEFINITIONS,
  CORE_APPROVAL_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_QUERY_DEFINITIONS,
  CORE_APPROVAL_STREAM_DEFINITIONS,
  CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
  CORE_ARTIFACT_QUERY_DEFINITIONS,
  CORE_CHAT_AGENT_TASK_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SEND_SUPERSEDE_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_AGENT_TASK_QUERY_DEFINITIONS,
  CORE_CHAT_EVENTS_AGENT_WORK_REVISION,
  CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION,
  CORE_CHAT_EVENTS_SCHEMA_REVISION,
  CORE_CHAT_LIVE_EVENTS_SCHEMA_REVISION,
  CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
  CORE_CATALOG_MARKETPLACE_SYNC_SCHEMA_REVISION,
  CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
  CORE_CHAT_SNAPSHOT_GET_SCHEMA_REVISION,
  CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
  CORE_CHAT_LIVE_STREAM_DEFINITIONS,
  CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MARKETPLACE_QUERY_DEFINITIONS,
  CORE_CHAT_CONVERSATION_PAGE_QUERY_DEFINITIONS,
  CORE_CHAT_SECRET_QUERY_DEFINITIONS,
  CORE_CHAT_TURN_AUTHOR_QUERY_DEFINITIONS,
  CORE_CHAT_TASK_QUERY_DEFINITIONS,
  CORE_CHAT_TASK_STREAM_DEFINITIONS,
  CORE_CATALOG_INVOCABLE_QUERY_DEFINITIONS,
  CORE_CATALOG_QUERY_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS,
  CatalogRecommendedConnectorsDismissResultSchema,
  CatalogRecommendedConnectorsListResultSchema,
  CORE_CLOUD_RECOVERY_INSTRUCTION_DEFINITIONS,
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  CORE_PULL_REQUEST_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_MERGE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_ALIGN_BASE_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_REFRESH_INSTRUCTION_DEFINITIONS,
  CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION,
  CORE_QUERY_DEFINITIONS,
  CORE_SHARING_QUERIES,
  SHARED_WITH_ME_TASK_REVISION,
  CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_STREAM_DEFINITIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS,
  CORE_WORKSPACE_TEMPLATE_SHARE_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_TEMPLATE_SHARE_QUERY_DEFINITIONS,
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_PLUGINS_UPDATE_ADD_MCP_ACCOUNT_REVISION,
  CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS,
  WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS,
  WORKER_ARTIFACT_QUERY_DEFINITIONS,
  CORE_PIPELINE_CLOUD_MODEL_QUERY_DEFINITIONS,
  CORE_COST_CLOUD_RUN_QUERY_DEFINITIONS,
  CORE_PIPELINE_CLOUD_RUN_INSTRUCTION_DEFINITIONS,
  CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS,
  PIPELINE_DEFINITION_QUERY_DEFINITIONS,
  WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
  WORKER_FILESYSTEM_QUERY_DEFINITIONS,
  WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_CHANGE_QUERY_DEFINITIONS,
  WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS,
  WORKER_GIT_COMMIT_SCHEMA_REVISION,
  WORKER_GIT_DIFF_SCHEMA_REVISION,
  WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_QUERY_DEFINITIONS,
  WORKER_PIPELINE_STREAM_DEFINITIONS,
  WORKER_SCRIPT_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_KEEPALIVE_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_STREAM_DEFINITIONS,
  type CanopyErrorPayload,
  type CanopyInstructionDefinitionMap,
  type CanopyQueryDefinitionMap,
  type CanopyStreamDefinitionMap,
} from '@canopy/protocol/canopy-core';
import { fetchBackendUrl } from '@/lib/backend-api/base';

export const WEB_CORE_CONNECTIONS_PATH = '/cloud/core/connections';

export const WEB_CORE_LEASE_RENEWAL_MS = 30_000;

export interface WebCoreClientDefinitions {
  readonly queries: CanopyQueryDefinitionMap;
  readonly instructions: CanopyInstructionDefinitionMap;
  readonly streams: CanopyStreamDefinitionMap;
}

export const WEB_CORE_CLIENT_DEFINITIONS: WebCoreClientDefinitions = {
  queries: {
    'core.catalog.recommendedConnectors.list':
      CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[
        'core.catalog.recommendedConnectors.list'
      ],
    ...CORE_CHAT_SECRET_QUERY_DEFINITIONS,
    ...CORE_CHAT_TURN_AUTHOR_QUERY_DEFINITIONS,
    'core.chat.snapshot.get': CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'],
    ...CORE_CHAT_CONVERSATION_PAGE_QUERY_DEFINITIONS,
    ...CORE_CATALOG_MARKETPLACE_QUERY_DEFINITIONS,
    'core.chat.transcript.page':
      CORE_QUERY_DEFINITIONS['core.chat.transcript.page'],
    'core.workspace.list': CORE_QUERY_DEFINITIONS['core.workspace.list'],
    'core.workspace.get': CORE_QUERY_DEFINITIONS['core.workspace.get'],
    'core.worktree.list': CORE_QUERY_DEFINITIONS['core.worktree.list'],
    'core.worktree.get': CORE_QUERY_DEFINITIONS['core.worktree.get'],
    ...CORE_CHAT_TASK_QUERY_DEFINITIONS,
    ...CORE_CHAT_AGENT_TASK_QUERY_DEFINITIONS,
    'core.artifact.list': CORE_ARTIFACT_QUERY_DEFINITIONS['core.artifact.list'],
    'worker.artifact.download.open':
      WORKER_ARTIFACT_QUERY_DEFINITIONS['worker.artifact.download.open'],
    'worker.filesystem.roots.list':
      WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.roots.list'],
    'worker.filesystem.directory.list':
      WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.directory.list'],
    'worker.filesystem.file.read':
      WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.file.read'],
    'worker.filesystem.link.resolve':
      WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.link.resolve'],
    'worker.filesystem.search':
      WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.search'],
    'worker.pipeline.execution.list':
      WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.list'],
    'worker.pipeline.execution.get':
      WORKER_PIPELINE_QUERY_DEFINITIONS['worker.pipeline.execution.get'],
    'core.pipeline.execution.stepLog.read':
      CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS[
        'core.pipeline.execution.stepLog.read'
      ],
    'core.pipeline.execution.artifact.read':
      CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS[
        'core.pipeline.execution.artifact.read'
      ],
    'core.cost.cloudRun.get':
      CORE_COST_CLOUD_RUN_QUERY_DEFINITIONS['core.cost.cloudRun.get'],
    'core.pipeline.definition.list':
      PIPELINE_DEFINITION_QUERY_DEFINITIONS['core.pipeline.definition.list'],
    'core.pipeline.definition.get':
      PIPELINE_DEFINITION_QUERY_DEFINITIONS['core.pipeline.definition.get'],
    'core.pipeline.cloudModels.preflight':
      CORE_PIPELINE_CLOUD_MODEL_QUERY_DEFINITIONS[
        'core.pipeline.cloudModels.preflight'
      ],
    ...CORE_SHARING_QUERIES,
    'core.archive.container.list':
      CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.container.list'],
    ...CORE_APPROVAL_QUERY_DEFINITIONS,
    'core.operation.get': CORE_QUERY_DEFINITIONS['core.operation.get'],
    'core.catalog.snapshot.get':
      CORE_CATALOG_QUERY_DEFINITIONS['core.catalog.snapshot.get'],
    ...CORE_CATALOG_INVOCABLE_QUERY_DEFINITIONS,
    ...CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS,
    ...CORE_WORKSPACE_TEMPLATE_SHARE_QUERY_DEFINITIONS,
    'worker.git.diff.get':
      WORKER_GIT_CHANGE_QUERY_DEFINITIONS['worker.git.diff.get'],
    'core.managedDelegation.list':
      CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS['core.managedDelegation.list'],
    'core.managedDelegation.get':
      CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS['core.managedDelegation.get'],
    ...CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_QUERY_DEFINITIONS,
  },
  instructions: {
    ...CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_INSTRUCTION_DEFINITIONS,
    'core.catalog.recommendedConnectors.dismiss':
      CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS[
        'core.catalog.recommendedConnectors.dismiss'
      ],
    'core.catalog.suggestedBots.hide':
      CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[
        'core.catalog.suggestedBots.hide'
      ],
    ...WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
    ...WORKER_TERMINAL_KEEPALIVE_INSTRUCTION_DEFINITIONS,
    ...CORE_WORKSPACE_TEMPLATE_SHARE_INSTRUCTION_DEFINITIONS,
    ...CORE_CHAT_AGENT_TASK_INSTRUCTION_DEFINITIONS,
    'core.chat.create': CORE_INSTRUCTION_DEFINITIONS['core.chat.create'],
    'core.chat.turn.cancel':
      CORE_INSTRUCTION_DEFINITIONS['core.chat.turn.cancel'],
    'core.chat.update': CORE_INSTRUCTION_DEFINITIONS['core.chat.update'],
    'core.chat.delete': CORE_INSTRUCTION_DEFINITIONS['core.chat.delete'],
    'core.chat.fork': CORE_INSTRUCTION_DEFINITIONS['core.chat.fork'],
    ...CORE_APPROVAL_INSTRUCTION_DEFINITIONS,
    ...CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
    ...CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS,
    ...CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS,
    'core.chat.message.send':
      CORE_INSTRUCTION_DEFINITIONS['core.chat.message.send'],
    ...CORE_CHAT_SEND_SUPERSEDE_INSTRUCTION_DEFINITIONS,
    'core.chat.queue.entry.cancel':
      CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.cancel'],
    'core.chat.queue.entry.force':
      CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.force'],
    'core.chat.queue.entry.update':
      CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.update'],
    ...WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS,
    'core.workspace.create':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.workspace.create'],
    'core.workspace.reorder':
      CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS['core.workspace.reorder'],
    'core.workspace.update':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.workspace.update'],
    'core.workspace.cowork.update':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.workspace.cowork.update'
      ],
    'core.workspace.plugins.update':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.workspace.plugins.update'
      ],
    'core.workspace.instructions.update':
      CORE_WORKSPACE_INSTRUCTIONS_INSTRUCTIONS[
        'core.workspace.instructions.update'
      ],
    'core.worktree.archive':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.archive'],
    'core.worktree.create':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.create'],
    'core.worktree.update':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.update'],
    ...CORE_CLOUD_RECOVERY_INSTRUCTION_DEFINITIONS,
    'core.worktree.delete':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.delete'],
    'core.archive.container.update':
      CORE_ARCHIVE_INSTRUCTION_DEFINITIONS['core.archive.container.update'],
    'core.archive.container.restore':
      CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS[
        'core.archive.container.restore'
      ],
    'core.archive.container.delete':
      CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS[
        'core.archive.container.delete'
      ],
    ...CORE_PULL_REQUEST_REFRESH_INSTRUCTION_DEFINITIONS,
    ...WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
    'worker.filesystem.entry.delete':
      WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS[
        'worker.filesystem.entry.delete'
      ],
    'worker.filesystem.entry.move':
      WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS[
        'worker.filesystem.entry.move'
      ],
    'core.pullRequest.create':
      CORE_PULL_REQUEST_INSTRUCTION_DEFINITIONS['core.pullRequest.create'],
    ...CORE_PULL_REQUEST_MERGE_INSTRUCTION_DEFINITIONS,
    'core.workspace.composition.combine':
      CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[
        'core.workspace.composition.combine'
      ],
    'core.workspace.composition.retry':
      CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[
        'core.workspace.composition.retry'
      ],
    'worker.git.commit':
      WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS['worker.git.commit'],
    'worker.git.push':
      WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS['worker.git.push'],
    'worker.git.pull':
      WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS['worker.git.pull'],
    'worker.git.fetch':
      WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS['worker.git.fetch'],
    ...CORE_PULL_REQUEST_ALIGN_BASE_INSTRUCTION_DEFINITIONS,
    'core.operation.cancel':
      CORE_INSTRUCTION_DEFINITIONS['core.operation.cancel'],
    'worker.script.execute':
      WORKER_SCRIPT_INSTRUCTION_DEFINITIONS['worker.script.execute'],
    'worker.script.execution.cancel':
      WORKER_SCRIPT_INSTRUCTION_DEFINITIONS['worker.script.execution.cancel'],
    'core.pipeline.execution.start':
      CORE_PIPELINE_CLOUD_RUN_INSTRUCTION_DEFINITIONS[
        'core.pipeline.execution.start'
      ],
    'worker.pipeline.execution.cancel':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.cancel'
      ],
    'worker.pipeline.execution.resume':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.resume'
      ],
    'worker.pipeline.execution.retry':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.execution.retry'
      ],
    'worker.pipeline.matrixJob.retry':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.matrixJob.retry'
      ],
    'worker.pipeline.matrixVariant.cancel':
      WORKER_PIPELINE_INSTRUCTION_DEFINITIONS[
        'worker.pipeline.matrixVariant.cancel'
      ],
    'core.managedDelegation.stop':
      CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS[
        'core.managedDelegation.stop'
      ],
    'core.managedDelegation.stopAll':
      CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS[
        'core.managedDelegation.stopAll'
      ],
  },
  streams: {
    'core.events.subscribe':
      CORE_TRANSPORT_STREAM_DEFINITIONS['core.events.subscribe'],
    'core.chat.events': CANOPY_STREAM_DEFINITIONS['core.chat.events'],
    'core.approval.request.events':
      CORE_APPROVAL_STREAM_DEFINITIONS['core.approval.request.events'],
    'core.chat.live.events':
      CORE_CHAT_LIVE_STREAM_DEFINITIONS['core.chat.live.events'],
    ...CORE_CHAT_TASK_STREAM_DEFINITIONS,
    ...WORKER_TERMINAL_STREAM_DEFINITIONS,
    'worker.pipeline.execution.events':
      WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.execution.events'],
  },
};

const HOST_INSTRUCTIONS: CanopyInstructionDefinitionMap = {
  'core.client.lease.acquire':
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.acquire'],
  'core.client.lease.renew':
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.renew'],
  'core.client.lease.release':
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.release'],
  'core.events.ack': CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.events.ack'],
  'core.events.unsubscribe':
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.events.unsubscribe'],
};

export type WebCoreConnectionState =
  | 'connecting'
  | 'online'
  | 'offline'
  | 'closed';

export interface WebCoreConnectionSnapshot {
  readonly state: WebCoreConnectionState;
  readonly authorityId: string | null;
  readonly generation: number;
  readonly error: CanopyErrorPayload | null;
}

export interface WebCoreInvoker extends CoreCoworkInvoker {
  request(
    method: string,
    params: Record<string, unknown>,
    options?: {
      readonly headers?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
      readonly keepalive?: boolean;
    },
  ): Promise<CanopyCoreRelayLikeReply>;
}

export interface WebCoreConnection {
  getSnapshot(): WebCoreConnectionSnapshot;
  subscribe(listener: () => void): () => void;
  readonly signal: AbortSignal;
  readonly invoker: WebCoreInvoker;
  schemaRevision?(method: string): number;
  keepOpen?<T>(write: () => Promise<T>): Promise<T>;
  released?(capMs: number): Promise<void> | null;
  serves?(method: string): boolean;
  close(reason?: 'normal_shutdown' | 'sign_out'): Promise<void>;
}

export interface WebCoreConnectionOptions {
  readonly fetch?: (path: string, init?: RequestInit) => Promise<Response>;
  readonly definitions?: WebCoreClientDefinitions;
  readonly clientVersion?: string;
}

const NEVER = { kind: 'never' } as const;
const OFFLINE: CanopyErrorPayload = {
  kind: 'unavailable',
  message: 'The cloud core is offline.',
  retry: { kind: 'same_request' },
};
const CLOSED: CanopyErrorPayload = {
  kind: 'cancelled',
  message: 'The cloud core connection was closed.',
  retry: NEVER,
};
const SETUP_TIMED_OUT: CanopyErrorPayload = {
  kind: 'unavailable',
  message: 'The cloud core did not answer in time.',
  retry: { kind: 'same_request' },
};
const DROPPED: CanopyErrorPayload = {
  kind: 'unavailable',
  message: 'The cloud core connection dropped.',
  retry: { kind: 'same_request' },
};
const TERMINAL_KINDS = new Set(['unauthenticated', 'permission_denied']);

const refusesForGood = (error: CanopyErrorPayload): boolean =>
  error.kind === 'unavailable' && error.retry.kind === 'never';

const endsConnection = (error: CanopyErrorPayload): boolean =>
  TERMINAL_KINDS.has(error.kind) || refusesForGood(error);

export function webCoreRefused({
  state,
  generation,
  error,
}: WebCoreConnectionSnapshot): boolean {
  return (
    state === 'offline' &&
    generation === 0 &&
    error !== null &&
    refusesForGood(error)
  );
}

export function webCoreUnlessRefused(
  connection: WebCoreConnection | null,
): WebCoreConnection | null {
  return connection !== null && webCoreRefused(connection.getSnapshot())
    ? null
    : connection;
}

export function webCoreSettled({
  state,
  error,
}: WebCoreConnectionSnapshot): boolean {
  return (
    state === 'online' ||
    state === 'closed' ||
    (state === 'offline' && error !== null && endsConnection(error))
  );
}

export function webCoreConnectSettled(
  connection: Pick<WebCoreConnection, 'getSnapshot' | 'subscribe'>,
): Promise<void> {
  return new Promise((resolve) => {
    if (connection.getSnapshot().state !== 'connecting') return resolve();
    const stop = connection.subscribe(() => {
      if (connection.getSnapshot().state === 'connecting') return;
      stop();
      resolve();
    });
  });
}

export function webCoreOnlineOrEnded(
  connection: WebCoreConnection,
): Promise<void> {
  const done = (): boolean => webCoreSettled(connection.getSnapshot());
  return new Promise((resolve) => {
    if (done()) return resolve();
    const stop = connection.subscribe(() => {
      if (!done()) return;
      stop();
      resolve();
    });
  });
}
const ABORTED = AbortSignal.abort();
const ignore = (): void => {};

const hasOwn = (map: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(map, key);

const READ_REVISIONS: Readonly<Record<string, number>> = {
  'core.catalog.marketplace.sync':
    CORE_CATALOG_MARKETPLACE_SYNC_SCHEMA_REVISION,
  'core.archive.container.list': CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
  'core.chat.events': CORE_CHAT_EVENTS_AGENT_WORK_REVISION,
  'core.chat.live.events': CORE_CHAT_LIVE_EVENTS_SCHEMA_REVISION,
  'core.chat.snapshot.get': CORE_CHAT_SNAPSHOT_GET_SCHEMA_REVISION,
  'core.chat.transcript.page': CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
  'core.pullRequest.refresh': CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION,
  'core.sharing.chats.sharedWithMe.list': SHARED_WITH_ME_TASK_REVISION,
  'worker.git.commit': WORKER_GIT_COMMIT_SCHEMA_REVISION,
  'worker.git.diff.get': WORKER_GIT_DIFF_SCHEMA_REVISION,
};

const READ_REVISION_FLOORS: Readonly<Record<string, number>> = {
  'core.pullRequest.refresh': 2,
  'core.chat.events': CORE_CHAT_EVENTS_SCHEMA_REVISION,
  'core.chat.live.events': 2,
};

const OPT_IN_PARAMS: Readonly<
  Record<string, Readonly<Record<string, number>>>
> = {
  'core.chat.snapshot.get': {
    conversation: CORE_CHAT_SNAPSHOT_GET_CONVERSATION_REVISION,
  },
};

function withRevision(
  client: CanopyClient,
  method: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  let revision = hasOwn(READ_REVISIONS, method)
    ? READ_REVISIONS[method]
    : undefined;
  const advertised = client.manifest.schemaRevisions?.get(method) ?? 1;
  let sent = params;
  const optIns = hasOwn(OPT_IN_PARAMS, method)
    ? OPT_IN_PARAMS[method]
    : undefined;
  for (const [key, needs] of Object.entries(optIns ?? {})) {
    if (!hasOwn(sent, key)) continue;
    if (advertised >= needs) {
      revision = Math.max(revision ?? needs, needs);
    } else {
      sent = Object.fromEntries(
        Object.entries(sent).filter(([name]) => name !== key),
      );
    }
  }
  if (
    revision !== undefined &&
    hasOwn(READ_REVISION_FLOORS, method) &&
    advertised >= READ_REVISION_FLOORS[method]
  )
    revision = Math.min(revision, advertised);
  const scope: unknown = sent.scope;
  if (
    method === 'core.chat.events' &&
    typeof scope === 'object' &&
    scope !== null &&
    'chatId' in scope
  )
    revision = CORE_CHAT_EVENTS_CHAT_SCOPE_REVISION;
  return revision !== undefined && advertised >= revision
    ? { ...sent, revision }
    : sent;
}

const unavailableMethod = (method: string): CanopyErrorPayload => ({
  kind: 'capability_unavailable',
  message: `${method} is not available on this connection.`,
  retry: NEVER,
});

const RECOMMENDATIONS_LIST = 'core.catalog.recommendedConnectors.list';
const RECOMMENDATIONS_DISMISS = 'core.catalog.recommendedConnectors.dismiss';
const PLUGINS_UPDATE = 'core.workspace.plugins.update';

export function webCoreServesRecommendedConnectors(
  connection: WebCoreConnection,
): boolean {
  return (
    connection.getSnapshot().state === 'online' &&
    connection.serves?.(RECOMMENDATIONS_LIST) === true &&
    connection.serves?.(RECOMMENDATIONS_DISMISS) === true
  );
}

export function createWebCoreRecommendedConnectorsClient(
  connection: WebCoreConnection,
  isCurrent: () => boolean,
): RecommendedConnectorsClient {
  const { generation } = connection.getSnapshot();
  const servesUseHere =
    (connection.schemaRevision?.(PLUGINS_UPDATE) ?? 1) >=
    CORE_WORKSPACE_PLUGINS_UPDATE_ADD_MCP_ACCOUNT_REVISION;
  const request = async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    if (!isCurrent()) throw new CanopyClientError(CLOSED);
    const snapshot = connection.getSnapshot();
    if (snapshot.state !== 'online')
      throw new CanopyClientError(snapshot.error ?? OFFLINE);
    if (snapshot.generation !== generation) throw new CanopyClientError(CLOSED);
    if (connection.serves?.(method) !== true)
      throw new CanopyClientError(unavailableMethod(method));
    const { signal } = connection;
    const reply = await connection.invoker.request(method, params, { signal });
    if (!isCurrent()) throw new CanopyClientError(CLOSED);
    if (signal.aborted)
      throw new CanopyClientError(connection.getSnapshot().error ?? DROPPED);
    if (!reply.ok) throw new CanopyClientError(reply.error);
    return reply.value;
  };
  return {
    list: async (
      filter = {},
    ): ReturnType<RecommendedConnectorsClient['list']> =>
      CatalogRecommendedConnectorsListResultSchema.parse(
        await request(RECOMMENDATIONS_LIST, filter),
      ),
    dismiss: async ({
      idempotencyKey,
      ...params
    }): ReturnType<RecommendedConnectorsClient['dismiss']> =>
      CatalogRecommendedConnectorsDismissResultSchema.parse(
        await request(RECOMMENDATIONS_DISMISS, {
          ...params,
          _meta: { idempotencyKey },
        }),
      ),
    ...(servesUseHere
      ? {
          useHere: async ({
            projectId,
            ref,
            replaceConfigIds,
            expectedOwner,
          }) => {
            const result = CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
              'core.workspace.plugins.update'
            ].result.parse(
              await request(PLUGINS_UPDATE, {
                workspaceId: projectId,
                change: {
                  kind: 'addMcpAccount',
                  ref,
                  replaceConfigIds,
                  onlyIfNoneSelected: true,
                  expectedOwner,
                },
                _meta: { idempotencyKey: crypto.randomUUID() },
              }),
            );
            return {
              outcome:
                result.skipped === 'ownerChanged'
                  ? 'excluded'
                  : result.skipped === 'unresolvedSelection'
                    ? 'unresolved'
                    : result.skipped === 'alreadySelected'
                      ? 'skipped'
                      : result.written
                        ? 'added'
                        : 'unchanged',
            };
          },
        }
      : {}),
  };
}
export const WEB_CORE_CLOSE_WRITE_WAIT_MS = 1_000;
export const WEB_CORE_KEEP_OPEN_CAP_MS = 30_000;

const ACK_PAUSE_MS = 250;
const ACK_PAUSE_MAX_ITEMS = 32;
const PACED_ACK_STREAMS: ReadonlySet<string> = new Set([
  'core.approval.request.events',
  'core.chat.events',
  'core.chat.live.events',
  'core.chat.task.events',
  'worker.pipeline.execution.events',
]);

const isIdleItem = (item: unknown): boolean =>
  Reflect.get(Object(item), 'kind') === 'idle';

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

const foreground = (): boolean =>
  typeof document === 'undefined' || document.visibilityState !== 'hidden';

class WebCoreConnectionOwner implements WebCoreConnection {
  private snapshot: WebCoreConnectionSnapshot = {
    state: 'connecting',
    authorityId: null,
    generation: 0,
    error: null,
  };
  private readonly listeners = new Set<() => void>();
  private readonly lifetime = new AbortController();
  private current: {
    readonly client: CanopyClient;
    readonly controller: AbortController;
  } | null = null;
  private lease: CanopyClientLease<CanopyClient> | null = null;
  private closing: Promise<void> | null = null;
  private readonly writes = new Set<Promise<void>>();
  private readonly fetch: NonNullable<WebCoreConnectionOptions['fetch']>;
  private readonly definitions: WebCoreClientDefinitions;
  private readonly clientDefinitions: WebCoreClientDefinitions;
  private readonly clientVersion: string;
  private readonly clientInstanceId = crypto.randomUUID();

  constructor(options: WebCoreConnectionOptions) {
    this.fetch = options.fetch ?? fetchBackendUrl;
    this.definitions = options.definitions ?? WEB_CORE_CLIENT_DEFINITIONS;
    this.clientDefinitions = {
      ...this.definitions,
      instructions: { ...this.definitions.instructions, ...HOST_INSTRUCTIONS },
    };
    this.clientVersion = options.clientVersion ?? '0.0.0';
    void this.run();
  }

  getSnapshot(): WebCoreConnectionSnapshot {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    if (this.closing) return ignore;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get signal(): AbortSignal {
    return this.current?.controller.signal ?? ABORTED;
  }

  schemaRevision(method: string): number {
    return this.current?.client.manifest.schemaRevisions?.get(method) ?? 1;
  }

  serves(method: string): boolean {
    const manifest = this.current?.client.manifest;
    return (
      manifest?.has('operations', method) === true ||
      manifest?.has('streams', method) === true
    );
  }

  close(
    reason: 'normal_shutdown' | 'sign_out' = 'normal_shutdown',
  ): Promise<void> {
    if (this.closing) return this.closing;
    this.current?.controller.abort();
    this.current = null;
    this.publish({ ...this.snapshot, state: 'closed', error: CLOSED });
    this.listeners.clear();
    const { lease } = this;
    const writes = [...this.writes];
    this.closing = (async (): Promise<void> => {
      if (writes.length > 0) {
        const landed = new AbortController();
        void Promise.all(writes).then(() => landed.abort());
        await pause(WEB_CORE_CLOSE_WRITE_WAIT_MS, landed.signal);
      }
      await lease?.release(reason).catch(ignore);
      this.lifetime.abort();
    })();
    return this.closing;
  }

  private kept = 0;
  private readonly onReleased = new Set<() => void>();

  readonly keepOpen = async <T>(write: () => Promise<T>): Promise<T> => {
    this.kept += 1;
    try {
      return await write();
    } finally {
      this.kept -= 1;
      if (this.kept === 0) for (const done of [...this.onReleased]) done();
    }
  };

  released(capMs: number): Promise<void> | null {
    if (this.kept === 0) return null;
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.onReleased.delete(done);
        resolve();
      };
      const timer = setTimeout(done, capMs);
      this.onReleased.add(done);
    });
  }

  private write<T>(call: Promise<T>): Promise<T> {
    const settled = call.then(ignore, ignore);
    this.writes.add(settled);
    void settled.then(() => this.writes.delete(settled));
    return call;
  }

  readonly invoker: WebCoreInvoker = {
    request: async (
      method,
      params,
      options = {},
    ): Promise<CanopyCoreRelayLikeReply> => {
      const client = this.current?.client;
      if (!client) return { ok: false, error: this.unavailable() };
      const kind = hasOwn(this.definitions.queries, method)
        ? 'query'
        : hasOwn(this.definitions.instructions, method)
          ? 'instruction'
          : null;
      if (!kind) return { ok: false, error: unavailableMethod(method) };
      const sent = withRevision(client, method, params);
      const { keepalive, ...queryOptions } = options;
      try {
        const value =
          kind === 'query'
            ? await client.query(method, sent, queryOptions)
            : await this.write(
                client.instruction(method, sent, {
                  ...queryOptions,
                  ...(keepalive === true ? { keepalive } : {}),
                }),
              );
        return this.closing
          ? { ok: false, error: CLOSED }
          : { ok: true, value };
      } catch (error) {
        return {
          ok: false,
          error: this.closing ? CLOSED : toCanopyClientError(error).payload,
        };
      }
    },

    openStream: async (method, params): Promise<CoreCoworkStream> => {
      if (!this.current) throw new CoreCoworkRequestError(this.unavailable());
      const { client, controller } = this.current;
      if (!hasOwn(this.definitions.streams, method))
        throw new CoreCoworkRequestError(unavailableMethod(method));
      const handle = await client
        .openStream(method, withRevision(client, method, params))
        .catch((error: unknown) => {
          throw new CoreCoworkRequestError(toCanopyClientError(error).payload);
        });
      if (this.closing) {
        handle.close();
        throw new CoreCoworkRequestError(CLOSED);
      }
      const frames = handle.frames[Symbol.asyncIterator]();
      const { subscriptionId } = handle.openResult;
      let closed = false;
      let newest: unknown = null;
      let acking = false;
      let waiting = 0;
      let paused = new AbortController();
      const ack = (cursor: unknown, last: boolean): void => {
        newest = cursor;
        waiting += 1;
        if (last || waiting >= ACK_PAUSE_MAX_ITEMS) paused.abort();
        if (acking) return;
        acking = true;
        void (async (): Promise<void> => {
          let delayMs = 500;
          while (newest !== null) {
            const target = newest;
            newest = null;
            waiting = 0;
            paused = new AbortController();
            try {
              await client.instruction('core.events.ack', {
                subscriptionId,
                cursor: target,
              });
              delayMs = 500;
              if (newest !== null && PACED_ACK_STREAMS.has(method))
                await Promise.race([
                  pause(ACK_PAUSE_MS, paused.signal),
                  pause(ACK_PAUSE_MS, controller.signal),
                ]);
            } catch (error) {
              const { retry } = toCanopyClientError(error).payload;
              if (retry.kind === 'never' || this.closing) break;
              newest ??= target;
              await pause(delayMs, client.signal);
              if (client.signal.aborted) break;
              delayMs = Math.min(delayMs * 2, 8_000);
            }
          }
          acking = false;
        })();
      };
      return {
        next: async () => {
          if (closed || this.closing) return { done: true };
          const read = await frames.next();
          if (read.done || closed || this.closing) return { done: true };
          const frame = read.value;
          if (frame.kind === 'item') ack(frame.cursor, isIdleItem(frame.item));
          return { done: false, value: frame };
        },
        close: () => {
          closed = true;
          paused.abort();
          handle.close();
          return Promise.resolve();
        },
      };
    },
  };

  private unavailable(): CanopyErrorPayload {
    return this.closing ? CLOSED : (this.snapshot.error ?? OFFLINE);
  }

  private publish(next: WebCoreConnectionSnapshot): void {
    if (this.closing) return;
    this.snapshot = next;
    for (const listener of Array.from(this.listeners)) listener();
  }

  private async run(): Promise<void> {
    let delayMs: number = CANOPY_CONNECTION_DEFAULTS.retryInitialDelayMs;
    while (!this.closing) {
      const { failure, connected } = await this.hold();
      if (this.closing) return;
      this.offline(failure);
      if (endsConnection(failure)) return;
      if (connected) delayMs = CANOPY_CONNECTION_DEFAULTS.retryInitialDelayMs;
      await pause(delayMs, this.lifetime.signal);
      delayMs = Math.min(
        delayMs * 2,
        CANOPY_CONNECTION_DEFAULTS.retryMaxDelayMs,
      );
    }
  }

  private async hold(): Promise<{
    failure: CanopyErrorPayload;
    connected: boolean;
  }> {
    let client: CanopyClient;
    try {
      client = await this.open();
    } catch (error) {
      return { failure: toCanopyClientError(error).payload, connected: false };
    }
    if (this.closing) {
      void client.close().catch(ignore);
      return { failure: CLOSED, connected: false };
    }
    let connected = false;
    const settled = new AbortController();
    return new Promise<{ failure: CanopyErrorPayload; connected: boolean }>(
      (resolve) => {
        const lease = createCanopyClientLease({
          client,
          attach: () => this.open(),
          identity: {
            clientInstanceId: this.clientInstanceId,
            interfaceKind: 'http',
            label: 'Web app',
          },
          renewalIntervalMs: WEB_CORE_LEASE_RENEWAL_MS,
          presence: () => ({ interactive: true, foreground: foreground() }),
          onError: (error) => {
            if (lease.state !== 'failed') return;
            void lease.client.close().catch(ignore);
            resolve({ failure: error.payload, connected });
          },
        });
        this.lease = lease;
        this.lifetime.signal.addEventListener(
          'abort',
          () => resolve({ failure: CLOSED, connected }),
          { once: true, signal: settled.signal },
        );
        const watch = (): void => {
          const stop = lease.register(
            crypto.randomUUID(),
            (_lease, adopted) => {
              stop();
              connected = true;
              this.online(adopted, watch);
            },
          );
        };
        watch();
        lease.acquire().catch((error: unknown) => {
          if (lease.state === 'failed') return;
          resolve({ failure: toCanopyClientError(error).payload, connected });
        });
      },
    ).finally(() => settled.abort());
  }

  private open(): Promise<CanopyClient> {
    const attempt = new AbortController();
    const { signal } = attempt;
    const lifetime = this.lifetime.signal;
    lifetime.addEventListener('abort', () => attempt.abort(), {
      once: true,
      signal,
    });
    if (lifetime.aborted) attempt.abort();
    const opening = (async (): Promise<CanopyClient> => {
      const connection = await connectCanopyHttp({
        endpoint: WEB_CORE_CONNECTIONS_PATH,
        fetch: this.fetch,
        signal,
      });
      return createCanopyClient({
        connection,
        clientName: 'canopy-web',
        clientVersion: this.clientVersion,
        definitions: this.clientDefinitions,
        signal,
      });
    })();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        attempt.abort();
        reject(new CanopyClientError(SETUP_TIMED_OUT));
      }, CANOPY_CONNECTION_DEFAULTS.connectTimeoutMs);
      opening.then(
        (client) => {
          clearTimeout(timer);
          client.signal.addEventListener('abort', () => attempt.abort(), {
            once: true,
          });
          resolve(client);
        },
        (error: unknown) => {
          clearTimeout(timer);
          attempt.abort();
          reject(error);
        },
      );
    });
  }

  private online(client: CanopyClient, watch: () => void): void {
    if (this.closing) return;
    this.current?.controller.abort();
    const controller = new AbortController();
    this.current = { client, controller };
    const dropped = (): void => {
      if (this.current?.controller !== controller) return;
      this.offline(DROPPED);
      watch();
    };
    client.signal.addEventListener('abort', dropped, { once: true });
    this.publish({
      state: 'online',
      authorityId: client.identity.authorityId,
      generation: this.snapshot.generation + 1,
      error: null,
    });
    if (client.signal.aborted) dropped();
  }

  private offline(error: CanopyErrorPayload): void {
    this.current?.controller.abort();
    this.current = null;
    if (this.snapshot.state === 'offline' && this.snapshot.error === error)
      return;
    this.publish({ ...this.snapshot, state: 'offline', error });
  }
}

export function createWebCoreConnection(
  options: WebCoreConnectionOptions = {},
): WebCoreConnection {
  return new WebCoreConnectionOwner(options);
}
