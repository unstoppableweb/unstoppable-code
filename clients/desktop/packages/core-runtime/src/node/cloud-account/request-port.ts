import type {
  CloudAccountAuthority,
  CloudAccountChangeNotice,
} from './authority';
import { applyCloudAccountHeader } from './gateway-authorization';
import { hasCloudAccountCredential } from './record';
import {
  createJsonFieldOmitter,
  type JsonOmitFeed,
} from './streaming-json-omit';
import { LABS_EXPERIMENTS_VERSION_HEADER } from '@canopy/protocol/experiments';
import {
  LEDGER_MIRROR_CAPABILITIES_HEADER,
  LEDGER_MIRROR_VERSION_HEADER,
} from '@canopy/protocol/ledger-sync';
import { AI_CREDITS_WORK_OWNER_HEADER } from '@canopy/protocol/llm-gateway';
import { PIPELINE_PACKAGE_VERSION_HEADER } from '@canopy/protocol/pipelines';
import { SHARED_WORKSPACE_TEMPLATE_READER_VERSION_HEADER } from '@canopy/protocol/workspace-templates';

export type CloudAccountRequestReason =
  | 'inactive'
  | 'no_cloud'
  | 'signed_out'
  | 'session_expired'
  | 'unavailable'
  | 'stale';

export type CloudAccountRequestRefusal = {
  readonly kind: 'refused';
  readonly reason:
    | CloudAccountRequestReason
    | 'rejected'
    | 'account_mismatch'
    | 'audience'
    | 'path'
    | 'invalid_request'
    | 'revoked'
    | 'source_failed'
    | 'unreachable'
    | 'invalid_response';
  readonly body?: unknown;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly timedOut?: true;
};

export interface CloudAccountRequestAudience {
  readonly operation: string;
  readonly key: string;
}

export type CloudAccountRequestMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE';

const MAX_SESSION_ARCHIVE = 32 * 1024 * 1024;
export interface CloudAccountRequest {
  readonly sessionArchive?:
    | 'download'
    | {
        readonly metadata: string;
        readonly bytes: Uint8Array;
      };
  readonly audience: CloudAccountRequestAudience;
  readonly method?: CloudAccountRequestMethod;
  readonly path: string;
  readonly body?: unknown;
  readonly ifNoneMatch?: string;
  readonly ifMatch?: string;
  readonly idempotencyKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly expectedCredentialGeneration?: number;
  readonly expectedAccountId?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly omitOversizedJsonFields?: readonly string[];
  readonly signal?: AbortSignal;
  readonly requireValidated401?: boolean;
  readonly keepRefusalStatusOnBodyError?: boolean;
  readonly requireApplicationJsonErrors?: boolean;
}

export interface CloudAccountResponse {
  readonly kind: 'response';
  readonly status: number;
  readonly body: unknown;
  readonly credentialGeneration: number;
  readonly accountId: string | null;
  readonly etag?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly omittedJsonFields?: boolean;
}

export type CloudAccountRequestResult =
  | CloudAccountResponse
  | CloudAccountRequestRefusal;

export type CloudAccountRequestIdentity =
  | {
      readonly kind: 'ready';
      readonly accountId: string | null;
      readonly credentialGeneration: number;
    }
  | CloudAccountRequestRefusal;

export interface CloudAccountRequestPort {
  current(): Promise<CloudAccountRequestIdentity>;
  request(input: CloudAccountRequest): Promise<CloudAccountRequestResult>;
  onAccountChanged(
    listener: (notice?: CloudAccountChangeNotice) => void,
  ): () => void;
}

export const CLOUD_ACCOUNT_REQUEST_TIMEOUT_MS = 30_000;
export const CLOUD_ACCOUNT_REQUEST_MAX_TIMEOUT_MS = 120_000;
export const CLOUD_ACCOUNT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const CLOUD_ACCOUNT_REQUEST_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_ERROR_RESPONSE_BYTES = 16 * 1024;
const MAX_STREAMED_OMIT_BYTES = 1024 * 1024 * 1024;
const MAX_STREAMED_OMIT_DEPTH = 64;
const OMIT_FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_REQUEST_ID_LENGTH = 128;
const METHODS: ReadonlySet<string> = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);

