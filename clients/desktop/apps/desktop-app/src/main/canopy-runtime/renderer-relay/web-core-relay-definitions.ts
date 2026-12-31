import {
  CANOPY_STREAM_DEFINITIONS,
  CORE_APPROVAL_INSTRUCTION_DEFINITIONS,
  CORE_APPROVAL_QUERY_DEFINITIONS,
  CORE_APPROVAL_STREAM_DEFINITIONS,
  CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_ARCHIVE_QUERY_DEFINITIONS,
  CORE_ARTIFACT_QUERY_DEFINITIONS,
  CORE_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_QUERY_DEFINITIONS,
  CORE_CHAT_LIVE_STREAM_DEFINITIONS,
  CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SECRET_QUERY_DEFINITIONS,
  CORE_CHAT_TASK_QUERY_DEFINITIONS,
  CORE_CHAT_TASK_STREAM_DEFINITIONS,
  CORE_COST_CLOUD_RUN_QUERY_DEFINITIONS,
  CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION,
  CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS,
  CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS,
  WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS,
  WORKER_ARTIFACT_QUERY_DEFINITIONS,
  WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
  WORKER_FILESYSTEM_QUERY_DEFINITIONS,
  WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
  WORKER_TERMINAL_QUERY_DEFINITIONS,
  WORKER_TERMINAL_STREAM_DEFINITIONS,
  WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
  WORKER_PIPELINE_QUERY_DEFINITIONS,
  composeCanopyInstructionRegistries,
  composeCanopyQueryRegistries,
  composeCanopyStreamRegistries,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  MAX_HOST_PORT,
  MAX_HOST_PORTS,
  MIN_HOST_PORT,
  parseEgressAllowedHosts,
  parseHostPorts,
} from '@canopy/protocol/canopy-core/core';
import { CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_INSTRUCTION_DEFINITIONS } from '@canopy/protocol/canopy-core/core/integration/mcp-scope-claims';
import {
  agentSendFromCaller,
  hostSendFromCaller,
} from '../core-chat-message-command-adapter';
import type { RelayDefinitions } from './definitions';
import type { InterfaceRelayOperationKind } from './interface-allowlist.generated';
import type { RendererRelaySurface } from './surface-allowlist';

export const WEB_CORE_PIPELINE_RUN_RELAY_OPERATIONS: ReadonlySet<string> =
  new Set([
    'worker.pipeline.execution.list',
    'worker.pipeline.execution.get',
    'worker.pipeline.execution.events',
    'worker.pipeline.execution.cancel',
    'worker.pipeline.execution.resume',
    'worker.pipeline.execution.retry',
    'worker.pipeline.matrixJob.retry',
    'worker.pipeline.matrixVariant.cancel',
    'core.pipeline.execution.stepLog.read',
    'core.pipeline.execution.artifact.read',
    'core.cost.cloudRun.get',
  ]);

export const WEB_CORE_MCP_SCOPE_RELAY_OPERATIONS: ReadonlySet<string> = new Set(
  Object.keys(CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_INSTRUCTION_DEFINITIONS),
);

