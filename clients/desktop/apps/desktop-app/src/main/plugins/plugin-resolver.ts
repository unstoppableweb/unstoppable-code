import { BRAND } from '@canopy/brand/current';
import { resolveCachedConnectorScope } from './connector-scope';
import {
  SHARED_CONNECTION_CLAIM_HEADER,
  WORKER_AGENT_TURN_CAPABILITY_REASON_MAX,
  WORKER_AGENT_TURN_UNREADY_PICK_NAME_MAX,
  type WorkerAgentTurnCapabilities,
} from '@canopy/protocol/canopy-core';
import {
  sharedConnectionSessions,
  type SharedConnectionSessionRead,
} from '../shared-connections/sessions';
import { isOrganizationSkillSourceId } from '@canopy/desktop-shared/lib/organization-capabilities';
import { organizationSkillAllowed } from '../organization-capabilities/service';
import {
  inheritedPluginMcpTransportDigest,
  inheritedPluginInstallDigest,
} from '@canopy/desktop-shared/node/agent/delegation/agent-mcp-fingerprint';
import type { AgentMcpHttpAuthPin } from '@canopy/desktop-shared/node/delegation/agent-artifacts';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  isAccountMcpConnectionEnabled,
  isAccountMcpInstanceConfigId,
  isDeviceMcpServerId,
  mcpCapabilityIdentityKey,
  readMcpServerVaultSlots,
  type AccountMcpRefResolution,
  type McpCapabilityIdentity,
  type McpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import {
  accountMcpServerAccount,
  forgetAccountMcpServerAccount,
  recordAccountMcpServerAccount,
} from '../mcp/account-mcp-server-accounts';
import { skillResourceContextEnabled } from '../skills/resource-lanes';
import {
  readInstalledItemPolicy,
  type InstalledItemPolicyOptions,
} from '../installed-items/installed-item-policy';
import {
  installedItemKey,
  type InstalledItemRef,
} from '@canopy/protocol/installed-items';
import { assertStoredSkillContext } from '../skills/skill-install-context';
import {
  accountMcpConnectionsAvailable,
  loadAccountMcpRefConnections,
} from '../mcp/account-catalog';
import {
  accountMcpConnectionForRef,
  accountPickedOver,
  isCustomAccountMcpServerKey,
  accountMcpPinnedServerKey,
  legacyAccountMcpConnectionId,
  VISUALIZE_PLUGIN,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import type { AccountMcpConnection } from '@canopy/execution-engine/types/mcp-servers';
import {
  accountMcpProxyBaseUrl,
  resolveAccountMcpProxyTarget,
  type AccountMcpConnectionTarget,
} from '../canopy-cloud/mcp-connections';
import { accountMcpConnectionUnusableReason } from '../canopy-cloud/mcp-connection-usable';
import {
  lookupMcpAccountIndexEntry,
  mcpAccountRoutingFields,
  readMcpAccountIndexEntry,
  pluginMcpCuratedKey,
} from '../mcp/account-routing';
import {
  adoptMcpOAuthPluginAliasInDaemon,
  deviceIndexOnce,
  type McpDeviceIndex,
  type McpOAuthPluginAliasAdoption,
} from '../lib/daemon-mcp-server-route';
import {
  CURATED_PLUGIN_MCP_AMBIGUOUS,
  CURATED_PLUGIN_MCP_LIST_UNAVAILABLE,
  CONNECTOR_PLUGIN_MCP_CATALOG_UNAVAILABLE,
  cloudAccountMcpRefs,
  connectorPluginMcpAccountChoice,
  connectorPluginMcpMayBePicked,
  connectorPluginMcpMember,
  curatedPluginMcpMemberKey,
  type ConnectorPluginMcpMember,
  findCuratedAccountMcpConnection,
  findCuratedDeviceMcpServer,
} from '../mcp/curated-plugin-binding';
import {
  deviceMcpExecutionFile,
  deviceMcpExecutionSkipMessage,
  fillDeviceMcpExecutionValues,
  type DeviceMcpExecutionFill,
  type DeviceMcpExecutionTarget,
} from '../mcp/device-mcp-execution-values';
import { daemonOutageError } from '../lib/daemon-mcp-curated-route';
import {
  readCachedCuratedMcpDesktopOnlyKeys,
  readCachedCuratedMcpServerEntries,
} from '../mcp/curated-catalog';
import type { SkippedPick } from '@canopy/protocol/skipped-picks';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isUsablePluginCopyAsync,
  matchPluginSources,
} from '@canopy/execution-engine/node/plugins/plugin-copy';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import {
  codexPluginMcpSnapshotKey,
  CODEX_MCP_STDIO_LAUNCHER_COMMAND,
  createLocalCapabilityRoot,
  isCodexMcpRouteId,
  type CodexStdioMcpLaunchRequest,
  type CodexStdioMcpLaunchRoute,
  type CodexStdioMcpRegistrationOptions,
} from '@canopy/execution-engine/node/codex-runtime';
import {
  isCodexConfig,
  type CodexConfig,
} from '@canopy/execution-engine/lib/codex-model-config';
import { sanitizeEnvVars } from '@canopy/execution-engine/lib/mcp-security';
import {
  getMcpHttpAuthDefault,
  getMcpHttpAuthHandler,
  mcpHttpAuthTargetKey,
} from '@canopy/execution-engine/lib/mcp-http-auth';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  buildAccountMcpServerName,
  buildManagedMcpServerIdentityDigest,
  buildManagedMcpServerName,
  normalizeManagedMcpServerLabel,
} from '@canopy/execution-engine/node/plugins/mcp-server-name';
import {
  resolveCwdRelativePathArg,
  resolvePluginServerCwd,
} from '@canopy/execution-engine/node/plugins/plugin-resolver';
import { readPluginManifest } from './plugin-manifest';
import { safeReadJson, safeReadJsonAsync, safeReadText } from '../lib/fs-utils';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  getDataDir,
  getMcpServerFilePath,
  getWorktreeDataDir,
} from '../lib/paths';
import { isPathInside } from '../lib/path-safety';
import {
  emptyCursorCapabilityProjection,
  type CursorCapabilityProjection,
} from '@canopy/desktop-shared/lib/cursor-capabilities';
import type { InheritedCursorCapabilities } from '@canopy/desktop-shared/node/cursor/inherited-capabilities';
import { buildCursorCapabilityProjection } from '@canopy/desktop-shared/node/cursor/capability-projection';
import { canonicalPathInside, discoverPluginSkills } from './plugin-members';
import { parseFrontmatter } from '../lib/frontmatter';
import { harnessInstallItemKey } from '@canopy/protocol/plugins';
import {
  createPendingAwareHarnessInstallReader,
  itemInstalledFor,
} from './harness-installs';
import {
  getBundledPluginsDir,
  getBundledSkillDir,
  getBundledSkillsDir,
  getEnhancedEnv,
} from '../pipelines/config-paths';
import { IMPLICIT_VISUALIZE_ONLY } from '../lib/chat-visuals-feature-flag';
import { pluginIdOf } from '@canopy/core-runtime/node/agent/plugin-refusal-details';
import { ChatPluginsUncheckedError } from '@canopy/desktop-shared/node/claude/chat-plugins-unchecked-error';
import {
  claudeSessionCodexPolicy,
  codexPolicyForTurn,
} from './codex-plugin-state-need';
import type { EffectiveChatPluginContext } from './global-plugin-overlay';
import {
  isGoneMcpServer,
  isGonePlugin,
  isGoneSkill,
  type GonePick,
} from './gone-picks';
import {
  getSkillDir,
  getSkillsRootDir,
  isBuiltinSourceId,
} from '../skills/paths';
import type {
  AgentProviderType,
  ModelHarness,
  ChatTabPluginSelections,
  CodexSelectedCapabilityRoot,
  McpHttpAuthHandler,
  McpHttpAuthPreference,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import type { PipelinePackageCapabilityOverlay } from '@canopy/execution-engine/types/pipeline';
import { DEFAULT_MCP_HTTP_AUTH_HANDLER } from '@canopy/desktop-shared/types';
import { readCollectionConfig } from '../collections/collection-store';
import type {
  McpServerConfigData,
  McpServerDefinitionData,
  McpServerFile,
  McpServerIndexEntry,
} from '@canopy/execution-engine/types/mcp-servers';
import { normalizeMcpServerFile } from '@canopy/execution-engine/types/mcp-servers';
import type {
  MarketplaceInfo,
  PluginProviderFacet,
  PluginInfo,
  PluginManifest,
} from '@canopy/execution-engine/types/plugins';
import { resolveHooks } from './plugin-scanner';
import { opencodeSupportsCommandHook } from '@canopy/plugin-interop/opencode-support';
import {
  getBundledBinaryMember,
  getCursorRuntimeStateDir,
  resolveBundledBinary,
} from '@canopy/execution-engine/pipelines/config-paths';
import {
  copilotInheritedEnvironment,
  fillCopilotMcpServer,
} from '@canopy/copilot-recipient/runtime-environment';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { cursorRuntimeEnvironment } from '@canopy/desktop-shared/node/cursor/runtime-environment';
import { getCursorProfileDirectory } from '@canopy/desktop-shared/node/cursor/profile-directory';
import { resolveMcpExecutable } from '@canopy/desktop-shared/node/cursor/mcp-servers';
import { buildSessionKey } from '@canopy/core-runtime/node/agent/session';
import { buildOpenCodeMcpServers } from '@canopy/desktop-shared/node/opencode/mcp-servers';
import { installPluginForPrincipal } from './remote-install-source-gate';
import {
  installPlugin,
  getPluginUserMutationGeneration,
  resolvePluginRepairIdentity,
  loadMarketplaces,
  buildCodexCompatDisabledKey,
} from './plugin-service';
import {
  buildPluginHttpMcpServerForAuth,
  hasPluginOAuthLikeMetadata,
  pluginMcpAliasesNeedAdoption,
  readPluginMcpConfigObjects as readPluginMcpConfigObjectsWith,
  resolvePluginHttpHeaders,
  resolvePluginMcpAuthEntry,
  type PluginHttpMcpServerForAuth,
  type PluginMcpAuthIdentity,
} from '@canopy/core-runtime/node/mcp-oauth/plugin-server';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  materializeChatSkillPluginDir,
  projectChatPlugin,
  type ChatPluginProjection,
} from '../lib/daemon-chat-plugin-route';
import { reportPluginLaunchFailure } from '../lib/plugin-launch-failure-reporting';
import {
  isPluginInstallRoot,
  registeredClaudePluginId,
} from '@canopy/execution-engine/node/claude/claude-enabled-plugins';
import { probeMcpHttpOAuthRequirement } from '../mcp/oauth-probe';
import { standaloneMcpOAuthProbeCacheKey } from '@canopy/core-runtime/node/mcp-oauth/oauth-probe';
import {
  mcpOAuthSubjectForRegistration,
  type McpOAuthSubject,
} from '../mcp/oauth-credentials';
import { pluginMcpServerContentHash } from '@canopy/execution-engine/node/plugins/plugin-mcp-content-hash';
import { getDesktopCodexCapabilityStore } from '@canopy/core-runtime/node/agent/providers/codex';
import { uniqueCodexCapabilityPlugins } from '@canopy/core-runtime/node/catalog/codex-capability-plugins';
import { materializeCodexPluginsOffMain } from './codex-plugin-materialization-runner';
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import {
  evaluateClaudeModAdmission,
  inspectClaudePluginHooks,
  type ClaudeModAdmissionDecision,
  type ClaudeModPluginInput,
} from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import {
  resolveClaudeModAdmissionContext,
  resolveClaudeModConfigDirectory,
  type ClaudeModAdmissionContext,
} from '@canopy/desktop-shared/node/claude/claude-mod-admission-launch';
import {
  isSkippedClaudeMod,
  type SkippedClaudeMod,
} from '@canopy/execution-engine/types/claude-mod-admission';

interface SdkPluginConfig {
  type: 'local';
  path: string;
}

export const MISSING_PLUGIN_PATH_WARNING_PREFIX = 'Plugin path does not exist:';

interface ParsedFrontmatter {
  name?: string;
  description?: string;
  'user-invocable'?: boolean;
}

interface PluginResolvedPath {
  pluginPath: string;
  pluginName: string;
  marketplaceId: string;
  category: string;
  provider: 'claude' | 'codex';
  mode: 'native' | 'compat';
  primaryAuthPluginPath?: string | null;
}

interface PluginResolvedSkill {
  name: string;
  description: string;
  sourceDir: string;
  skillMdPath: string;
}

interface ResolvedStandaloneMcpServer {
  [key: string]: JsonValue | undefined;
  type?: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export type ResolvedMcpServerBindingTarget =
  | {
      kind: 'account';
      accountConnectionId: string;
      serverKey: string;
      configId: string;
    }
  | { kind: 'device'; serverId: string; configId: string };

type ResolvedMcpServerSource =
  | { kind: 'standalone'; serverId: string; configId: string }
  | {
      kind: 'plugin';
      marketplaceId: string;
      pluginName: string;
      serverName: string;
    };

export interface ResolvedMcpServerBinding {
  binding: ResolvedMcpServerBindingTarget;
  displayName: string;
  sources: ResolvedMcpServerSource[];
}

interface BoundMcpServer {
  serverName: string;
  server: ResolvedStandaloneMcpServer;
  binding: ResolvedMcpServerBinding;
}

interface McpHttpProxyRouteInput {
  sessionId: string | null;
  requireToolCallGate?: boolean;
  routeKey?: string;
  serverId: string;
  configId: string;
  displayName: string;
  upstreamUrl: string;
  headers: Record<string, string>;
  oauthEnabled: boolean;
  authSupplier?: 'oauth' | 'canopy-cloud';
  oauthRequired?: boolean;
  oauthDefinition?: McpServerDefinitionData;
  oauthConfig?: McpServerConfigData;
}

export interface McpHttpProxyServiceForResolver {
  ensureStarted(port: number): Promise<void>;
  registerRoute(route: McpHttpProxyRouteInput): Promise<string>;
  unregisterRoute(routeId: string): void;
  getProxyUrl(routeId: string): string;
}

export interface McpStdioBrokerForResolver {
  registerStdioMcpRoute(
    request: CodexStdioMcpLaunchRequest,
    options?: CodexStdioMcpRegistrationOptions,
  ): Promise<CodexStdioMcpLaunchRoute>;
}

export interface ResolvePluginsOptions {
  purpose?:
    | 'claude-session'
    | 'codex-session'
    | 'delegation-codex-mcp'
    | 'cursor-session'
    | 'copilot-session'
    | 'opencode-session'
    | 'antigravity-session';
  installExternalPlugins?: boolean;
  skipMcpServers?: boolean;
  expandPluginRoot?: true;
  enableHttpMcpProxy?: boolean;
  mcpHttpProxyService?: McpHttpProxyServiceForResolver;
  mcpStdioBroker?: McpStdioBrokerForResolver;
  mcpStdioBaseEnv?: Record<string, string>;
  sessionId?: string;
  cwd?: string;
  settingSources?: readonly SettingSource[];
  claudeModAdmissionContext?: ClaudeModAdmissionContext;
  preferences?: PreferencesData;
  packageOverlay?: PipelinePackageCapabilityOverlay;
  mcpHttpAuthPins?: readonly McpHttpAuthPreference[];
  inheritedCursorCapabilities?: InheritedCursorCapabilities;
  inheritedPluginRefs?: readonly {
    marketplaceId: string;
    pluginName: string;
    installPath: string;
  }[];
  accountResolution?: AccountMcpRefResolution;
  sharedConnectionWrites?: Readonly<Record<string, readonly string[]>>;
  pluginDefaults?: Pick<
    EffectiveChatPluginContext,
    'defaultsUnread' | 'untouchedAppPlugins' | 'layers'
  >;
}

const parentBrokeredStdioServers = new WeakSet<object>();
const MCP_PROXY_OPERATION_TIMEOUT_MS = 3_000;

async function withResolverTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label: string,
  onTimeout?: () => void,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          onTimeout?.();
          reject(
            new Error(`${label} exceeded its ${String(timeoutMs)}ms deadline.`),
          );
        }, timeoutMs);
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }
}

function claudeModPluginIdentity(
  pluginPath: string,
  index: number,
  resolvedPlugins: readonly PluginResolvedPath[],
  registeredPluginId: (catalogPluginId: string) => string,
): ClaudeModPluginInput {
  const installPath = path.resolve(pluginPath);
  const resolved = resolvedPlugins.find(
    (candidate) =>
      candidate.provider === 'claude' &&
      path.resolve(candidate.pluginPath) === installPath,
  );
  if (resolved) {
    return {
      pluginId: registeredPluginId(
        `${resolved.pluginName}@${resolved.marketplaceId}`,
      ),
      installPath,
    };
  }

  const inspection = inspectClaudePluginHooks(installPath);
  const manifestName =
    inspection.success && typeof inspection.manifest?.name === 'string'
      ? inspection.manifest.name
      : undefined;
  const safeName =
    manifestName && /^[^@\s/\\]+$/.test(manifestName)
      ? manifestName
      : `local-${index + 1}`;
  return { pluginId: `${safeName}@inline`, installPath };
}

function addSkippedClaudeMod(
  entries: SkippedClaudeMod[],
  entry: SkippedClaudeMod,
): void {
  if (!isSkippedClaudeMod(entry)) return;
  if (
    entries.some(
      (existing) =>
        existing.pluginId === entry.pluginId &&
        existing.source === entry.source &&
        existing.reason === entry.reason,
    )
  ) {
    return;
  }
  entries.push(entry);
}

function claudeModPluginKey(plugin: ClaudeModPluginInput): string {
  return `${plugin.pluginId}\0${plugin.installPath ?? ''}`;
}

interface McpProxyRouteScope {
  sessionId: string | null;
  routeKey?: string;
}

export interface InheritedPluginBinding {
  readonly installationDigest: string;
  readonly marketplaceId: string;
  readonly pluginName: string;
  readonly mcpServers: readonly { serverName: string; configDigest: string }[];
  readonly mcpHttpAuthPreferences: readonly AgentMcpHttpAuthPin[];
}

export interface ResolvedPlugins {
  claudeModAdmission?: {
    settings?: {
      enabledPlugins?: Record<string, false>;
    };
    skippedMods: readonly SkippedClaudeMod[];
  };
  inheritedPluginBindings?: readonly InheritedPluginBinding[];
  sdkPlugins: SdkPluginConfig[];
  identifiedSdkPlugins?: (SdkPluginConfig & {
    pluginId: string;
    sourcePath?: string;
  })[];
  skillPluginDir: string | null;
  selectedCapabilityRoots: CodexSelectedCapabilityRoot[];
  codexMcpServers: CodexConfig;
  mcpServers: Record<string, unknown>;
  mcpServerBindings: Record<string, ResolvedMcpServerBinding>;
  mcpCapabilityIdentities?: Record<string, McpCapabilityIdentity[]>;
  warnings: string[];
  skippedPicks?: readonly SkippedPick[];
  cursorNotices: string[];
  cursorCapabilities: CursorCapabilityProjection;
  timings?: {
    selectionMs: number;
    mcpMs: number;
    materializationMs: number;
    publishMs: number;
    totalMs: number;
  };
}