const EXTRA_HEADERS: ReadonlyMap<string, RegExp> = new Map([
  [LABS_EXPERIMENTS_VERSION_HEADER, /^[1-9][0-9]{0,2}$/],
  [LEDGER_MIRROR_VERSION_HEADER.toLowerCase(), /^[12]$/],
  [LEDGER_MIRROR_CAPABILITIES_HEADER.toLowerCase(), /^operations$/],
  [PIPELINE_PACKAGE_VERSION_HEADER.toLowerCase(), /^[1-9][0-9]{0,2}$/],
  [
    SHARED_WORKSPACE_TEMPLATE_READER_VERSION_HEADER.toLowerCase(),
    /^[1-9][0-9]{0,2}$/,
  ],
  [
    AI_CREDITS_WORK_OWNER_HEADER.toLowerCase(),
    /^(?:personal|org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
  ],
]);

export const CLOUD_ACCOUNT_REQUEST_EXTRA_HEADER_NAMES: readonly string[] =
  Object.freeze([...EXTRA_HEADERS.keys()]);

function extraHeaders(
  raw: unknown,
): ReadonlyArray<readonly [string, string]> | null {
  try {
    return readExtraHeaders(raw);
  } catch {
    return null;
  }
}

function readExtraHeaders(
  raw: unknown,
): ReadonlyArray<readonly [string, string]> | null {
  if (raw === undefined) return [];
  if (typeof raw !== 'object' || raw === null) return null;
  const proto: unknown = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return null;
  const out: Array<readonly [string, string]> = [];
  const seen = new Set<string>();
  for (const name of Reflect.ownKeys(raw)) {
    if (typeof name !== 'string') return null;
    const descriptor = Reflect.getOwnPropertyDescriptor(raw, name);
    if (!descriptor || !('value' in descriptor)) return null;
    const value: unknown = descriptor.value;
    const key = name.toLowerCase();
    const pattern = EXTRA_HEADERS.get(key);
    if (!pattern || seen.has(key)) return null;
    if (typeof value !== 'string' || !pattern.test(value)) return null;
    seen.add(key);
    out.push([key, value]);
  }
  return out;
}

function validPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 4_096) return false;
  if (!path.startsWith('/api/v1/')) return false;
  const [pathname] = path.split('?', 1);
  if (pathname === undefined || !/^[A-Za-z0-9\-._~/%:@]+$/.test(pathname))
    return false;
  if (/(^|\/)\.\.?(\/|$)/.test(pathname) || pathname.includes('//'))
    return false;
  if (/%2e|%2f|%5c/i.test(pathname)) return false;
  return !path.includes('#') && !/[\s\\]/.test(path);
}

function validAudience(audience: unknown): boolean {
  if (typeof audience !== 'object' || audience === null) return false;
  const operation: unknown = Reflect.get(audience, 'operation');
  const key: unknown = Reflect.get(audience, 'key');
  return (
    typeof operation === 'string' &&
    /^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9]+)+$/.test(operation) &&
    typeof key === 'string' &&
    key.trim().length > 0
  );
}

function validHeaderValue(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= 512 &&
    /^[\x20-\x7e]+$/.test(value)
  );
}

function refused(
  reason: CloudAccountRequestRefusal['reason'],
): CloudAccountRequestRefusal {
  return { kind: 'refused', reason };
}

function rawRequestId(response: Response): string | undefined {
  return (
    response.headers.get('x-request-id') ??
    response.headers.get('request-id') ??
    undefined
  );
}

function boundedRequestId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed.slice(0, MAX_REQUEST_ID_LENGTH) : undefined;
}

