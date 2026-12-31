import { CanopyOperationError, type RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreCatalogCollectionSharedModule,
  type CollectionSharedLinkStore,
} from '@canopy/core-runtime/node/catalog/collection-shared-handlers';
import {
  applyCloudAccountHeader,
  type DaemonCloudAccountServices,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';

/*
 * CAN-9911 T04: compose core.catalog.collection.shared.* for the daemon. The
 * hosted calls run under the daemon's own cloud account authority, never
 * Electron main's client; share links change through the daemon's one
 * Collection store (T02), the instance `links` is.
 */

const REQUEST_TIMEOUT_MS = 30_000;
/**
 * The largest success body held in memory whole: a memory bound, not a server
 * limit. The cloud enforces no bound on a whole reply (a Collection's stored
 * custom skill references are limited only by its 1 MiB document, and a detail
 * carries every one's full text), so neither a landed write nor a detail read
 * depends on its reply fitting here: past it, the reply is compacted
 * (`TopLevelCompactor`) and the caller is told so.
 */
export const MAX_COLLECTION_SHARED_SUCCESS_BYTES = 64 * 1024 * 1024;
/** The largest top-level member a compacted landed-write reply keeps. */
const MAX_COMPACTED_MEMBER_BYTES = 64 * 1024;
/** A `collection` or `rawCollection` member, as its first bytes spell it. */
const COLLECTION_MEMBER = /^\s*"(?:rawCollection|collection)"\s*:/;
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_REQUEST_ID = 128;

function retryAfterMs(header: string | null): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

/**
 * Keeps a JSON object body's top-level members of at most
 * MAX_COMPACTED_MEMBER_BYTES each, and drops larger ones (a detail's skill
 * texts), scanning the rest without holding it. The canonical `collection`
 * document callers hydrate from, and the `rawCollection` bytes its hash
 * covers, are kept at any size inside the memory bound: the cloud's 1 MiB
 * limit applies to the submitted document, and canonicalization (stored skill
 * names, pretty-printing) and JSON re-encoding can each grow them past it.
 * All kept members together never pass MAX_COLLECTION_SHARED_SUCCESS_BYTES;
 * past it a write's reply is a receipt (`detailOmitted`) and a read is
 * refused, never a detail without them.
 * A landed write's reply or a detail read over the memory bound still yields
 * the share's identity and document this way.
 */
class TopLevelCompactor {
  private depth = 0;
  private inString = false;
  private escaped = false;
  private started = false;
  private ended = false;
  private invalid = false;
  private member: Buffer[] = [];
  private memberBytes = 0;
  private memberLimit = MAX_COMPACTED_MEMBER_BYTES;
  private memberDropped = false;
  private readonly kept: string[] = [];
  private keptBytes = 0;

  push(bytes: Uint8Array): void {
    let from = 0;
    for (let i = 0; i < bytes.length && !this.invalid; i += 1) {
      const byte = bytes[i];
      const space =
        byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
      if (this.ended) {
        if (!space) this.invalid = true;
        continue;
      }
      if (!this.started) {
        if (space) continue;
        if (byte !== 0x7b) {
          this.invalid = true;
          continue;
        }
        this.started = true;
        this.depth = 1;
        from = i + 1;
        continue;
      }
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (byte === 0x5c) this.escaped = true;
        else if (byte === 0x22) this.inString = false;
        continue;
      }
      if (byte === 0x22) this.inString = true;
      else if (byte === 0x7b || byte === 0x5b) this.depth += 1;
      else if (byte === 0x7d || byte === 0x5d) {
        this.depth -= 1;
        if (this.depth === 0) {
          this.take(bytes, from, i);
          this.endMember();
          this.ended = true;
        } else if (this.depth < 0) this.invalid = true;
      } else if (byte === 0x2c && this.depth === 1) {
        this.take(bytes, from, i);
        this.endMember();
        from = i + 1;
      }
    }
    if (this.started && !this.ended && !this.invalid)
      this.take(bytes, from, bytes.length);
  }

  /** The kept members as an object, or `null` for a body that is not one. */
  finish(): Record<string, unknown> | null {
    if (this.invalid || !this.ended) return null;
    try {
      const parsed: unknown = JSON.parse(`{${this.kept.join(',')}}`);
      return typeof parsed === 'object' && parsed !== null
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }

  private take(bytes: Uint8Array, from: number, to: number): void {
    if (this.memberDropped || to <= from) return;
    this.member.push(Buffer.from(bytes.subarray(from, to)));
    this.memberBytes += to - from;
    if (this.memberBytes <= this.memberLimit) return;
    // Past the small-member cap, only the `collection` document and its
    // `rawCollection` bytes stay (the key is in the bytes held so far: they
    // are at least the cap), up to what the memory bound has left.
    if (
      this.memberLimit === MAX_COMPACTED_MEMBER_BYTES &&
      COLLECTION_MEMBER.test(
        Buffer.concat(this.member).subarray(0, 64).toString('utf8'),
      )
    )
      this.memberLimit = Math.max(
        MAX_COMPACTED_MEMBER_BYTES,
        MAX_COLLECTION_SHARED_SUCCESS_BYTES - this.keptBytes,
      );
    if (this.memberBytes > this.memberLimit) {
      this.memberDropped = true;
      this.member = [];
    }
  }

  private endMember(): void {
    if (!this.memberDropped) {
      const text = Buffer.concat(this.member).toString('utf8');
      if (text.trim().length > 0) {
        this.keptBytes += text.length;
        if (this.keptBytes > MAX_COLLECTION_SHARED_SUCCESS_BYTES)
          this.invalid = true;
        else this.kept.push(text);
      }
    }
    this.member = [];
    this.memberBytes = 0;
    this.memberLimit = MAX_COMPACTED_MEMBER_BYTES;
    this.memberDropped = false;
  }
}

/**
 * The body as text; past `max` bytes, `null` (the rest is dropped), or with
 * `compact` the body's small top-level members (`TopLevelCompactor`).
 */
async function boundedText(
  response: Response,
  max: number,
  compact = false,
): Promise<string | null | { compacted: Record<string, unknown> | null }> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  let chunks: Uint8Array[] = [];
  let total = 0;
  let compactor: TopLevelCompactor | undefined;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (compactor) {
        compactor.push(next.value);
        continue;
      }
      total += next.value.byteLength;
      if (total > max) {
        if (!compact) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        compactor = new TopLevelCompactor();
        for (const chunk of chunks) compactor.push(chunk);
        chunks = [];
        compactor.push(next.value);
        continue;
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (compactor) return { compacted: compactor.finish() };
  return Buffer.concat(chunks).toString('utf8');
}

function failed(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'internal',
    code: 'core.catalog.collection.shared.failed',
    message,
    retry: { kind: 'never' },
  });
}

