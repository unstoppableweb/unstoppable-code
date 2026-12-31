import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

export function workspaceStorageUnavailable(
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        'Workspace storage is temporarily unavailable. Try again in a moment.',
      retry: { kind: 'same_request' },
    },
    cause,
  );
}
