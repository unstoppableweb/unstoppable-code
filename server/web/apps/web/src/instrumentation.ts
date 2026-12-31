import { safeErrorMeta } from '@canopy/backend-logging';
import type { Instrumentation } from 'next';

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { registerNodeServer } = await import('./instrumentation-node');
  await registerNodeServer();
}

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
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { loggerFor } = await import('@/lib/logger');
  loggerFor('next').error('next.request_error', {
    routePath: context.routePath,
    routeType: context.routeType,
    renderSource: context.renderSource,
    routerKind: context.routerKind,
    digest: errorDigest(error),
    ...safeErrorMeta(error),
  });
};
