import {
  can,
  AI_CREDITS_WORK_OWNER_HEADER,
  isModelLibraryAccess,
  type Entitlements,
  type EntitlementSource,
  type BillingPresentation,
  type ModelLibraryAccess,
  type WorkOwner,
} from '@canopy/protocol';
import { CanopyCloudClientError, requestCanopyCloudJson } from './client';

export type ModelLibraryAccessRead =
  | { readonly status: 'reported'; readonly access: ModelLibraryAccess }
  | { readonly status: 'not-reported' }
  | { readonly status: 'invalid' };

function readModelLibraryAccess(value: unknown): ModelLibraryAccessRead {
  if (value === undefined) return { status: 'not-reported' };
  return isModelLibraryAccess(value)
    ? { status: 'reported', access: value }
    : { status: 'invalid' };
}

function readWorkModelLibraryAccess(
  value: unknown,
  owner: WorkOwner,
): ModelLibraryAccessRead {
  if (value === undefined) return { status: 'not-reported' };
  if (
    typeof value !== 'object' ||
    value === null ||
    !('owner' in value) ||
    !('access' in value)
  )
    return { status: 'invalid' };
  const reportedOwner = value.owner;
  if (
    typeof reportedOwner !== 'object' ||
    reportedOwner === null ||
    !('kind' in reportedOwner)
  )
    return { status: 'invalid' };
  if (
    reportedOwner.kind !== owner.kind ||
    (owner.kind === 'organization' &&
      (!('organizationId' in reportedOwner) ||
        reportedOwner.organizationId !== owner.organizationId))
  )
    return { status: 'invalid' };
  return readModelLibraryAccess(value.access);
}

export type EntitlementsSummaryProbe =
  | {
      resolved: true;
      canDisableSharing: boolean;
      canRemoteControl: boolean;
      source: EntitlementSource;
      plan: { key: string; displayName: string } | null;
      trial: { active: boolean; endsAt: string } | null;
      billingManageableOrg: { id: string; name: string } | null;
      displayPlan: {
        key: string;
        displayName: string;
        source: EntitlementSource;
      } | null;
      billingPresentation: BillingPresentation | null;
      freeAccess: boolean;
      modelLibrary: ModelLibraryAccessRead;
      workModelLibrary?: ModelLibraryAccessRead;
    }
  | { resolved: false };

function normalizeBillingPresentation(
  value: unknown,
): BillingPresentation | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  const plan = candidate.plan as Record<string, unknown> | undefined;
  const owner = candidate.owner as Record<string, unknown> | undefined;
  const lifecycle = candidate.lifecycle;
  const action = candidate.action;
  const trialEndsAt = candidate.trialEndsAt;
  if (
    !plan ||
    typeof plan.key !== 'string' ||
    plan.key.length === 0 ||
    typeof plan.displayName !== 'string' ||
    plan.displayName.length === 0 ||
    !owner ||
    (lifecycle !== 'trial' && lifecycle !== 'paid') ||
    (trialEndsAt !== null && typeof trialEndsAt !== 'string')
  ) {
    return null;
  }
  if (owner.type === 'user') {
    if (action !== 'subscribe' && action !== 'manage') return null;
  } else if (owner.type === 'organization') {
    if (
      typeof owner.id !== 'string' ||
      owner.id.length === 0 ||
      typeof owner.name !== 'string' ||
      owner.name.length === 0 ||
      (action !== 'subscribe' && action !== 'manage' && action !== 'view')
    ) {
      return null;
    }
  } else {
    return null;
  }
  return value as BillingPresentation;
}

export async function probeEntitlementsSummary(
  owner?: WorkOwner,
): Promise<EntitlementsSummaryProbe> {
  try {
    const entitlements = owner
      ? await requestCanopyCloudJson<Entitlements>('/api/v1/entitlements', {
          headers: {
            [AI_CREDITS_WORK_OWNER_HEADER]:
              owner.kind === 'personal'
                ? 'personal'
                : `org:${owner.organizationId}`,
          },
        })
      : await requestCanopyCloudJson<Entitlements>('/api/v1/entitlements');
    return {
      resolved: true,
      canDisableSharing: can(entitlements, 'data_sync_control'),
      canRemoteControl: can(entitlements, 'remote_control'),
      source: entitlements.source,
      plan: entitlements.plan,
      trial: entitlements.trial,
      billingManageableOrg: entitlements.billingManageableOrg ?? null,
      displayPlan: entitlements.displayPlan ?? null,
      billingPresentation: normalizeBillingPresentation(
        entitlements.billingPresentation,
      ),
      freeAccess: entitlements.freeAccess === true,
      modelLibrary: readModelLibraryAccess(
        Reflect.get(entitlements, 'modelLibrary'),
      ),
      ...(owner
        ? {
            workModelLibrary: readWorkModelLibraryAccess(
              Reflect.get(entitlements, 'workModelLibrary'),
              owner,
            ),
          }
        : {}),
    };
  } catch (error) {
    if (error instanceof CanopyCloudClientError && error.status === 404) {
      return {
        resolved: true,
        canDisableSharing: false,
        canRemoteControl: false,
        source: 'none',
        plan: null,
        trial: null,
        billingManageableOrg: null,
        displayPlan: null,
        billingPresentation: null,
        freeAccess: false,
        modelLibrary: { status: 'not-reported' },
      };
    }
    return { resolved: false };
  }
}