export const WEB_CORE_RELAY_OPERATIONS: ReadonlySet<string> = new Set([
  'core.workspace.list',
  'core.workspace.get',
  'core.workspace.reorder',
  'core.workspace.update',
  'core.workspace.delete',
  'core.workspace.instructions.update',
  'core.workspace.plugins.update',
  'core.workspace.cowork.update',
  'core.workspace.sandboxRoutes.get',
  'core.chat.task.list',
  'core.chat.task.events',
  'core.chat.list',
  'core.chat.snapshot.get',
  'core.chat.transcript.page',
  'core.chat.transcript.search',
  'core.chat.events',
  'core.chat.live.events',
  'core.chat.create',
  'core.chat.update',
  'core.chat.archive',
  'core.chat.delete',
  'core.chat.fork',
  'core.archive.container.list',
  'core.archive.container.restore',
  'core.chat.message.send',
  'core.chat.send.receipt',
  'core.chat.turn.cancel',
  'core.chat.queue.entry.cancel',
  'core.chat.queue.entry.update',
  'core.chat.queue.entry.force',
  'core.chat.question.respond',
  'core.chat.secretRequest.submit',
  'core.chat.secret.list',
  'core.chat.secret.revoke',
  'core.approval.request.list',
  'core.approval.request.events',
  'core.approval.request.respond',
  'core.catalog.snapshot.get',
  'core.catalog.selection.get',
  'core.catalog.selection.update',
  'core.artifact.list',
  'core.artifact.get',
  'worker.artifact.delete',
  'worker.artifact.download.read',
  'worker.filesystem.roots.list',
  'worker.filesystem.directory.list',
  'worker.filesystem.file.read',
  'worker.filesystem.search',
  'worker.filesystem.link.resolve',
  'worker.terminal.create',
  'worker.terminal.get',
  'worker.terminal.list',
  'worker.terminal.attach',
  'worker.terminal.write',
  'worker.terminal.resize',
  'worker.terminal.kill',
  'worker.terminal.release',
  'worker.filesystem.file.write',
  'worker.filesystem.directory.create',
  'worker.filesystem.entry.delete',
  'worker.filesystem.entry.move',
  'core.runtime.manifest.get',
  'core.cost.scope.get',
  'core.cost.chat.get',
  'core.managedDelegation.list',
  'core.managedDelegation.get',
  'core.managedDelegation.stop',
  'core.managedDelegation.stopAll',
  ...WEB_CORE_PIPELINE_RUN_RELAY_OPERATIONS,
  ...WEB_CORE_MCP_SCOPE_RELAY_OPERATIONS,
]);

function allowed<D>(map: Readonly<Record<string, D>>): Record<string, D> {
  return Object.fromEntries(
    Object.entries(map).filter(([name]) => WEB_CORE_RELAY_OPERATIONS.has(name)),
  );
}

export const WEB_CORE_RELAY_DEFINITIONS: RelayDefinitions = {
  queries: {
    ...allowed(
      composeCanopyQueryRegistries(
        CORE_QUERY_DEFINITIONS,
        CORE_TRANSPORT_QUERY_DEFINITIONS,
        CORE_CHAT_TASK_QUERY_DEFINITIONS,
        CORE_CATALOG_QUERY_DEFINITIONS,
        CORE_ARTIFACT_QUERY_DEFINITIONS,
        CORE_ARCHIVE_QUERY_DEFINITIONS,
        CORE_APPROVAL_QUERY_DEFINITIONS,
        CORE_CHAT_SECRET_QUERY_DEFINITIONS,
        CORE_PIPELINE_RUN_READ_QUERY_DEFINITIONS,
        CORE_COST_CLOUD_RUN_QUERY_DEFINITIONS,
        WORKER_FILESYSTEM_QUERY_DEFINITIONS,
        WORKER_TERMINAL_QUERY_DEFINITIONS,
        WORKER_PIPELINE_QUERY_DEFINITIONS,
        WORKER_ARTIFACT_QUERY_DEFINITIONS,
      ),
    ),
    'core.workspace.sandboxRoutes.get':
      CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS[
        'core.workspace.sandboxRoutes.get'
      ],
    'core.managedDelegation.list':
      CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS['core.managedDelegation.list'],
    'core.managedDelegation.get':
      CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS['core.managedDelegation.get'],
  },
  instructions: {
    ...allowed(
      composeCanopyInstructionRegistries(
        CORE_INSTRUCTION_DEFINITIONS,
        CORE_CATALOG_INSTRUCTION_DEFINITIONS,
        CORE_ARCHIVE_COMMAND_INSTRUCTION_DEFINITIONS,
        CORE_APPROVAL_INSTRUCTION_DEFINITIONS,
        CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
        CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS,
        CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
        CORE_WORKSPACE_METADATA_INSTRUCTION_DEFINITIONS,
        WORKER_TERMINAL_INSTRUCTION_DEFINITIONS,
        WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
        WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
        WORKER_PIPELINE_INSTRUCTION_DEFINITIONS,
        WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS,
      ),
    ),
    'core.workspace.plugins.update':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.workspace.plugins.update'
      ],
    'core.managedDelegation.stop':
      CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS[
        'core.managedDelegation.stop'
      ],
    'core.managedDelegation.stopAll':
      CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS[
        'core.managedDelegation.stopAll'
      ],
    'core.workspace.cowork.update':
      CORE_GUARDED_SETTINGS_INSTRUCTION_DEFINITIONS[
        'core.workspace.cowork.update'
      ],
    ...CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_INSTRUCTION_DEFINITIONS,
  },
  streams: allowed(
    composeCanopyStreamRegistries(
      CANOPY_STREAM_DEFINITIONS,
      CORE_CHAT_TASK_STREAM_DEFINITIONS,
      CORE_CHAT_LIVE_STREAM_DEFINITIONS,
      CORE_APPROVAL_STREAM_DEFINITIONS,
      WORKER_TERMINAL_STREAM_DEFINITIONS,
    ),
  ),
};

