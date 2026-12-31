import { consumeGoogleCalendarMcpRateLimit } from '@/lib/mcp/google-calendar/rate-limit';
import {
  PARSE_ERROR_RESPONSE,
  UpstreamUnauthorizedError,
  handleMcpMessage,
  readBearerToken,
} from '@/lib/mcp/google-calendar/server';
import { publicRoute } from '@/lib/observability/api-route';
import { getRequestOrigin } from '@/lib/request-origin';

const RESOURCE_PATH = '/api/mcp/google-calendar';

const MAX_BODY_BYTES = 64 * 1024;

async function resourceMetadataUrl(): Promise<string> {
  const origin = await getRequestOrigin();
  return `${origin.origin}/.well-known/oauth-protected-resource${RESOURCE_PATH}`;
}

async function readCappedBody(request: Request): Promise<string | null> {
  const body = request.body;
  if (!body) return '';

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function oversizedBody(): Response {
  return Response.json(
    {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Request body too large.' },
    },
    { status: 413, headers: { 'Cache-Control': 'no-store' } },
  );
}

export const POST = publicRoute(
  'api/mcp/google-calendar',
  async (request: Request): Promise<Response> => {
    const rateLimit = consumeGoogleCalendarMcpRateLimit(request);
    if (rateLimit.limited) {
      return Response.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32029, message: 'Rate limit exceeded.' },
        },
        {
          status: 429,
          headers: {
            'Retry-After': String(rateLimit.retryAfterSeconds),
            'Cache-Control': 'no-store',
          },
        },
      );
    }

    const token = readBearerToken(request.headers.get('authorization'));

    if (!token) {
      return Response.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Google authorization required.' },
        },
        {
          status: 401,
          headers: {
            'WWW-Authenticate': `Bearer resource_metadata="${await resourceMetadataUrl()}"`,
            'Cache-Control': 'no-store',
          },
        },
      );
    }

    const raw = await readCappedBody(request);
    if (raw === null) return oversizedBody();

    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return Response.json(PARSE_ERROR_RESPONSE, {
        status: 400,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    let response;
    try {
      response = await handleMcpMessage(message, token);
    } catch (error) {
      if (error instanceof UpstreamUnauthorizedError) {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32001, message: error.message },
          },
          {
            status: error.status,
            headers: {
              'WWW-Authenticate': `Bearer resource_metadata="${await resourceMetadataUrl()}"`,
              'Cache-Control': 'no-store',
            },
          },
        );
      }
      throw error;
    }
    if (!response) {
      return new Response(null, {
        status: 202,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    return Response.json(response, {
      headers: { 'Cache-Control': 'no-store' },
    });
  },
);
