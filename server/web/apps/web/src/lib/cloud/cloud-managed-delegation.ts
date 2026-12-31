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

export interface ManagedDelegationParent {
  readonly user: CurrentAccountUser;
  readonly chat: OwnedChat;
}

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

type DelegationModelLabels = ReadonlyMap<string, string>;

const NO_MODEL_LABELS: DelegationModelLabels = new Map();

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

const DISPLAYABLE_GATEWAY_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

function displayableGatewayId(gatewayId: string): string | undefined {
  return DISPLAYABLE_GATEWAY_ID.test(gatewayId) &&
    !gatewayId.includes('//') &&
    !gatewayId.toLowerCase().startsWith('byog/')
    ? gatewayId
    : undefined;
}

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
    ...(core.writeGrant === 'full'
      ? { permissions: { writePaths: ['.'] } }
      : {}),
    nestedDelegation: core.nestedAllowed ? 'enabled' : 'not_enabled',
    approvalPending: core.approvalPending,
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

function delegateModelNames(name: string): readonly string[] {
  const lowered = name.toLowerCase();
  if (lowered.length === 0) return [];
  const canonical = canonicalModelRoutingModelId(lowered).toLowerCase();
  return [lowered, canonical, canonical.slice(canonical.indexOf('/') + 1)];
}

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

export async function stopAllManagedDelegations(
  parent: {
    readonly chat: Pick<OwnedChat, 'accountId' | 'coreAgentSessionId'>;
  },
  options: {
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

export const STOP_ALL_FENCE_MS = 120_000;
const STOP_ALL_ROUNDS = 4;
const STOP_ALL_SETTLE_MS = 1_000;

export function stopAllInProgress(): AgentDelegationResult<never> {
  return failure(
    'policy_blocked',
    'Delegates in this chat are being stopped. Try again after they stop.',
    true,
  );
}

async function stopAllRunning(chatId: string): Promise<boolean> {
  const row = await prisma.cloudChat.findUnique({
    where: { externalId: chatId },
    select: { delegationStopAllUntil: true },
  });
  const until = row?.delegationStopAllUntil;
  return until instanceof Date && until.getTime() > Date.now();
}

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

const STOP_ALL_JOIN_WAIT_MS = 30_000;
const STOP_ALL_JOIN_POLL_MS = 500;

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

function stillRunning(): AgentDelegationResult<never> {
  return failure(
    'runtime_error',
    'Some delegates may still be running. Try Stop all again.',
    true,
  );
}

async function releaseStopAllFence(chatId: string, until: Date): Promise<void> {
  await prisma.cloudChat.updateMany({
    where: { externalId: chatId, delegationStopAllUntil: until },
    data: { delegationStopAllUntil: null },
  });
}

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

export async function stopAllManagedDelegationsUnderFence(
  parent: ManagedDelegationParent,
): Promise<AgentDelegationResult<{ readonly stopped: number }>> {
  const { chat } = parent;
  const fence = await holdStopAllFence(chat.chatId);
  if (fence === null) return notDescendant();
  if (!fence.owned) return awaitRunningStopAll(chat);
  let stopped = 0;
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
      if (!live.value) {
        if (!inFlight) return { ok: true, value: { stopped } };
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
          logger.warn('stop-all fence release failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
  }
}

export function delegationClientRequestId(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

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

export async function stopDelegatesOfRetiredChat(
  userId: number,
  chatExternalId: string,
  scope: 'chat' | 'task',
): Promise<void> {
  if (!isUuid(chatExternalId)) return;
  const chatId = chatExternalId.toLowerCase();
  try {
    const owner = { workspace: { account: { userId } } };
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
