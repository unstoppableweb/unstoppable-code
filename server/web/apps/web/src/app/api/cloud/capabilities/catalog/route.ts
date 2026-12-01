import { cloudRoute } from '@/lib/observability/api-route';
import { respondCloudCapabilityCatalog } from '@/lib/cloud/read-responses/capability-catalog';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Browser-session twin of `GET /api/v1/[brandNamespace]/capabilities/catalog`
 * (REG-2782). That route is Bearer-API-key authenticated for desktop/API
 * clients; the hosted cloud chat UI authenticates with the session cookie like
 * every other `/api/cloud/*` route, so the picker fetches the same
 * `CapabilityCatalogResponse` here (brand resolved from the request host).
 *
 * `?workspaceId=` (CAN-3458) scopes custom skills and marketplaces to that
 * owned cloud workspace's owner lanes, matching what its chats' bundles can
 * resolve. A workspace the caller does not own answers 404. Omitted keeps the
 * all-organizations union.
 */
export const GET = cloudRoute(
  'capabilities/catalog',
  respondCloudCapabilityCatalog,
);
