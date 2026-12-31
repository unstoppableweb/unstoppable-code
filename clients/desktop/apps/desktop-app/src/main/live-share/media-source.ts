import { randomUUID } from 'node:crypto';
import {
  LIVE_SHARE_HOST_ERROR_CODES,
  type LiveShareRangeReadParams,
  type LiveShareRangeReadResult,
} from '@canopy/protocol/canopy-core';
import {
  LIVE_SHARE_RANGE_READ_MAX_BYTES,
  liveShareRangeFileKind,
  liveShareRangeFileMaxBytes,
  type LiveShareRangeFileKind,
} from '@canopy/protocol/live-share';

/*
 * The viewer's media source (CAN-10565, part 2; docs/live-share.md): the
 * shared PDF, Office files and videos a viewer's file view renders are read
 * from the owner's computer in ranges, through one URL per open file tab on
 * a scheme only the app windows' session handles. A video element asks for
 * the ranges it plays and seeks to; a document is fetched whole, up to its
 * limit. Each range is read in chunks of at most 256 KiB, every chunk
 * admitted again on the owner's computer, and every chunk after the first
 * must find the same file (its size and modification time), so a file that
 * changes mid-read fails rather than joining two versions.
 *
 * Electron-free: main registers the scheme and passes requests to
 * `handle`.
 */

export const LIVE_SHARE_MEDIA_SCHEME = 'canopy-live-share-media';

/**
 * `standard` + `secure`: a real, secure origin per URL; `stream`: a video
 * element plays and seeks from ranges; `supportFetchAPI` + `corsEnabled`:
 * the file view fetches a document whole. Not granted: `bypassCSP`,
 * `allowServiceWorkers`, `codeCache`. Registered with the renderer scheme,
 * since Electron takes one registration per launch; only the app windows'
 * session handles it.
 */
export const LIVE_SHARE_MEDIA_SCHEME_PRIVILEGES = {
  scheme: LIVE_SHARE_MEDIA_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    stream: true,
    supportFetchAPI: true,
    corsEnabled: true,
  },
} as const;
const URL_PREFIX = `${LIVE_SHARE_MEDIA_SCHEME}://media/`;

/** Range reads one open file may have in flight. */
export const LIVE_SHARE_MEDIA_READS_PER_FILE = 2;
/** Range reads one share's view may have in flight. */
export const LIVE_SHARE_MEDIA_READS_PER_SHARE = 4;
/** A rate-limited chunk is tried again after this, at most this often. */
const RATE_LIMITED_RETRY_MS = 250;
const RATE_LIMITED_RETRIES = 40;
/** URLs one view keeps at once; its oldest goes first. */
const MAX_OPEN_MEDIA = 64;

export type LiveShareMediaRangeRequest = Omit<
  LiveShareRangeReadParams,
  'viewer'
>;

export interface LiveShareMediaSourceOptions {
  /** One chunk from the owner's computer, over the share's session. */
  readonly readRange: (
    grantId: string,
    request: LiveShareMediaRangeRequest,
  ) => Promise<LiveShareRangeReadResult>;
  readonly newToken?: () => string;
  /** Chunk size; tests read smaller ones. */
  readonly chunkBytes?: number;
}

interface FileVersion {
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

interface OpenMedia {
  readonly grantId: string;
  readonly fileRootId: string;
  readonly relativePath: string;
  /**
   * What the file is served as, from its name on this computer: the
   * owner's answer must agree, and never picks the type or the limit.
   */
  readonly served: {
    readonly kind: LiveShareRangeFileKind;
    readonly mediaType: string;
  };
  /** The version the first chunk found; every later chunk expects it. */
  version: FileVersion | null;
  readonly slots: Slots;
}

/** A counting semaphore: `acquire` waits for a free slot. */
class Slots {
  private used = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly max: number) {}

  async acquire(): Promise<() => void> {
    if (this.used >= this.max)
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.used += 1;
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      // The slot passes straight to the next waiter.
      if (next) next();
      else this.used -= 1;
    };
  }
}

