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
  buildModelHarnessAssignmentSnapshot,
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
import { readModelHarnessOverridesWithoutWriting } from '@canopy/desktop-shared/node/model-harnesses';
import { getModelHarnessOverridesFilePath } from '@canopy/execution-engine/canopy-paths';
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
 * The saved overrides as main last read them. The daemon is the file's one
 * writer (CAN-9905) and runs the assignment policy over main's published
 * catalog (CAN-5092): main takes the daemon's snapshot and overrides with
 * every read and change. Only while the daemon cannot answer does main read
 * the file itself, read-only, and run the policy in process, so every harness
 * lookup (and so every fresh chat's pin) sees the saved assignment.
 */
let assignmentOverrides: Record<string, ModelHarness> = {};
/** Whether main's copy came from the file: only then does main run the policy. */
let assignmentsFromFile = false;
/**
 * The first daemon read that succeeded, or the read in flight. A read that
 * fails, or that only reached the file, is forgotten, so the next load or
 * change reads through the daemon again; one that succeeded is kept.
 */
let assignmentInitialization: Promise<void> | undefined;
/** Whether no daemon read succeeded since the last failure or fallback. */
let assignmentReadFailed = false;
/**
 * Whether main has the saved overrides, from the daemon or the file. Until
 * then the registry snapshot leaves the assignments out, so no window takes
 * the defaults as the saved assignments.
 */
let assignmentsRead = false;
/**
 * A confirmed or unconfirmed write invalidates any earlier read's copy.
 */
let assignmentChangeEpoch = 0;
/** Set while a read's own registry update builds its snapshot. */
let broadcastingAssignmentRead = false;
/**
 * After a failed or fallback read main reads through the daemon again on
 * its own, backing off, until the daemon answers (CAN-9909).
 */
const ASSIGNMENT_READ_RETRY_FIRST_MS = 5_000;
const ASSIGNMENT_READ_RETRY_MAX_MS = 60_000;
let assignmentReadRetryFirstMs = ASSIGNMENT_READ_RETRY_FIRST_MS;
let assignmentReadRetryDelayMs = ASSIGNMENT_READ_RETRY_FIRST_MS;
let assignmentReadRetryTimer: ReturnType<typeof setTimeout> | undefined;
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
      !assignmentsFromFile &&
      result.snapshot.revision < previous.revision)
  )
    return false;
  const changed =
    !assignmentsRead ||
    assignmentsFromFile ||
    !assignmentsEqual(previous, result.snapshot);
  appliedEpoch = result.epoch;
  assignmentOverrides = result.overrides;
  assignmentsRead = true;
  assignmentsFromFile = false;
  assignmentRevision = Math.max(assignmentRevision, result.snapshot.revision);
  initModelHarnessAssignments(result.snapshot);
  return changed;
}

/**
 * Publishes a catalog that changed since the last publish (or `force`, after
 * the daemon lost it) and applies the answer. A failure reads again later.
 */
function syncModelHarnessAssignments(force = false): Promise<void> {
  if (assignmentsFromFile) {
    refreshModelHarnessAssignments();
    return Promise.resolve();
  }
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
    if (assignmentsRead && !assignmentsFromFile)
      void syncModelHarnessAssignments();
  });
  return catalogSync;
}

/**
 * Every reconnect publishes main's catalog again, since a daemon that
 * restarted has none until main publishes it. After a failed or file read it
 * reads through the daemon at once instead of waiting out the retry backoff.
 */
function followAssignments(): void {
  stopFollowingAssignments ??= onElectronDaemonLeaseActive(() => {
    // A read that started before this lease may still fall back or fail:
    // read again once it settles. One that succeeded leaves nothing to retry.
    void assignmentInitialization?.then(
      retryFailedAssignmentsRead,
      retryFailedAssignmentsRead,
    );
    if (assignmentReadFailed) retryFailedAssignmentsRead();
    else if (assignmentsRead && !assignmentsFromFile)
      void syncModelHarnessAssignments(true);
  });
}

type SavedOverridesRead =
  | { fromDaemon: true; result: CoreModelHarnessAssignmentsReadyState }
  | { fromDaemon: false; overrides: Record<string, ModelHarness> };

/**
 * Main's startup read, through the daemon (CAN-9909): publishing the catalog
 * answers the daemon's snapshot and the saved overrides (CAN-5092). A file
 * from a newer version reads as no overrides here, as it always did; a
 * change still refuses it. While the daemon cannot answer (unreachable,
 * latched, or past the read's deadline) main reads the file itself,
 * read-only, as it did before the daemon read it; the daemon's health
 * records the unreachable daemon and the next read goes to the daemon again.
 * A daemon that answered that it cannot read the file throws: main reading
 * around it would see the same file.
 */