function parseRetryAfterMs(header: string | null): number | undefined {
  const trimmed = header?.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const at = Date.parse(trimmed);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

async function readBounded(
  response: Response,
  maxBytes: number,
  omitFields?: readonly string[],
  apiKey?: string,
): Promise<{
  readonly text: string;
  readonly truncated: boolean;
  readonly omitted?: boolean;
  readonly echoed?: boolean;
}> {
  if (!response.body) return { text: '', truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        if (!omitFields?.length) {
          void reader.cancel().catch(() => undefined);
          return { text: '', truncated: true };
        }
        chunks.push(next.value);
        return await streamOmitFields(
          reader,
          chunks,
          total,
          maxBytes,
          new Set(omitFields),
          apiKey ?? '',
        );
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated: false };
}

async function streamOmitFields(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  initialChunks: readonly Uint8Array[],
  initialBytes: number,
  maxKeptBytes: number,
  omitSet: ReadonlySet<string>,
  apiKey: string,
): Promise<{
  readonly text: string;
  readonly truncated: boolean;
  readonly omitted?: boolean;
  readonly echoed?: boolean;
}> {
  const fail = (
    echoed = false,
  ): {
    readonly text: string;
    readonly truncated: boolean;
    readonly echoed?: boolean;
  } => {
    void reader.cancel().catch(() => undefined);
    return { text: '', truncated: true, ...(echoed ? { echoed: true } : {}) };
  };
  if (initialBytes > MAX_STREAMED_OMIT_BYTES) return fail();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const omitter = createJsonFieldOmitter({
    omit: omitSet,
    maxKeptBytes,
    maxDepth: MAX_STREAMED_OMIT_DEPTH,
    apiKey,
  });
  const feed = (chunk: Uint8Array | undefined): JsonOmitFeed => {
    let piece: string;
    try {
      piece = chunk
        ? decoder.decode(chunk, { stream: true })
        : decoder.decode();
    } catch {
      return 'fail';
    }
    return omitter.feed(piece);
  };
  let totalBytes = initialBytes;
  for (const chunk of initialChunks) {
    const s = feed(chunk);
    if (s !== 'ok') return fail(s === 'echo');
  }
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    if ((totalBytes += next.value.byteLength) > MAX_STREAMED_OMIT_BYTES)
      return fail();
    const s = feed(next.value);
    if (s !== 'ok') return fail(s === 'echo');
  }
  const tail = feed(undefined);
  if (tail !== 'ok') return fail(tail === 'echo');
  const done = omitter.finish();
  if (done.kind !== 'ok') return fail(done.kind === 'echo');
  return { text: done.text, truncated: false, omitted: true };
}

interface Snapshot {
  readonly path: string;
  readonly method: CloudAccountRequestMethod;
  readonly body: string | FormData | undefined;
  readonly downloadArchive: boolean;
  readonly ifNoneMatch: string | undefined;
  readonly ifMatch: string | undefined;
  readonly idempotencyKey: string | undefined;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly expectedCredentialGeneration: number | undefined;
  readonly expectedAccountId: string | undefined;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number | undefined;
  readonly omitOversizedJsonFields: readonly string[] | undefined;
  readonly signal: AbortSignal | undefined;
  readonly requireValidated401: boolean;
  readonly keepRefusalStatusOnBodyError: boolean;
  readonly requireApplicationJsonErrors: boolean;
}

