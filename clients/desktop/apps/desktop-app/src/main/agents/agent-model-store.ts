import {
  agentContextSnapshot,
  agentResourceContextEnabled,
  assertAgentContext,
  assertAgentContextSnapshot,
} from './resource-lanes';
import type { ResourceContextInput } from '@canopy/execution-engine/lib/resource-context-policy';
import { classifyResourceOwner } from '@canopy/execution-engine/lib/resource-context';
import { createResourceInstallReceiptsStore } from '../lib/resource-install-receipts';
import {
  canopyCloudAccountReadFailures,
  readCanopyCloudAccountWithStatus,
} from '../lib/canopy-cloud-account-store';
import { followSharedAgentReads } from './canopy-server-client';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  type AgentModelDefinition,
  type AgentModelRegistryEntry,
  type DeleteAgentModelRequest,
  type SaveAgentModelRequest,
  type SharedAgentDetail,
} from '@canopy/execution-engine/types/agent-models';
import {
  AGENT_MODELS,
  initAgentModels,
  isBaseModelSelectableForAgent,
  resolveAgentModelDefinition,
  type ChatModel,
} from '@canopy/desktop-shared/types';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  agentBaseModelRequirement,
  isValidSharedAgentModelId,
} from '@canopy/protocol/agents';
import {
  CoreAgentDefinitionsAccessDenialSchema,
  type CoreAgentCheckedContext,
  type CoreAgentDefinitionsAccessGetParams,
  type CoreAgentDefinitionsRemovedProvenance,
} from '@canopy/protocol/canopy-core';
import { isSameWorkspaceContext } from '@canopy/protocol/workspace-context';
import { CanopyClientError } from '@canopy/core-client';
import {
  logMainProcessError,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { markAgentModelsLoaded } from '../lib/preferences-store';
import { isResourceContextRefusal } from '../lib/resource-context-error';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { invalidateAgentCatalogCompatibility } from '../remote-projection/agent-catalog-compatibility';
import { requestDesktopSessionSnapshotInvalidation } from '../services/desktop-session-snapshot-invalidation';
import {
  recordSharedItemInstall,
  recordSharedItemUninstall,
} from '../canopy-cloud/shared-item-subscriptions';
import {
  getDaemonAgentDefinitionsRoute,
  unwrapAgentDefinitionsError,
} from '../canopy-runtime/daemon-agent-definitions-route';
import {
  onElectronDaemonConnectionsDisposed,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  AgentSharingRefusalError,
  getDaemonAgentSharingRoute,
  unwrapAgentSharingError,
} from '../canopy-runtime/daemon-agent-sharing-route';

export function assertBaseModel(baseModel: ChatModel): void {
  const requirement = agentBaseModelRequirement(baseModel);
  if (requirement.kind === 'refused') throw new Error(requirement.message);
  if (
    requirement.kind === 'catalog' &&
    !isBaseModelSelectableForAgent(baseModel)
  ) {
    throw new Error(`Base model "${String(baseModel)}" is not available.`);
  }
}

function unregisterAgentInstalls(
  agent: Pick<
    AgentModelDefinition,
    'id' | 'importedFromRemoteId' | 'publicShareExternalId'
  >,
): void {
  if (agent.importedFromRemoteId !== undefined)
    recordSharedItemUninstall({
      kind: 'agent',
      remoteId: agent.importedFromRemoteId,
      sourceKind: 'shared',
      localId: agent.id,
    });
  if (agent.publicShareExternalId !== undefined)
    recordSharedItemUninstall({
      kind: 'agent',
      remoteId: agent.publicShareExternalId,
      sourceKind: 'public',
      localId: agent.id,
    });
}

function unregisterProvenance(
  provenance: CoreAgentDefinitionsRemovedProvenance | undefined,
): void {
  if (!provenance) return;
  unregisterAgentInstalls(provenance);
}

export function registerPublicAgentImport(agent: AgentModelDefinition): void {
  if (agent.publicShareExternalId === undefined) return;
  recordSharedItemInstall({
    kind: 'agent',
    remoteId: agent.publicShareExternalId,
    sourceKind: 'public',
    contentHash: agent.publicShareContentHash ?? null,
    localId: agent.id,
  });
}

export async function listAgentModels(): Promise<AgentModelDefinition[]> {
  const { allowed } = await readAllowedAgents();
  return allowed.map(({ agent }) => agent);
}

export interface StoredAgentContextCheck {
  readonly recordMissingReceipt?: boolean;
}

export async function getAgentModel(
  id: string,
  projectId?: string,
  check?: StoredAgentContextCheck,
): Promise<AgentModelDefinition | null> {
  if (!isValidSharedAgentModelId(id)) return null;
  return readAllowedAgent({
    id,
    ...(projectId ? { projectId } : {}),
    ...(check?.recordMissingReceipt === false
      ? { recordMissingReceipt: false }
      : {}),
  });
}

export async function saveAgentModel(
  request: SaveAgentModelRequest,
  importedContentHash?: string,
): Promise<AgentModelDefinition> {
  assertBaseModel(request.baseModel);
  const resourceContextEnabled = agentResourceContextEnabled();
  try {
    if (request.id) await readAllowedAgent({ id: request.id });
    const { agent } = await getDaemonAgentDefinitionsRoute().save({
      ...(request.id !== undefined ? { id: request.id } : {}),
      name: request.name,
      ...(request.modelIdSlug !== undefined
        ? { modelIdSlug: request.modelIdSlug }
        : {}),
      baseModel: request.baseModel,
      instructions: request.instructions,
      pluginSelections: normalizePluginSelections(request.pluginSelections),
      ...(importedContentHash !== undefined
        ? { expectedImportedContentHash: importedContentHash }
        : {}),
      resourceContextEnabled,
    });
    return agent;
  } catch (error) {
    unwrapAgentDefinitionsError(error);
  }
}

export async function deleteAgentModel(
  id: string,
  importedShare?: DeleteAgentModelRequest['importedShare'],
  rollbackContentHash?: string,
  assertCanRemove?: () => void,
): Promise<boolean> {
  if (!isValidSharedAgentModelId(id)) return false;
  const resourceContextEnabled = agentResourceContextEnabled();
  try {
    await readAllowedAgent({ id });
    const result = await getDaemonAgentDefinitionsRoute().delete(
      {
        id,
        ...(importedShare !== undefined ? { importedShare } : {}),
        ...(rollbackContentHash !== undefined ? { rollbackContentHash } : {}),
        resourceContextEnabled,
      },
      undefined,
      assertCanRemove,
    );
    if (result.deleted) dropRemovedAgent(id);
    unregisterProvenance(result.removedProvenance);
    return result.deleted;
  } catch (error) {
    unwrapAgentDefinitionsError(error);
  }
}

export async function uninstallPublicAgent(
  agentId: string,
  externalId: string,
  contentHash: string,
  assertCanRemove?: () => void,
): Promise<boolean> {
  const resourceContextEnabled = agentResourceContextEnabled();
  try {
    await readAllowedAgent({ id: agentId });
    const result = await getDaemonAgentDefinitionsRoute().uninstallPublic(
      { agentId, externalId, contentHash, resourceContextEnabled },
      undefined,
      assertCanRemove,
    );
    if (result.deleted) dropRemovedAgent(agentId);
    unregisterProvenance(result.removedProvenance);
    return result.deleted;
  } catch (error) {
    unwrapAgentDefinitionsError(error);
  }
}

export async function listAgentModelsForInstallBackfill(): Promise<
  AgentModelDefinition[]
> {
  try {
    const { agents } = await getDaemonAgentDefinitionsRoute().list({
      resourceContextEnabled: false,
    });
    return agents;
  } catch (error) {
    unwrapAgentDefinitionsError(error);
  }
}

export async function removeOrganizationAgentCopy(
  id: string,
): Promise<boolean> {
  try {
    const result = await getDaemonAgentSharingRoute().removeOrganizationCopy({
      agentId: id,
    });
    if (result.removed) {
      dropRemovedAgent(id);
      unregisterProvenance(result.removedProvenance);
    }
    return result.removed;
  } catch (error) {
    unwrapAgentSharingError(error);
  }
}

let authorizedRegistryContext: string | undefined;

let notedAccount: string | null | undefined;
let accountChanges = 0;

export function noteAgentAccount(): void {
  const accountId = getWorkspaceContextService().accountId();
  if (accountId === notedAccount) return;
  notedAccount = accountId;
  accountChanges += 1;
}

export function agentAnswerOwner(): string {
  if (!agentResourceContextEnabled()) return '';
  const service = getWorkspaceContextService();
  const { revision, context } = service.getState();
  noteAgentAccount();
  return JSON.stringify([
    accountChanges,
    service.accountId(),
    revision,
    context,
  ]);
}

export function agentModelRegistryContextCurrent(): boolean {
  if (!agentResourceContextEnabled()) return true;
  return authorizedRegistryContext === currentAgentContext();
}

function currentAgentContext(): string {
  const service = getWorkspaceContextService();
  const { revision, context } = service.getState();
  return JSON.stringify([service.accountEpoch(), revision, context]);
}

export function withCurrentAgents<
  T extends { readonly agents?: AgentModelRegistryEntry[] },
>(snapshot: T): T {
  if (snapshot.agents === undefined) return snapshot;
  return {
    ...snapshot,
    agents: shownAgents(),
  };
}

let refreshesStarted = 0;
let latestLandedRefresh = 0;
let latestCompleteRefresh = 0;
let latestUnsettledRefresh = 0;

let daemonClosed = false;

const needsRecovery = (): boolean =>
  !daemonClosed && latestUnsettledRefresh > latestCompleteRefresh;

const heldAgents = (): AgentModelRegistryEntry[] =>
  AGENT_MODELS.flatMap((id) => resolveAgentModelDefinition(id) ?? []);

let checkMoments = 0;
const nextMoment = (): number => (checkMoments += 1);

const refusals = new Map<string, number>();

interface AgentCheckBasis {
  readonly remoteId: string | undefined;
  readonly began: number;
}
let heldChecks: ReadonlyMap<string, AgentCheckBasis> = new Map();

const recordedShares = new Map<string, { share: string; recorded: number }>();

const isRefusedSince = (
  id: string,
  { remoteId, began }: AgentCheckBasis,
): boolean => {
  if (remoteId !== undefined && (refusals.get(remoteId) ?? 0) > began)
    return true;
  const known = recordedShares.get(id);
  return (
    known !== undefined &&
    known.share !== remoteId &&
    known.recorded > began &&
    refusals.has(known.share)
  );
};

const removedAgents = new Map<string, number>();

export function dropRemovedAgent(id: string): void {
  removedAgents.set(id, refreshesStarted);
  initAgentModels(heldAgents().filter((agent) => agent.id !== id));
}

function dropRefusedAgents(): boolean {
  const kept = heldAgents().filter(({ id }) => {
    const check = heldChecks.get(id);
    return check === undefined || !isRefusedSince(id, check);
  });
  if (kept.length === AGENT_MODELS.length) return false;
  initAgentModels(kept);
  return true;
}

export function refuseSharedAgent(remoteId: string): boolean {
  refusals.set(remoteId, nextMoment());
  return dropRefusedAgents();
}

followSharedAgentReads((remoteId) => {
  if (!agentResourceContextEnabled()) return (): void => undefined;
  const context = currentAgentContext();
  const failedReads = canopyCloudAccountReadFailures();
  return (error): void => {
    const accountRead = canopyCloudAccountReadFailures() === failedReads;
    if (
      isAgentAccessDenial(error, accountRead) &&
      context === currentAgentContext()
    )
      refuseSharedAgent(remoteId);
  };
});

function isCheckedForNow({
  accountId,
  context,
  revision,
}: CoreAgentCheckedContext): boolean {
  if (!agentResourceContextEnabled()) return true;
  const service = getWorkspaceContextService();
  const state = service.getState();
  return (
    accountId === service.accountId() &&
    revision === state.revision &&
    isSameWorkspaceContext(context, state.context)
  );
}

async function askAgentAccess<
  T extends { readonly checkedFor: CoreAgentCheckedContext },
>(ask: () => Promise<T>): Promise<{ answer: T; snapshot: string }> {
  const enabled = agentResourceContextEnabled();
  const [snapshot] = await Promise.all([
    agentContextSnapshot(),
    enabled
      ? getDaemonAgentSharingRoute()
          .ensureHostBridge()
          .catch(() => undefined)
      : undefined,
  ]);
  try {
    const answer = await ask();
    if (enabled) await assertAgentContextSnapshot(snapshot);
    if (!isCheckedForNow(answer.checkedFor))
      throw new Error('Agent unavailable (context-mismatch)');
    return { answer, snapshot };
  } catch (error) {
    const denial =
      error instanceof CanopyClientError
        ? CoreAgentDefinitionsAccessDenialSchema.safeParse(
            error.payload.details,
          )
        : undefined;
    if (denial?.success && snapshot === currentAgentContext())
      noteAgentDenial(denial.data);
    unwrapAgentAccessError(error);
  }
}

function unwrapAgentAccessError(error: unknown): never {
  if (error instanceof CanopyClientError) unwrapAgentSharingError(error);
  unwrapAgentDefinitionsError(error);
}

function noteAgentDenial({
  remoteId,
  reason,
}: {
  readonly remoteId: string | null;
  readonly reason: string | null;
}): void {
  if (remoteId !== null) refuseSharedAgent(remoteId);
  if (
    reason !== 'context-mismatch' &&
    reason !== 'access-removed' &&
    reason !== 'unknown-provenance' &&
    reason !== 'unsupported-target'
  )
    return;
  void import('../observability')
    .then(({ getObservabilityService }) =>
      getObservabilityService().recordSessionDiagnostic({
        version: 1,
        timestamp: new Date().toISOString(),
        kind: 'resource_context_denied',
        sessionKey: 'resource-context-policy',
        projectId: '',
        worktreeId: '',
        chatId: '',
        providerType: 'unknown',
        reason,
      }),
    )
    .catch(() => undefined);
}

interface AllowedAgents {
  readonly allowed: readonly {
    readonly agent: AgentModelDefinition;
    readonly basis: AgentCheckBasis;
  }[];
  readonly complete: boolean;
  readonly snapshot: string;
}

async function readAllowedAgents(): Promise<AllowedAgents> {
  const began = nextMoment();
  const {
    answer: { allowed, denied, unchecked },
    snapshot,
  } = await askAgentAccess(() =>
    getDaemonAgentDefinitionsRoute().listAllowed(),
  );
  for (const denial of denied) noteAgentDenial(denial);
  return {
    allowed: allowed.map(({ agent, remoteId }) => ({
      agent,
      basis: { remoteId: remoteId ?? undefined, began },
    })),
    complete: unchecked.length === 0,
    snapshot,
  };
}

async function readAllowedAgent(
  params: CoreAgentDefinitionsAccessGetParams,
): Promise<AgentModelDefinition | null> {
  const { answer } = await askAgentAccess(() =>
    getDaemonAgentDefinitionsRoute().getAllowed(params),
  );
  return answer.agent;
}

const shownAgents = (): AgentModelRegistryEntry[] =>
  agentModelRegistryContextCurrent() ? heldAgents() : [];

const offeredNow = (): readonly unknown[] => [
  agentModelRegistryContextCurrent() ? authorizedRegistryContext : undefined,
  shownAgents(),
];

let toldWindows: readonly unknown[] = [undefined, []];

export function noteWindowsTold(): void {
  toldWindows = offeredNow();
}
const owesWindows = (): boolean =>
  !isDeepStrictEqual(toldWindows, offeredNow());

const judgeHeldAgents = (): void => initAgentModels(heldAgents());

async function refreshAgentModelsFromStore(
  reader: AgentModelsReader = {},
): Promise<void> {
  refreshesStarted += 1;
  const refresh = refreshesStarted;
  try {
    const { allowed, complete, snapshot } = await readAllowedAgents();
    if (refresh < latestLandedRefresh) judgeHeldAgents();
    else {
      latestLandedRefresh = refresh;
      for (const [id, before] of removedAgents)
        if (before < refresh) removedAgents.delete(id);
      const listed = allowed.filter(
        ({ agent, basis }) =>
          !isRefusedSince(agent.id, basis) && !removedAgents.has(agent.id),
      );
      initAgentModels(listed.map(({ agent }) => registryEntry(agent)));
      heldChecks = new Map(listed.map(({ agent, basis }) => [agent.id, basis]));
      authorizedRegistryContext = snapshot;
      markAgentModelsLoaded();
      if (complete) latestCompleteRefresh = refresh;
      else latestUnsettledRefresh = Math.max(latestUnsettledRefresh, refresh);
    }
  } catch (error) {
    latestUnsettledRefresh = Math.max(latestUnsettledRefresh, refresh);
    judgeHeldAgents();
    announceOwed(reader);
    throw error;
  }
  if (needsRecovery()) announceOwed(reader);
  else finishAgentModelsRecovery(reader);
}

function registryEntry(agent: AgentModelDefinition): AgentModelRegistryEntry {
  return {
    id: agent.id,
    name: agent.name,
    baseModel: agent.baseModel,
    instructions: agent.instructions,
    pluginSelections: agent.pluginSelections,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    available: false,
  };
}

export async function recordSharedAgentInstall(
  detail: SharedAgentDetail,
  localId: string,
  signal?: AbortSignal,
  checkedFor?: CoreAgentCheckedContext,
): Promise<void> {
  signal?.throwIfAborted();
  if (!agentResourceContextEnabled()) return;
  const snapshot = await agentContextSnapshot();
  if (checkedFor && !isCheckedForNow(checkedFor))
    throw new Error('Agent unavailable (context-mismatch)');
  await assertAgentContext({ owner: detail.owner });
  const account = await readCanopyCloudAccountWithStatus();
  const accountId =
    account.status === 'ok' ? account.entry?.account?.id : undefined;
  if (!accountId || (checkedFor && checkedFor.accountId !== accountId))
    throw new Error('Agent unavailable (access-removed)');
  const owner = classifyResourceOwner(detail.owner, { strict: true });
  if (owner === 'unknown')
    throw new Error('Agent unavailable (unknown-provenance)');
  await assertAgentContextSnapshot(snapshot);
  signal?.throwIfAborted();
  await createResourceInstallReceiptsStore(accountId).record(
    {
      family: 'agents',
      remoteId: detail.id,
      localResourceIds: [localId],
      shareScope: detail.shareScope ?? 'private',
      ownerContext:
        typeof owner === 'object'
          ? { kind: 'organization', organizationId: owner.organizationId }
          : { kind: 'personal' },
      hash: createHash('sha256')
        .update(JSON.stringify(detail.agent))
        .digest('hex'),
      authorizedAt: new Date().toISOString(),
    },
    (): Promise<void> => {
      signal?.throwIfAborted();
      if (snapshot !== currentAgentContext())
        throw new Error('Agent unavailable (context-mismatch)');
      return Promise.resolve();
    },
  );
  recordedShares.set(localId, { share: detail.id, recorded: nextMoment() });
  dropRefusedAgents();
  await assertAgentContextSnapshot(snapshot);
}

function isAgentAccessDenial(error: unknown, accountRead: boolean): boolean {
  if (isCloudRefusal(error)) return true;
  if (!accountRead) return false;
  return error instanceof AgentSharingRefusalError
    ? getWorkspaceContextService().accountId() === null
    : isResourceContextRefusal(error);
}

const isCloudRefusal = (error: unknown): boolean =>
  error instanceof AgentSharingRefusalError &&
  error.refusal !== 'unauthenticated';

export async function assertAgentShareOrigin(
  localId: string,
  destinationOwner: unknown,
): Promise<void> {
  if (!agentResourceContextEnabled()) return;
  const account = await readCanopyCloudAccountWithStatus();
  const accountId =
    account.status === 'ok' ? account.entry?.account?.id : undefined;
  const binding = await createResourceInstallReceiptsStore(
    accountId ?? 'signed-out',
  ).findLocal('agents', localId);
  if (binding?.receipt.ownerContext.kind !== 'organization') return;
  const resource: ResourceContextInput['resource'] = {
    owner: { type: 'system' },
    provenance: binding.receipt,
  };
  await assertAgentDestination(resource, destinationOwner);
}

export async function assertAgentOwnerDestination(
  sourceOwner: unknown,
  destinationOwner: unknown,
): Promise<void> {
  if (typeof classifyResourceOwner(sourceOwner, { strict: true }) !== 'object')
    return;
  await assertAgentDestination({ owner: sourceOwner }, destinationOwner);
}

async function assertAgentDestination(
  resource: ResourceContextInput['resource'],
  destinationOwner: unknown,
): Promise<void> {
  const owner = classifyResourceOwner(destinationOwner, { strict: true });
  const { getResourceContextPolicyService } =
    await import('../services/resource-context-policy-service');
  const decision = await getResourceContextPolicyService().decide({
    resource,
    invocation: {
      mode: 'foreground',
      context: getWorkspaceContextService().getState().context,
    },
    target: {
      workspaceOwner:
        typeof owner === 'object'
          ? { kind: 'organization', organizationId: owner.organizationId }
          : { kind: 'personal' },
    },
  });
  if (!decision.allow)
    throw new Error(`Agent unavailable (${decision.reason})`);
}

const RECOVERY_DELAYS_MS: readonly number[] = [
  2_000, 5_000, 15_000, 30_000, 60_000,
];

interface AgentModelsRecovery {
  readonly onRecovered: Set<RegistryListener>;
  reading(): boolean;
  resume(): void;
  stop(): void;
}
let recovery: AgentModelsRecovery | undefined;
let followingClose = false;

function followDaemonClose(): void {
  if (followingClose) return;
  followingClose = true;
  onElectronDaemonConnectionsDisposed(() => {
    daemonClosed = true;
    if (recovery !== undefined) endAgentModelsRecovery(recovery);
  });
}

type RegistryListener = () => void;

interface AgentModelsReader {
  readonly background?: boolean;
  readonly publishes?: readonly RegistryListener[];
}

function runRegistryListener(listener: RegistryListener): void {
  try {
    listener();
  } catch (error) {
    logMainProcessWarn('[agents] an Agent model update was not announced', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function announceRecovery(
  { onRecovered }: AgentModelsRecovery,
  { publishes = [] }: AgentModelsReader,
): void {
  noteWindowsTold();
  invalidateAgentCatalogCompatibility();
  requestDesktopSessionSnapshotInvalidation('model-registry.updated');
  for (const listener of Array.from(onRecovered))
    if (!publishes.includes(listener)) runRegistryListener(listener);
}

function announceOwed(reader: AgentModelsReader): void {
  if (recovery !== undefined && owesWindows())
    announceRecovery(recovery, reader);
}

function endAgentModelsRecovery(ended: AgentModelsRecovery): void {
  recovery = undefined;
  ended.stop();
}

let announcedUnsettledRefresh = 0;

function finishAgentModelsRecovery(reader: AgentModelsReader): void {
  const current = recovery;
  if (current === undefined) return;
  if (reader.background || !current.reading()) endAgentModelsRecovery(current);
  else current.resume();
  const outageOver = latestUnsettledRefresh > announcedUnsettledRefresh;
  announcedUnsettledRefresh = latestUnsettledRefresh;
  if (outageOver || owesWindows()) announceRecovery(current, reader);
}

function startAgentModelsRecovery(
  onRecovered: readonly RegistryListener[],
  delaysMs: readonly number[],
): void {
  if (recovery !== undefined) {
    for (const listener of onRecovered) recovery.onRecovered.add(listener);
    recovery.resume();
    return;
  }
  let attempt = 0;
  let reading = false;
  let leaseReturned = false;
  let nextRead: ReturnType<typeof setTimeout> | undefined;
  const readAgain = (): void => {
    clearTimeout(nextRead);
    nextRead = undefined;
    reading = true;
    leaseReturned = false;
    void refreshAgentModelsFromStore({ background: true })
      .then(
        () => undefined,
        (error: unknown) => error,
      )
      .then((error: unknown) => {
        reading = false;
        if (recovery !== current) return;
        if (!needsRecovery()) return endAgentModelsRecovery(current);
        if (!scheduleRead())
          logMainProcessError(
            'Agent models are still unavailable:',
            error ?? new Error('Shared Agent access could not be checked.'),
          );
      });
  };
  const scheduleRead = (): boolean => {
    const delayMs = delaysMs[attempt];
    if (delayMs === undefined) return false;
    attempt += 1;
    clearTimeout(nextRead);
    const timer = setTimeout(readAgain, delayMs);
    timer.unref?.();
    nextRead = timer;
    return true;
  };
  const stopLeases = onElectronDaemonLeaseActive(() => {
    if (leaseReturned) return;
    leaseReturned = true;
    attempt = 0;
    if (!reading) scheduleRead();
  });
  const current: AgentModelsRecovery = {
    onRecovered: new Set(onRecovered),
    reading: () => reading,
    resume: (): void => {
      attempt = 0;
      if (nextRead === undefined && !reading) scheduleRead();
    },
    stop: (): void => {
      clearTimeout(nextRead);
      stopLeases();
    },
  };
  recovery = current;
  scheduleRead();
}

export type AgentModelsRefresh =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: Error };

export async function refreshAgentModelsOrRecover(
  onRecovered: RegistryListener | readonly RegistryListener[],
  delaysMs: readonly number[] = RECOVERY_DELAYS_MS,
  {
    failure = 'Agent models could not be refreshed; retrying in the background:',
    publishes = false,
  }: { readonly failure?: string; readonly publishes?: boolean } = {},
): Promise<AgentModelsRefresh> {
  followDaemonClose();
  const listeners = [onRecovered].flat();
  const reader = { publishes: publishes ? listeners : [] };
  let outcome: AgentModelsRefresh = { ok: true };
  try {
    await refreshAgentModelsFromStore(reader);
  } catch (thrown) {
    const error = thrown instanceof Error ? thrown : new Error(String(thrown));
    outcome = { ok: false, error };
    if (recovery === undefined && needsRecovery())
      logMainProcessError(failure, error);
  }
  if (needsRecovery()) startAgentModelsRecovery(listeners, delaysMs);
  announceOwed(reader);
  if (publishes) noteWindowsTold();
  return outcome;
}

let publishing: Promise<void> | undefined;

export function refreshAgentModelsAndPublish(
  publish: () => void,
): Promise<void> {
  publishing ??= refreshAgentModelsOrRecover(publish, undefined, {
    publishes: true,
  }).then(() => {
    publishing = undefined;
    runRegistryListener(publish);
  });
  return publishing;
}

export async function refreshAgentModelsAtStartup(
  onRecovered: () => void,
  delaysMs: readonly number[] = RECOVERY_DELAYS_MS,
): Promise<void> {
  await refreshAgentModelsOrRecover(onRecovered, delaysMs, {
    failure:
      'Agent models are unavailable at startup; retrying in the background:',
    publishes: true,
  });
}
