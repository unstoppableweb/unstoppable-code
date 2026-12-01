import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { v1Route } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';
import { resolveRequestWorkOwner } from '@/lib/work-owner/resolve-work-owner';
import { workOwnerRefusalStatus } from '@/lib/work-owner/verified-work-owner';
import { parseCursor, streamRealtime } from '@/lib/realtime/sse-core';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { RealtimeSubscriberLimitError } from '@/lib/realtime/subscriber-registry';
import type { TelemetryRollupScope } from '@/lib/telemetry/telemetry-rollup';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Refetch-only access signals for the same authorized owner as entitlements. */
export const GET = v1Route(
  'ai-credits/model-library/stream',
  async (request: Request): Promise<Response> => {
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    if (!isRealtimeStreamEnabled()) return jsonError(404, 'Not found');
    const resolved = await resolveRequestWorkOwner(
      request,
      auth.user,
      'model-library-stream',
    );
    if (resolved.status === 'refused')
      return jsonError(workOwnerRefusalStatus(resolved.code), resolved.message);
    if (resolved.status !== 'verified')
      return jsonError(400, 'A work owner is required.');
    const owner = resolved.owner;
    const scope: TelemetryRollupScope =
      owner.kind === 'personal'
        ? { kind: 'owner', ownerType: 'USER', ownerUserId: auth.user.id }
        : {
            kind: 'owner',
            ownerType: 'ORGANIZATION',
            ownerOrganizationId: owner.id,
          };
    try {
      return streamRealtime({
        scope,
        cursor: parseCursor(request),
        signal: request.signal,
        eventFilter: { type: 'credit.pool' },
        revalidate: async (): Promise<boolean> => {
          const current = await getCurrentCanopyApiUser(request);
          if (!current.ok || current.user.id !== auth.user.id) return false;
          const refreshed = await resolveRequestWorkOwner(
            request,
            current.user,
            'model-library-stream',
          );
          if (
            refreshed.status !== 'verified' ||
            refreshed.owner.kind !== owner.kind
          )
            return false;
          return (
            owner.kind === 'personal' ||
            (refreshed.owner.kind === 'organization' &&
              refreshed.owner.id === owner.id)
          );
        },
      });
    } catch (error) {
      if (error instanceof RealtimeSubscriberLimitError)
        return jsonError(429, 'Too many realtime subscribers');
      throw error;
    }
  },
);
