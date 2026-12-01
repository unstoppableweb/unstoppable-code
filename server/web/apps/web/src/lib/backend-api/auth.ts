import { backendApiAuthBasePath } from './config';

export const INTERNAL_BACKEND_AUTH_BASE_PATH = '/api/auth';

/**
 * Present an internal Next auth request to Better Auth under its public path.
 *
 * The gateway maps `<configured-prefix>/auth/**` to `/api/auth/**` before the
 * request reaches Next. Better Auth uses the request URL both to route the
 * endpoint and to build OAuth callbacks, so the handler must restore the
 * public path (the selected instance's, else the env default) at this final
 * boundary. All route-local guards continue to read the original internal URL.
 */
export function toBackendAuthPublicRequest(
  request: Request,
  publicBasePath: string = backendApiAuthBasePath(),
): Request {
  if (publicBasePath === INTERNAL_BACKEND_AUTH_BASE_PATH) return request;

  const url = new URL(request.url);
  if (
    url.pathname !== INTERNAL_BACKEND_AUTH_BASE_PATH &&
    !url.pathname.startsWith(`${INTERNAL_BACKEND_AUTH_BASE_PATH}/`)
  ) {
    return request;
  }

  url.pathname = `${publicBasePath}${url.pathname.slice(
    INTERNAL_BACKEND_AUTH_BASE_PATH.length,
  )}`;
  return new Request(url, request);
}