function snapshot(
  input: CloudAccountRequest,
  defaultTimeoutMs: number,
): Snapshot | CloudAccountRequestRefusal {
  const {
    audience,
    path,
    method = 'GET',
    body: rawBody,
    sessionArchive,
    ifNoneMatch,
    ifMatch,
    idempotencyKey,
    headers: rawHeaders,
    expectedCredentialGeneration,
    expectedAccountId,
    timeoutMs = defaultTimeoutMs,
    maxResponseBytes,
    omitOversizedJsonFields: rawOmitFields,
    signal,
    requireValidated401 = false,
    keepRefusalStatusOnBodyError = false,
    requireApplicationJsonErrors = false,
  } = input;
  if (!validAudience(audience)) return refused('audience');
  if (!validPath(path)) return refused('path');
  if (!METHODS.has(method)) return refused('invalid_request');
  const headers = extraHeaders(rawHeaders);
  if (headers === null) return refused('invalid_request');
  if (
    typeof requireValidated401 !== 'boolean' ||
    typeof keepRefusalStatusOnBodyError !== 'boolean' ||
    typeof requireApplicationJsonErrors !== 'boolean' ||
    (keepRefusalStatusOnBodyError && !requireValidated401)
  )
    return refused('invalid_request');
  for (const header of [ifNoneMatch, ifMatch, idempotencyKey])
    if (header !== undefined && !validHeaderValue(header))
      return refused('invalid_request');
  if (
    expectedCredentialGeneration !== undefined &&
    (!Number.isSafeInteger(expectedCredentialGeneration) ||
      expectedCredentialGeneration < 0)
  )
    return refused('invalid_request');
  if (expectedAccountId !== undefined && !expectedAccountId.trim())
    return refused('invalid_request');
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > CLOUD_ACCOUNT_REQUEST_MAX_TIMEOUT_MS
  )
    return refused('invalid_request');
  if (
    maxResponseBytes !== undefined &&
    (!Number.isSafeInteger(maxResponseBytes) ||
      maxResponseBytes < 1 ||
      maxResponseBytes > CLOUD_ACCOUNT_REQUEST_MAX_RESPONSE_BYTES)
  )
    return refused('invalid_request');
  let omitOversizedJsonFields: readonly string[] | undefined;
  if (rawOmitFields !== undefined) {
    if (
      !Array.isArray(rawOmitFields) ||
      rawOmitFields.length === 0 ||
      rawOmitFields.length > 8
    )
      return refused('invalid_request');
    const copied: string[] = [];
    for (const f of rawOmitFields) {
      if (typeof f !== 'string' || !OMIT_FIELD_PATTERN.test(f))
        return refused('invalid_request');
      copied.push(f);
    }
    omitOversizedJsonFields = copied;
  }
  let body: string | FormData | undefined;
  const downloadArchive = sessionArchive === 'download';
  if (sessionArchive !== undefined) {
    if (
      rawBody !== undefined ||
      !expectedAccountId ||
      expectedCredentialGeneration === undefined ||
      !requireValidated401
    )
      return refused('invalid_request');
    if (sessionArchive === 'download') {
      if (
        method !== 'GET' ||
        audience.operation !== 'core.chat.transfer.import.inspect' ||
        !/^\/api\/v1\/canopy\/session-exports\/[a-zA-Z0-9_-]+\/bundle$/.test(
          path,
        )
      )
        return refused('invalid_request');
    } else {
      if (
        method !== 'POST' ||
        audience.operation !== 'core.chat.transfer.export' ||
        path !== '/api/v1/canopy/session-exports' ||
        !sessionArchive
      )
        return refused('invalid_request');
      const { metadata, bytes } = sessionArchive;
      if (
        typeof metadata !== 'string' ||
        metadata.length > 1024 * 1024 ||
        !(bytes instanceof Uint8Array) ||
        bytes.byteLength === 0 ||
        bytes.byteLength > MAX_SESSION_ARCHIVE
      )
        return refused('invalid_request');
      body = new FormData();
      body.append('metadata', metadata);
      body.append(
        'bundle',
        new Blob([new Uint8Array(bytes)], { type: 'application/gzip' }),
        'bundle.tar.gz',
      );
    }
  } else if (rawBody !== undefined && method !== 'GET') {
    try {
      body = JSON.stringify(rawBody);
    } catch {
      return refused('invalid_request');
    }
    if (body === undefined) return refused('invalid_request');
  }
  return {
    path,
    method,
    body,
    downloadArchive,
    ifNoneMatch,
    ifMatch,
    idempotencyKey,
    headers,
    expectedCredentialGeneration,
    expectedAccountId,
    timeoutMs,
    maxResponseBytes,
    omitOversizedJsonFields,
    signal,
    requireValidated401,
    keepRefusalStatusOnBodyError,
    requireApplicationJsonErrors,
  };
}

function isJsonErrorContentType(
  header: string | null,
  requireApplicationJson: boolean,
): boolean {
  const lower = (header ?? '').toLowerCase();
  if (!requireApplicationJson) return lower.includes('json');
  const mediaType = lower.split(';', 1)[0]?.trim() ?? '';
  return mediaType === 'application/json';
}

function hasNonEmptyStringField(
  record: Record<string, unknown>,
  key: string,
): boolean {
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0;
}

function hasValidatedCloudErrorEnvelope(body: unknown): boolean {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return false;
  const record: Record<string, unknown> = { ...body };
  if (hasNonEmptyStringField(record, 'error')) return true;
  const nested = record['error'];
  if (typeof nested === 'object' && nested !== null && !Array.isArray(nested))
    return hasNonEmptyStringField({ ...nested }, 'message');
  return false;
}

export function echoes(
  text: string | null | undefined,
  apiKey: string,
): boolean {
  if (!text) return false;
  const bare = apiKey.trim();
  return bare.length > 0 && text.includes(bare);
}

export function echoesDecoded(
  value: unknown,
  apiKey: string,
  depth = 0,
): boolean {
  if (depth > 64) return true;
  if (typeof value === 'string') return echoes(value, apiKey);
  if (Array.isArray(value))
    return value.some((item) => echoesDecoded(item, apiKey, depth + 1));
  if (typeof value === 'object' && value !== null)
    return Object.entries(value).some(
      ([key, item]) =>
        echoes(key, apiKey) || echoesDecoded(item, apiKey, depth + 1),
    );
  return false;
}

