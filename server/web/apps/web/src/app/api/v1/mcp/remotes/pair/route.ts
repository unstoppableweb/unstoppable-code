import { z } from 'zod';
import { authorizeComputersRequest } from '@/lib/external-agents/computers';
import {
  externalAgentsJsonResponse,
  readExternalAgentsJson,
} from '@/lib/external-agents/http';
import {
  admitHostedPairing,
  HOSTED_PAIRING_SSE_HEADERS,
} from '@/lib/mcp-server/remotes/direct/hosted-pairing';
import { getHostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';

const PairRequestSchema = z.strictObject({
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
});

const REFUSAL_STATUS: Record<string, number> = {
  hosted_pairing_busy: 409,
  hosted_capacity: 429,
  entitlement_denied: 403,
  personal_account_required: 403,
  feature_disabled: 404,
  entitlement_unavailable: 503,
  device_relay_not_configured: 503,
};

/**
 * Connects one of the account's computers to hosted agents (CAN-5985). One
 * event stream owns the pairing: the code to compare, then one result. The
 * computer always asks for approval; disconnecting cancels the request.
 */
export const POST = v1Route(
  'mcp/remotes/pair',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeComputersRequest(request, { write: true });
    if (!auth.ok) return auth.response;
    const body = await readExternalAgentsJson(request, PairRequestSchema);
    if (!body.ok) return body.response;
    const admission = await admitHostedPairing(auth.user, body.value.deviceId, {
      pairer: getHostedRemoteRuntime().pairer,
    });
    if (!admission.ok)
      return externalAgentsJsonResponse(
        { error: admission.code },
        REFUSAL_STATUS[admission.code] ?? 503,
      );
    return new Response(admission.start(request.signal), {
      headers: HOSTED_PAIRING_SSE_HEADERS,
    });
  },
);
