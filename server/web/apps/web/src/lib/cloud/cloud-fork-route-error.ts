import 'server-only';
import { jsonError } from '@/lib/session-user';
import { CloudLifecycleConflictError } from './cloud-errors';
import { CloudRepositoryError } from './cloud-repository-errors';
import { cloudRepositoryErrorResponse } from './cloud-repository-responses';
import { CloudNotFoundError } from './cloud-service';
import { GuestModelUnavailableError } from './guest-model-error';

/**
 * The REST fork's own answer for a service failure, before its `cloudRoute`
 * wrapper's; undefined when it maps none. Shared with the web core fork,
 * which answers the same failure the same way (CAN-6924).
 */
export function cloudForkRouteErrorResponse(
  error: unknown,
): Response | undefined {
  if (error instanceof CloudNotFoundError)
    return jsonError(404, 'chat not found');
  // A chat of a repository project (REG-3021): nested envelope, 409.
  if (error instanceof CloudRepositoryError)
    return cloudRepositoryErrorResponse(error);
  // The source chat or its project was archived under this fork, and its
  // claim lost to that under the workspace lock (CAN-2849).
  if (error instanceof CloudLifecycleConflictError)
    return jsonError(409, error.message);
  // A guest's fork must be stamped onto a guest-allowed model. When none is
  // resolvable the fork is refused rather than created on a model it can
  // never run (CAN-3026).
  if (error instanceof GuestModelUnavailableError)
    return jsonError(503, error.message);
  return undefined;
}
