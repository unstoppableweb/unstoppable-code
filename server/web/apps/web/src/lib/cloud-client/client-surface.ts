import {
  CLIENT_SURFACE_HEADER,
  CLIENT_SURFACE_VERSION_HEADER,
  parseClientVersionHeader,
  type ClientSurface,
} from '@canopy/protocol/client-surface';

const WEB_CLIENT_SURFACE: ClientSurface = 'web';

/**
 * Declares the browser client on requests that record product activity: the
 * turn senders and the chat create that can carry an opening prompt.
 *
 * Spread into those requests' headers only. Sending it from the shared fetch
 * helper would add a non-simple header, and so a CORS preflight, to every
 * unrelated backend request. The server treats the value as untrusted
 * metadata and infers the surface when it is absent.
 */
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

/**
 * The build's product version, inlined by `next.config.ts` from the root
 * package.json (the Jest setup sets it the same way).
 */
export const WEB_CLIENT_SURFACE_HEADERS = buildWebClientSurfaceHeaders(
  process.env.NEXT_PUBLIC_CANOPY_VERSION,
);
