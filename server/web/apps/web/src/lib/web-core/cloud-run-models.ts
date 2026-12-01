// ---------------------------------------------------------------------------
// Cloud run models (CAN-6174, plan CP-26): what the cloud run service checks
// a workflow's model steps against, and the replacements users confirmed.
//
// - The cloud catalog: the active Agentic Core model definitions bound to the
//   Claude Code or Codex harness, by AI Gateway id. That is what a cloud
//   runner reaches through the LLM proxy (CP-68).
// - The run owner's model policy: an organization owner's model policy, as
//   cloud chats apply it (`isModelBlockedByPolicy`), and its enforced AI
//   gateway, which allows only the gateway's own models. Personal runs have
//   no organization policy.
// - Confirmed replacements, saved per user, run owner, workflow and workflow
//   schedule with the definition hash and policy fingerprint they were
//   confirmed against, so a later change to either asks again.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import type {
  CanopyOrgEnforcedPolicy,
  CanopyOrgEnforcedSettings,
} from '@canopy/protocol';
import {
  CloudModelChoicesSchema,
  type CloudModelChoice,
  type CloudModelOption,
} from '@canopy/protocol/canopy-core';
import { stableStringify } from '@canopy/protocol/plans';
import type { CloudModelContext } from '@canopy/pipeline-interop/cloud-model-preflight';
import type { CloudModelDetails } from '@canopy/pipeline-interop/cloud-model-registry';
import type { CoreModelDefinition } from '@/lib/agentic-core/types';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';

/** The checks one run owner's cloud runs get. */
export interface CloudRunModelCheck {
  readonly context: CloudModelContext;
  /** SHA-256 of the owner's model policy and enforced gateway. */
  readonly policyFingerprint: string;
  /**
   * Whether the owner's organization enforces a model policy or its own
   * gateway: `owner.model.policy`'s `active` check (CP-68).
   */
  readonly policyActive: boolean;
  /**
   * What the catalog knows of each model besides its harness, by catalog
   * id: the context window, thinking levels and family a run's model
   * registry snapshot carries (CAN-6747).
   */
  readonly details?: ReadonlyMap<string, CloudModelDetails>;
}

/** Where saved choices belong: `scheduleKey` is empty for manual runs. */
export interface CloudModelChoiceKey {
  readonly userId: number;
  readonly owner: string;
  readonly definitionId: string;
  readonly scheduleKey: string;
}

export interface SavedCloudModelChoices {
  readonly definitionHash: string;
  readonly policyFingerprint: string;
  readonly choices: readonly CloudModelChoice[];
}

export interface CloudModelChoiceStore {
  find(key: CloudModelChoiceKey): Promise<SavedCloudModelChoices | null>;
  save(key: CloudModelChoiceKey, value: SavedCloudModelChoices): Promise<void>;
}

/** Reads the cloud catalog and the run owner's policy for one caller. */
export type CloudRunModelSource = (
  userId: number,
  owner: WorkspaceContext,
) => Promise<CloudRunModelCheck>;

/** One cloud catalog model and what Core declares of it. */
interface CloudCatalogModel {
  readonly option: CloudModelOption;
  readonly details: CloudModelDetails;
}

/** Active core models on the Claude Code or Codex harness, by AI Gateway id. */
function cloudCatalogModels(
  definitions: readonly CoreModelDefinition[],
): CloudCatalogModel[] {
  const seen = new Set<string>();
  const models: CloudCatalogModel[] = [];
  for (const definition of definitions) {
    const harness =
      definition.harness === 'CLAUDE_CODE'
        ? 'claude'
        : definition.harness === 'CODEX'
          ? 'codex'
          : null;
    const modelId = definition.gatewayId;
    if (
      harness === null ||
      definition.isActive === false ||
      modelId === undefined ||
      modelId.length === 0 ||
      modelId.length > 512 ||
      seen.has(modelId)
    )
      continue;
    seen.add(modelId);
    const family = definition.agentModelFamily?.identifier;
    models.push({
      option: {
        modelId,
        label: (definition.name.trim() || modelId).slice(0, 256),
        harness,
      },
      details: {
        ...(typeof definition.contextWindow === 'number' && {
          contextWindow: definition.contextWindow,
        }),
        ...(definition.thinkingEffortLevels !== undefined && {
          thinkingLevels: definition.thinkingEffortLevels,
        }),
        ...(family !== undefined && { family }),
      },
    });
  }
  return models;
}

/** The cloud catalog: active core models on the Claude Code or Codex harness. */
export function cloudModelCatalog(
  definitions: readonly CoreModelDefinition[],
): CloudModelOption[] {
  return cloudCatalogModels(definitions).map(({ option }) => option);
}

