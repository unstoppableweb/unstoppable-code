export const AI_CREDIT_USD_PER_CREDIT: number = 0.15;

import type { ModelLibraryAccess } from '../models/model-library-access';
import type { WorkOwner } from '../llm-gateway';

import type { BillingPresentation, EntitlementSource } from './types';
import {
  selectedContextOrganization,
  type WorkspaceContext,
  type WorkspaceContextOrganization,
} from '../workspace-context';

export type {
  BillingPresentation,
  EntitlementSource,
  BillingTopUpResponse,
  BillingTopUpPaymentStatus,
} from './types';

export const BILLING_CAPABILITIES = [
  'data_sync_control',
  'teams',
  'org_credit_pool',
  'priority_support',
  'remote_control',
  'enforce_sharing_transcripts',
  'enforce_sharing_plans',
  'enforce_sharing_summaries',
  'enforce_sharing_metadata',
  'enforce_model_policy',
  'custom_model_gateway',
] as const;

export type BillingCapability = (typeof BILLING_CAPABILITIES)[number];

const BILLING_CAPABILITY_SET: ReadonlySet<string> = new Set(
  BILLING_CAPABILITIES,
);

export function isBillingCapability(
  value: unknown,
): value is BillingCapability {
  return typeof value === 'string' && BILLING_CAPABILITY_SET.has(value);
}

export function organizationBillingPath(
  orgId: string,
  options?: { plan?: string },
): string {
  const params = new URLSearchParams({ tab: 'billing' });
  if (options?.plan) {
    params.set('plan', options.plan);
  }
  return `/organization/${encodeURIComponent(orgId)}/settings?${params.toString()}`;
}

export function accountBillingPath(options?: { plan?: string }): string {
  if (!options?.plan) return '/account/billing';
  const params = new URLSearchParams({ plan: options.plan });
  return `/account/billing?${params.toString()}`;
}

export type CreditsBillingTarget =
  | { readonly kind: 'personal' }
  | { readonly kind: 'organization'; readonly organizationId: string };

export function resolveCreditsBillingTarget(
  context: WorkspaceContext,
  organizations: readonly WorkspaceContextOrganization[],
): CreditsBillingTarget {
  const organization = selectedContextOrganization(context, organizations);
  return organization?.role === 'OWNER'
    ? { kind: 'organization', organizationId: organization.id }
    : { kind: 'personal' };
}

export function creditsBillingTargetPath(target: CreditsBillingTarget): string {
  return target.kind === 'organization'
    ? organizationBillingPath(target.organizationId)
    : accountBillingPath();
}

export function creditsBillingTargetKey(target: CreditsBillingTarget): string {
  return target.kind === 'organization'
    ? `org:${target.organizationId.toLowerCase()}`
    : 'personal';
}

export function resolveCreditsBillingPath(
  context: WorkspaceContext,
  organizations: readonly WorkspaceContextOrganization[],
): string {
  return creditsBillingTargetPath(
    resolveCreditsBillingTarget(context, organizations),
  );
}

export * from './top-up-intent';
export * from './plan-keys';
export * from './payment-intent';

export interface Entitlements {
  modelLibrary?: ModelLibraryAccess;
  workModelLibrary?: { owner: WorkOwner; access: ModelLibraryAccess };
  freeAccess?: boolean;
  plan: { key: string; displayName: string } | null;
  source: EntitlementSource;
  trial: { active: boolean; endsAt: string } | null;
  capabilities: BillingCapability[];
  coveringOrgs: Array<{ id: string; name: string }>;
  hasPaidOrgSeatCoverage?: boolean;
  billingManageableOrg?: { id: string; name: string } | null;
  displayPlan?: {
    key: string;
    displayName: string;
    source: EntitlementSource;
  } | null;
  billingPresentation?: BillingPresentation | null;
  aiCreditPriceUsd?: number;
}

export function can(
  e: { capabilities: readonly BillingCapability[] },
  c: BillingCapability,
): boolean {
  return e.capabilities.includes(c);
}

export {
  computeSubscriptionStatus,
  type SubscriptionStatus,
  type SubscriptionStatusInput,
  type SubscriptionStatusKind,
  type SubscriptionStatusTone,
} from './subscription-status';
