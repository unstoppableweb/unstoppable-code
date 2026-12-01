// ---------------------------------------------------------------------------
// The web's helpers around the cloud model catalog.
//
// The projection itself, Core model definitions -> the composer's
// `ModelCatalog`, is shared with the desktop's cloud composer and lives in
// `@canopy/protocol/models` (`toModelCatalog`, CAN-6753), so both pickers
// group, tag and badge the same rows the same way.
//
// Browser-safe: protocol types and guards only.
// ---------------------------------------------------------------------------

import {
  isGuestAllowedModelId,
  isModelLibraryAccess,
  type ModelCatalog,
  type ModelCatalogOption,
  type ModelLibraryAccess,
} from '@canopy/protocol/models';
import type { AiGatewayHarness } from '@canopy/protocol/ai-gateway-models';

/** Why the work owner's AI gateway models are missing, with where to fix it. */
export interface CloudModelGatewayNotice {
  /** The state in a few words, ahead of the message. */
  readonly title: string;
  readonly message: string;
  /** A same-origin settings path; absent when the viewer can't open it. */
  readonly href?: string;
  readonly linkLabel?: string;
}

/**
 * The chat models a catalog with `byog/` gateway or `byok/` own-key rows
 * should be refetched for: ones it lacks that `tried` hasn't seen, which is
 * how a just-picked row's new Core id shows up (CAN-5811, CAN-7502). Records them in `tried`, so models
 * that stay unlisted (another owner's, retired) cost one refetch, never a loop.
 */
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

/**
 * The catalog after a picked gateway or own-key row's `byog/` or `byok/` id
 * became `definitionId` on the server (CAN-5811): the row takes that id now,
 * as the next catalog read would, so the picker's optimistic selection
 * settles without a refetch.
 */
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
    // Under "only this gateway" the fallback is the first gateway row.
    ...(catalog.defaultModelFallbackId === gatewayId
      ? { defaultModelFallbackId: definitionId }
      : {}),
  };
}

/** Failed refetches allowed per model before it stays recorded as tried. */
const GATEWAY_REFETCH_ATTEMPTS = 3;

/**
 * After a failed refetch, release its models from `tried` so a later run tries
 * again, up to {@link GATEWAY_REFETCH_ATTEMPTS} failures per model.
 */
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

/** The catalog response's owner-scoped access, or `undefined` if it has none. */
export function modelLibraryAccessOf(
  value: unknown,
): ModelLibraryAccess | undefined {
  return isModelLibraryAccess(value) ? value : undefined;
}

/** Absent is older-server compatibility; a present invalid value is a failed read. */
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

/**
 * The access and rows a composer's picker renders.
 *
 * A server that answers with access is taken as is. One that predates the
 * field keeps the rule it enforced: a guest runs the default it is pinned to
 * (or an allowlisted id) and signs in for the rest, and a signed-in account is
 * not gated at all.
 */
export function resolveComposerModelLibrary(input: {
  readonly isGuest: boolean;
  readonly access: ModelLibraryAccess | undefined;
  readonly catalog: ModelCatalog | undefined;
}): ComposerModelLibrary {
  const { access, catalog, isGuest } = input;
  if (access !== undefined || !isGuest) return { access, catalog };
  return {
    access: 'needs_sign_in',
    catalog: catalog?.map(
      (option): ModelCatalogOption =>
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
