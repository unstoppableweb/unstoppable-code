import { requestDesktopSessionSnapshotInvalidation } from '../services/desktop-session-snapshot-invalidation';
import { peekCopilotRuntimeAvailability } from '../copilot/runtime-availability';
import { peekCursorRuntimeAvailability } from '../cursor/runtime-availability';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  peekAntigravityDiscovery,
  peekAntigravitySignIn,
} from '../antigravity/account';
import { agentModelRegistryContextCurrent } from '../lib/agent-models';
import {
  AGENT_MODELS,
  CLAUDE_MODELS,
  getConfiguredGatewayId,
  getConfiguredCursorModelId,
  getCursorModelEntries,
  getCopilotModelEntries,
  getAntigravityModelEntries,
  getOpenCodeModelEntries,
  hasDiscoveredAccountModelCatalog,
  initCursorModels,
  CODEX_MODELS,
  getAiGatewayModelEntries,
  getConfiguredSupportedThinkingLevels,
  getCurrentModelHarnessCatalog,
  getModelAliases,
  getModelBillingMetadata,
  getListedModelContextWindow,
  getModelContextWindow,
  getModelDescription,
  getModelDisplayName,
  getModelGatewayConfig,
  getModelShowMoreOnly,
  getGatewayModelEntries,
  getModelHarnessAssignmentSnapshot,
  initModelHarnessAssignments,
  isOllamaModel,
  ModelHarnessPolicyError,
  resolveAgentModelDefinition,
  type ModelHarness,
  type ClaudeModelEntry,
  type CodexModelEntry,
  type ModelRegistrySnapshot,
  type OllamaModelEntry,
} from '@canopy/desktop-shared/types';
import { getModelFamilyMetadata } from '@canopy/desktop-shared/model-config';
import type {
  CoreModelHarnessAssignmentsReadyState,
  CoreModelHarnessCatalogFacts,
} from '@canopy/protocol/canopy-core';
import { onElectronDaemonLeaseActive } from '../canopy-runtime/electron-daemon-access';
import {
  changeModelHarnessAssignmentOnDaemon,
  isModelHarnessCatalogPending,
  ModelHarnessOverridesDaemonUnavailableError,
  ModelHarnessOverridesUnconfirmedError,
  publishModelHarnessCatalogOnDaemon,
} from './daemon-model-harness-assignments-route';
import {
  markModelHarnessAssignmentsRead,
  markModelHarnessAssignmentsUnread,
  noteModelHarnessAssignmentsReadFailed,
  resetModelHarnessReadStateForTests,
  setModelHarnessAssignmentsReader,
} from './model-harness-read-state';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { AgentModelRegistryEntry } from '@canopy/execution-engine/types/agent-models';
import { getOllamaService } from '../ollama';
import { isOpenCodeGatewayRouteSupported } from '@canopy/desktop-shared/lib/opencode-gateway-models';
import { peekOpenCodeRuntimeAvailability } from '../opencode/runtime-availability';
import { getAiGatewayCatalogStatus } from '../ai-gateway-models/status';

type ModelRegistryBroadcastHandler = (snapshot: ModelRegistrySnapshot) => void;

let broadcastHandler: ModelRegistryBroadcastHandler | undefined;
let assignmentRevision = 0;
let assignmentInitialization: Promise<void> | undefined;
let assignmentReadFailed = false;
let assignmentsRead = false;
let lastAssignmentReadStartedAt: number | undefined;
let assignmentChangeEpoch = 0;
let broadcastingAssignmentRead = false;
const ASSIGNMENT_READ_RETRY_FIRST_MS = 5_000;
const ASSIGNMENT_READ_RETRY_MAX_MS = 60_000;
let assignmentReadRetryFirstMs = ASSIGNMENT_READ_RETRY_FIRST_MS;
let assignmentReadRetryDelayMs = ASSIGNMENT_READ_RETRY_FIRST_MS;
let assignmentReadRetryTimer: ReturnType<typeof setTimeout> | undefined;
let assignmentReadRequestMinMs = ASSIGNMENT_READ_RETRY_FIRST_MS;
let assignmentMutationQueue: Promise<void> = Promise.resolve();

const hostInstanceId = randomUUID();
let catalogEpoch = 0;
let publishedCatalog: string | undefined;
let ollamaModelsWithSavedHarness: string[] = [];
let appliedEpoch = 0;
let catalogSync: Promise<void> | undefined;
let stopFollowingAssignments: (() => void) | undefined;

