import type { CloudAccountCredentialPort } from '@canopy/core-runtime/node/github';
import {
  CanopyCloudCredentialStatusSchema,
  REQUIRED_CANOPY_CLOUD_CAPABILITIES,
  type CanopyCloudCredentialStatus,
  type CoreIntegrationCredentialValidateResult,
} from '@canopy/protocol/canopy-core';
import { parseCanopyAccountSnapshot } from '@canopy/protocol/canopy-server/account-snapshot';
import type { DaemonCloudEndpoint } from '@canopy/core-runtime/node/cloud-account/daemon';

export const CLOUD_KEY_STATUS_REQUEST_TIMEOUT_MS = 15_000;

export const CLOUD_KEY_STATUS_MAX_BODY_BYTES = 1_048_576;

type Verdict = CoreIntegrationCredentialValidateResult;

export async function readBoundedCredentialResponse(
  response: Response,
  tooLarge: string,
  signal: AbortSignal,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(new ArrayBuffer(0));
  const cancel = (): void => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } finally {
      if (signal.aborted) signal.removeEventListener('abort', cancel);
    }
    signal.throwIfAborted();
    const { done, value } = chunk;
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      signal.removeEventListener('abort', cancel);
      void reader.cancel().catch(() => undefined);
      throw new Error(tooLarge);
    }
    chunks.push(value);
  }
  signal.removeEventListener('abort', cancel);
  const body = new Uint8Array(new ArrayBuffer(size));
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

const REDACTED = '[redacted]';

function redact(value: unknown, forms: readonly string[]): unknown {
  const clean = (text: string): string =>
    forms.reduce((out, form) => out.split(form).join(REDACTED), text);
  if (typeof value === 'string') return clean(value);
  if (
    typeof value === 'number' &&
    (!Number.isFinite(value) || Object.is(value, -0))
  )
    throw new Error('This number has no exact JSON form.');
  if (Array.isArray(value)) return value.map((item) => redact(item, forms));
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).map(
      ([name, item]) => [clean(name), redact(item, forms)] as const,
    );
    if (new Set(entries.map(([name]) => name)).size !== entries.length)
      throw new Error('Redaction would merge two account fields.');
    return Object.fromEntries(entries);
  }
  return value;
}

function finish(verdict: Verdict, key: string): Verdict {
  if (!verdict.cloudStatus) return verdict;
  const { cloudStatus, ...bare } = verdict;
  const forms = [...new Set([key, JSON.stringify(key).slice(1, -1)])];
  try {
    const serialized = JSON.stringify(redact(cloudStatus, forms));
    if (forms.some((form) => serialized.includes(form))) return bare;
    const parsed = CanopyCloudCredentialStatusSchema.safeParse(
      JSON.parse(serialized),
    );
    return parsed.success ? { ...bare, cloudStatus: parsed.data } : bare;
  } catch {
    return bare;
  }
}

const readJson = (response: Response, unreadable: string): Promise<unknown> =>
  response.json().catch(() => Promise.reject(new Error(unreadable)));

const isAbortError = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  Reflect.get(error, 'name') === 'AbortError';