export function createCloudAccountRequestPort(options: {
  readonly authority: Pick<
    CloudAccountAuthority,
    | 'read'
    | 'beginProbe'
    | 'isProbeSuperseded'
    | 'recordCredentialRejected'
    | 'onAccountChanged'
    | 'onCustodyInvalidated'
  >;
  readonly baseUrl: string | null;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}): CloudAccountRequestPort {
  const fetcher = options.fetch ?? fetch;
  const baseUrl = options.baseUrl?.replace(/\/+$/, '') ?? null;
  const defaultTimeoutMs =
    options.timeoutMs ?? CLOUD_ACCOUNT_REQUEST_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? CLOUD_ACCOUNT_MAX_RESPONSE_BYTES;

  type Held =
    | {
        readonly kind: 'ready';
        readonly apiKey: string;
        readonly accountId: string | null;
        readonly credentialGeneration: number;
      }
    | CloudAccountRequestRefusal;

  async function hold(): Promise<Held> {
    if (options.signal?.aborted) return refused('revoked');
    if (baseUrl === null) return refused('no_cloud');
    let read: Awaited<ReturnType<CloudAccountAuthority['read']>>;
    try {
      read = await options.authority.read();
    } catch {
      return refused('source_failed');
    }
    if (options.signal?.aborted) return refused('revoked');
    if (read.kind === 'inactive') return refused('inactive');
    if (read.kind !== 'ok') return refused('unavailable');
    if (!hasCloudAccountCredential(read.record)) return refused('signed_out');
    if (read.sessionExpired) return refused('session_expired');
    return {
      kind: 'ready',
      apiKey: read.record.apiKey,
      accountId: read.record.accountId,
      credentialGeneration: read.credentialGeneration,
    };
  }

  async function admit(): Promise<
    | {
        readonly held: Extract<Held, { kind: 'ready' }>;
        readonly probe: ReturnType<CloudAccountAuthority['beginProbe']>;
      }
    | CloudAccountRequestRefusal
  > {
    for (let attempt = 0; attempt < 2; attempt++) {
      let probe: ReturnType<CloudAccountAuthority['beginProbe']>;
      try {
        probe = options.authority.beginProbe();
      } catch {
        return refused('source_failed');
      }
      const held = await hold();
      if (held.kind !== 'ready') return held;
      let superseded: boolean;
      try {
        superseded = options.authority.isProbeSuperseded(probe);
      } catch {
        return refused('source_failed');
      }
      if (!superseded) return { held, probe };
    }
    return refused('stale');
  }

  return {
    async current(): Promise<CloudAccountRequestIdentity> {
      const held = await hold();
      if (held.kind !== 'ready') return held;
      return {
        kind: 'ready',
        accountId: held.accountId,
        credentialGeneration: held.credentialGeneration,
      };
    },

    onAccountChanged(
      listener: (notice?: CloudAccountChangeNotice) => void,
    ): () => void {
      const offChanged = options.authority.onAccountChanged(listener);
      const offCustody = options.authority.onCustodyInvalidated?.(listener);
      return (): void => {
        offChanged();
        offCustody?.();
      };
    },

    async request(input): Promise<CloudAccountRequestResult> {
      const request = snapshot(input, defaultTimeoutMs);
      if ('kind' in request) return request;
      request.signal?.throwIfAborted();
      const admitted = await admit();
      if ('kind' in admitted) return admitted;
      const { held, probe } = admitted;
      request.signal?.throwIfAborted();
      if (
        request.expectedCredentialGeneration !== undefined &&
        held.credentialGeneration !== request.expectedCredentialGeneration
      )
        return refused('stale');
      if (
        request.expectedAccountId !== undefined &&
        held.accountId !== request.expectedAccountId
      )
        return refused('account_mismatch');
      if (baseUrl === null) return refused('no_cloud');

      const headers = new Headers(
        request.headers.map(([name, value]): [string, string] => [name, value]),
      );
      headers.set(
        'Accept',
        request.downloadArchive
          ? 'application/octet-stream'
          : 'application/json',
      );
      try {
        applyCloudAccountHeader(headers, held.apiKey);
      } catch {
        return refused('unavailable');
      }
      if (request.ifNoneMatch !== undefined)
        headers.set('If-None-Match', request.ifNoneMatch);
      if (request.ifMatch !== undefined)
        headers.set('If-Match', request.ifMatch);
      if (request.idempotencyKey !== undefined)
        headers.set('Idempotency-Key', request.idempotencyKey);
      if (typeof request.body === 'string')
        headers.set('Content-Type', 'application/json');
      try {
        if (options.authority.isProbeSuperseded(probe)) return refused('stale');
      } catch {
        return refused('source_failed');
      }
      const deadline = AbortSignal.timeout(request.timeoutMs);
      const unreachable = (): CloudAccountRequestRefusal =>
        deadline.aborted
          ? { ...refused('unreachable'), timedOut: true }
          : refused('unreachable');
      const signals = [deadline];
      if (request.signal) signals.push(request.signal);
      if (options.signal) signals.push(options.signal);
      let response: Response;
      try {
        response = await fetcher(`${baseUrl}${request.path}`, {
          method: request.method,
          headers,
          redirect: request.keepRefusalStatusOnBodyError ? 'manual' : 'error',
          signal: AbortSignal.any(signals),
          ...(request.body !== undefined ? { body: request.body } : {}),
        });
      } catch {
        request.signal?.throwIfAborted();
        if (options.signal?.aborted) return refused('revoked');
        return unreachable();
      } finally {
        headers.delete('authorization');
      }

      if (
        request.keepRefusalStatusOnBodyError &&
        (response.type === 'opaqueredirect' ||
          (response.status >= 300 && response.status <= 399))
      ) {
        void response.body?.cancel().catch(() => undefined);
        if (response.type === 'opaqueredirect')
          return refused('invalid_response');
        const fullRequestId3xx = rawRequestId(response);
        const requestId3xx = boundedRequestId(fullRequestId3xx);
        if (echoes(fullRequestId3xx, held.apiKey))
          return refused('invalid_response');
        return {
          kind: 'response',
          status: response.status,
          body: null,
          credentialGeneration: held.credentialGeneration,
          accountId: held.accountId,
          ...(requestId3xx !== undefined ? { requestId: requestId3xx } : {}),
        };
      }

      if (response.status === 401) {
        const evict401 = async (): Promise<void> => {
          await options.authority
            .recordCredentialRejected(
              held.credentialGeneration,
              'rejected',
              probe,
            )
            .catch(() => undefined);
        };
        if (!request.requireValidated401) {
          void response.body?.cancel().catch(() => undefined);
          await evict401();
          return refused('rejected');
        }
        const fullRequestId401 = rawRequestId(response);
        const requestId401 = boundedRequestId(fullRequestId401);
        const retryAfterMs401 = parseRetryAfterMs(
          response.headers.get('retry-after'),
        );
        if (echoes(fullRequestId401, held.apiKey)) {
          void response.body?.cancel().catch(() => undefined);
          await evict401();
          return refused('rejected');
        }
        let read401: { readonly text: string; readonly truncated: boolean };
        try {
          read401 = await readBounded(response, MAX_ERROR_RESPONSE_BYTES);
        } catch {
          request.signal?.throwIfAborted();
          if (options.signal?.aborted) return refused('revoked');
          if (!request.keepRefusalStatusOnBodyError) return unreachable();
          read401 = { text: '', truncated: true };
        }
        if (echoes(read401.text, held.apiKey)) {
          await evict401();
          return refused('rejected');
        }
        const json401 = isJsonErrorContentType(
          response.headers.get('content-type'),
          request.requireApplicationJsonErrors,
        );
        let parsed401: unknown = null;
        if (json401 && !read401.truncated && read401.text.trim().length > 0) {
          try {
            parsed401 = JSON.parse(read401.text);
          } catch {
            parsed401 = null;
          }
        }
        if (echoesDecoded(parsed401, held.apiKey)) {
          await evict401();
          return refused('rejected');
        }
        if (hasValidatedCloudErrorEnvelope(parsed401)) {
          await evict401();
          return {
            kind: 'refused',
            reason: 'rejected',
            body: parsed401,
            ...(requestId401 !== undefined ? { requestId: requestId401 } : {}),
            ...(retryAfterMs401 !== undefined
              ? { retryAfterMs: retryAfterMs401 }
              : {}),
          };
        }
        return {
          kind: 'response',
          status: 401,
          body: null,
          credentialGeneration: held.credentialGeneration,
          accountId: held.accountId,
          ...(requestId401 !== undefined ? { requestId: requestId401 } : {}),
          ...(retryAfterMs401 !== undefined
            ? { retryAfterMs: retryAfterMs401 }
            : {}),
        };
      }

      const fullRequestId = rawRequestId(response);
      const requestId = boundedRequestId(fullRequestId);
      const etag = response.headers.get('etag') ?? undefined;
      if (echoes(fullRequestId, held.apiKey) || echoes(etag, held.apiKey)) {
        void response.body?.cancel().catch(() => undefined);
        return refused('invalid_response');
      }
      const retryAfterMs = parseRetryAfterMs(
        response.headers.get('retry-after'),
      );
      const ok = response.status >= 200 && response.status <= 299;
      const meta = {
        kind: 'response' as const,
        status: response.status,
        credentialGeneration: held.credentialGeneration,
        accountId: held.accountId,
        ...(requestId !== undefined ? { requestId } : {}),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...((ok || response.status === 304) && etag !== undefined
          ? { etag }
          : {}),
      };
      if (response.status === 204 || response.status === 304) {
        void response.body?.cancel().catch(() => undefined);
        return { ...meta, body: null };
      }
      const responseLimit =
        request.maxResponseBytes !== undefined
          ? options.maxResponseBytes !== undefined
            ? Math.min(request.maxResponseBytes, options.maxResponseBytes)
            : request.maxResponseBytes
          : maxBytes;
      let read: {
        readonly text: string;
        readonly truncated: boolean;
        readonly omitted?: boolean;
        readonly echoed?: boolean;
      };
      try {
        if (ok && request.downloadArchive) {
          const reader = response.body?.getReader();
          if (!reader) return refused('invalid_response');
          const chunks: Uint8Array[] = [];
          let size = 0;
          try {
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) break;
              size += chunk.value.byteLength;
              if (
                size >
                Math.min(
                  options.maxResponseBytes ?? MAX_SESSION_ARCHIVE,
                  MAX_SESSION_ARCHIVE,
                )
              ) {
                void reader.cancel().catch(() => undefined);
                return refused('invalid_response');
              }
              chunks.push(chunk.value);
            }
          } finally {
            reader.releaseLock();
          }
          const bytes = Buffer.concat(chunks);
          if (!bytes.length || bytes.includes(held.apiKey))
            return refused('invalid_response');
          return { ...meta, body: bytes };
        }
        read = await readBounded(
          response,
          ok ? responseLimit : MAX_ERROR_RESPONSE_BYTES,
          ok ? request.omitOversizedJsonFields : undefined,
          held.apiKey,
        );
      } catch {
        request.signal?.throwIfAborted();
        if (options.signal?.aborted) return refused('revoked');
        if (
          request.keepRefusalStatusOnBodyError &&
          response.status >= 400 &&
          response.status <= 499
        )
          return { ...meta, body: null };
        return unreachable();
      }
      const unusable = (): CloudAccountRequestRefusal =>
        refused('invalid_response');
      if (read.echoed || echoes(read.text, held.apiKey)) return unusable();
      const json = isJsonErrorContentType(
        response.headers.get('content-type'),
        request.requireApplicationJsonErrors,
      );
      let parsed: unknown = null;
      if (!read.truncated && read.text.trim().length > 0) {
        try {
          parsed = JSON.parse(read.text);
        } catch {
          if (ok) return unusable();
        }
      } else if (ok && read.truncated) return unusable();
      if (echoesDecoded(parsed, held.apiKey)) return unusable();
      if (!ok && !json) parsed = null;
      return {
        ...meta,
        body: parsed,
        ...(read.omitted ? { omittedJsonFields: true } : {}),
      };
    },
  };
}

export function withCloudAccountRejection(
  authority: CloudAccountAuthority,
  fetcher: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    const presented = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    )
      .get('authorization')
      ?.trimEnd();
    let probe: ReturnType<CloudAccountAuthority['beginProbe']> | undefined;
    try {
      probe = presented ? authority.beginProbe() : undefined;
    } catch {
      probe = undefined;
    }
    const response = await fetcher(input, init);
    if (response.status !== 401 || !presented || !probe) return response;
    try {
      const read = await authority.read();
      if (
        read.kind === 'ok' &&
        hasCloudAccountCredential(read.record) &&
        presented === `Bearer ${read.record.apiKey.trimEnd()}`
      )
        await authority.recordCredentialRejected(
          read.credentialGeneration,
          'rejected',
          probe,
        );
    } catch {}
    return response;
  };
}
