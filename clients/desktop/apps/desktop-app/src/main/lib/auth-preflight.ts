import { getCachedAccountMcpConnection } from '../canopy-cloud/mcp-connections';
import { lookupMcpAccountIndexEntry } from '../mcp/account-routing';

import type {
  AuthDependencyFailure,
  AuthFailureClass,
} from '@canopy/protocol/auth-recovery';
import type {
  AgentProviderType,
  ChatSendAuthRefusal,
  ChatSendMessageRequest,
  ChatTabPluginSelections,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import type {
  McpHttpAuthHandler,
  McpServerFileView,
  McpServersIndexFile,
} from '@canopy/execution-engine/types/mcp-servers';
import { chatSurfaceUsesGlobalPluginDefaults } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { getExecutionHarnessForModel } from '@canopy/execution-engine/model-catalog';
import {
  getMcpHttpAuthDefault,
  getMcpHttpAuthHandler,
} from '@canopy/execution-engine/lib/mcp-http-auth';
import { toAuthDiagnosticDetail } from '@canopy/protocol/auth-recovery';
import { isRefusedBeforeSave } from '../agent-runs/background-service-refusal';
import { TurnAuthPreflightBlockedError } from './auth-preflight-error';
import { logMainProcessWarn } from './main-process-logging';
import { MessageRefusedBeforeSaveError } from './message-refusal';
import {
  MCP_SERVER_READ_DEADLINE_MS,
  MCP_SERVER_VIEW_READ_CONCURRENCY,
  isDaemonReadableServerId,
  readMcpServerIndexFromDaemon,
  readMcpServerViewFromDaemon,
  type McpServerIndexRead,
} from './daemon-mcp-server-route';
import { mapWithConcurrency } from './concurrency';
import { readPreferencesFile } from './preferences-store';
import {
  readMcpOAuthAuthStatusForPreflight,
  type McpOAuthAuthStatusResult,
} from '../mcp/oauth-facts-cache';
import type { InstalledItemPolicyOptions } from '../installed-items/installed-item-policy';
import { chatNeedsCodexPluginState } from '../plugins/codex-plugin-state-need';
import {
  resolveEffectiveChatPluginContext,
  type EffectiveChatPluginContext,
} from '../plugins/global-plugin-overlay';
import { resolveEffectivePluginSelectionRefs } from '../plugins/plugin-resolver';
import { MCP_ACCOUNT_RECONNECT_DETAIL } from '../mcp/account-copy';

export interface TurnAuthPreflightTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  accountResolution?: 'unattended';
}

export interface TurnAuthPreflightInput {
  target: TurnAuthPreflightTarget;
  pluginSelections?: ChatTabPluginSelections;
  providerType?: AgentProviderType;
  send?: Pick<
    ChatSendMessageRequest,
    'model' | 'executionHarness' | 'packageOverlay'
  >;
  applyGlobalPluginDefaults?: boolean;
  newChat?: boolean;
  beforeSave?: boolean;
}

export const TURN_CHECK_FAILED_MESSAGE =
  "Couldn't check this chat's plugins and MCP servers, so nothing was sent. If Codex is installed, make sure it starts, then try again.";

export { TurnAuthPreflightBlockedError } from './auth-preflight-error';

export function describeTurnAuthRefusal(
  error: unknown,
): ChatSendAuthRefusal | null {
  if (!(error instanceof TurnAuthPreflightBlockedError)) return null;
  return { message: error.message, failures: [...error.failures] };
}

function mcpAuthFailureClass(
  auth: McpOAuthAuthStatusResult,
): AuthFailureClass | null {
  switch (auth.status) {
    case 'not_connected':
      return 'unauthenticated';
    case 'expired':
      return auth.canRefresh === true ? null : 'expired';
    case 'error':
      return 'reauthorization_required';
    case 'connected':
    case 'unsupported':
    case 'not_configured':
      return null;
  }
}

async function readMcpServerView(
  serverId: string,
  deadline: AbortSignal,
): Promise<McpServerFileView | null> {
  try {
    const read = await readMcpServerViewFromDaemon(serverId, {
      signal: deadline,
    });
    return read.kind === 'found' ? read.file : null;
  } catch {
    return null;
  }
}

function enabledHttpConfig(
  file: McpServerFileView | null,
  configId: string,
): McpServerFileView['server']['configs'][number] | null {
  if (!file || file.server.definition.type !== 'http') return null;
  const config = file.server.configs.find((entry) => entry.id === configId);
  return config?.enabled ? config : null;
}