async function fetchWithDeadline(
  send: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  tooLarge: string,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    CLOUD_KEY_STATUS_REQUEST_TIMEOUT_MS,
  );
  const combined = AbortSignal.any([controller.signal, signal]);
  try {
    const response = await send(url, {
      ...init,
      signal: combined,
      redirect: 'error',
    });
    const body = await readBoundedCredentialResponse(
      response,
      tooLarge,
      combined,
      CLOUD_KEY_STATUS_MAX_BODY_BYTES,
    );
    return new Response(body.byteLength === 0 ? null : body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function readErrorText(response: Response): Promise<string> {
  if ((response.headers.get('content-type') ?? '').includes('application/json'))
    try {
      const payload: unknown = await response.json();
      const error: unknown =
        typeof payload === 'object' && payload !== null
          ? Reflect.get(payload, 'error')
          : undefined;
      if (typeof error === 'string') return error;
    } catch {}
  const text = (await response.text().catch(() => '')).trim();
  return text || `${response.status} ${response.statusText}`.trim();
}

function failure(
  verdict: Extract<Verdict, { valid: false }>['errorKind'],
  capabilities: string[],
  error: string,
  credentialRejected = false,
): Verdict {
  const cloudStatus: CanopyCloudCredentialStatus = {
    capabilities,
    account: null,
    ...(credentialRejected ? { credentialRejected: true as const } : {}),
    error,
  };
  return { valid: false, errorKind: verdict, cloudStatus };
}

export function createCloudKeyStatusPort(options: {
  readonly cloud: DaemonCloudEndpoint;
  readonly cloudDisplayName: string;
  readonly send?: typeof fetch;
}): CloudAccountCredentialPort {
  const { cloud, cloudDisplayName } = options;
  const send = options.send ?? globalThis.fetch;
  const tooLarge = `${cloudDisplayName} response is too large.`;
  const unreadable = `${cloudDisplayName} returned an unreadable response.`;
  const thrownText = (error: unknown): string =>
    isAbortError(error)
      ? `${cloudDisplayName} request timed out.`
      : error instanceof Error
        ? error.message
        : `Failed to reach ${cloudDisplayName}.`;
  async function probe(apiKey: string, signal: AbortSignal): Promise<Verdict> {
    let capabilities: string[] = [];
    try {
      const wellKnown = await fetchWithDeadline(
        send,
        `${cloud.baseUrl}/.well-known/${cloud.wellKnownNamespace}`,
        { headers: { Accept: 'application/json' } },
        signal,
        tooLarge,
      );
      if (!wellKnown.ok)
        return failure('unreachable', [], await readErrorText(wellKnown));
      const advertised = (
        (await readJson(wellKnown, unreadable)) as { capabilities?: unknown }
      ).capabilities;
      capabilities = Array.isArray(advertised)
        ? advertised.filter((item): item is string => typeof item === 'string')
        : [];
    } catch (error) {
      if (signal.aborted) throw error;
      return failure('unreachable', [], thrownText(error));
    }
    signal.throwIfAborted();
    if (!/^[\x20-\x7e]+$/.test(apiKey))
      return failure(
        'invalid',
        capabilities,
        `${cloudDisplayName} API key is not a valid credential.`,
      );
    try {
      const account = await fetchWithDeadline(
        send,
        `${cloud.baseUrl}/api/v1/${cloud.apiNamespace}/account`,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
        },
        signal,
        tooLarge,
      );
      if (!account.ok) {
        const refused = account.status === 401 || account.status === 403;
        return failure(
          refused ? 'unauthorized' : 'unreachable',
          capabilities,
          refused
            ? `${cloudDisplayName} did not accept the API key (HTTP ${account.status}).`
            : `${cloudDisplayName} could not check the API key (HTTP ${account.status}).`,
          account.status === 401,
        );
      }
      const payload = (await readJson(account, unreadable)) as {
        account?: unknown;
      };
      const { capabilities: effective, ...snapshot } =
        parseCanopyAccountSnapshot(payload, capabilities);
      const missing = REQUIRED_CANOPY_CLOUD_CAPABILITIES.filter(
        (capability) => !effective.includes(capability),
      );
      const cloudStatus = {
        capabilities: effective,
        account: payload.account ?? null,
        snapshot,
        error:
          missing.length > 0
            ? `${cloudDisplayName} is missing required capabilities: ${missing.join(', ')}`
            : null,
      } as unknown as CanopyCloudCredentialStatus;
      return missing.length > 0
        ? { valid: true, missingCapabilities: missing, cloudStatus }
        : { valid: true, cloudStatus };
    } catch (error) {
      if (signal.aborted) throw error;
      const text = thrownText(error);
      return failure(
        'unreachable',
        capabilities,
        isAbortError(error) || text === tooLarge || text === unreadable
          ? text
          : `Failed to reach ${cloudDisplayName}.`,
      );
    }
  }
  return {
    validate: async (secret, { signal }) => {
      const apiKey = secret?.trim() ?? '';
      if (!apiKey)
        return {
          kind: 'not-configured',
          cause: new Error('Only a candidate key is validated on the daemon.'),
        };
      return {
        kind: 'verdict',
        verdict: finish(await probe(apiKey, signal), apiKey),
      };
    },
  };
}
