import { backendApiAuthBasePath } from './config';

export const INTERNAL_BACKEND_AUTH_BASE_PATH = '/api/auth';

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
