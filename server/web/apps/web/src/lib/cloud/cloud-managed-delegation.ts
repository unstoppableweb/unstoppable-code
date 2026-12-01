// ---------------------------------------------------------------------------
// Managed delegation for cloud chats (CAN-6301; cloud delegation contract
// 04, sections 4 and 8). The `core.managedDelegation.*` web core operations
// call these, and the agent-actions delegation tools call those operations,
// so agents and the UI share one implementation.
//
// Every call acts for one parent chat its owner holds: Core shows a
// delegation only to the session that created it and its ancestors, and
// answers anything else as not found. A parent chat continued in place has
// a new Core session, and its children were created under the old one, so a
// call that names a delegation reads the session from that child's row
// (`delegationParentCoreSessionId`); everything else uses the chat's own.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import {
  agentActionInstructions,
  delegateAgentActionInstructions,
  unsupportedSpawnField,
  type AgentActionBrand,
  type AgentDelegationListPage,
  type AgentDelegationMessageReceipt,
} from '@canopy/agent-actions';
import {
  validateCapabilityBundle,
  type CapabilityBundleV1,
} from '@canopy/protocol/capability-bundle';
import {
  DEFAULT_DELEGATION_QUEUE_ID,
  DELEGATION_NOT_DESCENDANT_ERROR,
  type AgentDelegationError,
  type AgentDelegationReportedRoute,
  type AgentDelegationResult,
  type AgentDelegationSnapshot,
  type AgentDelegationSpawnRequest,
  type AgentDelegationStatus,
  type AgentDelegationUsage,
  type DelegateOutput,
  type DelegateSettledStatus,
  type GetDelegateOutputRequest,
  type GetDelegateOutputValue,
  type MessageDelegateRequest,
} from '@canopy/protocol/delegation';
import type {
  DelegationModelChoice,
  DelegationModelDiscovery,
} from '@canopy/protocol/delegation/discovery';
import { canonicalModelRoutingModelId } from '@canopy/protocol/model-routing';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { readAccountDelegationSettings } from '@/lib/account/delegation-settings-service';
import { delegatedChildCapabilityBundle } from '@/lib/agent-actions/bundle-server';
import {
  coreDelegationCurrentRunOf,
  type CoreDelegationResultPage,
  type CoreDelegationSnapshot,
} from '@/lib/agentic-core/core-delegations';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { loadCoreModelDefinitionSnapshot } from '@/lib/agentic-core/core-model-definition-snapshot';
import { resolveBrandById } from '@/lib/brand';
import {
  hasCapabilityBundleMemory,
  CapabilityBundleStorageError,
} from '@/lib/capabilities/sealed-capability-bundle';
import { digestCapabilityBundle } from '@/lib/capabilities/capability-blob-sync';
import { getCapabilityBundleValidationPolicy } from '@/lib/capabilities/capability-bundle-config';
import { getCapabilityBundleByDigest } from '@/lib/capabilities/capability-bundle-service';
import { resolvePolicyOwner } from '@/lib/model-policy/model-policy-service';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import { verifiedWorkOwnerForWorkspace } from '@/lib/work-owner/verified-work-owner';
import {
  createDelegatedChild,
  delegationErrorOf,
} from './cloud-delegated-children';
import type { OwnedChat } from './cloud-service';
import { lockCloudWorkspace } from './cloud-workspace-lock';
import { AGENT_ACTION_CLAIM_LEASE_MS } from '@/lib/agent-actions/web-receipt-store';
import { resolveCloudGatewaySelection } from './cloud-gateway-models';
import {
  loadCloudModelCatalogForUser,
  type CloudModelOption,
} from './model-catalog';
import { isCoreThinkingLevel } from './thinking';

const logger = loggerFor('cloud/managed-delegation');

/** The parent chat a call acts for, and its owner. */
export interface ManagedDelegationParent {
  readonly user: CurrentAccountUser;
  readonly chat: OwnedChat;
}

/** Pages `stopAll` reads at most: the lifetime cap is 512 delegations. */
const STOP_ALL_MAX_PAGES = 6;

function failure(
  code: AgentDelegationError['code'],
  message: string,
  retryable = false,
): { readonly ok: false; readonly error: AgentDelegationError } {
  return { ok: false, error: { code, message, retryable } };
}

const notDescendant = (): {
  readonly ok: false;
  readonly error: AgentDelegationError;
} => ({ ok: false, error: { ...DELEGATION_NOT_DESCENDANT_ERROR } });

/**
 * A failed Core call to read or control a delegation, as the agent-facing
 * error (contract 4.0). Unlike a launch, nothing here is uncertain: a
 * timeout or 5xx is retryable, and the same call may be sent again.
 */
export function managedDelegationErrorOf(error: unknown): AgentDelegationError {
  if (!(error instanceof CoreApiError) || error.status >= 500)
    return {
      code: 'runtime_error',
      message: 'The delegate couldn’t be reached. Try again.',
      retryable: true,
    };
  switch (error.code) {
    case 'DELEGATION_NOT_FOUND':
      return { ...DELEGATION_NOT_DESCENDANT_ERROR };
    case 'DELEGATION_RESULT_NOT_FOUND':
      return {
        code: 'invalid_request',
        message: 'That delegate has no result with this resultIndex.',
        retryable: false,
      };
    case 'DELEGATION_NOT_ACTIVE':
      return {
        code: 'invalid_request',
        message: 'That delegate hasn’t started yet.',
        retryable: false,
      };
    case 'DELEGATION_CLOSED':
      return {
        code: 'launch_uncertain',
        message: 'That delegate has ended. Start a new one.',
        retryable: false,
      };
    case 'DELEGATION_CAPACITY_EXCEEDED':
      return {
        code: 'capacity_exceeded',
        message:
          'That delegate can’t take more runs now: delegates are busy, or it has run as often as one delegate may.',
        retryable: true,
      };
    case 'AGENT_SESSION_NOT_FOUND':
      return {
        code: 'parent_unavailable',
        message: 'This chat’s session has ended.',
        retryable: false,
      };
    default:
      return delegationErrorOf(error);
  }
}

async function attempt<T>(
  run: () => Promise<T>,
): Promise<AgentDelegationResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (!(error instanceof CoreApiError)) {
      logger.warn('managed delegation call failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return { ok: false, error: managedDelegationErrorOf(error) };
  }
}

/**
 * The Core session `delegationId` was created under: its child row's
 * recorded parent session when this chat claimed it, else the chat's own.
 * Null for an id Core can't have issued.
 */
