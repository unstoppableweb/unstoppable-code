import 'server-only';

import { cookies, headers } from 'next/headers';
import { cache } from 'react';
import { loggerFor } from '@/lib/logger';
import { cloudSurfaceRefusal } from '@/lib/observability/api-route';
import { getRequestOrigin } from '@/lib/request-origin';
import type { CurrentSessionUser } from '@/lib/account/auth-gate-service';
import { getRequestSession } from '@/lib/account/request-session';
import { bindSessionScope, getCurrentSessionUser } from '@/lib/session-user';
import type {
  FirstScreenPayload,
  FirstScreenRead,
  FirstScreenSource,
} from './first-screen-payload';

const log = loggerFor('first-screen');

/**
 * How long a server render waits for any one first-screen read. A read that
 * misses it is left to the browser, which fetches it exactly as it would have
 * without first-screen data. Against the performance suite's Core stub the
 * Core-backed reads (models, capability catalog) answered in 5-14 ms warm and
 * at most 133 ms cold, the database reads in 2-57 ms and at most 148 ms cold.
 */
export const FIRST_SCREEN_DEADLINE_MS = 300;

/** A route's GET responder: auth, gates, its reader and serialization. */
export type FirstScreenResponder = (request: Request) => Promise<Response>;

export type FirstScreenFamily = 'cloud' | 'account';

export interface FirstScreenReadSpec {
  /** Logged on a timeout or failure. */
  readonly name: string;
  /** The backend-relative path the browser requests (after `/api`). */
  readonly path: string;
  readonly family: FirstScreenFamily;
  readonly respond: FirstScreenResponder;
}

/** One object per server render, so its in-process requests share a session read. */
const renderScope = cache((): object => ({}));

const requestBase = cache(
  async (): Promise<{ origin: string; headers: Headers }> => {
    const [origin, requestHeaders] = await Promise.all([
      getRequestOrigin(),
      headers(),
    ]);
    return { origin: origin.origin, headers: new Headers(requestHeaders) };
  },
);

/**
 * The request a browser fetch of `path` would make, built in process from the
 * page request's own headers (cookies, host). Never sent over the network.
 */
export async function firstScreenRequest(path: string): Promise<Request> {
  const base = await requestBase();
  const request = new Request(`${base.origin}/api${path}`, {
    headers: base.headers,
  });
  bindSessionScope(request, renderScope());
  return request;
}

/**
 * The signed-in account the first-screen reads are made for, resolved through
 * the same session read the reads share; `null` for no session or a guest.
 */
export const firstScreenUser = cache(
  async (): Promise<CurrentSessionUser | null> => {
    const [auth, session] = await Promise.all([
      firstScreenRequest('/').then((request) => getCurrentSessionUser(request)),
      getRequestSession(),
    ]);
    if (!auth.ok || session === null) return null;
    return {
      ...auth.user,
      accountKey: session.user.id,
      authGeneration: session.session.id,
    };
  },
);

async function respondThroughFamily(
  spec: FirstScreenReadSpec,
): Promise<Response> {
  const request = await firstScreenRequest(spec.path);
  if (spec.family === 'cloud') {
    const refusal = await cloudSurfaceRefusal(request);
    if (refusal !== null) return refusal;
  }
  return spec.respond(request);
}

async function toRead(response: Response): Promise<FirstScreenRead | null> {
  const type = response.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) return null;
  return { status: response.status, body: await response.json() };
}

const TIMED_OUT = Symbol('timed-out');

/**
 * `work`'s answer, or `null` when it fails or misses the deadline. Never
 * rejects; a timeout or failure is logged under `name`.
 */
