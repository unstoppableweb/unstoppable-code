import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';

const logger = loggerFor('ai-gateway-strict-tool-schemas');

const STRICT_GATEWAY_IDS_TTL_MS = 30_000;
const STRICT_GATEWAY_IDS_RETRY_MS = 5_000;

let snapshot:
  | { gatewayIds: ReadonlySet<string>; expiresAtMs: number }
  | undefined;
let inFlight: Promise<ReadonlySet<string>> | undefined;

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