async function readSavedOverrides(): Promise<SavedOverridesRead> {
  try {
    return { fromDaemon: true, result: await publishCatalog() };
  } catch (error) {
    if (!(error instanceof ModelHarnessOverridesDaemonUnavailableError))
      throw error;
    logMainProcessWarn(
      'Model harness overrides read from the file: daemon unavailable',
      { error: error.name },
    );
    return {
      fromDaemon: false,
      overrides: await readModelHarnessOverridesWithoutWriting(
        getModelHarnessOverridesFilePath(),
        getHostModelHarnessCatalog().modelAliases,
      ),
    };
  }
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
 * main only publishes a catalog that changed. Only while main's copy came
 * from the file does main run the policy itself.
 */
export function refreshModelHarnessAssignments(
  overrides: Readonly<Record<string, ModelHarness>> = assignmentOverrides,
): ReturnType<typeof getModelHarnessAssignmentSnapshot> {
  if (!assignmentsFromFile) {
    if (assignmentsRead) void syncModelHarnessAssignments();
    return getModelHarnessAssignmentSnapshot();
  }
  const previous = getModelHarnessAssignmentSnapshot();
  const candidate = buildModelHarnessAssignmentSnapshot({
    catalog: getHostModelHarnessCatalog(),
    overrides,
    revision: assignmentRevision,
  });
  if (!assignmentsEqual(previous, candidate)) {
    assignmentRevision += 1;
    candidate.revision = assignmentRevision;
  } else {
    candidate.revision = previous.revision;
  }
  initModelHarnessAssignments(candidate);
  return candidate;
}

/**
 * Main's startup step, after all source catalogs are initialized. Startup
 * never fails on it and never waits past the read's deadline: when the
 * daemon cannot answer, main reads the file read-only, and reads through the
 * daemon again on its own, on reconnect, on the next model-registry:get, or
 * on the next load or change.
 */
export async function initializeModelHarnessRegistry(): Promise<void> {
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
 * Reads the saved overrides; throws only when the daemon answered that it
 * cannot read them. A read that reached only the file resolves, and the
 * next load, change or retry reads through the daemon again.
 */
function ensureAssignmentsRead(): Promise<void> {
  if (assignmentInitialization) return assignmentInitialization;
  const attempt: Promise<void> = readSavedAssignments().then(
    ({ fromDaemon, changed }) => {
      // An unconfirmed write can forget this read during discovery. Only
      // the current attempt may settle recovery or cancel its retry.
      if (assignmentInitialization !== attempt) return;
      const hadFailed = assignmentReadFailed;
      if (fromDaemon) {
        clearTimeout(assignmentReadRetryTimer);
        assignmentReadRetryTimer = undefined;
        assignmentReadRetryDelayMs = assignmentReadRetryFirstMs;
        assignmentReadFailed = false;
      } else {
        assignmentReadFailed = true;
        assignmentInitialization = undefined;
        scheduleAssignmentReadRetry();
      }
      // Windows may hold no or older assignments from before this read. Only
      // a changed copy, or the daemon answering again, is sent, so a file
      // read during an outage never sends (and so never reads) again.
      if (!changed && !(fromDaemon && hadFailed)) return;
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
 * One read. A write that overtakes it invalidates its copy even if the
 * daemon never confirmed the write.
 */
function readSavedAssignments(): Promise<{
  fromDaemon: boolean;
  changed: boolean;
}> {
  return (async (): Promise<{ fromDaemon: boolean; changed: boolean }> => {
    const epoch = assignmentChangeEpoch;
    const sentCatalog = JSON.stringify(hostCatalogFacts());
    let read = await readSavedOverrides();
    if (
      Object.values(
        read.fromDaemon ? read.result.overrides : read.overrides,
      ).includes('opencode')
    ) {
      const { isOpenCodeRuntimeAvailable } =
        await import('../opencode/runtime-availability');
      await isOpenCodeRuntimeAvailable();
      // The probe can list OpenCode gateway routes. Read over that catalog,
      // or a pin before the next publish lands takes the pre-probe default.
      if (read.fromDaemon && JSON.stringify(hostCatalogFacts()) !== sentCatalog)
        read = await readSavedOverrides();
    }
    const { fromDaemon } = read;
    const overrides = read.fromDaemon ? read.result.overrides : read.overrides;
    // Checked after the last await, so the copy is taken and applied in one
    // step and a change confirmed during the probe is never undone.
    if (epoch !== assignmentChangeEpoch) return { fromDaemon, changed: false };
    let changed: boolean;
    if (read.fromDaemon) {
      changed = applyDaemonResult(read.result);
      followAssignments();
    } else {
      changed =
        !assignmentsRead ||
        JSON.stringify(overrides) !== JSON.stringify(assignmentOverrides);
      assignmentOverrides = overrides;
      assignmentsRead = true;
      assignmentsFromFile = true;
    }
    // The probe may have changed the catalog: published (or applied) here.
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
    return { fromDaemon, changed };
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

export function resetModelHarnessRegistryForTests(): void {
  assignmentOverrides = {};
  assignmentsFromFile = false;
  stopFollowingAssignments?.();
  stopFollowingAssignments = undefined;
  publishedCatalog = undefined;
  appliedEpoch = 0;
  catalogSync = undefined;
  assignmentInitialization = undefined;
  assignmentReadFailed = false;
  assignmentsRead = false;
  assignmentChangeEpoch = 0;
  clearTimeout(assignmentReadRetryTimer);
  assignmentReadRetryTimer = undefined;
  assignmentReadRetryDelayMs = assignmentReadRetryFirstMs;
  assignmentMutationQueue = Promise.resolve();
  assignmentRevision = 0;
  initModelHarnessAssignments({ revision: 0, assignments: [] });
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
  // model-registry:get is how windows bootstrap: after a failed or fallback
  // read it reads through the daemon again, and windows get any change by
  // broadcast. While main has no saved overrides at all the snapshot leaves
  // them out (older snapshots did too), so no window marks the defaults as
  // the saved assignments.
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
