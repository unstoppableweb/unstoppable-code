import { createHash } from 'node:crypto';
import {
  MCP_HOST_REQUEST_HEADERS,
  MCP_HOST_RESPONSE_MAX_BODY_BYTES,
} from '@canopy/protocol/canopy-core';
import { mcpServerRedactedForRevision } from '@canopy/core-runtime/node/catalog/mcp-server-security';
import type {
  ReachBackForwarder,
  ReachBackServer,
  ReachBackUpstreamResponse,
} from '@canopy/core-runtime/node/mcp-host-requests';
import type { McpServerFile } from '@canopy/execution-engine/types/mcp-servers';
import type { McpServerVaultSlots } from '@canopy/protocol/mcp-servers';
import type { McpHttpProxyServiceForResolver } from '../../plugins/plugin-resolver';

export interface ReachBackServerRead {
  readonly file: McpServerFile;
  readonly vaultSlots: McpServerVaultSlots;
}

export const reachBackRouteSession = (accountId: string): string =>
  `cloud-reach-back:${accountId}`;

const JSON_TYPE = 'application/json';

function unsupported(): ReachBackUpstreamResponse {
  return {
    status: 501,
    headers: { 'content-type': JSON_TYPE },
    body: Buffer.from(JSON.stringify({ error: 'mcp_server_unsupported' })),
  };
}

async function readCapped(
  response: Response,
  limit: number,
): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export function responseFromEventStream(
  text: string,
  id: unknown,
): string | null {
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (data === '') continue;
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      continue;
    }
    if (
      typeof message === 'object' &&
      message !== null &&
      'id' in message &&
      message.id === id &&
      ('result' in message || 'error' in message)
    )
      return data;
  }
  return null;
}

function requestId(body: Uint8Array): unknown {
  try {
    const message: unknown = JSON.parse(Buffer.from(body).toString('utf8'));
    return typeof message === 'object' && message !== null && 'id' in message
      ? message.id
      : undefined;
  } catch {
    return undefined;
  }
}

export const serverConfigRevision = (
  serverFile: McpServerFile,
  configId: string,
): string => {
  const { definition, configs } = mcpServerRedactedForRevision(
    serverFile.server,
  );
  return createHash('sha256')
    .update(
      JSON.stringify([
        definition,
        configs.find((config) => config.id === configId) ?? null,
      ]),
    )
    .digest('hex');
};

const PROXY_UPSTREAM_FAILURE = 'MCP proxy upstream request failed';

function proxyUpstreamFailure(
  status: number,
  body: Uint8Array | null,
): Error | null {
  if (status !== 502 || body === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body).toString('utf8'));
  } catch {
    return null;
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('error' in parsed) ||
    parsed.error !== PROXY_UPSTREAM_FAILURE
  )
    return null;
  const message =
    'message' in parsed && typeof parsed.message === 'string'
      ? parsed.message
      : '';
  const code = /\bE[A-Z_]{3,}\b/.exec(message)?.[0];
  return Object.assign(
    new Error(`The MCP proxy couldn't reach the server: ${message}`),
    code === undefined ? {} : { code },
  );
}

