import { consumeGoogleCalendarMcpRateLimit } from '@/lib/mcp/google-calendar/rate-limit';
import {
  PARSE_ERROR_RESPONSE,
  UpstreamUnauthorizedError,
  handleMcpMessage,
  readBearerToken,
} from '@/lib/mcp/google-calendar/server';
import { publicRoute } from '@/lib/observability/api-route';
import { getRequestOrigin } from '@/lib/request-origin';

/**
 * Stateless Google Calendar MCP endpoint.
 *
 * The caller supplies their own Google access token on every request; this
 * endpoint forwards it to Google and persists nothing. Desktop OAuth keeps
 * token custody on the user's machine. Cloud account connections are
 * different: their Google tokens live in the encrypted MCP connection vault
 * (see docs/mcp-account-connections.md), and the web MCP proxy injects them
 * upstream; this endpoint still never stores one. Do not add a token cache or
 * request logging that captures the Authorization header.
 *
 * The endpoint is anonymous from Canopy's side — authorization is Google's
 * verdict on the forwarded token — so it carries its own rate limit and body
 * cap to avoid being an amplification vector.
 *
 * ACCEPTED RISK: the token's `aud` is not verified against Canopy's own OAuth
 * client, so any valid Google Calendar token is accepted. Verifying it would
 * cost an extra `tokeninfo` round trip on every call. The exposure is bounded
 * to relaying a caller's own token to Google under Canopy's egress IP; the rate
 * limit above is the mitigation. Revisit if abuse appears.
 */

const RESOURCE_PATH = '/api/mcp/google-calendar';

/** Largest JSON-RPC message accepted. MCP requests here are small. */
const MAX_BODY_BYTES = 64 * 1024;

async function resourceMetadataUrl(): Promise<string> {
  // Resolved against the trusted-origin allowlist rather than reflecting the
  // raw Host header: this URL is handed to a client to fetch, and a spoofed
  // host would otherwise let a caller choose where that client looks for
  // authorization metadata.
  const origin = await getRequestOrigin();
  return `${origin.origin}/.well-known/oauth-protected-resource${RESOURCE_PATH}`;
}

/**
 * Read the request body, aborting past {@link MAX_BODY_BYTES}.
 *
 * Returns `null` when the cap is exceeded. Counts bytes off the stream rather
 * than measuring a buffered string: `String.length` is UTF-16 code units and
 * would allow several times the intended ceiling, and buffering first defeats
 * the point of a cap.
 */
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
          // Application-defined code; clients key on the HTTP 429, not this.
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
      // Advertising the resource metadata here is what lets an MCP client
      // discover where to authenticate. Every method requires a token, so a
      // successful response genuinely means the connector can do work.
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

    // App Router route handlers have no default body limit. A Content-Length
    // check alone is not enough — the header can be absent on a chunked body —
    // so the stream is counted as it arrives and abandoned once it exceeds the
    // cap, rather than buffered first and measured after.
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
        // Re-advertise the challenge so the client re-authenticates, and so
        // Canopy's proxy marks the connector as needing auth — it keys on the
        // upstream status, not on JSON-RPC error content.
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
      // JSON-RPC notifications take no response body.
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
