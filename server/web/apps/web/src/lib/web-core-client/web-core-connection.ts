// ---------------------------------------------------------------------------
// The browser's connection to the web core (CAN-6091, parent CAN-4094).
//
// One shared-protocol connection per signed-in account and auth generation,
// POST plus SSE over `/api/cloud/core/connections` with the session cookie
// (`fetchBackendUrl`). It holds a client lease (ADR 13a, HTTP: 30 s renewal),
// reconnects through the lease, which replays an unresolved acquire with its
// original key so a reconnect never duplicates work, and starts a fresh lease
// after a longer outage. It caches no domain data: offline, every call fails
// `unavailable`. Closing it, on sign-out or an account change, releases the
// lease and fences every later reply and frame.
//
// Cloud chat transcripts read through it (CAN-6092), and cloud terminals
// run on it while the realtime push stream is on (CAN-6094); CAN-6092
// (the rest of chats) and CAN-6093 (projects, files, Git, PRs, scripts)
// move the rest onto `invoker`, adding their operations to
// WEB_CORE_CLIENT_DEFINITIONS. The Workflows page lists the workflows a
// cloud run can use and starts, reads and controls the account's cloud runs
// on it (CAN-6341).
// ---------------------------------------------------------------------------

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

/** The connections collection, after `/api` (see `fetchBackendUrl`). */
export const WEB_CORE_CONNECTIONS_PATH = '/cloud/core/connections';

/** ADR 13a, HTTP row: renew every 30 s; the web core's TTL is three renewals. */
export const WEB_CORE_LEASE_RENEWAL_MS = 30_000;

export interface WebCoreClientDefinitions {
  readonly queries: CanopyQueryDefinitionMap;
  readonly instructions: CanopyInstructionDefinitionMap;
  readonly streams: CanopyStreamDefinitionMap;
}