export function createDaemonCollectionSharedModule(
  cloudAccount: DaemonCloudAccountServices,
  options: {
    cloud: DaemonCloudEndpoint;
    links: CollectionSharedLinkStore;
    fetch?: typeof globalThis.fetch;
  },
): RuntimeModule {
  const fetcher = options.fetch ?? globalThis.fetch;
  const { baseUrl, apiNamespace } = options.cloud;
  return createCoreCatalogCollectionSharedModule(
    {
      authority: cloudAccount.authority,
      apiPrefix: `/api/v1/${apiNamespace}`,
      async request({
        apiKey,
        path,
        method = 'GET',
        body,
        signal,
        ifNoneMatch,
        headers: extra,
        landed = false,
        compact = false,
      }) {
        const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const headers = new Headers({ ...extra, Accept: 'application/json' });
        applyCloudAccountHeader(headers, apiKey);
        if (ifNoneMatch !== undefined)
          headers.set('If-None-Match', ifNoneMatch);
        const hasBody = body !== undefined && method !== 'GET';
        if (hasBody) headers.set('Content-Type', 'application/json');
        const response = await fetcher(`${baseUrl}${path}`, {
          method,
          headers,
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          ...(hasBody ? { body: JSON.stringify(body) } : {}),
          redirect: 'error',
        });
        const id = (
          response.headers.get('x-request-id') ??
          response.headers.get('request-id')
        )?.trim();
        const retryMs = retryAfterMs(response.headers.get('retry-after'));
        const meta = {
          ...(id ? { requestId: id.slice(0, MAX_REQUEST_ID) } : {}),
          ...(retryMs !== undefined ? { retryAfterMs: retryMs } : {}),
        };
        const ok = response.status >= 200 && response.status <= 299;
        if (!ok || response.status === 204) {
          if (response.status === 204 || response.status === 304) {
            void response.body?.cancel().catch(() => undefined);
            return { status: response.status, body: null, ...meta };
          }
          // An error body is read for its envelope only, bounded, JSON or nothing.
          const text = await boundedText(response, MAX_ERROR_BYTES);
          let parsed: unknown = null;
          if (
            typeof text === 'string' &&
            text &&
            (response.headers.get('content-type') ?? '')
              .toLowerCase()
              .includes('application/json')
          ) {
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = null;
            }
          }
          return { status: response.status, body: parsed, ...meta };
        }
        const etag = response.headers.get('etag') ?? undefined;
        const date = Date.parse(response.headers.get('date') ?? '');
        const success = {
          status: response.status,
          ...meta,
          ...(Number.isFinite(date) ? { serverTimeMs: date } : {}),
        };
        // A landed write's reply is never refused for its size, and one that
        // cannot be read (dropped mid-body, timed out, not JSON) is reported
        // unreadable, not thrown: the share exists and the caller recovers it.
        // A compactible read past the bound comes back compacted, marked so;
        // any other read past it is refused, never held whole.
        let text: Awaited<ReturnType<typeof boundedText>>;
        try {
          text = await boundedText(
            response,
            MAX_COLLECTION_SHARED_SUCCESS_BYTES,
            landed || compact,
          );
        } catch (cause) {
          if (landed) return { ...success, body: null, unreadable: true };
          throw cause;
        }
        if (
          text === null ||
          (typeof text === 'object' && !landed && text.compacted === null)
        )
          throw failed(
            'Cloud response for shared Collections exceeded size limit.',
          );
        if (typeof text === 'object')
          return text.compacted === null
            ? { ...success, body: null, unreadable: true }
            : { ...success, body: text.compacted, compacted: true };
        if (text.trim().length === 0)
          return landed
            ? { ...success, body: null, unreadable: true }
            : { status: response.status, body: null, ...meta };
        try {
          return {
            ...success,
            body: JSON.parse(text),
            ...(etag !== undefined ? { etag } : {}),
          };
        } catch {
          if (landed) return { ...success, body: null, unreadable: true };
          throw failed('Cloud returned invalid JSON for shared Collections.');
        }
      },
    },
    options.links,
  );
}
