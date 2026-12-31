import { GOOGLE_CALENDAR_MCP_SCOPES } from '@/lib/mcp/google-calendar/tools';
import { publicRoute } from '@/lib/observability/api-route';
import { getRequestOrigin } from '@/lib/request-origin';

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
