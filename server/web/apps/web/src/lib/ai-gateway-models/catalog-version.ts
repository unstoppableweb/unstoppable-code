import { AI_GATEWAY_MODEL_CATALOG_VERSION } from '@canopy/protocol/ai-gateway-models';

export type AiGatewayModelCatalogVersion =
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8
  | 9
  | 10
  | 11;

export const AI_GATEWAY_MODEL_CATALOG_SUPPORTED_VERSIONS: readonly AiGatewayModelCatalogVersion[] =
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

export const AI_GATEWAY_OPEN_FAMILY_CATALOG_VERSION = 8;

export const AI_GATEWAY_LEGACY_MODEL_FAMILY_KEYS: ReadonlySet<string> = new Set(
  ['anthropic', 'openai', 'deepseek', 'moonshot', 'minimax', 'zai'],
);

export function aiGatewayFamilyCatalogVersionViolation(
  key: string,
  minimumClientCatalogVersion: number,
): string | undefined {
  if (
    AI_GATEWAY_LEGACY_MODEL_FAMILY_KEYS.has(key) ||
    minimumClientCatalogVersion >= AI_GATEWAY_OPEN_FAMILY_CATALOG_VERSION
  ) {
    return undefined;
  }
  return `Family "${key}" needs minimumClientCatalogVersion ${AI_GATEWAY_OPEN_FAMILY_CATALOG_VERSION} or higher; clients before catalog version ${AI_GATEWAY_OPEN_FAMILY_CATALOG_VERSION} reject families they do not know`;
}

const assertCurrentVersionIsSupported: typeof AI_GATEWAY_MODEL_CATALOG_VERSION extends AiGatewayModelCatalogVersion
  ? true
  : never = true;
void assertCurrentVersionIsSupported;

const SUPPORTED_VERSIONS_DESCENDING: AiGatewayModelCatalogVersion[] = [
  ...AI_GATEWAY_MODEL_CATALOG_SUPPORTED_VERSIONS,
].sort((left, right): number => right - left);

export function negotiateAiGatewayModelCatalogVersion(
  requested: string | null | undefined,
): AiGatewayModelCatalogVersion {
  if (requested === null || requested === undefined) {
    return 1;
  }
  const trimmed = requested.trim();
  if (!/^\d+$/.test(trimmed)) {
    return 1;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (Number.isNaN(parsed)) {
    return 1;
  }
  for (const candidate of SUPPORTED_VERSIONS_DESCENDING) {
    if (candidate <= parsed) {
      return candidate;
    }
  }
  return 1;
}
