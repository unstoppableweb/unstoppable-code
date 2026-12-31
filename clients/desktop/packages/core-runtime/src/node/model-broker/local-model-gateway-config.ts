import { createHash } from 'node:crypto';
import type { StoredLocalGatewayConfig } from '@canopy/protocol/canopy-core';
import type { PersonalAiGatewayConfig } from '@canopy/protocol/model-gateway';

export function localGatewayConfigRevision(
  config: StoredLocalGatewayConfig,
): string {
  const fields = Object.fromEntries(
    Object.entries(config).sort(([a], [b]) => a.localeCompare(b)),
  );
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

/**
 * The config as the strict shared shape, which has no kind: the kind travels
 * beside it, as the hosted gateway's does.
 */
export function projectLocalGatewayConfig(file: {
  organizationId: string;
  config?: StoredLocalGatewayConfig | undefined;
}): PersonalAiGatewayConfig | null {
  if (!file.config) return null;
  const { config } = file;
  return {
    organizationId: file.organizationId,
    displayName: config.displayName,
    baseUrl: config.baseUrl,
    models: config.models,
    enabled: config.enabled,
    onlyThisGateway: config.onlyThisGateway,
    promptCachePassthrough: config.promptCachePassthrough,
    revision: localGatewayConfigRevision(config),
  };
}
