import { app, ipcMain, webContents } from 'electron';
import { CANOPY_DEFAULT_MAX_FRAME_BYTES } from '@canopy/core-transport';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  CONFIG_GRANTS,
  CORE_AGENT_DEFERRED_TOOLS_GRANTS,
  CORE_AGENT_PROCESS_PIDS_GRANTS,
  CORE_CLAUDE_TERMINAL_GRANT,
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS,
  CODEX_SPEED_HOST_GRANT,
  CORE_AGENT_CLAUDE_WORKER_GRANTS,
  CORE_AGENT_CLAUDE_WORKER_RUNTIME_GRANTS,
  CORE_AGENT_COMMAND_SPOOL_GRANTS,
  CORE_AGENT_USAGE_LIMIT_GRANTS,
  CHAT_PLUGIN_WRITE_GRANT,
  CORE_CATALOG_SKILL_SHARE_NUDGE_GRANTS,
  CORE_CATALOG_SKILL_SUGGESTION_GRANTS,
  CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS,
  CORE_PULL_REQUEST_SPLIT_MAP_GRANTS,
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS,
  CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_GRANTS,
  CORE_INITIATED_WORK_WATCHER_GRANTS,
  WATCHER_STORE_GRANT,
  CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_GRANTS,
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS,
  CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS,
  CORE_WORKSPACE_PROMPT_FILE_GRANTS,
  CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
  CORE_ARTIFACT_LIST_VERSION_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION,
  CORE_CHAT_EVENTS_SANDBOX_REVISION,
  CORE_CHAT_EVENTS_SCHEMA_REVISION,
  CORE_CHAT_LIVE_EVENTS_SCHEMA_REVISION,
  CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
  CORE_CATALOG_PLUGIN_SHARED_READ_GRANT,
  CORE_CATALOG_PLUGIN_SHARED_WRITE_GRANT,
  CORE_PIPELINE_SHARED_READ_GRANT,
  CORE_PIPELINE_SHARED_WRITE_GRANT,
  CORE_AUTOMATION_SHARED_READ_GRANT,
  CORE_AUTOMATION_SHARED_WRITE_GRANT,
  CORE_CATALOG_COLLECTION_SHARED_READ_GRANT,
  CORE_CATALOG_COLLECTION_SHARED_WRITE_GRANT,
  CORE_PANEL_LAYOUT_GRANTS,
  CORE_RUNTIME_STOP_GRANT,
  CORE_SCRIPT_ACTIONS_GRANTS,
  MCP_HARNESS_INSTALL_GRANT,
  MCP_PROVIDER_CONNECTOR_READ_GRANT,
  CORE_CATALOG_INVOCABLE_INVENTORY_GRANT,
  CORE_MODEL_HARNESS_OVERRIDES_GRANT,
  CORE_OLLAMA_GRANT,
  CORE_CURSOR_CONNECTION_GRANT,
  CORE_OPENCODE_GRANT,
  ANTIGRAVITY_RUNTIME_GRANT,
  WORKER_AGENT_GRANTS,
  WORKER_AGENT_PROVIDER_USAGE_GRANT,
  WORKER_AGENT_COPILOT_CONNECTION_GRANT,
  WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT,
  WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT,
  WORKER_FILESYSTEM_PATH_PREVIEW_GRANT,
  WORKER_SHARED_ARTIFACT_GRANTS,
  WORKER_CATALOG_CACHE_GRANTS,
  WORKER_CATALOG_GRANTS,
  CORE_PROVIDER_AUTH_GRANT,
  WORKER_GIT_COMMAND_ONLY_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  CanopyCoreRelayRequest,
  CanopyCoreRelayReply,
} from '../../shared/canopy-core-relay';
import { createWebCoreBindingProvider } from '../canopy-cloud/web-core-connection';
import { registerIpcHandler } from './register';
import { desktopWebCoreBindingOptions } from './cloud-chats';
import {
  desktopCloudChatSendHookDeps,
  withCloudChatSendHookProvider,
} from '../canopy-cloud/cloud-chat-send-hook';
import {
  sendInterfaceToolCancellation,
  sendInterfaceToolRequest,
  setInterfaceToolReplyHandler,
} from './app-advisor';
import {
  sendPipelineEditorInterfaceToolRequest,
  setPipelineEditorInterfaceToolReplyHandler,
} from './pipeline-editor';
import { createDesktopInterfaceLeases } from '../canopy-runtime/interface-tools/desktop-interface-leases';
import { setRemoteInterfaceLeaseHost } from '../canopy-runtime/interface-tools/remote-interface-leases';
import { setMcpSignInPresenterLeases } from '../mcp/oauth-coordinator';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import {
  RELAY_DEFINITIONS,
  type RelayBindingProvider,
} from '../canopy-runtime/renderer-relay/definitions';
import { createInterimInMemoryBindingProvider } from '../canopy-runtime/renderer-relay/interim-in-memory-binding';
import { routeRendererRelayRequest } from '../canopy-runtime/renderer-relay/relay-authority';
import {
  createRendererRelay,
  type RendererRelay,
  type RendererRelayEvent,
  type RendererRelayLimits,
  type RendererRelaySurfaceResolution,
} from '../canopy-runtime/renderer-relay/relay';
import { relayAllows } from '../canopy-runtime/renderer-relay/surface-allowlist';
import {
  WEB_CORE_HOST_DEFINITIONS,
  WEB_CORE_RELAY_DEFINITIONS,
  webCoreRelayAllows,
  webCoreRelayRefuseCall,
  webCoreRelayNarrowParams,
  webCoreRelayRefuseParams,
} from '../canopy-runtime/renderer-relay/web-core-relay-definitions';

