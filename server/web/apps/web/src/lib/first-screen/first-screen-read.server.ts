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

export const FIRST_SCREEN_DEADLINE_MS = 300;

export type FirstScreenResponder = (request: Request) => Promise<Response>;

export type FirstScreenFamily = 'cloud' | 'account';

export interface FirstScreenReadSpec {
  readonly name: string;
  readonly path: string;
  readonly family: FirstScreenFamily;
  readonly respond: FirstScreenResponder;
}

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

export async function firstScreenRequest(path: string): Promise<Request> {
  const base = await requestBase();
  const request = new Request(`${base.origin}/api${path}`, {
    headers: base.headers,
  });
  bindSessionScope(request, renderScope());
  return request;
}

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

export const FIRST_SCREEN_INLINE_GRACE_MS = 25;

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

export function arrivedFirstScreen(
  load: FirstScreenLoad | null,
): FirstScreenPayload | null {
  return load?.settled ?? null;
}

export function firstScreenSource(
  load: FirstScreenLoad | null,
): FirstScreenSource {
  if (load === null) return null;
  return load.settled === undefined ? load.promise : load.settled;
}

export const firstScreenWanted = cache(async (): Promise<boolean> => {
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