async function parentSessionFor(
  chat: OwnedChat,
  delegationId: string,
): Promise<string | null> {
  if (!isUuid(delegationId)) return null;
  const row = await prisma.cloudChat.findFirst({
    where: {
      delegationId: delegationId.toLowerCase(),
      spawnedByChatExternalId: chat.chatId,
    },
    select: { delegationParentCoreSessionId: true },
  });
  const recorded = row?.delegationParentCoreSessionId;
  return recorded === null || recorded === undefined || recorded === ''
    ? chat.coreAgentSessionId
    : recorded;
}

const STATUS: Readonly<
  Record<CoreDelegationSnapshot['status'], AgentDelegationStatus>
> = {
  pending: 'pending',
  waiting: 'pending',
  running: 'running',
  completed: 'completed',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
};

function settledStatus(status: string): DelegateSettledStatus {
  switch (status) {
    case 'completed':
    case 'failed':
    case 'cancelled':
    case 'interrupted':
    case 'deadline_exceeded':
      return status;
    default:
      return 'failed';
  }
}

function costUsd(value: string | null): number | undefined {
  if (value === null) return undefined;
  const cost = Number(value);
  return Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

/** Who stopped a delegation, from Core's stop reason. */
function stopFields(
  reason: string | null,
): Pick<
  AgentDelegationSnapshot,
  'stopReason' | 'cancelledByUser' | 'stoppedBy'
> {
  switch (reason) {
    case 'user':
      return {
        stopReason: 'user_cancelled',
        cancelledByUser: true,
        stoppedBy: { kind: 'user' },
      };
    case 'parent':
      return {
        stopReason: 'stopped_by_parent',
        stoppedBy: { kind: 'agent', depth: 0 },
      };
    case 'session_ended':
    case 'parent_ended':
      return { stopReason: 'parent_cancelled' };
    default:
      return {};
  }
}

/** Model display names by Core model definition id. */
type DelegationModelLabels = ReadonlyMap<string, string>;

const NO_MODEL_LABELS: DelegationModelLabels = new Map();

/**
 * The names of the model definitions the snapshots run on, as the owner's
 * model catalog labels them: a definition's `name` (CAN-6786). Core's
 * shared definitions come from the cached snapshot the picker reads; an
 * account's own, an AI gateway model's, are read only when one is missing.
 * A name that can't be read leaves its delegate on the definition id.
 */
async function delegationModelLabels(
  accountId: string,
  snapshots: readonly CoreDelegationSnapshot[],
): Promise<DelegationModelLabels> {
  const ids = new Set<string>();
  for (const snapshot of snapshots)
    if (snapshot.route.modelDefinitionId !== null)
      ids.add(snapshot.route.modelDefinitionId);
  if (ids.size === 0) return NO_MODEL_LABELS;
  const labels = new Map<string, string>();
  const collect = (
    definitions: readonly { readonly id: string; readonly name: string }[],
  ): void => {
    for (const definition of definitions)
      if (ids.has(definition.id) && definition.name.trim().length > 0)
        labels.set(definition.id, definition.name);
  };
  try {
    collect(await loadCoreModelDefinitionSnapshot());
    if (labels.size < ids.size)
      collect(await getCoreFacade().listAccountModelDefinitions(accountId));
  } catch (error) {
    logger.warn('delegate model names unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return labels;
}

/**
 * Core's child harness as the desktop's harness id, so a cloud delegate's
 * card names it as a desktop one does (CAN-6787). A harness Core doesn't
 * name here reports none: the card says Not reported rather than guessing.
 */
const CORE_HARNESS_IDS: ReadonlyMap<string, string> = new Map([
  ['CLAUDE_CODE', 'claude'],
  ['CODEX', 'codex'],
]);

function tokenCount(value: number | null | undefined): number | undefined {
  return value !== null &&
    value !== undefined &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : undefined;
}

/**
 * The child's spend as the card shows it: cost, input and output tokens.
 * Core's `totalTokens` isn't mapped. The shared usage has no total, and
 * when it exceeds input plus output the rest isn't split into cache counts
 * Core didn't report (CAN-6787).
 */
function delegationUsage(
  usage: CoreDelegationSnapshot['usage'],
): AgentDelegationUsage | undefined {
  const cost = costUsd(usage.costUsd);
  const inputTokens = tokenCount(usage.inputTokens);
  const outputTokens = tokenCount(usage.outputTokens);
  if (
    cost === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined
  )
    return undefined;
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cost === undefined ? {} : { costUsd: cost }),
  };
}

/**
 * A gateway id the card may show as a model name: a plain provider model id
 * such as `claude-sonnet-4-5` or `openai/gpt-5`. Not an opaque `byog/` id,
 * which names a member's AI gateway model by hash, nor anything shaped like
 * a URL or with spaces.
 */
const DISPLAYABLE_GATEWAY_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

function displayableGatewayId(gatewayId: string): string | undefined {
  return DISPLAYABLE_GATEWAY_ID.test(gatewayId) &&
    !gatewayId.includes('//') &&
    !gatewayId.toLowerCase().startsWith('byog/')
    ? gatewayId
    : undefined;
}

/**
 * The model the child runs on, as its card reports it (CAN-6787): Core's
 * definition id with its name, or the gateway id when Core has no name. A
 * model it can't name safely reports nothing, so the card says Not reported.
 */
function reportedRuntimeModel(
  runtimeModel: CoreDelegationSnapshot['route']['runtimeModel'],
): Pick<AgentDelegationReportedRoute, 'runtimeModelId' | 'runtimeModelLabel'> {
  if (runtimeModel === null || runtimeModel === undefined) return {};
  const name = runtimeModel.name?.trim();
  const label =
    name === undefined || name.length === 0
      ? displayableGatewayId(runtimeModel.gatewayId)
      : name;
  if (label === undefined) return {};
  return {
    ...(runtimeModel.modelDefinitionId === null
      ? {}
      : { runtimeModelId: runtimeModel.modelDefinitionId }),
    runtimeModelLabel: label,
  };
}

/** Core's snapshot (4.13) as the shared delegation snapshot. */
export function projectDelegationSnapshot(
  core: CoreDelegationSnapshot,
  modelLabels: DelegationModelLabels = NO_MODEL_LABELS,
): AgentDelegationSnapshot {
  const usage = delegationUsage(core.usage);
  const modelId = core.route.modelDefinitionId;
  const modelLabel = modelId === null ? undefined : modelLabels.get(modelId);
  const harnessId =
    core.route.harness === null
      ? undefined
      : CORE_HARNESS_IDS.get(core.route.harness);
  const reportedRoute: AgentDelegationReportedRoute = {
    ...(harnessId === undefined ? {} : { harnessId }),
    ...reportedRuntimeModel(core.route.runtimeModel),
  };
  return {
    delegationId: core.delegationId,
    status: STATUS[core.status],
    phase: core.phase,
    depth: core.depth,
    ...(core.parentDelegationId === null
      ? {}
      : { parentDelegationId: core.parentDelegationId }),
    ...(core.runGeneration > 0 ? { runGeneration: core.runGeneration } : {}),
    ...(core.resultIndex !== null && core.resultIndex > 0
      ? { resultIndex: core.resultIndex }
      : {}),
    ...(modelId === null ? {} : { requestedModelId: modelId }),
    ...(modelLabel === undefined ? {} : { requestedModelLabel: modelLabel }),
    ...(Object.keys(reportedRoute).length === 0 ? {} : { reportedRoute }),
    // Omitted permissions mean read-only, as Delegate Task takes them.
    ...(core.writeGrant === 'full'
      ? { permissions: { writePaths: ['.'] } }
      : {}),
    nestedDelegation: core.nestedAllowed ? 'enabled' : 'not_enabled',
    approvalPending: core.approvalPending,
    // `tree_limit`: behind the tree's other delegates; `vm_slot`: admitted,
    // but the workspace machine has no free turn slot yet.
    ...(core.waitingFor === null
      ? {}
      : {
          queue: {
            id: DEFAULT_DELEGATION_QUEUE_ID,
            name: 'Delegates',
            waitingFor: core.waitingFor === 'vm_slot' ? 'slot' : 'queue',
          },
        }),
    outputTruncated: false,
    ...(usage === undefined ? {} : { usage }),
    ...stopFields(core.stopReason),
  };
}

/** The brand a chat's agent actions speak for. */
function chatBrand(chat: OwnedChat): AgentActionBrand | null {
  const brand =
    chat.catalogBrand === undefined || chat.catalogBrand === null
      ? null
      : resolveBrandById(chat.catalogBrand);
  return brand === null
    ? null
    : { displayName: brand.displayName, toolNamespace: brand.tools.namespace };
}

const EMPTY_BUNDLE: CapabilityBundleV1 = {
  version: 1,
  instructions: [],
  skills: [],
  mcpServers: [],
  provenance: {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
    resolved: [],
  },
  warnings: [],
};

/**
 * The capability bundle a child runs with (security addendum, section 4.4):
 * the parent's active bundle when it inherits, otherwise none, always with
 * the brand's agent-actions server the parent has and a delegate's
 * guidance in place of the parent's. `delegatedChildCapabilityBundle` then
 * keeps a read-only child to that server alone. Core gives a child only the
 * bundle Canopy sends.
 */
async function childCapabilityBundle(
  chat: OwnedChat,
  brand: AgentActionBrand,
  request: AgentDelegationSpawnRequest,
  writeGrant: 'read_only' | 'full',
): Promise<AgentDelegationResult<CapabilityBundleV1>> {
  const row = await prisma.cloudChat.findUnique({
    where: { externalId: chat.chatId },
    select: { activeCapabilityBundleDigest: true, memoryUsedAt: true },
  });
  // Tool reads also expose private provider context, without a memory bundle.
  if (row?.memoryUsedAt != null)
    return failure(
      'policy_blocked',
      'A chat that used cloud memory cannot start a delegate.',
    );
  const digest = row?.activeCapabilityBundleDigest ?? null;
  const parent =
    digest === null
      ? null
      : await getCapabilityBundleByDigest(digest, prisma, {
          ownerUserId: chat.userId,
          chatExternalId: chat.chatId,
        });
  const parentBundle = parent?.bundle ?? null;
  // Delegates are outside the owner-only memory admission contract.
  if (parentBundle !== null && hasCapabilityBundleMemory(parentBundle))
    throw new CapabilityBundleStorageError();
  const agentActions = parentBundle?.mcpServers.find(
    (server) => server.name === brand.toolNamespace,
  );
  const parentGuidance = new Set([
    agentActionInstructions(brand),
    agentActionInstructions(brand, { managedDelegation: true }),
  ]);
  const base =
    parentBundle === null || request.inheritCapabilities === false
      ? EMPTY_BUNDLE
      : parentBundle;
  const withServer =
    agentActions === undefined ||
    base.mcpServers.some((server) => server.name === agentActions.name)
      ? base.mcpServers
      : [agentActions, ...base.mcpServers];
  const narrowed = delegatedChildCapabilityBundle(
    {
      ...base,
      instructions: [
        ...base.instructions.filter((text) => !parentGuidance.has(text)),
        ...(agentActions === undefined
          ? []
          : [delegateAgentActionInstructions(brand)]),
      ],
      mcpServers: withServer,
    },
    {
      writeGrant,
      toolNamespace: brand.toolNamespace,
      // Explicit capabilities are refused before this (unsupportedSpawnField).
      assignedMcpServerNames: [],
    },
  );
  if (!narrowed.ok) return narrowed;
  const errors = validateCapabilityBundle(
    narrowed.value,
    getCapabilityBundleValidationPolicy(),
  );
  if (errors.length > 0) {
    logger.warn('delegate capability bundle refused', {
      chatId: chat.chatId,
      errors: errors.join('; '),
    });
    return failure(
      'runtime_error',
      'The delegate’s capabilities couldn’t be prepared.',
    );
  }
  return narrowed;
}

/**
 * The catalog model a DelegateTask `modelId` names, among those the owner's
 * library unlocks (CAN-6795). The model's Core definition id or gateway id
 * matches first; a gateway model keeps its stable id in `gatewayId` once its
 * first use made it a Core definition, so a retry naming it still matches.
 * Otherwise an agent's name for a model resolves when exactly one model
 * answers to it: by its gateway id under the provider aliases model routing
 * uses (`claude-haiku-4-5` and `claude-haiku-4.5` both name
 * `anthropic/claude-haiku-4.5`), by that id without its vendor prefix, or by
 * its label, in any case. A name two models answer to resolves to neither.
 */
function offeredDelegateModel(
  models: readonly CloudModelOption[],
  modelId: string,
): CloudModelOption | undefined {
  const usable = models.filter(
    (model) => model.libraryEligibility !== 'locked',
  );
  const exact = usable.find(
    (model) => model.id === modelId || model.gatewayId === modelId,
  );
  if (exact !== undefined) return exact;
  const wanted = new Set(delegateModelNames(modelId));
  if (wanted.size === 0) return undefined;
  const named = usable.filter((model) =>
    [model.id, model.gatewayId, model.label].some(
      (name) =>
        name !== undefined &&
        delegateModelNames(name).some((key) => wanted.has(key)),
    ),
  );
  return named.length === 1 ? named[0] : undefined;
}

/**
 * The forms a model name matches under, lowercased: itself, its canonical
 * gateway id and that id without its vendor prefix. The alias table is
 * lowercase, so the name is lowercased before it is looked up there.
 */
function delegateModelNames(name: string): readonly string[] {
  const lowered = name.toLowerCase();
  if (lowered.length === 0) return [];
  const canonical = canonicalModelRoutingModelId(lowered).toLowerCase();
  return [lowered, canonical, canonical.slice(canonical.indexOf('/') + 1)];
}

/**
 * Start a delegate of `parent.chat` for its agent's running turn
 * (`parentTurnId`), keyed by the agent call (`callKey`), through the child
 * row saga. Succeeds only once Core confirms the delegate is running.
 */
export async function spawnManagedDelegation(
  parent: ManagedDelegationParent,
  input: {
    readonly request: AgentDelegationSpawnRequest;
    readonly parentTurnId: string;
    readonly callKey: string;
  },
): Promise<AgentDelegationResult<AgentDelegationSnapshot>> {
  const { request } = input;
  const unsupported = unsupportedSpawnField(request);
  if (unsupported !== null)
    return failure('capability_unavailable', unsupported);
  if (
    request.thinkingLevel !== undefined &&
    !isCoreThinkingLevel(request.thinkingLevel)
  )
    return failure(
      'invalid_request',
      'That thinking level isn’t available for delegates.',
    );
  const brand = chatBrand(parent.chat);
  if (brand === null)
    return failure(
      'parent_unavailable',
      'This chat can’t start a delegation right now.',
    );
  // Only a model the owner's picker offers, and one their model library
  // unlocks, as a chat's model choice checks: never an internal definition
  // outside the curated catalog.
  let offered: CloudModelOption | undefined;
  try {
    const catalog = await ownerModelCatalog(parent);
    offered = offeredDelegateModel(catalog.models, request.modelId);
  } catch (error) {
    logger.warn('delegate model catalog unavailable', {
      chatId: parent.chat.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return failure(
      'runtime_error',
      'The models couldn’t be checked. Try again.',
      true,
    );
  }
  if (offered === undefined)
    return failure(
      'route_unavailable',
      'That model isn’t available for delegates. Pick one from ListDelegates with includeModels: true.',
    );
  // A gateway model not yet picked anywhere becomes its Core definition
  // first, as a chat's model choice does (CAN-5811). A member's gateway
  // model always resolves through its `byog/` id, however the agent named
  // it, so its definition is found and synced with the current gateway
  // settings; any other model runs on the row's own definition id, never on
  // the name the agent wrote (CAN-6795).
  const selection =
    offered.gatewayId?.startsWith('byog/') === true
      ? offered.gatewayId
      : offered.id;
  let modelDefinitionId: string;
  try {
    modelDefinitionId = await resolveCloudGatewaySelection(
      {
        userId: parent.user.id,
        owner: verifiedWorkOwnerForWorkspace(
          parent.chat.workspaceOwnerOrganization,
        ),
        accountId: parent.chat.accountId,
      },
      selection,
    );
  } catch (error) {
    logger.warn('delegate model not resolved', {
      chatId: parent.chat.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return failure(
      'route_unavailable',
      'That model can’t run as a delegate here.',
    );
  }
  const writeGrant = request.permissions === undefined ? 'read_only' : 'full';
  const bundle = await childCapabilityBundle(
    parent.chat,
    brand,
    request,
    writeGrant,
  );
  if (!bundle.ok) return bundle;
  // The tree's limits are the owner's account settings (CAN-7571), read on
  // every create at any depth and never taken from the call, so a delegate
  // can't raise them. Core keeps the newest on the tree's root, so a change
  // reaches the next admission only.
  let limits: { readonly maxConcurrent: number; readonly maxDepth: number };
  try {
    const settings = await readAccountDelegationSettings(parent.user);
    limits = {
      maxConcurrent: settings.maxConcurrent,
      maxDepth: settings.maxDepth,
    };
  } catch (error) {
    logger.warn('delegation settings unavailable', {
      chatId: parent.chat.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return failure(
      'runtime_error',
      'Your delegation settings couldn’t be read. Try again.',
      true,
    );
  }
  const created = await createDelegatedChild({
    user: parent.user,
    parentChatId: parent.chat.chatId,
    request: {
      parentTurnId: input.parentTurnId,
      callKey: input.callKey,
      description: request.description,
      ...(request.name === undefined ? {} : { name: request.name }),
      prompt: request.prompt,
      modelDefinitionId,
      ...(request.thinkingLevel === undefined
        ? {}
        : { thinkingEffort: request.thinkingLevel }),
      ...(request.fastMode === undefined ? {} : { fastMode: request.fastMode }),
      writeGrant,
      capabilityBundle: {
        digest: digestCapabilityBundle(bundle.value),
        payload: bundle.value,
      },
      limits,
      ...(request.ifBusy === undefined ? {} : { ifBusy: request.ifBusy }),
      noticeBrand: brand,
    },
  });
  if (!created.ok) return { ok: false, error: created.error };
  // The card names the model as the picker the agent chose it from does.
  const label = offered.label.trim();
  return {
    ok: true,
    value: projectDelegationSnapshot(
      created.snapshot,
      label.length === 0
        ? NO_MODEL_LABELS
        : new Map([[modelDefinitionId, label]]),
    ),
  };
}

/** One delegation of the parent chat's tree. */
export async function getManagedDelegation(
  parent: ManagedDelegationParent,
  delegationId: string,
): Promise<AgentDelegationResult<AgentDelegationSnapshot>> {
  const sessionId = await parentSessionFor(parent.chat, delegationId);
  if (sessionId === null) return notDescendant();
  const read = await attempt(() =>
    getCoreFacade().getAgentDelegation(
      parent.chat.accountId,
      sessionId,
      delegationId,
    ),
  );
  if (!read.ok) return read;
  const labels = await delegationModelLabels(parent.chat.accountId, [
    read.value,
  ]);
  return { ok: true, value: projectDelegationSnapshot(read.value, labels) };
}

/**
 * One page of the live delegations below the parent chat (or below
 * `underDelegationId`, one of them), newest first.
 */
export async function listManagedDelegations(
  parent: ManagedDelegationParent,
  query: { readonly underDelegationId?: string; readonly cursor?: string },
): Promise<AgentDelegationResult<AgentDelegationListPage>> {
  if (query.underDelegationId !== undefined && !isUuid(query.underDelegationId))
    return notDescendant();
  const page = await attempt(() =>
    getCoreFacade().listAgentDelegations(
      parent.chat.accountId,
      parent.chat.coreAgentSessionId,
      {
        ...(query.underDelegationId === undefined
          ? {}
          : { underDelegationId: query.underDelegationId }),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      },
    ),
  );
  if (!page.ok) return page;
  const labels = await delegationModelLabels(
    parent.chat.accountId,
    page.value.items,
  );
  return {
    ok: true,
    value: {
      delegations: page.value.items.map((item) =>
        projectDelegationSnapshot(item, labels),
      ),
      ...(page.value.nextCursor === null
        ? {}
        : { nextCursor: page.value.nextCursor }),
    },
  };
}

const PAGE_NOTICE = (resultIndex: number, nextOffset: number): string =>
  `More of this result remains. Call GetDelegateOutput with resultIndex ${String(resultIndex)} and offset ${String(nextOffset)} to read on.`;

function delegateOutput(
  page: CoreDelegationResultPage,
  request: GetDelegateOutputRequest,
): DelegateOutput {
  const whole =
    page.offset === 0 &&
    page.nextOffset === null &&
    request.offset === undefined &&
    request.limit === undefined;
  return {
    resultIndex: page.resultIndex,
    runGeneration: page.runGeneration,
    status: settledStatus(page.status),
    outputTruncated: page.truncated,
    ...(page.errorCode === null
      ? {}
      : {
          error: {
            code: 'runtime_error',
            message:
              page.exitReason === null
                ? 'The delegate’s run failed.'
                : `The delegate’s run ended: ${page.exitReason}.`,
            retryable: false,
          },
        }),
    ...(whole
      ? { finalText: page.text }
      : {
          answer: {
            role: 'final',
            text: page.text,
            encoding: 'utf8',
            byteLength: page.totalBytes,
            offset: page.offset,
            ...(page.nextOffset === null
              ? {}
              : {
                  nextOffset: page.nextOffset,
                  notice: PAGE_NOTICE(page.resultIndex, page.nextOffset),
                }),
          },
        }),
  };
}

function isNoResult(error: unknown): boolean {
  return (
    error instanceof CoreApiError &&
    error.code === 'DELEGATION_RESULT_NOT_FOUND'
  );
}

/**
 * A settled result of one delegate, by `resultIndex` or the latest. Without
 * a settled result yet, the latest read answers `result: null` with the
 * delegate's current run; a named `resultIndex` it doesn't have is refused.
 */
export async function readManagedDelegationOutput(
  parent: ManagedDelegationParent,
  request: GetDelegateOutputRequest,
): Promise<AgentDelegationResult<GetDelegateOutputValue>> {
  const sessionId = await parentSessionFor(parent.chat, request.delegationId);
  if (sessionId === null) return notDescendant();
  const core = getCoreFacade();
  const { accountId } = parent.chat;
  const [snapshot, page] = await Promise.allSettled([
    core.getAgentDelegation(accountId, sessionId, request.delegationId),
    core.readAgentDelegationResult(accountId, sessionId, request.delegationId, {
      ...(request.resultIndex === undefined
        ? {}
        : { resultIndex: request.resultIndex }),
      ...(request.offset === undefined ? {} : { offset: request.offset }),
      ...(request.limit === undefined ? {} : { limit: request.limit }),
    }),
  ]);
  if (snapshot.status === 'rejected')
    return { ok: false, error: managedDelegationErrorOf(snapshot.reason) };
  if (
    page.status === 'rejected' &&
    !(request.resultIndex === undefined && isNoResult(page.reason))
  )
    return { ok: false, error: managedDelegationErrorOf(page.reason) };
  const delegation = snapshot.value;
  const current =
    page.status === 'fulfilled'
      ? page.value.current
      : coreDelegationCurrentRunOf(
          page.reason instanceof CoreApiError
            ? page.reason.metadata
            : undefined,
        );
  return {
    ok: true,
    value: {
      delegationId: delegation.delegationId,
      currentRunGeneration: current?.runGeneration ?? delegation.runGeneration,
      currentStatus: STATUS[delegation.status],
      latestResultIndex:
        delegation.resultIndex !== null && delegation.resultIndex > 0
          ? delegation.resultIndex
          : null,
      result:
        page.status === 'fulfilled'
          ? delegateOutput(page.value, request)
          : null,
      currentPhase: current?.phase ?? delegation.phase,
    },
  };
}

/**
 * A follow-up, steer or interrupt to one delegate. `operationId` keys the
 * run in Core, so a retry reaches the run it already started. The sender is
 * the parent's agent, or the user for a call from the UI.
 */
export async function messageManagedDelegation(
  parent: ManagedDelegationParent,
  request: MessageDelegateRequest,
  operationId: string,
  sender: 'agent' | 'user',
): Promise<AgentDelegationResult<AgentDelegationMessageReceipt>> {
  const sessionId = await parentSessionFor(parent.chat, request.delegationId);
  if (sessionId === null) return notDescendant();
  const core = getCoreFacade();
  const { accountId } = parent.chat;
  if (request.operation === 'interrupt') {
    try {
      const interrupted = await core.interruptAgentDelegation(
        accountId,
        sessionId,
        request.delegationId,
      );
      return {
        ok: true,
        value: {
          runGeneration: Math.max(1, interrupted.runGeneration),
          phase: interrupted.phase,
        },
      };
    } catch (error) {
      // Core's interrupt takes no request id, so a retry after an answer
      // that was lost would interrupt whatever runs by then, perhaps a later
      // run. Say so rather than offer the retry.
      if (!(error instanceof CoreApiError) || error.status >= 500)
        return failure(
          'launch_uncertain',
          'The interrupt may have reached the delegate. Inspect it before interrupting again.',
        );
      return { ok: false, error: managedDelegationErrorOf(error) };
    }
  }
  if (request.operation === 'follow_up' && request.permissions !== undefined)
    return failure(
      'capability_unavailable',
      'A delegate’s write access is fixed for its life. Leave out permissions.',
    );
  // A follow-up or steer starts a run, which a running Stop all refuses.
  if (await stopAllRunning(parent.chat.chatId)) return stopAllInProgress();
  const receipt = await attempt(() =>
    core.messageAgentDelegation(
      accountId,
      sessionId,
      request.delegationId,
      request.operation,
      {
        clientRequestId: operationId,
        message: request.message,
        ...(request.ifBusy === undefined ? {} : { ifBusy: request.ifBusy }),
        sender:
          sender === 'user'
            ? { kind: 'user', userExternalId: parent.user.externalId }
            : { kind: 'agent' },
      },
    ),
  );
  return receipt.ok
    ? {
        ok: true,
        value: {
          runGeneration: receipt.value.runGeneration,
          phase: receipt.value.phase,
        },
      }
    : receipt;
}

/**
 * Stops one delegate: by the parent's agent, or by the user from the UI.
 * Acceptance doesn't prove its harness has stopped.
 */
export async function stopManagedDelegation(
  parent: ManagedDelegationParent,
  delegationId: string,
  reason: 'parent' | 'user',
): Promise<AgentDelegationResult<{ readonly accepted: boolean }>> {
  const sessionId = await parentSessionFor(parent.chat, delegationId);
  if (sessionId === null) return notDescendant();
  const stopped = await attempt(() =>
    getCoreFacade().stopAgentDelegation(
      parent.chat.accountId,
      sessionId,
      delegationId,
      reason,
    ),
  );
  return stopped.ok ? { ok: true, value: { accepted: true } } : stopped;
}

/**
 * Stops every live delegate of the parent chat's current session, as the
 * user. Only delegates: the chat's own background work keeps running, as
 * desktop's Stop all delegates leaves it. A delegate Core already closed is
 * skipped. Each stop is its own Core call, so a delegate started while this
 * runs may survive it; the caller that must not leave one (archiving the
 * chat) refuses new delegates first.
 */
export async function stopAllManagedDelegations(
  parent: {
    readonly chat: Pick<OwnedChat, 'accountId' | 'coreAgentSessionId'>;
  },
  options: {
    /** Checked before each stop; false ends the pass without stopping more. */
    readonly stillWanted?: () => Promise<boolean>;
  } = {},
): Promise<AgentDelegationResult<{ readonly stopped: number }>> {
  const core = getCoreFacade();
  const { accountId, coreAgentSessionId } = parent.chat;
  let stopped = 0;
  let cursor: string | undefined;
  for (let page = 0; page < STOP_ALL_MAX_PAGES; page += 1) {
    const listed = await attempt(() =>
      core.listAgentDelegations(accountId, coreAgentSessionId, {
        ...(cursor === undefined ? {} : { cursor }),
      }),
    );
    if (!listed.ok) return listed;
    for (const delegation of listed.value.items) {
      // Stopping a delegate stops its own delegates with it.
      if (delegation.parentDelegationId !== null) continue;
      if (delegation.state === 'closed') continue;
      if (options.stillWanted !== undefined && !(await options.stillWanted()))
        return { ok: true, value: { stopped } };
      try {
        await core.stopAgentDelegation(
          accountId,
          coreAgentSessionId,
          delegation.delegationId,
          'user',
        );
        stopped += 1;
      } catch (error) {
        if (
          error instanceof CoreApiError &&
          error.code === 'DELEGATION_NOT_FOUND'
        )
          continue;
        return { ok: false, error: managedDelegationErrorOf(error) };
      }
    }
    if (listed.value.nextCursor === null)
      return { ok: true, value: { stopped } };
    cursor = listed.value.nextCursor;
  }
  return { ok: true, value: { stopped } };
}

/** How long one user Stop all fences the chat's new delegates at most. */
export const STOP_ALL_FENCE_MS = 120_000;
/** Rounds of stops one user Stop all runs before it gives the fence up. */
const STOP_ALL_ROUNDS = 4;
/** How long a round waits for a delegate claimed before the fence to show. */
const STOP_ALL_SETTLE_MS = 1_000;

/** Desktop's refusal while a stop-all runs, for the agent and the UI. */
export function stopAllInProgress(): AgentDelegationResult<never> {
  return failure(
    'policy_blocked',
    'Delegates in this chat are being stopped. Try again after they stop.',
    true,
  );
}

/** Whether a user Stop all holds the chat's fence now. */
async function stopAllRunning(chatId: string): Promise<boolean> {
  const row = await prisma.cloudChat.findUnique({
    where: { externalId: chatId },
    select: { delegationStopAllUntil: true },
  });
  const until = row?.delegationStopAllUntil;
  return until instanceof Date && until.getTime() > Date.now();
}

/**
 * Takes the chat's Stop all fence under its workspace lock, the lock a
 * delegate's claim takes, so every claim after this one sees it. A Stop all
 * that finds another one's fence up joins it: it stops under that fence and
 * leaves it to its owner (`owned: false`), so overlapping requests never
 * clear each other's fence. Null when the chat's row is gone.
 */
async function holdStopAllFence(
  chatId: string,
): Promise<{ readonly until: Date; readonly owned: boolean } | null> {
  const row = await prisma.cloudChat.findUnique({
    where: { externalId: chatId },
    select: { id: true, workspaceId: true },
  });
  if (row === null) return null;
  return prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, row.workspaceId);
    const current = await tx.cloudChat.findUnique({
      where: { id: row.id },
      select: { delegationStopAllUntil: true },
    });
    const held = current?.delegationStopAllUntil;
    if (held instanceof Date && held.getTime() > Date.now())
      return { until: held, owned: false };
    const until = new Date(Date.now() + STOP_ALL_FENCE_MS);
    await tx.cloudChat.update({
      where: { id: row.id },
      data: { delegationStopAllUntil: until },
    });
    return { until, owned: true };
  });
}

/** How long a joined Stop all waits for the running one, at most. */
const STOP_ALL_JOIN_WAIT_MS = 30_000;
const STOP_ALL_JOIN_POLL_MS = 500;

/**
 * Waits until the running Stop all releases the chat's fence (or its lease
 * runs out, or the wait does), then answers as joined: the running pass
 * reports what it stopped, this one stops nothing itself. It succeeds only
 * when nothing is live by then: the running pass may have failed or given
 * up, and the user then tries again.
 */
async function awaitRunningStopAll(
  chat: Pick<OwnedChat, 'chatId' | 'accountId' | 'coreAgentSessionId'>,
): Promise<AgentDelegationResult<{ readonly stopped: number }>> {
  const deadline = Date.now() + STOP_ALL_JOIN_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, STOP_ALL_JOIN_POLL_MS));
    if (!(await stopAllRunning(chat.chatId))) break;
  }
  const live = await anyLiveDelegate(chat);
  if (!live.ok) return live;
  if (live.value) return stillRunning();
  return { ok: true, value: { stopped: 0 } };
}

/** A Stop all that couldn't leave the chat quiet: retryable. */
function stillRunning(): AgentDelegationResult<never> {
  return failure(
    'runtime_error',
    'Some delegates may still be running. Try Stop all again.',
    true,
  );
}

/** Drops the fence this pass holds; a later Stop all's own lease stays. */
async function releaseStopAllFence(chatId: string, until: Date): Promise<void> {
  await prisma.cloudChat.updateMany({
    where: { externalId: chatId, delegationStopAllUntil: until },
    data: { delegationStopAllUntil: null },
  });
}

/**
 * Delegates the chat claimed that Core hasn't shown live yet: a claim the
 * fence came too late for, still on its way to Core. A claim older than the
 * claim lease belongs to a spawn that failed, which the delegation sweep
 * closes; it can't start a delegate behind the fence (activation refuses).
 */
async function claimsInFlight(chatId: string): Promise<boolean> {
  const claimed = await prisma.cloudChat.count({
    where: {
      spawnedByChatExternalId: chatId,
      delegationClaimedAt: {
        gt: new Date(Date.now() - AGENT_ACTION_CLAIM_LEASE_MS),
      },
      delegationActivatedAt: null,
      archivedAt: null,
      purgedAt: null,
    },
  });
  return claimed > 0;
}

/** Whether any direct delegate of the chat's session is still open. */
async function anyLiveDelegate(
  chat: Pick<OwnedChat, 'accountId' | 'coreAgentSessionId'>,
): Promise<AgentDelegationResult<boolean>> {
  const listed = await attempt(() =>
    getCoreFacade().listAgentDelegations(
      chat.accountId,
      chat.coreAgentSessionId,
      {},
    ),
  );
  if (!listed.ok) return listed;
  return {
    ok: true,
    value: listed.value.items.some(
      (delegation) =>
        delegation.parentDelegationId === null && delegation.state !== 'closed',
    ),
  };
}

/**
 * The user's Stop all delegates (desktop's `stopAllUnderFence`): the chat's
 * new delegates, follow-ups and steers are refused while it runs, and it
 * stops round after round until nothing is live and no claim is on its way,
 * so a delegate started just before it is stopped too. When nothing runs but
 * a claim is still pending after the last round (a spawn that failed and
 * awaits the sweep), it succeeds and leaves the fence to its lease, so that
 * claim can't start a delegate meanwhile. A Stop all requested while one
 * runs waits for it instead of running a second pass, and succeeds only
 * if nothing is live by then. Core keeps no stop-all fence of its own yet,
 * so the fence is this chat's row.
 */
export async function stopAllManagedDelegationsUnderFence(
  parent: ManagedDelegationParent,
): Promise<AgentDelegationResult<{ readonly stopped: number }>> {
  const { chat } = parent;
  const fence = await holdStopAllFence(chat.chatId);
  if (fence === null) return notDescendant();
  // Another Stop all owns the fence: one pass stops the chat, so this one
  // waits for it rather than run a second pass the owner's release would
  // leave unfenced (desktop's stop-all join).
  if (!fence.owned) return awaitRunningStopAll(chat);
  let stopped = 0;
  // Claims still on their way when the rounds end keep the fence up until
  // its lease runs out, so their activation is refused rather than started.
  let keepFence = false;
  try {
    for (let round = 0; round < STOP_ALL_ROUNDS; round += 1) {
      const pass = await stopAllManagedDelegations(parent);
      if (!pass.ok) return pass;
      stopped += pass.value.stopped;
      const [live, inFlight] = await Promise.all([
        anyLiveDelegate(chat),
        claimsInFlight(chat.chatId),
      ]);
      if (!live.ok) return live;
      // Stopped delegates close in Core at once: one still open started late,
      // and the next round stops it. A claim still on its way is refused at
      // activation while the fence holds, or listed by a later round.
      if (!live.value) {
        if (!inFlight) return { ok: true, value: { stopped } };
        // Nothing runs: a claim that never reaches Core (a failed spawn)
        // mustn't fail the stop.
        if (round === STOP_ALL_ROUNDS - 1) {
          keepFence = true;
          return { ok: true, value: { stopped } };
        }
      }
      if (inFlight)
        await new Promise((resolve) => setTimeout(resolve, STOP_ALL_SETTLE_MS));
    }
    return stillRunning();
  } finally {
    if (!keepFence)
      await releaseStopAllFence(chat.chatId, fence.until).catch(
        (error: unknown) => {
          // The lease runs out by itself.
          logger.warn('stop-all fence release failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
  }
}

/** Core's `clientRequestId` for a keyed request: at most 256 characters. */
export function delegationClientRequestId(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/**
 * A delegate's request for steering from its parent, as the delegate. Core
 * records it and wakes the parent; the delegate doesn't wait.
 */
export async function requestManagedDelegationSteering(
  child: {
    readonly accountId: string;
    readonly coreAgentSessionId: string;
  },
  message: string,
  key: string,
): Promise<AgentDelegationResult<{ readonly requestId: string }>> {
  const receipt = await attempt(() =>
    getCoreFacade().requestAgentDelegationSteering(
      child.accountId,
      child.coreAgentSessionId,
      { clientRequestId: delegationClientRequestId(key), message },
    ),
  );
  return receipt.ok
    ? { ok: true, value: { requestId: receipt.value.requestId } }
    : receipt;
}

/** The owner's cloud model catalog, as a chat's model picker reads it. */
async function ownerModelCatalog(
  parent: ManagedDelegationParent,
): Promise<Awaited<ReturnType<typeof loadCloudModelCatalogForUser>>> {
  const workOwner = verifiedWorkOwnerForWorkspace(
    parent.chat.workspaceOwnerOrganization,
  );
  const owner = await resolvePolicyOwner(parent.user, workOwner);
  return loadCloudModelCatalogForUser(parent.user.id, {
    guestDisplayDefault: parent.user.isAnonymous,
    owner,
    workOwner,
  });
}

/**
 * The models a delegate of `chat` can run on, from the owner's cloud model
 * catalog (advisory: Core rechecks the route at launch). Production runs
 * Claude delegates only: Core refuses a Codex-routed child unless the
 * deployment allows it (security addendum, section 4.3), so those models are
 * listed with their availability unknown. Configured Agents don't run as
 * cloud delegates: Core's create takes a model only.
 */
export async function listManagedDelegationModels(
  parent: ManagedDelegationParent,
): Promise<AgentDelegationResult<DelegationModelDiscovery>> {
  try {
    const catalog = await ownerModelCatalog(parent);
    const models = catalog.models.map((model): DelegationModelChoice => {
      const harness = model.harness ?? 'unknown';
      const locked = model.libraryEligibility === 'locked';
      return {
        modelId: model.id,
        label: model.label,
        harnessId: harness,
        runtimeKind: 'cloud',
        supportedThinkingLevels: (model.thinkingLevels ?? []).filter(
          isCoreThinkingLevel,
        ),
        capabilities: model.fastModeSupported === true ? ['fast_mode'] : [],
        availability: locked
          ? 'unavailable'
          : harness === 'claude'
            ? 'available'
            : 'unknown',
        authState: 'ready',
        ...(locked
          ? { disabledReason: 'This model isn’t in your model library.' }
          : harness === 'claude'
            ? {}
            : {
                disabledReason:
                  'Delegates on this model run only where the deployment allows it.',
              }),
      };
    });
    const available = models.filter(
      (model) => model.availability === 'available',
    );
    const recommended =
      available.find((model) => model.modelId === catalog.defaultModelId) ??
      available[0];
    return {
      ok: true,
      value: {
        models,
        ...(recommended === undefined
          ? {}
          : { recommendedModelId: recommended.modelId }),
        truncated: false,
      },
    };
  } catch (error) {
    logger.warn('delegate models unavailable', {
      chatId: parent.chat.chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    return failure(
      'runtime_error',
      'The models couldn’t be listed. Try again.',
      true,
    );
  }
}

/**
 * The Core session of `chatId` when it is a live delegate row its owner
 * holds (CAN-6298), for the delegate's own steering requests. Null for any
 * other chat.
 */
export async function delegatedChildSession(
  user: Pick<CurrentAccountUser, 'id'>,
  chatId: string,
): Promise<{
  readonly accountId: string;
  readonly coreAgentSessionId: string;
} | null> {
  if (!isUuid(chatId)) return null;
  const row = await prisma.cloudChat.findFirst({
    where: {
      externalId: chatId.toLowerCase(),
      provisioningState: 'READY',
      archivedAt: null,
      purgedAt: null,
      delegationClaimedAt: { not: null },
      delegationId: { not: null },
      workspace: { account: { userId: user.id } },
    },
    select: {
      coreAgentSessionId: true,
      workspace: {
        select: { account: { select: { coreContextAccountId: true } } },
      },
    },
  });
  return row === null || row.coreAgentSessionId === ''
    ? null
    : {
        accountId: row.workspace.account.coreContextAccountId,
        coreAgentSessionId: row.coreAgentSessionId,
      };
}

/**
 * After a chat is archived, deleted or closed as a tab (contract 6.2): stops
 * the live delegates it started (`chat`), or that any chat of its task
 * started when the whole task retired (`task`), then
 * archives their rows Core has activated. Rows not yet activated are the
 * delegation sweep's: it closes their keys in Core first. It runs once the
 * lifecycle change committed, so a refused change stops nothing, and an
 * archived parent already refuses new delegates (the claim rechecks it), so
 * none can start behind the stop. Best effort and never throws: an
 * unreachable Core is logged, and a delegate may then run on until its turn
 * ends, within its tree's limits.
 */
export async function stopDelegatesOfRetiredChat(
  userId: number,
  chatExternalId: string,
  scope: 'chat' | 'task',
): Promise<void> {
  if (!isUuid(chatExternalId)) return;
  const chatId = chatExternalId.toLowerCase();
  try {
    const owner = { workspace: { account: { userId } } };
    // Only a change that left the chat archived: a replay of an earlier
    // change to a chat restored since stops nothing.
    const parents = await prisma.cloudChat.findMany({
      where: {
        ...owner,
        archivedAt: { not: null },
        ...(scope === 'task'
          ? { OR: [{ externalId: chatId }, { taskChatExternalId: chatId }] }
          : { externalId: chatId }),
      },
      select: {
        externalId: true,
        coreAgentSessionId: true,
        workspace: {
          select: { account: { select: { coreContextAccountId: true } } },
        },
      },
    });
    if (parents.length === 0) return;
    // Whatever their rows' state: a task's archive takes its delegates'
    // rows along (they are tabs of the task), but not their Core sessions.
    const children = await prisma.cloudChat.findMany({
      where: {
        ...owner,
        spawnedByChatExternalId: { in: parents.map((row) => row.externalId) },
        delegationClaimedAt: { not: null },
      },
      select: { id: true, spawnedByChatExternalId: true },
    });
    for (const parent of parents) {
      const childRowIds = children
        .filter((child) => child.spawnedByChatExternalId === parent.externalId)
        .map((child) => child.id);
      if (childRowIds.length === 0 || parent.coreAgentSessionId === '')
        continue;
      // A restore in the meantime keeps the same Core session: stop nothing
      // more once the chat is live again.
      const stillRetired = async (): Promise<boolean> =>
        (await prisma.cloudChat.findFirst({
          where: { externalId: parent.externalId, archivedAt: { not: null } },
          select: { id: true },
        })) !== null;
      const stopped = await stopAllManagedDelegations(
        {
          chat: {
            accountId: parent.workspace.account.coreContextAccountId,
            coreAgentSessionId: parent.coreAgentSessionId,
          },
        },
        { stillWanted: stillRetired },
      );
      if (!stopped.ok) {
        logger.warn('delegates not stopped after the chat was retired', {
          chatId: parent.externalId,
          code: stopped.error.code,
        });
        continue;
      }
      if (!(await stillRetired())) continue;
      await prisma.cloudChat.updateMany({
        where: {
          id: { in: childRowIds },
          archivedAt: null,
          delegationActivatedAt: { not: null },
        },
        data: { archivedAt: new Date() },
      });
    }
  } catch (error) {
    logger.warn('delegates not stopped after the chat was retired', {
      chatId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
