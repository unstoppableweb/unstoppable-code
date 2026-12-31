import * as fs from 'node:fs';
import type { McpServerFile } from '@canopy/execution-engine/types/mcp-servers';
import {
  isMcpServerVaultSlot,
  type McpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import {
  MCP_OAUTH_CLIENT_SECRET_SLOT,
  SAFE_MCP_SERVER_ID_RE,
  mapMcpServerStoredSecretValues,
  mcpServerRedactedForRevision,
  mcpServerStoredSecretSlots,
} from '@canopy/core-runtime/node/catalog/mcp-server-security';
import { normalizeMcpServerFile } from '@canopy/execution-engine/types/mcp-servers';
import {
  MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
  storedSecretRef,
} from '@canopy/core-runtime/node/execution-secrets';

export type StandaloneMcpValuesPurpose =
  | 'mcp.upstream.forward'
  | 'harness.spawnEnv';

export interface PendingStandaloneMcpServer {
  readonly name: string;
  readonly serverId: string;
  readonly configId: string;
  readonly file: McpServerFile;
  readonly purpose: StandaloneMcpValuesPurpose;
  readonly slots: readonly string[];
  readonly filePath: string;
  readonly ambiguous: boolean;
}

export interface PendingStandaloneMcpServers {
  readonly names: readonly string[];
  readonly servers: readonly PendingStandaloneMcpServer[];
}

export interface StandaloneMcpValuesRequest {
  readonly purpose: StandaloneMcpValuesPurpose;
  readonly serverId: string;
  readonly slots: readonly string[];
}

export type StandaloneMcpSlotRead =
  | { readonly status: 'ok'; readonly value: string }
  | { readonly status: 'missing' }
  | { readonly status: 'unsupported' };

export type StandaloneMcpValuesAnswer =
  | {
      readonly kind: 'read';
      readonly slots: ReadonlyMap<string, StandaloneMcpSlotRead>;
    }
  | { readonly kind: 'failed'; readonly message: string };

export type StandaloneMcpValuesReader = (
  requests: readonly StandaloneMcpValuesRequest[],
  signal?: AbortSignal,
) => Promise<readonly StandaloneMcpValuesAnswer[]>;

export interface StandaloneMcpValuesUnavailable {
  readonly name: string;
  readonly serverId: string;
  readonly message: string;
}

export interface FilledStandaloneMcpServers {
  readonly mcpServers: Record<string, unknown>;
  readonly valuesUnavailable: readonly StandaloneMcpValuesUnavailable[];
}

export const STANDALONE_MCP_VALUE_TOO_LONG =
  "One of this server's saved values is too long to use. Shorten it in the server's settings.";
export const STANDALONE_MCP_SETTINGS_CHANGED =
  "This server's settings changed while it was starting. Try again.";
export const STANDALONE_MCP_SETTINGS_DAMAGED =
  "This server's saved settings are damaged. Remove the server and add it again.";
export const STANDALONE_MCP_VALUES_UNREADABLE =
  "This server's saved secrets couldn't be read. Try again.";

export function buildClaudeMcpServerConfig(
  file: McpServerFile,
  configId: string,
): Record<string, unknown> | null {
  const definition = file.server.definition;
  const config = file.server.configs.find((entry) => entry.id === configId);
  if (!config?.enabled) {
    return null;
  }
  if (definition.type === 'http') {
    if (!definition.url) {
      return null;
    }
    return {
      type: 'http',
      url: definition.url,
      headers: {
        ...(definition.headers ?? {}),
        ...(config.extraHeaders ?? {}),
        ...(config.authToken
          ? { Authorization: `Bearer ${config.authToken}` }
          : {}),
      },
    };
  }
  if (!definition.command) {
    return null;
  }
  return {
    type: 'stdio',
    command: definition.command,
    args: [...(definition.args ?? []), ...(config.extraArgs ?? [])],
    env: config.envVars,
  };
}

export function standaloneMcpMarkedSlots(
  serverId: string,
  file: McpServerFile,
  configId: string,
  marked: McpServerVaultSlots,
): { readonly slots: string[]; readonly ambiguous: boolean } {
  const { server } = file;
  const config = server.configs.find((entry) => entry.id === configId);
  if (!config) return { slots: [], ambiguous: false };
  const sent = new Set<string>(
    server.definition.type === 'http'
      ? [
          ...Object.keys(server.definition.headers ?? {}).map(
            (name) => `definition/headers/${name}`,
          ),
          ...Object.keys(config.extraHeaders).map(
            (name) => `config/${config.id}/extraHeaders/${name}`,
          ),
          ...(config.authToken !== undefined
            ? [`config/${config.id}/authToken`]
            : []),
        ]
      : Object.keys(config.envVars).map(
          (key) => `config/${config.id}/envVars/${key}`,
        ),
  );
  const refOf = (slot: string): string =>
    storedSecretRef('mcp.server', serverId, slot);
  const named = new Map<string, number>();
  for (const { slot } of mcpServerStoredSecretSlots(server)) {
    const ref = refOf(slot);
    named.set(ref, (named.get(ref) ?? 0) + 1);
  }
  const slots = [
    ...new Set(
      mcpServerStoredSecretSlots({ ...server, configs: [config] })
        .filter(
          ({ slot, value }) =>
            slot !== MCP_OAUTH_CLIENT_SECRET_SLOT &&
            sent.has(slot) &&
            value.length === 0 &&
            isMcpServerVaultSlot(marked, slot),
        )
        .map(({ slot }) => slot),
    ),
  ];
  return {
    slots,
    ambiguous: slots.some((slot) => (named.get(refOf(slot)) ?? 0) > 1),
  };
}

function readAgainFromDisk(filePath: string): Promise<string | undefined> {
  return fs.promises.readFile(filePath, 'utf8').catch(() => undefined);
}

export function standaloneMcpConfigRevision(
  file: McpServerFile,
  configId: string,
): string {
  const { definition, configs } = mcpServerRedactedForRevision(file.server);
  return JSON.stringify([
    definition,
    configs.find((config) => config.id === configId) ?? null,
  ]);
}

function parsedRevision(
  text: string | undefined,
  serverId: string,
  configId: string,
): string | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return standaloneMcpConfigRevision(
      normalizeMcpServerFile(parsed, serverId),
      configId,
    );
  } catch {
    return undefined;
  }
}