const RAW_VIEW_QUERIES: ReadonlySet<string> = new Set([
  'core.archive.container.changeDiff.read',
  'core.worktree.activityFileDiff.get',
  'core.worktree.activityTurnFileDiff.get',
  'worker.filesystem.file.read',
  'worker.git.diff.get',
]);

const RENDERER_WITHHELD_GRANTS: ReadonlySet<string> = new Set([
  'core.archive.storage',
  'core.bots.write',
  CONFIG_GRANTS.write,
  MCP_HARNESS_INSTALL_GRANT,
  MCP_PROVIDER_CONNECTOR_READ_GRANT,
  CORE_CATALOG_INVOCABLE_INVENTORY_GRANT,
  CORE_MODEL_HARNESS_OVERRIDES_GRANT,
  CORE_OLLAMA_GRANT,
  CORE_PROVIDER_AUTH_GRANT,
  CORE_CURSOR_CONNECTION_GRANT,
  CORE_OPENCODE_GRANT,
  ANTIGRAVITY_RUNTIME_GRANT,
  WORKER_AGENT_PROVIDER_USAGE_GRANT,
  WORKER_AGENT_COPILOT_CONNECTION_GRANT,
  WORKER_AGENT_GRANTS.usageRead,
  WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT,
  WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT,
  CORE_CATALOG_PLUGIN_SHARED_READ_GRANT.read,
  CORE_CATALOG_PLUGIN_SHARED_WRITE_GRANT.write,
  CORE_PANEL_LAYOUT_GRANTS.read,
  CORE_PANEL_LAYOUT_GRANTS.write,
  CORE_RUNTIME_STOP_GRANT,
  CORE_SCRIPT_ACTIONS_GRANTS.read,
  CORE_SCRIPT_ACTIONS_GRANTS.write,
  CORE_PIPELINE_SHARED_READ_GRANT.read,
  CORE_PIPELINE_SHARED_WRITE_GRANT.write,
  CORE_AUTOMATION_SHARED_READ_GRANT.read,
  CORE_AUTOMATION_SHARED_WRITE_GRANT.write,
  CORE_AGENT_DEFERRED_TOOLS_GRANTS.host,
  CORE_AGENT_PROCESS_PIDS_GRANTS.host,
  CORE_CLAUDE_TERMINAL_GRANT,
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS.host,
  CODEX_SPEED_HOST_GRANT,
  CORE_AGENT_USAGE_LIMIT_GRANTS.host,
  CORE_AGENT_CLAUDE_WORKER_RUNTIME_GRANTS.host,
  CORE_AGENT_COMMAND_SPOOL_GRANTS.host,
  CHAT_PLUGIN_WRITE_GRANT,
  CORE_AGENT_CLAUDE_WORKER_GRANTS.host,
  CORE_CATALOG_SKILL_SHARE_NUDGE_GRANTS.host,
  CORE_CATALOG_SKILL_SUGGESTION_GRANTS.host,
  CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS.host,
  CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.read,
  CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.write,
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.read,
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write,
  CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_GRANTS.host,
  WATCHER_STORE_GRANT,
  CORE_INITIATED_WORK_WATCHER_GRANTS.read,
  CORE_INITIATED_WORK_WATCHER_GRANTS.write,
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS.host,
  CORE_WORKSPACE_EXTERNAL_PROJECT_DISCOVERY_GRANTS.host,
  CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS.host,
  WORKER_CATALOG_CACHE_GRANTS.scan,
  WORKER_CATALOG_CACHE_GRANTS.write,
  WORKER_CATALOG_GRANTS.read,
  WORKER_CATALOG_GRANTS.write,
  CORE_CATALOG_COLLECTION_SHARED_READ_GRANT,
  CORE_CATALOG_COLLECTION_SHARED_WRITE_GRANT,
  WORKER_SHARED_ARTIFACT_GRANTS.read,
  WORKER_FILESYSTEM_PATH_PREVIEW_GRANT,
  CORE_WORKSPACE_PROMPT_FILE_GRANTS.read,
]);

