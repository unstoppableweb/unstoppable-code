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

/**
 * Daemon cloud-account custody, consumer side (CAN-6997).
 *
 * Core-internal port: a core-daemon handler reaches the Canopy Cloud with the
 * daemon's own account through this port only. It never receives the account
 * credential, a vault or a writer; it names an audience, a path under the
 * build's `/api/v1/` and a JSON body, and gets back a status and a parsed body
 * or a closed refusal. Same shape and naming as the GitHub credential lease
 * (`git/github-credential-lease.ts`).
 *
 * - Generation check: every request is bound to the credential generation it
 *   read, and to a probe fence taken before that read; a caller may pin a
 *   generation (`expectedCredentialGeneration`) or an account
 *   (`expectedAccountId`). The check is before send: a caller that caches a
 *   result compares `credentialGeneration` with `current()` afterwards.
 * - 401 eviction: a 401 records the rejection for the generation it presented
 *   (the authority marks the session expired and retires every header), and
 *   the caller gets `rejected`, never the response. With
 *   `requireValidated401`, two 401s evict: a validated JSON error envelope,
 *   whose bounded body comes back on `rejected` (the handler picks its
 *   fields), and one whose body or request id echoes the credential, which
 *   comes back `rejected` with its body and request id withheld. An
 *   unvalidated (non-JSON / captive-portal), non-echoing 401 is returned as
 *   a plain `response` without evicting.
 * - Fail closed: an unprovisioned, unreadable, signed-out or expired account,
 *   a build without Cloud, an off-endpoint path or a thrown authority all
 *   refuse. Nothing falls back to another credential or to a client.
 * - No credential on the wire: results, refusals and thrown errors carry no
 *   credential, URL or request header, and a response that echoes the
 *   credential is refused. Only the Cloud origin receives it.
 */

export type CloudAccountRequestReason =
  /** This daemon holds no provisioned account. */
  | 'inactive'
  /** This build has no Cloud endpoint (local-only). */
  | 'no_cloud'
  /** The provisioned account holds no credential (guest or signed out). */
  | 'signed_out'
  /** A Cloud 401 evicted the current generation; the desktop must re-provision. */
  | 'session_expired'
  /** Custody is unreadable, busy or its last write's outcome is unknown. */
  | 'unavailable'
  /** Custody moved from the generation the caller pinned or the port read. */
  | 'stale';

export type CloudAccountRequestRefusal = {
  readonly kind: 'refused';
  readonly reason:
    | CloudAccountRequestReason
    /** This request got a 401; the generation it used is now evicted. */
    | 'rejected'
    /** Custody holds another account than `expectedAccountId`; nothing was sent. */
    | 'account_mismatch'
    | 'audience'
    | 'path'
    /** A method, body, header, timeout or generation the port does not take. */
    | 'invalid_request'
    /** The port was disposed with its owner. */
    | 'revoked'
    /** The custody authority threw: distinct from an absent account. */
    | 'source_failed'
    /** No response: network failure or the port's deadline. */
    | 'unreachable'
    /** A 2xx body over the size bound or not JSON, or a response echoing the credential. */
    | 'invalid_response';
  /**
   * Sanitized JSON error envelope from a validated 401 when the caller opted
   * into `requireValidated401`; never populated if the response echoed the
   * credential.
   */
  readonly body?: unknown;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  /** On `unreachable`: the port's own deadline ended the request. */
  readonly timedOut?: true;
};

export interface CloudAccountRequestAudience {
  /** The census operation id the request serves, e.g. `core.memory.sync.run`. */
  readonly operation: string;
  /** One dispatch, matching ExecutionSecretAudience.key. */
  readonly key: string;
}

export type CloudAccountRequestMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE';

