import { CoreApiError } from '@/lib/agentic-core/core-facade';

/**
 * Whether Core definitively refused a session create or fork it was sent:
 * nothing was minted. Any other failure of a dispatched create may have
 * minted a session, so the provisioning saga records it for the reconciler
 * to adopt, and a caller must treat the create as possibly done.
 */
export function definitivelyRejectedProvisioning(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    [400, 401, 403, 404, 422].includes(error.status)
  );
}
