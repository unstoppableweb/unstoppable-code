import { createHash } from 'node:crypto';
import type { ModelGatewayModel } from '@canopy/protocol/canopy-server';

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
