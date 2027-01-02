import type {
  CanopyErrorPayload,
  CanopyJsonRpcId,
  CanopyRetryDirective,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import { CanopyTransportError } from '@canopy/core-transport';
import { connectCanopyHttp } from '@canopy/core-transport/http';
import type { CanopyFramedConnection } from '@canopy/core-transport/types';
import type {
  RelayBindingConnection,
  RelayBindingProvider,
} from '../canopy-runtime/renderer-relay/definitions';

export const WEB_CORE_CONNECTIONS_PATH = '/api/cloud/core/connections';
const CONNECTION_TOKEN_PREFIX = 'cwc_';
const INITIALIZE = 'core.runtime.initialize';

export interface WebCoreCredentials {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly accountId: string;
}

export interface WebCoreBindingOptions {
  readonly isEnabled: () => boolean;
  readonly readCredentials: () => Promise<WebCoreCredentials>;
  readonly onAccountChange: (
    listener: (
      current: { readonly apiKey: string; readonly accountId: string } | null,
    ) => void,
  ) => () => void;
  readonly fetch?: typeof fetch;
  readonly announcesSecretRequests?: () => boolean;
}

export const AGENT_CONVERSATION_CAPABILITIES_HEADER =
  'x-agent-conversation-capabilities';
export const SECRET_REQUESTS_CAPABILITY = 'secret_requests';

const NEVER: CanopyRetryDirective = { kind: 'never' };

const DISABLED: CanopyErrorPayload = {
  kind: 'capability_unavailable',
  message: 'Cloud chats are not available.',
  retry: NEVER,
};

const SESSION_ENDED: CanopyErrorPayload = {
  kind: 'unauthenticated',
  message: 'The cloud session ended.',
  retry: NEVER,
};

const CLOSED: CanopyErrorPayload = {
  kind: 'cancelled',
  message: 'The connection was closed.',
  retry: NEVER,
};

const WRONG_ACCOUNT: CanopyErrorPayload = {
  kind: 'unauthenticated',
  message: 'The cloud connection is not for the signed-in account.',
  retry: NEVER,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createWebCoreBindingProvider(
  options: WebCoreBindingOptions,
): RelayBindingProvider {
  return ({ signal }) => connectWebCore(options, signal);
}

const WAKING_LIST = 'worker.filesystem.directory.list';

function isWakingList(body: unknown): boolean {
  if (typeof body !== 'string') return false;
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return false;
  }
  return (
    isRecord(message) &&
    message.method === WAKING_LIST &&
    'id' in message &&
    isRecord(message.params) &&
    message.params.wake === true
  );
}

export function connectWebCore(
  options: WebCoreBindingOptions,
  signal: AbortSignal,
): Promise<RelayBindingConnection> {
  return openWebCore(options, signal, false);
}

export function connectWebCoreForFilesWake(
  options: WebCoreBindingOptions,
  signal: AbortSignal,
): Promise<RelayBindingConnection> {
  return openWebCore(options, signal, true);
}

async function openWebCore(
  options: WebCoreBindingOptions,
  signal: AbortSignal,
  wakeProof: boolean,
): Promise<RelayBindingConnection> {
  if (!options.isEnabled()) throw new CanopyTransportError(DISABLED);
  let credentials: WebCoreCredentials | null = null;
  let connection: CanopyFramedConnection | null = null;
  let ended = false;
  const opening = new AbortController();
  const stop = options.onAccountChange((current) => {
    if (
      credentials !== null &&
      current !== null &&
      current.apiKey === credentials.apiKey &&
      current.accountId === credentials.accountId
    )
      return;
    ended = true;
    opening.abort();
    connection?.close(SESSION_ENDED);
  });
  const fail = (payload: CanopyErrorPayload): never => {
    stop();
    throw new CanopyTransportError(payload);
  };
  let read: WebCoreCredentials;
  try {
    read = await options.readCredentials();
  } catch {
    return fail(SESSION_ENDED);
  }
  if (ended) return fail(SESSION_ENDED);
  if (signal.aborted) return fail(CLOSED);
  credentials = read;
  const send = options.fetch ?? globalThis.fetch;
  const origin = new URL(read.baseUrl).origin;
  let token: string | null = null;
  let refusal: CanopyErrorPayload | null = null;

  const fetch = async (
    path: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const method = (init.method ?? 'GET').toUpperCase();
    const isOpen = method === 'POST' && path === WEB_CORE_CONNECTIONS_PATH;
    const credential = isOpen ? read.apiKey : token;
    if (credential === null) {
      refusal = SESSION_ENDED;
      throw new CanopyTransportError(SESSION_ENDED);
    }
    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${credential}`);
    if (method !== 'GET') headers.set('origin', origin);
    headers.delete(CLOUD_SESSION_WAKE_HEADER);
    if (wakeProof && !isOpen && method === 'POST' && isWakingList(init.body))
      headers.set(CLOUD_SESSION_WAKE_HEADER, CLOUD_SESSION_WAKE_HEADER_VALUE);
    headers.delete(AGENT_CONVERSATION_CAPABILITIES_HEADER);
    if (method === 'POST' && options.announcesSecretRequests?.() === true)
      headers.set(
        AGENT_CONVERSATION_CAPABILITIES_HEADER,
        SECRET_REQUESTS_CAPABILITY,
      );
    const response = await send(new URL(path, origin), {
      ...init,
      method,
      headers,
    });
    if (!isOpen || !response.ok) return response;
    const body: unknown = await response.json();
    const connectionId = isRecord(body) ? body.connectionId : undefined;
    const connectionToken = isRecord(body) ? body.connectionToken : undefined;
    if (
      typeof connectionToken !== 'string' ||
      !connectionToken.startsWith(CONNECTION_TOKEN_PREFIX)
    ) {
      refusal = SESSION_ENDED;
      throw new CanopyTransportError(SESSION_ENDED);
    }
    token = connectionToken;
    return Response.json({ connectionId }, { status: response.status });
  };

  const opened = await connectCanopyHttp({
    endpoint: WEB_CORE_CONNECTIONS_PATH,
    fetch,
    signal: AbortSignal.any([signal, opening.signal]),
  }).catch((error: unknown) => {
    if (ended) return fail(SESSION_ENDED);
    if (refusal !== null && !signal.aborted) return fail(refusal);
    stop();
    throw error;
  });
  connection = opened;
  opened.signal.addEventListener('abort', stop, { once: true });
  if (ended) opened.close(SESSION_ENDED);
  return {
    ...withPrincipalCheck(opened, read.accountId),
    releaseStream: () => undefined,
  };
}

function withPrincipalCheck(
  connection: CanopyFramedConnection,
  accountId: string,
): CanopyFramedConnection {
  const initializeIds = new Set<CanopyJsonRpcId>();
  return {
    connectionId: connection.connectionId,
    signal: connection.signal,
    send: (message, options) => {
      if (
        'method' in message &&
        message.method === INITIALIZE &&
        'id' in message
      )
        initializeIds.add(message.id);
      return connection.send(message, options);
    },
    receive: async (options) => {
      const message = await connection.receive(options);
      if (!('id' in message) || 'method' in message || message.id === null)
        return message;
      if (!initializeIds.delete(message.id)) return message;
      if (!('result' in message)) return message;
      const authentication = isRecord(message.result)
        ? message.result.authentication
        : undefined;
      const principal = isRecord(authentication)
        ? authentication.principal
        : undefined;
      if (!isRecord(principal) || principal.userId !== accountId) {
        connection.close(WRONG_ACCOUNT);
        throw new CanopyTransportError(WRONG_ACCOUNT);
      }
      return message;
    },
    openChannel: (request) => connection.openChannel(request),
    onChannel: (listener, options) => connection.onChannel(listener, options),
    close: (error) => connection.close(error),
  };
}
