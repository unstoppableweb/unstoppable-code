import { createHash } from 'node:crypto';
import type { ModelGatewayModel } from '@canopy/protocol/canopy-server';

/**
 * Core `gatewayId` for one member's gateway model in one organization
 * (CAN-5809): `byog/` + 32 hex chars. Deterministic and opaque (no
 * user-controlled characters), and the `/` keeps Codex from rewriting it.
 * `organizationId` is the organization's external id; `modelId` is the org
 * catalog's `ModelGatewayModel.id`.
 */
export function byogModelGatewayId(input: {
  userId: number;
  organizationId: string;
  modelId: string;
}): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'canopy-byog-model',
        input.userId,
        input.organizationId.toLowerCase(),
        input.modelId,
      ]),
    )
    .digest('hex');
  return `byog/${digest.slice(0, 32)}`;
}

/** The org model behind a `byog/` id, recomputed over the org's current list; null if none. */
export function resolveByogModelGatewayId(
  gatewayId: string,
  scope: {
    userId: number;
    organizationId: string;
    models: readonly ModelGatewayModel[];
  },
): ModelGatewayModel | null {
  if (!gatewayId.startsWith('byog/')) return null;
  return (
    scope.models.find(
      (model) =>
        byogModelGatewayId({ ...scope, modelId: model.id }) === gatewayId,
    ) ?? null
  );
}

/**
 * Core `gatewayId` for one person's own-key twin of a catalog model:
 * `byok/` + 32 hex chars, built like `byogModelGatewayId` and over the same
 * kind of user id. `hostedGatewayId` is the catalog row's unique, immutable
 * gateway id; the provider's own model id is neither unique nor fixed.
 */
export function byokModelGatewayId(input: {
  userId: number;
  hostedGatewayId: string;
}): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'canopy-byok-model',
        input.userId,
        input.hostedGatewayId,
      ]),
    )
    .digest('hex');
  return `byok/${digest.slice(0, 32)}`;
}

/**
 * The model behind a `byok/` id, recomputed over the person's eligible
 * models; null if none. Another person's id never matches.
 */
export function resolveByokModelGatewayId<
  Model extends {
    readonly hostedGatewayId: string;
  },
>(
  gatewayId: string,
  scope: { userId: number; models: readonly Model[] },
): Model | null {
  if (!gatewayId.startsWith('byok/')) return null;
  return (
    scope.models.find(
      (model) =>
        byokModelGatewayId({
          userId: scope.userId,
          hostedGatewayId: model.hostedGatewayId,
        }) === gatewayId,
    ) ?? null
  );
}
