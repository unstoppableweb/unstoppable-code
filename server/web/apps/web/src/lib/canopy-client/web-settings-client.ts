import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type { RealtimeFeedEnvelope } from '@canopy/protocol';
import {
  SettingsOperationError,
  isSettingsReadName,
  isSettingsWriteName,
  settingsCreditPoolEnvelopeSchema,
  settingsCreditPoolStreamPath,
  settingsErrorCodeForStatus,
  settingsFeedEnvelopeSchema,
  settingsOperation,
  settingsOperationRequest,
  settingsOrganizationFeedStreamPath,
  settingsSignedUploadSchema,
  validateSettingsOperationInput,
  validateSettingsOperationResult,
  type SettingsCreditPoolScope,
  type SettingsErrorCode,
  type SettingsEvent,
  type SettingsOperationName,
  type SettingsOperationResult,
  type SettingsResultValidation,
  type SettingsReadMap,
  type SettingsReadName,
  type SettingsWriteMap,
  type SettingsWriteName,
  type SettingsOperationRequest,
  type SettingsSignedUpload,
  type SettingsOrganizationFeedScope,
  type SettingsSubscriptionScope,
  type SettingsSubscriptionState,
  type SettingsUploadDefinition,
} from '@canopy/protocol/settings';
import { backendApiUrl, fetchBackendUrl } from '@/lib/backend-api/base';
import { STORAGE_TRANSFER_PATH } from '@/lib/object-storage/paths';
import { safeFetch } from '@/lib/remote-control/safe-fetch';
import {
  subscribeRealtimeEnvelopes,
  type RealtimeStreamTransport,
  type RealtimeSubscription,
} from '@/lib/realtime/realtime-envelope-stream';

/**
 * Web transport for `CanopyClient.settings`.
 *
 * Every call names a fixed `SETTINGS_OPERATIONS` entry. Input is validated
 * against the entry before anything is sent, and the response is validated
 * against the entry's result schema before the call resolves. Failures
 * reject with `SettingsOperationError`.
 *
 * Transports:
 *
 * - `backend`: the entry's `/api/...` path goes through `fetchBackendUrl`
 *   (path after `/api`, credentials included), so a split deployment reaches
 *   the same backend origin as every other browser call.
 * - `auth`: Better Auth endpoints (`/api/auth/...`). The browser auth client
 *   resolves to `<backend base>/auth`, which is exactly what
 *   `fetchBackendUrl('/auth/...')` reaches, so the session cookies match.
 * - `upload`: the bytes travel as a `file` field holding a `Blob` (a `File`
 *   from an `<input type="file">` on web) inside the entry's input, so an
 *   upload entry's input schema must declare `file`. The client checks the
 *   blob's size and type against the entry's `upload.maxBytes` and
 *   `upload.contentTypes` before signing, PUTs the bytes to the signed URL
 *   without credentials, then commits through the backend.
 */

/** Fetch for a backend path after `/api`; defaults to {@link fetchBackendUrl}. */
export type WebSettingsBackendFetch = (
  path: string,
  init?: RequestInit,
) => Promise<Response>;

/** Fetch for a signed storage URL; never given credentials. */
export type WebSettingsUploadFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export interface WebSettingsClientDeps {
  readonly fetchBackend?: WebSettingsBackendFetch;
  readonly fetchUpload?: WebSettingsUploadFetch;
  /** Absolute or same-origin URL for a backend path after `/api`. */
  readonly backendUrl?: (path: string) => string;
  /** The page's origin, trusted as an upload target; defaults to `window.location.origin`. */
  readonly pageOrigin?: () => string;
  /** Test seams for the organization feed stream. */
  readonly realtime?: RealtimeStreamTransport;
}

const API_PREFIX = '/api';
const AUTH_PREFIX = '/api/auth/';
/** Reported as `unsupported_server` when this read 404s: the server predates hosted settings. */
const BOOTSTRAP_OPERATION: SettingsOperationName = 'settings.bootstrap';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function failure(
  code: SettingsErrorCode,
  details: { message?: string; status?: number; serverCode?: string } = {},
): SettingsOperationError {
  return new SettingsOperationError({ code, ...details });
}

