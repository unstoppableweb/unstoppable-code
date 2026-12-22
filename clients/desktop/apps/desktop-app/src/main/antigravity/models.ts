import { isDeepStrictEqual } from 'node:util';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { raceWithTimeout } from '../memory/memory-context';
import {
  getAntigravityModelEntries,
  initAntigravityModels,
} from '@canopy/execution-engine/model-catalog';
import {
  antigravityRuntimeStatus,
  readAntigravityConnectionEnabled,
} from './connection';
import { discoverAntigravityModelsInDaemon } from './daemon-models-route';
import {
  peekAntigravityAccount,
  peekAntigravityDiscovery,
  peekAntigravitySignIn,
  setAntigravityAccount,
  setAntigravityDiscovery,
  setAntigravitySignIn,
} from './account';

interface ModelDiscoveryResult {
  available: boolean;
  signIn: ReturnType<typeof peekAntigravitySignIn>;
  isCurrentRejection?: () => boolean;
}

let available: boolean | undefined;
let latestScan:
  | {
      result: Promise<ModelDiscoveryResult>;
      running: boolean;
      requestedRefresh: boolean;
      controller: AbortController;
    }
  | undefined;
let checkedAt = 0;
let generation = 0;
/** Bumped by a turn that saw catalog drift; a running probe must not hide it. */
let staleEpoch = 0;
/** One discovery, including its per-model probes, never outlives this. */
const DISCOVERY_DEADLINE_MS = 60_000;
const CATALOG_FRESHNESS_MS = 15_000;

function freshAvailability(): boolean | undefined {
  return Date.now() - checkedAt < CATALOG_FRESHNESS_MS ? available : undefined;
}

export function peekAntigravityAvailability(): boolean | undefined {
  return available;
}

let defaultDiscovery:
  | { generation: number; promise: Promise<boolean> }
  | undefined;

async function publishDiscovery(): Promise<void> {
  try {
    const { publishProviderSetupProjections } =
      await import('../remote-projection/provider-setup-status');
    publishProviderSetupProjections();
    const { notifyModelCatalogChanged } =
      await import('../remote-projection/agent-catalog-compatibility');
    await notifyModelCatalogChanged();
  } catch (error) {
    logMainProcessWarn('[antigravity-models] Could not publish discovery', {
      error,
    });
  }
}

/** An explicitly saved Google default can start discovery on a cold catalog. */
export function ensureAntigravityDefaultAvailability(): Promise<boolean> {
  const startedGeneration = generation;
  if (defaultDiscovery?.generation === startedGeneration)
    return defaultDiscovery.promise;
  const cached = freshAvailability();
  if (cached !== undefined) return Promise.resolve(cached);
  const promise = refreshAntigravityModels()
    .then(
      (ready) =>
        startedGeneration === generation &&
        ready &&
        peekAntigravityAvailability() === true,
    )
    .catch((error: unknown) => {
      logMainProcessWarn(
        '[antigravity-models] Default model discovery failed',
        { error },
      );
      return false;
    })
    .finally(() => {
      if (defaultDiscovery?.promise === promise) defaultDiscovery = undefined;
    });
  defaultDiscovery = { generation: startedGeneration, promise };
  return promise;
}

/** A pending send follows the current connection within one discovery deadline. */
export async function resolveCurrentAntigravityDefaultAvailability(): Promise<boolean> {
  const deadline = Date.now() + DISCOVERY_DEADLINE_MS;
  while (Date.now() < deadline) {
    const startedGeneration = generation;
    const result = await raceWithTimeout(
      ensureAntigravityDefaultAvailability(),
      deadline - Date.now(),
    );
    // An unreadable preference fences old scans and marks the new generation
    // unavailable. That settles this send; the next lookup can read it again.
    if (result === null || available === false) return false;
    if (startedGeneration === generation) return result;
  }
  return false;
}

/** Explicit provider discovery only; importing this module never starts Google. */
export async function refreshAntigravityModels(options?: {
  recheck?: boolean;
}): Promise<boolean> {
  return (await checkAntigravityModels(options)).available;
}

