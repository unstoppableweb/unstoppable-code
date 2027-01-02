import type {
  McpServerConfigData,
  McpServerData,
  McpServerDataView,
  McpServerDefinitionData,
  McpServerDefinitionView,
  McpServerFile,
  McpServerFileView,
} from '@canopy/execution-engine/types/mcp-servers';
import { sanitizeEnvVars } from '@canopy/execution-engine/lib/mcp-security';
import { classifyError } from '@canopy/protocol/app-errors';
import {
  isStoredSecretValue,
  type SecretValueInput,
} from '@canopy/execution-engine/types/stored-secrets';
import {
  ExecutionSecretSourceUnavailableError,
  MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
  MCP_SERVER_SECRETS_UNAVAILABLE_REPAIR,
} from '@canopy/core-runtime/node/execution-secrets';
import { mcpServerHasUnfilledVaultSlot } from '@canopy/core-runtime/node/catalog/mcp-server-security';
import {
  isMcpServerVaultSlot,
  NO_MCP_SERVER_VAULT_SLOTS,
  type McpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import {
  createStoredSecretResolver,
  StoredSecretError,
  storedSecretRef,
  type StoredSecretResolver,
  type StoredSecretSlot,
  toStoredSecretValue,
} from '../lib/stored-secrets';

function origin(url: string | undefined): string | null {
  if (url === undefined || url.trim().length === 0) return null;
  try {
    return new URL(url.trim()).origin;
  } catch {
    return url.trim();
  }
}

function httpDestination<S>(definition: McpServerDefinitionData<S>): string {
  return JSON.stringify([
    'http',
    origin(definition.url),
    origin(definition.oauth?.authorizationUrl),
    origin(definition.oauth?.tokenUrl),
  ]);
}

function commandDestination<S>(
  definition: McpServerDefinitionData<S>,
  config: Pick<McpServerConfigData<S>, 'extraArgs'>,
): string {
  return JSON.stringify([
    'command',
    definition.command ?? null,
    definition.args ?? [],
    config.extraArgs,
  ]);
}

function configDestination<S>(
  definition: McpServerDefinitionData<S>,
  config: Pick<McpServerConfigData<S>, 'extraArgs'>,
): string {
  return definition.type === 'command'
    ? commandDestination(definition, config)
    : httpDestination(definition);
}

export const MCP_OAUTH_CLIENT_SECRET_SLOT = 'definition/oauth/clientSecret';

const slots = {
  header: (name: string): string => `definition/headers/${name}`,
  clientSecret: MCP_OAUTH_CLIENT_SECRET_SLOT,
  envVar: (configId: string, key: string): string =>
    `config/${configId}/envVars/${key}`,
  extraHeader: (configId: string, name: string): string =>
    `config/${configId}/extraHeaders/${name}`,
  authToken: (configId: string): string => `config/${configId}/authToken`,
};

function mapRecord<A, B>(
  record: Record<string, A> | undefined,
  map: (key: string, value: A) => B,
): Record<string, B> | undefined {
  if (record === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => [key, map(key, value)]),
  );
}

export function projectMcpServerData(
  server: McpServerData,
  marked: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): McpServerDataView {
  const id = server.definition.id;
  const project = (slot: string, value: string): SecretValueInput =>
    value.length === 0 && isMcpServerVaultSlot(marked, slot)
      ? { kind: 'stored-secret', ref: storedSecretRef('mcp.server', id, slot) }
      : toStoredSecretValue('mcp.server', id, slot, value);
  const { definition } = server;
  const headers = mapRecord(definition.headers, (name, value) =>
    project(slots.header(name), value),
  );
  const projectedDefinition: McpServerDefinitionView = {
    ...definition,
    ...(headers !== undefined ? { headers } : {}),
    ...(definition.oauth !== undefined
      ? {
          oauth: {
            ...definition.oauth,
            ...(definition.oauth.clientSecret !== undefined
              ? {
                  clientSecret: project(
                    slots.clientSecret,
                    definition.oauth.clientSecret,
                  ),
                }
              : {}),
          },
        }
      : {}),
  };
  return {
    definition: projectedDefinition,
    configs: server.configs.map((config) => ({
      ...config,
      envVars:
        mapRecord(config.envVars, (key, value) =>
          project(slots.envVar(config.id, key), value),
        ) ?? {},
      extraHeaders:
        mapRecord(config.extraHeaders, (name, value) =>
          project(slots.extraHeader(config.id, name), value),
        ) ?? {},
      ...(config.authToken !== undefined
        ? { authToken: project(slots.authToken(config.id), config.authToken) }
        : {}),
    })),
  };
}

