// ---------------------------------------------------------------------------
// Next.js server-start hook (https://nextjs.org/docs/app/guides/instrumentation).
//
// `register()` runs once per server process before it serves traffic, which
// makes it the right place to pay one-time initialization costs that would
// otherwise land on whichever request arrives first. Everything here must be
// best-effort and fast to schedule: a failure to warm anything up must never
// prevent the server from starting, because every consumer below already
// handles the cold path.
//
// `onRequestError` is the second hook: Next calls it for every server-render,
// server-action and route-handler error, including those that never pass
// through an instrumented route wrapper (server components, actions, unwrapped
// handlers), so they reach the shared logger under a stable event name instead
// of only Next's plain-text stderr.
// ---------------------------------------------------------------------------

import { safeErrorMeta } from '@canopy/backend-logging';
import type { Instrumentation } from 'next';

export async function register(): Promise<void> {
  // The Node server runtime only: the LaunchDarkly server SDK is Node-native,
  // and the edge runtime neither loads it nor serves the routes that pay its
  // first-evaluation cost. The Node-only work lives in its own module, imported
  // here, so the edge build of this file never compiles its Node APIs.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { registerNodeServer } = await import('./instrumentation-node');
  await registerNodeServer();
}

/** Next's digest for the error, when it assigned one (a stable correlation id). */
function errorDigest(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const digest = Reflect.get(error, 'digest');
  return typeof digest === 'string' ? digest : undefined;
}

export const onRequestError: Instrumentation.onRequestError = async (
  error,
  _request,
  context,
) => {
  // The edge runtime has no Node logger; its errors still reach Next's stderr.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { loggerFor } = await import('@/lib/logger');
  // `routePath` is the route pattern (`/runs/[runId]`), never `request.path`,
  // which carries concrete ids and capability tokens. The error is reduced to
  // message-free metadata (name, codes, stack frames): a message can carry user
  // content, such as the payload of a malformed Server Action body.
  loggerFor('next').error('next.request_error', {
    routePath: context.routePath,
    routeType: context.routeType,
    renderSource: context.renderSource,
    routerKind: context.routerKind,
    digest: errorDigest(error),
    ...safeErrorMeta(error),
  });
};
