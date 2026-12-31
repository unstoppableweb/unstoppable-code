import type { CloudAccountStatus } from '@canopy/protocol/canopy-core';
import type { ModelPolicyEnforcedPolicy } from '@canopy/protocol/canopy-server';

export interface OrganizationModelPolicyFacts {
  readonly organizationId: string;
  readonly policies: readonly Pick<
    ModelPolicyEnforcedPolicy,
    'blockedModelIds' | 'reviewedModelIds'
  >[];
}

export interface ModelPolicyFactsSnapshot {
  readonly account: CloudAccountStatus;
  readonly modelPolicy: {
    readonly confirmedAtMs: number;
    readonly organizations: readonly OrganizationModelPolicyFacts[];
  } | null;
}

export type ModelPolicyFactsRead =
  | { readonly kind: 'ok'; readonly snapshot: ModelPolicyFactsSnapshot }
  | { readonly kind: 'unavailable' };

export interface ModelPolicyFactsPort {
  read(signal: AbortSignal): Promise<ModelPolicyFactsRead>;
  onChange(listener: () => void): () => void;
}

export const UNAVAILABLE_MODEL_POLICY_FACTS: ModelPolicyFactsPort = {
  read: () => Promise.resolve({ kind: 'unavailable' }),
  onChange: () => () => undefined,
};
