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

const CALLBACK_PATH = '/mcp-connections/callback';

export type McpOAuthClientSurface = 'cloud' | 'desktop';

interface DocumentBrand {
  readonly id: string;
  readonly displayName: string;
}

export async function mcpConnectionsPublicBase(): Promise<string> {
  const backend = resolveBackendApiBase();
  if (backend !== LOCAL_BACKEND_API_BASE) return backend;
  return `${(await getRequestOrigin()).origin}${LOCAL_BACKEND_API_BASE}`;
}

export function mcpConnectionCallbackUrl(
  base: string,
  issuerKey?: string,
): string {
  return `${base}${CALLBACK_PATH}${issuerKey === undefined ? '' : `/${issuerKey}`}`;
}

export function issuerRedirectKey(issuer: string): string {
  return createHash('sha256')
    .update(new URL(issuer).toString())
    .digest('base64url');
}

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

export function cloudClientIdMetadataDocumentUrl(
  base: string,
  brandId: string,
): string | null {
  const url = `${base}${mcpClientMetadataDocumentPath(brandId)}`;
  return isClientIdMetadataDocumentUrl(url) || isE2eLoopbackUrl(url)
    ? url
    : null;
}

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
