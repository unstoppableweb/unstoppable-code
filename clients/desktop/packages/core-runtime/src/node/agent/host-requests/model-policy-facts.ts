import type { CloudAccountStatus } from '@canopy/protocol/canopy-core';
import type { ModelPolicyEnforcedPolicy } from '@canopy/protocol/canopy-server';

/*
 * The Cloud account facts the daemon's own model policy check reads when no
 * app is attached (CAN-10760). Read only: the account's owner signs in,
 * refreshes and stores; this port only reports. It never carries a
 * credential, a file path or a server address.
 */

/** One organization's model policy, as the server last confirmed it. */
export interface OrganizationModelPolicyFacts {
  /** Organization external id (lower-case UUID). */
  readonly organizationId: string;
  /**
   * Every `model-policy` the organization enforces. An empty list is a
   * confirmed answer: this organization restricts no model. An organization
   * whose policy could not be read has no row at all.
   */
  readonly policies: readonly Pick<
    ModelPolicyEnforcedPolicy,
    'blockedModelIds' | 'reviewedModelIds'
  >[];
}

/** Account and policy from one read, so they always describe one account. */
export interface ModelPolicyFactsSnapshot {
  /** The account as `core.integration.get` reports it. */
  readonly account: CloudAccountStatus;
  /** `null`: no policy answer is held for this account. */
  readonly modelPolicy: {
    /** When the server last confirmed these rows (epoch milliseconds). */
    readonly confirmedAtMs: number;
    readonly organizations: readonly OrganizationModelPolicyFacts[];
  } | null;
}

export type ModelPolicyFactsRead =
  | { readonly kind: 'ok'; readonly snapshot: ModelPolicyFactsSnapshot }
  | { readonly kind: 'unavailable' };

export interface ModelPolicyFactsPort {
  read(signal: AbortSignal): Promise<ModelPolicyFactsRead>;
  /**
   * Called when the account or its policy changes: sign-in, sign-out,
   * account switch, session expiry or recovery, credential refusal, vault
   * lock or unlock, membership change, policy change. Called before a `read`
   * can return the new facts. A refresh that only confirms them is no change.
   */
  onChange(listener: () => void): () => void;
}

/** No account source is composed: organization work is refused. */
export const UNAVAILABLE_MODEL_POLICY_FACTS: ModelPolicyFactsPort = {
  read: () => Promise.resolve({ kind: 'unavailable' }),
  onChange: () => () => undefined,
};
