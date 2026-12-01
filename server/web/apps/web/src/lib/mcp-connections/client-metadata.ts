import { createHash } from 'node:crypto';
import {
  buildClientIdMetadataDocument,
  isClientIdMetadataDocumentUrl,
  type AuthorizationServerMetadata,
  type ClientIdMetadataDocument,
} from '@canopy/mcp-oauth-core';
import {
  MCP_DESKTOP_OAUTH_REDIRECT_URIS,
  mcpClientMetadataDocumentPath,
  mcpDesktopClientMetadataDocumentPath,
} from '@canopy/protocol/mcp-servers';
import {
  LOCAL_BACKEND_API_BASE,
  resolveBackendApiBase,
} from '@/lib/backend-api/config';
import { resolveBrandById } from '@/lib/brand';
import { getRequestOrigin } from '@/lib/request-origin';
import { isE2eLoopbackUrl } from './outbound';

/** The broker's OAuth callback, under the API base. */
const CALLBACK_PATH = '/mcp-connections/callback';

export type McpOAuthClientSurface = 'cloud' | 'desktop';

interface DocumentBrand {
  readonly id: string;
  readonly displayName: string;
}

/**
 * The public base of the broker's own routes, from which its OAuth callbacks
 * and its client metadata documents are addressed, like Better Auth's and the
 * mobile OAuth callbacks: a split deployment's configured backend prefix
 * (`BACKEND_API_URL_PREFIX`, say `https://api.unstoppable.ai/agent`, which the
 * gateway maps onto `/api`), else `/api` on the request's trusted origin. The
 * backend host is trusted only as configured; a request's own host never is.
 */
export async function mcpConnectionsPublicBase(): Promise<string> {
  const backend = resolveBackendApiBase();
  if (backend !== LOCAL_BACKEND_API_BASE) return backend;
  return `${(await getRequestOrigin()).origin}${LOCAL_BACKEND_API_BASE}`;
}

/**
 * The callback a sign-in sends, under `base`: with the issuer's key for a
 * server without RFC 9207 `iss`, else bare.
 */
export function mcpConnectionCallbackUrl(
  base: string,
  issuerKey?: string,
): string {
  return `${base}${CALLBACK_PATH}${issuerKey === undefined ? '' : `/${issuerKey}`}`;
}

/**
 * The issuer's key in an issuer-specific callback path: the base64url SHA-256
 * of the canonical issuer URL.
 */
export function issuerRedirectKey(issuer: string): string {
  return createHash('sha256')
    .update(new URL(issuer).toString())
    .digest('base64url');
}

/**
 * The callback a sign-in sends. For a server without RFC 9207 `iss` its path
 * carries the issuer's key, so the response says which server issued it. A
 * Client ID Metadata Document client signs in only with RFC 9207 servers, so
 * it always uses the bare callback its document lists.
 */
export function callbackRedirectUri(
  publicBase: string,
  metadata: Pick<
    AuthorizationServerMetadata,
    'issuer' | 'authorizationResponseIssParameterSupported'
  >,
): string {
  return mcpConnectionCallbackUrl(
    publicBase,
    metadata.authorizationResponseIssParameterSupported
      ? undefined
      : issuerRedirectKey(metadata.issuer),
  );
}

/**
 * The client ID the broker signs in with for `brandId` when a server takes
 * Client ID Metadata Documents: the URL of that brand's document under the
 * same base as its callbacks, so the document is reachable wherever the
 * callback is. Null where servers could not fetch it (a development origin on
 * plain HTTP).
 */
export function cloudClientIdMetadataDocumentUrl(
  base: string,
  brandId: string,
): string | null {
  const url = `${base}${mcpClientMetadataDocumentPath(brandId)}`;
  return isClientIdMetadataDocumentUrl(url) || isE2eLoopbackUrl(url)
    ? url
    : null;
}

/**
 * A brand's document for a surface, addressed under `base`. Its client ID is
 * its own URL. The cloud's lists the bare callback under the same base, the
 * one redirect URI a sign-in with this client sends; the desktop's lists the
 * desktop's loopback callbacks. `homepage` is the web origin shown as the
 * client's site.
 */
export function mcpClientIdMetadataDocument(
  surface: McpOAuthClientSurface,
  base: string,
  brand: DocumentBrand,
  homepage: string,
): ClientIdMetadataDocument {
  return buildClientIdMetadataDocument({
    clientId: `${base}${
      surface === 'cloud'
        ? mcpClientMetadataDocumentPath(brand.id)
        : mcpDesktopClientMetadataDocumentPath(brand.id)
    }`,
    clientName: brand.displayName,
    clientUri: new URL('/', homepage).toString(),
    redirectUris:
      surface === 'cloud'
        ? [mcpConnectionCallbackUrl(base)]
        : MCP_DESKTOP_OAUTH_REDIRECT_URIS,
  });
}

/**
 * Serves a brand's document to the authorization servers that fetch it:
 * public and unauthenticated. The brand comes from the path, never from the
 * host or an `Origin` header, which a server-side fetch does not send. The
 * cloud's is addressed under the broker's public base, exactly as the broker
 * names it in an authorization request. The desktop addresses its cloud
 * host's `/api` routes directly, so its document is addressed there.
 */
export async function mcpClientIdMetadataDocumentResponse(
  surface: McpOAuthClientSurface,
  brandId: string,
): Promise<Response> {
  const brand = resolveBrandById(brandId);
  if (!brand) return new Response('Not found', { status: 404 });
  const { origin } = await getRequestOrigin();
  const base =
    surface === 'cloud'
      ? await mcpConnectionsPublicBase()
      : `${origin}${LOCAL_BACKEND_API_BASE}`;
  return Response.json(
    mcpClientIdMetadataDocument(surface, base, brand, origin),
    {
      headers: {
        'Cache-Control': 'public, max-age=3600',
        Vary: 'Host',
        'X-Content-Type-Options': 'nosniff',
      },
    },
  );
}