export const WEB_CORE_HOST_DEFINITIONS: RelayDefinitions = {
  queries: {},
  instructions: {
    'core.client.lease.acquire':
      CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.acquire'],
    'core.client.lease.renew':
      CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.renew'],
    'core.client.lease.release':
      CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.client.lease.release'],
    'core.events.ack':
      CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.events.ack'],
    'core.events.unsubscribe':
      CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.events.unsubscribe'],
  },
  streams: {},
};

export const WEB_CORE_TEARDOWN_RELAY_OPERATIONS: ReadonlySet<string> = new Set([
  'worker.terminal.kill',
]);

const CLOUD_CHATS_UNAVAILABLE: CanopyErrorPayload = {
  kind: 'capability_unavailable',
  message: 'Cloud chats are not available.',
  retry: { kind: 'never' },
};

export function webCoreRelayRefuseCall(
  method: string,
  cloudChatsEnabled: () => boolean,
): CanopyErrorPayload | null {
  return WEB_CORE_PIPELINE_RUN_RELAY_OPERATIONS.has(method) ||
    WEB_CORE_MCP_SCOPE_RELAY_OPERATIONS.has(method) ||
    WEB_CORE_TEARDOWN_RELAY_OPERATIONS.has(method) ||
    cloudChatsEnabled()
    ? null
    : CLOUD_CHATS_UNAVAILABLE;
}

export function webCoreRelayAllows(
  surface: RendererRelaySurface,
  _kind: InterfaceRelayOperationKind,
  method: string,
): boolean {
  return surface === 'main' && WEB_CORE_RELAY_OPERATIONS.has(method);
}

const WEB_CORE_WORKSPACE_PATCH_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'color',
  'hostModeEnabled',
  'hostPorts',
  'egressAllowedHosts',
]);

const WEB_CORE_WORKSPACE_UPDATE_PARAMS: ReadonlySet<string> = new Set([
  'workspaceId',
  'expectedRevision',
  'patch',
]);

const WEB_CORE_SANDBOX_ROUTES_PARAMS: ReadonlySet<string> = new Set([
  'workspaceId',
]);

const sameList = (
  left: readonly unknown[],
  right: readonly unknown[],
): boolean =>
  left.length === right.length &&
  left.every((value, index) => value === right[index]);

function refuseSandboxFields(
  patch: Readonly<Record<string, unknown>>,
): string | null {
  if ('hostModeEnabled' in patch && typeof patch.hostModeEnabled !== 'boolean')
    return 'Host mode must be on or off.';
  if ('hostPorts' in patch) {
    const parsed = parseHostPorts(patch.hostPorts);
    if (!parsed.ok)
      return parsed.reason === 'too_many'
        ? `At most ${MAX_HOST_PORTS} ports can be exposed.`
        : `Ports must be whole numbers between ${MIN_HOST_PORT} and ${MAX_HOST_PORT}.`;
    if (
      !Array.isArray(patch.hostPorts) ||
      !sameList(parsed.ports, patch.hostPorts)
    )
      return 'Each port can be listed once.';
  }
  if ('egressAllowedHosts' in patch) {
    const parsed = parseEgressAllowedHosts(patch.egressAllowedHosts);
    if (!parsed.ok) return parsed.error;
    if (
      !Array.isArray(patch.egressAllowedHosts) ||
      !sameList(parsed.hosts, patch.egressAllowedHosts)
    )
      return 'Enter each hostname once, in lower case, without spaces.';
  }
  return null;
}