export async function settleFirstScreen<T>(
  name: string,
  work: () => Promise<T>,
  deadlineMs: number = FIRST_SCREEN_DEADLINE_MS,
): Promise<T | null> {
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), deadlineMs);
  });
  const pending = work();
  try {
    const outcome = await Promise.race([pending, deadline]);
    if (outcome === TIMED_OUT) {
      log.warn('first_screen.read_timed_out', { read: name, deadlineMs });
      // The work runs to completion; its answer is simply not used.
      void pending.catch(() => undefined);
      return null;
    }
    log.debug('first_screen.read', {
      read: name,
      durationMs: Date.now() - startedAt,
    });
    return outcome;
  } catch (error) {
    log.warn('first_screen.read_failed', { read: name, error });
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Answer one first-screen read through the route's own responder, or `null`
 * when it fails or misses the deadline. Never rejects.
 */
export async function readFirstScreen(
  spec: FirstScreenReadSpec,
  deadlineMs: number = FIRST_SCREEN_DEADLINE_MS,
): Promise<FirstScreenRead | null> {
  const read = await settleFirstScreen(
    spec.name,
    () => respondThroughFamily(spec).then(toRead),
    deadlineMs,
  );
  return read ?? null;
}

/** Run `specs` concurrently and key every answered read by its path. */
export async function readFirstScreenAll(
  specs: readonly FirstScreenReadSpec[],
): Promise<Record<string, FirstScreenRead>> {
  const answers = await Promise.all(
    specs.map(
      async (spec) => [spec.path, await readFirstScreen(spec)] as const,
    ),
  );
  const reads: Record<string, FirstScreenRead> = {};
  for (const [path, read] of answers) {
    if (read !== null) reads[path] = read;
  }
  return reads;
}

/**
 * A started first-screen load: its promise, and its payload once it has
 * arrived. One per request (the loaders are `cache()`d).
 */
export interface FirstScreenLoad {
  readonly promise: Promise<FirstScreenPayload | null>;
  settled: FirstScreenPayload | null | undefined;
}

export function trackFirstScreenLoad(
  promise: Promise<FirstScreenPayload | null>,
): FirstScreenLoad {
  const load: FirstScreenLoad = { promise, settled: undefined };
  void promise.then((payload) => {
    load.settled = payload;
  });
  return load;
}

/**
 * How long a server component, once its own reads are done, waits for a
 * first-screen load still on its way. A payload that arrives within it is
 * sent inline and the surface's HTML is filled; a later payload streams, and
 * the surface (rendered once, without it) takes it when it lands.
 * Database-backed loads usually finish within a few milliseconds of the
 * page's own reads.
 */
export const FIRST_SCREEN_INLINE_GRACE_MS = 25;

/** Wait up to {@link FIRST_SCREEN_INLINE_GRACE_MS} for `load`; never rejects. */
export async function graceFirstScreenLoad(
  load: FirstScreenLoad | null,
  graceMs: number = FIRST_SCREEN_INLINE_GRACE_MS,
): Promise<void> {
  if (load === null || load.settled !== undefined) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    load.promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, graceMs);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
}

/**
 * The payload if it has arrived, else `null`, for the app shell: its reads
 * feed the rail's polls, which answer only from an arrived payload. Without
 * it the browser fetches as before.
 */
export function arrivedFirstScreen(
  load: FirstScreenLoad | null,
): FirstScreenPayload | null {
  return load?.settled ?? null;
}

/**
 * What a server render hands a surface: the payload itself when it has
 * already arrived, so it is sent inline and the surface renders filled;
 * otherwise the promise, which streams to the surface's first requests.
 */
export function firstScreenSource(
  load: FirstScreenLoad | null,
): FirstScreenSource {
  if (load === null) return null;
  return load.settled === undefined ? load.promise : load.settled;
}

/**
 * Whether this render answers a document load, not a client-side navigation,
 * prefetch or refresh. Only a document load paints from the server's HTML;
 * after it, the browser is running and fetches what it needs, so first-screen
 * reads would only add server work. Next hides its own RSC request headers
 * from `headers()`, so this reads the browser's `Sec-Fetch-Dest` (`document`
 * for a page load, `empty` for a router fetch); without it, it reads.
 */
export const firstScreenWanted = cache(async (): Promise<boolean> => {
  // A browser E2E spec that mocks these reads with `page.route` opts out
  // with this cookie, as the server's own reads would bypass its mocks. It is
  // a development-mode harness seam: the `NODE_ENV` test lets a production
  // build strip it, cookie name included (CAN-8179), and outside the harness
  // marker it is ignored. All it can do is leave the reads to the browser, as
  // before CAN-3751.
  if (
    process.env.NODE_ENV !== 'production' &&
    process.env.CANOPY_PORTAL_E2E === '1' &&
    (await cookies()).get('canopy-e2e-first-screen')?.value === 'off'
  ) {
    return false;
  }
  const destination = (await headers()).get('sec-fetch-dest');
  return destination === null || destination === 'document';
});