export async function checkAntigravityModels({
  recheck = false,
}: { recheck?: boolean } = {}): Promise<ModelDiscoveryResult> {
  const mine = generation;
  const previousDiscovery = peekAntigravityDiscovery();
  const scanAtStart = latestScan;
  const wasRunning = scanAtStart?.running === true;
  // Even reading the saved connection setting can outlast the worker's wait.
  if (recheck) {
    if (scanAtStart?.running) scanAtStart.requestedRefresh = true;
    else beginDiscovery();
  }
  const enabled = await readAntigravityConnectionEnabled();
  if (mine !== generation) return { available: false, signIn: 'unknown' };
  if (enabled !== true) {
    // An unreadable setting blocks launches. Only a saved disconnect or a
    // disabled harness withdraws a previously confirmed Google connection.
    const signIn =
      enabled === undefined && peekAntigravitySignIn() === 'connected'
        ? 'connected'
        : 'unknown';
    const discovery = enabled === undefined ? 'inconclusive' : undefined;
    const changed =
      available === true ||
      peekAntigravitySignIn() !== signIn ||
      previousDiscovery !== discovery;
    clearAntigravityModels(signIn, discovery);
    available = false;
    if (enabled === false) checkedAt = Date.now();
    if (changed) void publishDiscovery();
    return { available: false, signIn };
  }
  // The preference read may outlast a scan or overlap it from start to finish.
  // Reuse its result only after checking the current connection and generation.
  const scan = wasRunning ? scanAtStart : latestScan;
  if (scan && (scan.running || wasRunning || scan !== scanAtStart)) {
    if (recheck) scan.requestedRefresh = true;
    return scan.result;
  }
  const cached = freshAvailability();
  if (!recheck && cached !== undefined)
    return scan?.result ?? { available: cached, signIn: 'unknown' };
  beginDiscovery();
  const previousSignIn = peekAntigravitySignIn();
  const previousEntries = getAntigravityModelEntries();
  const staleAtStart = staleEpoch;
  // Created outside the probe so a deadline or supersession abort cancels
  // the remote daemon scan and still counts as transient below.
  const scanController = new AbortController();
  const deadline = AbortSignal.timeout(DISCOVERY_DEADLINE_MS);
  const scanSignal = AbortSignal.any([scanController.signal, deadline]);
  const probe: Promise<ModelDiscoveryResult> = (async (): Promise<boolean> => {
    const result = await discoverAntigravityModelsInDaemon({
      recheck,
      signal: scanSignal,
      deadlineMs: DISCOVERY_DEADLINE_MS,
    });
    if (mine !== generation) return false;
    if (result.discovery === 'disabled') {
      clearAntigravityModels('unknown', undefined);
      available = false;
      checkedAt = Date.now();
      return false;
    }
    if (result.skipped.length > 0) {
      logMainProcessWarn(
        '[antigravity-models] Google did not select some listed models; they were left out of the catalog',
        { skipped: result.skipped },
      );
    }
    if (result.discovery === 'ready') {
      setAntigravitySignIn(result.signIn);
      initAntigravityModels(result.entries);
      available = result.available;
      setAntigravityAccount({
        status: 'ready',
        updatedAt: new Date().toISOString(),
        ...(result.planLabel ? { planLabel: result.planLabel } : {}),
      });
      setAntigravityDiscovery('ready');
      return result.available;
    }
    // Inconclusive / auth-required / failure from daemon.
    setAntigravityDiscovery('inconclusive');
    const requiresAuth = result.signIn === 'required';
    const transient =
      !requiresAuth && (deadline.aborted || result.transientFailure === true);
    const kept = transient && getAntigravityModelEntries().length > 0;
    if (requiresAuth || peekAntigravitySignIn() !== 'connected') {
      setAntigravitySignIn(requiresAuth ? 'required' : result.signIn);
    }
    if (!kept) {
      available = false;
      initAntigravityModels([]);
      setAntigravityAccount({
        status: 'unavailable',
        updatedAt: new Date().toISOString(),
      });
    }
    return kept;
  })()
    .catch((error: unknown) => {
      if (mine === generation) setAntigravityDiscovery('inconclusive');
      const transient = deadline.aborted || isTransientDiscoveryFailure(error);
      const kept =
        mine === generation &&
        transient &&
        getAntigravityModelEntries().length > 0;
      if (mine === generation && peekAntigravitySignIn() !== 'connected') {
        setAntigravitySignIn('unknown');
      }
      logMainProcessWarn('[antigravity-models] Google model discovery failed', {
        error: error instanceof Error ? error.message : String(error),
        superseded: mine !== generation,
        keptPreviousCatalog: kept,
      });
      if (mine === generation && !kept) {
        available = false;
        initAntigravityModels([]);
        // A failed read is "could not check", never a sign-out.
        setAntigravityAccount({
          status: 'unavailable',
          updatedAt: new Date().toISOString(),
        });
      }
      return kept;
    })
    .then((hasModels): ModelDiscoveryResult => {
      const signIn = mine === generation ? peekAntigravitySignIn() : 'unknown';
      return {
        available: mine === generation && hasModels,
        signIn,
        ...(signIn === 'required' && {
          isCurrentRejection: () =>
            latestScan?.result === probe &&
            peekAntigravitySignIn() === 'required',
        }),
      };
    })
    .finally(() => {
      const finished = latestScan;
      if (mine !== generation || finished?.result !== probe) return;
      finished.running = false;
      // The worker can stop waiting before the native session settles.
      // Publish from discovery so attached clients still see its result.
      if (
        previousSignIn !== peekAntigravitySignIn() ||
        !isDeepStrictEqual(previousEntries, getAntigravityModelEntries())
      )
        void publishDiscovery();
      else if (
        finished.requestedRefresh ||
        previousDiscovery !== peekAntigravityDiscovery()
      ) {
        // A controller may have received a timeout while this scan was still
        // running. Let it clear that warning even if the models stayed equal.
        void import('../models/model-registry')
          .then(({ broadcastModelRegistryUpdated }) =>
            broadcastModelRegistryUpdated(),
          )
          .catch((error: unknown) =>
            logMainProcessWarn(
              '[antigravity-models] Could not publish model refresh',
              { error },
            ),
          );
      }
      // A turn that marked the catalog stale during this probe still forces
      // the next probe to rediscover.
      if (staleEpoch === staleAtStart) checkedAt = Date.now();
    });
  latestScan = {
    result: probe,
    running: true,
    requestedRefresh: recheck,
    controller: scanController,
  };
  return probe;
}