const WEB_CORE_CHAT_DELETE_FIELDS: ReadonlySet<string> = new Set([
  'type',
  'tabId',
  'mode',
]);

function refuseChatDelete(
  params: Readonly<Record<string, unknown>>,
): string | null {
  const action = params.action;
  if (typeof action !== 'object' || action === null || Array.isArray(action))
    return 'A chat delete needs an action.';
  return 'type' in action &&
    action.type === 'chat.close_tab' &&
    'mode' in action &&
    action.mode === 'discard' &&
    Object.keys(action).every((field) => WEB_CORE_CHAT_DELETE_FIELDS.has(field))
    ? null
    : 'Only a cloud task can be deleted here, one at a time.';
}

const WEB_CORE_INSTRUCTIONS_PARAMS: ReadonlySet<string> = new Set([
  'workspaceId',
  'content',
  'revision',
]);

const WEB_CORE_PLUGINS_PARAMS: ReadonlySet<string> = new Set([
  'workspaceId',
  'expectedRevision',
  'change',
  '_meta',
]);

const WEB_CORE_PLUGINS_SET_DEFAULTS_FIELDS: ReadonlySet<string> = new Set([
  'kind',
  'defaultPluginSelections',
  'expectedDefaultPluginSelectionsRevision',
]);

const WEB_CORE_COWORK_PARAMS: ReadonlySet<string> = new Set([
  'workspaceId',
  'expectedRevision',
  'revision',
  'settings',
]);

const onlyKeys = (
  value: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
): boolean => Object.keys(value).every((key) => allowed.has(key));

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const WEB_CORE_MANAGED_DELEGATION_PARAMS: ReadonlyMap<
  string,
  ReadonlySet<string>
> = new Map([
  ['core.managedDelegation.list', new Set(['scope', 'chatId', 'cursor'])],
  ['core.managedDelegation.get', new Set(['scope', 'chatId', 'delegationId'])],
  ['core.managedDelegation.stop', new Set(['scope', 'chatId', 'delegationId'])],
  ['core.managedDelegation.stopAll', new Set(['scope', 'chatId'])],
]);

const WEB_CORE_MANAGED_DELEGATION_SCOPE: ReadonlySet<string> = new Set([
  'workspaceId',
  'worktreeId',
]);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

function refuseManagedDelegationParams(
  allowed: ReadonlySet<string>,
  params: Readonly<Record<string, unknown>>,
): string | null {
  const refusal = "Only this chat's own delegates can be read or stopped here.";
  if (!onlyKeys(params, allowed)) return refusal;
  const scope = params.scope;
  if (
    !isPlainRecord(scope) ||
    !onlyKeys(scope, WEB_CORE_MANAGED_DELEGATION_SCOPE) ||
    !isNonEmptyString(scope.workspaceId) ||
    !isNonEmptyString(scope.worktreeId) ||
    !isNonEmptyString(params.chatId)
  )
    return refusal;
  if (allowed.has('delegationId') && !isNonEmptyString(params.delegationId))
    return refusal;
  if (params.cursor !== undefined && !isNonEmptyString(params.cursor))
    return refusal;
  return null;
}

const WEB_CORE_COWORK_SETTINGS: ReadonlyMap<
  string,
  (value: unknown) => boolean
> = new Map<string, (value: unknown) => boolean>([
  ['description', (value) => typeof value === 'string'],
  ['defaultModel', (value) => value === null || typeof value === 'string'],
  ['deletionRetentionDays', (value) => Number.isInteger(value)],
]);

