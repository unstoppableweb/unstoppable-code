import { z } from 'zod';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
  type CloudSessionTerminalCredential,
  type CloudSessionTerminalKeepaliveRequest,
  type CloudSessionTerminalKeepaliveResult,
} from '@canopy/protocol/cloud-session';
import type { DurableTerminalConnection } from '@canopy/app-state/core-cowork';
import { fetchBackendUrl } from '@/lib/backend-api/base';

export class CloudTerminalRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly details?: unknown,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'CloudTerminalRequestError';
  }
}
export interface CloudTerminalApi {
  mint(
    chatId: string,
    options?: { wake?: boolean; signal?: AbortSignal },
  ): Promise<CloudSessionTerminalCredential>;
  keepalive(
    chatId: string,
    body: CloudSessionTerminalKeepaliveRequest,
    signal?: AbortSignal,
  ): Promise<CloudSessionTerminalKeepaliveResult>;
}
const credentialSchema = z.object({
  url: z.string().refine((value): boolean => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === 'ws:' || url.protocol === 'wss:') && url.search === ''
      );
    } catch {
      return false;
    }
  }),
  token: z.string().min(1),
  cwd: z.string().min(1),
});
const keepaliveSchema = z.object({
  sandboxId: z.string(),
  sandboxKey: z.string(),
  sandboxStatus: z.string(),
  running: z.boolean(),
  honoured: z.boolean(),
  extended: z.boolean(),
  reason: z
    .enum([
      'CLIENT_IDLE',
      'SANDBOX_NOT_RUNNING',
      'SESSION_CAP_REACHED',
      'SESSION_ANCHOR_MISSING',
    ])
    .optional(),
  expiresAt: z.string().nullable(),
  sessionCapAt: z.string().nullable(),
  activityWindowMs: z.number().finite(),
});
export function readCloudTerminalCredential(
  value: unknown,
): CloudSessionTerminalCredential | null {
  const parsed = credentialSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
export function readCloudTerminalKeepaliveResult(
  value: unknown,
): CloudSessionTerminalKeepaliveResult | null {
  const parsed = keepaliveSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
const errorSchema = z.object({
  error: z.union([
    z.string(),
    z.object({
      code: z.string(),
      message: z.string(),
      details: z.unknown().optional(),
    }),
  ]),
});
async function readResponse(response: Response): Promise<unknown> {
  const body: unknown = await response.json().catch(() => null);
  if (response.ok) return body;
  const parsed = errorSchema.safeParse(body);
  const error = parsed.success ? parsed.data.error : undefined;
  const retry = response.headers.get('Retry-After');
  const seconds =
    retry !== null && /^\d+(?:\.\d+)?$/.test(retry) ? Number(retry) : undefined;
  throw new CloudTerminalRequestError(
    response.status,
    typeof error === 'string'
      ? error
      : (error?.message ?? 'Terminal request failed'),
    typeof error === 'object' ? error.code : undefined,
    typeof error === 'object' ? error.details : undefined,
    seconds !== undefined && Number.isFinite(seconds) ? seconds : undefined,
  );
}
const KEEPALIVE_STATUS: Readonly<Record<string, number>> = {
  not_found: 404,
  permission_denied: 403,
  unauthenticated: 401,
};

/**
 * `worker.terminal.keepalive` on the web core (CAN-6924), answered and
 * refused as the REST keepalive is, so the keepalive driver reads both alike.
 */
export async function keepaliveOverWebCore(
  connection: DurableTerminalConnection,
  chatId: string,
  body: CloudSessionTerminalKeepaliveRequest,
): Promise<CloudSessionTerminalKeepaliveResult> {
  // Captured first: a reply after the connection ended says nothing.
  const { signal } = connection;
  const reply = await connection.invoker.request('worker.terminal.keepalive', {
    scope: { chatId },
    idleMs: body.idleMs,
  });
  // Any reply after the connection ended is retried, never read as the
  // sandbox's or the chat's state.
  if (signal.aborted)
    throw new Error('The web core connection ended before the keepalive.');
  if (reply.ok) {
    const result = readCloudTerminalKeepaliveResult(reply.value);
    if (result === null)
      throw new CloudTerminalRequestError(
        502,
        'Invalid terminal keepalive response',
      );
    return result;
  }
  const { kind, message, details } = reply.error;
  const detail = (key: string): unknown =>
    typeof details === 'object' && details !== null
      ? Reflect.get(details, key)
      : undefined;
  if (
    kind === 'failed_precondition' &&
    detail('reason') === 'sandbox_sleeping'
  ) {
    const code = detail('cloudCode');
    throw new CloudTerminalRequestError(
      409,
      message,
      typeof code === 'string' ? code : 'SANDBOX_NOT_READY',
      details,
    );
  }
  // A lost connection's POST is an uncoded not_found: only the handler's own
  // refusal means the chat or terminal is gone.
  const status =
    kind === 'not_found' && reply.error.code !== 'worker.terminal.notFound'
      ? undefined
      : KEEPALIVE_STATUS[kind];
  throw status === undefined
    ? new Error(message)
    : new CloudTerminalRequestError(status, message);
}

export function createCloudTerminalApi(
  deps: { fetch?: typeof fetchBackendUrl } = {},
): CloudTerminalApi {
  const fetcher = deps.fetch ?? fetchBackendUrl;
  const path = (chatId: string): string =>
    `/cloud/chats/${encodeURIComponent(chatId)}/terminal`;
  return {
    async mint(chatId, options = {}): Promise<CloudSessionTerminalCredential> {
      const response = await fetcher(
        `${path(chatId)}/sessions${options.wake === true ? '?wake=true' : ''}`,
        {
          method: 'POST',
          cache: 'no-store',
          signal: options.signal,
          ...(options.wake === true
            ? {
                headers: {
                  [CLOUD_SESSION_WAKE_HEADER]: CLOUD_SESSION_WAKE_HEADER_VALUE,
                },
              }
            : {}),
        },
      );
      const credential = readCloudTerminalCredential(
        await readResponse(response),
      );
      if (credential === null)
        throw new CloudTerminalRequestError(
          502,
          'Invalid terminal session response',
        );
      return credential;
    },
    async keepalive(
      chatId,
      body,
      signal,
    ): Promise<CloudSessionTerminalKeepaliveResult> {
      const response = await fetcher(`${path(chatId)}/keepalive`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
      const result = readCloudTerminalKeepaliveResult(
        await readResponse(response),
      );
      if (result === null)
        throw new CloudTerminalRequestError(
          502,
          'Invalid terminal keepalive response',
        );
      return result;
    },
  };
}