export interface CloudAccountRequest {
  readonly audience: CloudAccountRequestAudience;
  readonly method?: CloudAccountRequestMethod;
  /**
   * Under `/api/v1/`, optionally with a query. Never a full URL: the origin is
   * the build's Cloud endpoint, fixed at composition.
   */
  readonly path: string;
  /** JSON-serializable; ignored on GET. */
  readonly body?: unknown;
  readonly ifNoneMatch?: string;
  readonly ifMatch?: string;
  /** Sent as `Idempotency-Key`, for writes a caller may retry. */
  readonly idempotencyKey?: string;
  /**
   * Extra request headers as a plain record, only those named in
   * CLOUD_ACCOUNT_REQUEST_EXTRA_HEADER_NAMES and only with a value the port
   * takes; any other name, value or shape refuses `invalid_request` before a
   * read. They never replace the port's own.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /** Refuse `stale` unless custody still holds this generation. */
  readonly expectedCredentialGeneration?: number;
  /** Refuse `account_mismatch` unless custody holds this account. */
  readonly expectedAccountId?: string;
  /** Per-request deadline, 1 ms to 120 s; the port's default otherwise. */
  readonly timeoutMs?: number;
  /**
   * Optional per-request cap for 2xx response bodies, 1 B to
   * {@link CLOUD_ACCOUNT_REQUEST_MAX_RESPONSE_BYTES}. Defaults to the port's
   * configured cap ({@link CLOUD_ACCOUNT_MAX_RESPONSE_BYTES}).
   */
  readonly maxResponseBytes?: number;
  /** Top-level JSON object keys to omit while streaming a 2xx response over `maxResponseBytes`. */
  readonly omitOversizedJsonFields?: readonly string[];
  readonly signal?: AbortSignal;
  /**
   * When true, two 401s evict custody (each fenced to the generation the
   * request presented) and return `rejected`: a validated Cloud JSON error
   * envelope (`{ error: "..." }` or `{ error: { message: "..." } }`) that
   * does not echo the credential, with its sanitized `body`, `requestId` and
   * `retryAfterMs`; and a 401 whose body or request id echoes the credential,
   * with its body and request id withheld. An unvalidated (non-JSON /
   * captive-portal), non-echoing 401 returns a plain
   * `{ kind: 'response', status: 401, body: null, ... }` without evicting.
   */
  readonly requireValidated401?: boolean;
  /**
   * When true alongside `requireValidated401`:
   * - a 4xx whose body cannot be read keeps its status with a null body
   *   instead of `unreachable` (a 401 stays an unvalidated HTTP 401 without
   *   evicting; 404 or 429 keeps its status); and
   * - `fetch` uses `redirect: 'manual'` so a received 3xx is returned directly
   *   with a null body as a definite refusal without following the redirect or
   *   forwarding `Authorization` to its `Location`.
   * Headers arrived, so neither is a lost reply. A failure before headers and
   * any 5xx or 2xx body failure stay `unreachable`. Scoped to keyed custody
   * writes so a broken-body or redirect refusal never marks an in-doubt delete
   * as sent while existing reads keep `redirect: 'error'` and `unreachable`
   * retries.
   */
  readonly keepRefusalStatusOnBodyError?: boolean;
  /**
   * When true, non-2xx error bodies (including 401 under `requireValidated401`)
   * are parsed only when the response's media type is `application/json`
   * (matching Electron main's `client.ts`), keeping vendor/problem media types
   * such as `application/problem+json` unvalidated (`body: null`).
   */
  readonly requireApplicationJsonErrors?: boolean;
}

export interface CloudAccountResponse {
  readonly kind: 'response';
  /**
   * Any status but 401 (a 401 is the `rejected` refusal), except a
   * non-JSON / captive-portal 401 under `requireValidated401`.
   */
  readonly status: number;
  /** Parsed JSON, or null for an empty, non-JSON or oversized error body. */
  readonly body: unknown;
  /** The generation whose credential this request presented. */
  readonly credentialGeneration: number;
  readonly accountId: string | null;
  readonly etag?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  /** True when `omitOversizedJsonFields` omitted oversized top-level fields. */
  readonly omittedJsonFields?: boolean;
}

export type CloudAccountRequestResult =
  | CloudAccountResponse
  | CloudAccountRequestRefusal;

/** Credential-free identity of the account requests would present. */
export type CloudAccountRequestIdentity =
  | {
      readonly kind: 'ready';
      readonly accountId: string | null;
      readonly credentialGeneration: number;
    }
  | CloudAccountRequestRefusal;

