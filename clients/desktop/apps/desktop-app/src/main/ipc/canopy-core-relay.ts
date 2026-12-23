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
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS,
  CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS,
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
import {
  createWebCoreBindingProvider,
  type WebCoreBindingOptions,
} from '../canopy-cloud/web-core-connection';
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
import {
  createInterimInMemoryBindingProvider,
  type RelayCapabilities,
} from '../canopy-runtime/renderer-relay/interim-in-memory-binding';
import { routeRendererRelayRequest } from '../canopy-runtime/renderer-relay/relay-authority';
import {
  createRendererRelay,
  type RendererRelay,
  type RendererRelayEvent,
  type RendererRelayLimits,
  type RendererRelaySurfaceResolution,
} from '../canopy-runtime/renderer-relay/relay';
import {
  WEB_CORE_HOST_DEFINITIONS,
  WEB_CORE_RELAY_DEFINITIONS,
  webCoreRelayAllows,
  webCoreRelayRefuseCall,
  webCoreRelayNarrowParams,
  webCoreRelayRefuseParams,
} from '../canopy-runtime/renderer-relay/web-core-relay-definitions';

/**
 * Grants no renderer relay caller holds: the renderer gets only the Bot
 * registry reads it needs, a Bot registry write needs its own grant, and
 * harness-install records, shared-plugin cloud CRUD (CAN-9911), plugin catalog
 * publication (CAN-9911 T03) and model harness overrides (CAN-9905) are
 * Electron main's own caller only.
 */