export function projectMcpServerFile(
  file: McpServerFile,
  marked: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): McpServerFileView {
  return {
    version: file.version,
    server: projectMcpServerData(file.server, marked),
  };
}

function storedSlots(server: McpServerData): StoredSecretSlot[] {
  const { definition } = server;
  const result: StoredSecretSlot[] = [];
  const http = httpDestination(definition);
  for (const [name, value] of Object.entries(definition.headers ?? {}))
    result.push({ slot: slots.header(name), value, destination: http });
  if (definition.oauth?.clientSecret !== undefined)
    result.push({
      slot: slots.clientSecret,
      value: definition.oauth.clientSecret,
      destination: http,
    });
  for (const config of server.configs) {
    const destination = configDestination(definition, config);
    for (const [key, value] of Object.entries(config.envVars ?? {}))
      result.push({ slot: slots.envVar(config.id, key), value, destination });
    for (const [name, value] of Object.entries(config.extraHeaders ?? {}))
      result.push({
        slot: slots.extraHeader(config.id, name),
        value,
        destination,
      });
    if (config.authToken !== undefined)
      result.push({
        slot: slots.authToken(config.id),
        value: config.authToken,
        destination,
      });
  }
  return result;
}

export function mcpServerStoredSecretSlots(
  server: McpServerData,
): StoredSecretSlot[] {
  return storedSlots(server);
}

export function requireMcpServerFileValues(
  file: McpServerFile,
  marked: McpServerVaultSlots,
): McpServerFile {
  if (mcpServerHasUnfilledVaultSlot(file.server, marked))
    throw classifyError(
      new ExecutionSecretSourceUnavailableError(
        MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
        MCP_SERVER_SECRETS_UNAVAILABLE_REPAIR,
      ),
      'external.credential_store_unavailable',
    );
  return file;
}

export function mcpServerValuesRefusal(
  file: McpServerFile,
  marked: McpServerVaultSlots,
): string | undefined {
  try {
    requireMcpServerFileValues(file, marked);
    return undefined;
  } catch (error) {
    if (error instanceof ExecutionSecretSourceUnavailableError)
      return error.message;
    throw error;
  }
}

export type DeviceMcpExecutionUse = 'http' | 'command';

function sendsToken(
  config: McpServerConfigData,
  marked: McpServerVaultSlots,
): boolean {
  if (config.authToken === undefined) return false;
  return (
    config.authToken.length > 0 ||
    isMcpServerVaultSlot(marked, slots.authToken(config.id))
  );
}

function executionSlotsOf(
  definition: McpServerDefinitionData,
  config: McpServerConfigData,
  use: DeviceMcpExecutionUse,
  marked: McpServerVaultSlots,
): string[] {
  if (use === 'command')
    return Object.keys(sanitizeEnvVars(config.envVars)).map((key) =>
      slots.envVar(config.id, key),
    );
  const bearer = sendsToken(config, marked);
  const sent = (name: string): boolean => !(bearer && name === 'Authorization');
  const extra = new Set(Object.keys(config.extraHeaders));
  return [
    ...Object.keys(definition.headers ?? {})
      .filter((name) => !extra.has(name) && sent(name))
      .map(slots.header),
    ...Object.keys(config.extraHeaders)
      .filter(sent)
      .map((name) => slots.extraHeader(config.id, name)),
    ...(bearer ? [slots.authToken(config.id)] : []),
  ];
}

export function deviceMcpExecutionSlots(
  server: McpServerData,
  configId: string,
  use: DeviceMcpExecutionUse,
  marked: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): string[] {
  const config = server.configs.find((candidate) => candidate.id === configId);
  if (!config) return [];
  const wanted = new Set(
    executionSlotsOf(server.definition, config, use, marked),
  );
  return [
    ...new Set(
      mcpServerStoredSecretSlots({ ...server, configs: [config] })
        .map(({ slot }) => slot)
        .filter((slot) => slot !== MCP_OAUTH_CLIENT_SECRET_SLOT)
        .filter((slot) => wanted.has(slot)),
    ),
  ];
}

export function deviceMcpExecutionSlotsAmbiguous(
  server: McpServerData,
  configId: string,
  use: DeviceMcpExecutionUse,
  marked: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): boolean {
  const refOf = (slot: string): string =>
    storedSecretRef('mcp.server', server.definition.id, slot);
  const named = new Map<string, number>();
  for (const { slot } of mcpServerStoredSecretSlots(server)) {
    const ref = refOf(slot);
    named.set(ref, (named.get(ref) ?? 0) + 1);
  }
  return deviceMcpExecutionSlots(server, configId, use, marked).some(
    (slot) => (named.get(refOf(slot)) ?? 0) > 1,
  );
}