/**
 * The path after `/api` for a table path, refusing anything that is not an
 * `/api/...` path (or, for `auth`, an `/api/auth/...` path). A table entry is
 * the only source of paths, so a refusal is a table bug, never user input.
 */
function backendPath(
  path: string,
  transport: 'backend' | 'auth',
): string | null {
  const required = transport === 'auth' ? AUTH_PREFIX : `${API_PREFIX}/`;
  if (!path.startsWith(required)) return null;
  const rest = path.slice(API_PREFIX.length);
  if (rest.startsWith('//') || rest.includes('\\')) return null;
  return rest;
}

function hasRequestBody(request: SettingsOperationRequest): boolean {
  return (
    request.body !== undefined &&
    request.method !== 'GET' &&
    request.method !== 'DELETE'
  );
}

function errorDetails(body: unknown): {
  message?: string;
  serverCode?: string;
} {
  if (!isRecord(body)) return {};
  const message =
    typeof body.error === 'string'
      ? body.error
      : typeof body.message === 'string'
        ? body.message
        : undefined;
  const serverCode = typeof body.code === 'string' ? body.code : undefined;
  return {
    ...(message !== undefined ? { message } : {}),
    ...(serverCode !== undefined ? { serverCode } : {}),
  };
}

async function readJsonBody(
  response: Response,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  if (response.status === 204) return { ok: true, body: null };
  let text: string;
  try {
    text = await response.text();
  } catch {
    return { ok: false };
  }
  if (text.trim() === '') return { ok: true, body: null };
  try {
    const body: unknown = JSON.parse(text);
    return { ok: true, body };
  } catch {
    return { ok: false };
  }
}

/**
 * Signed upload targets must be https; plain http only for local storage
 * emulators, or for the server's own storage relay on the page's origin (a
 * self-host served over http, CAN-7960). The relay URL is built from
 * `BETTER_AUTH_URL`, so it matches only when that equals the browsed origin.
 */
function isAllowedUploadUrl(value: string, pageOrigin: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return true;
  return (
    pageOrigin !== '' &&
    url.origin === pageOrigin &&
    url.pathname === STORAGE_TRANSFER_PATH
  );
}

function browserOrigin(): string {
  return typeof window === 'undefined' ? '' : window.location.origin;
}

function uploadFileFrom(input: unknown): Blob | null {
  if (!isRecord(input)) return null;
  const file = input.file;
  return typeof Blob !== 'undefined' && file instanceof Blob ? file : null;
}

/**
 * Narrows a validation to the entry it was produced for. Sound only when
 * `validation` came from `validateSettingsOperationResult(name, ...)` with
 * the same `name`, which {@link parseOperationResult} guarantees.
 */
function isResultOf<K extends SettingsOperationName>(
  _name: K,
  validation: SettingsResultValidation,
): validation is { ok: true; result: SettingsOperationResult<K> } {
  return validation.ok;
}

/** Validate a response against an entry's result schema, typed per entry. */
function parseOperationResult<K extends SettingsOperationName>(
  name: K,
  body: unknown,
): SettingsOperationResult<K> {
  const validation = validateSettingsOperationResult(name, body);
  if (!isResultOf(name, validation)) throw failure('invalid_response');
  return validation.result;
}

/** Lenient feed envelope guard, matching the web feed controller's check. */
function isFeedEnvelope(value: unknown): value is RealtimeFeedEnvelope {
  return settingsFeedEnvelopeSchema.safeParse(value).success;
}

