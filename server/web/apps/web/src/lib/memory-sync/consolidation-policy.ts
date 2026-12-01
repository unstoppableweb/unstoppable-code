import type { LedgerOwner } from '@/lib/billing/ledger-types';
import { isModelBlockedByPolicy } from '@/lib/model-policy/model-policy-service';
import { prisma } from '@/lib/prisma';
import { resolveEnforcedSettingsForOrganization } from '@/lib/teams/team-service';
import { resolveTrackedWorkspaceAccess } from '@/lib/tracked-workspaces/tracked-workspace-authorizer';
import type { MemoryScopeServerConsolidation as DbScopeConsent } from '../../../generated/client';
import { serverConsolidationConsented } from './cloud-consent';
import {
  projectMemorySyncMode,
  readMemorySyncSettings,
} from './settings-service';

/*
 * Who may consolidate a scope in the Cloud, who pays and with which model
 * (CAN-5187, contract section 18, D18). A user scope and a Personal project
 * scope bill the person's own wallet (their Personal organization's spend)
 * on the server's default memory model, when they consented and have
 * credits. An organization project scope bills the owning organization
 * under its model policy, when the person still uses the project, the
 * organization's credit pool is available and a permitted model exists.
 * Private-memory, device-only and suspended scopes are never processed on
 * the server.
 */

/** The global memory configuration row (`memory_config.id = 0`). */
const GLOBAL_MEMORY_CONFIG_ID = 0;

export type MemoryConsolidationRefusal =
  | 'scope_suspended'
  | 'sync_disabled'
  | 'consent_withheld'
  | 'device_only'
  | 'private_memory'
  | 'project_unavailable'
  | 'no_credits'
  | 'organization_unavailable'
  | 'model_blocked';

export interface MemoryConsolidationPayer {
  /** The ledger the run's model cost is debited from. */
  readonly owner: LedgerOwner;
  /** The person an organization-owned debit is attributed to. */
  readonly actorUserId: number | null;
  /** The organization that pays: Personal, or the project's owner. */
  readonly billingOrganizationId: number | null;
}

export type MemoryConsolidationDecision =
  | {
      readonly allowed: true;
      readonly payer: MemoryConsolidationPayer;
      readonly modelId: string;
    }
  | { readonly allowed: false; readonly reason: MemoryConsolidationRefusal };

/** Spend checks, injected so the worker and its tests share the rules. */
export interface MemoryConsolidationFunding {
  /** Whether a person's own wallet can pay for a run. */
  walletHasCredits(userId: number): Promise<boolean>;
  /** Whether an organization's pool is available (not lapsed, not empty). */
  organizationPoolAvailable(organization: {
    readonly id: number;
    readonly externalId: string;
  }): Promise<boolean>;
}

export interface MemoryConsolidationPolicyScope {
  readonly userId: number;
  readonly kind: 'USER' | 'PROJECT';
  readonly projectExternalId: string | null;
  readonly trackedWorkspaceId: number | null;
  readonly serverConsolidation: DbScopeConsent;
  readonly syncState: 'ACTIVE' | 'SUSPENDED';
}

function refuse(
  reason: MemoryConsolidationRefusal,
): MemoryConsolidationDecision {
  return { allowed: false, reason };
}

async function defaultMemoryModels(
  organizationId: number | null,
): Promise<string[]> {
  const rows = await prisma.memoryConfig.findMany({
    where: {
      id: {
        in:
          organizationId === null
            ? [GLOBAL_MEMORY_CONFIG_ID]
            : [organizationId, GLOBAL_MEMORY_CONFIG_ID],
      },
    },
    select: { id: true, distillModel: true },
  });
  const organization = rows.find((row) => row.id === organizationId);
  const global = rows.find((row) => row.id === GLOBAL_MEMORY_CONFIG_ID);
  return [
    ...new Set(
      [organization?.distillModel, global?.distillModel].flatMap((model) =>
        model === undefined ? [] : [model],
      ),
    ),
  ];
}

/**
 * The run's model when the organization's policy still permits it, else
 * the organization's first default memory model the policy permits. An
 * enforcing organization permits only models it reviewed and did not block.
 */