/** What `invoker` may call: the features that moved onto the web core. */
export const WEB_CORE_CLIENT_DEFINITIONS: WebCoreClientDefinitions = {
  queries: {
    'core.catalog.recommendedConnectors.list':
      CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS[
        'core.catalog.recommendedConnectors.list'
      ],
    // A cloud chat's Secrets chip (agent secret requests).
    ...CORE_CHAT_SECRET_QUERY_DEFINITIONS,
    ...CORE_CHAT_TURN_AUTHOR_QUERY_DEFINITIONS,
    // Cloud chat reads (CAN-6092).
    'core.chat.snapshot.get': CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'],
    // A v2 chat's conversation and older history, paged (CAN-6924).
    ...CORE_CHAT_CONVERSATION_PAGE_QUERY_DEFINITIONS,
    // The cloud marketplace sources (CAN-6924).
    ...CORE_CATALOG_MARKETPLACE_QUERY_DEFINITIONS,
    'core.chat.transcript.page':
      CORE_QUERY_DEFINITIONS['core.chat.transcript.page'],
    // Background cowork chats' rail state, and the cloud listing (CAN-6092).
    'core.workspace.list': CORE_QUERY_DEFINITIONS['core.workspace.list'],
    // The cloud project settings dialog's read, at revision 2 (CAN-6093).
    'core.workspace.get': CORE_QUERY_DEFINITIONS['core.workspace.get'],
    // The cloud listing's worktrees, read beside it (CAN-6092, CAN-6093).
    'core.worktree.list': CORE_QUERY_DEFINITIONS['core.worktree.list'],
    // A cloud worktree's first-chat creation, as its GET route reads it (CAN-6110).
    'core.worktree.get': CORE_QUERY_DEFINITIONS['core.worktree.get'],
    ...CORE_CHAT_TASK_QUERY_DEFINITIONS,
    // A cloud chat's agent tasks, stop controls and Subagents roots
    // (CAN-6107); agentWork.get also badges a parked chat (CAN-4050).
    ...CORE_CHAT_AGENT_TASK_QUERY_DEFINITIONS,
    // A cloud chat's saved files (deliverables) listing (CAN-6093).
    'core.artifact.list': CORE_ARTIFACT_QUERY_DEFINITIONS['core.artifact.list'],
    // Cloud chat attachment and workspace file downloads (CAN-6108).
    'worker.artifact.download.open':
      WORKER_ARTIFACT_QUERY_DEFINITIONS['worker.artifact.download.open'],
    // Cloud terminals (CAN-6094): the shell's starting root.
    'worker.filesystem.roots.list':
      WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.roots.list'],
    // A Cowork chat's Files (CAN-6093).
    'worker.filesystem.directory.list':
      WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.directory.list'],
    'worker.filesystem.file.read':
      WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.file.read'],
    // Transcript links in a cloud chat (CAN-6093 A3).
    'worker.filesystem.link.resolve':
      WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.link.resolve'],
    // A cloud chat's file mentions (CAN-6093 A4); quick-open keeps the index route.
    'worker.filesystem.search':
      WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.search'],
    // The Workflows page's cloud runs (CAN-6341): the signed-in account's
    // runs, each step's full log and its reports (CAN-6214).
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
    // A cloud run's cost, from its ledger (CAN-6881).
    'core.cost.cloudRun.get':
      CORE_COST_CLOUD_RUN_QUERY_DEFINITIONS['core.cost.cloudRun.get'],
    // The Library's workflows and the Run dialog's inputs and cloud models.
    'core.pipeline.definition.list':
      PIPELINE_DEFINITION_QUERY_DEFINITIONS['core.pipeline.definition.list'],
    'core.pipeline.definition.get':
      PIPELINE_DEFINITION_QUERY_DEFINITIONS['core.pipeline.definition.get'],
    'core.pipeline.cloudModels.preflight':
      CORE_PIPELINE_CLOUD_MODEL_QUERY_DEFINITIONS[
        'core.pipeline.cloudModels.preflight'
      ],
    // /chat's shared cloud chat lists (CAN-6046).
    ...CORE_SHARING_QUERIES,
    // The Archived and deleted page (CAN-6109).
    'core.archive.container.list':
      CORE_ARCHIVE_QUERY_DEFINITIONS['core.archive.container.list'],
    // A cloud chat's pending tool approvals (CAN-6092).
    ...CORE_APPROVAL_QUERY_DEFINITIONS,
    // A cloud pull request panel's running Push or Pull, and Add
    // repository's combine (CAN-6093).
    'core.operation.get': CORE_QUERY_DEFINITIONS['core.operation.get'],
    // The hosted model catalog, at revision 2 (CAN-6093).
    'core.catalog.snapshot.get':
      CORE_CATALOG_QUERY_DEFINITIONS['core.catalog.snapshot.get'],
    // The composer's slash rows and the Host tab's sandbox routes (CAN-6093).
    ...CORE_CATALOG_INVOCABLE_QUERY_DEFINITIONS,
    ...CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS,
    // The project settings dialog's Share tab (CAN-6924).
    ...CORE_WORKSPACE_TEMPLATE_SHARE_QUERY_DEFINITIONS,
    // A cloud repository worktree's Changed files and diff (CAN-6093).
    'worker.git.diff.get':
      WORKER_GIT_CHANGE_QUERY_DEFINITIONS['worker.git.diff.get'],
    // A cloud chat's delegates on its cards and in the Subagents panel
    // (CAN-6303).
    'core.managedDelegation.list':
      CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS['core.managedDelegation.list'],
    'core.managedDelegation.get':
      CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS['core.managedDelegation.get'],
    // The MCP Projects editor's "All projects" (CAN-8553).
    ...CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_QUERY_DEFINITIONS,
  },
  instructions: {
    // Saving and ending "All projects" in the MCP Projects editor (CAN-8553).
    ...CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_INSTRUCTION_DEFINITIONS,
    'core.catalog.recommendedConnectors.dismiss':
      CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS[
        'core.catalog.recommendedConnectors.dismiss'
      ],
    // Hide on a suggested Bot in the Bots section (CAN-9877).
    'core.catalog.suggestedBots.hide':
      CORE_CATALOG_CAPABILITY_SETUP_INSTRUCTION_DEFINITIONS[
        'core.catalog.suggestedBots.hide'
      ],
    ...WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
    // A cloud terminal's keepalive (CAN-6924).
    ...WORKER_TERMINAL_KEEPALIVE_INSTRUCTION_DEFINITIONS,
    // The project settings dialog's Share tab (CAN-6924).
    ...CORE_WORKSPACE_TEMPLATE_SHARE_INSTRUCTION_DEFINITIONS,
    // Task stops, Keep running and wake resume (CAN-6107).
    ...CORE_CHAT_AGENT_TASK_INSTRUCTION_DEFINITIONS,
    // A cloud chat's New Task and tab + (CAN-6924).
    'core.chat.create': CORE_INSTRUCTION_DEFINITIONS['core.chat.create'],
    // A cloud chat's Stop and model (CAN-6092).
    'core.chat.turn.cancel':
      CORE_INSTRUCTION_DEFINITIONS['core.chat.turn.cancel'],
    'core.chat.update': CORE_INSTRUCTION_DEFINITIONS['core.chat.update'],
    // A cloud task's Archive and Delete (CAN-6924).
    'core.chat.delete': CORE_INSTRUCTION_DEFINITIONS['core.chat.delete'],
    // A cloud chat's continue and branch fork (CAN-6924).
    'core.chat.fork': CORE_INSTRUCTION_DEFINITIONS['core.chat.fork'],
    // A cloud chat's approval decisions and question answers.
    ...CORE_APPROVAL_INSTRUCTION_DEFINITIONS,
    ...CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
    // A cloud agent's secret requests and the Secrets chip's Revoke.
    ...CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS,
    // The cloud marketplace sources' Update and Remove (CAN-6924).
    ...CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS,
    // A cloud chat's sends, over revision 2 (CAN-6092).
    'core.chat.message.send':
      CORE_INSTRUCTION_DEFINITIONS['core.chat.message.send'],
    // Send again stops the send it replaces (CAN-6856).
    ...CORE_CHAT_SEND_SUPERSEDE_INSTRUCTION_DEFINITIONS,
    // A cloud chat's queued messages: Cancel, Edit and Send now.
    'core.chat.queue.entry.cancel':
      CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.cancel'],
    'core.chat.queue.entry.force':
      CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.force'],
    'core.chat.queue.entry.update':
      CORE_INSTRUCTION_DEFINITIONS['core.chat.queue.entry.update'],
    // Cloud chat attachments and workspace files (CAN-6108).
    ...WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS,
    // Cloud projects and worktrees (CAN-6093).
    'core.workspace.create':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.workspace.create'],
    'core.workspace.reorder':
      CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS['core.workspace.reorder'],
    // A cloud project's settings Save; retention stays on its PATCH.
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
    // A repository project's New task worktree (CAN-6093).
    'core.worktree.create':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.create'],
    'core.worktree.update':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.update'],
    // Worktree recovery, retries and the delete after an archive (CAN-6110).
    ...CORE_CLOUD_RECOVERY_INSTRUCTION_DEFINITIONS,
    'core.worktree.delete':
      CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS['core.worktree.delete'],
    // The Archived and deleted page's changes (CAN-6109).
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
    // The cloud pull request panel's refresh, Create PR and Merge (CAN-6093).
    ...CORE_PULL_REQUEST_REFRESH_INSTRUCTION_DEFINITIONS,
    // A Cowork chat's file changes (CAN-6093); the web core serves no copy.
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
    // Add repository's combine, retry and cancel (CAN-6093).
    'core.workspace.composition.combine':
      CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[
        'core.workspace.composition.combine'
      ],
    'core.workspace.composition.retry':
      CORE_SOURCE_COMPOSITION_INSTRUCTION_DEFINITIONS[
        'core.workspace.composition.retry'
      ],
    // Its Commit, Push and Pull, and their cancel (CAN-6093).
    'worker.git.commit':
      WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS['worker.git.commit'],
    'worker.git.push':
      WORKER_GIT_COMMIT_PUSH_INSTRUCTION_DEFINITIONS['worker.git.push'],
    'worker.git.pull':
      WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS['worker.git.pull'],
    // Align base: the fetch, then the alignment (CAN-6093).
    'worker.git.fetch':
      WORKER_GIT_SYNC_WRITE_INSTRUCTION_DEFINITIONS['worker.git.fetch'],
    ...CORE_PULL_REQUEST_ALIGN_BASE_INSTRUCTION_DEFINITIONS,
    'core.operation.cancel':
      CORE_INSTRUCTION_DEFINITIONS['core.operation.cancel'],
    // Cloud worktree setup scripts (CAN-6093).
    'worker.script.execute':
      WORKER_SCRIPT_INSTRUCTION_DEFINITIONS['worker.script.execute'],
    'worker.script.execution.cancel':
      WORKER_SCRIPT_INSTRUCTION_DEFINITIONS['worker.script.execution.cancel'],
    // A cloud run's start and controls on the Workflows page (CAN-6341).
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
    // A cloud chat's Stop and Stop all delegates (CAN-6303).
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
    // Account-wide project and attention signals (CAN-6113).
    'core.events.subscribe':
      CORE_TRANSPORT_STREAM_DEFINITIONS['core.events.subscribe'],
    'core.chat.events': CANOPY_STREAM_DEFINITIONS['core.chat.events'],
    // An open cloud chat's approval requests and settlements (CAN-6509).
    'core.approval.request.events':
      CORE_APPROVAL_STREAM_DEFINITIONS['core.approval.request.events'],
    'core.chat.live.events':
      CORE_CHAT_LIVE_STREAM_DEFINITIONS['core.chat.live.events'],
    ...CORE_CHAT_TASK_STREAM_DEFINITIONS,
    ...WORKER_TERMINAL_STREAM_DEFINITIONS,
    // A cloud run's live events on the Workflows page (CAN-6341).
    'worker.pipeline.execution.events':
      WORKER_PIPELINE_STREAM_DEFINITIONS['worker.pipeline.execution.events'],
  },
};