export function createWebSettingsClient(
  deps: WebSettingsClientDeps = {},
): AccountOrganizationSettingsClient {
  const fetchBackend: WebSettingsBackendFetch =
    deps.fetchBackend ?? fetchBackendUrl;
  const fetchUpload: WebSettingsUploadFetch =
    deps.fetchUpload ??
    ((url: string, init: RequestInit): Promise<Response> =>
      safeFetch(url, init));
  const backendUrl = deps.backendUrl ?? backendApiUrl;
  const pageOrigin = deps.pageOrigin ?? browserOrigin;

  async function send(
    name: SettingsOperationName,
    request: SettingsOperationRequest,
    transport: 'backend' | 'auth',
    write: boolean,
  ): Promise<unknown> {
    const path = backendPath(request.path, transport);
    if (path === null)
      throw failure('failed', { message: 'Invalid settings operation path' });
    const withBody = hasRequestBody(request);
    let response: Response;
    try {
      response = await fetchBackend(path, {
        method: request.method,
        credentials: 'include',
        headers: {
          Accept: 'application/json',
          ...(withBody ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(withBody ? { body: JSON.stringify(request.body) } : {}),
      });
    } catch {
      throw failure(write ? 'uncertain' : 'offline');
    }
    const parsed = await readJsonBody(response);
    if (!response.ok) {
      const details = parsed.ok ? errorDetails(parsed.body) : {};
      const code =
        response.status === 404 && name === BOOTSTRAP_OPERATION
          ? 'unsupported_server'
          : settingsErrorCodeForStatus(response.status, {
              write,
              rejectedCredentialOn401:
                settingsOperation(name).rejectedCredentialOn401 === true,
            });
      throw failure(code, { ...details, status: response.status });
    }
    if (!parsed.ok)
      throw failure('invalid_response', { status: response.status });
    return parsed.body;
  }

  async function upload(
    name: SettingsOperationName,
    definition: SettingsUploadDefinition<unknown>,
    rawInput: unknown,
    validatedInput: unknown,
  ): Promise<unknown> {
    const file = uploadFileFrom(rawInput);
    if (file === null) throw failure('failed', { serverCode: 'invalid_input' });
    if (file.size === 0) throw failure('failed', { serverCode: 'empty_file' });
    if (file.size > definition.maxBytes)
      throw failure('failed', { serverCode: 'file_too_large' });
    if (!definition.contentTypes.includes(file.type))
      throw failure('failed', { serverCode: 'unsupported_file_type' });

    // Signing reserves an object; nothing the account sees has changed yet,
    // so a dropped connection here is `offline`, not `uncertain`.
    const signedBody = await send(
      name,
      definition.sign(validatedInput),
      'backend',
      false,
    );
    const signedParse = settingsSignedUploadSchema.safeParse(signedBody);
    if (
      !signedParse.success ||
      !isAllowedUploadUrl(signedParse.data.uploadUrl, pageOrigin())
    )
      throw failure('invalid_response');
    const signed: SettingsSignedUpload = signedParse.data;

    let stored: Response;
    try {
      stored = await fetchUpload(signed.uploadUrl, {
        method: 'PUT',
        credentials: 'omit',
        headers: { 'Content-Type': file.type, ...(signed.headers ?? {}) },
        body: file,
      });
    } catch {
      throw failure('offline');
    }
    if (!stored.ok)
      throw failure('failed', {
        status: stored.status,
        serverCode: 'upload_failed',
      });

    return send(
      name,
      definition.commit(validatedInput, signed),
      'backend',
      true,
    );
  }

  async function run(
    name: SettingsOperationName,
    input: unknown,
    write: boolean,
  ): Promise<unknown> {
    const validation = validateSettingsOperationInput(name, input);
    if (!validation.ok)
      throw failure('failed', {
        serverCode:
          validation.reason === 'too_large'
            ? 'input_too_large'
            : 'invalid_input',
      });
    const operation = settingsOperation(name);
    if (operation.transport === 'upload') {
      if (operation.upload === undefined)
        throw failure('failed', { message: 'Upload entry has no upload' });
      return upload(name, operation.upload, input, validation.input);
    }
    return send(
      name,
      settingsOperationRequest(name, validation.input),
      operation.transport,
      write,
    );
  }

  return {
    async read<K extends SettingsReadName>(
      operation: K,
      input: SettingsReadMap[K]['input'],
    ): Promise<SettingsReadMap[K]['result']> {
      // Checked on a widened copy so `operation` keeps its generic type.
      const name: unknown = operation;
      if (!isSettingsReadName(name))
        throw failure('failed', { message: 'Unknown settings read' });
      return parseOperationResult(operation, await run(name, input, false));
    },

    async write<K extends SettingsWriteName>(
      operation: K,
      input: SettingsWriteMap[K]['input'],
    ): Promise<SettingsWriteMap[K]['result']> {
      const name: unknown = operation;
      if (!isSettingsWriteName(name))
        throw failure('failed', { message: 'Unknown settings write' });
      return parseOperationResult(operation, await run(name, input, true));
    },

    subscribe(
      scope: SettingsSubscriptionScope,
      listener: (event: SettingsEvent) => void,
    ): () => void {
      return scope.kind === 'credit-pool'
        ? subscribeCreditPool(scope, listener, backendUrl, deps.realtime)
        : subscribeOrganizationFeed(scope, listener, backendUrl, deps.realtime);
    },
  };
}

/**
 * The organization feed as settings events, over the same realtime stream
 * primitive `createFeedSubscription` uses. That controller hands its consumer
 * only the feed item; settings events also carry the envelope's `sequence`
 * and `eventId`, so this reads the envelope itself. Frames at or below the
 * last sequence seen (including the scope's `lastSequence`) are dropped, so
 * a replay after a reconnect never repeats an item.
 */
function subscribeOrganizationFeed(
  scope: SettingsOrganizationFeedScope,
  listener: (event: SettingsEvent) => void,
  backendUrl: (path: string) => string,
  transport: RealtimeStreamTransport | undefined,
): () => void {
  const organizationId = scope.organizationId;
  const streamPath = backendPath(
    settingsOrganizationFeedStreamPath(organizationId, scope.teamId),
    'backend',
  );
  if (streamPath === null) {
    listener({ type: 'state', organizationId, state: 'disabled' });
    return (): void => {};
  }
  const base = backendUrl(streamPath);
  const url =
    scope.lastSequence === undefined
      ? base
      : `${base}${base.includes('?') ? '&' : '?'}after=${scope.lastSequence}`;
  let lastSequence = scope.lastSequence ?? -1;
  let closed = false;
  const subscription: RealtimeSubscription = subscribeRealtimeEnvelopes({
    url,
    eventType: 'feed.item',
    readPayload: (envelope: unknown): RealtimeFeedEnvelope | null =>
      isFeedEnvelope(envelope) ? envelope : null,
    onPayload: (envelope: RealtimeFeedEnvelope): void => {
      if (closed || envelope.sequence <= lastSequence) return;
      lastSequence = envelope.sequence;
      listener({
        type: 'feed.item',
        organizationId,
        sequence: envelope.sequence,
        eventId: envelope.eventId,
        item: envelope.payload,
      });
    },
    onReconnect: (): void => {
      if (!closed) listener({ type: 'reconnected', organizationId });
    },
    onStateChange: (state: SettingsSubscriptionState): void => {
      if (!closed) listener({ type: 'state', organizationId, state });
    },
    ...(transport ?? {}),
  });
  return (): void => {
    if (closed) return;
    closed = true;
    subscription.close();
  };
}

/**
 * A wallet's `credit.pool` signals as settings events, over the same stream
 * the web credit-pool controller reads. A signal carries no balance: it only
 * tells the subscriber to read the wallet again.
 */
function subscribeCreditPool(
  scope: SettingsCreditPoolScope,
  listener: (event: SettingsEvent) => void,
  backendUrl: (path: string) => string,
  transport: RealtimeStreamTransport | undefined,
): () => void {
  const organizationId = scope.organizationId;
  const owner = organizationId === undefined ? {} : { organizationId };
  const streamPath = backendPath(
    settingsCreditPoolStreamPath(organizationId),
    'backend',
  );
  if (streamPath === null) {
    listener({ type: 'state', ...owner, state: 'disabled' });
    return (): void => {};
  }
  let closed = false;
  const subscription: RealtimeSubscription = subscribeRealtimeEnvelopes({
    url: backendUrl(streamPath),
    eventType: 'credit.pool',
    readPayload: (envelope: unknown): true | null =>
      settingsCreditPoolEnvelopeSchema.safeParse(envelope).success
        ? true
        : null,
    onPayload: (): void => {
      if (!closed) listener({ type: 'credit.pool', ...owner });
    },
    onReconnect: (): void => {
      if (!closed) listener({ type: 'reconnected', ...owner });
    },
    onStateChange: (state: SettingsSubscriptionState): void => {
      if (!closed) listener({ type: 'state', ...owner, state });
    },
    ...(transport ?? {}),
  });
  return (): void => {
    if (closed) return;
    closed = true;
    subscription.close();
  };
}