export const RENDERER_RELAY_GRANTS: readonly CanopyCallerDescriptor['grants'][number][] =
  Array.from(
    new Set(
      [
        ...Object.values(RELAY_DEFINITIONS.queries),
        ...Object.values(RELAY_DEFINITIONS.instructions),
        ...Object.values(RELAY_DEFINITIONS.streams),
      ].flatMap((definition) => definition.requiredGrants),
    ),
  ).filter(
    (grant) =>
      !WORKER_GIT_COMMAND_ONLY_GRANTS.has(grant) &&
      !RENDERER_WITHHELD_GRANTS.has(grant),
  );

export function createWebCoreRendererRelay({
  cloudChatsEnabled,
  ...options
}: {
  readonly bindingProvider: RelayBindingProvider;
  readonly resolveSurface: (
    event: RendererRelayEvent,
  ) => RendererRelaySurfaceResolution;
  readonly cloudChatsEnabled: () => boolean;
  readonly clientVersion?: string;
  readonly limits?: Partial<RendererRelayLimits>;
}): RendererRelay {
  return createRendererRelay({
    ...options,
    limits: {
      maxFrameBytes: CANOPY_DEFAULT_MAX_FRAME_BYTES,
      maxReplyBytes: CANOPY_DEFAULT_MAX_FRAME_BYTES,
      ...options.limits,
    },
    definitions: WEB_CORE_RELAY_DEFINITIONS,
    allows: webCoreRelayAllows,
    refuseParams: webCoreRelayRefuseParams,
    narrowParams: webCoreRelayNarrowParams,
    refuseCall: (method) => webCoreRelayRefuseCall(method, cloudChatsEnabled),
    streamRevisions: {
      'core.chat.live.events': {
        revision: CORE_CHAT_LIVE_EVENTS_SCHEMA_REVISION,
        minimum: 2,
      },
      'core.chat.events': {
        revision: CORE_CHAT_EVENTS_SANDBOX_REVISION,
        minimum: CORE_CHAT_EVENTS_SCHEMA_REVISION,
      },
    },
    requestRevisions: {
      'core.archive.container.list': {
        revision: CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
        whenAbsent: 'raise',
      },
      'core.catalog.snapshot.get': {
        revision: CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION,
      },
      'core.chat.transcript.page': {
        revision: CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
        whenAbsent: 'raise',
      },
      'core.artifact.list': {
        revision: CORE_ARTIFACT_LIST_VERSION_REVISION,
        whenAbsent: 'raise',
      },
    },
    host: {
      definitions: WEB_CORE_HOST_DEFINITIONS,
      lease: { label: 'Desktop cloud chats', interfaceKind: 'http' },
      ackDelivered: true,
    },
  });
}