async function resolveMcpBlockerForRef(
  file: McpServerFileView | null,
  ref: { serverId: string; configId: string },
  selections: ChatTabPluginSelections,
  defaultHandler: McpHttpAuthHandler,
  index: McpServerIndexRead,
): Promise<AuthDependencyFailure | null> {
  const config = enabledHttpConfig(file, ref.configId);
  if (!file || !config) return null;
  const { definition } = file.server;

  const lookup = lookupMcpAccountIndexEntry(index, definition.id);
  if (lookup.kind === 'unknown') return null;
  const indexEntry = lookup.kind === 'row' ? lookup.fields : undefined;
  const { handler } = getMcpHttpAuthHandler(
    selections,
    { kind: 'standalone', serverId: definition.id, configId: config.id },
    getMcpHttpAuthDefault(definition, indexEntry, defaultHandler),
  );
  if (handler === 'account') {
    const connection = await getCachedAccountMcpConnection({
      curatedKey: definition.curated?.key,
      accountConnectionId: indexEntry?.accountConnectionId,
      configId: config.id,
    });
    if (
      !connection ||
      connection.status === 'CONNECTED' ||
      connection.enabled === false
    )
      return null;
    return {
      dependencyClass: 'mcp',
      dependencyId: `${definition.id}:${config.id}`,
      displayName: definition.name,
      failureClass:
        connection.status === 'REAUTH_REQUIRED'
          ? 'reauthorization_required'
          : 'unauthenticated',
      recovery: {
        kind: 'settings_deeplink',
        target: { page: 'mcp-servers', serverId: definition.id },
      },
      detail: MCP_ACCOUNT_RECONNECT_DETAIL,
    };
  }
  if (handler === 'provider') return null;
  if (config.authToken || !definition.oauth) return null;

  const auth = await readMcpOAuthAuthStatusForPreflight(
    definition,
    config,
  ).catch(() => null);
  if (!auth) return null;
  const failureClass = mcpAuthFailureClass(auth);
  if (!failureClass) return null;

  return {
    dependencyClass: 'mcp',
    dependencyId: `${definition.id}:${config.id}`,
    displayName: definition.name,
    failureClass,
    recovery: {
      kind: 'mcp_oauth',
      serverId: definition.id,
      configId: config.id,
    },
    ...(auth.lastError
      ? { detail: toAuthDiagnosticDetail(auth.lastError) }
      : {}),
  };
}

type McpRef = { serverId: string; configId: string };

function refsIndexAllows<T extends McpRef>(
  index: McpServersIndexFile,
  refs: readonly T[],
): T[] {
  const rows = new Map(index.servers.map((row) => [row.id, row]));
  return refs.filter((ref) => {
    const row = rows.get(ref.serverId);
    return (
      !row ||
      (row.type === 'http' &&
        !row.configs.some(
          (config) => config.id === ref.configId && !config.enabled,
        ))
    );
  });
}

async function readViewsIndexAllows(
  index: McpServersIndexFile,
  refs: readonly McpRef[],
  known: ReadonlyMap<string, McpServerFileView | null>,
  deadline: AbortSignal,
): Promise<Map<string, McpServerFileView | null>> {
  const serverIds = Array.from(
    new Set(refsIndexAllows(index, refs).map((ref) => ref.serverId)),
  ).filter((serverId) => !known.has(serverId));
  const read = await mapWithConcurrency(
    serverIds,
    MCP_SERVER_VIEW_READ_CONCURRENCY,
    async (serverId): Promise<[string, McpServerFileView | null]> => [
      serverId,
      deadline.aborted ? null : await readMcpServerView(serverId, deadline),
    ],
  );
  return new Map([...known, ...read]);
}

interface DeviceServerReads {
  readonly index: McpServerIndexRead;
  readonly views: Map<string, McpServerFileView | null>;
}

function readDeviceIndex(
  deadline: AbortSignal,
): Promise<McpServerIndexRead | null> {
  return readMcpServerIndexFromDaemon({ signal: deadline }).catch(
    (): null => null,
  );
}

async function readDeviceServers(
  refs: readonly McpRef[],
  deadline: AbortSignal,
): Promise<DeviceServerReads | null> {
  const index = await readDeviceIndex(deadline);
  if (!index) return null;
  return {
    index,
    views: await readViewsIndexAllows(index.index, refs, new Map(), deadline),
  };
}

function codexPolicyForSend(
  { providerType, send }: TurnAuthPreflightInput,
  context: EffectiveChatPluginContext,
): InstalledItemPolicyOptions {
  const harness =
    send?.executionHarness ??
    (send?.model ? getExecutionHarnessForModel(send.model) : undefined) ??
    providerType;
  const needed =
    send === undefined ||
    send.packageOverlay !== undefined ||
    chatNeedsCodexPluginState({ providerType, harness }, context);
  return { askCodex: needed && (harness === 'codex' || 'in-time') };
}

async function resolveMcpBlockers(
  selections: ChatTabPluginSelections,
  overlayPreferences: PreferencesData | undefined,
  policy: InstalledItemPolicyOptions,
): Promise<AuthDependencyFailure[]> {
  const batch = new AbortController();
  const timer = setTimeout(() => batch.abort(), MCP_SERVER_READ_DEADLINE_MS);
  try {
    return await resolveMcpBlockersBy(
      selections,
      overlayPreferences,
      policy,
      batch.signal,
    );
  } finally {
    clearTimeout(timer);
    batch.abort();
  }
}

