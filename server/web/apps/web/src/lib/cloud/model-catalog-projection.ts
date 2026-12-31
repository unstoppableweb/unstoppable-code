import {
  isGuestAllowedModelId,
  isModelLibraryAccess,
  type ModelCatalog,
  type ModelCatalogOption,
  type ModelLibraryAccess,
} from '@canopy/protocol/models';
import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';

export interface CloudModelGatewayNotice {
  readonly title: string;
  readonly message: string;
  readonly href?: string;
  readonly linkLabel?: string;
}

export function noteUntriedGatewayChatModels(
  catalog: ModelCatalog,
  chatModels: readonly (string | undefined)[],
  tried: Set<string>,
): string[] {
  if (
    !catalog.some(
      (option) =>
        option.id.startsWith('byog/') || option.id.startsWith('byok/'),
    )
  )
    return [];
  const ids = new Set(catalog.map((option) => option.id));
  const noted: string[] = [];
  for (const model of chatModels) {
    if (model === undefined || ids.has(model) || tried.has(model)) continue;
    tried.add(model);
    noted.push(model);
  }
  return noted;
}

export function adoptGatewayDefinitionId<
  Catalog extends {
    readonly models: readonly {
      readonly id: string;
      readonly funding?: 'org-gateway' | 'provider-key';
    }[];
    readonly modelHarnesses: Readonly<Record<string, AiGatewayHarness>>;
    readonly defaultModelFallbackId?: string;
  },
>(catalog: Catalog, gatewayId: string, definitionId: string): Catalog {
  if (
    gatewayId === definitionId ||
    !catalog.models.some(
      (model) =>
        model.id === gatewayId &&
        (model.funding === 'org-gateway' || model.funding === 'provider-key'),
    )
  )
    return catalog;
  const { [gatewayId]: harness, ...modelHarnesses } = catalog.modelHarnesses;
  return {
    ...catalog,
    models: catalog.models.map((model) =>
      model.id === gatewayId ? { ...model, id: definitionId } : model,
    ),
    modelHarnesses:
      harness === undefined
        ? modelHarnesses
        : { ...modelHarnesses, [definitionId]: harness },
    ...(catalog.defaultModelFallbackId === gatewayId
      ? { defaultModelFallbackId: definitionId }
      : {}),
  };
}

const GATEWAY_REFETCH_ATTEMPTS = 3;

export function releaseFailedGatewayRefetch(
  noted: readonly string[],
  tried: Set<string>,
  failures: Map<string, number>,
): void {
  for (const model of noted) {
    const count = (failures.get(model) ?? 0) + 1;
    failures.set(model, count);
    if (count < GATEWAY_REFETCH_ATTEMPTS) tried.delete(model);
  }
}

export function modelLibraryAccessOf(
  value: unknown,
): ModelLibraryAccess | undefined {
  return isModelLibraryAccess(value) ? value : undefined;
}

export function readModelLibraryAccessField(
  value: unknown,
): ModelLibraryAccess | undefined {
  if (value === undefined) return undefined;
  if (!isModelLibraryAccess(value))
    throw new Error('Invalid model library access response');
  return value;
}

export interface ComposerModelLibrary {
  readonly access: ModelLibraryAccess | undefined;
  readonly catalog: ModelCatalog | undefined;
}

export function resolveComposerModelLibrary(input: {
  readonly isGuest: boolean;
  readonly access: ModelLibraryAccess | undefined;
  readonly catalog: ModelCatalog | undefined;
}): ComposerModelLibrary {
  const { access, catalog, isGuest } = input;
  if (access !== undefined || !isGuest) return { access, catalog };
  return {
    access: 'needs_sign_in',
    catalog: catalog?.map((option): ModelCatalogOption =>
      option.libraryEligibility !== undefined
        ? option
        : {
            ...option,
            libraryEligibility:
              option.isDefault === true || isGuestAllowedModelId(option.id)
                ? 'available'
                : 'locked',
          },
    ),
  };
}