/** What the cloud catalog knows of each of its models, by catalog id (CAN-6747). */
export function cloudModelDetails(
  definitions: readonly CoreModelDefinition[],
): Map<string, CloudModelDetails> {
  return new Map(
    cloudCatalogModels(definitions).map(({ option, details }) => [
      option.modelId,
      details,
    ]),
  );
}

type PolicyOf<K extends CanopyOrgEnforcedPolicy['kind']> = Extract<
  CanopyOrgEnforcedPolicy,
  { kind: K }
>;

function isModelPolicy(
  policy: CanopyOrgEnforcedPolicy,
): policy is PolicyOf<'model-policy'> {
  return policy.kind === 'model-policy';
}

function isGatewayPolicy(
  policy: CanopyOrgEnforcedPolicy,
): policy is PolicyOf<'model-gateway'> {
  return policy.kind === 'model-gateway';
}

/**
 * The run owner's model checks. An organization that enforces its own AI
 * gateway, or whose gateway can't be enforced safely, allows no catalog
 * model: its gateway models reach cloud runs with CP-68's routes.
 */
export function cloudRunModelCheck(
  catalog: readonly CloudModelOption[],
  settings: readonly CanopyOrgEnforcedSettings[],
  owner: WorkspaceContext,
  details?: ReadonlyMap<string, CloudModelDetails>,
): CloudRunModelCheck {
  const entries =
    owner.kind === 'personal'
      ? []
      : settings.filter(
          (entry) =>
            entry.organizationId.toLowerCase() === owner.organizationId,
        );
  const policies = entries.flatMap((entry) =>
    entry.policies.filter(isModelPolicy),
  );
  const gatewayOnly = entries.some(
    (entry) =>
      entry.modelGatewayEnforcementUnavailable === true ||
      entry.policies.some(
        (policy) => isGatewayPolicy(policy) && policy.enforced,
      ),
  );
  const isBlocked = (modelId: string): boolean =>
    gatewayOnly ||
    policies.some(
      (policy) =>
        policy.blockedModelIds.includes(modelId) ||
        !policy.reviewedModelIds.includes(modelId),
    );
  const policyFingerprint = createHash('sha256')
    .update(
      stableStringify({
        gatewayOnly,
        policies: policies.map((policy) => ({
          blocked: [...policy.blockedModelIds].sort(),
          reviewed: [...policy.reviewedModelIds].sort(),
        })),
      }),
      'utf8',
    )
    .digest('hex');
  return {
    context: { catalog, isBlocked },
    policyFingerprint,
    policyActive: gatewayOnly || policies.length > 0,
    ...(details !== undefined && { details }),
  };
}

/** The production source: Core's model definitions and the cached policy. */
export const WEB_CORE_CLOUD_RUN_MODEL_SOURCE: CloudRunModelSource = async (
  userId,
  owner,
) => {
  const [{ getCoreFacade }, { getModelPolicyForUser }] = await Promise.all([
    import('@/lib/agentic-core/core-facade'),
    import('@/lib/model-policy/model-policy-service'),
  ]);
  const [definitions, settings] = await Promise.all([
    getCoreFacade().listModelDefinitions(),
    getModelPolicyForUser(userId),
  ]);
  return cloudRunModelCheck(
    cloudModelCatalog(definitions),
    settings,
    owner,
    cloudModelDetails(definitions),
  );
};

/** The production store: `cloud_run_model_choices`. */
export const PRISMA_CLOUD_MODEL_CHOICE_STORE: CloudModelChoiceStore = {
  async find(key) {
    const { prisma } = await import('@/lib/prisma');
    const row = await prisma.cloudRunModelChoice.findUnique({
      where: {
        userId_runOwner_definitionId_scheduleKey: {
          userId: key.userId,
          runOwner: key.owner,
          definitionId: key.definitionId,
          scheduleKey: key.scheduleKey,
        },
      },
    });
    if (row === null) return null;
    // A row whose choices no longer parse is no choice: the user is asked.
    const choices = CloudModelChoicesSchema.safeParse(row.choices);
    if (!choices.success) return null;
    return {
      definitionHash: row.definitionContentHash,
      policyFingerprint: row.policyFingerprint,
      choices: choices.data,
    };
  },
  async save(key, value) {
    const { prisma } = await import('@/lib/prisma');
    const fields = {
      definitionContentHash: value.definitionHash,
      policyFingerprint: value.policyFingerprint,
      choices: value.choices.map((choice) => ({
        itemKey: choice.itemKey,
        modelId: choice.modelId,
      })),
    };
    await prisma.cloudRunModelChoice.upsert({
      where: {
        userId_runOwner_definitionId_scheduleKey: {
          userId: key.userId,
          runOwner: key.owner,
          definitionId: key.definitionId,
          scheduleKey: key.scheduleKey,
        },
      },
      create: {
        userId: key.userId,
        runOwner: key.owner,
        definitionId: key.definitionId,
        scheduleKey: key.scheduleKey,
        ...fields,
      },
      update: fields,
    });
  },
};
