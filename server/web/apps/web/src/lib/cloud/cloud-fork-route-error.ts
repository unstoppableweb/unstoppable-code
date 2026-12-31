import 'server-only';
import { jsonError } from '@/lib/session-user';
import { CloudLifecycleConflictError } from './cloud-errors';
import { CloudRepositoryError } from './cloud-repository-errors';
import { cloudRepositoryErrorResponse } from './cloud-repository-responses';
import { CloudNotFoundError } from './cloud-service';
import { GuestModelUnavailableError } from './guest-model-error';

export function cloudForkRouteErrorResponse(
  error: unknown,
): Response | undefined {
  if (error instanceof CloudNotFoundError)
    return jsonError(404, 'chat not found');
  if (error instanceof CloudRepositoryError)
    return cloudRepositoryErrorResponse(error);
  if (error instanceof CloudLifecycleConflictError)
    return jsonError(409, error.message);
  if (error instanceof GuestModelUnavailableError)
    return jsonError(503, error.message);
  return undefined;
}