function keptRecord(
  record: Record<string, string>,
  valueOf: (key: string) => string | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.keys(record).flatMap((key) => {
      const value = valueOf(key);
      return value === undefined ? [] : [[key, value]];
    }),
  );
}

function servedRecord(
  record: Record<string, string>,
  slotOf: (key: string) => string,
  values: ReadonlyMap<string, string>,
): Record<string, string> {
  return keptRecord(record, (key) => values.get(slotOf(key)));
}

function servedHttp(
  headers: Record<string, string> | undefined,
  config: McpServerConfigData,
  values: ReadonlyMap<string, string>,
  marked: McpServerVaultSlots,
): {
  headers: Record<string, string> | undefined;
  config: McpServerConfigData;
} {
  const filled: McpServerConfigData = { ...config };
  const token = sendsToken(config, marked);
  if (token) {
    const authToken = values.get(slots.authToken(config.id));
    if (authToken === undefined) delete filled.authToken;
    else filled.authToken = authToken;
  }
  const bearer = filled.authToken ? `Bearer ${filled.authToken}` : undefined;
  const sent = (name: string, served: string | undefined): string | undefined =>
    token && name === 'Authorization' ? bearer : served;
  const extra = new Map(
    Object.keys(config.extraHeaders).map((name) => [
      name,
      sent(name, values.get(slots.extraHeader(config.id, name))),
    ]),
  );
  filled.extraHeaders = keptRecord(config.extraHeaders, (name) =>
    extra.get(name),
  );
  return {
    headers:
      headers === undefined
        ? undefined
        : keptRecord(headers, (name) =>
            extra.has(name)
              ? extra.get(name)
              : sent(name, values.get(slots.header(name))),
          ),
    config: filled,
  };
}

export function withDeviceMcpExecutionValues(
  file: McpServerFile,
  configId: string,
  use: DeviceMcpExecutionUse,
  values: ReadonlyMap<string, string>,
  marked: McpServerVaultSlots = NO_MCP_SERVER_VAULT_SLOTS,
): McpServerFile {
  const { definition } = file.server;
  let headers =
    use === 'http' && definition.headers !== undefined
      ? servedRecord(definition.headers, slots.header, values)
      : definition.headers;
  const configs = file.server.configs.map((config): McpServerConfigData => {
    if (config.id !== configId) return config;
    if (use === 'command')
      return {
        ...config,
        envVars: servedRecord(
          sanitizeEnvVars(config.envVars),
          (key) => slots.envVar(config.id, key),
          values,
        ),
      };
    const filled = servedHttp(definition.headers, config, values, marked);
    headers = filled.headers;
    return filled.config;
  });
  return {
    ...file,
    server: {
      ...file.server,
      definition: {
        ...definition,
        ...(headers === undefined ? {} : { headers }),
      },
      configs,
    },
  };
}

export function mcpServerSecretResolver(
  serverId: string,
  current: McpServerData | undefined,
): StoredSecretResolver {
  return createStoredSecretResolver(
    'mcp.server',
    serverId,
    current ? storedSlots(current) : [],
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function resolveAccountSecretInputs(
  raw: unknown,
  source: { server: McpServerData; destinationUrl: string | undefined },
): unknown {
  if (!isRecord(raw)) return raw;
  const request = Object.fromEntries(
    Object.entries(raw).filter(([key]) => key !== 'secretSource'),
  );
  const { definition } = source.server;
  const destinationOrigin = origin(source.destinationUrl ?? definition.url);
  const resolver = mcpServerSecretResolver(definition.id, source.server);
  const resolve = (value: unknown): unknown => {
    if (!isRecord(value)) return value;
    if (
      definition.type !== 'http' ||
      destinationOrigin !== origin(definition.url)
    )
      throw new StoredSecretError(
        'stored_secret_destination_changed',
        'Re-enter saved secrets after changing where this server connects or what it runs.',
      );
    return resolver.resolve(
      isStoredSecretValue(value) ? value : { kind: 'stored-secret', ref: '' },
      httpDestination(definition),
    );
  };
  return {
    ...request,
    ...('headers' in request && isRecord(request.headers)
      ? {
          headers: Object.fromEntries(
            Object.entries(request.headers).map(([name, value]) => [
              name,
              resolve(value),
            ]),
          ),
        }
      : {}),
    ...('bearerToken' in request
      ? { bearerToken: resolve(request.bearerToken) }
      : {}),
  };
}
