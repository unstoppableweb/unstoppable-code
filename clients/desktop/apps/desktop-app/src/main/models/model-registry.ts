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
let cachedSnapshot: ModelRegistrySnapshot = {
  claude: [],
  codex: [],
  ollama: [],
  agents: [],
  aliases: {},
};
let assignmentRevision = 0;
/**
 * The first daemon read that succeeded, or the read in flight. The daemon is
 * the overrides file's one writer and one reader (CAN-9905, CAN-4706): it
 * runs the assignment policy over main's published catalog (CAN-5092), and
 * main takes its snapshot with every read and change. Main never reads the
 * file itself (q-69). A read that fails is forgotten, so the next load,
 * change or retry reads again; one that succeeded is kept.
 */
let assignmentInitialization: Promise<void> | undefined;
/** Whether no daemon read succeeded since the last failure. */
let assignmentReadFailed = false;
/**
 * Whether main has the daemon's saved overrides. Until then the registry
 * snapshot leaves the assignments out, so no window takes the defaults as
 * the saved assignments, and a fresh AI Gateway or Ollama pin is refused
 * (models/fresh-pin-harness).
 */
let assignmentsRead = false;
/** When the last read started: a requested read waits a backoff step. */
let lastAssignmentReadStartedAt: number | undefined;
/**
 * A confirmed or unconfirmed write invalidates any earlier read's copy.
 */
let assignmentChangeEpoch = 0;
/** Set while a read's own registry update builds its snapshot. */
let broadcastingAssignmentRead = false;
/**
 * After a failed read main reads through the daemon again on its own,
 * backing off, until the daemon answers (CAN-9909).
 */
const ASSIGNMENT_READ_RETRY_FIRST_MS = 5_000;
const ASSIGNMENT_READ_RETRY_MAX_MS = 60_000;
let assignmentReadRetryFirstMs = ASSIGNMENT_READ_RETRY_FIRST_MS;
let assignmentReadRetryDelayMs = ASSIGNMENT_READ_RETRY_FIRST_MS;
let assignmentReadRetryTimer: ReturnType<typeof setTimeout> | undefined;
/** A requested read waits this long after any read started: the first step. */
let assignmentReadRequestMinMs = ASSIGNMENT_READ_RETRY_FIRST_MS;
/**
 * Main's changes run one at a time, as the in-process store queued them, so
 * a change that finishes later never puts back overrides an earlier change
 * already replaced (two windows, or a paired Remote Control session).
 */
let assignmentMutationQueue: Promise<void> = Promise.resolve();

/**
 * Main's live catalog on the daemon (CAN-5092): one host instance per main
 * process, its publish epoch, the catalog last sent, the daemon result main
 * applied last, the publish in flight and the reconnect listener.
 */
const hostInstanceId = randomUUID();
let catalogEpoch = 0;
let publishedCatalog: string | undefined;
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

/** The catalog facts the policy reads, as they go on the wire. */
function hostCatalogFacts(): CoreModelHarnessCatalogFacts {
  const catalog = getHostModelHarnessCatalog();
  return {
    ...(catalog as CoreModelHarnessCatalogFacts),
    aiGatewayModels: catalog.aiGatewayModels.map(
      ({ id, recommendedHarness }) => ({ id, recommendedHarness }),
    ),
  };
}

/** Sends main's catalog; the daemon answers the snapshot over it. */
function publishCatalog(): Promise<CoreModelHarnessAssignmentsReadyState> {
  const catalog = hostCatalogFacts();
  // Recorded when sent: a failed publish is retried by the read retry or the
  // follower, never by every registry update.
  publishedCatalog = JSON.stringify(catalog);
  catalogEpoch += 1;
  return publishModelHarnessCatalogOnDaemon({
    hostInstanceId,
    epoch: catalogEpoch,
    revisionFloor: assignmentRevision,
    catalog,
  });
}

/**
 * Takes a daemon snapshot unless main already applied a newer one: from a
 * later publish, or a later revision of the same one. Returns whether the
 * assignments windows hold may have changed.
 */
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
  // After the snapshot is in place, so a pin admitted now sees it.
  markModelHarnessAssignmentsRead();
  return changed;
}

