import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const logger = loggerFor('ai-gateway-strict-tool-schemas');

const STRICT_GATEWAY_IDS_TTL_MS = 30_000;
const STRICT_GATEWAY_IDS_RETRY_MS = 5_000;

let snapshot:
  | { gatewayIds: ReadonlySet<string>; expiresAtMs: number }
  | undefined;
let inFlight: Promise<ReadonlySet<string>> | undefined;

/** Drop the cached gateway ids so the next proxy request re-reads them. */
export function invalidateStrictToolSchemaGatewayIds(): void {
  snapshot = undefined;
  inFlight = undefined;
}

function refreshStrictGatewayIds(): Promise<ReadonlySet<string>> {
  if (inFlight !== undefined) return inFlight;
  const previous = snapshot?.gatewayIds;
  const pending: Promise<ReadonlySet<string>> = Promise.resolve()
    .then(() =>
      prisma.aiGatewayModel.findMany({
        where: { strictToolSchemas: true },
        select: { gatewayId: true },
      }),
    )
    .then(
      (rows) => {
        const gatewayIds: ReadonlySet<string> = new Set(
          rows.map((row) => row.gatewayId),
        );
        if (inFlight === pending) {
          snapshot = {
            gatewayIds,
            expiresAtMs: Date.now() + STRICT_GATEWAY_IDS_TTL_MS,
          };
        }
        return gatewayIds;
      },
      (error: unknown) => {
        // Fail open to the last known set (or none) and retry soon. A strict
        // model then reaches the gateway unrewritten and is rejected there;
        // every other model keeps working.
        logger.error('Failed to read strict tool schema gateway ids', {
          error,
        });
        const gatewayIds: ReadonlySet<string> = previous ?? new Set<string>();
        if (inFlight === pending) {
          snapshot = {
            gatewayIds,
            expiresAtMs: Date.now() + STRICT_GATEWAY_IDS_RETRY_MS,
          };
        }
        return gatewayIds;
      },
    )
    .finally(() => {
      if (inFlight === pending) inFlight = undefined;
    });
  inFlight = pending;
  return pending;
}

/**
 * Whether the requested gateway model id belongs to a registry row flagged
 * `strictToolSchemas`. Matches the exact `gatewayId`, active or not.
 *
 * Only a cold process waits for the database. Afterwards an expired set is
 * served while one background read refreshes it, so ordinary proxy traffic
 * never pays a round trip for this lookup.
 */
export async function isStrictToolSchemaGatewayModel(
  model: string | undefined,
): Promise<boolean> {
  if (model === undefined) return false;
  const current = snapshot;
  if (current === undefined) {
    return (await refreshStrictGatewayIds()).has(model);
  }
  if (current.expiresAtMs <= Date.now()) void refreshStrictGatewayIds();
  return current.gatewayIds.has(model);
}