/** What the connection itself calls; never reachable through `invoker`. */
const HOST_INSTRUCTIONS: CanopyInstructionDefinitionMap = {
  'core.client.lease.acquire':
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.acquire'],
  'core.client.lease.renew':
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.renew'],
  'core.client.lease.release':
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.release'],
  'core.events.ack': CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.events.ack'],
  // Sent by the shared client when a stream is closed (CAN-5970).
  'core.events.unsubscribe':
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.events.unsubscribe'],
};

export type WebCoreConnectionState =
  | 'connecting'
  | 'online'
  | 'offline'
  | 'closed';

/** One immutable view; a new object on every change (`useSyncExternalStore`). */
export interface WebCoreConnectionSnapshot {
  readonly state: WebCoreConnectionState;
  /** The handshake's authority (ADR 15); null until the first connection. */
  readonly authorityId: string | null;
  /** Bumps on each new connection; re-read authoritative state on each bump. */
  readonly generation: number;
  /** Why it is offline; null otherwise. */
  readonly error: CanopyErrorPayload | null;
}

/**
 * The cowork invoker, whose calls may put `headers` on that one call's own
 * POST (the binding sends one message per POST): the same-origin wake proof
 * of a waking call (CAN-6110, a waking file read CAN-6093).
 */
export interface WebCoreInvoker extends CoreCoworkInvoker {
  request(
    method: string,
    params: Record<string, unknown>,
    options?: {
      readonly headers?: Readonly<Record<string, string>>;
      readonly signal?: AbortSignal;
      /** An instruction whose request outlives the page (CAN-6924). */
      readonly keepalive?: boolean;
    },
  ): Promise<CanopyCoreRelayLikeReply>;
}