/**
 * Publishes a catalog that changed since the last publish (or `force`, after
 * the daemon lost it) and applies the answer. A failure reads again later.
 */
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
    // A catalog that changed while the publish ran is sent next.
    if (assignmentsRead) void syncModelHarnessAssignments();
  });
  return catalogSync;
}

/**
 * Every reconnect publishes main's catalog again, since a daemon that
 * restarted has none until main publishes it. After a failed read it reads
 * through the daemon at once instead of waiting out the retry backoff.
 */
function followAssignments(): void {
  stopFollowingAssignments ??= onElectronDaemonLeaseActive(() => {
    // A read that started before this lease may still fail: read again once
    // it settles. One that succeeded leaves nothing to retry.
    void assignmentInitialization?.then(
      retryFailedAssignmentsRead,
      retryFailedAssignmentsRead,
    );
    if (assignmentReadFailed) retryFailedAssignmentsRead();
    else if (assignmentsRead) void syncModelHarnessAssignments(true);
  });
}

/**
 * Whether a failed read will keep failing until the daemon changes: it is
 * latched, too old to offer the read, serves another data folder, or
 * answered an error. The daemon owns any fallback (q-73).
 */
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

/**
 * The assignments main's readers see. The daemon computes them (CAN-5092):
 * main only publishes a catalog that changed.
 */
export function refreshModelHarnessAssignments(): ReturnType<
  typeof getModelHarnessAssignmentSnapshot
> {
  if (assignmentsRead) void syncModelHarnessAssignments();
  return getModelHarnessAssignmentSnapshot();
}

/**
 * Main's startup step, after all source catalogs are initialized. Startup
 * never fails on it and never waits past the read's deadline. While the
 * daemon cannot answer, main has no saved assignments (CAN-4706, q-69): a
 * fresh AI Gateway or Ollama pin is refused, and main reads through the
 * daemon again on its own, on reconnect, on its backoff, on a requested
 * read, and on the next load or change.
 */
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

/**
 * Reads the saved overrides through the daemon; throws while it cannot
 * answer, and the next load, change or retry reads again.
 */
