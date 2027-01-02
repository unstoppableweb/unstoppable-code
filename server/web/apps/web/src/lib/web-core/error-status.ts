import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';

export const WEB_CORE_ERROR_STATUS: Readonly<
  Record<CanopyErrorPayload['kind'], number>
> = {
  invalid_argument: 400,
  unauthenticated: 401,
  permission_denied: 403,
  not_found: 404,
  capability_unavailable: 404,
  already_exists: 409,
  conflict: 409,
  failed_precondition: 409,
  resource_exhausted: 429,
  cancelled: 503,
  deadline_exceeded: 504,
  unavailable: 503,
  internal: 500,
};
