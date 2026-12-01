import { BETTER_AUTH_COOKIES } from '@/lib/account-api-contracts';
import {
  ProductActivitySurface,
  ProductActivitySurfaceSource,
} from '../../../generated/client';
import {
  CLIENT_SURFACE_HEADER,
  CLIENT_SURFACE_VERSION_HEADER,
  parseClientSurfaceHeader,
  parseClientVersionHeader,
  type ClientSurface,
} from '@canopy/protocol/client-surface';

export interface CloudRequestClient {
  readonly surface: ProductActivitySurface;
  readonly surfaceSource: ProductActivitySurfaceSource;
  readonly clientVersion: string | null;
}

const SURFACE_MAP: Record<ClientSurface, ProductActivitySurface> = {
  web: ProductActivitySurface.WEB,
  mobile: ProductActivitySurface.MOBILE,
  desktop: ProductActivitySurface.DESKTOP,
};

function hasSessionCookie(headers: Headers): boolean {
  const cookie = headers.get('cookie');
  if (cookie === null) return false;
  const names = new Set(
    cookie.split(';').map((part) => part.trim().split('=', 1)[0]),
  );
  return (
    names.has(BETTER_AUTH_COOKIES.sessionToken) ||
    names.has(BETTER_AUTH_COOKIES.sessionTokenSecure)
  );
}

function hasBearerToken(headers: Headers): boolean {
  const authorization = headers.get('authorization');
  return authorization !== null && /^Bearer\s+\S+$/i.test(authorization);
}

export function resolveCloudRequestClient(
  headers: Headers,
): CloudRequestClient {
  const declaredSurface = parseClientSurfaceHeader(
    headers.get(CLIENT_SURFACE_HEADER),
  );
  const clientVersion = parseClientVersionHeader(
    headers.get(CLIENT_SURFACE_VERSION_HEADER),
  );
  if (declaredSurface !== null) {
    return {
      surface: SURFACE_MAP[declaredSurface],
      surfaceSource: ProductActivitySurfaceSource.HEADER,
      clientVersion,
    };
  }
  if (hasSessionCookie(headers)) {
    return {
      surface: ProductActivitySurface.WEB,
      surfaceSource: ProductActivitySurfaceSource.INFERRED,
      clientVersion,
    };
  }
  if (hasBearerToken(headers)) {
    return {
      surface: ProductActivitySurface.MOBILE,
      surfaceSource: ProductActivitySurfaceSource.INFERRED,
      clientVersion,
    };
  }
  return {
    surface: ProductActivitySurface.OTHER,
    surfaceSource: ProductActivitySurfaceSource.INFERRED,
    clientVersion,
  };
}