export interface CloudAccountRequestPort {
  /** What `request` would present now, without a request. */
  current(): Promise<CloudAccountRequestIdentity>;
  request(input: CloudAccountRequest): Promise<CloudAccountRequestResult>;
  /**
   * Account change, sign-out, eviction or custody invalidation. A notice
   * raised by a save carries that save's probe; custody invalidation carries
   * none.
   */
  onAccountChanged(
    listener: (notice?: CloudAccountChangeNotice) => void,
  ): () => void;
}

export const CLOUD_ACCOUNT_REQUEST_TIMEOUT_MS = 30_000;
export const CLOUD_ACCOUNT_REQUEST_MAX_TIMEOUT_MS = 120_000;
export const CLOUD_ACCOUNT_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
/** Upper bound for per-request response caps (e.g. full shared-plan detail with 5 MiB diagrams + 1 MiB content). */
export const CLOUD_ACCOUNT_REQUEST_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_ERROR_RESPONSE_BYTES = 16 * 1024;
/**
 * A reply read with omitted fields keeps at most `maxResponseBytes`, so its
 * memory never grows with the reply; this cap and the request deadline bound
 * only how long it streams. It is set far above the largest shared-plan
 * detail seen, so a committed write's reply is read rather than lost.
 */
const MAX_STREAMED_OMIT_BYTES = 1024 * 1024 * 1024;
/** Nesting allowed in any value of a reply read with omitted fields. */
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

/**
 * The extra headers a caller may send, lower-case, each with the values it
 * takes. Labs v2 choices are served only to a request naming the version
 * (CAN-6997 follow-up, Ruling 15:58 OQ1 A). Module-private: no caller can
 * widen it at runtime.
 */
