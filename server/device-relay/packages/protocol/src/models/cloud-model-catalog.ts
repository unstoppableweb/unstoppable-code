import type { AiGatewayHarness } from '../ai-gateway-models/index';
import { isCoreThinkingLevel } from '../thinking/index';
import type { ModelCatalog, ModelCatalogOption } from './index';

export interface ProjectableCloudModelOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly showMoreOnly?: boolean;
  readonly contextWindow?: number;
  readonly provider: string | null;
  readonly harness?: AiGatewayHarness;
  readonly fastGatewayId?: string | null;
  readonly fastModeSupported?: boolean;
  readonly thinkingLevels?: readonly string[];
  readonly family: string | null;
  readonly familyLabel?: string | null;
  readonly libraryEligibility?: 'available' | 'locked';
  readonly funding?: 'org-gateway' | 'provider-key';
  readonly gatewayPresetId?: string;
}

export const CLOUD_MODELS_PROVIDER_KEY_PARAM = 'providerKeyModels';

export function toModelCatalog(
  models: readonly ProjectableCloudModelOption[],
  defaultModelId: string | null,
): ModelCatalog {
  return models.map((model): ModelCatalogOption => {
    const provider = model.harness ?? 'unknown';
    return {
      id: model.id,
      label: model.label,
      ...(model.description ? { description: model.description } : {}),
      ...(model.showMoreOnly ? { showMoreOnly: true } : {}),
      ...(model.contextWindow !== undefined
        ? { contextWindow: model.contextWindow }
        : {}),
      provider,
      source: 'ai-gateway',
      ...(model.harness !== undefined ? { harness: model.harness } : {}),
      supportsFastMode:
        model.fastModeSupported ??
        (model.fastGatewayId !== null && model.fastGatewayId !== undefined),
      kind: 'model',
      available: true,
      family: model.family ?? undefined,
      familyLabel: model.familyLabel ?? model.family ?? undefined,
      vendor: model.provider?.toLowerCase(),
      ...(model.thinkingLevels !== undefined
        ? {
            supportedThinkingLevels:
              model.thinkingLevels.filter(isCoreThinkingLevel),
          }
        : {}),
      ...(defaultModelId !== null && model.id === defaultModelId
        ? { isDefault: true }
        : {}),
      ...(model.libraryEligibility === 'locked' ||
      model.libraryEligibility === 'available'
        ? { libraryEligibility: model.libraryEligibility }
        : {}),
      ...(model.funding === 'org-gateway' || model.funding === 'provider-key'
        ? { funding: model.funding }
        : {}),
      ...(model.funding === 'org-gateway' &&
      typeof model.gatewayPresetId === 'string'
        ? { gatewayPresetId: model.gatewayPresetId }
        : {}),
    };
  });
}

const isHarness = (value: unknown): value is AiGatewayHarness =>
  value === 'claude' || value === 'codex';

const stringOrNull = (value: unknown): string | null =>
  typeof value === 'string' ? value : null;

export function readProjectableCloudModel(
  row: unknown,
): ProjectableCloudModelOption | null {
  if (typeof row !== 'object' || row === null || Array.isArray(row))
    return null;
  const field = (key: string): unknown =>
    Object.prototype.hasOwnProperty.call(row, key)
      ? Reflect.get(row, key)
      : undefined;
  const id = field('id');
  const label = field('label');
  if (typeof id !== 'string' || typeof label !== 'string') return null;
  const description = field('description');
  const showMoreOnly = field('showMoreOnly');
  const contextWindow = field('contextWindow');
  const harness = field('harness');
  const fastGatewayId = field('fastGatewayId');
  const fastModeSupported = field('fastModeSupported');
  const thinkingLevels = field('thinkingLevels');
  const familyLabel = field('familyLabel');
  const libraryEligibility = field('libraryEligibility');
  const funding = field('funding');
  const gatewayPresetId = field('gatewayPresetId');
  return {
    id,
    label,
    provider: stringOrNull(field('provider')),
    family: stringOrNull(field('family')),
    ...(typeof description === 'string' ? { description } : {}),
    ...(typeof showMoreOnly === 'boolean' ? { showMoreOnly } : {}),
    ...(typeof contextWindow === 'number' ? { contextWindow } : {}),
    ...(isHarness(harness) ? { harness } : {}),
    ...(typeof fastGatewayId === 'string' || fastGatewayId === null
      ? { fastGatewayId }
      : {}),
    ...(typeof fastModeSupported === 'boolean' ? { fastModeSupported } : {}),
    ...(Array.isArray(thinkingLevels)
      ? {
          thinkingLevels: thinkingLevels.filter(
            (level): level is string => typeof level === 'string',
          ),
        }
      : {}),
    ...(typeof familyLabel === 'string' || familyLabel === null
      ? { familyLabel }
      : {}),
    ...(libraryEligibility === 'available' || libraryEligibility === 'locked'
      ? { libraryEligibility }
      : {}),
    ...(funding === 'org-gateway' || funding === 'provider-key'
      ? { funding }
      : {}),
    ...(typeof gatewayPresetId === 'string' ? { gatewayPresetId } : {}),
  };
}
