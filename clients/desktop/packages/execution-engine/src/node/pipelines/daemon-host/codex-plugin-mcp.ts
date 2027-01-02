import {
  isCodexConfig,
  type CodexConfig,
} from '@canopy/execution-engine/lib/codex-model-config';
import type { CodexCapabilityStore } from '../../codex-runtime/capability-store';
import type { CodexHttpMcpProxyService } from '../../codex-runtime/http-mcp-proxy';
import { pluginMcpServerContentHash } from '../../plugins/plugin-mcp-content-hash';
import {
  resolveCodexPluginMcpServers,
  type CodexPluginMcpSource,
  type ResolvedPluginRuntime,
} from '../../plugins/plugin-resolver';
import type { ChatTabPluginSelections } from '@canopy/execution-engine/execution-types';
import type { ResolvedPipelinePluginCollectionSnapshot } from '@canopy/execution-engine/types/pipeline';
import type { CodexPipelinePluginResolution } from '../codex-pipeline-prompt';
import { CURATED_PLUGIN_MARKETPLACE_ID } from '@canopy/execution-engine/types/plugins';
import { codexPluginMcpSnapshotKey } from '../../codex-runtime/capability-fingerprint';
import type { OwnerMcpCredentials } from './owner-mcp-credentials';
import type { CodexPluginSourceFacts } from './codex-plugin-admission';
import { mcpHttpAuthTargetKey } from '@canopy/execution-engine/lib/mcp-http-auth';

export const DAEMON_CODEX_PLUGINS_UNAVAILABLE =
  'Workflow plugins are not available here.';

export interface DaemonCodexPluginMcpBindSource {
  readonly marketplaceId: string;
  readonly pluginName: string;
  readonly serverName: string;
  readonly contentHash: string;
}