function getHostModelHarnessCatalog(): ReturnType<
  typeof getCurrentModelHarnessCatalog
> {
  return {
    ...getCurrentModelHarnessCatalog(),
    openCodeGatewayModels:
      peekOpenCodeRuntimeAvailability() === true
        ? getGatewayModelEntries()
            .filter(isOpenCodeGatewayRouteSupported)
            .map((entry) => entry.modelId)
        : [],
  };
}

function hostCatalogFacts(): CoreModelHarnessCatalogFacts {
  const catalog = getHostModelHarnessCatalog();
  return {
    ...(catalog as CoreModelHarnessCatalogFacts),
    aiGatewayModels: catalog.aiGatewayModels.map(
      ({ id, recommendedHarness }) => ({ id, recommendedHarness }),
    ),
    ollamaModels: [
      ...(catalog.ollamaModels.length > 0
        ? catalog.ollamaModels
        : ollamaModelsWithSavedHarness),
    ],
  };
}

async function publishCatalog(): Promise<CoreModelHarnessAssignmentsReadyState> {
  const catalog = hostCatalogFacts();
  publishedCatalog = JSON.stringify(catalog);
  catalogEpoch += 1;
  const result = await publishModelHarnessCatalogOnDaemon({
    hostInstanceId,
    epoch: catalogEpoch,
    revisionFloor: assignmentRevision,
    catalog,
  });
  ollamaModelsWithSavedHarness = Object.keys(result.overrides)
    .filter(isOllamaModel)
    .sort();
  return result;
}

function applyDaemonResult(
  result: CoreModelHarnessAssignmentsReadyState,
): boolean {
  const previous = getModelHarnessAssignmentSnapshot();
  if (
    result.hostInstanceId !== hostInstanceId ||
    result.epoch < appliedEpoch ||
    (result.epoch === appliedEpoch &&
      result.snapshot.revision < previous.revision)
  )
    return false;
  const changed =
    !assignmentsRead || !assignmentsEqual(previous, result.snapshot);
  appliedEpoch = result.epoch;
  assignmentsRead = true;
  assignmentRevision = Math.max(assignmentRevision, result.snapshot.revision);
  initModelHarnessAssignments(result.snapshot);
  markModelHarnessAssignmentsRead();
  return changed;
}

function syncModelHarnessAssignments(force = false): Promise<void> {
  if (catalogSync) return catalogSync;
  if (!force && JSON.stringify(hostCatalogFacts()) === publishedCatalog)
    return Promise.resolve();
  const sync = publishCatalog().then(
    (result) => {
      if (applyDaemonResult(result)) broadcastModelRegistryUpdated();
    },
    (error: unknown) => {
      logMainProcessWarn('Model catalog publish to the daemon failed', {
        error: error instanceof Error ? error.name : 'unknown',
      });
      forgetAssignmentsRead();
    },
  );
  catalogSync = sync.finally(() => {
    catalogSync = undefined;
    if (assignmentsRead) void syncModelHarnessAssignments();
  });
  return catalogSync;
}

function followAssignments(): void {
  stopFollowingAssignments ??= onElectronDaemonLeaseActive(() => {
    void assignmentInitialization?.then(
      retryFailedAssignmentsRead,
      retryFailedAssignmentsRead,
    );
    if (assignmentReadFailed) retryFailedAssignmentsRead();
    else if (assignmentsRead) void syncModelHarnessAssignments(true);
  });
}

function isPersistentReadFailure(error: unknown): boolean {
  return (
    !(error instanceof ModelHarnessOverridesDaemonUnavailableError) ||
    error.persistent
  );
}

function assignmentsEqual(
  left: ModelRegistrySnapshot['harnessAssignments'],
  right: ModelRegistrySnapshot['harnessAssignments'],
): boolean {
  return (
    JSON.stringify(left?.assignments ?? []) ===
    JSON.stringify(right?.assignments ?? [])
  );
}

export function refreshModelHarnessAssignments(): ReturnType<
  typeof getModelHarnessAssignmentSnapshot
> {
  if (assignmentsRead) void syncModelHarnessAssignments();
  return getModelHarnessAssignmentSnapshot();
}

