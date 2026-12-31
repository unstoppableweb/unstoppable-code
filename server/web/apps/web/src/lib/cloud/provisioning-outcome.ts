import { CoreApiError } from '@/lib/agentic-core/core-facade';

export function definitivelyRejectedProvisioning(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    [400, 401, 403, 404, 422].includes(error.status)
  );
}
