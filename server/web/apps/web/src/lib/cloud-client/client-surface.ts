import {
  CLIENT_SURFACE_HEADER,
  CLIENT_SURFACE_VERSION_HEADER,
  parseClientVersionHeader,
  type ClientSurface,
} from '@canopy/protocol/client-surface';

const WEB_CLIENT_SURFACE: ClientSurface = 'web';

export function buildWebClientSurfaceHeaders(
  version: string | null | undefined,
): Readonly<Record<string, string>> {
  const parsedVersion = parseClientVersionHeader(version ?? null);
  return {
    [CLIENT_SURFACE_HEADER]: WEB_CLIENT_SURFACE,
    ...(parsedVersion === null
      ? {}
      : { [CLIENT_SURFACE_VERSION_HEADER]: parsedVersion }),
  };
}

export const WEB_CLIENT_SURFACE_HEADERS = buildWebClientSurfaceHeaders(
  process.env.NEXT_PUBLIC_CANOPY_VERSION,
);
