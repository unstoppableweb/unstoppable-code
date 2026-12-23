import type {
  McpServerConfigData,
  McpServerData,
  McpServerDataView,
  McpServerDefinitionData,
  McpServerDefinitionView,
  McpServerFile,
  McpServerFileView,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  isStoredSecretValue,
  type SecretValueInput,
} from '@canopy/execution-engine/types/stored-secrets';
import {
  createStoredSecretResolver,
  StoredSecretError,
  type StoredSecretResolver,
  type StoredSecretSlot,
  toStoredSecretValue,
} from '../lib/stored-secrets';

/**
 * CAN-4411 F4: MCP server replies carry stored-secret references in place of
 * header, env var and extra-header values, `authToken` and
 * `oauth.clientSecret`. A kept value is honoured only inside the same server
 * and only while it would still go where it went when stored.
 *
 * Design: docs/planning/2026-11-02-can-4411-secret-replies/README.md
 */

function origin(url: string | undefined): string | null {
  if (url === undefined || url.trim().length === 0) return null;
  try {
    return new URL(url.trim()).origin;
  } catch {
    return url.trim();
  }
}

/** Where an HTTP server's headers, tokens and client secret are sent. */
function httpDestination<S>(definition: McpServerDefinitionData<S>): string {
  return JSON.stringify([
    'http',
    origin(definition.url),
    origin(definition.oauth?.authorizationUrl),
    origin(definition.oauth?.tokenUrl),
  ]);
}

/** What receives a command server configuration's environment. */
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

/** The OAuth client secret's slot; it stays with the desktop OAuth client and is never redeemed (CAN-4125). */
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

export function projectMcpServerData(server: McpServerData): McpServerDataView {
  const id = server.definition.id;
  const project = (slot: string, value: string): SecretValueInput =>
    toStoredSecretValue('mcp.server', id, slot, value);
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

export function projectMcpServerFile(file: McpServerFile): McpServerFileView {
  return { version: file.version, server: projectMcpServerData(file.server) };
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

/** Every stored-secret slot the server holds, with its value (CAN-4125's execution-secret owner). */
export function mcpServerStoredSecretSlots(
  server: McpServerData,
): StoredSecretSlot[] {
  return storedSlots(server);
}

/** Resolves kept values against the stored server; none may be kept without one. */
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

/**
 * Moving a device server to the cloud account sends its headers and token,
 * which the renderer only holds as references. With `secretSource`, those
 * references resolve against that server, but only toward the server's own
 * URL origin; without it, a reference is refused by the request schemas.
 */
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