const CLOUD_CHAT_EVENTS = 'core.chat.events';

export interface CanopyCoreRelayHandlers {
  readonly close: () => void;
  readonly followsCloudChat: (
    event: RendererRelayEvent,
    chatId: string,
  ) => boolean;
}

export function registerCanopyCoreRelayHandlers(
  dispatcher: DesktopCanopyDispatcher,
  resolveSurface: (event: RendererRelayEvent) => RendererRelaySurfaceResolution,
): CanopyCoreRelayHandlers {
  const webCore = desktopWebCoreBindingOptions();
  const interfaceLeases = createDesktopInterfaceLeases({
    registry: dispatcher.interfaceTools,
    webContentsFromId: (id) => webContents.fromId(id) ?? null,
    send: (target, request) => {
      const contents = webContents.fromId(target.id);
      return contents ? sendInterfaceToolRequest(contents, request) : false;
    },
    sendCancellation: (target, cancellation) => {
      const contents = webContents.fromId(target.id);
      return contents
        ? sendInterfaceToolCancellation(contents, cancellation)
        : false;
    },
    sendPipelineEditor: (target, request) => {
      const contents = webContents.fromId(target.id);
      return contents
        ? sendPipelineEditorInterfaceToolRequest(contents, request)
        : false;
    },
  });
  setMcpSignInPresenterLeases({
    leaseFor: (id) => interfaceLeases.leaseOf(id),
    isLive: (leaseId) => dispatcher.interfaceTools.hasLease(leaseId),
  });
  setRemoteInterfaceLeaseHost(interfaceLeases);
  const claimReply = (
    senderId: number,
    response: unknown,
  ): 'claimed' | 'not_claimed' =>
    interfaceLeases.reply(senderId, response) === 'unknown_call'
      ? 'not_claimed'
      : 'claimed';
  setInterfaceToolReplyHandler(claimReply);
  setPipelineEditorInterfaceToolReplyHandler(claimReply);
  const relay = createRendererRelay({
    bindingProvider: createInterimInMemoryBindingProvider(dispatcher, {
      onCapabilities: () => undefined,
      onTools: {
        register: interfaceLeases.register,
        unregister: interfaceLeases.unregister,
      },
    }),
    resolveSurface,
    allows: (surface, kind, method) =>
      !RAW_VIEW_QUERIES.has(method) && relayAllows(surface, kind, method),
    clientVersion: app.getVersion(),
  });
  const webCoreRelay = createWebCoreRendererRelay({
    bindingProvider: withCloudChatSendHookProvider(
      createWebCoreBindingProvider({
        ...webCore,
        isEnabled: () => true,
        announcesSecretRequests: () => true,
      }),
      desktopCloudChatSendHookDeps(webCore, app.getVersion()),
    ),
    cloudChatsEnabled: webCore.isEnabled,
    resolveSurface,
    clientVersion: app.getVersion(),
  });
  registerIpcHandler<[CanopyCoreRelayRequest], CanopyCoreRelayReply>(
    IPC_CHANNELS.canopyCoreRelay,
    (event, input) =>
      routeRendererRelayRequest(
        { local: relay, webCore: webCoreRelay },
        event,
        input,
      ),
  );
  const close = (): void => {
    ipcMain.removeHandler(IPC_CHANNELS.canopyCoreRelay);
    setInterfaceToolReplyHandler(null);
    setPipelineEditorInterfaceToolReplyHandler(null);
    setRemoteInterfaceLeaseHost(null);
    setMcpSignInPresenterLeases(null);
    interfaceLeases.dispose();
    relay.dispose();
    webCoreRelay.dispose();
  };
  return {
    close,
    followsCloudChat: (event, chatId) =>
      webCoreRelay.follows(event, CLOUD_CHAT_EVENTS, (params) => {
        const scope = params.scope;
        return (
          typeof scope === 'object' &&
          scope !== null &&
          'worktreeId' in scope &&
          scope.worktreeId === chatId
        );
      }),
  };
}