/** A single `bytes=` range; null when absent or not one this source serves. */
export function parseMediaRange(
  header: string | null,
  sizeBytes: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  if (header === null) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return null;
  const [, from = '', to = ''] = match;
  if (from === '' && to === '') return null;
  if (from === '') {
    // A suffix: the last N bytes.
    const length = Number(to);
    if (length === 0 || sizeBytes === 0) return 'unsatisfiable';
    return { start: Math.max(0, sizeBytes - length), end: sizeBytes - 1 };
  }
  const start = Number(from);
  if (start >= sizeBytes) return 'unsatisfiable';
  const end = to === '' ? sizeBytes - 1 : Math.min(Number(to), sizeBytes - 1);
  if (end < start) return 'unsatisfiable';
  return { start, end };
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function status(code: number): Response {
  return new Response(null, {
    status: code,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export class LiveShareMediaSource {
  private readonly open = new Map<string, OpenMedia>();
  private readonly shareSlots = new Map<string, Slots>();
  private readonly chunkBytes: number;

  constructor(private readonly options: LiveShareMediaSourceOptions) {
    this.chunkBytes = Math.min(
      options.chunkBytes ?? LIVE_SHARE_RANGE_READ_MAX_BYTES,
      LIVE_SHARE_RANGE_READ_MAX_BYTES,
    );
  }

  /** A URL for one shared file of the view `grantId` names. */
  mint(
    grantId: string,
    fileRootId: string,
    relativePath: string,
  ): string | null {
    const served = liveShareRangeFileKind(relativePath);
    if (served === null) return null;
    const token = (this.options.newToken ?? randomUUID)();
    this.open.set(token, {
      grantId,
      fileRootId,
      relativePath,
      served,
      version: null,
      slots: new Slots(LIVE_SHARE_MEDIA_READS_PER_FILE),
    });
    // At most so many per view; the view's oldest goes, never another's.
    const views = Array.from(this.open).filter(
      ([, media]) => media.grantId === grantId,
    );
    for (const [oldest] of views.slice(0, -MAX_OPEN_MEDIA))
      this.open.delete(oldest);
    return `${URL_PREFIX}${token}`;
  }

  /** The file tab closed; reads in progress stop at their next chunk. */
  release(grantId: string, url: string): void {
    const token = this.token(url);
    if (token !== null && this.open.get(token)?.grantId === grantId)
      this.open.delete(token);
  }

  /** The view closed or the viewer was removed: every URL of it goes. */
  releaseGrant(grantId: string): void {
    for (const [token, media] of Array.from(this.open))
      if (media.grantId === grantId) this.open.delete(token);
    this.shareSlots.delete(grantId);
  }

  /** Answers one request on the scheme. */
  async handle(request: Request): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return status(405);
    const token = this.token(request.url);
    const media = token === null ? undefined : this.open.get(token);
    if (token === null || media === undefined) return status(404);
    const range = request.headers.get('range');
    // The first read learns the file's size and version: the chunk the
    // range starts at, or one byte when the start depends on the size (a
    // suffix) or no body is sent (HEAD).
    const from = range === null ? '0' : /^bytes=(\d+)-/.exec(range.trim())?.[1];
    const probe = request.method === 'HEAD' || from === undefined;
    let first: LiveShareRangeReadResult;
    try {
      first = await this.read(
        token,
        media,
        probe ? 0 : Number(from),
        probe ? 1 : this.chunkBytes,
      );
    } catch (error) {
      return this.failure(error);
    }
    const sizeBytes = first.sizeBytes;
    if (sizeBytes > liveShareRangeFileMaxBytes(media.served.kind))
      return status(413);
    const asked = parseMediaRange(range, sizeBytes);
    if (asked === 'unsatisfiable')
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': `bytes */${sizeBytes}`,
          'Cache-Control': 'no-store',
        },
      });
    const start = asked?.start ?? 0;
    const end = asked?.end ?? sizeBytes - 1;
    const length = sizeBytes === 0 ? 0 : end - start + 1;
    const headers: Record<string, string> = {
      'Content-Type': media.served.mediaType,
      'Content-Length': String(length),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      // The app window's own page fetches documents; nothing else reaches
      // this scheme, and the token is the only key.
      'Access-Control-Allow-Origin': '*',
    };
    if (asked !== null)
      headers['Content-Range'] = `bytes ${start}-${end}/${sizeBytes}`;
    const code = asked === null ? 200 : 206;
    if (request.method === 'HEAD' || length === 0)
      return new Response(null, { status: code, headers });
    return new Response(this.body(token, media, first, start, end), {
      status: code,
      headers,
    });
  }

  private token(url: string): string | null {
    if (!url.startsWith(URL_PREFIX)) return null;
    const token = url.slice(URL_PREFIX.length).split(/[/?#]/)[0] ?? '';
    return /^[A-Za-z0-9-]{1,64}$/.test(token) ? token : null;
  }

  private failure(error: unknown): Response {
    const code = errorCode(error);
    if (code === LIVE_SHARE_HOST_ERROR_CODES.fileChanged) return status(409);
    if (code === LIVE_SHARE_HOST_ERROR_CODES.rateLimited) return status(429);
    if (code === LIVE_SHARE_HOST_ERROR_CODES.withheld) return status(403);
    return status(502);
  }

  /** One chunk from `offset`, within the file's and the share's slots. */
  private async read(
    token: string,
    media: OpenMedia,
    offset: number,
    length = this.chunkBytes,
  ): Promise<LiveShareRangeReadResult> {
    let share = this.shareSlots.get(media.grantId);
    if (share === undefined) {
      share = new Slots(LIVE_SHARE_MEDIA_READS_PER_SHARE);
      this.shareSlots.set(media.grantId, share);
    }
    const releaseFile = await media.slots.acquire();
    const releaseShare = await share.acquire();
    try {
      // Released while it waited: nothing more is read for it.
      if (this.open.get(token) !== media) throw new Error('Closed.');
      const result = await this.readWithinBudget(token, media, offset, length);
      if (
        result.offset !== offset ||
        result.kind !== media.served.kind ||
        result.content.length > Math.ceil(length / 3) * 4
      )
        throw new Error('The owner answered another range or kind.');
      media.version ??= {
        sizeBytes: result.sizeBytes,
        mtimeMs: result.mtimeMs,
      };
      if (
        result.sizeBytes !== media.version.sizeBytes ||
        result.mtimeMs !== media.version.mtimeMs
      )
        throw Object.assign(new Error('The file changed.'), {
          code: LIVE_SHARE_HOST_ERROR_CODES.fileChanged,
        });
      return result;
    } finally {
      releaseShare();
      releaseFile();
    }
  }

  /**
   * One chunk, waiting out the owner's range budget (8 MiB a second) rather
   * than failing: a video then plays at the rate the budget allows.
   */
  private async readWithinBudget(
    token: string,
    media: OpenMedia,
    offset: number,
    length: number,
  ): Promise<LiveShareRangeReadResult> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.options.readRange(media.grantId, {
          fileRootId: media.fileRootId,
          relativePath: media.relativePath,
          offset,
          length,
          ...(media.version !== null && { expect: media.version }),
        });
      } catch (error) {
        if (
          errorCode(error) !== LIVE_SHARE_HOST_ERROR_CODES.rateLimited ||
          attempt >= RATE_LIMITED_RETRIES
        )
          throw error;
        await new Promise((resolve) =>
          setTimeout(resolve, RATE_LIMITED_RETRY_MS),
        );
        if (this.open.get(token) !== media) throw error;
      }
    }
  }

  /** `start` to `end` inclusive, from the first chunk on, one chunk a pull. */
  private body(
    token: string,
    media: OpenMedia,
    first: LiveShareRangeReadResult,
    start: number,
    end: number,
  ): ReadableStream<Uint8Array> {
    let offset = start;
    let pending: LiveShareRangeReadResult | null = first;
    return new ReadableStream<Uint8Array>({
      pull: async (controller): Promise<void> => {
        try {
          const chunk =
            pending !== null && pending.offset === offset
              ? pending
              : await this.read(token, media, offset);
          pending = null;
          const bytes = Buffer.from(chunk.content, 'base64');
          if (bytes.length === 0) {
            // The file is shorter than it said: never pad it.
            controller.error(new Error('The file ended early.'));
            return;
          }
          const wanted = Math.min(bytes.length, end - offset + 1);
          controller.enqueue(new Uint8Array(bytes.subarray(0, wanted)));
          offset += wanted;
          if (offset > end) controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
      cancel: (): void => {
        pending = null;
      },
    });
  }
}

let instance: LiveShareMediaSource | null = null;

export function setLiveShareMediaSource(
  next: LiveShareMediaSource | null,
): void {
  instance = next;
}

/** Answers the scheme for the app windows' session; 404 before live share starts. */
export function handleLiveShareMediaRequest(
  request: Request,
): Promise<Response> {
  return instance === null
    ? Promise.resolve(new Response(null, { status: 404 }))
    : instance.handle(request);
}