export interface WebCoreConnection {
  getSnapshot(): WebCoreConnectionSnapshot;
  /** Calls `listener` after each snapshot change. */
  subscribe(listener: () => void): () => void;
  /** Aborts when the current connection ends; already aborted unless online. */
  readonly signal: AbortSignal;
  /** Calls `WEB_CORE_CLIENT_DEFINITIONS` on the live connection only. */
  readonly invoker: WebCoreInvoker;
  /**
   * The minor schema revision the live connection advertises for `method`
   * (protocol rule 5); 1 when it advertises none or is offline. Optional, so
   * a fake without it reads as revision 1.
   */
  schemaRevision?(method: string): number;
  /**
   * Keeps this connection past its page's close until `write` settles, so a
   * write in flight (a marketplace add) gets its reply (CAN-6924). Optional:
   * a fake without it keeps nothing open.
   */
  keepOpen?<T>(write: () => Promise<T>): Promise<T>;
  /** Null when nothing is kept open; else settles once nothing is, or after `capMs`. */
  released?(capMs: number): Promise<void> | null;
  /**
   * Whether the live connection's manifest lists `method` as an operation or
   * a stream; false offline. Optional, so a fake without it serves nothing.
   */
  serves?(method: string): boolean;
  /** Releases the lease and ends the connection; nothing it started reports after. */
  close(reason?: 'normal_shutdown' | 'sign_out'): Promise<void>;
}