export async function initializeModelHarnessRegistry(): Promise<void> {
  if (!assignmentsRead) markModelHarnessAssignmentsUnread();
  setModelHarnessAssignmentsReader(requestAssignmentsRead);
  followAssignments();
  try {
    await ensureAssignmentsRead();
  } catch (error) {
    logMainProcessWarn('Model harness overrides could not be read at startup', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}

function ensureAssignmentsRead(): Promise<void> {
  if (assignmentInitialization) return assignmentInitialization;
  lastAssignmentReadStartedAt = Date.now();
  const attempt: Promise<void> = readSavedAssignments().then(
    (changed) => {
      if (assignmentInitialization !== attempt) return;
      const hadFailed = assignmentReadFailed;
      clearTimeout(assignmentReadRetryTimer);
      assignmentReadRetryTimer = undefined;
      assignmentReadRetryDelayMs = assignmentReadRetryFirstMs;
      assignmentReadFailed = false;
      if (!changed && !hadFailed) return;
      broadcastingAssignmentRead = true;
      try {
        broadcastModelRegistryUpdated();
      } catch (error) {
        logMainProcessWarn('Model registry update after harness read failed', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      } finally {
        broadcastingAssignmentRead = false;
      }
    },
    (error: unknown) => {
      if (assignmentInitialization !== attempt) throw error;
      assignmentReadFailed = true;
      assignmentInitialization = undefined;
      noteModelHarnessAssignmentsReadFailed(isPersistentReadFailure(error));
      scheduleAssignmentReadRetry();
      throw error;
    },
  );
  assignmentInitialization = attempt;
  return attempt;
}

function forgetAssignmentsRead(): void {
  assignmentChangeEpoch += 1;
  assignmentInitialization = undefined;
  assignmentReadFailed = true;
  scheduleAssignmentReadRetry();
}

function scheduleAssignmentReadRetry(): void {
  if (assignmentReadRetryTimer !== undefined) return;
  const delay = assignmentReadRetryDelayMs;
  assignmentReadRetryDelayMs = Math.min(
    delay * 2,
    ASSIGNMENT_READ_RETRY_MAX_MS,
  );
  assignmentReadRetryTimer = setTimeout(() => {
    assignmentReadRetryTimer = undefined;
    retryFailedAssignmentsRead();
  }, delay);
  assignmentReadRetryTimer.unref();
}

function retryFailedAssignmentsRead(): void {
  if (
    !assignmentReadFailed ||
    assignmentInitialization ||
    broadcastingAssignmentRead
  )
    return;
  void ensureAssignmentsRead().catch(() => undefined);
}

function requestAssignmentsRead(): void {
  if (
    lastAssignmentReadStartedAt !== undefined &&
    Date.now() - lastAssignmentReadStartedAt < assignmentReadRequestMinMs
  )
    return;
  retryFailedAssignmentsRead();
}

function readSavedAssignments(): Promise<boolean> {
  return (async (): Promise<boolean> => {
    const epoch = assignmentChangeEpoch;
    const sentCatalog = JSON.stringify(hostCatalogFacts());
    let result = await publishCatalog();
    if (Object.values(result.overrides).includes('opencode')) {
      const { isOpenCodeRuntimeAvailable } =
        await import('../opencode/runtime-availability');
      await isOpenCodeRuntimeAvailable();
    }
    if (JSON.stringify(hostCatalogFacts()) !== sentCatalog)
      result = await publishCatalog();
    const { overrides } = result;
    if (epoch !== assignmentChangeEpoch) return false;
    const changed = applyDaemonResult(result);
    followAssignments();
    refreshModelHarnessAssignments();
    if (Object.values(overrides).includes('cursor')) {
      const discovery = (async (): Promise<void> => {
        try {
          const { listCursorModels } = await import('../cursor/models');
          initCursorModels(await listCursorModels());
        } catch {
          initCursorModels([]);
        }
        await syncModelHarnessAssignments();
        broadcastModelRegistryUpdated();
      })();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          discovery,
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, 2_000);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    }
    return changed;
  })();
}

function applyAssignmentMutation(input: {
  modelId: string;
  harness?: ModelHarness;
  reset: boolean;
}): Promise<ReturnType<typeof getModelHarnessAssignmentSnapshot>> {
  const run = (): Promise<
    ReturnType<typeof getModelHarnessAssignmentSnapshot>
  > => runAssignmentMutation(input);
  const result = assignmentMutationQueue.then(run, run);
  assignmentMutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function changeOnDaemon(input: {
  modelId: string;
  harness?: ModelHarness;
  reset: boolean;
}): Promise<CoreModelHarnessAssignmentsReadyState> {
  try {
    return await changeModelHarnessAssignmentOnDaemon(input);
  } catch (error) {
    if (!isModelHarnessCatalogPending(error)) throw error;
  }
  applyDaemonResult(await publishCatalog());
  return changeModelHarnessAssignmentOnDaemon(input);
}

async function runAssignmentMutation(input: {
  modelId: string;
  harness?: ModelHarness;
  reset: boolean;
}): Promise<ReturnType<typeof getModelHarnessAssignmentSnapshot>> {
  await ensureAssignmentsRead();
  let result: CoreModelHarnessAssignmentsReadyState;
  try {
    result = await changeOnDaemon(input);
  } catch (error) {
    if (error instanceof ModelHarnessOverridesUnconfirmedError)
      forgetAssignmentsRead();
    throw error;
  }
  assignmentChangeEpoch += 1;
  applyDaemonResult(result);
  followAssignments();
  return getModelHarnessAssignmentSnapshot();
}

export const modelHarnessAssignmentController = {
  async load(): Promise<ReturnType<typeof getModelHarnessAssignmentSnapshot>> {
    await ensureAssignmentsRead();
    if (!assignmentsRead)
      throw new ModelHarnessOverridesDaemonUnavailableError(
        'core.model.catalog.hostFacts.publish',
      );
    return refreshModelHarnessAssignments();
  },
  async set(input: {
    modelId: string;
    harness: 'claude' | 'codex' | 'cursor' | 'opencode';
  }): Promise<ReturnType<typeof getModelHarnessAssignmentSnapshot>> {
    if (input.harness === 'opencode') {
      const { isOpenCodeRuntimeAvailable } =
        await import('../opencode/runtime-availability');
      if (!(await isOpenCodeRuntimeAvailable())) {
        throw new ModelHarnessPolicyError(
          'INVALID_HARNESS',
          'OpenCode is unavailable for this model',
        );
      }
    }
    if (input.harness === 'cursor') {
      const { cursorConnectionStatus } =
        await import('../cursor/runtime-status');
      const status = await cursorConnectionStatus();
      if (!status.enabled || !status.supported || !status.installed) {
        throw new ModelHarnessPolicyError(
          'INVALID_HARNESS',
          'Cursor is unavailable for this model',
        );
      }
      const { getModelGatewayRequirementForOwner } =
        await import('../lib/model-gateway-state');
      const { resolveNavigationWorkOwner } =
        await import('../agents/work-owner');
      const owner = await resolveNavigationWorkOwner();
      if (
        (
          await getModelGatewayRequirementForOwner(
            owner,
            'modelHarnessAssignment.set',
          )
        ).kind !== 'unrestricted'
      ) {
        throw new ModelHarnessPolicyError(
          'INVALID_HARNESS',
          'Your organization requires model traffic to use its configured gateway.',
        );
      }
    }
    return applyAssignmentMutation({
      modelId: input.modelId,
      harness: input.harness,
      reset: false,
    });
  },
  reset(input: {
    modelId: string;
  }): Promise<ReturnType<typeof getModelHarnessAssignmentSnapshot>> {
    return applyAssignmentMutation({ modelId: input.modelId, reset: true });
  },
};

export function setModelHarnessReadRetryDelayForTests(
  firstMs: number | undefined,
): void {
  assignmentReadRetryFirstMs = firstMs ?? ASSIGNMENT_READ_RETRY_FIRST_MS;
  assignmentReadRetryDelayMs = assignmentReadRetryFirstMs;
}

export function setModelHarnessReadRequestIntervalForTests(
  intervalMs: number | undefined,
): void {
  assignmentReadRequestMinMs = intervalMs ?? ASSIGNMENT_READ_RETRY_FIRST_MS;
}

export function resetModelHarnessRegistryForTests(): void {
  stopFollowingAssignments?.();
  stopFollowingAssignments = undefined;
  publishedCatalog = undefined;
  ollamaModelsWithSavedHarness = [];
  appliedEpoch = 0;
  catalogSync = undefined;
  assignmentInitialization = undefined;
  assignmentReadFailed = false;
  assignmentsRead = false;
  lastAssignmentReadStartedAt = undefined;
  assignmentChangeEpoch = 0;
  clearTimeout(assignmentReadRetryTimer);
  assignmentReadRetryTimer = undefined;
  assignmentReadRetryDelayMs = assignmentReadRetryFirstMs;
  assignmentMutationQueue = Promise.resolve();
  assignmentRevision = 0;
  initModelHarnessAssignments({ revision: 0, assignments: [] });
  resetModelHarnessReadStateForTests();
}

function buildSnapshotFromOllamaModels(
  ollamaModels: OllamaModelEntry[],
): ModelRegistrySnapshot {
  const claudeEntries: ClaudeModelEntry[] = CLAUDE_MODELS.map(
    (id): ClaudeModelEntry => {
      const contextWindow = getModelContextWindow(id);
      const description = getModelDescription(id);
      const supportedThinkingLevels = getConfiguredSupportedThinkingLevels(id);
      const gateway = getModelGatewayConfig(id);
      const showMoreOnly = getModelShowMoreOnly(id);
      const familyMetadata = getModelFamilyMetadata(id);
      return {
        id,
        label: getModelDisplayName(id),
        gatewayId: getConfiguredGatewayId(id),
        cursorModelId: getConfiguredCursorModelId(id),
        ...(familyMetadata ?? {}),
        ...(description ? { description } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(supportedThinkingLevels ? { supportedThinkingLevels } : {}),
        ...(showMoreOnly ? { showMoreOnly: true } : {}),
        ...(gateway ? { gateway } : {}),
        ...(getModelBillingMetadata(id) ?? {}),
      };
    },
  );
  const codexEntries: CodexModelEntry[] = CODEX_MODELS.map(
    (id): CodexModelEntry => {
      const contextWindow = getListedModelContextWindow(id);
      const description = getModelDescription(id);
      const supportedThinkingLevels = getConfiguredSupportedThinkingLevels(id);
      const gateway = getModelGatewayConfig(id);
      const showMoreOnly = getModelShowMoreOnly(id);
      const familyMetadata = getModelFamilyMetadata(id);
      return {
        id,
        label: getModelDisplayName(id),
        gatewayId: getConfiguredGatewayId(id),
        cursorModelId: getConfiguredCursorModelId(id),
        ...(familyMetadata ?? {}),
        ...(description ? { description } : {}),
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(supportedThinkingLevels ? { supportedThinkingLevels } : {}),
        ...(showMoreOnly ? { showMoreOnly: true } : {}),
        ...(gateway ? { gateway } : {}),
        ...(getModelBillingMetadata(id) ?? {}),
      };
    },
  );
  const agents: AgentModelRegistryEntry[] = (
    agentModelRegistryContextCurrent() ? AGENT_MODELS : []
  ).flatMap((id) => {
    const entry = resolveAgentModelDefinition(id);
    return entry ? [entry] : [];
  });
  const gatewayRoutes = getGatewayModelEntries();
  const aiGatewayModels = getAiGatewayModelEntries();

  refreshModelHarnessAssignments();
  retryFailedAssignmentsRead();
  const aiGatewayCatalogStatus = getAiGatewayCatalogStatus();

  return {
    ...(hasDiscoveredAccountModelCatalog('cursor') && {
      cursor: getCursorModelEntries(),
    }),
    ...(hasDiscoveredAccountModelCatalog('copilot') && {
      copilot: getCopilotModelEntries(),
    }),
    ...(hasDiscoveredAccountModelCatalog('opencode') && {
      opencode: getOpenCodeModelEntries(),
    }),
    antigravity: getAntigravityModelEntries(),
    antigravitySignIn: peekAntigravitySignIn(),
    antigravityDiscovery: peekAntigravityDiscovery(),
    claude: claudeEntries,
    codex: codexEntries,
    ollama: ollamaModels,
    agents,
    aliases: getModelAliases(),
    aiGatewayModels,
    gatewayRoutes,
    ...(assignmentsRead && {
      harnessAssignments: refreshModelHarnessAssignments(),
    }),
    ...(aiGatewayCatalogStatus ? { aiGatewayCatalogStatus } : {}),
  };
}

export function setModelRegistryBroadcastHandler(
  handler: ModelRegistryBroadcastHandler | undefined,
): void {
  broadcastHandler = handler;
}

export function buildModelRegistrySnapshot(): ModelRegistrySnapshot {
  return buildSnapshotFromOllamaModels(getOllamaService().getCachedModels());
}

export function getSynchronousModelRegistrySnapshot(): ModelRegistrySnapshot {
  return buildModelRegistrySnapshot();
}

let lastStaleKey: unknown;

export function broadcastModelRegistryUpdated(): void {
  const snapshot = buildModelRegistrySnapshot();
  const staleKey = {
    snapshot,
    cursor: peekCursorRuntimeAvailability(),
    copilot: peekCopilotRuntimeAvailability(),
    opencode: peekOpenCodeRuntimeAvailability(),
  };
  if (!isDeepStrictEqual(staleKey, lastStaleKey)) {
    lastStaleKey = staleKey;
    requestDesktopSessionSnapshotInvalidation('model-registry.updated');
  }
  broadcastHandler?.(snapshot);
}