function daemonReadable({
  serverId,
  file,
}: PendingStandaloneMcpServer): boolean {
  const ids = file.server.configs.map((config) => config.id);
  return (
    serverId.length <= 256 &&
    SAFE_MCP_SERVER_ID_RE.test(serverId) &&
    file.server.definition.id === serverId &&
    new Set(ids).size === ids.length
  );
}

export async function fillStandaloneMcpValues(
  resolved: {
    readonly mcpServers: Record<string, unknown>;
    readonly pendingStandaloneMcpServers?: PendingStandaloneMcpServers;
  },
  reader: StandaloneMcpValuesReader | undefined,
  options: {
    readonly signal?: AbortSignal;
    readonly readAgain?: (filePath: string) => Promise<string | undefined>;
  } = {},
): Promise<FilledStandaloneMcpServers> {
  const pending = resolved.pendingStandaloneMcpServers;
  const servers = (pending?.servers ?? []).filter(
    ({ name }) =>
      !Object.prototype.hasOwnProperty.call(resolved.mcpServers, name),
  );
  if (!pending)
    return { mcpServers: resolved.mcpServers, valuesUnavailable: [] };
  const valuesUnavailable: StandaloneMcpValuesUnavailable[] = [];
  const skip = (server: PendingStandaloneMcpServer, message: string): void => {
    valuesUnavailable.push({
      name: server.name,
      serverId: server.serverId,
      message,
    });
  };
  const asked = servers.filter((server) => {
    if (!reader) return true;
    if (!daemonReadable(server)) {
      skip(server, STANDALONE_MCP_SETTINGS_DAMAGED);
      return false;
    }
    if (!server.ambiguous) return true;
    skip(server, MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR);
    return false;
  });
  let answers: readonly StandaloneMcpValuesAnswer[] = [];
  if (!reader) {
    for (const server of asked)
      skip(server, MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR);
  } else if (asked.length > 0) {
    try {
      answers = await reader(
        asked.map(({ purpose, serverId, slots }) => ({
          purpose,
          serverId,
          slots,
        })),
        options.signal,
      );
    } catch {
      options.signal?.throwIfAborted();
      answers = asked.map(() => ({
        kind: 'failed',
        message: STANDALONE_MCP_VALUES_UNREADABLE,
      }));
    }
  }
  options.signal?.throwIfAborted();
  const readAgain = options.readAgain ?? readAgainFromDisk;
  const filled = new Map<string, Record<string, unknown>>();
  if (reader) {
    for (const [index, server] of asked.entries()) {
      const answer = answers[index];
      if (!answer) {
        skip(server, STANDALONE_MCP_VALUES_UNREADABLE);
        continue;
      }
      if (answer.kind === 'failed') {
        skip(server, answer.message);
        continue;
      }
      const values = new Map<string, string>();
      let failure: string | undefined;
      for (const slot of server.slots) {
        const read = answer.slots.get(slot);
        if (read?.status === 'ok') values.set(slot, read.value);
        else if (read?.status === 'unsupported')
          failure ??= STANDALONE_MCP_VALUE_TOO_LONG;
        else failure = MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR;
      }
      if (failure) {
        skip(server, failure);
        continue;
      }
      const again = parsedRevision(
        await readAgain(server.filePath),
        server.serverId,
        server.configId,
      );
      if (again !== standaloneMcpConfigRevision(server.file, server.configId)) {
        skip(server, STANDALONE_MCP_SETTINGS_CHANGED);
        continue;
      }
      const config = buildClaudeMcpServerConfig(
        {
          ...server.file,
          server: mapMcpServerStoredSecretValues(
            server.file.server,
            ({ slot, value }) => values.get(slot) ?? value,
          ),
        },
        server.configId,
      );
      if (!config) {
        skip(server, STANDALONE_MCP_SETTINGS_CHANGED);
        continue;
      }
      filled.set(server.name, config);
    }
  }
  const entries: [string, unknown][] = [];
  const placed = new Set<string>();
  for (const name of pending.names) {
    if (placed.has(name)) continue;
    const server = Object.prototype.hasOwnProperty.call(
      resolved.mcpServers,
      name,
    )
      ? resolved.mcpServers[name]
      : filled.get(name);
    if (server === undefined) continue;
    entries.push([name, server]);
    placed.add(name);
  }
  for (const [name, server] of Object.entries(resolved.mcpServers))
    if (!placed.has(name)) entries.push([name, server]);
  return { mcpServers: Object.fromEntries(entries), valuesUnavailable };
}
