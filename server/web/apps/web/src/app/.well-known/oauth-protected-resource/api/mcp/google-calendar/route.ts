import { GOOGLE_CALENDAR_MCP_SCOPES } from '@/lib/mcp/google-calendar/tools';
import { publicRoute } from '@/lib/observability/api-route';
import { getRequestOrigin } from '@/lib/request-origin';

/**
 * RFC 9728 protected-resource metadata for the stateless Google Calendar MCP
 * endpoint.
 *
 * MCP clients discover this either from the `WWW-Authenticate` challenge on a
 * 401 or by probing `/.well-known/oauth-protected-resource{path}` — Canopy
 * tries both. It names Google as the authorization server, which is what lets a
 * client run the OAuth flow against `accounts.google.com` and then call this
 * endpoint with the resulting token.
 *
 * The `resource` value is resolved against the trusted-origin allowlist rather
 * than reflected from the Host header: this response is shared-cacheable, and a
 * host-derived body in a cacheable response is a cache-poisoning shape.
 */

export const GET = publicRoute(
  '.well-known/oauth-protected-resource/api/mcp/google-calendar',
  async (): Promise<Response> => {
    const origin = await getRequestOrigin();

    return Response.json(
      {
        resource: `${origin.origin}/api/mcp/google-calendar`,
        authorization_servers: ['https://accounts.google.com/'],
        bearer_methods_supported: ['header'],
        scopes_supported: GOOGLE_CALENDAR_MCP_SCOPES,
      },
      {
        headers: {
          'Cache-Control': 'public, max-age=300',
        },
      },
    );
  },
);