export interface DaemonCodexPluginMcpPorts {
  bind(
    source: DaemonCodexPluginMcpBindSource,
    options?: {
      readonly staleRef?: string;
    },
  ): Promise<string | null>;
  readonly proxy: CodexHttpMcpProxyService;
  readonly credentials: OwnerMcpCredentials;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toolPolicy(server: CodexConfig): CodexConfig {
  const policy: CodexConfig = {};
  for (const key of [
    'enabled',
    'enabled_tools',
    'disabled_tools',
    'default_tools_approval_mode',
    'tools',
  ])
    if (server[key] !== undefined) policy[key] = server[key];
  if (server.enabled !== false) policy.required = false;
  return policy;
}

const CREDENTIAL_HEADER_FIELDS = [
  'headers',
  'http_headers',
  'env_http_headers',
  'bearer_token_env_var',
] as const;

function declaresCredentialHeaders(
  declaration: Readonly<Record<string, unknown>>,
): boolean {
  return CREDENTIAL_HEADER_FIELDS.some(
    (field) => declaration[field] !== undefined,
  );
}

function servedAs(
  server: unknown,
  source: CodexPluginMcpSource | undefined,
): 'stdio' | 'http' | null {
  if (!source || !isCodexConfig(server)) return null;
  if (server.type === 'stdio')
    return typeof server.command === 'string' &&
      !(isRecord(server.env) && Object.keys(server.env).length > 0)
      ? 'stdio'
      : null;
  return server.type === 'http' &&
    typeof server.url === 'string' &&
    server.url === source.declaration.url &&
    source.marketplaceId !== CURATED_PLUGIN_MARKETPLACE_ID &&
    !declaresCredentialHeaders(source.declaration) &&
    !(isRecord(server.headers) && Object.keys(server.headers).length > 0)
    ? 'http'
    : null;
}

export function codexPluginSelectionsServableInDaemon(
  selections: ChatTabPluginSelections,
  standaloneMcpServers?: Readonly<Record<string, unknown>>,
): boolean {
  if (selections.collectionIds.length > 0) return false;
  if (selections.skillRefs.length > 0) return false;
  if ((selections.mcpServerRefs?.length ?? 0) > 0) return false;
  if (Object.keys(standaloneMcpServers ?? {}).length > 0) return false;
  const {
    mcpServers,
    codexPluginMcpSources,
    compatibilityPlugins,
    unresolvedPlugins,
    disabledMcpServers,
  } = resolveCodexPluginMcpServers(selections);
  if (compatibilityPlugins || unresolvedPlugins || disabledMcpServers)
    return false;
  return Object.entries(mcpServers).every(
    ([name, server]) => servedAs(server, codexPluginMcpSources[name]) !== null,
  );
}

export interface CodexPluginHttpServer {
  readonly url: string;
  readonly marketplaceId: string;
  readonly pluginName: string;
  readonly serverName: string;
}

export function codexPluginHttpServers(
  selections: ChatTabPluginSelections,
): CodexPluginHttpServer[] {
  const { mcpServers, codexPluginMcpSources } =
    resolveCodexPluginMcpServers(selections);
  return Object.entries(mcpServers).flatMap(([name, server]) => {
    const source = codexPluginMcpSources[name];
    return source &&
      isCodexConfig(server) &&
      server.type === 'http' &&
      typeof server.url === 'string'
      ? [
          {
            url: server.url,
            marketplaceId: source.marketplaceId,
            pluginName: source.pluginName,
            serverName: source.serverName,
          },
        ]
      : [];
  });
}

export function codexPluginSourceFacts(
  selections: ChatTabPluginSelections,
  standaloneMcpServers?: Readonly<Record<string, unknown>>,
): CodexPluginSourceFacts {
  return {
    servable: codexPluginSelectionsServableInDaemon(
      selections,
      standaloneMcpServers,
    ),
    httpServers: codexPluginHttpServers(selections).map((server) => ({
      target: mcpHttpAuthTargetKey({
        kind: 'plugin',
        marketplaceId: server.marketplaceId,
        pluginName: server.pluginName,
        serverName: server.serverName,
      }),
      identity: JSON.stringify([
        server.marketplaceId,
        server.pluginName,
        server.serverName,
        server.url,
      ]),
    })),
    overrides: (selections.mcpHttpAuthPreferences ?? []).map((preference) => ({
      target: mcpHttpAuthTargetKey(preference.target),
      handler: preference.handler,
    })),
  };
}

export function codexServablePluginCollections(
  snapshots: Readonly<Record<string, ResolvedPipelinePluginCollectionSnapshot>>,
): ReadonlySet<string> {
  const servable = new Set<string>();
  for (const [id, snapshot] of Object.entries(snapshots))
    if (
      codexPluginSelectionsServableInDaemon(
        snapshot.selections,
        snapshot.mcpServers,
      )
    )
      servable.add(id);
  return servable;
}

export async function daemonCodexPluginResolution(
  resolved: ResolvedPluginRuntime,
  routeSessionId: string,
  ports: DaemonCodexPluginMcpPorts,
): Promise<CodexPipelinePluginResolution> {
  const sources = resolved.codexPluginMcpSources ?? {};
  const codexMcpServers: CodexConfig = {};
  const ids: string[] = [];
  for (const [name, server] of Object.entries(resolved.mcpServers)) {
    const source: CodexPluginMcpSource | undefined = sources[name];
    const kind = servedAs(server, source);
    if (kind === null || !source || !isCodexConfig(server))
      throw new Error(DAEMON_CODEX_PLUGINS_UNAVAILABLE);
    if (kind === 'stdio') {
      codexMcpServers[name] = {
        command: server.command,
        ...(Array.isArray(server.args) && { args: server.args }),
        ...(typeof server.cwd === 'string' && { cwd: server.cwd }),
        ...toolPolicy(server),
      };
      continue;
    }
    if (typeof server.url !== 'string')
      throw new Error(DAEMON_CODEX_PLUGINS_UNAVAILABLE);
    const contentHash = pluginMcpServerContentHash(source.declaration);
    const bindSource = {
      marketplaceId: source.marketplaceId,
      pluginName: source.pluginName,
      serverName: source.serverName,
      contentHash,
    };
    const routeRef = await ports.bind(bindSource);
    const lease = await ports.proxy.registerRoute({
      ownerId: routeSessionId,
      upstreamUrl: server.url,
      ...(routeRef !== null && {
        authorizer: {
          credentials: ports.credentials,
          credential: ports.credentials.register(routeRef, (staleRef) =>
            ports.bind(bindSource, { staleRef }),
          ),
        },
      }),
    });
    codexMcpServers[name] = { url: lease.url, ...toolPolicy(server) };
    ids.push(
      `${name}:${codexPluginMcpSnapshotKey({
        marketplaceId: source.marketplaceId,
        pluginName: source.pluginName,
        serverName: source.serverName,
        declaration: source.declaration,
        oauthRequired: routeRef !== null,
      })}`,
    );
  }
  authorityIds.set(codexMcpServers, ids.sort());
  return {
    warnings: resolved.warnings,
    selectedCapabilityRoots: resolved.selectedCapabilityRoots,
    codexMcpServers,
  };
}

const authorityIds = new WeakMap<CodexConfig, string[]>();
const legacyAuthorityIds = new WeakMap<CodexConfig, string[]>();

export function daemonCodexMcpAuthorityIds(servers: CodexConfig): string[] {
  return [...(authorityIds.get(servers) ?? [])];
}

export function daemonCodexLegacyMcpAuthorityIds(
  servers: CodexConfig,
): string[] {
  return [
    ...(legacyAuthorityIds.get(servers) ?? authorityIds.get(servers) ?? []),
  ];
}

export async function ownerCodexPluginResolution(
  answer: {
    readonly resolved: {
      readonly rootContentIds: readonly string[];
      readonly mcpAuthorityIds: readonly string[];
      readonly legacyMcpAuthorityIds: readonly string[];
      readonly warnings: readonly string[];
    } | null;
  },
  mcpServers: unknown,
  store: Pick<CodexCapabilityStore, 'selectPublishedRoots'>,
): Promise<CodexPipelinePluginResolution> {
  const { resolved } = answer;
  if (resolved === null || !isCodexConfig(mcpServers))
    throw new Error(DAEMON_CODEX_PLUGINS_UNAVAILABLE);
  const codexMcpServers: CodexConfig = { ...mcpServers };
  authorityIds.set(codexMcpServers, [...resolved.mcpAuthorityIds]);
  legacyAuthorityIds.set(codexMcpServers, [...resolved.legacyMcpAuthorityIds]);
  return {
    warnings: resolved.warnings,
    selectedCapabilityRoots: await store.selectPublishedRoots(
      resolved.rootContentIds,
    ),
    codexMcpServers,
  };
}