const EXTRA_HEADERS: ReadonlyMap<string, RegExp> = new Map([
  [LABS_EXPERIMENTS_VERSION_HEADER, /^[1-9][0-9]{0,2}$/],
  // The Agent Ledger Feed's mirror reads (CAN-9905 LG-4, Ruling 20:27 Q6):
  // version 2 rows with their global owners, and operations and parents.
  [LEDGER_MIRROR_VERSION_HEADER.toLowerCase(), /^[12]$/],
  [LEDGER_MIRROR_CAPABILITIES_HEADER.toLowerCase(), /^operations$/],
  // The capability package version a shared-skill read speaks (CAN-9911 S2).
  [PIPELINE_PACKAGE_VERSION_HEADER.toLowerCase(), /^[1-9][0-9]{0,2}$/],
  // The workspace template reader version for authenticated pin reads (CAN-10044 U2 / CAN-9912).
  [
    SHARED_WORKSPACE_TEMPLATE_READER_VERSION_HEADER.toLowerCase(),
    /^[1-9][0-9]{0,2}$/,
  ],
  // Turn feedback work-owner attribution (CAN-9905 / CAN-4171): `personal` or `org:<uuid>`.
  [
    AI_CREDITS_WORK_OWNER_HEADER.toLowerCase(),
    /^(?:personal|org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/,
  ],
]);

/** The names CloudAccountRequest.headers may carry. */
export const CLOUD_ACCOUNT_REQUEST_EXTRA_HEADER_NAMES: readonly string[] =
  Object.freeze([...EXTRA_HEADERS.keys()]);

/**
 * Copies the allowlisted headers once, or null for any other input. Only a
 * plain record's own data properties count: a Headers, Map, class instance,
 * inherited or accessor property refuses rather than reading as empty.
 */
function extraHeaders(
  raw: unknown,
): ReadonlyArray<readonly [string, string]> | null {
  // Reflection on a revoked or trapping proxy throws: that is a refusal too.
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

/** `/api/v1/` plus safe path characters; no traversal, scheme or fragment. */
function validPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length > 4_096) return false;
  if (!path.startsWith('/api/v1/')) return false;
  const [pathname] = path.split('?', 1);
  if (pathname === undefined || !/^[A-Za-z0-9\-._~/%:@]+$/.test(pathname))
    return false;
  if (/(^|\/)\.\.?(\/|$)/.test(pathname) || pathname.includes('//'))
    return false;
  // Encoded separators or dots could re-form traversal after decoding.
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

/** A header value the port forwards: printable ASCII, bounded. */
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
  // Decoding is the only step that throws here: malformed UTF-8 refuses the
  // reply. A stream error (timeout, cancel) propagates like any other read.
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

/** The request fields, copied once: later caller mutation changes nothing. */
interface Snapshot {
  readonly path: string;
  readonly method: CloudAccountRequestMethod;
  readonly body: string | undefined;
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
  // Each field is read once, here; validation runs on these copies.
  const {
    audience,
    path,
    method = 'GET',
    body: rawBody,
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
  let body: string | undefined;
  if (rawBody !== undefined && method !== 'GET') {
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

/** Whether a parsed error body carries the Cloud API's JSON error envelope. */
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

/** The credential, bare and as presented, in any text a response returns. */
export function echoes(
  text: string | null | undefined,
  apiKey: string,
): boolean {
  if (!text) return false;
  const bare = apiKey.trim();
  return bare.length > 0 && text.includes(bare);
}

/** The credential in any decoded JSON string or property name. */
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
  /** Null when the build has no Cloud: every request refuses `no_cloud`. */
  readonly baseUrl: string | null;
  readonly fetch?: typeof fetch;
  /** Trusted owner's lifetime; disposal refuses every later request. */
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

  /**
   * The credential with a probe fence taken before its read. A write or probe
   * result between the two would leave a 401 unrecordable for the credential
   * actually sent, so that read is retried once and otherwise refused.
   */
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

      // Allowlisted extras first: none can name a header the port sets.
      const headers = new Headers(
        request.headers.map(([name, value]): [string, string] => [name, value]),
      );
      headers.set('Accept', 'application/json');
      try {
        applyCloudAccountHeader(headers, held.apiKey);
      } catch {
        // Its error is credential-free, but a malformed key is no answer.
        return refused('unavailable');
      }
      if (request.ifNoneMatch !== undefined)
        headers.set('If-None-Match', request.ifNoneMatch);
      if (request.ifMatch !== undefined)
        headers.set('If-Match', request.ifMatch);
      if (request.idempotencyKey !== undefined)
        headers.set('Idempotency-Key', request.idempotencyKey);
      if (request.body !== undefined)
        headers.set('Content-Type', 'application/json');
      // Synchronous with the send: a sign-out, replacement or rejection that
      // committed since admission refuses instead of presenting the old key.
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
          // Opted-in keyed writes use `manual` so a 3xx is a definite refusal
          // without following or forwarding Authorization; reads keep `error`.
          redirect: request.keepRefusalStatusOnBodyError ? 'manual' : 'error',
          signal: AbortSignal.any(signals),
          ...(request.body !== undefined ? { body: request.body } : {}),
        });
      } catch {
        // The caller's own cancel surfaces as its reason; nothing else does.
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
          // Eviction: fenced to the generation this request presented; a newer
          // provision is left alone (`stale`).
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
          // The 401 arrived: an unreadable body leaves it unvalidated (kept
          // below as a plain 401), never a lost reply.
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
        // Non-JSON / captive-portal 401: do not evict custody; surface as an
        // unvalidated HTTP 401 response for the caller to classify.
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
        read = await readBounded(
          response,
          ok ? responseLimit : MAX_ERROR_RESPONSE_BYTES,
          ok ? request.omitOversizedJsonFields : undefined,
          held.apiKey,
        );
      } catch {
        request.signal?.throwIfAborted();
        if (options.signal?.aborted) return refused('revoked');
        // A refusal's headers arrived: its status stands, with no body.
        if (
          request.keepRefusalStatusOnBodyError &&
          response.status >= 400 &&
          response.status <= 499
        )
          return { ...meta, body: null };
        // A body that broke off proves nothing about a write: the caller
        // reconciles it with Cloud before acknowledging or resending.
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

/**
 * For a daemon consumer that still applies the header itself: a Cloud 401 on
 * a request that presented the custody credential evicts its generation, as
 * `request` does. The presented header and the probe fence are captured
 * before the send. Other requests and statuses pass through unchanged.
 */
export function withCloudAccountRejection(
  authority: CloudAccountAuthority,
  fetcher: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    // Fetch's precedence: init.headers replace a Request's own headers.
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
    } catch {
      // Eviction is best effort here; the caller still sees the 401.
    }
    return response;
  };
}