export interface WebCoreConnectionOptions {
  /** Defaults to `fetchBackendUrl`, which sends the session cookie. */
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
/** Access ended: retrying cannot help until a new owner exists. */
const TERMINAL_KINDS = new Set(['unauthenticated', 'permission_denied']);

/**
 * The web core cannot serve this deployment, as one missing its identity
 * inputs answers every handshake (CAN-6859). Only `unavailable`: local
 * failures (cancelled, internal) also say `never` and must still reconnect.
 */
const refusesForGood = (error: CanopyErrorPayload): boolean =>
  error.kind === 'unavailable' && error.retry.kind === 'never';

const endsConnection = (error: CanopyErrorPayload): boolean =>
  TERMINAL_KINDS.has(error.kind) || refusesForGood(error);

/**
 * Refused for good before it ever served this page (CAN-6859). Readers with
 * a route take it, and the page is not offline for it.
 */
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

/**
 * The connection a project or worktree action goes over, or null for its
 * route: refused for good, the routes stand in (CAN-6859). Chat sends and
 * reads keep the connection, so a v2 chat stays offline (CAN-7248).
 */
export function webCoreUnlessRefused(
  connection: WebCoreConnection | null,
): WebCoreConnection | null {
  return connection !== null && webCoreRefused(connection.getSnapshot())
    ? null
    : connection;
}

/** Online, or never will be again: closed, or offline after a final failure. */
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

/** Settles once `connection` is past its first connect: online, offline or closed. */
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

/**
 * Settles once `connection` is online or will never be again: closed, or
 * offline after a failure it does not retry. A caller with a route to fall
 * back on then reads the revisions the handshake advertised, or none.
 */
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

/**
 * The minor schema revisions this client reads (protocol rule 5), asked for
 * only when the connection advertises them: the shared cloud chat thread
 * shows a running turn's tools and timer (CAN-6116), and the pull request
 * panel what its route's body carries, the head a commit left and its
 * Changed files what their routes answer (CAN-6093).
 */
const READ_REVISIONS: Readonly<Record<string, number>> = {
  // Each synced plugin's security audit, which the add dialog shows (CAN-6924).
  'core.catalog.marketplace.sync':
    CORE_CATALOG_MARKETPLACE_SYNC_SCHEMA_REVISION,
  // An untitled task's empty name, labelled as the sidebar does (CAN-6792).
  'core.archive.container.list': CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
  // Each answer's meter and the chat's latest compaction (CAN-6509), and
  // agent_work.changed, the paused notice's and Keep running's (CAN-6746).
  'core.chat.events': CORE_CHAT_EVENTS_AGENT_WORK_REVISION,
  'core.chat.live.events': CORE_CHAT_LIVE_EVENTS_SCHEMA_REVISION,
  // The opened chat's Core session (CAN-6509).
  'core.chat.snapshot.get': CORE_CHAT_SNAPSHOT_GET_SCHEMA_REVISION,
  'core.chat.transcript.page': CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
  'core.pullRequest.refresh': CORE_PULL_REQUEST_REFRESH_SCHEMA_REVISION,
  // Each shared chat's task, the scope its recipient's reads take (CAN-6924).
  'core.sharing.chats.sharedWithMe.list': SHARED_WITH_ME_TASK_REVISION,
  'worker.git.commit': WORKER_GIT_COMMIT_SCHEMA_REVISION,
  'worker.git.diff.get': WORKER_GIT_DIFF_SCHEMA_REVISION,
};

/**
 * The lowest revision a method's reader still takes, when it reads every one
 * from there to its READ_REVISIONS entry: the highest of them the connection
 * advertises is asked for, so an older web core keeps its meters (CAN-6746).
 */
const READ_REVISION_FLOORS: Readonly<Record<string, number>> = {
  'core.pullRequest.refresh': 2,
  'core.chat.events': CORE_CHAT_EVENTS_SCHEMA_REVISION,
  // A revision 2 web core still sends tool cards; 3 adds files items (CAN-6924).
  'core.chat.live.events': 2,
};

/**
 * Params a later revision adds, each with the revision it needs. One is sent
 * only when the connection advertises that revision, which the request then
 * asks for; otherwise it is left out, so an older server reads the request
 * as before and the caller falls back (CAN-6863).
 */
const OPT_IN_PARAMS: Readonly<
  Record<string, Readonly<Record<string, number>>>
> = {
  // The opened v2 chat's conversation, the thread's own first read.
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
  // A shared chat's recipient names their chat in the task scope, which only
  // revision 6 takes; the thread asks for it only once it is advertised.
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
          // Use here for a cloud workspace (CAN-8460): the guarded account add,
          // checked and written under the workspace lock by the web core. Offered
          // only where the core advertises it; an older core refuses the add.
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
/** How long a close lets the writes already sent land (CAN-6924). */
export const WEB_CORE_CLOSE_WRITE_WAIT_MS = 1_000;
/** How long a page's close waits for writes kept open: a first sync takes seconds. */
export const WEB_CORE_KEEP_OPEN_CAP_MS = 30_000;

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
  /** Ends every connection this owner opened, after the lease is released. */
  private readonly lifetime = new AbortController();
  private current: {
    readonly client: CanopyClient;
    readonly controller: AbortController;
  } | null = null;
  private lease: CanopyClientLease<CanopyClient> | null = null;
  private closing: Promise<void> | null = null;
  /** Instructions in flight, which a close lets land before it ends them. */
  private readonly writes = new Set<Promise<void>>();
  private readonly fetch: NonNullable<WebCoreConnectionOptions['fetch']>;
  private readonly definitions: WebCoreClientDefinitions;
  private readonly clientDefinitions: WebCoreClientDefinitions;
  private readonly clientVersion: string;
  /** Stable across reconnects and re-acquires, as the lease requires. */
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
      // A write sent as its owner tears down (a queued-edit hold release)
      // lands before the connection ends, waited for at most a second.
      if (writes.length > 0) {
        const landed = new AbortController();
        void Promise.all(writes).then(() => landed.abort());
        await pause(WEB_CORE_CLOSE_WRITE_WAIT_MS, landed.signal);
      }
      // Bounded by the lease's release timeout; the connections end after it.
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
      const client = this.current?.client;
      if (!client) throw new CoreCoworkRequestError(this.unavailable());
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
      // Acks are cumulative (the web core keeps the highest cursor), so one
      // loop per stream sends the newest cursor, one call at a time. A lost
      // ack would leave the delivery window full and the stream stalled, so
      // a retryable failure is retried while the client lives; after a local
      // close too, so the subscription can still end.
      let newest: unknown = null;
      let acking = false;
      const ack = (cursor: unknown): void => {
        newest = cursor;
        if (acking) return;
        acking = true;
        void (async (): Promise<void> => {
          let delayMs = 500;
          while (newest !== null) {
            const target = newest;
            newest = null;
            try {
              await client.instruction('core.events.ack', {
                subscriptionId,
                cursor: target,
              });
              delayMs = 500;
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
          // A frame that lands after close belongs to the previous principal.
          if (read.done || closed || this.closing) return { done: true };
          const frame = read.value;
          // Acknowledged once handed over, so a stream never stalls at maxInFlight.
          if (frame.kind === 'item') ack(frame.cursor);
          return { done: false, value: frame };
        },
        close: () => {
          closed = true;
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

  /** Holds one lease at a time, and a new one after each lease fails. */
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

  /** Resolves once this lease can no longer recover, with why. */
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
    // Ends this hold's lifetime listener once it settles, so retries add none.
    const settled = new AbortController();
    return new Promise<{ failure: CanopyErrorPayload; connected: boolean }>(
      (resolve) => {
        const lease = createCanopyClientLease({
          client,
          // A drop reconnects here; an unresolved acquire replays its key.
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
        // Issued after each connection's lease is bound: that is when it is online.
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

  /** Connect, authenticate and initialize under one setup deadline. */
  private open(): Promise<CanopyClient> {
    // Owns the connection's whole life; aborting it at the deadline also
    // stops a stalled fetch or handshake, so attempts never overlap.
    // Not AbortSignal.any: Next's default targets include Safari 16.4.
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
          // Its end also drops the lifetime listener above.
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
      // The lease reconnects; the next binding brings it back online.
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

/** Opens and holds the connection until `close()`. */
export function createWebCoreConnection(
  options: WebCoreConnectionOptions = {},
): WebCoreConnection {
  return new WebCoreConnectionOwner(options);
}
