import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { isIpcCancellation } from '@/lib/errors';

export type SignInFailure =
  | { readonly cancelled: true }
  | { readonly cancelled: false; readonly message: string };

export function describeSignInFailure(
  error: unknown,
  fallback: string,
): SignInFailure {
  if (isIpcCancellation(error)) return { cancelled: true };
  const appError = toAppError(resolveClientAppError(error));
  if (appError?.kind !== 'external')
    return { cancelled: false, message: fallback };
  const { title, description } = appError.copy;
  return {
    cancelled: false,
    message: description ? `${title} ${description}` : title,
  };
}