async function resolveMcpBlockersBy(
  selections: ChatTabPluginSelections,
  overlayPreferences: PreferencesData | undefined,
  policy: InstalledItemPolicyOptions,
  deadline: AbortSignal,
): Promise<AuthDependencyFailure[]> {
  const selected = (selections.mcpServerRefs ?? []).filter(
    (ref) =>
      ref.owner?.type !== 'organization' &&
      isDaemonReadableServerId(ref.serverId),
  );
  const prefetched =
    selected.length > 0 ? readDeviceServers(selected, deadline) : undefined;
  const refs = await resolveEffectivePluginSelectionRefs(
    selections,
    undefined,
    undefined,
    undefined,
    undefined,
    policy,
  );

  const seen = new Set<string>();
  const uniqueRefs = refs.mcpServerRefs.filter((ref) => {
    if (!isDaemonReadableServerId(ref.serverId)) return false;
    const dependencyId = `${ref.serverId}:${ref.configId}`;
    if (seen.has(dependencyId)) return false;
    seen.add(dependencyId);
    return true;
  });
  if (uniqueRefs.length === 0) return [];

  const preferences =
    overlayPreferences ?? (await readPreferencesFile().catch(() => null));
  const defaultHandler = preferences?.mcpHttpAuthDefaultHandler ?? 'canopy';

  const device = await (prefetched ?? readDeviceServers(uniqueRefs, deadline));
  if (!device) return [];
  const views = await readViewsIndexAllows(
    device.index.index,
    uniqueRefs,
    device.views,
    deadline,
  );
  const blockersOf = async (
    refsToJudge: readonly McpRef[],
    index: McpServerIndexRead,
    current: ReadonlyMap<string, McpServerFileView | null>,
  ): Promise<Array<{ ref: McpRef; blocker: AuthDependencyFailure }>> => {
    const allowed = refsIndexAllows(index.index, refsToJudge);
    const judged = await Promise.all(
      allowed.map((ref) =>
        resolveMcpBlockerForRef(
          current.get(ref.serverId) ?? null,
          ref,
          selections,
          defaultHandler,
          index,
        ),
      ),
    );
    return allowed.flatMap((ref, at) => {
      const blocker = judged[at];
      return blocker ? [{ ref, blocker }] : [];
    });
  };
  const first = await blockersOf(uniqueRefs, device.index, views);
  if (!prefetched || first.length === 0) {
    return first.map(({ blocker }) => blocker);
  }
  const blockingRefs = first.map(({ ref }) => ref);
  const staleIds = Array.from(
    new Set(
      blockingRefs
        .map((ref) => ref.serverId)
        .filter((serverId) => device.views.has(serverId)),
    ),
  );
  const [index, reread] = await Promise.all([
    readDeviceIndex(deadline),
    mapWithConcurrency(
      staleIds,
      MCP_SERVER_VIEW_READ_CONCURRENCY,
      async (serverId): Promise<[string, McpServerFileView | null]> => [
        serverId,
        deadline.aborted ? null : await readMcpServerView(serverId, deadline),
      ],
    ),
  ]);
  if (!index) return [];
  const settled = await blockersOf(
    blockingRefs,
    index,
    new Map([...views, ...reread]),
  );
  return settled.map(({ blocker }) => blocker);
}

export async function resolveTurnAuthBlockers(
  input: TurnAuthPreflightInput,
): Promise<AuthDependencyFailure[]> {
  const defaults =
    input.applyGlobalPluginDefaults ??
    chatSurfaceUsesGlobalPluginDefaults(input.target.projectId);
  const context = await resolveEffectiveChatPluginContext(
    input.pluginSelections,
    input.target,
    defaults && input.newChat
      ? { chatTombstones: {}, inheritsProjectDefaults: true }
      : defaults,
  );
  return resolveMcpBlockers(
    context.selections,
    context.preferences,
    codexPolicyForSend(input, context),
  );
}

function refusedBeforeSave(error: unknown): unknown {
  if (
    error instanceof MessageRefusedBeforeSaveError ||
    isRefusedBeforeSave(error)
  )
    return error;
  logMainProcessWarn(
    "[auth-preflight] A chat's plugins could not be checked before its message was saved",
    error,
  );
  return Object.assign(
    new MessageRefusedBeforeSaveError(TURN_CHECK_FAILED_MESSAGE),
    { cause: error },
  );
}

export async function assertTurnAuthDependencies(
  input: TurnAuthPreflightInput,
): Promise<void> {
  const failures = await resolveTurnAuthBlockers(input).catch(
    (error: unknown) => {
      throw input.beforeSave ? refusedBeforeSave(error) : error;
    },
  );
  if (failures.length === 0) return;
  throw new TurnAuthPreflightBlockedError(failures);
}
