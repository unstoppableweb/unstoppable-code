import type { CloudAccountCredentialPort } from '@canopy/core-runtime/node/github';
import {
  CanopyCloudCredentialStatusSchema,
  REQUIRED_CANOPY_CLOUD_CAPABILITIES,
  type CanopyCloudCredentialStatus,
  type CoreIntegrationCredentialValidateResult,
} from '@canopy/protocol/canopy-core';
import { parseCanopyAccountSnapshot } from '@canopy/protocol/canopy-server/account-snapshot';
import type { DaemonCloudEndpoint } from '@canopy/core-runtime/node/cloud-account/daemon';

/**
 * CAN-9905: probes a CANDIDATE Cloud key as the desktop Settings probe does
 * (CAN-8608 status), storing nothing. Unlike it: no redirects, 1 MiB body cap,
 * no parser text, non-printable keys unsent, the key redacted where echoed.
 */

/** The desktop probe's per-request deadline, body included. */
export const CLOUD_KEY_STATUS_REQUEST_TIMEOUT_MS = 15_000;

/** The most a response body may hold; a larger one reads as unreachable. */
export const CLOUD_KEY_STATUS_MAX_BODY_BYTES = 1_048_576;

type Verdict = CoreIntegrationCredentialValidateResult;

/**
 * Reads a body up to the cap, cancelling the stream past it or once `signal`
 * aborts, whether or not the transport itself watches the signal.
 */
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
  // An abort that fired before the listener was added fires no event.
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

/**
 * Replaces each form of the key wherever the server echoed it, keys included.
 * Throws, so the status is left out, where redaction would lose data or JSON
 * would change it: two names that redact alike, or a number JSON cannot hold.
 */
function redact(value: unknown, forms: readonly string[]): unknown {
  const clean = (text: string): string =>
    forms.reduce((out, form) => out.split(form).join(REDACTED), text);
  if (typeof value === 'string') return clean(value);
  // JSON writes -0 as 0: leave the status out rather than change it.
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

/**
 * The verdict as sent: the key redacted from the status, and a status the
 * schema refuses (an account past its bounds), that cannot be redacted
 * without loss or that still holds the key, left out, so the caller falls
 * back to its own probe instead of losing the verdict.
 */
function finish(verdict: Verdict, key: string): Verdict {
  if (!verdict.cloudStatus) return verdict;
  const { cloudStatus, ...bare } = verdict;
  // The key as sent and as JSON would escape it.
  const forms = [...new Set([key, JSON.stringify(key).slice(1, -1)])];
  try {
    // Too deep to walk or serialize is past the bound too: verdict alone.
    const serialized = JSON.stringify(redact(cloudStatus, forms));
    // A key that overlaps the marker can survive its own replacement.
    if (forms.some((form) => serialized.includes(form))) return bare;
    const parsed = CanopyCloudCredentialStatusSchema.safeParse(
      JSON.parse(serialized),
    );
    return parsed.success ? { ...bare, cloudStatus: parsed.data } : bare;
  } catch {
    return bare;
  }
}

/** A body that is not JSON, without the parser's message, which can quote it. */
const readJson = (response: Response, unreadable: string): Promise<unknown> =>
  response.json().catch(() => Promise.reject(new Error(unreadable)));

// By name: an abort reason is a DOMException, from another realm in tests.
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
      // Neither request follows a redirect off the configured Cloud.
      redirect: 'error',
    });
    // Fetch resolves at headers: keep the deadline through the body.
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

/**
 * The server's `error` string, else its text, else the HTTP status line. As
 * in the desktop probe, a JSON body read once is not read again as text.
 */
async function readErrorText(response: Response): Promise<string> {
  if ((response.headers.get('content-type') ?? '').includes('application/json'))
    try {
      const payload: unknown = await response.json();
      const error: unknown =
        typeof payload === 'object' && payload !== null
          ? Reflect.get(payload, 'error')
          : undefined;
      if (typeof error === 'string') return error;
    } catch {
      // Fall through to the text body.
    }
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
      // Read as the desktop probe does: a null body throws, as there.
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
    // Refused by policy, as the daemon account probe's bearer check does
    // (isCloudAccountBearerKey): printable ASCII only, never sent otherwise.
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
        // The keyed reply may echo the key in a spelling redaction cannot
        // match, so none of its text is carried: fixed text per status.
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
      // A null body throws here, as in the desktop probe; finish() bounds it.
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
      // Only this module's own texts: never a thrown message about the keyed reply.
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
    // A blank or absent key never leaves: the daemon probes no stored key here.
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
