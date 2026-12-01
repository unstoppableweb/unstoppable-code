import { createHash } from 'node:crypto';
import {
  gatewayBaseUrlSchema,
  gatewayDisplayNameSchema,
  gatewayModelsSchema,
} from '@canopy/protocol/model-gateway';
import type { ModelGatewayModel } from '@canopy/protocol/canopy-server';
import { TeamServiceError } from '@/lib/teams/team-permissions';

export function parseGatewayModels(value: unknown): ModelGatewayModel[] | null {
  const result = gatewayModelsSchema.safeParse(value);
  return result.success ? result.data : null;
}
export function validateGatewayState(input: {
  enforceMemberModelGateway: boolean;
  modelGatewayBaseUrl: string | null;
  modelGatewayModels: unknown;
  modelGatewayDisplayName?: string | null;
}): {
  baseUrl: string | null;
  models: ModelGatewayModel[];
  displayName: string | null;
} {
  const baseUrl = gatewayBaseUrlSchema
    .nullable()
    .safeParse(input.modelGatewayBaseUrl);
  const models = gatewayModelsSchema.safeParse(input.modelGatewayModels);
  const displayName = gatewayDisplayNameSchema.safeParse(
    input.modelGatewayDisplayName ?? null,
  );
  if (!baseUrl.success || !models.success || !displayName.success) {
    throw new TeamServiceError(400, 'AI gateway configuration is invalid.');
  }
  if (
    input.enforceMemberModelGateway &&
    (!baseUrl.data || models.data.length === 0)
  ) {
    throw new TeamServiceError(
      400,
      'An enabled AI gateway requires a URL and at least one model.',
    );
  }
  return {
    baseUrl: baseUrl.data,
    models: models.data,
    displayName: displayName.data,
  };
}

/** Gateway-only revision; unrelated organization settings cannot cause lost updates. */
export function gatewayRevision(value: unknown): string {
  const fields =
    typeof value === 'object' &&
    value !== null &&
    'enforceMemberModelGateway' in value
      ? Object.fromEntries(
          Object.entries(value)
            .filter(
              ([key]) =>
                (key.startsWith('modelGateway') &&
                  key !== 'modelGatewayRevision') ||
                key === 'enforceMemberModelGateway',
            )
            .sort(([a], [b]) => a.localeCompare(b)),
        )
      : value;
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