async function brokerCodexStdioMcpServers(
  servers: Record<string, unknown>,
  options: ResolvePluginsOptions | undefined,
  warnings: string[],
): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  for (const [serverName, rawServer] of Object.entries(servers)) {
    if (
      !isRecord(rawServer) ||
      rawServer.type !== 'stdio' ||
      typeof rawServer.command !== 'string' ||
      rawServer.enabled === false
    ) {
      result[serverName] = rawServer;
      continue;
    }
    if (!options?.mcpStdioBroker || !options.sessionId) {
      warnings.push(
        `MCP server "${serverName}" requires the parent stdio launcher and was skipped.`,
      );
      continue;
    }
    let route: CodexStdioMcpLaunchRoute;
    const registrationController = new AbortController();
    try {
      route = await withResolverTimeout(
        options.mcpStdioBroker.registerStdioMcpRoute(
          {
            ownerId: options.sessionId,
            routeKey: serverName,
            command: rawServer.command,
            ...(readStringArray(rawServer.args)
              ? { args: readStringArray(rawServer.args) }
              : {}),
            ...(typeof rawServer.cwd === 'string'
              ? { cwd: rawServer.cwd }
              : {}),
            ...(isStringRecord(rawServer.env) ? { env: rawServer.env } : {}),
            ...(options.mcpStdioBaseEnv
              ? { baseEnv: options.mcpStdioBaseEnv }
              : {}),
          },
          {
            signal: registrationController.signal,
          },
        ),
        MCP_PROXY_OPERATION_TIMEOUT_MS,
        `Registering stdio MCP broker route for "${serverName}"`,
        () => registrationController.abort(),
      );
    } catch (error) {
      warnings.push(
        `MCP server "${serverName}" could not be registered with the parent stdio broker: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      continue;
    }
    const {
      command: _command,
      args: _args,
      cwd: _cwd,
      env: _env,
      ...brokerSafeServer
    } = rawServer;
    void _command;
    void _args;
    void _cwd;
    void _env;
    const brokeredServer = {
      ...brokerSafeServer,
      command: route.command,
      args: route.args,
      ...(route.cwd ? { cwd: route.cwd } : {}),
    };
    parentBrokeredStdioServers.add(brokeredServer);
    result[serverName] = brokeredServer;
  }
  return result;
}

function isCodexPluginResolutionPurpose(
  purpose: ResolvePluginsOptions['purpose'],
): boolean {
  return purpose === 'codex-session' || purpose === 'delegation-codex-mcp';
}

function sortStringRecord(
  record: Record<string, string>,
): Record<string, string> {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(record).sort()) {
    const value = record[key];
    if (value !== undefined) {
      sorted[key] = value;
    }
  }
  return sorted;
}

function buildCodexPluginMcpServers(
  mcpServers: Record<string, unknown>,
  warnings: string[],
): CodexConfig {
  const result: CodexConfig = {};

  for (const [serverName, rawServer] of Object.entries(mcpServers)) {
    if (!isRecord(rawServer)) {
      continue;
    }

    if (rawServer.type === 'stdio' && typeof rawServer.command === 'string') {
      const args = readStringArray(rawServer.args);
      const enabled = rawServer.enabled !== false;
      const launcherMarkerIndex =
        args?.lastIndexOf(CODEX_MCP_STDIO_LAUNCHER_COMMAND) ?? -1;
      const isParentBrokerLauncher =
        parentBrokeredStdioServers.has(rawServer) &&
        launcherMarkerIndex >= 0 &&
        args !== undefined &&
        /^[a-f0-9]{64}$/.test(args[launcherMarkerIndex + 1] ?? '') &&
        isCodexMcpRouteId(args[launcherMarkerIndex + 2] ?? '');
      if (
        enabled &&
        isStringRecord(rawServer.env) &&
        Object.keys(rawServer.env).length > 0 &&
        !isParentBrokerLauncher
      ) {
        warnings.push(
          `Plugin MCP server "${serverName}" bypassed the parent stdio broker and was skipped.`,
        );
        continue;
      }
      result[serverName] = {
        command: rawServer.command,
        ...(args ? { args } : {}),
        ...(typeof rawServer.cwd === 'string' ? { cwd: rawServer.cwd } : {}),
        ...(typeof rawServer.enabled === 'boolean'
          ? { enabled: rawServer.enabled }
          : {}),
        ...(enabled ? { required: false } : {}),
        ...buildCodexMcpToolPolicy(rawServer),
      };
      continue;
    }

    if (rawServer.type !== 'http' || typeof rawServer.url !== 'string') {
      continue;
    }

    const headers = isStringRecord(rawServer.headers) ? rawServer.headers : {};
    if (Object.keys(headers).length > 0) {
      warnings.push(
        `Plugin MCP server "${serverName}" requires HTTP headers but could not use the local credential proxy and was skipped.`,
      );
      continue;
    }

    const enabled = rawServer.enabled !== false;
    result[serverName] = {
      url: rawServer.url,
      ...(typeof rawServer.enabled === 'boolean'
        ? { enabled: rawServer.enabled }
        : {}),
      ...(enabled ? { required: false } : {}),
      ...buildCodexMcpToolPolicy(rawServer),
    };
  }

  return result;
}

function buildCodexMcpToolPolicy(
  rawServer: Record<string, unknown>,
): CodexConfig {
  const enabledTools = readStringArray(rawServer.enabled_tools);
  const disabledTools = readStringArray(rawServer.disabled_tools);

  return {
    ...(enabledTools ? { enabled_tools: enabledTools } : {}),
    ...(disabledTools ? { disabled_tools: disabledTools } : {}),
    ...(typeof rawServer.default_tools_approval_mode === 'string'
      ? {
          default_tools_approval_mode: rawServer.default_tools_approval_mode,
        }
      : {}),
    ...(isCodexConfig(rawServer.tools) ? { tools: rawServer.tools } : {}),
  };
}

function buildCodexMcpProxyRouteKey(options: {
  purpose: ResolvePluginsOptions['purpose'];
  kind: 'standalone' | 'plugin';
  serverId: string;
  configId: string;
  upstreamUrl: string;
  headers: Record<string, string>;
  oauthEnabled: boolean;
  oauthRequired: boolean;
}): string | null {
  if (!isCodexPluginResolutionPurpose(options.purpose)) {
    return null;
  }

  const payload = {
    kind: options.kind,
    serverId: options.serverId,
    configId: options.configId,
    upstreamUrl: options.upstreamUrl,
    headers: sortStringRecord(options.headers),
    oauthEnabled: options.oauthEnabled,
    oauthRequired: options.oauthRequired,
  };
  return `codex-${createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex')
    .slice(0, 32)}`;
}

function buildMcpProxyRouteScope(
  options: ResolvePluginsOptions | undefined,
  routeKey: string | null,
): McpProxyRouteScope {
  if (routeKey) {
    return {
      sessionId: options?.sessionId ?? null,
      routeKey,
    };
  }

  return {
    sessionId: options?.sessionId ?? null,
  };
}

interface HttpMcpResolutionContext {
  capabilityIdentities: Record<string, McpCapabilityIdentity[]>;
  skippedMcpServers: NonNullable<
    WorkerAgentTurnCapabilities['skippedMcpServers']
  >;
  selections: ChatTabPluginSelections;
  defaultHandler: McpHttpAuthHandler;
  proxyAvailable: boolean;
  proxyFallbackWarningEmitted: boolean;
  boundServers: Map<string, BoundMcpServer>;
  skippedDeviceBindings: Set<string>;
  unconnectedPluginServers: Set<string>;
  unusableAccountServers: Set<string>;
  serverMarks?: Map<string, string>;
  accountConnections?: Promise<AccountMcpConnection[] | null>;
  deviceIndex: McpDeviceIndex;
  desktopOnlyCuratedKeys?: Promise<ReadonlySet<string>>;
  curatedCatalogServers?: Promise<readonly CuratedMcpServerEntry[] | null>;
  standaloneDeviceRefs: Map<string, boolean>;
  pinnedHandlers?: ReadonlyMap<string, McpHttpAuthHandler>;
}

interface McpProxyStartState {
  port: number | null;
}

function createHttpMcpContext(
  selections: ChatTabPluginSelections,
  preferences: PreferencesData,
  options: ResolvePluginsOptions | undefined,
): HttpMcpResolutionContext {
  return {
    capabilityIdentities: {},
    skippedMcpServers: [],
    selections,
    defaultHandler:
      preferences.mcpHttpAuthDefaultHandler ?? DEFAULT_MCP_HTTP_AUTH_HANDLER,
    proxyAvailable:
      options?.enableHttpMcpProxy === true && !!options.mcpHttpProxyService,
    proxyFallbackWarningEmitted: false,
    boundServers: new Map(),
    skippedDeviceBindings: new Set(),
    unconnectedPluginServers: new Set(),
    unusableAccountServers: new Set(),
    deviceIndex: deviceIndexOnce(),
    standaloneDeviceRefs: new Map(),
    ...(options?.mcpHttpAuthPins?.length
      ? {
          pinnedHandlers: new Map(
            options.mcpHttpAuthPins.map((pin) => [
              mcpHttpAuthTargetKey(pin.target),
              pin.handler,
            ]),
          ),
        }
      : {}),
  };
}

interface UnconnectedAccount {
  readonly serverId?: string;
}

const expiredLogin = (
  connection: AccountMcpConnection | undefined,
): Pick<GonePick, 'login'> | undefined =>
  connection &&
  isAccountMcpConnectionEnabled(connection) &&
  connection.status !== 'CONNECTED'
    ? { login: { name: connection.displayName } }
    : undefined;

async function unconnectedPinnedAccount(
  context: HttpMcpResolutionContext,
): Promise<UnconnectedAccount | undefined> {
  const sendAsPins = (context.selections.mcpServerRefs ?? []).filter(
    (ref) =>
      ref.owner === undefined &&
      accountMcpPinnedServerKey(ref.serverId) !== undefined,
  );
  if (sendAsPins.length === 0) return undefined;
  const connections = (await loadSharedAccountMcpConnections(context)) ?? [];
  for (const pin of sendAsPins) {
    const connection = accountMcpConnectionForRef(pin, connections);
    if (!connection || accountMcpConnectionUnusableReason(connection) !== null)
      return { serverId: pin.serverId };
  }
  return undefined;
}

async function requireUsablePinnedAccounts(
  context: HttpMcpResolutionContext,
): Promise<void> {
  if (await unconnectedPinnedAccount(context))
    throw new Error('Account MCP connection is unavailable. Connect again.');
}

function accountBindingKey(accountConnectionId: string): string {
  return `account:${accountConnectionId}`;
}

function deviceBindingKey(serverId: string, configId: string): string {
  return `device:${serverId}/${configId}`;
}

function recordBoundServer(
  context: HttpMcpResolutionContext,
  keys: readonly string[],
  entry: BoundMcpServer,
): BoundMcpServer {
  for (const key of keys) context.boundServers.set(key, entry);
  return entry;
}

function adoptBoundServer(
  entry: BoundMcpServer,
  source: ResolvedMcpServerSource,
): BoundMcpServer {
  entry.binding.sources.push(source);
  return entry;
}

function loadSharedAccountMcpConnections(
  context: HttpMcpResolutionContext,
): Promise<AccountMcpConnection[] | null> {
  context.accountConnections ??= loadAccountMcpRefConnections();
  return context.accountConnections;
}

function loadSharedDesktopOnlyCuratedKeys(
  context: HttpMcpResolutionContext,
): Promise<ReadonlySet<string>> {
  context.desktopOnlyCuratedKeys ??= readCachedCuratedMcpDesktopOnlyKeys();
  return context.desktopOnlyCuratedKeys;
}

function loadSharedCuratedCatalogServers(
  context: HttpMcpResolutionContext,
): Promise<readonly CuratedMcpServerEntry[] | null> {
  context.curatedCatalogServers ??= readCachedCuratedMcpServerEntries();
  return context.curatedCatalogServers;
}

function mcpServerBindingsByName(
  context: HttpMcpResolutionContext,
): Record<string, ResolvedMcpServerBinding> {
  const bindings: Record<string, ResolvedMcpServerBinding> = {};
  for (const entry of Array.from(context.boundServers.values())) {
    bindings[entry.serverName] = entry.binding;
  }
  return bindings;
}

function mcpCapabilityIdentitiesByName(
  context: HttpMcpResolutionContext,
  servers: Record<string, unknown>,
): Record<string, McpCapabilityIdentity[]> {
  const identities = { ...context.capabilityIdentities };
  for (const entry of Array.from(context.boundServers.values())) {
    const targets: McpCapabilityIdentity[] = [...entry.binding.sources];
    if (entry.binding.binding.kind === 'account') {
      targets.push({
        kind: 'account',
        connectionId: entry.binding.binding.accountConnectionId,
        configId: entry.binding.binding.configId,
      });
    }
    identities[entry.serverName] = Array.from(
      new Map(
        targets.map((target) => [mcpCapabilityIdentityKey(target), target]),
      ).values(),
    );
  }
  return Object.fromEntries(
    Object.entries(identities).filter(([name]) =>
      Object.prototype.hasOwnProperty.call(servers, name),
    ),
  );
}

interface PluginMcpResolutionResult {
  retained?: InheritedPluginBinding;
  servers: Record<string, unknown>;
  hasMcpServers: boolean;
}

export interface EffectivePluginSelectionRefs {
  disabledRefs: InstalledItemRef[];
  unreadPluginNames?: string[];
  skillRefs: Array<{ sourceId: string; skillName: string }>;
  pluginRefs: Array<{ marketplaceId: string; pluginName: string }>;
  mcpServerRefs: Array<{ serverId: string; configId: string }>;
  sharedConnectionRefs?: SharedConnectionRef[];
  missingCollectionIds?: string[];
  warnings: string[];
}

export function resolveSelectedSkillDirectory(
  ref: { sourceId: string; skillName: string },
  warnings: string[],
): string | null {
  const isBuiltin = isBuiltinSourceId(ref.sourceId);
  const skillsRoot = path.resolve(
    isBuiltin ? getBundledSkillsDir() : getSkillsRootDir(),
  );
  const skillDir = path.resolve(
    isBuiltin
      ? getBundledSkillDir(ref.skillName)
      : getSkillDir(ref.sourceId, ref.skillName),
  );
  if (skillDir === skillsRoot || !isPathInside(skillsRoot, skillDir)) {
    warnings.push(
      `Skill "${ref.skillName}" (source: ${ref.sourceId}) resolved outside the skills root, skipping.`,
    );
    return null;
  }
  return skillDir;
}

function realpathOrNull(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

export function cursorSkillSourceDir(
  ref: { sourceId: string; skillName: string },
  warnings?: string[],
): string | null {
  const isBuiltin = isBuiltinSourceId(ref.sourceId);
  const skillsRoot = isBuiltin ? getBundledSkillsDir() : getSkillsRootDir();
  const skillDir = isBuiltin
    ? getBundledSkillDir(ref.skillName)
    : getSkillDir(ref.sourceId, ref.skillName);
  if (!fs.existsSync(path.join(skillDir, 'SKILL.md'))) return null;
  const canonical = canonicalPathInside(skillsRoot, skillDir);
  if (!canonical || canonical === realpathOrNull(skillsRoot)) {
    warnings?.push(
      `Skill "${ref.skillName}" (source: ${ref.sourceId}) resolves outside the skills root, skipping.`,
    );
    return null;
  }
  return canonical;
}

type InheritedPluginRefOption = NonNullable<
  ResolvePluginsOptions['inheritedPluginRefs']
>[number];

function inheritedPluginsToResolve(
  effective: EffectivePluginSelectionRefs,
  inherited: readonly InheritedPluginRefOption[] | undefined,
): InheritedPluginRefOption[] {
  if (!inherited || inherited.length === 0) return [];
  const seen = new Set(
    effective.pluginRefs.map((ref) => `${ref.marketplaceId}/${ref.pluginName}`),
  );
  const refs: InheritedPluginRefOption[] = [];
  for (const ref of inherited) {
    const key = `${ref.marketplaceId}/${ref.pluginName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  return refs;
}

function resolveInheritedPlugin(
  ref: InheritedPluginRefOption,
  warnings: string[],
  cursorNotices: string[],
): PluginResolvedPath | null {
  if (!isPluginInstallRoot(ref.installPath)) {
    const notice = `Claude Code plugin "${ref.pluginName}" in marketplace "${ref.marketplaceId}" has no installed folder at ${ref.installPath}, so it was not inherited.`;
    warnings.push(notice);
    cursorNotices.push(notice);
    return null;
  }
  return {
    pluginPath: path.resolve(ref.installPath),
    pluginName: ref.pluginName,
    marketplaceId: ref.marketplaceId,
    category: '',
    provider: 'claude',
    mode: 'native',
  };
}

export async function resolveEffectivePluginSelectionRefs(
  rawSelections: ChatTabPluginSelections,
  warnings: string[] = [],
  projectId?: string,
  preferences?: PreferencesData,
  accountResolution: AccountMcpRefResolution = 'attended',
  policyOptions?: InstalledItemPolicyOptions,
): Promise<EffectivePluginSelectionRefs> {
  const selections = normalizePluginSelections(rawSelections);
  const policy = await readInstalledItemPolicy(preferences, policyOptions);
  const disabledRefs = new Map<string, InstalledItemRef>();
  const unreadPluginNames = new Set<string>();
  const disabled = (ref: InstalledItemRef): boolean => {
    if (!policy.isDisabled(ref)) return false;
    if (ref.kind === 'plugin' && policy.isUnreadInClaude(ref))
      unreadPluginNames.add(ref.pluginName);
    const canonical = policy.canonical(ref);
    disabledRefs.set(installedItemKey(canonical), canonical);
    return true;
  };
  const skillRefs = new Map<string, { sourceId: string; skillName: string }>();
  const pluginRefs = new Map<
    string,
    { marketplaceId: string; pluginName: string }
  >();
  const mcpRefs = new Map<string, { serverId: string; configId: string }>();

  for (const { sourceId, skillName } of selections.skillRefs) {
    const ref = { sourceId, skillName };
    skillRefs.set(installedItemKey({ kind: 'skill', ...ref }), ref);
  }
  for (const { marketplaceId, pluginName } of selections.pluginRefs) {
    const ref = { marketplaceId, pluginName };
    pluginRefs.set(installedItemKey({ kind: 'plugin', ...ref }), ref);
  }
  let accountConnections: AccountMcpConnection[] | null | undefined;
  const pins = (selections.mcpServerRefs ?? []).filter(
    (ref) =>
      !ref.owner && accountMcpPinnedServerKey(ref.serverId) !== undefined,
  );
  if (pins.length > 0) {
    accountConnections = await loadAccountMcpRefConnections();
  }
  const pinnedKeys = new Set(
    pins.flatMap((ref) => {
      const key = accountMcpPinnedServerKey(ref.serverId);
      return key ? [key] : [];
    }),
  );
  const sharedConnectionRefs = new Map<string, SharedConnectionRef>();
  for (const { serverId, configId, owner } of selections.mcpServerRefs ?? []) {
    if (owner?.type === 'organization') {
      sharedConnectionRefs.set(
        JSON.stringify([owner.organizationId, serverId, configId]),
        { serverId, configId, organizationId: owner.organizationId },
      );
      continue;
    }
    if (
      owner === undefined &&
      legacyAccountMcpConnectionId(serverId) === undefined &&
      pinnedKeys.has(serverId)
    )
      continue;
    const ref = { serverId, configId };
    mcpRefs.set(installedItemKey({ kind: 'mcp-config', ...ref }), ref);
  }

  const missingCollectionIds: string[] = [];
  const safeCollectionId = /^[a-f0-9-]+$/;
  for (const collectionId of selections.collectionIds) {
    if (disabled({ kind: 'collection', collectionId })) continue;
    if (!safeCollectionId.test(collectionId)) {
      warnings.push(`Invalid Collection id "${collectionId}", skipping.`);
      continue;
    }

    const collectionFile = await readCollectionConfig(collectionId);
    if (!collectionFile?.collection) {
      missingCollectionIds.push(collectionId);
      warnings.push(`Collection "${collectionId}" not found, skipping.`);
      continue;
    }

    for (const ref of collectionFile.collection.skills) {
      const key = installedItemKey({ kind: 'skill', ...ref });
      if (!skillRefs.has(key)) {
        skillRefs.set(key, ref);
      }
    }
    for (const ref of collectionFile.collection.plugins) {
      const key = installedItemKey({ kind: 'plugin', ...ref });
      if (!pluginRefs.has(key)) {
        pluginRefs.set(key, ref);
      }
    }
    for (const ref of collectionFile.collection.mcpServers ?? []) {
      const pinnedKey =
        accountMcpPinnedServerKey(ref.serverId) ??
        (legacyAccountMcpConnectionId(ref.serverId) !== undefined
          ? accountMcpConnectionForRef(ref, accountConnections ?? [])?.serverKey
          : ref.serverId);
      if (
        (!ref.owner && pinnedKey !== undefined && pinnedKeys.has(pinnedKey)) ||
        accountPickedOver(ref, selections.mcpServerRefs ?? [])
      )
        continue;
      if (ref.owner?.type === 'organization') {
        sharedConnectionRefs.set(
          JSON.stringify([
            ref.owner.organizationId,
            ref.serverId,
            ref.configId,
          ]),
          {
            serverId: ref.serverId,
            configId: ref.configId,
            organizationId: ref.owner.organizationId,
          },
        );
        continue;
      }
      const key = installedItemKey({ kind: 'mcp-config', ...ref });
      if (!mcpRefs.has(key)) {
        mcpRefs.set(key, ref);
      }
    }
  }

  for (const [key, ref] of Array.from(skillRefs)) {
    if (disabled({ kind: 'skill', ...ref })) skillRefs.delete(key);
  }
  for (const [key, ref] of Array.from(pluginRefs)) {
    if (disabled({ kind: 'plugin', ...ref })) pluginRefs.delete(key);
  }
  for (const [key, ref] of Array.from(mcpRefs)) {
    const accountOnly =
      legacyAccountMcpConnectionId(ref.serverId) !== undefined ||
      isCustomAccountMcpServerKey(ref.serverId);
    let enabled: boolean | undefined;
    if (!accountOnly) {
      try {
        const file = normalizeMcpServerFile(
          await safeReadJsonAsync<unknown>(getMcpServerFilePath(ref.serverId)),
          ref.serverId,
        );
        enabled = file.server.configs.find(
          (config) => config.id === ref.configId,
        )?.enabled;
      } catch {}
    }
    if (enabled === undefined && accountMcpConnectionsAvailable()) {
      accountConnections ??= await loadAccountMcpRefConnections();
      enabled = accountMcpConnectionForRef(
        ref,
        accountConnections ?? [],
        accountResolution,
      )?.enabled;
    }
    if (enabled === false) {
      mcpRefs.delete(key);
      const target = { kind: 'mcp-config', ...ref } as const;
      disabledRefs.set(installedItemKey(target), target);
    }
  }
  for (const ref of Array.from(skillRefs.values())) {
    if (isOrganizationSkillSourceId(ref.sourceId)) {
      if (!(await organizationSkillAllowed(projectId, ref))) {
        skillRefs.delete(installedItemKey({ kind: 'skill', ...ref }));
        warnings.push(
          `Skill "${ref.skillName}" isn't available in this project, skipping.`,
        );
      }
      continue;
    }
    await assertStoredSkillContext(
      `${ref.sourceId}/${ref.skillName}`,
      projectId,
    );
  }
  return {
    skillRefs: Array.from(skillRefs.values()),
    pluginRefs: Array.from(pluginRefs.values()),
    mcpServerRefs: Array.from(mcpRefs.values()),
    ...(sharedConnectionRefs.size > 0
      ? { sharedConnectionRefs: Array.from(sharedConnectionRefs.values()) }
      : {}),
    disabledRefs: Array.from(disabledRefs.values()),
    ...(unreadPluginNames.size > 0 && {
      unreadPluginNames: Array.from(unreadPluginNames),
    }),
    ...(missingCollectionIds.length > 0 && { missingCollectionIds }),
    warnings,
  };
}

async function skillTargetProject(
  projectId: string,
  worktreeId: string,
): Promise<string> {
  if (
    !skillResourceContextEnabled() ||
    projectId !== STANDALONE_CHAT_PROJECT_ID
  )
    return projectId;
  const { resolveCoworkWorkspaceId } =
    await import('../lib/cowork-migration-map');
  return resolveCoworkWorkspaceId(worktreeId);
}

export interface TurnCapabilitySources extends Pick<
  WorkerAgentTurnCapabilities,
  'mcpServerMarks' | 'skippedMcpServers'
> {
  skills: {
    name: string;
    description: string;
    sourceDir: string;
    plugin?: { marketplaceId: string; pluginName: string };
    from: TurnItemRef;
  }[];
  plugins: {
    marketplaceId: string;
    pluginName: string;
    path: string;
    provider: 'claude' | 'codex';
    mode: 'native' | 'compat';
    category: string;
    removeMcpServers?: true;
    from: TurnItemRef;
  }[];
  mcpServers?: Record<string, unknown>;
  mcpCapabilityIdentities?: Record<string, McpCapabilityIdentity[]>;
  unprepared: string[];
  gone?: GonePick[];
  unready?: UnreadyPick[];
  unpreparedPlugins?: string[];
}

export type TurnItemRef =
  | { kind: 'skill'; sourceId: string; skillName: string }
  | { kind: 'plugin'; marketplaceId: string; pluginName: string };

interface TurnPluginSource {
  readonly marketplaces: readonly MarketplaceInfo[];
  readonly compatDisabled: ReadonlySet<string>;
  readonly userMutationGeneration: number;
}

async function turnPluginSource(
  refs: readonly { marketplaceId: string; pluginName: string }[],
  preferences: PreferencesData,
): Promise<TurnPluginSource> {
  const needed = refs.filter((ref) => !isVisualizePlugin(ref));
  const catalog =
    needed.length > 0 ? await loadMarketplaces(undefined, needed) : undefined;
  return {
    marketplaces:
      catalog?.success && catalog.data ? catalog.data.marketplaces : [],
    compatDisabled: new Set(preferences.codexCompatDisabledPlugins ?? []),
    userMutationGeneration: getPluginUserMutationGeneration(),
  };
}

async function resolveTurnPlugin(
  ref: { marketplaceId: string; pluginName: string },
  provider: 'claude' | 'codex' | 'opencode',
  { marketplaces, compatDisabled, userMutationGeneration }: TurnPluginSource,
): Promise<PluginResolvedPath | 'other-agent' | null> {
  const codex = provider === 'codex';
  const marketplace = marketplaces.find(({ id }) => id === ref.marketplaceId);
  const info = marketplace?.plugins.find(
    ({ name }) => name.toLowerCase() === ref.pluginName.toLowerCase(),
  );
  const facets = marketplace && info && getPluginFacets(info, marketplace);
  const forOtherAgent =
    facets !== undefined &&
    !facets.codex &&
    (!facets.claude ||
      (codex &&
        compatDisabled.has(
          buildCodexCompatDisabledKey(ref.marketplaceId, ref.pluginName),
        )));
  if (forOtherAgent) return 'other-agent';
  const notes: string[] = [];
  return isVisualizePlugin(ref)
    ? resolveBundledVisualizePlugin(codex, notes)
    : resolvePluginSelection(
        ref.marketplaceId,
        ref.pluginName,
        marketplaces,
        notes,
        !codex,
        `${provider}-session`,
        compatDisabled,
        userMutationGeneration,
      );
}

export interface TurnPluginServers {
  readonly pluginName: string;
  readonly servers: readonly {
    readonly name: string;
    readonly digest: string;
  }[];
}

export async function describeTurnPlugins(
  refs: readonly { marketplaceId: string; pluginName: string }[],
  provider: 'claude' | 'codex',
  preferences: PreferencesData,
): Promise<(TurnPluginServers | 'other-agent' | null)[]> {
  const source = await turnPluginSource(refs, preferences);
  const found: (TurnPluginServers | 'other-agent' | null)[] = [];
  for (const ref of refs) {
    const plugin = await resolveTurnPlugin(ref, provider, source);
    if (plugin === null || plugin === 'other-agent') {
      found.push(plugin);
      continue;
    }
    const declared = readPluginMcpConfigObjects(
      plugin.pluginPath,
      loadPluginManifest(plugin.pluginPath, plugin.provider),
    );
    found.push({
      pluginName: plugin.pluginName,
      servers: Object.entries(declared)
        .filter(([, server]) => server.enabled !== false)
        .map(([name]) => ({
          name,
          digest: buildManagedMcpServerIdentityDigest({
            kind: 'plugin',
            identityParts: [plugin.marketplaceId, plugin.pluginName, name],
          }),
        })),
    });
  }
  return found;
}

export async function describeTurnServer(
  ref: { serverId: string; configId: string },
  shared: boolean,
): Promise<{ readonly name: string; readonly digests: readonly string[] }> {
  const connection =
    !shared && accountMcpConnectionsAvailable()
      ? accountMcpConnectionForRef(
          ref,
          (await loadAccountMcpRefConnections()) ?? [],
          'attended',
        )
      : undefined;
  const server = shared
    ? undefined
    : (await readStandaloneMcpServerFile(ref.serverId)).file?.server;
  const config = server?.configs.find(({ id }) => id === ref.configId);
  const named =
    server &&
    (config && normalizeManagedMcpServerLabel(config.name) !== 'default'
      ? `${server.definition.name} / ${config.name}`
      : server.definition.name);
  const identities = [
    [ref.serverId, ref.configId],
    ...(connection ? [[connection.serverKey, connection.configId]] : []),
  ];
  return {
    name: named ?? connection?.displayName ?? ref.serverId,
    digests: [
      ...new Set(
        identities.flatMap((identityParts) =>
          (['dynamic', 'proxy'] as const).map((kind) =>
            buildManagedMcpServerIdentityDigest({ kind, identityParts }),
          ),
        ),
      ),
    ],
  };
}

export interface TurnMcpRoutes {
  readonly cowork?: {
    readonly harness: 'cursor' | 'copilot' | 'opencode' | 'antigravity';
    readonly planMode: boolean;
  };
  readonly chatId: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly accountResolution: AccountMcpRefResolution;
  readonly sharedConnectionWrites?: Readonly<Record<string, readonly string[]>>;
  readonly proxy: McpHttpProxyServiceForResolver;
  readonly broker: McpStdioBrokerForResolver;
  isRoute(url: string): boolean;
}

const REMOVE_IN_PLUGINS = 'Remove it in Plugins.';
const DELETED_MCP_SERVER = 'A deleted MCP server';
const ACCOUNT_MCP_SERVER = 'An MCP server from your account';
const DELETED_MCP_SERVER_SELECTED = `${DELETED_MCP_SERVER} is still selected. ${REMOVE_IN_PLUGINS}`;

type PickOrigin = (key: string) => string | undefined;

type UnreadyPick = NonNullable<
  WorkerAgentTurnCapabilities['unreadyPicks']
>[number] & { readonly key?: string };

const NAMELESS: Readonly<Record<UnreadyPick['kind'], string>> = {
  skill: 'A skill',
  plugin: 'A plugin',
  'mcp-server': 'An MCP server',
};

const unreadyPick = (
  kind: UnreadyPick['kind'],
  name: string,
  reason: string,
  ref?: InstalledItemRef,
  mark?: string,
): UnreadyPick => ({
  kind,
  name:
    name.trim().slice(0, WORKER_AGENT_TURN_UNREADY_PICK_NAME_MAX) ||
    NAMELESS[kind],
  reason: reason.slice(0, WORKER_AGENT_TURN_CAPABILITY_REASON_MAX),
  ...(ref && { key: installedItemKey(ref) }),
  ...(mark !== undefined && { mark }),
});

const fromElsewhere = (isDefault: boolean, collection?: string): string =>
  isDefault
    ? 'from your defaults'
    : collection === undefined
      ? 'from a collection'
      : `from the collection "${collection}"`;

async function collectionOrigins(
  own: ChatTabPluginSelections,
): Promise<PickOrigin> {
  const names = new Map<string, string>();
  for (const id of own.collectionIds) {
    if (!/^[a-f0-9-]+$/.test(id)) continue;
    const collection = (await readCollectionConfig(id).catch(() => null))
      ?.collection;
    if (!collection?.name) continue;
    const keys = [
      ...collection.skills.map(({ skillName }) => `skill:${skillName}`),
      ...collection.plugins.map(({ pluginName }) => `plugin:${pluginName}`),
      ...(collection.mcpServers ?? []).map(
        ({ serverId, configId }) => `mcp:${serverId}/${configId}`,
      ),
    ];
    for (const key of keys)
      if (!names.has(key)) names.set(key, collection.name);
  }
  return (key) => names.get(key);
}

const accountServerName = (serverId: string): string | undefined => {
  const key = accountMcpPinnedServerKey(serverId);
  return key !== undefined && /^[a-z0-9][a-z0-9 _-]{0,63}$/i.test(key)
    ? key
    : undefined;
};

function asReason(warning: string, own: ChatTabPluginSelections): string {
  const name = /"(.*)"/s.exec(warning)?.[1];
  const aboutSkill = warning.startsWith('Skill ');
  const picked = aboutSkill
    ? own.skillRefs.some(({ skillName }) => skillName === name)
    : own.collectionIds.some((id) => id === name);
  if (picked)
    return aboutSkill
      ? `${warning.replace(/, skipping\.$/, '.')} ${REMOVE_IN_PLUGINS}`
      : `A deleted collection is still selected. ${REMOVE_IN_PLUGINS}`;
  return aboutSkill
    ? "A skill from your defaults or a collection isn't available in this project."
    : "A collection from your defaults wasn't found.";
}

async function chosenMcpServerLabel(
  ref: { serverId: string; configId: string },
  selections: ChatTabPluginSelections,
  own: ChatTabPluginSelections,
  origin: PickOrigin,
  account?: { readonly name?: string },
): Promise<string> {
  const isIn = ({ mcpServerRefs = [] }: ChatTabPluginSelections): boolean =>
    mcpServerRefs.some(
      ({ serverId, configId }) =>
        serverId === ref.serverId && configId === ref.configId,
    );
  const name =
    (await readStandaloneMcpServerFile(ref.serverId)).file?.server.definition
      .name ??
    (legacyAccountMcpConnectionId(ref.serverId) === undefined
      ? account?.name
      : undefined);
  if (!name) {
    if (legacyAccountMcpConnectionId(ref.serverId) === undefined)
      return account ? ACCOUNT_MCP_SERVER : DELETED_MCP_SERVER;
    const pinned = accountServerName(ref.serverId);
    return pinned && isIn(own)
      ? `The MCP server "${pinned}" from your account`
      : ACCOUNT_MCP_SERVER;
  }
  return isIn(own)
    ? `The MCP server "${name}"`
    : `An MCP server ${fromElsewhere(isIn(selections), origin(`mcp:${ref.serverId}/${ref.configId}`))}`;
}

const SHARED_MCP_SERVER = 'An MCP server shared by your organization';

const NAMES_SHOWN = 3;

function namedPicks(picks: readonly { readonly name: string }[]): string {
  const names = picks.map(({ name }) => name.trim()).filter(Boolean);
  if (names.length === 0)
    return "Some skills or plugins chosen for this chat aren't installed";
  const more = names.length - NAMES_SHOWN;
  const shown = names
    .slice(0, NAMES_SHOWN)
    .map((name) => `"${name}"`)
    .join(', ');
  return more > 0
    ? `${shown} and ${String(more)} more aren't installed`
    : `${shown} ${names.length === 1 ? "isn't" : "aren't"} installed`;
}

const unservedReason = (server: string): string =>
  `${server} can't be used in background turns yet.`;

async function unservedMcpServers(
  refs: EffectivePluginSelectionRefs,
  selections: ChatTabPluginSelections,
  own: ChatTabPluginSelections,
  origin: PickOrigin,
): Promise<{ unprepared: string[]; gone: GonePick[] }> {
  const servers = await Promise.all(
    refs.mcpServerRefs.map(async (ref) => {
      const label = await chosenMcpServerLabel(ref, selections, own, origin);
      const reason =
        label === DELETED_MCP_SERVER
          ? DELETED_MCP_SERVER_SELECTED
          : unservedReason(label);
      const saved = await readStandaloneMcpServerFile(ref.serverId);
      return { ref, reason, isGone: await isGoneMcpServer(ref, saved) };
    }),
  );
  return {
    unprepared: [
      ...servers.map(({ reason }) => reason),
      ...(refs.sharedConnectionRefs?.length
        ? [unservedReason(SHARED_MCP_SERVER)]
        : []),
    ],
    gone: servers
      .filter(({ isGone }) => isGone)
      .map(({ ref, reason }) => ({
        ref: { kind: 'mcp-config', ...ref },
        reason,
      })),
  };
}

function expandMcpVariables(
  value: string,
  environment: Readonly<Record<string, string | undefined>>,
): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (whole: string, name: string, fallback: string | undefined) =>
      environment[name] ?? fallback ?? whole,
  );
}

function stdioTurnServer(
  server: Record<string, unknown>,
  cwd: string,
  expand: (value: string) => string,
): Record<string, unknown> {
  return {
    ...server,
    ...(typeof server.command === 'string' && {
      command: expand(server.command),
    }),
    ...(Array.isArray(server.args) && {
      args: (readStringArray(server.args) ?? []).map(expand),
    }),
    ...(isStringRecord(server.env) && {
      env: Object.fromEntries(
        Object.entries(server.env).map(([key, value]) => [key, expand(value)]),
      ),
    }),
    cwd: typeof server.cwd === 'string' ? server.cwd : cwd,
  };
}

function copilotTurnServer(
  server: Record<string, unknown>,
  cwd: string,
  inherited: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const { command, url, env, headers } = server;
  const args = readStringArray(server.args);
  const stdio = server.type === 'stdio';
  return {
    ...server,
    ...fillCopilotMcpServer(
      {
        ...(typeof command === 'string' && { command }),
        ...(args && { args }),
        ...(isStringRecord(env) && { env }),
        ...(stdio && {
          cwd: typeof server.cwd === 'string' ? server.cwd : cwd,
        }),
        ...(typeof url === 'string' && { url }),
        ...(isStringRecord(headers) && { headers }),
      },
      inherited,
    ),
  };
}

function openCodeTurnServer(
  name: string,
  server: Record<string, unknown>,
  cwd: string,
): Record<string, unknown> {
  const [launch] = buildOpenCodeMcpServers({
    definitions: { [name]: server },
    cwd,
  });
  if (!launch || !('command' in launch)) return server;
  return {
    type: 'stdio',
    command: launch.command,
    args: launch.args,
    env: Object.fromEntries(launch.env.map(({ name, value }) => [name, value])),
    cwd: launch.cwd ?? cwd,
  };
}

async function serverEnvironment(
  target: { projectId: string; worktreeId: string },
  { chatId, cwd, cowork }: TurnMcpRoutes,
): Promise<Record<string, string>> {
  const { projectId, worktreeId } = target;
  let env = getEnhancedEnv({
    includeCanopySecrets: false,
    environment:
      cowork?.harness === 'antigravity'
        ? false
        : { runtime: 'agent', workspaceId: projectId },
  });
  if (cowork?.harness === 'cursor') {
    const owner =
      projectId === STANDALONE_CHAT_PROJECT_ID
        ? ((await import('../lib/resolve-worktree')).resolveWorktreeTargetIds(
            projectId,
            worktreeId,
          ) ?? target)
        : target;
    const profile = getCursorProfileDirectory(
      getWorktreeDataDir(owner.projectId, owner.worktreeId),
      createHash('sha256')
        .update(
          JSON.stringify([buildSessionKey(projectId, worktreeId, chatId), cwd]),
        )
        .digest('hex'),
    );
    env = cursorRuntimeEnvironment(
      getCursorRuntimeStateDir(),
      env,
      hostPlatformOperatingSystem(),
      { homeOverlay: path.join(profile, 'home') },
    );
  }
  if (cowork?.harness === 'copilot') env = copilotInheritedEnvironment(env);
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

async function routedTurnServer(
  name: string,
  server: Record<string, unknown>,
  routes: TurnMcpRoutes,
  proxyPort: number,
): Promise<Record<string, unknown>> {
  const { url, headers, ...rest } = server;
  if (typeof url !== 'string' || routes.isRoute(url)) return server;
  await withResolverTimeout(
    routes.proxy.ensureStarted(proxyPort),
    MCP_PROXY_OPERATION_TIMEOUT_MS,
    'Starting the local MCP proxy',
  );
  const routeId = await withResolverTimeout(
    routes.proxy.registerRoute({
      sessionId: routes.sessionId,
      serverId: name,
      configId: 'direct',
      displayName: name,
      upstreamUrl: url,
      headers: isStringRecord(headers) ? headers : {},
      oauthEnabled: false,
      oauthRequired: false,
    }),
    MCP_PROXY_OPERATION_TIMEOUT_MS,
    'Registering an MCP proxy route',
  );
  return { ...rest, url: routes.proxy.getProxyUrl(routeId) };
}

const serverMark = (parts: readonly unknown[]): string =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');

function recordServerMark(
  context: HttpMcpResolutionContext,
  identity: McpCapabilityIdentity,
  settings: readonly unknown[],
): void {
  context.serverMarks?.set(
    mcpCapabilityIdentityKey(identity),
    serverMark([
      identity,
      settings,
      context.selections.mcpHttpAuthPreferences,
      context.defaultHandler,
    ]),
  );
}

const marksOfServers = (
  identities: Readonly<Record<string, readonly McpCapabilityIdentity[]>>,
  { serverMarks }: HttpMcpResolutionContext,
): NonNullable<WorkerAgentTurnCapabilities['mcpServerMarks']> =>
  Object.entries(identities).flatMap(([name, [only, ...others]]) => {
    const mark =
      only && others.length === 0
        ? serverMarks?.get(mcpCapabilityIdentityKey(only))
        : undefined;
    return mark ? [{ name, mark }] : [];
  });

interface TurnMcpPlugin {
  readonly plugin: PluginResolvedPath;
  readonly label: string;
  readonly inherited?: true;
}

async function resolveTurnMcpServers(args: {
  refs: EffectivePluginSelectionRefs;
  plugins: readonly TurnMcpPlugin[];
  selections: ChatTabPluginSelections;
  own: ChatTabPluginSelections;
  origin: PickOrigin;
  target: { projectId: string; worktreeId: string };
  provider: 'claude' | 'codex' | 'opencode';
  preferences: PreferencesData;
  routes: TurnMcpRoutes;
  marksServers: boolean;
}): Promise<{
  servers: Record<string, unknown>;
  identities?: Record<string, McpCapabilityIdentity[]>;
  unprepared: string[];
  gone?: GonePick[];
  skippedMcpServers?: WorkerAgentTurnCapabilities['skippedMcpServers'];
  marks?: WorkerAgentTurnCapabilities['mcpServerMarks'];
  unready?: UnreadyPick[];
  stops?: true;
}> {
  const { refs, plugins, selections, own, origin, preferences, routes } = args;
  const codex = args.provider === 'codex';
  if (routes.cowork?.planMode) return { servers: {}, unprepared: [] };
  const harness = routes.cowork?.harness ?? args.provider;
  const openCode = harness === 'opencode';
  const proxyPort = preferences.mcpProxyPort;
  const unshown: string[] = [];
  const options: ResolvePluginsOptions = {
    purpose: `${harness}-session`,
    installExternalPlugins: false,
    expandPluginRoot: true,
    enableHttpMcpProxy: true,
    mcpHttpProxyService: routes.proxy,
    mcpStdioBroker: routes.broker,
    sessionId: routes.sessionId,
    cwd: routes.cwd,
    preferences,
    accountResolution: routes.accountResolution,
    ...(routes.sharedConnectionWrites && {
      sharedConnectionWrites: routes.sharedConnectionWrites,
    }),
  };
  const context = createHttpMcpContext(selections, preferences, options);
  if (args.marksServers) context.serverMarks = new Map();
  const unconnected = await unconnectedPinnedAccount(context).catch(
    (): UnconnectedAccount => ({}),
  );
  if (unconnected) {
    const name =
      unconnected.serverId === undefined
        ? undefined
        : accountServerName(unconnected.serverId);
    return {
      servers: {},
      stops: true,
      unprepared: [
        name === undefined
          ? "An account this chat's MCP servers use isn't connected. Connect it again, or turn the server off."
          : `The account for the MCP server "${name}" isn't connected. Connect it again, or turn the server off.`,
      ],
    };
  }
  const shared = await resolveSharedConnectionServers({
    refs: refs.sharedConnectionRefs ?? [],
    target: { ...args.target, chatId: routes.chatId },
    warnings: unshown,
    options,
    context,
    proxyPortPreference: proxyPort,
  });
  const found: Record<string, unknown> = {
    ...(await resolveStandaloneMcpServers(
      new Map(
        refs.mcpServerRefs.map((ref) => [
          `${ref.serverId}/${ref.configId}`,
          ref,
        ]),
      ),
      unshown,
      options,
      context,
      proxyPort,
    )),
    ...shared,
  };
  for (const { plugin } of plugins)
    Object.assign(
      found,
      (
        await resolvePluginMcpServers(
          plugin,
          unshown,
          options,
          context,
          proxyPort,
        )
      ).servers,
    );

  if (
    (openCode || routes.cowork) &&
    Object.values(found).some(
      (server) =>
        isRecord(server) && (server.type === 'stdio' || harness === 'copilot'),
    )
  )
    options.mcpStdioBaseEnv = await serverEnvironment(args.target, routes);
  const environment =
    codex || routes.cowork
      ? {}
      : getEnhancedEnv({ includeCanopySecrets: false });
  const expand = (value: string): string =>
    codex ? value : expandMcpVariables(value, environment);
  const { skippedMcpServers } = context;
  const ready: Record<string, unknown> = {};
  for (const [name, given] of Object.entries(found)) {
    if (!isRecord(given) || given.enabled === false) continue;
    let server = given;
    try {
      if (openCode) server = openCodeTurnServer(name, given, routes.cwd);
      else if (harness === 'copilot')
        server = copilotTurnServer(
          given,
          routes.cwd,
          options.mcpStdioBaseEnv ?? {},
        );
      else if (given.type === 'stdio' && typeof given.command === 'string') {
        if (harness === 'cursor') {
          const command = await resolveMcpExecutable(
            given.command.split(path.sep).join('/'),
            options.mcpStdioBaseEnv?.PATH,
            typeof given.cwd === 'string' ? given.cwd : routes.cwd,
            routes.cwd,
          );
          if (!command) {
            skippedMcpServers.push({
              name,
              reason: path.isAbsolute(given.command)
                ? 'absolute'
                : given.command.includes('/') ||
                    given.command.includes(path.sep)
                  ? 'relative'
                  : 'path',
            });
            continue;
          }
          server = { ...given, command, cwd: routes.cwd };
        } else if (harness === 'antigravity') {
          const bundled = getBundledBinaryMember(given.command);
          server = {
            ...given,
            command: bundled
              ? resolveBundledBinary(bundled).path
              : given.command,
            cwd: given.cwd ?? routes.cwd,
          };
        }
      }
    } catch {
      continue;
    }
    ready[name] =
      server.type === 'stdio'
        ? openCode || routes.cowork
          ? server
          : stdioTurnServer(server, routes.cwd, expand)
        : await routedTurnServer(name, server, routes, proxyPort).catch(
            () => undefined,
          );
  }
  const brokered = await brokerCodexStdioMcpServers(ready, options, unshown);
  const servers: Record<string, unknown> = codex
    ? buildCodexPluginMcpServers(brokered, unshown)
    : Object.fromEntries(
        Object.entries(brokered).filter(([, server]) => isRecord(server)),
      );

  const identities = mcpCapabilityIdentitiesByName(context, servers);
  const accountedFor = new Set(
    Object.values(identities).flat().map(mcpCapabilityIdentityKey),
  );
  for (const { name } of skippedMcpServers)
    for (const identity of context.capabilityIdentities[name] ?? [])
      accountedFor.add(mcpCapabilityIdentityKey(identity));
  const unprepared: string[] = [];
  const gone: GonePick[] = [];
  const unready: UnreadyPick[] = [];
  let stops = false;
  const notReady = (label: string, needsLogin = false): string => {
    const reason = needsLogin
      ? `${label} needs you to log in again. Log in again in MCP Servers, or turn it off.`
      : label === DELETED_MCP_SERVER
        ? DELETED_MCP_SERVER_SELECTED
        : `${label} isn't ready. Check its connection in MCP Servers, or turn it off.`;
    unprepared.push(reason);
    return reason;
  };
  for (const ref of refs.mcpServerRefs) {
    if (
      accountedFor.has(mcpCapabilityIdentityKey({ kind: 'standalone', ...ref }))
    )
      continue;
    const connections = accountMcpConnectionsAvailable()
      ? await loadSharedAccountMcpConnections(context)
      : [];
    const connection = accountMcpConnectionForRef(
      ref,
      connections ?? [],
      routes.accountResolution,
    );
    if (
      connection &&
      accountedFor.has(
        mcpCapabilityIdentityKey({
          kind: 'account',
          connectionId: connection.id,
          configId: connection.configId,
        }),
      )
    )
      continue;
    const login = expiredLogin(connection);
    const reason = notReady(
      await chosenMcpServerLabel(
        ref,
        selections,
        own,
        origin,
        connection
          ? { name: connection.displayName }
          : connections === null && !isDeviceMcpServerId(ref.serverId)
            ? {}
            : undefined,
      ),
      login !== undefined,
    );
    if (login) {
      stops = true;
      gone.push({ ref: { kind: 'mcp-config', ...ref }, reason, ...login });
      continue;
    }
    const saved = await readStandaloneMcpServerFile(ref.serverId);
    if (
      (saved.file || isDeviceMcpServerId(ref.serverId)) &&
      !context.unusableAccountServers.has(
        mcpCapabilityIdentityKey({ kind: 'standalone', ...ref }),
      )
    )
      unready.push(
        unreadyPick(
          'mcp-server',
          saved.file?.server.definition.name ?? '',
          reason,
          { kind: 'mcp-config', ...ref },
          context.serverMarks?.get(
            mcpCapabilityIdentityKey({ kind: 'standalone', ...ref }),
          ),
        ),
      );
    else stops = true;
    if (connection === undefined && (await isGoneMcpServer(ref, saved)))
      gone.push({ ref: { kind: 'mcp-config', ...ref }, reason });
  }
  if (
    Object.keys(shared).filter((name) => servers[name] !== undefined).length !==
    (refs.sharedConnectionRefs?.length ?? 0)
  )
    unready.push(
      unreadyPick('mcp-server', SHARED_MCP_SERVER, notReady(SHARED_MCP_SERVER)),
    );
  for (const { plugin, label, inherited } of plugins) {
    if (inherited && !routes.cowork) continue;
    const declared = readPluginMcpConfigObjects(
      plugin.pluginPath,
      loadPluginManifest(plugin.pluginPath, plugin.provider),
    );
    const missing = Object.entries(declared).flatMap(
      ([serverName, rawValue]) => {
        const key = mcpCapabilityIdentityKey({
          kind: 'plugin',
          marketplaceId: plugin.marketplaceId,
          pluginName: plugin.pluginName,
          serverName,
        });
        return rawValue.enabled !== false &&
          !accountedFor.has(key) &&
          (inherited || !context.unconnectedPluginServers.has(key))
          ? [{ serverName, key }]
          : [];
      },
    );
    if (missing.length > 0 && inherited) {
      logMainProcessWarn(
        'An inherited MCP server was unavailable and was skipped for this turn.',
      );
      continue;
    }
    if (missing.length === 0) continue;
    const reason = `${label} has an MCP server that isn't ready. Check it in MCP Servers, or turn the plugin off.`;
    unprepared.push(reason);
    if (missing.some(({ key }) => context.unusableAccountServers.has(key)))
      stops = true;
    else
      for (const { serverName, key } of missing)
        unready.push(
          unreadyPick(
            'mcp-server',
            serverName,
            reason,
            {
              kind: 'plugin',
              marketplaceId: plugin.marketplaceId,
              pluginName: plugin.pluginName,
            },
            context.serverMarks?.get(key),
          ),
        );
  }
  return {
    servers,
    identities,
    ...(args.marksServers && { marks: marksOfServers(identities, context) }),
    unprepared,
    ...(gone.length > 0 && { gone }),
    ...(unready.length > 0 && { unready }),
    ...(stops && { stops }),
    ...(skippedMcpServers.length > 0 && { skippedMcpServers }),
  };
}

function packageItemRef(
  packageDigest: string,
  resource: PipelinePackageCapabilityOverlay['resources'][number],
): InstalledItemRef {
  return (
    resource.installedItemRef ??
    (resource.kind === 'standalone_skill'
      ? {
          kind: 'skill',
          sourceId: resource.virtualSourceId,
          skillName: path.basename(resource.rootPath),
        }
      : {
          kind: 'plugin',
          marketplaceId: `pipeline-package:${packageDigest}`,
          pluginName: resource.resourceId,
        })
  );
}

const unreadInClaude = (plugin: string): string =>
  `${plugin} can't be used, because Claude's plugin settings on this computer can't be read. Fix settings.json or plugins/installed_plugins.json in your Claude folder, then try again.`;

const packagedPlugin = (name: string): string =>
  `The packaged plugin "${name}"`;

async function packageTurnItems(
  { packageDigest, resources }: PipelinePackageCapabilityOverlay,
  provider: 'claude' | 'codex' | 'opencode',
  preferences: PreferencesData,
  policyOptions: InstalledItemPolicyOptions | undefined,
  usedSkillNames: Map<string, number>,
): Promise<{
  skills: TurnCapabilitySources['skills'];
  plugins: PluginResolvedPath[];
  unprepared: string[];
}> {
  const policy = await readInstalledItemPolicy(preferences, policyOptions);
  const native = provider === 'codex' ? 'codex' : 'claude';
  const skills: TurnCapabilitySources['skills'] = [];
  const plugins: PluginResolvedPath[] = [];
  const unprepared: string[] = [];
  for (const resource of resources) {
    if (resource.provider !== native) continue;
    const isSkill = resource.kind === 'standalone_skill';
    if (policy.isUnreadInClaude(packageItemRef(packageDigest, resource))) {
      unprepared.push(unreadInClaude(packagedPlugin(resource.displayName)));
      continue;
    }
    if (
      !resource.installedItemRef &&
      policy.hasDisabledKind(isSkill ? 'skill' : 'plugin')
    )
      continue;
    if (policy.isDisabled(packageItemRef(packageDigest, resource))) continue;
    const { rootPath } = resource;
    if (!isSkill) {
      plugins.push({
        pluginPath: rootPath,
        pluginName: resource.resourceId,
        marketplaceId: `pipeline-package:${packageDigest}`,
        category: 'pipeline-package',
        provider: resource.provider,
        mode: 'native',
      });
      continue;
    }
    const skillMdPath = path.join(rootPath, 'SKILL.md');
    if (!(await fs.promises.stat(skillMdPath).catch(() => undefined))) {
      unprepared.push(
        `The packaged skill "${resource.displayName}" is missing on this computer. Install the automation's workflow again.`,
      );
      continue;
    }
    const skillName = path.basename(rootPath);
    skills.push({
      name: deduplicateName(skillName, usedSkillNames),
      description: readSkillDescription(skillMdPath),
      sourceDir: await fs.promises.realpath(rootPath),
      from: { kind: 'skill', sourceId: resource.virtualSourceId, skillName },
    });
  }
  return { skills, plugins, unprepared };
}

function withoutLeftOut(
  refs: EffectivePluginSelectionRefs,
  leaveOut: ReadonlySet<string>,
): EffectivePluginSelectionRefs {
  if (leaveOut.size === 0) return refs;
  return {
    ...refs,
    skillRefs: refs.skillRefs.filter(
      (ref) => !leaveOut.has(installedItemKey({ kind: 'skill', ...ref })),
    ),
    pluginRefs: refs.pluginRefs.filter(
      (ref) => !leaveOut.has(installedItemKey({ kind: 'plugin', ...ref })),
    ),
    mcpServerRefs: refs.mcpServerRefs.filter(
      (ref) => !leaveOut.has(installedItemKey({ kind: 'mcp-config', ...ref })),
    ),
  };
}

export async function resolveTurnCapabilitySources(
  rawSelections: ChatTabPluginSelections,
  target: { projectId: string; worktreeId: string },
  provider: 'claude' | 'codex' | 'opencode',
  ownSelections: ChatTabPluginSelections,
  suppliedPreferences?: PreferencesData,
  mcpRoutes?: TurnMcpRoutes,
  inheritedPluginRefs: readonly InheritedPluginRefOption[] = [],
  givenPolicy: InstalledItemPolicyOptions | undefined = codexPolicyForTurn(
    provider,
  ),
  packageOverlay?: PipelinePackageCapabilityOverlay,
  leaveOut: ReadonlySet<string> = new Set(),
  runsWithoutUnready = false,
): Promise<TurnCapabilitySources> {
  const policyOptions = { ...givenPolicy, forTurn: true };
  const served = mcpRoutes && { provider, routes: mcpRoutes };
  const preferences = suppliedPreferences ?? (await readPreferencesFile());
  const selections = normalizePluginSelections(rawSelections);
  const own = normalizePluginSelections(ownSelections);
  const skillLabel = (skillName: string): string => {
    const isIn = ({ skillRefs }: ChatTabPluginSelections): boolean =>
      skillRefs.some((ref) => ref.skillName === skillName);
    return isIn(own)
      ? `The skill "${skillName}"`
      : `A skill ${fromElsewhere(isIn(selections), origin(`skill:${skillName}`))}`;
  };
  const pluginLabel = (pluginName: string): string => {
    const isIn = ({ pluginRefs }: ChatTabPluginSelections): boolean =>
      pluginRefs.some((ref) => ref.pluginName === pluginName);
    return isIn(own)
      ? `The plugin "${pluginName}"`
      : `A plugin ${fromElsewhere(isIn(selections), origin(`plugin:${pluginName}`))}`;
  };
  const warnings: string[] = [];
  const refs = withoutLeftOut(
    await resolveEffectivePluginSelectionRefs(
      {
        ...selections,
        collectionIds: selections.collectionIds.filter(
          (collectionId) =>
            !leaveOut.has(
              installedItemKey({ kind: 'collection', collectionId }),
            ),
        ),
      },
      warnings,
      await skillTargetProject(target.projectId, target.worktreeId),
      preferences,
      undefined,
      policyOptions,
    ),
    leaveOut,
  );
  const gone: GonePick[] = (refs.missingCollectionIds ?? []).map(
    (collectionId) => ({
      ref: { kind: 'collection', collectionId },
      reason: asReason(
        `Collection "${collectionId}" not found, skipping.`,
        own,
      ),
    }),
  );
  const origin = await collectionOrigins(own);
  const isPicked = (pluginName: string): boolean =>
    own.pluginRefs.some((ref) => ref.pluginName === pluginName) ||
    origin(`plugin:${pluginName}`) !== undefined;
  const unprepared = [
    ...warnings.map((warning) => asReason(warning, own)),
    ...(refs.unreadPluginNames ?? [])
      .filter(isPicked)
      .map((pluginName) => unreadInClaude(pluginLabel(pluginName))),
  ];
  let stops = unprepared.length > 0;
  const unready: UnreadyPick[] = [];
  const { unresolvedCapabilities = [] } = selections;
  if (unresolvedCapabilities.length > 0) {
    const reason = `${namedPicks(own.unresolvedCapabilities ?? [])} on this computer. Install what is missing, or remove it in Plugins.`;
    unprepared.push(reason);
    for (const { kind, name } of unresolvedCapabilities)
      unready.push(
        unreadyPick(kind === 'mcp' ? 'mcp-server' : kind, name, reason),
      );
  }
  const unreadPlugins = new Set(refs.unreadPluginNames?.filter(isPicked));
  const unpreparedPlugins = selections.pluginRefs
    .filter(({ pluginName }) => unreadPlugins.has(pluginName))
    .map(pluginIdOf);
  if (!served) {
    const unserved = await unservedMcpServers(refs, selections, own, origin);
    stops ||= unserved.unprepared.length > 0;
    unprepared.push(...unserved.unprepared);
    gone.push(...unserved.gone);
  }
  const mcpPlugins: TurnMcpPlugin[] = [];
  const usedSkillNames = new Map<string, number>();
  const skills: TurnCapabilitySources['skills'] = [];
  for (const ref of refs.skillRefs) {
    const sourceDir = resolveSelectedSkillDirectory(ref, []);
    const skillMdPath = sourceDir && path.join(sourceDir, 'SKILL.md');
    if (
      !sourceDir ||
      !skillMdPath ||
      !(await fs.promises.stat(skillMdPath).catch(() => undefined))
    ) {
      const reason = `${skillLabel(ref.skillName)} isn't installed on this computer. Install it again, or remove it in Plugins.`;
      unprepared.push(reason);
      unready.push(
        unreadyPick('skill', ref.skillName, reason, { kind: 'skill', ...ref }),
      );
      if (sourceDir && (await isGoneSkill(ref)))
        gone.push({ ref: { kind: 'skill', ...ref }, reason });
      continue;
    }
    skills.push({
      name: deduplicateName(ref.skillName, usedSkillNames),
      description: readSkillDescription(skillMdPath),
      sourceDir,
      from: { kind: 'skill', sourceId: ref.sourceId, skillName: ref.skillName },
    });
  }

  const plugins: TurnCapabilitySources['plugins'] = [];
  const source = await turnPluginSource(refs.pluginRefs, preferences);
  for (const ref of refs.pluginRefs) {
    const plugin = await resolveTurnPlugin(ref, provider, source);
    if (plugin === 'other-agent') continue;
    const from = {
      kind: 'plugin' as const,
      marketplaceId: ref.marketplaceId,
      pluginName: ref.pluginName,
    };
    if (!plugin) {
      unpreparedPlugins.push(pluginIdOf(ref));
      const reason = `${pluginLabel(ref.pluginName)} isn't ready on this computer. Install it again, or turn it off.`;
      unprepared.push(reason);
      unready.push(
        unreadyPick('plugin', ref.pluginName, reason, {
          kind: 'plugin',
          ...ref,
        }),
      );
      if (await isGonePlugin(ref, source.marketplaces))
        gone.push({ ref: { kind: 'plugin', ...ref }, reason });
      continue;
    }
    const hasMcpServers = pluginDeclaresMcpServers(plugin);
    if (hasMcpServers) {
      if (!served) {
        unpreparedPlugins.push(pluginIdOf(ref));
        stops = true;
        unprepared.push(
          `${pluginLabel(ref.pluginName)} has its own MCP servers, which can't be used in background turns yet.`,
        );
        continue;
      }
      mcpPlugins.push({ plugin, label: pluginLabel(ref.pluginName) });
    }
    if (provider === 'claude' && plugin.provider === 'codex') {
      for (const {
        name,
        description,
        sourceDir,
      } of await convertedCodexPluginSkillsForClaude(
        [{ plugin, pluginName: ref.pluginName }],
        usedSkillNames,
        [],
      ))
        skills.push({
          name,
          description,
          sourceDir,
          plugin: {
            marketplaceId: ref.marketplaceId,
            pluginName: plugin.pluginName,
          },
          from,
        });
      continue;
    }
    plugins.push({
      marketplaceId: ref.marketplaceId,
      pluginName: plugin.pluginName,
      path: plugin.pluginPath,
      provider: plugin.provider,
      mode: plugin.mode,
      category: plugin.category,
      ...(hasMcpServers && { removeMcpServers: true as const }),
      from,
    });
  }
  const policy =
    inheritedPluginRefs.length > 0
      ? await readInstalledItemPolicy(preferences, policyOptions)
      : undefined;
  for (const ref of inheritedPluginsToResolve(refs, inheritedPluginRefs)) {
    const { marketplaceId, pluginName } = ref;
    if (policy?.isDisabled({ kind: 'plugin', marketplaceId, pluginName }))
      continue;
    const plugin = resolveInheritedPlugin(ref, [], []);
    if (!plugin) continue;
    const hasMcpServers = pluginDeclaresMcpServers(plugin);
    if (hasMcpServers) {
      const label = "A plugin turned on in Claude's settings";
      if (!served) {
        unpreparedPlugins.push(pluginIdOf(ref));
        stops = true;
        unprepared.push(
          `${label} has its own MCP servers, which can't be used in background turns yet.`,
        );
        continue;
      }
      mcpPlugins.push({ plugin, label, inherited: true });
    }
    plugins.push({
      marketplaceId,
      pluginName,
      path: plugin.pluginPath,
      provider: plugin.provider,
      mode: plugin.mode,
      category: plugin.category,
      ...(hasMcpServers && { removeMcpServers: true as const }),
      from: { kind: 'plugin', marketplaceId, pluginName },
    });
  }
  if (packageOverlay) {
    const brought = await packageTurnItems(
      packageOverlay,
      provider,
      preferences,
      policyOptions,
      usedSkillNames,
    );
    skills.push(...brought.skills);
    stops ||= brought.unprepared.length > 0;
    unprepared.push(...brought.unprepared);
    for (const plugin of brought.plugins) {
      const label = `The packaged plugin "${plugin.pluginName}"`;
      const hasMcpServers = pluginDeclaresMcpServers(plugin);
      if (hasMcpServers && !served) {
        unpreparedPlugins.push(pluginIdOf(plugin));
        stops = true;
        unprepared.push(
          `${label} has its own MCP servers, which can't be used in background turns yet.`,
        );
        continue;
      }
      if (hasMcpServers) mcpPlugins.push({ plugin, label });
      const { marketplaceId, pluginName } = plugin;
      plugins.push({
        marketplaceId,
        pluginName,
        path: plugin.pluginPath,
        provider: plugin.provider,
        mode: plugin.mode,
        category: plugin.category,
        ...(hasMcpServers && { removeMcpServers: true as const }),
        from: { kind: 'plugin', marketplaceId, pluginName },
      });
    }
  }
  const mcp =
    served && (unprepared.length === 0 || (runsWithoutUnready && !stops))
      ? await resolveTurnMcpServers({
          refs,
          plugins: mcpPlugins,
          selections,
          own,
          origin,
          target,
          preferences,
          marksServers: runsWithoutUnready,
          ...served,
        })
      : undefined;
  stops ||= mcp?.stops === true;
  unready.push(...(mcp?.unready ?? []));
  unprepared.push(...(mcp?.unprepared ?? []));
  gone.push(...(mcp?.gone ?? []));
  return {
    skills,
    plugins,
    ...(mcp && { mcpServers: mcp.servers }),
    ...(mcp?.identities && { mcpCapabilityIdentities: mcp.identities }),
    ...(mcp?.marks?.length && { mcpServerMarks: mcp.marks }),
    ...(mcp?.skippedMcpServers && { skippedMcpServers: mcp.skippedMcpServers }),
    ...(runsWithoutUnready && unready.length > 0 && !stops && { unready }),
    unprepared: Array.from(new Set(unprepared)),
    ...(gone.length > 0 && { gone }),
    ...(unpreparedPlugins.length > 0 && { unpreparedPlugins }),
  };
}

export async function resolvePlugins(
  rawSelections: ChatTabPluginSelections & {
    [IMPLICIT_VISUALIZE_ONLY]?: boolean;
  },
  projectId: string,
  worktreeId: string,
  chatId: string,
  options?: ResolvePluginsOptions,
): Promise<ResolvedPlugins> {
  const resolutionStartedAt = Date.now();
  let stageStartedAt = resolutionStartedAt;
  let selectionMs = 0;
  let mcpMs = 0;
  let materializationMs = 0;
  let publishMs = 0;
  const purpose = options?.purpose ?? 'claude-session';
  const codexPurpose = isCodexPluginResolutionPurpose(purpose);
  const hasPrecomputedClaudeModContext =
    options !== undefined &&
    Object.prototype.hasOwnProperty.call(options, 'claudeModAdmissionContext');
  let claudeModAdmissionContext: ClaudeModAdmissionContext | undefined;
  if (hasPrecomputedClaudeModContext) {
    claudeModAdmissionContext = options?.claudeModAdmissionContext;
  } else if (purpose === 'claude-session') {
    claudeModAdmissionContext = await resolveClaudeModAdmissionContext({
      cwd: options?.cwd ?? process.cwd(),
      settingSources: options?.settingSources,
    });
  }
  let claudeModAdmission: ResolvedPlugins['claudeModAdmission'];
  let claudeModAdmissionDecision: ClaudeModAdmissionDecision | undefined;
  let selectedClaudeModInputs: ClaudeModPluginInput[] = [];
  const warnings: string[] = [];
  const cursorNotices: string[] = [];
  const sdkPlugins: SdkPluginConfig[] = [];
  let skillPluginDir: string | null = null;
  let selectedCapabilityRoots: CodexSelectedCapabilityRoot[] = [];
  const preferences = options?.preferences ?? (await readPreferencesFile());
  const selections = normalizePluginSelections(rawSelections);
  const codexCompatDisabledKeys = new Set<string>(
    preferences.codexCompatDisabledPlugins ?? [],
  );
  const httpMcpContext = createHttpMcpContext(selections, preferences, options);
  await requireUsablePinnedAccounts(httpMcpContext);
  const skillTargetProjectId = await skillTargetProject(projectId, worktreeId);
  const policyOptions = options?.pluginDefaults
    ? claudeSessionCodexPolicy(
        projectId,
        { ...options.pluginDefaults, selections },
        options.packageOverlay !== undefined,
      )
    : undefined;
  const optionalGuideOnly =
    rawSelections[IMPLICIT_VISUALIZE_ONLY] &&
    !options?.packageOverlay &&
    !options?.inheritedPluginRefs?.length &&
    !options?.inheritedCursorCapabilities?.skills.length &&
    !options?.inheritedCursorCapabilities?.commands.length;
  const effectiveRefs = await resolveEffectivePluginSelectionRefs(
    selections,
    warnings,
    skillTargetProjectId,
    preferences,
    options?.accountResolution,
    policyOptions,
  ).catch((error: unknown): EffectivePluginSelectionRefs => {
    if (!optionalGuideOnly) throw error;
    warnings.push(
      'Skipped Visualize because plugin settings could not be verified.',
    );
    return {
      disabledRefs: [],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: [],
      warnings,
    };
  });
  const policy =
    options?.packageOverlay || options?.inheritedPluginRefs?.length
      ? await readInstalledItemPolicy(preferences, policyOptions)
      : undefined;
  const disabledRefs = new Map(
    (effectiveRefs.disabledRefs ?? []).map((ref) => [
      installedItemKey(ref),
      ref,
    ]),
  );
  const packageResources = (options?.packageOverlay?.resources ?? []).filter(
    (resource) => {
      if (!policy) return false;
      const digest = options?.packageOverlay?.packageDigest ?? '';
      if (policy.isUnreadInClaude(packageItemRef(digest, resource)))
        throw new ChatPluginsUncheckedError([
          unreadInClaude(packagedPlugin(resource.displayName)),
        ]);
      const kind = resource.kind === 'standalone_skill' ? 'skill' : 'plugin';
      if (!resource.installedItemRef && policy.hasDisabledKind(kind)) {
        const warning = `Pinned ${kind} resources without an original installed identity cannot be checked against Disabled items. Re-export the package before executing it.`;
        if (!warnings.includes(warning)) warnings.push(warning);
        return false;
      }
      const ref =
        resource.installedItemRef ??
        (resource.kind === 'standalone_skill'
          ? ({
              kind: 'skill',
              sourceId: resource.virtualSourceId,
              skillName: path.basename(resource.rootPath),
            } as const)
          : ({
              kind: 'plugin',
              marketplaceId: `pipeline-package:${options?.packageOverlay?.packageDigest ?? ''}`,
              pluginName: resource.resourceId,
            } as const));
      if (!policy.isDisabled(ref)) return true;
      const canonical = policy.canonical(ref);
      disabledRefs.set(installedItemKey(canonical), canonical);
      return false;
    },
  );
  const inheritedRefs = inheritedPluginsToResolve(
    effectiveRefs,
    options?.inheritedPluginRefs?.filter((ref) => {
      if (!policy) return false;
      const item: InstalledItemRef = {
        kind: 'plugin',
        marketplaceId: ref.marketplaceId,
        pluginName: ref.pluginName,
      };
      if (!policy.isDisabled(item)) return true;
      const canonical = policy.canonical(item);
      disabledRefs.set(installedItemKey(canonical), canonical);
      return false;
    }),
  );
  for (const ref of Array.from(disabledRefs.values()))
    warnings.push(
      `Installed item ${installedItemKey(ref)} is Disabled and was not loaded.`,
    );

  const resolvedPlugins: PluginResolvedPath[] = packageResources.flatMap(
    (resource) => {
      if (
        resource.kind === 'standalone_skill' ||
        resource.provider !== (codexPurpose ? 'codex' : 'claude')
      ) {
        return [];
      }
      if (!codexPurpose) {
        sdkPlugins.push({ type: 'local', path: resource.rootPath });
      }
      return [
        {
          pluginPath: resource.rootPath,
          pluginName: resource.resourceId,
          marketplaceId: `pipeline-package:${options?.packageOverlay?.packageDigest ?? ''}`,
          category: 'pipeline-package',
          provider: resource.provider,
          mode: 'native',
        },
      ];
    },
  );
  let marketplaces: MarketplaceInfo[] = [];
  const projectionSources = new Map<string, string>();
  let registeredLookupDir: string | undefined;
  const registeredPluginId = (catalogPluginId: string): string => {
    registeredLookupDir ??=
      claudeModAdmissionContext?.claudeConfigDir ??
      resolveClaudeModConfigDirectory({
        environment: { runtime: 'agent', workspaceId: projectId },
        cwd: options?.cwd ?? process.cwd(),
      });
    return registeredClaudePluginId(
      catalogPluginId,
      marketplaces,
      registeredLookupDir,
    );
  };
  const codexPluginSelections: {
    plugin: PluginResolvedPath;
    pluginName: string;
  }[] = [];
  if (effectiveRefs.pluginRefs.length > 0) {
    const userMutationGeneration = getPluginUserMutationGeneration();
    const needsCatalog = effectiveRefs.pluginRefs.some(
      (ref) => !isVisualizePlugin(ref),
    );
    const cacheResult = needsCatalog ? await loadMarketplaces() : undefined;
    marketplaces =
      cacheResult?.success && cacheResult.data
        ? cacheResult.data.marketplaces
        : [];

    for (const ref of effectiveRefs.pluginRefs) {
      const resolvedPlugin = isVisualizePlugin(ref)
        ? await resolveBundledVisualizePlugin(codexPurpose, warnings)
        : await resolvePluginSelection(
            ref.marketplaceId,
            ref.pluginName,
            marketplaces,
            warnings,
            options?.installExternalPlugins === true,
            purpose,
            codexCompatDisabledKeys,
            userMutationGeneration,
          );
      if (!resolvedPlugin) {
        continue;
      }

      resolvedPlugins.push(resolvedPlugin);
      if (
        !isCodexPluginResolutionPurpose(purpose) &&
        resolvedPlugin.provider === 'claude'
      ) {
        sdkPlugins.push({ type: 'local', path: resolvedPlugin.pluginPath });
      } else if (!isCodexPluginResolutionPurpose(purpose)) {
        codexPluginSelections.push({
          plugin: resolvedPlugin,
          pluginName: ref.pluginName,
        });
      }
    }
  }
  for (const ref of inheritedRefs) {
    const resolvedPlugin = resolveInheritedPlugin(ref, warnings, cursorNotices);
    if (!resolvedPlugin) continue;
    resolvedPlugins.push(resolvedPlugin);
    if (!isCodexPluginResolutionPurpose(purpose)) {
      sdkPlugins.push({ type: 'local', path: resolvedPlugin.pluginPath });
    }
  }

  const explicitSkills: PluginResolvedSkill[] = packageResources.flatMap(
    (resource) => {
      const skillMdPath = path.join(resource.rootPath, 'SKILL.md');
      return resource.kind === 'standalone_skill' &&
        resource.provider === (codexPurpose ? 'codex' : 'claude') &&
        fs.existsSync(skillMdPath)
        ? [
            {
              name: path.basename(resource.rootPath),
              description: readSkillDescription(skillMdPath),
              sourceDir: resource.rootPath,
              skillMdPath,
            },
          ]
        : [];
    },
  );
  const usedSkillNames = new Map<string, number>();
  const cursorStandaloneSkills: {
    ref: { sourceId: string; skillName: string };
    sourceDir: string;
    description: string;
    userInvocable: boolean;
  }[] = (
    purpose === 'cursor-session' ||
    purpose === 'copilot-session' ||
    purpose === 'opencode-session' ||
    purpose === 'antigravity-session'
      ? packageResources
      : []
  ).flatMap((resource) => {
    const skillMdPath = path.join(resource.rootPath, 'SKILL.md');
    return resource.kind === 'standalone_skill' &&
      resource.provider === 'claude' &&
      fs.existsSync(skillMdPath)
      ? [
          {
            ref: {
              sourceId: resource.virtualSourceId,
              skillName: path.basename(resource.rootPath),
            },
            sourceDir: fs.realpathSync(resource.rootPath),
            ...readSkillMetadata(skillMdPath),
          },
        ]
      : [];
  });
  for (const ref of effectiveRefs.skillRefs) {
    const sourceSkillDir = resolveSelectedSkillDirectory(ref, warnings);
    if (!sourceSkillDir) continue;
    const skillMdPath = path.join(sourceSkillDir, 'SKILL.md');

    if (!fs.existsSync(skillMdPath)) {
      warnings.push(
        `Skill "${ref.skillName}" (source: ${ref.sourceId}) not found, skipping.`,
      );
      continue;
    }

    if (
      purpose === 'cursor-session' ||
      purpose === 'copilot-session' ||
      purpose === 'opencode-session' ||
      purpose === 'antigravity-session'
    ) {
      const cursorWarnings: string[] = [];
      const canonicalDir = cursorSkillSourceDir(ref, cursorWarnings);
      warnings.push(...cursorWarnings);
      cursorNotices.push(...cursorWarnings);
      if (!canonicalDir) continue;
      cursorStandaloneSkills.push({
        ref,
        sourceDir: canonicalDir,
        ...readSkillMetadata(skillMdPath),
      });
      continue;
    }

    explicitSkills.push({
      name: deduplicateName(ref.skillName, usedSkillNames),
      description: readSkillDescription(skillMdPath),
      sourceDir: sourceSkillDir,
      skillMdPath,
    });
  }

  if (purpose === 'claude-session') {
    explicitSkills.push(
      ...(await convertedCodexPluginSkillsForClaude(
        codexPluginSelections,
        usedSkillNames,
        warnings,
      )),
    );
  }

  if (purpose === 'claude-session' && explicitSkills.length > 0) {
    const pluginDir = await buildClaudeSkillPluginDir(
      { projectId, worktreeId, chatId },
      explicitSkills,
      warnings,
    );
    if (pluginDir) {
      skillPluginDir = pluginDir;
      sdkPlugins.push({ type: 'local', path: pluginDir });
    }
  }

  if (purpose === 'claude-session' && claudeModAdmissionContext) {
    selectedClaudeModInputs = sdkPlugins.map((plugin, index) =>
      claudeModPluginIdentity(
        plugin.path,
        index,
        resolvedPlugins,
        registeredPluginId,
      ),
    );
    const decision = evaluateClaudeModAdmission({
      ...claudeModAdmissionContext,
      selectedPlugins: selectedClaudeModInputs,
    });
    claudeModAdmissionDecision = decision;
    claudeModAdmission = {
      ...(decision.settings ? { settings: decision.settings } : {}),
      skippedMods: decision.skippedMods,
    };
  }

  selectionMs = Date.now() - stageStartedAt;
  stageStartedAt = Date.now();
  const rawStandaloneMcpServers = options?.skipMcpServers
    ? {}
    : await resolveStandaloneMcpServers(
        new Map(
          effectiveRefs.mcpServerRefs.map((ref) => [
            `${ref.serverId}/${ref.configId}`,
            ref,
          ]),
        ),
        warnings,
        options,
        httpMcpContext,
        preferences.mcpProxyPort,
      );
  const standaloneMcpServers = codexPurpose
    ? await brokerCodexStdioMcpServers(
        rawStandaloneMcpServers,
        options,
        warnings,
      )
    : rawStandaloneMcpServers;
  const sharedConnectionServers = options?.skipMcpServers
    ? {}
    : await resolveSharedConnectionServers({
        refs: effectiveRefs.sharedConnectionRefs ?? [],
        target: { projectId, worktreeId, chatId },
        warnings,
        options,
        context: httpMcpContext,
        proxyPortPreference: preferences.mcpProxyPort,
      });
  const mcpServers: Record<string, unknown> = {
    ...standaloneMcpServers,
    ...sharedConnectionServers,
  };
  const inheritedPluginBindings: InheritedPluginBinding[] = [];
  const resolvedPluginMcpServers: Record<string, unknown> = {};
  const pluginsWithMcpServers = new Set<string>();
  const codexPluginsWithMcpServers = new Set<string>();
  const cursorPluginsWithMcpServers = new Set<string>();

  for (const plugin of resolvedPlugins) {
    const pluginMcpResolution: PluginMcpResolutionResult =
      options?.skipMcpServers
        ? {
            servers: {},
            hasMcpServers: pluginDeclaresMcpServers(plugin),
          }
        : await resolvePluginMcpServers(
            plugin,
            warnings,
            options,
            httpMcpContext,
            preferences.mcpProxyPort,
            inheritedRefs.some(
              (ref) =>
                ref.marketplaceId === plugin.marketplaceId &&
                ref.pluginName === plugin.pluginName,
            ),
          );
    if (
      purpose === 'claude-session' &&
      plugin.provider === 'codex' &&
      !pluginMcpResolution.hasMcpServers
    ) {
      warnings.push(
        `Codex-native plugin "${plugin.pluginName}" in marketplace "${plugin.marketplaceId}" does not declare MCP servers and cannot be used in a Claude session.`,
      );
    }
    if (pluginMcpResolution.hasMcpServers) {
      cursorPluginsWithMcpServers.add(plugin.pluginPath);
    }
    if (
      plugin.provider === 'claude' &&
      (pluginMcpResolution.hasMcpServers ||
        (purpose === 'claude-session' &&
          (await pluginMayTurnServerOff(plugin.pluginPath))))
    ) {
      pluginsWithMcpServers.add(plugin.pluginPath);
    }
    if (codexPurpose && pluginMcpResolution.hasMcpServers) {
      codexPluginsWithMcpServers.add(plugin.pluginPath);
    }
    if (pluginMcpResolution.retained)
      inheritedPluginBindings.push(pluginMcpResolution.retained);
    const pluginServers = codexPurpose
      ? await brokerCodexStdioMcpServers(
          pluginMcpResolution.servers,
          options,
          warnings,
        )
      : pluginMcpResolution.servers;
    for (const [serverName, server] of Object.entries(pluginServers)) {
      mcpServers[serverName] = server;
      resolvedPluginMcpServers[serverName] = server;
    }
  }
  let codexMcpServers: CodexConfig = {};
  const cursorCapabilities =
    purpose === 'cursor-session' ||
    purpose === 'copilot-session' ||
    purpose === 'opencode-session' ||
    purpose === 'antigravity-session'
      ? buildCursorCapabilityProjection(
          cursorStandaloneSkills,
          resolvedPlugins,
          cursorPluginsWithMcpServers,
          cursorNotices,
          warnings,
          options?.inheritedCursorCapabilities,
          purpose === 'opencode-session'
            ? new Set(
                resolvedPlugins
                  .filter(
                    (plugin) =>
                      plugin.provider === 'claude' &&
                      resolveHooks(
                        plugin.pluginPath,
                        loadPluginManifest(plugin.pluginPath, plugin.provider),
                      ).some(opencodeSupportsCommandHook),
                  )
                  .map((plugin) => plugin.pluginPath),
              )
            : undefined,
        )
      : emptyCursorCapabilityProjection();

  if (purpose === 'claude-session' && claudeModAdmissionContext?.enabled) {
    const selectedByPath = new Map(
      selectedClaudeModInputs.flatMap((plugin) =>
        plugin.installPath ? [[plugin.installPath, plugin] as const] : [],
      ),
    );
    const stripKeys = new Set(
      (claudeModAdmissionDecision?.stripSelectedPlugins ?? []).map(
        claudeModPluginKey,
      ),
    );
    const mcpPaths = new Set(
      Array.from(pluginsWithMcpServers, (pluginPath) =>
        path.resolve(pluginPath),
      ),
    );
    const chatScope = { projectId, worktreeId, chatId };
    const failedPaths = new Set<string>();
    for (const sdkPlugin of sdkPlugins) {
      const sourcePath = path.resolve(sdkPlugin.path);
      const selected = selectedByPath.get(sourcePath);
      const removeModules =
        selected !== undefined && stripKeys.has(claudeModPluginKey(selected));
      const removeMcpServers = mcpPaths.has(sourcePath);
      if (!removeModules && !removeMcpServers) continue;
      const mcpOnlySource = removeModules
        ? undefined
        : resolvedPlugins.find(
            (plugin) => path.resolve(plugin.pluginPath) === sourcePath,
          );
      const withoutServers =
        mcpOnlySource &&
        (await projectChatPluginWithoutMcpServers(
          chatScope,
          mcpOnlySource,
          warnings,
        ));
      const projection = mcpOnlySource
        ? withoutServers === undefined
          ? { ok: false as const, error: undefined }
          : { ok: true as const, path: withoutServers }
        : await projectChatPluginForLaunch(
            chatScope,
            {
              kind: 'launch',
              sourcePluginPath: sourcePath,
              removeModules,
              removeMcpServers,
            },
            warnings,
          );
      if (projection.ok) {
        projectionSources.set(projection.path, sourcePath);
        sdkPlugin.path = projection.path;
        continue;
      }
      if (projection.error !== undefined) {
        reportPluginLaunchFailure(projection.error, 'plugin.claude_projection');
      }

      failedPaths.add(sourcePath);
      const pluginId = selected?.pluginId ?? 'unknown@inline';
      warnings.push(
        `Claude plugin projection failed for selected plugin "${pluginId}"; it was omitted from this launch.`,
      );
      if (removeModules && selected) {
        const skippedMods = [...(claudeModAdmission?.skippedMods ?? [])];
        const sourceSkipped = skippedMods.find(
          (entry) =>
            entry.pluginId === selected.pluginId && entry.source === 'selected',
        );
        addSkippedClaudeMod(skippedMods, {
          pluginId: selected.pluginId,
          source: 'selected',
          contentDigest: sourceSkipped?.contentDigest ?? null,
          reason: 'projection-failed',
        });
        claudeModAdmission = {
          ...(claudeModAdmission?.settings
            ? { settings: claudeModAdmission.settings }
            : {}),
          skippedMods,
        };
      }
    }
    for (let index = sdkPlugins.length - 1; index >= 0; index--) {
      const plugin = sdkPlugins[index];
      if (plugin && failedPaths.has(path.resolve(plugin.path))) {
        sdkPlugins.splice(index, 1);
      }
    }
  } else if (purpose === 'claude-session' && pluginsWithMcpServers.size > 0) {
    const chatScope = { projectId, worktreeId, chatId };
    for (const plugin of resolvedPlugins) {
      if (!pluginsWithMcpServers.has(plugin.pluginPath)) {
        continue;
      }
      const projectedPath = await projectChatPluginWithoutMcpServers(
        chatScope,
        plugin,
        warnings,
      );
      if (projectedPath === undefined) {
        warnings.push(
          `Claude plugin projection failed for selected plugin "${plugin.marketplaceId}/${plugin.pluginName}"; it was omitted from this launch.`,
        );
        for (let index = sdkPlugins.length - 1; index >= 0; index--)
          if (sdkPlugins[index]?.path === plugin.pluginPath)
            sdkPlugins.splice(index, 1);
        continue;
      }
      for (const sdkPlugin of sdkPlugins) {
        if (sdkPlugin.path === plugin.pluginPath) {
          projectionSources.set(projectedPath, plugin.pluginPath);
          sdkPlugin.path = projectedPath;
        }
      }
    }
  }

  mcpMs = Date.now() - stageStartedAt;
  if (codexPurpose && purpose !== 'delegation-codex-mcp') {
    stageStartedAt = Date.now();
    let nativeProjectionRoot: string | null = null;
    try {
      nativeProjectionRoot = await fs.promises.mkdtemp(
        path.join(getDataDir(), 'codex-capability-build-'),
      );
      const materialized = await materializeCodexPluginsOffMain({
        nativeProjectionRoot,
        plugins: resolvedPlugins.map((plugin) => ({
          ...plugin,
          removeMcpServers: codexPluginsWithMcpServers.has(plugin.pluginPath),
        })),
        skills: explicitSkills,
      });
      materializationMs = Date.now() - stageStartedAt;
      warnings.push(...materialized.warnings);

      const uniqueSelectedPlugins = uniqueCodexCapabilityPlugins(
        materialized.selectedPlugins,
        warnings,
      );
      selectedCapabilityRoots = uniqueSelectedPlugins.map((plugin) =>
        createLocalCapabilityRoot(plugin.cacheDir),
      );
      stageStartedAt = Date.now();
      try {
        selectedCapabilityRoots = (
          await getDesktopCodexCapabilityStore().publishSelectedRoots(
            selectedCapabilityRoots,
          )
        ).roots;
      } catch (error) {
        selectedCapabilityRoots = [];
        warnings.push(
          `Codex plugin capabilities could not be published and were skipped: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      } finally {
        publishMs = Date.now() - stageStartedAt;
      }
    } catch (error) {
      selectedCapabilityRoots = [];
      materializationMs = Date.now() - stageStartedAt;
      warnings.push(
        `Codex plugin capabilities could not be materialized and were skipped: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      if (nativeProjectionRoot) {
        try {
          // eslint-disable-next-line admitted-writers/no-unadmitted-write -- removes this call's mkdtemp <data>/codex-capability-build-* directory, never mcp-servers/server-*.json; remove when MCP server files are read through an admitted MCP module.
          await fs.promises.rm(nativeProjectionRoot, {
            recursive: true,
            force: true,
          });
        } catch (error) {
          warnings.push(
            `Temporary Codex capability files could not be removed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
  }

  if (codexPurpose) {
    codexMcpServers = buildCodexPluginMcpServers(
      {
        ...standaloneMcpServers,
        ...sharedConnectionServers,
        ...resolvedPluginMcpServers,
      },
      warnings,
    );
  }
  const validatedSdkPlugins = sdkPlugins.filter((plugin) => {
    if (fs.existsSync(plugin.path)) {
      return true;
    }

    warnings.push(`${MISSING_PLUGIN_PATH_WARNING_PREFIX} ${plugin.path}`);
    return false;
  });

  return {
    ...(claudeModAdmission ? { claudeModAdmission } : {}),
    inheritedPluginBindings,
    sdkPlugins: validatedSdkPlugins,
    ...(codexPurpose
      ? {}
      : {
          identifiedSdkPlugins: validatedSdkPlugins.map((plugin, index) => {
            const sourcePath = projectionSources.get(plugin.path);
            return {
              ...plugin,
              pluginId: claudeModPluginIdentity(
                sourcePath ?? plugin.path,
                index,
                resolvedPlugins,
                registeredPluginId,
              ).pluginId,
              ...(sourcePath ? { sourcePath } : {}),
            };
          }),
        }),
    skillPluginDir,
    selectedCapabilityRoots,
    codexMcpServers,
    mcpServers,
    mcpServerBindings: mcpServerBindingsByName(httpMcpContext),
    mcpCapabilityIdentities: mcpCapabilityIdentitiesByName(
      httpMcpContext,
      mcpServers,
    ),
    warnings,
    cursorNotices,
    cursorCapabilities,
    timings: {
      selectionMs,
      mcpMs,
      materializationMs,
      publishMs,
      totalMs: Date.now() - resolutionStartedAt,
    },
  };
}

const itemHarnessInstallRecords = createPendingAwareHarnessInstallReader();

async function convertedCodexPluginSkillsForClaude(
  codexPlugins: readonly {
    plugin: PluginResolvedPath;
    pluginName: string;
  }[],
  usedSkillNames: Map<string, number>,
  warnings: string[],
): Promise<PluginResolvedSkill[]> {
  if (codexPlugins.length === 0) return [];
  const records = await itemHarnessInstallRecords
    .read()
    .catch((): Record<string, never> => ({}));
  return codexPlugins.flatMap(({ plugin, pluginName }) => {
    const record =
      records[
        harnessInstallItemKey({
          kind: 'plugin',
          marketplaceId: plugin.marketplaceId,
          pluginName,
        })
      ];
    if (!itemInstalledFor(record, 'claude')) return [];
    return discoverPluginSkills(
      plugin.pluginPath,
      loadPluginManifest(plugin.pluginPath, 'codex'),
      warnings,
    ).map((skill) => ({
      name: deduplicateName(skill.name, usedSkillNames),
      description: skill.description,
      sourceDir: skill.sourceDir,
      skillMdPath: skill.skillMdPath,
    }));
  });
}

const CHAT_PLUGIN_SERVICE_UNAVAILABLE =
  "The app's background service couldn't prepare this chat's plugin folder";

async function buildClaudeSkillPluginDir(
  scope: { projectId: string; worktreeId: string; chatId: string },
  skills: readonly PluginResolvedSkill[],
  warnings: string[],
): Promise<string | null> {
  try {
    const result = await materializeChatSkillPluginDir(
      scope,
      skills.map((skill) => ({ name: skill.name, sourceDir: skill.sourceDir })),
    );
    warnings.push(...result.warnings);
    return result.pluginDir;
  } catch {
    warnings.push(
      `${CHAT_PLUGIN_SERVICE_UNAVAILABLE}; selected skills were left out of this launch.`,
    );
    return null;
  }
}

async function projectChatPluginWithoutMcpServers(
  scope: { projectId: string; worktreeId: string; chatId: string },
  plugin: { pluginPath: string; marketplaceId: string; pluginName: string },
  warnings: string[],
): Promise<string | undefined> {
  const original = (await pluginMayTurnServerOff(plugin.pluginPath))
    ? undefined
    : plugin.pluginPath;
  try {
    const result = await projectChatPlugin(scope, {
      kind: 'withoutMcpServers',
      sourcePluginPath: plugin.pluginPath,
      marketplaceId: plugin.marketplaceId,
      pluginName: plugin.pluginName,
    });
    warnings.push(...result.warnings);
    return result.ok ? result.path : original;
  } catch {
    if (original !== undefined)
      warnings.push(
        `${CHAT_PLUGIN_SERVICE_UNAVAILABLE}; using original plugin path for "${plugin.marketplaceId}/${plugin.pluginName}".`,
      );
    return original;
  }
}

async function projectChatPluginForLaunch(
  scope: { projectId: string; worktreeId: string; chatId: string },
  projection: Extract<ChatPluginProjection, { kind: 'launch' }>,
  warnings: string[],
): Promise<{ ok: true; path: string } | { ok: false; error?: unknown }> {
  try {
    const result = await projectChatPlugin(scope, projection);
    warnings.push(...result.warnings);
    if (result.ok) return { ok: true, path: result.path };
    return result.errorCode === null
      ? { ok: false }
      : {
          ok: false,
          error: Object.assign(new Error('Claude plugin projection failed'), {
            code: result.errorCode,
          }),
        };
  } catch (error) {
    return { ok: false, error };
  }
}

function warnHttpProxyFallbackOnce(
  warnings: string[],
  context: HttpMcpResolutionContext,
): void {
  if (context.proxyFallbackWarningEmitted) {
    return;
  }
  warnings.push(
    'HTTP MCP servers are using direct injection because the local proxy is not available in this context.',
  );
  context.proxyFallbackWarningEmitted = true;
}

function warnOAuthHttpMcpSkipped(
  warnings: string[],
  label: string,
  reason: string,
): void {
  warnings.push(
    `MCP server "${label}" requires OAuth, but ${reason}; skipping to avoid provider-side browser login.`,
  );
}

function warnUnverifiedHttpMcpSkipped(
  warnings: string[],
  label: string,
  reason: string,
): void {
  warnings.push(
    `MCP server "${label}" authentication requirements could not be verified and ${reason}; skipping direct provider fallback.`,
  );
}

function warnProtectedHttpMcpSkipped(
  warnings: string[],
  label: string,
  reason: string,
): void {
  warnings.push(
    `MCP server "${label}" uses credentials or fixed headers, but ${reason}; skipping to keep them parent-owned.`,
  );
}

function hasProtectedHttpHeaders(headers: Record<string, string>): boolean {
  return Object.keys(headers).length > 0;
}

export function resolveHttpMcpHandler(args: {
  warnings: string[];
  context: HttpMcpResolutionContext;
  target:
    | { kind: 'standalone'; serverId: string; configId: string }
    | {
        kind: 'plugin';
        marketplaceId: string;
        pluginName: string;
        serverName: string;
      };
  definition?: McpServerDefinitionData;
  indexEntry?: Pick<
    McpServerIndexEntry,
    'scope' | 'authHandler' | 'accountConnectionId'
  >;
}): {
  handler: McpHttpAuthHandler;
  source: 'default' | 'server' | 'override' | 'pinned';
} {
  const pinned = args.context.pinnedHandlers?.get(
    mcpHttpAuthTargetKey(args.target),
  );
  const result = getMcpHttpAuthHandler(
    args.context.selections,
    args.target,
    pinned ??
      (args.definition
        ? getMcpHttpAuthDefault(
            args.definition,
            args.indexEntry,
            args.context.defaultHandler,
          )
        : args.context.defaultHandler),
  );
  return {
    handler: result.handler,
    source:
      result.source === 'override'
        ? 'override'
        : pinned !== undefined
          ? 'pinned'
          : args.definition?.httpAuthHandler != null
            ? 'server'
            : 'default',
  };
}

async function resolveAccountHttpMcp(args: {
  options: ResolvePluginsOptions | undefined;
  context: HttpMcpResolutionContext;
  warnings: string[];
  proxyPortPreference: number;
  serverId: string;
  configId: string;
  displayName: string;
  curatedKey?: string;
  accountConnectionId?: string;
}): Promise<
  | { server: ResolvedStandaloneMcpServer; connection: AccountMcpConnection }
  | undefined
> {
  const { options, context } = args;
  try {
    if (!context.proxyAvailable || !options?.mcpHttpProxyService)
      throw new Error('the local proxy is unavailable');
    const { upstreamUrl, connection } =
      await resolveAccountMcpProxyTarget(args);
    return {
      server: await registerAccountMcpProxyRoute({
        options,
        proxyPortPreference: args.proxyPortPreference,
        serverId: args.serverId,
        configId: args.configId,
        displayName: args.displayName,
        upstreamUrl,
      }),
      connection,
    };
  } catch (error) {
    args.warnings.push(
      `Account MCP server "${args.displayName}" skipped: ${error instanceof Error ? error.message : 'connection unavailable'}`,
    );
    return undefined;
  }
}

async function registerAccountMcpProxyRoute(args: {
  options: ResolvePluginsOptions;
  proxyPortPreference: number;
  serverId: string;
  configId: string;
  displayName: string;
  upstreamUrl: string;
  headers?: Record<string, string>;
}): Promise<ResolvedStandaloneMcpServer> {
  const { options } = args;
  const headers = args.headers ?? {};
  if (!options.mcpHttpProxyService)
    throw new Error('the local proxy is unavailable');
  await withResolverTimeout(
    options.mcpHttpProxyService.ensureStarted(args.proxyPortPreference),
    MCP_PROXY_OPERATION_TIMEOUT_MS,
    'Starting the local MCP proxy',
  );
  const routeKey = buildCodexMcpProxyRouteKey({
    purpose: options.purpose,
    kind: 'standalone',
    serverId: args.serverId,
    configId: args.configId,
    upstreamUrl: args.upstreamUrl,
    headers,
    oauthEnabled: false,
    oauthRequired: false,
  });
  const routeId = await withResolverTimeout(
    options.mcpHttpProxyService.registerRoute({
      ...buildMcpProxyRouteScope(options, routeKey),
      serverId: args.serverId,
      configId: args.configId,
      displayName: args.displayName,
      upstreamUrl: args.upstreamUrl,
      headers,
      authSupplier: 'canopy-cloud',
      oauthEnabled: false,
      oauthRequired: false,
    }),
    MCP_PROXY_OPERATION_TIMEOUT_MS,
    'Registering account MCP proxy route',
  );
  try {
    return {
      type: 'http',
      url: options.mcpHttpProxyService.getProxyUrl(routeId),
      headers: undefined,
    };
  } catch (error) {
    options.mcpHttpProxyService.unregisterRoute(routeId);
    throw error;
  }
}

async function bindAccountMcpConnection(args: {
  options: ResolvePluginsOptions | undefined;
  context: HttpMcpResolutionContext;
  warnings: string[];
  proxyPortPreference: number;
  target: AccountMcpConnectionTarget;
  displayName: string;
  source: ResolvedMcpServerSource;
}): Promise<{ entry: BoundMcpServer; reused: boolean } | undefined> {
  const { options, context } = args;
  try {
    if (!context.proxyAvailable || !options?.mcpHttpProxyService)
      throw new Error('the local proxy is unavailable');
    const { upstreamUrl, connection } = await resolveAccountMcpProxyTarget(
      args.target,
    );
    const key = accountBindingKey(connection.id);
    const existing = context.boundServers.get(key);
    if (existing)
      return { entry: adoptBoundServer(existing, args.source), reused: true };
    const server = await registerAccountMcpProxyRoute({
      options,
      proxyPortPreference: args.proxyPortPreference,
      serverId: connection.serverKey,
      configId: connection.configId,
      displayName: connection.displayName,
      upstreamUrl,
    });
    const account = accountMcpServerAccount(
      connection,
      (await loadSharedAccountMcpConnections(context)) ?? [],
    );
    const serverName = buildAccountMcpServerName(
      connection,
      account && isAccountMcpInstanceConfigId(connection.configId)
        ? account.account
        : undefined,
    );
    if (account) recordAccountMcpServerAccount(serverName, account);
    else forgetAccountMcpServerAccount(serverName);
    return {
      entry: recordBoundServer(context, [key], {
        serverName,
        server,
        binding: {
          binding: {
            kind: 'account',
            accountConnectionId: connection.id,
            serverKey: connection.serverKey,
            configId: connection.configId,
          },
          displayName: connection.displayName,
          sources: [args.source],
        },
      }),
      reused: false,
    };
  } catch (error) {
    context.unusableAccountServers.add(mcpCapabilityIdentityKey(args.source));
    args.warnings.push(
      `Account MCP server "${args.displayName}" skipped: ${error instanceof Error ? error.message : 'connection unavailable'}`,
    );
    return undefined;
  }
}

async function determineStandaloneProxyAuth(args: {
  definition: McpServerDefinitionData;
  config: McpServerConfigData;
  headers: Record<string, string>;
}): Promise<{ oauthEnabled: boolean; oauthRequired: boolean | undefined }> {
  if (args.config.authToken) {
    return { oauthEnabled: false, oauthRequired: false };
  }

  if (args.definition.oauth) {
    return { oauthEnabled: true, oauthRequired: true };
  }

  if (!args.definition.url) {
    return { oauthEnabled: false, oauthRequired: false };
  }

  const probe = await probeMcpHttpOAuthRequirement(
    args.definition.url,
    args.headers,
    1_000,
    {
      cacheKey: standaloneMcpOAuthProbeCacheKey(args.definition, args.config),
    },
  );
  if (probe.requirement === 'oauth') {
    return { oauthEnabled: true, oauthRequired: true };
  }
  return {
    oauthEnabled: false,
    oauthRequired: probe.requirement === 'none' ? false : undefined,
  };
}

export async function registerDeviceHttpMcpRoute(args: {
  readonly serverId: string;
  readonly serverFile: McpServerFile;
  readonly vaultSlots?: McpServerVaultSlots;
  readonly configId: string;
  readonly sessionId: string;
  readonly service: McpHttpProxyServiceForResolver;
  readonly port: number;
  readonly signal?: AbortSignal;
}): Promise<
  { readonly routeId: string; readonly url: string } | null | 'configChanged'
> {
  const { signal } = args;
  const withdrawn = (): Error => new Error('The request was withdrawn.');
  const fileConfig = args.serverFile.server.configs.find(
    (candidate) => candidate.id === args.configId,
  );
  const upstreamUrl = args.serverFile.server.definition.url;
  if (
    args.serverFile.server.definition.type !== 'http' ||
    !upstreamUrl ||
    !fileConfig?.enabled
  )
    return null;
  const indexEntry = await readMcpAccountIndexEntry(
    args.serverFile.server.definition.id,
  );
  if (indexEntry?.accountConnectionId) return null;
  let filled: McpServerFile | 'changed';
  try {
    filled = await deviceMcpExecutionFile(
      {
        serverId: args.serverId,
        file: args.serverFile,
        configId: args.configId,
        ...(args.vaultSlots === undefined
          ? {}
          : { vaultSlots: args.vaultSlots }),
      },
      'mcp.upstream.forward',
      signal === undefined ? {} : { cancel: signal },
    );
  } catch (error) {
    throw signal?.aborted ? withdrawn() : error;
  }
  if (signal?.aborted) throw withdrawn();
  if (filled === 'changed') return 'configChanged';
  const definition = filled.server.definition;
  const config = filled.server.configs.find(
    (candidate) => candidate.id === args.configId,
  );
  if (!config) return null;
  const headers: Record<string, string> = {
    ...(definition.headers ?? {}),
    ...config.extraHeaders,
  };
  if (config.authToken) headers.Authorization = `Bearer ${config.authToken}`;
  await args.service.ensureStarted(args.port);
  const proxyAuth = await determineStandaloneProxyAuth({
    definition,
    config,
    headers,
  });
  if (signal?.aborted) throw withdrawn();
  const routeId = await args.service.registerRoute({
    sessionId: args.sessionId,
    serverId: definition.id,
    configId: config.id,
    displayName: definition.name,
    upstreamUrl,
    headers,
    oauthEnabled: proxyAuth.oauthEnabled,
    oauthRequired: proxyAuth.oauthRequired,
  });
  try {
    if (signal?.aborted) throw withdrawn();
    return { routeId, url: args.service.getProxyUrl(routeId) };
  } catch (error) {
    args.service.unregisterRoute(routeId);
    throw error;
  }
}

interface ResolvedDeviceHttpMcpServer {
  serverName: string;
  server: ResolvedStandaloneMcpServer;
  bound?: BoundMcpServer;
  reused: boolean;
}

async function deviceHttpMcpHandler(args: {
  warnings: string[];
  context: HttpMcpResolutionContext;
  definition: McpServerDefinitionData;
  configId: string;
}): Promise<{
  handler: McpHttpAuthHandler;
  indexEntry: ReturnType<typeof mcpAccountRoutingFields>;
}> {
  const { definition } = args;
  const indexEntry = mcpAccountRoutingFields(
    lookupMcpAccountIndexEntry(await args.context.deviceIndex(), definition.id),
    definition.id,
  );
  const { handler } = resolveHttpMcpHandler({
    warnings: args.warnings,
    context: args.context,
    definition,
    indexEntry,
    target: {
      kind: 'standalone',
      serverId: definition.id,
      configId: args.configId,
    },
  });
  return { handler, indexEntry };
}

async function resolveDeviceHttpMcpServer(args: {
  serverFile: McpServerFile;
  config: McpServerConfigData;
  serverId: string;
  execution: DeviceMcpExecutionFill;
  warnings: string[];
  options: ResolvePluginsOptions | undefined;
  context: HttpMcpResolutionContext;
  proxyPortPreference: number;
  proxyState: McpProxyStartState;
  source: ResolvedMcpServerSource;
}): Promise<ResolvedDeviceHttpMcpServer | undefined> {
  const { warnings, options, context, proxyPortPreference, proxyState } = args;
  const { config: fileConfig } = args;
  const fileDefinition = args.serverFile.server.definition;
  if (fileDefinition.type !== 'http' || !fileDefinition.url) return undefined;
  const friendlyParts =
    normalizeManagedMcpServerLabel(fileConfig.name) !== 'default'
      ? [fileDefinition.name, fileConfig.name]
      : [fileDefinition.name];
  const identityParts = [fileDefinition.id, fileConfig.id];
  const dynamicServerName = buildManagedMcpServerName({
    kind: 'dynamic',
    friendlyParts,
    identityParts,
  });

  const { handler, indexEntry } = await deviceHttpMcpHandler({
    warnings,
    context,
    definition: fileDefinition,
    configId: fileConfig.id,
  });

  if (handler === 'account') {
    const bound = await bindAccountMcpConnection({
      options,
      context,
      warnings,
      proxyPortPreference,
      target: {
        curatedKey: fileDefinition.curated?.key,
        accountConnectionId: indexEntry?.accountConnectionId,
        configId: fileConfig.id,
        ...(options?.accountResolution
          ? { resolution: options.accountResolution }
          : {}),
      },
      displayName: fileDefinition.name,
      source: args.source,
    });
    if (!bound) return undefined;
    return {
      serverName: bound.entry.serverName,
      server: bound.entry.server,
      bound: bound.entry,
      reused: bound.reused,
    };
  }

  if (args.execution.kind !== 'filled') {
    context.skippedDeviceBindings.add(
      deviceBindingKey(args.serverId, fileConfig.id),
    );
    warnings.push(
      `MCP server "${args.serverId}" skipped: ${deviceMcpExecutionSkipMessage(args.execution)}`,
    );
    return undefined;
  }
  const definition = args.execution.file.server.definition;
  const config = args.execution.file.server.configs.find(
    (candidate) => candidate.id === fileConfig.id,
  );
  if (!config) return undefined;
  const headers: Record<string, string> = {
    ...(definition.headers ?? {}),
    ...config.extraHeaders,
  };
  if (config.authToken) {
    headers.Authorization = `Bearer ${config.authToken}`;
  }

  if (
    handler === 'canopy' &&
    context.proxyAvailable &&
    options?.mcpHttpProxyService
  ) {
    try {
      if (proxyState.port === null) {
        await withResolverTimeout(
          options.mcpHttpProxyService.ensureStarted(proxyPortPreference),
          MCP_PROXY_OPERATION_TIMEOUT_MS,
          'Starting the local MCP OAuth proxy',
        );
        proxyState.port = proxyPortPreference;
      }

      const proxyAuth = await determineStandaloneProxyAuth({
        definition,
        config,
        headers,
      });
      const routeKey = buildCodexMcpProxyRouteKey({
        purpose: options?.purpose,
        kind: 'standalone',
        serverId: definition.id,
        configId: config.id,
        upstreamUrl: fileDefinition.url,
        headers,
        oauthEnabled: proxyAuth.oauthEnabled,
        oauthRequired: proxyAuth.oauthRequired === true,
      });
      const routeId = await withResolverTimeout(
        options.mcpHttpProxyService.registerRoute({
          ...buildMcpProxyRouteScope(options, routeKey),
          serverId: definition.id,
          configId: config.id,
          displayName: definition.name,
          upstreamUrl: fileDefinition.url,
          headers,
          oauthEnabled: proxyAuth.oauthEnabled,
          oauthRequired: proxyAuth.oauthRequired,
        }),
        MCP_PROXY_OPERATION_TIMEOUT_MS,
        `Registering MCP proxy route for "${definition.name || definition.id}"`,
      );
      const proxyServerName = buildManagedMcpServerName({
        kind: 'proxy',
        friendlyParts,
        identityParts,
      });
      try {
        return {
          serverName: proxyServerName,
          server: {
            type: 'http',
            url: options.mcpHttpProxyService.getProxyUrl(routeId),
            headers: undefined,
          },
          reused: false,
        };
      } catch (error) {
        options.mcpHttpProxyService.unregisterRoute(routeId);
        throw error;
      }
    } catch (error) {
      warnings.push(
        `MCP server "${definition.name || definition.id}" could not be proxied: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      const proxyAuth = await determineStandaloneProxyAuth({
        definition,
        config,
        headers,
      });
      if (proxyAuth.oauthRequired !== false) {
        const warn =
          proxyAuth.oauthRequired === true
            ? warnOAuthHttpMcpSkipped
            : warnUnverifiedHttpMcpSkipped;
        warn(
          warnings,
          definition.name || definition.id,
          'the local proxy could not be configured',
        );
        return undefined;
      }
      if (hasProtectedHttpHeaders(headers)) {
        warnProtectedHttpMcpSkipped(
          warnings,
          definition.name || definition.id,
          'the local proxy could not be configured',
        );
        return undefined;
      }
      warnHttpProxyFallbackOnce(warnings, context);
    }
  }

  if (handler === 'canopy' && !context.proxyAvailable) {
    const proxyAuth = await determineStandaloneProxyAuth({
      definition,
      config,
      headers,
    });
    if (proxyAuth.oauthRequired !== false) {
      const warn =
        proxyAuth.oauthRequired === true
          ? warnOAuthHttpMcpSkipped
          : warnUnverifiedHttpMcpSkipped;
      warn(
        warnings,
        definition.name || definition.id,
        'the local proxy is not available in this context',
      );
      return undefined;
    }
    if (hasProtectedHttpHeaders(headers)) {
      warnProtectedHttpMcpSkipped(
        warnings,
        definition.name || definition.id,
        'the local proxy is not available in this context',
      );
      return undefined;
    }
    warnHttpProxyFallbackOnce(warnings, context);
  }

  return {
    serverName: dynamicServerName,
    server: {
      type: 'http',
      url: fileDefinition.url,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
    },
    reused: false,
  };
}

function recordDeviceHttpMcpServer(
  context: HttpMcpResolutionContext,
  serverFile: McpServerFile,
  config: McpServerConfigData,
  resolved: ResolvedDeviceHttpMcpServer,
  source: ResolvedMcpServerSource,
): BoundMcpServer {
  const definition = serverFile.server.definition;
  const key = deviceBindingKey(definition.id, config.id);
  if (resolved.bound) return recordBoundServer(context, [key], resolved.bound);
  return recordBoundServer(context, [key], {
    serverName: resolved.serverName,
    server: resolved.server,
    binding: {
      binding: { kind: 'device', serverId: definition.id, configId: config.id },
      displayName: definition.name,
      sources: [source],
    },
  });
}

async function readStandaloneMcpServerFile(serverId: string): Promise<{
  readonly file?: McpServerFile;
  readonly vaultSlots?: McpServerVaultSlots;
  readonly absent?: boolean;
}> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(getMcpServerFilePath(serverId), 'utf-8');
  } catch (error) {
    const code: unknown =
      typeof error === 'object' && error !== null
        ? Reflect.get(error, 'code')
        : undefined;
    if (typeof code === 'string' && code !== 'ENOENT' && code !== 'ENOTDIR') {
      reportPluginLaunchFailure(error, 'plugin.mcp_server_read');
    }
    return { absent: code === 'ENOENT' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return {
      file: normalizeMcpServerFile(parsed, serverId),
      vaultSlots: readMcpServerVaultSlots(parsed),
    };
  } catch {
    reportPluginLaunchFailure(
      new Error('MCP server file is damaged'),
      'plugin.mcp_server_read',
    );
    return {};
  }
}

interface SharedConnectionRef {
  readonly serverId: string;
  readonly configId: string;
  readonly organizationId: string;
}

function listsSharedRef(
  session: SharedConnectionSessionRead,
  ref: SharedConnectionRef,
): boolean {
  return (
    session.kind === 'ok' &&
    session.value.connections.some(
      (entry) =>
        entry.serverKey === ref.serverId && entry.configId === ref.configId,
    )
  );
}

async function resolveSharedConnectionServers(args: {
  refs: readonly SharedConnectionRef[];
  target: { projectId: string; worktreeId: string; chatId: string };
  warnings: string[];
  options: ResolvePluginsOptions | undefined;
  context: HttpMcpResolutionContext;
  proxyPortPreference: number;
}): Promise<Record<string, ResolvedStandaloneMcpServer>> {
  const result: Record<string, ResolvedStandaloneMcpServer> = {};
  if (args.refs.length === 0 || !args.target.chatId) return result;
  const { options, warnings } = args;
  const scheduled =
    (options?.accountResolution ?? 'attended') === 'unattended'
      ? {
          ...(options?.sharedConnectionWrites === undefined
            ? {}
            : { writes: options.sharedConnectionWrites }),
        }
      : undefined;
  if (!args.context.proxyAvailable || !options?.mcpHttpProxyService) {
    warnings.push(
      'Shared connections skipped: the local proxy is unavailable.',
    );
    return result;
  }
  const scope = await resolveCachedConnectorScope(args.target);
  if (scope.kind !== 'org-project') {
    warnings.push(
      'Shared connections skipped: they work only in an organization project.',
    );
    return result;
  }
  let session: SharedConnectionSessionRead;
  try {
    session = await sharedConnectionSessions().forChat(
      scope.orgProjectId,
      args.target.chatId,
      scheduled === undefined ? undefined : { scheduled },
    );
    if (
      session.kind === 'ok' &&
      args.refs.some((ref) => !listsSharedRef(session, ref))
    )
      session = await sharedConnectionSessions().forChat(
        scope.orgProjectId,
        args.target.chatId,
        { fresh: true, ...(scheduled === undefined ? {} : { scheduled }) },
      );
  } catch {
    warnings.push(
      `Shared connections skipped: couldn't reach your ${BRAND.displayName} account.`,
    );
    return result;
  }
  if (session.kind === 'unavailable') {
    warnings.push(
      `Shared connections skipped: your ${BRAND.displayName} account does not offer them yet.`,
    );
    return result;
  }
  if (session.kind === 'refused') {
    warnings.push(`Shared connections skipped: ${session.message}`);
    return result;
  }
  let base: string;
  try {
    base = await accountMcpProxyBaseUrl();
  } catch (error) {
    warnings.push(
      `Shared connections skipped: ${error instanceof Error ? error.message : 'the cloud proxy is unavailable'}`,
    );
    return result;
  }
  for (const ref of args.refs) {
    const connection = session.value.connections.find(
      (entry) =>
        entry.serverKey === ref.serverId && entry.configId === ref.configId,
    );
    if (!connection || ref.organizationId !== scope.organizationId) {
      warnings.push(
        `Shared connection "${ref.serverId}" skipped: it isn't shared with this project.`,
      );
      continue;
    }
    try {
      const server = await registerAccountMcpProxyRoute({
        options,
        proxyPortPreference: args.proxyPortPreference,
        serverId: connection.serverKey,
        configId: connection.configId,
        displayName: connection.name,
        upstreamUrl: `${base}/api/v1/mcp-proxy/${encodeURIComponent(connection.routeId)}`,
        headers: { [SHARED_CONNECTION_CLAIM_HEADER]: session.value.claim },
      });
      result[
        buildAccountMcpServerName({
          serverKey: connection.serverKey,
          configId: connection.configId,
          displayName: connection.name,
        })
      ] = server;
    } catch (error) {
      warnings.push(
        `Shared connection "${connection.name}" skipped: ${error instanceof Error ? error.message : 'connection unavailable'}`,
      );
    }
  }
  return result;
}

interface StandaloneMcpLaunches {
  readonly selected: readonly {
    readonly ref: { serverId: string; configId: string };
    readonly accountOnly: boolean;
    readonly serverFile: McpServerFile | undefined;
    readonly vaultSlots: McpServerVaultSlots | undefined;
  }[];
  readonly executionFills: ReadonlyMap<number, DeviceMcpExecutionFill>;
}

async function readStandaloneMcpLaunches(
  mcpRefs: ReadonlyMap<string, { serverId: string; configId: string }>,
  warnings: string[],
  context: HttpMcpResolutionContext,
): Promise<StandaloneMcpLaunches> {
  const selected: {
    ref: { serverId: string; configId: string };
    accountOnly: boolean;
    serverFile: McpServerFile | undefined;
    vaultSlots: McpServerVaultSlots | undefined;
  }[] = [];
  for (const ref of Array.from(mcpRefs.values())) {
    const accountOnly =
      legacyAccountMcpConnectionId(ref.serverId) !== undefined ||
      isCustomAccountMcpServerKey(ref.serverId);
    const read = accountOnly
      ? undefined
      : await readStandaloneMcpServerFile(ref.serverId);
    const serverFile = read?.file;
    context.standaloneDeviceRefs.set(ref.serverId, serverFile !== undefined);
    selected.push({
      ref,
      accountOnly,
      serverFile,
      vaultSlots: read?.vaultSlots,
    });
  }
  const launches = (
    type: 'command' | 'http',
  ): { index: number; target: DeviceMcpExecutionTarget }[] =>
    selected.flatMap(({ ref, serverFile, vaultSlots }, index) => {
      const definition = serverFile?.server.definition;
      const launched =
        serverFile !== undefined &&
        definition?.type === type &&
        Boolean(type === 'command' ? definition.command : definition.url) &&
        serverFile.server.configs.find((entry) => entry.id === ref.configId)
          ?.enabled === true;
      return launched
        ? [
            {
              index,
              target: {
                serverId: ref.serverId,
                file: serverFile,
                configId: ref.configId,
                vaultSlots,
              },
            },
          ]
        : [];
    });
  const commandLaunches = launches('command');
  const httpLaunches: { index: number; target: DeviceMcpExecutionTarget }[] =
    [];
  const [commandFills, httpFills] = await Promise.all([
    fillDeviceMcpExecutionValues(
      commandLaunches.map(({ target }) => target),
      'harness.spawnEnv',
    ),
    (async (): Promise<DeviceMcpExecutionFill[]> => {
      for (const launch of launches('http')) {
        const { handler } = await deviceHttpMcpHandler({
          warnings,
          context,
          definition: launch.target.file.server.definition,
          configId: launch.target.configId,
        });
        if (handler !== 'account') httpLaunches.push(launch);
      }
      return fillDeviceMcpExecutionValues(
        httpLaunches.map(({ target }) => target),
        'mcp.upstream.forward',
      );
    })(),
  ]);
  const executionFills = new Map<number, DeviceMcpExecutionFill>();
  for (const [group, fills] of [
    [commandLaunches, commandFills],
    [httpLaunches, httpFills],
  ] as const)
    for (const [n, { index }] of group.entries()) {
      const fill = fills[n];
      if (fill) executionFills.set(index, fill);
    }
  return { selected, executionFills };
}

async function resolveStandaloneMcpServers(
  mcpRefs: ReadonlyMap<string, { serverId: string; configId: string }>,
  warnings: string[],
  options: ResolvePluginsOptions | undefined,
  context: HttpMcpResolutionContext,
  proxyPortPreference: number,
): Promise<Record<string, ResolvedStandaloneMcpServer>> {
  const result: Record<string, ResolvedStandaloneMcpServer> = {};
  const proxyState: McpProxyStartState = { port: null };

  let launches = await readStandaloneMcpLaunches(mcpRefs, warnings, context);
  if (
    [...launches.executionFills.values()].some(
      (fill) => fill.kind === 'changed',
    )
  )
    launches = await readStandaloneMcpLaunches(mcpRefs, warnings, context);
  const { selected, executionFills } = launches;

  for (const [index, { ref, accountOnly, serverFile }] of selected.entries()) {
    if (!serverFile) {
      if (!accountMcpConnectionsAvailable()) {
        warnings.push(
          accountOnly
            ? 'Account MCP connections are unavailable.'
            : `MCP server "${ref.serverId}" not found, skipping.`,
        );
        continue;
      }
      const connection = accountMcpConnectionForRef(
        ref,
        (await loadSharedAccountMcpConnections(context)) ?? [],
        options?.accountResolution ?? 'attended',
      );
      if (!connection) {
        warnings.push(
          accountOnly
            ? 'Account MCP connection is unavailable. Connect again.'
            : `MCP server "${ref.serverId}" not found, skipping.`,
        );
        continue;
      }
      const bound = await bindAccountMcpConnection({
        options,
        context,
        warnings,
        proxyPortPreference,
        target: { accountConnectionId: connection.id },
        displayName: connection.displayName,
        source: {
          kind: 'standalone',
          serverId: connection.serverKey,
          configId: connection.configId,
        },
      });
      if (bound && !bound.reused)
        result[bound.entry.serverName] = bound.entry.server;
      continue;
    }

    const config = serverFile.server.configs.find(
      (entry) => entry.id === ref.configId,
    );
    if (!config) {
      warnings.push(
        `MCP config "${ref.configId}" not found on server "${ref.serverId}", skipping.`,
      );
      continue;
    }
    if (!config.enabled) {
      warnings.push(
        `MCP config "${ref.configId}" on server "${ref.serverId}" is disabled, skipping.`,
      );
      continue;
    }

    const definition = serverFile.server.definition;
    const friendlyParts =
      normalizeManagedMcpServerLabel(config.name) !== 'default'
        ? [definition.name, config.name]
        : [definition.name];
    const identityParts = [definition.id, config.id];
    const dynamicServerName = buildManagedMcpServerName({
      kind: 'dynamic',
      friendlyParts,
      identityParts,
    });
    const identity: McpCapabilityIdentity = {
      kind: 'standalone',
      serverId: definition.id,
      configId: config.id,
    };
    context.capabilityIdentities[dynamicServerName] = [identity];
    recordServerMark(context, identity, [definition, config]);

    const execution = executionFills.get(index);
    if (definition.type === 'command' && definition.command) {
      if (execution?.kind !== 'filled') {
        warnings.push(
          `MCP server "${ref.serverId}" skipped: ${execution === undefined ? daemonOutageError().message : deviceMcpExecutionSkipMessage(execution)}`,
        );
        continue;
      }
      const filledConfig = execution.file.server.configs.find(
        (entry) => entry.id === config.id,
      );
      result[dynamicServerName] = {
        type: 'stdio',
        command: definition.command,
        args: [...(definition.args ?? []), ...config.extraArgs],
        env:
          Object.keys(config.envVars).length > 0
            ? sanitizeEnvVars(filledConfig?.envVars ?? {})
            : undefined,
      };
      continue;
    }

    if (definition.type === 'http' && definition.url) {
      const key = deviceBindingKey(definition.id, config.id);
      const source: ResolvedMcpServerSource = {
        kind: 'standalone',
        serverId: definition.id,
        configId: config.id,
      };
      const existing = context.boundServers.get(key);
      if (existing) {
        adoptBoundServer(existing, source);
        continue;
      }
      if (
        context.skippedDeviceBindings.has(
          deviceBindingKey(ref.serverId, config.id),
        )
      )
        continue;
      const resolved = await resolveDeviceHttpMcpServer({
        serverFile,
        config,
        serverId: ref.serverId,
        execution: execution ?? {
          kind: 'skipped',
          message: daemonOutageError().message,
        },
        warnings,
        options,
        context,
        proxyPortPreference,
        proxyState,
        source,
      });
      if (!resolved) continue;
      recordDeviceHttpMcpServer(context, serverFile, config, resolved, source);
      if (!resolved.reused) result[resolved.serverName] = resolved.server;
      continue;
    }
    warnings.push(`MCP server "${ref.serverId}" is invalid, skipping.`);
  }

  return result;
}

export function loadPluginManifest(
  pluginPath: string,
  provider: PluginResolvedPath['provider'] = 'claude',
): PluginManifest | null {
  return readPluginManifest(provider, (relativePath) =>
    safeReadJson<PluginManifest>(path.join(pluginPath, relativePath)),
  );
}

async function pluginMayTurnServerOff(pluginPath: string): Promise<boolean> {
  const contents = new Map<string, unknown>();
  const wanted = new Set<string>();
  const read = (file: string): unknown => {
    if (!contents.has(file)) wanted.add(file);
    return contents.get(file) ?? null;
  };
  const readServers = (): Record<string, Record<string, unknown>> => {
    wanted.clear();
    const manifest = readPluginManifest('claude', (relativePath) => {
      const parsed = read(path.join(pluginPath, relativePath));
      return isRecord(parsed) ? parsed : null;
    });
    return readPluginMcpConfigObjectsWith(pluginPath, manifest, read);
  };
  let servers = readServers();
  while (wanted.size > 0) {
    for (const file of Array.from(wanted)) {
      try {
        contents.set(
          file,
          JSON.parse(await fs.promises.readFile(file, 'utf8')) as unknown,
        );
      } catch (error) {
        if (Reflect.get(Object(error), 'code') !== 'ENOENT') return true;
        contents.set(file, null);
      }
    }
    servers = readServers();
  }
  return Object.values(servers).some(
    ({ enabled }) => enabled !== undefined && enabled !== true,
  );
}

function pluginDeclaresMcpServers(plugin: PluginResolvedPath): boolean {
  try {
    return (
      Object.keys(
        readPluginMcpConfigObjects(
          plugin.pluginPath,
          loadPluginManifest(plugin.pluginPath, plugin.provider),
        ),
      ).length > 0
    );
  } catch {
    return false;
  }
}

export function readPluginMcpConfigObjects(
  pluginPath: string,
  manifest: PluginManifest | null,
): Record<string, Record<string, unknown>> {
  return readPluginMcpConfigObjectsWith(pluginPath, manifest, (file) =>
    safeReadJson<unknown>(file),
  );
}

export async function readPluginMcpAuthEntries(
  pluginPath: string,
  marketplaceId: string,
  pluginName: string,
  provider: 'claude' | 'codex' = 'claude',
  primaryPluginPath?: string | null,
): Promise<
  Array<{
    serverName: string;
    rawValue: Record<string, unknown>;
    identity: PluginMcpAuthIdentity;
  }>
> {
  const rawServers = readPluginMcpConfigObjects(
    pluginPath,
    loadPluginManifest(pluginPath, provider),
  );
  const primaryServers = primaryPluginPath
    ? readPluginMcpConfigObjects(
        primaryPluginPath,
        loadPluginManifest(primaryPluginPath, 'claude'),
      )
    : {};
  return Promise.all(
    Object.entries(rawServers).map(async ([serverName, rawValue]) => {
      const { identity, server, aliasSources } = resolvePluginMcpAuthEntry({
        marketplaceId,
        pluginName,
        serverName,
        provider,
        rawValue,
        primary: primaryServers[serverName],
        comparesPrimary: primaryPluginPath !== undefined,
      });
      if (server) await adoptPluginMcpOAuthAliases(server, aliasSources);
      return { serverName, rawValue, identity };
    }),
  );
}

async function adoptPluginMcpOAuthAliases(
  server: PluginHttpMcpServerForAuth,
  sources: McpOAuthPluginAliasAdoption['sources'],
): Promise<void> {
  const { definition, config } = server;
  if (
    definition.type !== 'http' ||
    !pluginMcpAliasesNeedAdoption(server, sources)
  )
    return;
  await adoptMcpOAuthPluginAliasInDaemon({
    definition: { ...definition, type: 'http' },
    config,
    sources,
  }).catch((error: unknown) => {
    logMainProcessWarn('MCP plugin sign-in adoption skipped', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  });
}

export interface PluginMcpOAuthRoute {
  readonly subject: McpOAuthSubject;
  readonly upstreamUrl: string;
}

export async function resolvePluginMcpOAuthRoute(request: {
  marketplaceId: string;
  pluginName: string;
  serverName: string;
  contentHash: string;
}): Promise<PluginMcpOAuthRoute | null> {
  const preferences = await readPreferencesFile();
  const policy = await readInstalledItemPolicy(preferences);
  if (
    policy.isDisabled({
      kind: 'plugin',
      marketplaceId: request.marketplaceId,
      pluginName: request.pluginName,
    })
  )
    return null;
  if (
    (preferences.mcpHttpAuthDefaultHandler ?? DEFAULT_MCP_HTTP_AUTH_HANDLER) !==
    'canopy'
  )
    return null;
  const cache = await loadMarketplaces();
  const plugin = await resolvePluginSelection(
    request.marketplaceId,
    request.pluginName,
    cache.success && cache.data ? cache.data.marketplaces : [],
    [],
    false,
    'codex-session',
    new Set(preferences.codexCompatDisabledPlugins ?? []),
  );
  if (!plugin) return null;
  const entries = await readPluginMcpAuthEntries(
    plugin.pluginPath,
    plugin.marketplaceId,
    plugin.pluginName,
    plugin.provider,
    plugin.primaryAuthPluginPath,
  );
  const entry = entries.find(
    (candidate) => candidate.serverName === request.serverName,
  );
  if (
    !entry ||
    pluginMcpServerContentHash(entry.rawValue) !== request.contentHash
  )
    return null;
  const { rawValue, identity } = entry;
  if (
    typeof rawValue.url !== 'string' ||
    (rawValue.type !== undefined && rawValue.type !== 'http') ||
    rawValue.enabled === false ||
    curatedPluginMcpMemberKey(plugin.marketplaceId, rawValue) !== undefined ||
    Object.keys(resolvePluginHttpHeaders(rawValue).headers).length > 0
  )
    return null;
  const oauthLike = hasPluginOAuthLikeMetadata(rawValue);
  if (
    !oauthLike &&
    (await probeMcpHttpOAuthRequirement(rawValue.url, {}, 1_000))
      ?.requiresOAuth !== true
  )
    return null;
  const server = buildPluginHttpMcpServerForAuth(identity, rawValue, true);
  if (!server || server.definition.oauth === undefined) return null;
  return {
    subject: mcpOAuthSubjectForRegistration({
      serverId: server.definition.id,
      configId: server.config.id,
      oauthDefinition: server.definition,
      oauthConfig: server.config,
    }),
    upstreamUrl: server.definition.url ?? rawValue.url,
  };
}

export async function resolvePluginAuthPrimaryPath(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
  provider: 'claude' | 'codex' | undefined,
  warnings: string[],
): Promise<string | null | undefined> {
  const facets = getPluginFacets(plugin, marketplace);
  return provider === 'codex' && facets.claude
    ? resolveFacetPath(plugin, facets.claude, marketplace, warnings, false)
    : undefined;
}

const CURATED_PLUGIN_MCP_NOT_CONNECTED =
  'is not connected; connect it from the MCP Servers panel';

async function bindCuratedPluginMcpMember(args: {
  plugin: PluginResolvedPath;
  serverName: string;
  curatedKey: string;
  warnings: string[];
  options: ResolvePluginsOptions | undefined;
  context: HttpMcpResolutionContext;
  proxyPortPreference: number;
  proxyState: McpProxyStartState;
}): Promise<BoundMcpServer | undefined> {
  const { plugin, serverName, curatedKey, warnings, options, context } = args;
  const label = `${plugin.pluginName}/${serverName}`;
  const source: ResolvedMcpServerSource = {
    kind: 'plugin',
    marketplaceId: plugin.marketplaceId,
    pluginName: plugin.pluginName,
    serverName,
  };
  const collapsed = (entry: BoundMcpServer): BoundMcpServer => {
    warnings.push(
      `MCP server "${label}" is already connected as "${entry.binding.displayName}"; loading it once.`,
    );
    return entry;
  };

  if (
    accountMcpConnectionsAvailable() &&
    !(await loadSharedDesktopOnlyCuratedKeys(context)).has(curatedKey)
  ) {
    const connections = await loadSharedAccountMcpConnections(context);
    if (connections === null) {
      context.unusableAccountServers.add(mcpCapabilityIdentityKey(source));
      warnings.push(
        `Account MCP server "${label}" skipped: ${CURATED_PLUGIN_MCP_LIST_UNAVAILABLE}`,
      );
      return undefined;
    }
    const lookup = findCuratedAccountMcpConnection(connections, curatedKey, {
      ...(options?.accountResolution
        ? { resolution: options.accountResolution }
        : {}),
      directRefs: context.selections.mcpServerRefs ?? [],
    });
    if (lookup.kind === 'ambiguous') {
      context.unusableAccountServers.add(mcpCapabilityIdentityKey(source));
      warnings.push(
        `Account MCP server "${label}" skipped: ${CURATED_PLUGIN_MCP_AMBIGUOUS}`,
      );
      return undefined;
    }
    const connection =
      lookup.kind === 'connection' ? lookup.connection : undefined;
    const unusable =
      connection === undefined
        ? null
        : accountMcpConnectionUnusableReason(connection);
    if (connection !== undefined && unusable === null) {
      const bound = await bindAccountMcpConnection({
        options,
        context,
        warnings,
        proxyPortPreference: args.proxyPortPreference,
        target: { accountConnectionId: connection.id },
        displayName: label,
        source,
      });
      if (!bound) return undefined;
      return bound.reused ? collapsed(bound.entry) : bound.entry;
    }
    if (unusable !== null) {
      context.unusableAccountServers.add(mcpCapabilityIdentityKey(source));
      warnings.push(`Account MCP server "${label}" skipped: ${unusable}`);
      return undefined;
    }
  }

  for (const retried of [false, true]) {
    const device = await findCuratedDeviceMcpServer(
      curatedKey,
      context.deviceIndex,
    );
    if (!device) break;
    const definition = device.serverFile.server.definition;
    const key = deviceBindingKey(definition.id, device.config.id);
    const existing = context.boundServers.get(key);
    if (existing) return collapsed(adoptBoundServer(existing, source));
    if (
      context.skippedDeviceBindings.has(
        deviceBindingKey(device.serverId, device.config.id),
      )
    )
      return undefined;
    const { handler } = await deviceHttpMcpHandler({
      warnings,
      context,
      definition,
      configId: device.config.id,
    });
    const [execution] =
      handler === 'account'
        ? []
        : await fillDeviceMcpExecutionValues(
            [
              {
                serverId: device.serverId,
                file: device.serverFile,
                configId: device.config.id,
                vaultSlots: device.vaultSlots,
              },
            ],
            'mcp.upstream.forward',
          );
    if (execution?.kind === 'changed' && !retried) continue;
    const resolved = await resolveDeviceHttpMcpServer({
      serverFile: device.serverFile,
      config: device.config,
      serverId: device.serverId,
      execution: execution ?? {
        kind: 'skipped',
        message: daemonOutageError().message,
      },
      warnings,
      options,
      context,
      proxyPortPreference: args.proxyPortPreference,
      proxyState: args.proxyState,
      source,
    });
    if (!resolved) return undefined;
    const entry = recordDeviceHttpMcpServer(
      context,
      device.serverFile,
      device.config,
      resolved,
      source,
    );
    return resolved.reused ? collapsed(entry) : entry;
  }

  context.unconnectedPluginServers.add(mcpCapabilityIdentityKey(source));
  warnings.push(
    `plugin "${plugin.pluginName}" mcp server "${curatedKey}" ${CURATED_PLUGIN_MCP_NOT_CONNECTED}`,
  );
  return undefined;
}

async function bindConnectorPluginMcpMember(args: {
  plugin: PluginResolvedPath;
  serverName: string;
  member: ConnectorPluginMcpMember;
  warnings: string[];
  options: ResolvePluginsOptions | undefined;
  context: HttpMcpResolutionContext;
  proxyPortPreference: number;
}): Promise<
  | { kind: 'bound'; entry: BoundMcpServer }
  | { kind: 'shared' | 'skipped' | 'fallback' }
> {
  const { plugin, serverName, options, context } = args;
  if (!accountMcpConnectionsAvailable()) return { kind: 'fallback' };
  const directRefs = await cloudAccountMcpRefs(
    context.selections.mcpServerRefs ?? [],
    context.standaloneDeviceRefs,
  );
  if (!connectorPluginMcpMayBePicked(directRefs, args.member.connectorKey))
    return { kind: 'fallback' };
  const label = `${plugin.pluginName}/${serverName}`;
  const choice = connectorPluginMcpAccountChoice(
    await loadSharedAccountMcpConnections(context),
    args.member,
    directRefs,
    options?.accountResolution,
  );
  if (choice.kind === 'own') return { kind: 'fallback' };
  if (choice.kind === 'skip') {
    args.warnings.push(
      `Account MCP server "${label}" skipped: ${choice.reason}`,
    );
    return { kind: 'skipped' };
  }
  const bound = await bindAccountMcpConnection({
    options,
    context,
    warnings: args.warnings,
    proxyPortPreference: args.proxyPortPreference,
    target: { accountConnectionId: choice.connection.id },
    displayName: label,
    source: {
      kind: 'plugin',
      marketplaceId: plugin.marketplaceId,
      pluginName: plugin.pluginName,
      serverName,
    },
  });
  if (!bound) return { kind: 'skipped' };
  if (!bound.reused) return { kind: 'bound', entry: bound.entry };
  args.warnings.push(
    `MCP server "${label}" is already connected as "${bound.entry.binding.displayName}"; loading it once.`,
  );
  return { kind: 'shared' };
}

async function resolvePluginMcpServers(
  plugin: PluginResolvedPath,
  warnings: string[],
  options: ResolvePluginsOptions | undefined,
  context: HttpMcpResolutionContext,
  proxyPortPreference: number,
  retainInherited = false,
): Promise<PluginMcpResolutionResult> {
  const entries = await readPluginMcpAuthEntries(
    plugin.pluginPath,
    plugin.marketplaceId,
    plugin.pluginName,
    plugin.provider,
    plugin.primaryAuthPluginPath,
  );
  const authPins = new Map<string, AgentMcpHttpAuthPin>();
  const result: Record<string, unknown> = {};
  let hasMcpServers = false;
  const proxyState: McpProxyStartState = { port: null };
  const purpose = options?.purpose ?? 'claude-session';
  const codexPurpose = isCodexPluginResolutionPurpose(options?.purpose);
  const expandsPluginRoot =
    codexPurpose ||
    options?.expandPluginRoot === true ||
    options?.purpose === 'cursor-session' ||
    options?.purpose === 'copilot-session' ||
    options?.purpose === 'opencode-session' ||
    options?.purpose === 'antigravity-session';
  const replacePluginRoot = (value: string): string =>
    expandsPluginRoot
      ? value.split('${CLAUDE_PLUGIN_ROOT}').join(plugin.pluginPath)
      : value;

  for (const { serverName, rawValue, identity } of entries) {
    hasMcpServers = true;
    if (
      (purpose === 'claude-session' || purpose === 'antigravity-session') &&
      rawValue.enabled === false
    )
      continue;
    const resolvedName = buildManagedMcpServerName({
      kind: 'plugin',
      friendlyParts: [plugin.pluginName, serverName],
      identityParts: [plugin.marketplaceId, plugin.pluginName, serverName],
    });
    const capability: McpCapabilityIdentity = {
      kind: 'plugin',
      marketplaceId: plugin.marketplaceId,
      pluginName: plugin.pluginName,
      serverName,
    };
    context.capabilityIdentities[resolvedName] = [capability];
    recordServerMark(context, capability, [plugin.pluginPath, rawValue]);
    if (
      options?.purpose === 'antigravity-session' &&
      [
        'enabled_tools',
        'disabled_tools',
        'default_tools_approval_mode',
        'tools',
        'allowedTools',
        'disabledTools',
      ].some((key) => Object.prototype.hasOwnProperty.call(rawValue, key))
    ) {
      context.skippedMcpServers.push({
        name: resolvedName,
        reason: 'tool-policy',
      });
      warnings.push(
        `MCP server "${serverName}" was skipped because Google chats cannot apply its tool filters or per-tool policy. Choose another provider to use this server.`,
      );
      continue;
    }
    if (
      rawValue.enabled === false &&
      typeof rawValue.url === 'string' &&
      (!rawValue.type || rawValue.type === 'http')
    ) {
      if (codexPurpose) {
        result[resolvedName] = {
          type: 'http',
          url: replacePluginRoot(rawValue.url),
          enabled: false,
          ...buildCodexMcpToolPolicy(rawValue),
        };
      }
      continue;
    }
    const env =
      isStringRecord(rawValue.env) && Object.keys(rawValue.env).length > 0
        ? sanitizeEnvVars(
            Object.fromEntries(
              Object.entries(rawValue.env).map(([key, value]) => [
                key,
                replacePluginRoot(value),
              ]),
            ),
          )
        : undefined;
    const resolvedHeaders = resolvePluginHttpHeaders(rawValue);
    const headers =
      Object.keys(resolvedHeaders.headers).length > 0
        ? Object.fromEntries(
            Object.entries(resolvedHeaders.headers).map(([key, value]) => [
              key,
              replacePluginRoot(value),
            ]),
          )
        : undefined;

    if (typeof rawValue.command === 'string') {
      const cursorPurpose =
        options?.purpose === 'cursor-session' ||
        options?.purpose === 'copilot-session' ||
        options?.purpose === 'opencode-session' ||
        options?.purpose === 'antigravity-session';
      const command = replacePluginRoot(rawValue.command);
      const declaredCwd =
        typeof rawValue.cwd === 'string'
          ? resolvePluginServerCwd(rawValue.cwd, plugin.pluginPath)
          : undefined;
      result[resolvedName] = {
        type: 'stdio',
        command:
          cursorPurpose && command.includes('/') && !path.isAbsolute(command)
            ? path.resolve(plugin.pluginPath, command)
            : command,
        args: readStringArray(rawValue.args)?.map((arg) =>
          declaredCwd === undefined
            ? replacePluginRoot(arg)
            : resolveCwdRelativePathArg(replacePluginRoot(arg), declaredCwd),
        ),
        ...((codexPurpose ||
          cursorPurpose ||
          options?.expandPluginRoot === true) &&
        typeof rawValue.enabled === 'boolean'
          ? { enabled: rawValue.enabled }
          : {}),
        ...(codexPurpose
          ? { cwd: declaredCwd ?? plugin.pluginPath }
          : cursorPurpose && declaredCwd !== undefined
            ? { cwd: declaredCwd }
            : {}),
        env,
        ...(codexPurpose || options?.purpose === 'antigravity-session'
          ? buildCodexMcpToolPolicy(rawValue)
          : {}),
      };
      continue;
    }

    if (
      typeof rawValue.url === 'string' &&
      (!rawValue.type || rawValue.type === 'http')
    ) {
      const handlerResolution = resolveHttpMcpHandler({
        warnings,
        context,
        target: {
          kind: 'plugin',
          marketplaceId: plugin.marketplaceId,
          pluginName: plugin.pluginName,
          serverName,
        },
      });
      const { handler } = handlerResolution;
      authPins.set(serverName, {
        target: {
          kind: 'plugin',
          marketplaceId: plugin.marketplaceId,
          pluginName: plugin.pluginName,
          serverName,
        },
        handler,
        source:
          handlerResolution.source === 'override' ? 'override' : 'default',
      });
      const codexExtras: Record<string, unknown> = {
        ...(codexPurpose && typeof rawValue.enabled === 'boolean'
          ? { enabled: rawValue.enabled }
          : {}),
        ...(codexPurpose || options?.purpose === 'antigravity-session'
          ? buildCodexMcpToolPolicy(rawValue)
          : {}),
      };
      const curatedKey = curatedPluginMcpMemberKey(
        plugin.marketplaceId,
        rawValue,
      );
      if (curatedKey !== undefined && handlerResolution.source !== 'override') {
        const bound = await bindCuratedPluginMcpMember({
          plugin,
          serverName,
          curatedKey,
          warnings,
          options,
          context,
          proxyPortPreference,
          proxyState,
        });
        if (bound)
          result[bound.serverName] = { ...bound.server, ...codexExtras };
        continue;
      }
      const connectorMember =
        handlerResolution.source === 'override' ||
        handlerResolution.source === 'pinned' ||
        options?.purpose === 'delegation-codex-mcp'
          ? undefined
          : connectorPluginMcpMember(
              plugin.marketplaceId,
              rawValue,
              await loadSharedCuratedCatalogServers(context),
            );
      if (connectorMember?.kind === 'catalog-unavailable') {
        if (
          accountMcpConnectionsAvailable() &&
          (
            await cloudAccountMcpRefs(
              context.selections.mcpServerRefs ?? [],
              context.standaloneDeviceRefs,
            )
          ).length > 0
        ) {
          warnings.push(
            `Account MCP server "${plugin.pluginName}/${serverName}" skipped: ${CONNECTOR_PLUGIN_MCP_CATALOG_UNAVAILABLE}`,
          );
          continue;
        }
      } else if (connectorMember !== undefined) {
        const outcome = await bindConnectorPluginMcpMember({
          plugin,
          serverName,
          member: connectorMember,
          warnings,
          options,
          context,
          proxyPortPreference,
        });
        if (outcome.kind === 'bound')
          result[outcome.entry.serverName] = {
            ...outcome.entry.server,
            ...codexExtras,
          };
        if (outcome.kind !== 'fallback') continue;
      }
      if (handler === 'account') {
        const pluginServer = buildPluginHttpMcpServerForAuth(
          identity,
          rawValue,
          false,
        );
        if (pluginServer) {
          const proxied = await resolveAccountHttpMcp({
            options,
            context,
            warnings,
            proxyPortPreference,
            serverId: pluginServer.definition.id,
            configId: pluginServer.config.id,
            displayName: `${plugin.pluginName}/${serverName}`,
            curatedKey: pluginMcpCuratedKey(rawValue),
          });
          if (proxied)
            result[resolvedName] = { ...proxied.server, ...codexExtras };
        } else
          warnings.push(
            `Account MCP server "${serverName}" could not be resolved; skipping.`,
          );
        continue;
      }
      if (handler === 'canopy') {
        const oauthLike = hasPluginOAuthLikeMetadata(rawValue);
        const probe = !oauthLike
          ? await probeMcpHttpOAuthRequirement(
              rawValue.url,
              resolvedHeaders.headers,
              1_000,
            )
          : null;
        const forceOAuth = oauthLike || probe?.requiresOAuth === true;
        const directFallbackAllowed =
          !oauthLike && probe?.requirement === 'none';
        const pluginServer = buildPluginHttpMcpServerForAuth(
          identity,
          rawValue,
          forceOAuth,
        );
        if (
          pluginServer &&
          context.proxyAvailable &&
          options?.mcpHttpProxyService
        ) {
          try {
            if (proxyState.port === null) {
              await withResolverTimeout(
                options.mcpHttpProxyService.ensureStarted(proxyPortPreference),
                MCP_PROXY_OPERATION_TIMEOUT_MS,
                'Starting the local MCP OAuth proxy',
              );
              proxyState.port = proxyPortPreference;
            }

            const upstreamUrl = pluginServer.definition.url ?? rawValue.url;
            const routeKey = buildCodexMcpProxyRouteKey({
              purpose: options?.purpose,
              kind: 'plugin',
              serverId: pluginServer.definition.id,
              configId: pluginServer.config.id,
              upstreamUrl,
              headers: pluginServer.headers,
              oauthEnabled: pluginServer.definition.oauth !== undefined,
              oauthRequired: forceOAuth,
            });
            const routeId = await withResolverTimeout(
              options.mcpHttpProxyService.registerRoute({
                ...buildMcpProxyRouteScope(options, routeKey),
                ...(routeKey && {
                  snapshotKey: codexPluginMcpSnapshotKey({
                    marketplaceId: plugin.marketplaceId,
                    pluginName: plugin.pluginName,
                    serverName,
                    declaration: rawValue,
                    oauthRequired: forceOAuth,
                  }),
                }),
                serverId: pluginServer.definition.id,
                configId: pluginServer.config.id,
                displayName: `${plugin.pluginName}/${serverName}`,
                upstreamUrl,
                headers: pluginServer.headers,
                oauthEnabled: pluginServer.definition.oauth !== undefined,
                oauthRequired: forceOAuth,
                oauthDefinition: pluginServer.definition,
                oauthConfig: pluginServer.config,
              }),
              MCP_PROXY_OPERATION_TIMEOUT_MS,
              `Registering MCP proxy route for "${plugin.pluginName}/${serverName}"`,
            );
            try {
              result[resolvedName] = {
                type: 'http',
                url: options.mcpHttpProxyService.getProxyUrl(routeId),
                headers: undefined,
                ...(codexPurpose && typeof rawValue.enabled === 'boolean'
                  ? { enabled: rawValue.enabled }
                  : {}),
                ...(codexPurpose || options?.purpose === 'antigravity-session'
                  ? buildCodexMcpToolPolicy(rawValue)
                  : {}),
              };
            } catch (error) {
              options.mcpHttpProxyService.unregisterRoute(routeId);
              throw error;
            }
            continue;
          } catch (error: unknown) {
            warnings.push(
              `Plugin MCP server "${plugin.marketplaceId}/${plugin.pluginName}:${serverName}" could not be proxied: ${
                error instanceof Error ? error.message : 'Unknown error'
              }`,
            );
            if (!directFallbackAllowed) {
              const warn = forceOAuth
                ? warnOAuthHttpMcpSkipped
                : warnUnverifiedHttpMcpSkipped;
              warn(
                warnings,
                `${plugin.marketplaceId}/${plugin.pluginName}:${serverName}`,
                'the local proxy could not be configured',
              );
              continue;
            }
            if (hasProtectedHttpHeaders(resolvedHeaders.headers)) {
              warnProtectedHttpMcpSkipped(
                warnings,
                `${plugin.marketplaceId}/${plugin.pluginName}:${serverName}`,
                'the local proxy could not be configured',
              );
              continue;
            }
          }
        }

        if (!context.proxyAvailable) {
          if (!directFallbackAllowed) {
            const warn = forceOAuth
              ? warnOAuthHttpMcpSkipped
              : warnUnverifiedHttpMcpSkipped;
            warn(
              warnings,
              `${plugin.marketplaceId}/${plugin.pluginName}:${serverName}`,
              'the local proxy is not available in this context',
            );
            continue;
          }
          if (hasProtectedHttpHeaders(resolvedHeaders.headers)) {
            warnProtectedHttpMcpSkipped(
              warnings,
              `${plugin.marketplaceId}/${plugin.pluginName}:${serverName}`,
              'the local proxy is not available in this context',
            );
            continue;
          }
          warnHttpProxyFallbackOnce(warnings, context);
        }
      }

      result[resolvedName] = {
        type: 'http',
        url: replacePluginRoot(rawValue.url),
        headers,
        ...(codexPurpose && typeof rawValue.enabled === 'boolean'
          ? { enabled: rawValue.enabled }
          : {}),
        ...(codexPurpose || options?.purpose === 'antigravity-session'
          ? buildCodexMcpToolPolicy(rawValue)
          : {}),
      };
      continue;
    }

    warnings.push(
      `Plugin MCP server "${plugin.marketplaceId}/${plugin.pluginName}:${serverName}" is invalid, skipping.`,
    );
  }

  if (!retainInherited) return { servers: result, hasMcpServers };
  let installationDigest: string;
  try {
    installationDigest = inheritedPluginInstallDigest(plugin.pluginPath);
  } catch {
    warnings.push(
      `Inherited plugin ${plugin.pluginName} could not be retained for delegates.`,
    );
    return { servers: result, hasMcpServers };
  }
  const bindings = mcpServerBindingsByName(context);
  const retainedEntries = entries.filter(({ serverName, rawValue }) => {
    if (rawValue.enabled === false) return false;
    const name = buildManagedMcpServerName({
      kind: 'plugin',
      friendlyParts: [plugin.pluginName, serverName],
      identityParts: [plugin.marketplaceId, plugin.pluginName, serverName],
    });
    return (
      Object.prototype.hasOwnProperty.call(result, name) ||
      Object.keys(result).some((key) =>
        bindings[key]?.sources.some(
          (source) =>
            source.kind === 'plugin' &&
            source.marketplaceId === plugin.marketplaceId &&
            source.pluginName === plugin.pluginName &&
            source.serverName === serverName,
        ),
      )
    );
  });
  return {
    servers: result,
    hasMcpServers,
    retained: {
      installationDigest,
      marketplaceId: plugin.marketplaceId,
      pluginName: plugin.pluginName,
      mcpServers: retainedEntries.map(({ serverName, rawValue }) => ({
        serverName,
        configDigest: inheritedPluginMcpTransportDigest(rawValue, {
          marketplaceId: plugin.marketplaceId,
          pluginName: plugin.pluginName,
          serverName,
        }),
      })),
      mcpHttpAuthPreferences: retainedEntries.flatMap(({ serverName }) => {
        const pin = authPins.get(serverName);
        return pin ? [pin] : [];
      }),
    },
  };
}

function isVisualizePlugin(ref: {
  marketplaceId: string;
  pluginName: string;
}): boolean {
  return (
    ref.marketplaceId === VISUALIZE_PLUGIN.marketplaceId &&
    ref.pluginName === VISUALIZE_PLUGIN.pluginName
  );
}

async function resolveBundledVisualizePlugin(
  codex: boolean,
  warnings: string[],
): Promise<PluginResolvedPath | null> {
  const provider = codex ? 'codex' : 'claude';
  const pluginPath = path.join(
    getBundledPluginsDir(),
    `${provider}-plugins`,
    VISUALIZE_PLUGIN.pluginName,
  );
  const skill = path.join(pluginPath, 'skills', 'visualize', 'SKILL.md');
  if (!(await fs.promises.stat(skill).catch(() => undefined))?.isFile()) {
    warnings.push('The bundled Visualize skill is missing.');
    return null;
  }
  return {
    ...VISUALIZE_PLUGIN,
    pluginPath,
    provider,
    mode: 'native',
    category: 'productivity',
  };
}

async function resolvePluginSelection(
  marketplaceId: string,
  pluginName: string,
  marketplaces: readonly MarketplaceInfo[],
  warnings: string[],
  installExternalPlugins: boolean,
  purpose: ResolvePluginsOptions['purpose'],
  codexCompatDisabledKeys: ReadonlySet<string>,
  userMutationGeneration?: number,
): Promise<PluginResolvedPath | null> {
  const marketplace = marketplaces.find((entry) => entry.id === marketplaceId);
  if (!marketplace) {
    warnings.push(`Marketplace "${marketplaceId}" not found.`);
    return null;
  }

  const pluginInfo = marketplace.plugins.find(
    (entry) => entry.name.toLowerCase() === pluginName.toLowerCase(),
  );
  if (!pluginInfo) {
    warnings.push(
      `Plugin "${pluginName}" not found in marketplace "${marketplaceId}".`,
    );
    return null;
  }

  const facets = getPluginFacets(pluginInfo, marketplace);
  const codexPurpose = isCodexPluginResolutionPurpose(purpose);
  if (!codexPurpose) {
    if (facets.claude) {
      const pluginPath = await resolveFacetPath(
        pluginInfo,
        facets.claude,
        marketplace,
        warnings,
        installExternalPlugins,
        userMutationGeneration,
      );
      if (!pluginPath) {
        return null;
      }

      return {
        pluginPath,
        pluginName: facets.claude.name,
        marketplaceId,
        category: facets.claude.category ?? pluginInfo.category ?? '',
        provider: 'claude',
        mode: 'native',
      };
    }

    if (facets.codex) {
      const warningCount = warnings.length;
      const pluginPath = await resolveFacetPath(
        pluginInfo,
        facets.codex,
        marketplace,
        warnings,
        false,
      );
      if (!pluginPath) {
        if (warnings.length === warningCount) {
          warnings.push(
            `Codex-native plugin "${pluginName}" in marketplace "${marketplaceId}" has no verified install location.`,
          );
        }
        return null;
      }

      return {
        pluginPath,
        pluginName: facets.codex.name,
        marketplaceId,
        category: facets.codex.category ?? pluginInfo.category ?? '',
        provider: 'codex',
        mode: 'native',
      };
    }

    warnings.push(
      `Plugin "${pluginName}" in marketplace "${marketplaceId}" is not available for ${purpose === 'antigravity-session' ? 'Antigravity' : 'Claude'}.`,
    );
    return null;
  }

  const nativeWarnings: string[] = [];
  if (facets.codex) {
    const pluginPath = await resolveFacetPath(
      pluginInfo,
      facets.codex,
      marketplace,
      nativeWarnings,
      installExternalPlugins,
      userMutationGeneration,
    );
    if (pluginPath) {
      return {
        pluginPath,
        pluginName: facets.codex.name,
        marketplaceId,
        category: facets.codex.category ?? pluginInfo.category ?? '',
        provider: 'codex',
        mode: 'native',
        primaryAuthPluginPath: await resolvePluginAuthPrimaryPath(
          pluginInfo,
          marketplace,
          'codex',
          warnings,
        ),
      };
    }

    if (!facets.claude) {
      warnings.push(...nativeWarnings);
      if (nativeWarnings.length === 0) {
        warnings.push(
          `Codex-native plugin "${pluginName}" in marketplace "${marketplaceId}" has no verified install location.`,
        );
      }
      return null;
    }
  } else if (!facets.claude) {
    warnings.push(
      `Plugin "${pluginName}" in marketplace "${marketplaceId}" is not available for Codex.`,
    );
    return null;
  }

  if (
    codexCompatDisabledKeys.has(
      buildCodexCompatDisabledKey(marketplaceId, pluginName),
    )
  ) {
    warnings.push(
      `Plugin "${pluginName}" in marketplace "${marketplaceId}" has Codex compatibility disabled; skipping for Codex.`,
    );
    return null;
  }

  const pluginPath = await resolveFacetPath(
    pluginInfo,
    facets.claude,
    marketplace,
    warnings,
    installExternalPlugins,
    userMutationGeneration,
  );
  if (!pluginPath) {
    return null;
  }

  if (facets.codex) {
    warnings.push(
      `Codex-native plugin "${pluginName}" in marketplace "${marketplaceId}" has a stale install location; using Claude compatibility fallback. ${nativeWarnings.join(
        ' ',
      )}`.trim(),
    );
  }

  return {
    pluginPath,
    pluginName: facets.claude.name,
    marketplaceId,
    category: facets.claude.category ?? pluginInfo.category ?? '',
    provider: 'claude',
    mode: 'compat',
  };
}

export async function isSelectedAgentMcpAvailable(ref: {
  serverId: string;
  configId: string;
}): Promise<boolean> {
  const accountOnly =
    legacyAccountMcpConnectionId(ref.serverId) !== undefined ||
    isCustomAccountMcpServerKey(ref.serverId);
  if (!accountOnly) {
    try {
      const file = normalizeMcpServerFile(
        await safeReadJsonAsync<unknown>(getMcpServerFilePath(ref.serverId)),
        ref.serverId,
      );
      const config = file.server.configs.find(
        (entry) => entry.id === ref.configId,
      );
      if (config) return config.enabled !== false;
    } catch {}
  }
  if (!accountMcpConnectionsAvailable()) return false;
  const connections = await loadAccountMcpRefConnections();
  const config = accountMcpConnectionForRef(ref, connections ?? []);
  return config !== undefined && config.enabled !== false;
}

export async function inspectSelectedAgentPlugin(
  selection: { marketplaceId: string; pluginName: string },
  marketplaces: readonly MarketplaceInfo[],
  harness: ModelHarness,
): Promise<PluginResolvedPath | null> {
  const preferences = await readPreferencesFile();
  return resolvePluginSelection(
    selection.marketplaceId,
    selection.pluginName,
    marketplaces,
    [],
    false,
    harness === 'codex' ? 'codex-session' : 'claude-session',
    new Set(preferences.codexCompatDisabledPlugins ?? []),
  );
}

export async function isConfiguredPromptPluginUsable(
  selection: { marketplaceId: string; pluginName: string },
  marketplaces: readonly MarketplaceInfo[],
  providerType: AgentProviderType,
): Promise<boolean> {
  const preferences = await readPreferencesFile();
  const resolved = await resolvePluginSelection(
    selection.marketplaceId,
    selection.pluginName,
    marketplaces,
    [],
    false,
    providerType === 'codex'
      ? 'codex-session'
      : providerType === 'antigravity'
        ? 'antigravity-session'
        : providerType === 'opencode'
          ? 'opencode-session'
          : providerType === 'copilot'
            ? 'copilot-session'
            : providerType === 'cursor'
              ? 'cursor-session'
              : 'claude-session',
    new Set(preferences.codexCompatDisabledPlugins ?? []),
  );
  return resolved !== null;
}

async function canKeepBoundPluginCopy(
  plugin: Pick<PluginInfo, 'name' | 'provenance' | 'externalSource'>,
  cachePath: string,
  warnings: string[],
): Promise<boolean> {
  if (await isUsablePluginCopyAsync(cachePath, plugin.provenance)) return true;
  if (
    plugin.provenance &&
    plugin.externalSource?.url &&
    matchPluginSources(
      plugin.provenance.sourceUrl,
      plugin.externalSource.url,
      plugin.provenance.sourceIdentityComplete === true,
    ) === 'different'
  ) {
    warnings.push(
      `Plugin "${plugin.name}" couldn't be verified, so its installed copy will be used. Its source changed or couldn't be confirmed; update it from the plugin catalog to replace it.`,
    );
    return true;
  }
  return false;
}

async function automaticallyInstallPlugin(
  marketplaceId: string,
  plugin: PluginInfo,
  sourceUrl: string,
  remoteSourceRestricted: boolean | undefined,
  userMutationGeneration: number,
): ReturnType<typeof installPlugin> {
  const repairIdentity = await resolvePluginRepairIdentity(
    marketplaceId,
    plugin,
    userMutationGeneration,
  );
  return installPluginForPrincipal(
    {
      remote: remoteSourceRestricted === true,
      marketplaceId,
      pluginName: plugin.name,
      sourceUrl,
    },
    (id, name, url, options) =>
      installPlugin(id, name, url, {
        ...options,
        automaticRepair: true,
        ...(repairIdentity && {
          repairIdentity: { ...repairIdentity, sourceUrl },
        }),
      }),
    () => Promise.resolve(sourceUrl),
  );
}

export async function resolvePluginInfoPath(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
  warnings: string[],
  installExternalPlugins: boolean,
  provider?: 'claude' | 'codex',
): Promise<string | null> {
  const facets = getPluginFacets(plugin, marketplace);
  if (provider) {
    const facet = facets[provider];
    if (!facet) {
      warnings.push(`Plugin "${plugin.name}" has no native ${provider} facet.`);
      return null;
    }
    return resolveFacetPath(
      plugin,
      facet,
      marketplace,
      warnings,
      installExternalPlugins,
    );
  }
  if (facets.claude) {
    return resolveFacetPath(
      plugin,
      facets.claude,
      marketplace,
      warnings,
      installExternalPlugins,
    );
  }
  if (facets.codex) {
    return resolveFacetPath(plugin, facets.codex, marketplace, warnings, false);
  }

  const userMutationGeneration = getPluginUserMutationGeneration();
  if (
    plugin.cachePath &&
    fs.existsSync(plugin.cachePath) &&
    (await canKeepBoundPluginCopy(plugin, plugin.cachePath, warnings))
  ) {
    return plugin.cachePath;
  }

  if (plugin.sourcePath && !plugin.externalSource) {
    const resolved = path.resolve(
      marketplace.installLocation,
      plugin.sourcePath,
    );
    if (!isPathInside(marketplace.installLocation, resolved)) {
      warnings.push(
        `Plugin "${plugin.name}" path escapes marketplace root, skipping.`,
      );
      return null;
    }
    if (
      fs.existsSync(resolved) &&
      (await isUsablePluginCopyAsync(resolved, plugin.provenance))
    ) {
      return resolved;
    }
    warnings.push(`Local plugin path does not exist: ${resolved}`);
    return null;
  }

  if (plugin.externalSource?.url) {
    if (!installExternalPlugins) {
      warnings.push(
        `External plugin "${plugin.name}" is not installed locally; skipping. Install or update it from the plugin catalog before using it in chat.`,
      );
      return null;
    }

    try {
      const result = await automaticallyInstallPlugin(
        marketplace.id,
        plugin,
        plugin.externalSource.url,
        plugin.provenance?.remoteSourceRestricted,
        userMutationGeneration,
      );
      if (result.success && result.data?.cachePath) {
        return result.data.cachePath;
      }

      warnings.push(
        `Failed to install external plugin "${plugin.name}": ${
          result.success ? 'no cache path' : result.error
        }`,
      );
    } catch (error: unknown) {
      warnings.push(
        `Error installing external plugin "${plugin.name}": ${String(error)}`,
      );
    }
  }

  return null;
}

function getPluginFacets(
  plugin: PluginInfo,
  marketplace: MarketplaceInfo,
): PluginInfo['facets'] {
  if (plugin.facets) {
    return plugin.facets;
  }

  const legacy = plugin as PluginInfo & {
    externalSource?: { url?: string; sha?: string } | null;
    cachePath?: string | null;
    cachedAt?: string | null;
  };
  const legacyInstallLocation =
    legacy.cachePath ??
    (plugin.sourcePath && !legacy.externalSource
      ? path.resolve(marketplace.installLocation, plugin.sourcePath)
      : '');
  return {
    claude: {
      provider: 'claude',
      mode: 'native',
      name: plugin.name,
      description: plugin.description ?? '',
      version: plugin.version ?? '',
      author: plugin.author ?? '',
      category: plugin.category ?? '',
      homepage: plugin.homepage ?? '',
      installLocation: legacyInstallLocation,
      sourcePath: plugin.sourcePath ?? '',
      externalSource: legacy.externalSource?.url
        ? {
            source: 'github',
            url: legacy.externalSource.url,
            sha: legacy.externalSource.sha,
          }
        : undefined,
      cachePath: legacy.cachePath ?? undefined,
      cachedAt: legacy.cachedAt ?? undefined,
      provenance: plugin.provenance,
      details: plugin.details,
    },
  };
}

async function resolveFacetPath(
  plugin: PluginInfo,
  facet: PluginProviderFacet,
  marketplace: MarketplaceInfo,
  warnings: string[],
  installExternalPlugins: boolean,
  userMutationGeneration = getPluginUserMutationGeneration(),
): Promise<string | null> {
  const externalSource = facet.externalSource;
  const externalSourceUrl =
    externalSource &&
    typeof externalSource === 'object' &&
    'url' in externalSource
      ? externalSource.url
      : undefined;

  if (
    facet.cachePath &&
    fs.existsSync(facet.cachePath) &&
    (await canKeepBoundPluginCopy(facet, facet.cachePath, warnings))
  ) {
    return facet.cachePath;
  }
  if (
    !externalSourceUrl &&
    facet.installLocation &&
    fs.existsSync(facet.installLocation) &&
    (await isUsablePluginCopyAsync(facet.installLocation, facet.provenance))
  ) {
    return facet.installLocation;
  }

  if (facet.sourcePath) {
    const resolved = path.isAbsolute(facet.sourcePath)
      ? path.resolve(facet.sourcePath)
      : path.resolve(marketplace.installLocation, facet.sourcePath);
    if (
      !path.isAbsolute(facet.sourcePath) &&
      !isPathInside(marketplace.installLocation, resolved)
    ) {
      warnings.push(
        `Plugin "${plugin.name}" path escapes marketplace root, skipping.`,
      );
      return null;
    }
    if (
      fs.existsSync(resolved) &&
      (await isUsablePluginCopyAsync(resolved, facet.provenance))
    ) {
      return resolved;
    }
  }

  if (externalSourceUrl) {
    if (!installExternalPlugins) {
      warnings.push(
        `External plugin "${plugin.name}" is not installed locally; skipping. Install or update it from the plugin catalog before using it in chat.`,
      );
      return null;
    }

    try {
      const result = await automaticallyInstallPlugin(
        marketplace.id,
        plugin,
        externalSourceUrl,
        facet.provenance?.remoteSourceRestricted ??
          plugin.provenance?.remoteSourceRestricted,
        userMutationGeneration,
      );
      if (result.success && result.data?.cachePath) {
        return result.data.cachePath;
      }
      warnings.push(
        `Failed to install external plugin "${plugin.name}": ${
          result.success ? 'no cache path' : result.error
        }`,
      );
    } catch (error: unknown) {
      warnings.push(
        `Error installing external plugin "${plugin.name}": ${String(error)}`,
      );
    }
  }

  warnings.push(
    `${MISSING_PLUGIN_PATH_WARNING_PREFIX} ${
      facet.sourcePath || facet.installLocation
    }`,
  );
  return null;
}

function readSkillDescription(skillMdPath: string): string {
  return readSkillMetadata(skillMdPath).description;
}

function readSkillMetadata(skillMdPath: string): {
  description: string;
  userInvocable: boolean;
} {
  const skillMd = safeReadText(skillMdPath);
  const frontmatter = skillMd
    ? parseFrontmatter<ParsedFrontmatter>(skillMd)
    : undefined;
  return {
    description: frontmatter?.description?.trim() ?? '',
    userInvocable: frontmatter?.['user-invocable'] !== false,
  };
}

function deduplicateName(
  baseName: string,
  usedNames: Map<string, number>,
): string {
  if (!usedNames.has(baseName)) {
    usedNames.set(baseName, 1);
    return baseName;
  }

  const counter = usedNames.get(baseName) ?? 1;
  usedNames.set(baseName, counter + 1);
  return `${baseName}-${counter}`;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.every((entry) => typeof entry === 'string') ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) {
    return false;
  }
  return Object.values(value).every((entry) => typeof entry === 'string');
}