function ensureAssignmentsRead(): Promise<void> {
  if (assignmentInitialization) return assignmentInitialization;
  lastAssignmentReadStartedAt = Date.now();
  const attempt: Promise<void> = readSavedAssignments().then(
    (changed) => {
      // An unconfirmed write can forget this read during discovery. Only
      // the current attempt may settle recovery or cancel its retry.
      if (assignmentInitialization !== attempt) return;
      const hadFailed = assignmentReadFailed;
      clearTimeout(assignmentReadRetryTimer);
      assignmentReadRetryTimer = undefined;
      assignmentReadRetryDelayMs = assignmentReadRetryFirstMs;
      assignmentReadFailed = false;
      // Windows may hold no or older assignments from before this read. Only
      // a changed copy, or the daemon answering again, is sent.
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

/** Main's copy may be stale: the next load, change or retry reads again. */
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

/**
 * Reads again when the last read failed and none is running; never from the
 * update a read just sent.
 */
function retryFailedAssignmentsRead(): void {
  if (
    !assignmentReadFailed ||
    assignmentInitialization ||
    broadcastingAssignmentRead
  )
    return;
  // A failure schedules the next try.
  void ensureAssignmentsRead().catch(() => undefined);
}

/**
 * A read a refused fresh pin asks for: at most one per first backoff step
 * since any read started, so a burst of refusals never reads more often than
 * main's own retries begin.
 */
function requestAssignmentsRead(): void {
  if (
    lastAssignmentReadStartedAt !== undefined &&
    Date.now() - lastAssignmentReadStartedAt < assignmentReadRequestMinMs
  )
    return;
  retryFailedAssignmentsRead();
}

/**
 * One read: publishing the catalog answers the daemon's snapshot and the
 * saved overrides (CAN-5092). A file from a newer version reads as no
 * overrides, as it always did; a change still refuses it. Returns whether
 * the assignments windows hold may have changed. A write that overtakes it
 * invalidates its copy even if the daemon never confirmed the write.
 */
function readSavedAssignments(): Promise<boolean> {
  return (async (): Promise<boolean> => {
    const epoch = assignmentChangeEpoch;
    const sentCatalog = JSON.stringify(hostCatalogFacts());
    let result = await publishCatalog();
    if (Object.values(result.overrides).includes('opencode')) {
      const { isOpenCodeRuntimeAvailable } =
        await import('../opencode/runtime-availability');
      await isOpenCodeRuntimeAvailable();
      // The probe can list OpenCode gateway routes. Read over that catalog,
      // or a pin before the next publish lands takes the pre-probe default.
      if (JSON.stringify(hostCatalogFacts()) !== sentCatalog)
        result = await publishCatalog();
    }
    const { overrides } = result;
    // Checked after the last await, so the copy is taken and applied in one
    // step and a change confirmed during the probe is never undone.
    if (epoch !== assignmentChangeEpoch) return false;
    const changed = applyDaemonResult(result);
    followAssignments();
    // A catalog that changed during the read is published next.
    refreshModelHarnessAssignments();
    if (Object.values(overrides).includes('cursor')) {
      // Give saved defaults a short opportunity to hydrate before the window
      // opens. Slow vendor processes continue in the background; their 45s
      // discovery deadline must never become the desktop startup deadline.
      const discovery = (async (): Promise<void> => {
        try {
          const { listCursorModels } = await import('../cursor/models');
          initCursorModels(await listCursorModels());
        } catch {
          // Keep the override on disk; unavailable Cursor falls back to native.
          initCursorModels([]);
        }
        // Read current overrides: the user can change them while discovery runs.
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

/**
 * One change, on the daemon (CAN-5092): it runs the assignment policy over
 * main's published catalog and writes the overrides only while the file is
 * still what it read, reading again when another writer (the desktop CLI)
 * got in first. A daemon that lost main's catalog gets it again first.
 */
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
    // The daemon may still commit a change it did not confirm: main's copy
    // is no longer known to be the file, so read it again.
    if (error instanceof ModelHarnessOverridesUnconfirmedError)
      forgetAssignmentsRead();
    throw error;
  }
  // The daemon's confirmed copy: no read that started earlier lands over it.
  assignmentChangeEpoch += 1;
  applyDaemonResult(result);
  followAssignments();
  return getModelHarnessAssignmentSnapshot();
}

export const modelHarnessAssignmentController = {
  /** Refuses while the daemon cannot read the saved overrides; never the defaults. */
  async load(): Promise<ReturnType<typeof getModelHarnessAssignmentSnapshot>> {
    await ensureAssignmentsRead();
    // A read an unconfirmed change superseded resolves without a copy.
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
      // Runtime status is local filesystem/provider plumbing. Defer that graph
      // until a Cursor assignment is requested; native assignments stay light.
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
  // As before startup's read: other main goldens resolve without one.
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

  // Catalog refreshes and Ollama discovery update assignments from the
  // already-loaded in-memory override map; no execution path rereads disk.
  refreshModelHarnessAssignments();
  // model-registry:get is how windows bootstrap: after a failed read it reads
  // through the daemon again, and windows get any change by broadcast. While
  // main has no saved overrides the snapshot leaves them out (older snapshots
  // did too), so no window marks the defaults as the saved assignments.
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
  cachedSnapshot = buildSnapshotFromOllamaModels(
    getOllamaService().getCachedModels(),
  );
  return cachedSnapshot;
}

export function getSynchronousModelRegistrySnapshot(): ModelRegistrySnapshot {
  cachedSnapshot = buildSnapshotFromOllamaModels(
    getOllamaService().getCachedModels(),
  );
  return cachedSnapshot;
}

let lastStaleKey: unknown;

export function broadcastModelRegistryUpdated(): void {
  const snapshot = buildModelRegistrySnapshot();
  // The session snapshot carries this catalog and the runtimes' availability,
  // and controllers only reread it on a stale push (CAN-8417). Sign-in dialogs
  // probe the registry every 2 s, so stale it only when either changed.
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