export function createReachBackHttpForwarder(deps: {
  readonly accountId: () => string | null;
  readonly readServer: (serverId: string) => Promise<ReachBackServerRead>;
  readonly service: McpHttpProxyServiceForResolver & {
    unregisterRoutesForSession(sessionId: string): void;
  };
  readonly runningPort: () => number | null;
  readonly preferredPort: () => Promise<number>;
  readonly registerRoute: (args: {
    serverId: string;
    serverFile: McpServerFile;
    vaultSlots: McpServerVaultSlots;
    configId: string;
    sessionId: string;
    service: McpHttpProxyServiceForResolver;
    port: number;
    signal: AbortSignal;
  }) => Promise<{ routeId: string; url: string } | null | 'configChanged'>;
  readonly fetch?: typeof fetch;
}): ReachBackForwarder & {
  forget(serverId: string, configId: string): void;
  close(accountId: string): void;
} {
  const send = deps.fetch ?? globalThis.fetch;
  interface CachedRoute {
    readonly revision: string;
    readonly target: Promise<
      { routeId: string; url: string } | null | 'configChanged'
    >;
    readonly registration: AbortController;
    settled: boolean;
    waiting: number;
  }
  const routes = new Map<string, CachedRoute>();
  const WITHDRAWN = 'The request was withdrawn.';
  const key = (serverId: string, configId: string): string =>
    JSON.stringify([serverId, configId]);
  const drop = (id: string): void => {
    const cached = routes.get(id);
    routes.delete(id);
    void cached?.target
      .then((target) => {
        if (target !== null && target !== 'configChanged')
          deps.service.unregisterRoute(target.routeId);
      })
      .catch(() => undefined);
  };

  const route = async (
    accountId: string,
    server: ReachBackServer,
  ): Promise<CachedRoute> => {
    const id = key(server.serverId, server.configId);
    let read: ReachBackServerRead;
    try {
      read = await deps.readServer(server.serverId);
    } catch (error) {
      drop(id);
      throw error;
    }
    const { file: serverFile, vaultSlots } = read;
    const revision = serverConfigRevision(serverFile, server.configId);
    const cached = routes.get(id);
    if (cached?.revision === revision) return cached;
    drop(id);
    const registration = new AbortController();
    const entry: CachedRoute = {
      revision,
      registration,
      settled: false,
      waiting: 0,
      target: (async () =>
        deps.registerRoute({
          serverId: server.serverId,
          serverFile,
          vaultSlots,
          configId: server.configId,
          sessionId: reachBackRouteSession(accountId),
          service: deps.service,
          port: deps.runningPort() ?? (await deps.preferredPort()),
          signal: registration.signal,
        }))(),
    };
    entry.target.then(
      (target) => {
        entry.settled = true;
        if (target === 'configChanged' && routes.get(id) === entry)
          routes.delete(id);
      },
      () => {
        entry.settled = true;
        if (routes.get(id) === entry) routes.delete(id);
      },
    );
    routes.set(id, entry);
    return entry;
  };

  const waitFor = async (
    server: ReachBackServer,
    entry: CachedRoute,
    signal: AbortSignal,
  ): Promise<Awaited<CachedRoute['target']>> => {
    const id = key(server.serverId, server.configId);
    let waiting = true;
    const leave = (): void => {
      if (!waiting) return;
      waiting = false;
      entry.waiting -= 1;
      signal.removeEventListener('abort', withdraw);
    };
    let withdraw = (): void => undefined;
    const withdrawn = new Promise<never>((_resolve, reject) => {
      withdraw = (): void => {
        if (!waiting) return;
        leave();
        reject(new Error(WITHDRAWN));
        if (entry.waiting > 0 || entry.settled) return;
        entry.registration.abort();
        if (routes.get(id) === entry) drop(id);
      };
    });
    entry.waiting += 1;
    if (signal.aborted) withdraw();
    else signal.addEventListener('abort', withdraw, { once: true });
    try {
      return await Promise.race([entry.target, withdrawn]);
    } finally {
      leave();
    }
  };

  const relay = async (
    url: string,
    request: Parameters<ReachBackForwarder['forward']>[1],
  ): Promise<ReachBackUpstreamResponse> => {
    const headers = new Headers();
    for (const name of MCP_HOST_REQUEST_HEADERS) {
      const value = request.headers[name];
      if (value !== undefined) headers.set(name, value);
    }
    const response = await send(url, {
      method: request.method,
      headers,
      ...(request.method === 'POST'
        ? { body: new Uint8Array(request.body) }
        : {}),
      signal: request.signal,
    });
    const body = await readCapped(response, MCP_HOST_RESPONSE_MAX_BODY_BYTES);
    const failure = proxyUpstreamFailure(response.status, body);
    if (failure !== null) throw failure;
    const passed: Record<string, string> = {};
    for (const name of ['mcp-session-id', 'mcp-protocol-version'])
      if (response.headers.has(name))
        passed[name] = response.headers.get(name) ?? '';
    if (body === null)
      return {
        status: response.status,
        headers: passed,
        body: new Uint8Array(MCP_HOST_RESPONSE_MAX_BODY_BYTES + 1),
      };
    const type = response.headers.get('content-type') ?? '';
    if (!type.startsWith('text/event-stream'))
      return {
        status: response.status,
        headers: { ...passed, ...(type ? { 'content-type': type } : {}) },
        body,
      };
    const answer = responseFromEventStream(
      Buffer.from(body).toString('utf8'),
      requestId(request.body),
    );
    return answer === null
      ? {
          status: 502,
          headers: { 'content-type': JSON_TYPE },
          body: Buffer.from(JSON.stringify({ error: 'mcp_response_missing' })),
        }
      : {
          status: response.status,
          headers: { ...passed, 'content-type': JSON_TYPE },
          body: Buffer.from(answer),
        };
  };

  return {
    async forward(server, request) {
      let entry: CachedRoute | undefined;
      while (entry === undefined || entry.registration.signal.aborted) {
        if (request.signal.aborted) throw new Error(WITHDRAWN);
        const accountId = deps.accountId();
        if (accountId === null) throw new Error('Signed out.');
        entry = await route(accountId, server);
      }
      const { revision } = entry;
      if (
        request.expectedConfigRevision !== undefined &&
        request.expectedConfigRevision !== revision
      )
        return 'configChanged';
      const target = await waitFor(server, entry, request.signal);
      if (request.signal.aborted) throw new Error(WITHDRAWN);
      if (target === 'configChanged') return target;
      if (target === null)
        return { ...unsupported(), configRevision: revision };
      return {
        ...(await relay(deps.service.getProxyUrl(target.routeId), request)),
        configRevision: revision,
      };
    },
    forget(serverId, configId) {
      drop(key(serverId, configId));
    },
    close(accountId) {
      for (const entry of routes.values()) entry.registration.abort();
      routes.clear();
      deps.service.unregisterRoutesForSession(reachBackRouteSession(accountId));
    },
  };
}