async function permittedOrganizationModel(
  organizationId: number,
  runModelId: string | undefined,
): Promise<string | null> {
  const settings = await resolveEnforcedSettingsForOrganization(organizationId);
  const permitted = (model: string): boolean =>
    !isModelBlockedByPolicy(model, settings);
  if (runModelId !== undefined) {
    return permitted(runModelId) ? runModelId : null;
  }
  const models = await defaultMemoryModels(organizationId);
  return models.find(permitted) ?? null;
}

async function personalDecision(
  userId: number,
  funding: MemoryConsolidationFunding,
  runModelId: string | undefined,
): Promise<MemoryConsolidationDecision> {
  if (!(await funding.walletHasCredits(userId))) return refuse('no_credits');
  const modelId = runModelId ?? (await defaultMemoryModels(null))[0];
  if (modelId === undefined) return refuse('model_blocked');
  const personal = await prisma.organization.findFirst({
    where: { personalOwnerUserId: userId, deletedAt: null },
    select: { id: true },
  });
  return {
    allowed: true,
    modelId,
    payer: {
      owner: { userId },
      actorUserId: null,
      billingOrganizationId: personal?.id ?? null,
    },
  };
}

/**
 * Decides whether the Cloud may consolidate a scope now and, if so, who pays
 * and which model runs. Read again before each model call and before the
 * commit, with the run's model as `modelId`, so a consent or policy change
 * stops the run before its input reaches the model, including an
 * organization blocking that model, or no longer listing it as reviewed,
 * while it allows another (`model_blocked`): the run never switches models.
 */
export async function resolveMemoryConsolidationPolicy(
  scope: MemoryConsolidationPolicyScope,
  funding: MemoryConsolidationFunding,
  options: { readonly modelId?: string } = {},
): Promise<MemoryConsolidationDecision> {
  if (scope.syncState === 'SUSPENDED') return refuse('scope_suspended');
  const settings = await readMemorySyncSettings(scope.userId);
  if (!settings.enabled) return refuse('sync_disabled');
  if (!serverConsolidationConsented(scope.serverConsolidation, settings)) {
    return refuse('consent_withheld');
  }
  if (scope.kind === 'USER') {
    if (settings.userScope === 'device_only') return refuse('device_only');
    return personalDecision(scope.userId, funding, options.modelId);
  }
  if (scope.trackedWorkspaceId === null || scope.projectExternalId === null) {
    return refuse('project_unavailable');
  }
  const access = await resolveTrackedWorkspaceAccess(
    { id: scope.userId },
    scope.projectExternalId,
    'READ_ACTIVITY',
  );
  if (!access.ok) return refuse('project_unavailable');
  if (access.workspace.privateMemory === true) return refuse('private_memory');
  const mode = await projectMemorySyncMode(
    scope.userId,
    scope.trackedWorkspaceId,
    settings,
  );
  if (mode === 'device_only') return refuse('device_only');
  if (access.workspace.ownerType === 'USER') {
    return personalDecision(scope.userId, funding, options.modelId);
  }
  const organizationId = access.workspace.ownerOrganizationId;
  if (organizationId === null || access.membership === null) {
    return refuse('project_unavailable');
  }
  return organizationDecision(
    scope.userId,
    {
      id: organizationId,
      externalId: access.membership.organizationExternalId,
    },
    funding,
    options.modelId,
  );
}

/** An organization project: the organization pays, under its model policy. */
async function organizationDecision(
  userId: number,
  organization: { readonly id: number; readonly externalId: string },
  funding: MemoryConsolidationFunding,
  runModelId: string | undefined,
): Promise<MemoryConsolidationDecision> {
  if (!(await funding.organizationPoolAvailable(organization))) {
    return refuse('organization_unavailable');
  }
  const modelId = await permittedOrganizationModel(organization.id, runModelId);
  if (modelId === null) return refuse('model_blocked');
  return {
    allowed: true,
    modelId,
    payer: {
      owner: { organizationId: organization.id },
      actorUserId: userId,
      billingOrganizationId: organization.id,
    },
  };
}
