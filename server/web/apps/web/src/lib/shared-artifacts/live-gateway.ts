import 'server-only';
import { timingSafeEqual } from 'node:crypto';
import { LIVE_ARTIFACT_GATEWAY_REVOKE_PATH } from '@canopy/protocol/shared-artifacts';
import {
  MAX_LIVE_ARTIFACT_GATEWAY_BATCH,
  type LiveArtifactRevokeRequest,
} from '@canopy/protocol/live-artifacts';
import { safeErrorMeta } from '@canopy/backend-logging';
import { loggerFor } from '@/lib/logger';
import {
  liveArtifactAccessSecret,
  liveArtifactGatewayInternalOrigin,
} from './live-config';

const logger = loggerFor('live-artifact-gateway');

export const LIVE_ARTIFACT_REVOKE_TIMEOUT_MS = 3000;

export function isLiveArtifactGatewayBearer(
  authorization: string | null,
): boolean {
  const secret = liveArtifactAccessSecret();
  if (secret === null || authorization === null) return false;
  const match = /^Bearer (.+)$/.exec(authorization.trim());
  if (match === null) return false;
  const presented = new TextEncoder().encode(match[1]);
  return (
    presented.byteLength === secret.byteLength &&
    timingSafeEqual(presented, secret)
  );
}

export async function revokeLiveArtifactsOnGateway(
  artifactIds: readonly string[],
  reason: LiveArtifactRevokeRequest['reason'],
  revokedAt: Date = new Date(),
): Promise<void> {
  if (artifactIds.length === 0) return;
  const origin = liveArtifactGatewayInternalOrigin();
  const secret = liveArtifactAccessSecret();
  if (origin === null || secret === null) {
    logger.warn('Live artifact revoke skipped: the gateway is not configured', {
      reason,
      count: artifactIds.length,
    });
    return;
  }
  for (
    let start = 0;
    start < artifactIds.length;
    start += MAX_LIVE_ARTIFACT_GATEWAY_BATCH
  ) {
    const body: LiveArtifactRevokeRequest = {
      artifactIds: artifactIds.slice(
        start,
        start + MAX_LIVE_ARTIFACT_GATEWAY_BATCH,
      ),
      reason,
      revokedAt: revokedAt.toISOString(),
    };
    try {
      const response = await fetch(
        `${origin}${LIVE_ARTIFACT_GATEWAY_REVOKE_PATH}`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${new TextDecoder().decode(secret)}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(LIVE_ARTIFACT_REVOKE_TIMEOUT_MS),
          redirect: 'error',
        },
      );
      await response.body?.cancel();
      if (response.status !== 204)
        logger.warn('Live artifact revoke was refused by the gateway', {
          reason,
          status: response.status,
          artifactIds: body.artifactIds,
        });
    } catch (error) {
      logger.warn('Live artifact revoke did not reach the gateway', {
        reason,
        artifactIds: body.artifactIds,
        ...safeErrorMeta(error),
      });
    }
  }
}