function refuseCoworkSettings(
  params: Readonly<Record<string, unknown>>,
): string | null {
  const settings = params.settings;
  return onlyKeys(params, WEB_CORE_COWORK_PARAMS) &&
    (params.revision === undefined ||
      params.revision === CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION) &&
    isPlainRecord(settings) &&
    Object.keys(settings).length > 0 &&
    Object.entries(settings).every(
      ([key, value]) => WEB_CORE_COWORK_SETTINGS.get(key)?.(value) === true,
    )
    ? null
    : "Only a cloud project's description, default model and Trash retention can be changed here.";
}

function refuseOtherChatDelegationPage(
  params: Readonly<Record<string, unknown>>,
): string | null {
  const target = params.target;
  if (!isPlainRecord(target) || target.kind !== 'delegation') return null;
  const scope = params.scope;
  return isPlainRecord(scope) &&
    typeof scope.chatId === 'string' &&
    target.chatId === scope.chatId
    ? null
    : "Only this chat's own delegates can be read here.";
}

export function webCoreRelayRefuseParams(
  method: string,
  params: Readonly<Record<string, unknown>>,
): string | null {
  if (method === 'core.chat.message.send' && 'agentSend' in params)
    throw agentSendFromCaller();
  if (
    method === 'core.chat.message.send' &&
    (params.stagePrompt !== undefined ||
      params.remoteBridge !== undefined ||
      params.launchIntent !== undefined)
  )
    throw hostSendFromCaller();
  if (
    method === 'core.chat.message.send' &&
    ('hostAttachments' in params || 'saveOnly' in params)
  )
    throw hostSendFromCaller();
  if (method === 'core.chat.delete') return refuseChatDelete(params);
  const delegationParams = WEB_CORE_MANAGED_DELEGATION_PARAMS.get(method);
  if (delegationParams !== undefined)
    return refuseManagedDelegationParams(delegationParams, params);
  if (method === 'core.chat.transcript.page')
    return refuseOtherChatDelegationPage(params);
  if (method === 'core.workspace.instructions.update')
    return onlyKeys(params, WEB_CORE_INSTRUCTIONS_PARAMS)
      ? null
      : "Only a cloud project's instructions can be saved here.";
  if (method === 'core.workspace.plugins.update') {
    const change = params.change;
    return onlyKeys(params, WEB_CORE_PLUGINS_PARAMS) &&
      isPlainRecord(change) &&
      change.kind === 'setDefaults' &&
      onlyKeys(change, WEB_CORE_PLUGINS_SET_DEFAULTS_FIELDS)
      ? null
      : "Only a cloud project's default plugins can be changed here.";
  }
  if (method === 'core.workspace.cowork.update')
    return refuseCoworkSettings(params);
  if (method === 'core.workspace.sandboxRoutes.get')
    return onlyKeys(params, WEB_CORE_SANDBOX_ROUTES_PARAMS)
      ? null
      : "Only a cloud project's sandbox routes can be read here.";
  if (method !== 'core.workspace.update') return null;
  if (!onlyKeys(params, WEB_CORE_WORKSPACE_UPDATE_PARAMS))
    return 'A project update takes only its project, revision and patch.';
  const patch = params.patch;
  if (!isPlainRecord(patch) || Object.keys(patch).length === 0)
    return 'A project update needs a patch.';
  if (!onlyKeys(patch, WEB_CORE_WORKSPACE_PATCH_FIELDS))
    return "Only a cloud project's name, colour, egress hosts and host settings can be changed here.";
  return refuseSandboxFields(patch);
}

const WEB_CORE_WAKING_FILE_OPERATIONS: ReadonlySet<string> = new Set([
  'worker.filesystem.directory.list',
  'worker.filesystem.file.read',
  'worker.filesystem.file.write',
  'worker.filesystem.directory.create',
  'worker.filesystem.entry.delete',
  'worker.filesystem.entry.move',
]);

export function webCoreRelayNarrowParams(
  method: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (!WEB_CORE_WAKING_FILE_OPERATIONS.has(method) || !('wake' in params))
    return params;
  const rest = { ...params };
  delete rest.wake;
  return rest;
}