const RENDERER_WITHHELD_GRANTS: ReadonlySet<string> = new Set([
  'core.archive.storage',
  'core.bots.write',
  // CAN-6004 / CAN-9905: renderer code never holds core.config.write.
  CONFIG_GRANTS.write,
  MCP_HARNESS_INSTALL_GRANT,
  MCP_PROVIDER_CONNECTOR_READ_GRANT,
  CORE_CATALOG_INVOCABLE_INVENTORY_GRANT,
  CORE_MODEL_HARNESS_OVERRIDES_GRANT,
  // The local Ollama server is Electron main's own caller only (CAN-9909 P1).
  CORE_OLLAMA_GRANT,
  // Native provider auth state is Electron main's own caller only (CAN-9909 A3).
  CORE_PROVIDER_AUTH_GRANT,
  // The Cursor connection is Electron main's own caller only (CAN-9909).
  CORE_CURSOR_CONNECTION_GRANT,
  // The managed OpenCode connection is Electron main's own caller only (CAN-9909).
  CORE_OPENCODE_GRANT,
  ANTIGRAVITY_RUNTIME_GRANT,
  // The provider usage snapshot is Electron main's own caller only (CAN-9909).
  WORKER_AGENT_PROVIDER_USAGE_GRANT,
  // Copilot connection attempts are Electron main's own caller only (CAN-9909).
  WORKER_AGENT_COPILOT_CONNECTION_GRANT,
  // The passive usage-limits snapshot is Electron main's own caller only (CAN-9909).
  WORKER_AGENT_GRANTS.usageRead,
  WORKER_AGENT_USAGE_LIMITS_PUBLISH_GRANT,
  // The provider registry's facts are Electron main's own publishes (CAN-9909).
  WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT,
  CORE_CATALOG_PLUGIN_SHARED_READ_GRANT.read,
  CORE_CATALOG_PLUGIN_SHARED_WRITE_GRANT.write,
  CORE_PANEL_LAYOUT_GRANTS.read,
  CORE_PANEL_LAYOUT_GRANTS.write,
  // Script actions preferences and scanning are Electron main's proven peer only (CAN-9910).
  CORE_SCRIPT_ACTIONS_GRANTS.read,
  CORE_SCRIPT_ACTIONS_GRANTS.write,
  CORE_PIPELINE_SHARED_READ_GRANT.read,
  CORE_PIPELINE_SHARED_WRITE_GRANT.write,
  CORE_AUTOMATION_SHARED_READ_GRANT.read,
  CORE_AUTOMATION_SHARED_WRITE_GRANT.write,
  CORE_AGENT_DEFERRED_TOOLS_GRANTS.host,
  // Electron main's own PID records (CAN-9909): its proven peer only.
  CORE_AGENT_PROCESS_PIDS_GRANTS.host,
  CORE_CLAUDE_TERMINAL_GRANT,
  // Electron main's own Codex seed publishes (CAN-9909 P4a): its peer only.
  CORE_AGENT_CODEX_RECONSTRUCTION_SEED_GRANTS.host,
  CODEX_SPEED_HOST_GRANT,
  // Electron main's own usage-limited chats registry (CAN-9909): its peer only.
  CORE_AGENT_USAGE_LIMIT_GRANTS.host,
  // Electron main's own Claude worker folders (CAN-9909 W-a1'): its peer only.
  CORE_AGENT_CLAUDE_WORKER_RUNTIME_GRANTS.host,
  // Electron main's own delegated command spools (CAN-9909): its peer only.
  CORE_AGENT_COMMAND_SPOOL_GRANTS.host,
  // Electron main's own generated chat plugin folders (CAN-9911): its peer only.
  CHAT_PLUGIN_WRITE_GRANT,
  // Electron main's own daemon Claude worker runner (CAN-9909 B4): owner only.
  CORE_AGENT_CLAUDE_WORKER_GRANTS.host,
  // Electron main's own skill share nudges (CAN-9911): its peer only.
  CORE_CATALOG_SKILL_SHARE_NUDGE_GRANTS.host,
  // Electron main's own skill suggestions (CAN-9911): its peer only.
  CORE_CATALOG_SKILL_SUGGESTION_GRANTS.host,
  // Electron main's PR watcher refresh ledger (CAN-9912): its proven peer only.
  CORE_PULL_REQUEST_WATCH_LEDGER_GRANTS.host,
  // Electron main's PR split map writes (CAN-9912 L6): its proven peer only.
  CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.read,
  CORE_PULL_REQUEST_SPLIT_MAP_GRANTS.write,
  // Electron main's PR split workflow coordination (CAN-9912 L6): its proven peer only.
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.read,
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write,
  // Account proxy session attribution (CAN-9912 L6 row 33): proven peer only.
  CORE_INTEGRATION_ACCOUNT_PROXY_SESSION_ACCOUNTS_GRANTS.host,
  // Electron main's App Advisor watcher store and agent control port (CAN-9910): proven peer only.
  WATCHER_STORE_GRANT,
  CORE_INITIATED_WORK_WATCHER_GRANTS.read,
  CORE_INITIATED_WORK_WATCHER_GRANTS.write,
  // Electron main's external project imports ledger (CAN-9912 L6): its proven peer only.
  CORE_WORKSPACE_EXTERNAL_PROJECT_LEDGER_GRANTS.host,
  // Electron main's foreign activity carryover ledger (CAN-9912 L6): its proven peer only.
  CORE_WORKSPACE_FOREIGN_ACTIVITY_GRANTS.host,
  // CAN-9911 T03: plugin catalog publication is Electron main's own caller.
  WORKER_CATALOG_CACHE_GRANTS.scan,
  WORKER_CATALOG_CACHE_GRANTS.write,
  // Catalog materialization is Electron main's owner session only (CAN-9911).
  WORKER_CATALOG_GRANTS.read,
  WORKER_CATALOG_GRANTS.write,
  // Hosted Collection sharing (CAN-9911 T04): Electron main's own caller only.
  CORE_CATALOG_COLLECTION_SHARED_READ_GRANT,
  CORE_CATALOG_COLLECTION_SHARED_WRITE_GRANT,
  // Shared artifact source reads (CAN-9907): Electron main's proven peer only.
  WORKER_SHARED_ARTIFACT_GRANTS.read,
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

/**
 * The web-core authority's relay: cloud chat and cloud workflow run
 * operations only, main window only, with main holding the connection's
 * client lease and acknowledging each stream item once it is handed to the
 * renderer. Requests and replies may be as large as the framed bindings
 * carry, which the web core budgets file reads, saves and search pages
 * against (CAN-6175).
 */
export function createWebCoreRendererRelay({
  cloudChatsEnabled = (): boolean => true,
  ...options
}: {
  readonly bindingProvider: RelayBindingProvider;
  readonly resolveSurface: (
    event: RendererRelayEvent,
  ) => RendererRelaySurfaceResolution;
  /** `canopyDesktopCloudChats`; cloud run operations don't need it (CAN-6326). */
  readonly cloudChatsEnabled?: () => boolean;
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
    // Live reply tool calls come only on revision 2 (CAN-6451). Each answer's
    // meter comes from revision 2 of the chat's events and transcript pages
    // (CAN-6509), which the cloud composer's usage meter folds (CAN-6755).
    // Events revision 3 keeps revision 2's output and adds a cloud chat's
    // sandbox.changed (CAN-6766); main reads both, so a web core advertising
    // only revision 2 still sends meters (CAN-6841).
    streamRevisions: {
      // Revision 3 adds only files items, which the renderer ignores, so a
      // web core advertising revision 2 still sends tools (CAN-6924).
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
      // An untitled task's empty name, which the More page labels as the
      // sidebar does (CAN-6792). The renderer's list sends no `revision`.
      'core.archive.container.list': {
        revision: CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION,
        whenAbsent: 'raise',
      },
      // The plugins this desktop uploaded, so its picker offers only those
      // it never copied (CAN-6725).
      'core.catalog.snapshot.get': {
        revision: CORE_CATALOG_SNAPSHOT_GET_DESKTOP_UPLOADS_REVISION,
      },
      // Each answer's meter (CAN-6755). A transcript page read sends no
      // `revision`: its revision 1 takes none.
      'core.chat.transcript.page': {
        revision: CORE_CHAT_TRANSCRIPT_PAGE_SCHEMA_REVISION,
        whenAbsent: 'raise',
      },
      // Each workspace file's current version, which a replacement names as
      // its expected version (CAN-7008).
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
  /** Whether the main window that sent `event` follows this cloud chat. */
  readonly followsCloudChat: (
    event: RendererRelayEvent,
    chatId: string,
  ) => boolean;
}

export function registerCanopyCoreRelayHandlers(
  dispatcher: DesktopCanopyDispatcher,
  resolveSurface: (event: RendererRelayEvent) => RendererRelaySurfaceResolution,
  webCore: WebCoreBindingOptions = desktopWebCoreBindingOptions(),
): CanopyCoreRelayHandlers {
  // Interim connection-scoped declarations; durable ownership waits for a relay daemon binding (W3 exit, CAN-3166).
  const registrations = new Map<string, RelayCapabilities>();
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
      onCapabilities: (caller, capabilities) => {
        if (capabilities.length === 0)
          registrations.delete(caller.clientInstanceId);
        else registrations.set(caller.clientInstanceId, capabilities);
      },
      onTools: {
        register: interfaceLeases.register,
        unregister: interfaceLeases.unregister,
      },
    }),
    resolveSurface,
    clientVersion: app.getVersion(),
  });
  // The connection opens whenever the account is signed in; each call checks
  // its own feature, so cloud runs work without the cloud chats flag.
  const webCoreRelay = createWebCoreRendererRelay({
    // A send first keeps the chat's skills in step (CAN-6176, D9 revised).
    bindingProvider: withCloudChatSendHookProvider(
      createWebCoreBindingProvider({
        ...webCore,
        isEnabled: () => true,
        // The window's sends can answer the agent's secret requests.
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
    registrations.clear();
  };
  return {
    close,
    // A cloud chat's events stream names the chat as its task (CAN-6724).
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