function beginDiscovery(): void {
  setAntigravityDiscovery('inconclusive');
  if (peekAntigravitySignIn() === 'required') {
    setAntigravitySignIn('unknown');
    void publishDiscovery();
  }
}

/**
 * The Usage surfaces' explicit account read. The plan label is only kept in
 * memory and only discovery writes it, so after a restart nothing shows it
 * until something rediscovers. This runs that discovery once per launch or
 * invalidation (sign-in and disconnect clear the label). A read
 * that failed is not retried here: the card points at Refresh models in
 * Settings for that, so a Usage visit never reopens Google repeatedly. It
 * never starts Google when no CLI is installed.
 */
export async function refreshAntigravityAccount(): Promise<void> {
  if (peekAntigravityAccount() !== undefined) return;
  if (!(await antigravityRuntimeStatus()).installed) return;
  await ensureAntigravityDefaultAvailability();
}

function isTransientDiscoveryFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  );
}

/**
 * A turn found a model or level the catalog showed but the runtime no longer
 * offers. Entries stay published, and the next availability probe
 * rediscovers instead of using the 15-second cache. A transient rediscovery
 * failure keeps the last good entries.
 */
export function markAntigravityCatalogStale(): void {
  staleEpoch += 1;
  checkedAt = 0;
}

export function invalidateAntigravityModels(): void {
  clearAntigravityModels('unknown', undefined);
}

function clearAntigravityModels(
  signIn: 'connected' | 'unknown',
  discovery: 'inconclusive' | undefined,
): void {
  generation += 1;
  latestScan?.controller.abort();
  setAntigravityDiscovery(discovery);
  setAntigravitySignIn(signIn);
  checkedAt = 0;
  latestScan = undefined;
  available = undefined;
  initAntigravityModels([]);
  setAntigravityAccount(undefined);
}
