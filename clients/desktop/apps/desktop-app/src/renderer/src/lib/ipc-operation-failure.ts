import {
  safeErrorProperty,
  type IpcOperationFailure,
} from '@canopy/desktop-shared/ipc/app-error-rejection';
import { IpcOperationFailureSchema } from '@canopy/desktop-shared/ipc/operation-failure';

export function resolveIpcOperationFailure(
  value: unknown,
): IpcOperationFailure | undefined {
  const message = safeErrorProperty(value, 'message');
  if (typeof message !== 'string') return undefined;
  const parsed = IpcOperationFailureSchema.safeParse(
    window.appErrors?.resolveOperationFailure(message),
  );
  return parsed.success ? parsed.data : undefined;
}
