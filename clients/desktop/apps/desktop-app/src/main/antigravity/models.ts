import { getFeatureFlagService } from '../feature-flags';
import { isAntigravityHarnessEnabled } from './feature-flag';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { discoverAntigravityModels } from '@canopy/desktop-shared/node/antigravity/session-config';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { raceWithTimeout } from '../memory/memory-context';
import { AcpClientError } from '@canopy/desktop-shared/node/acp/errors';
import {
  getAntigravityModelEntries,
  initAntigravityModels,
} from '@canopy/execution-engine/model-catalog';
import {
  antigravityRuntimeStatus,
  readAntigravityConnectionEnabled,
} from './connection';
import {
  antigravityPlanLabelFromMeta,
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
    }
  | undefined;
let checkedAt = 0;
let generation = 0;
/** Bumped by a turn that saw catalog drift; a running probe must not hide it. */
let staleEpoch = 0;
let observingRollout = false;
/** One discovery, including its per-model probes, never outlives this. */
const DISCOVERY_DEADLINE_MS = 60_000;
const CATALOG_FRESHNESS_MS = 15_000;

function freshAvailability(): boolean | undefined {
  return Date.now() - checkedAt < CATALOG_FRESHNESS_MS ? available : undefined;
}

/** Fence probes across disable/re-enable without changing the saved connection. */
function observeRollout(): void {
  if (observingRollout) return;
  observingRollout = true;
  let enabled = isAntigravityHarnessEnabled();
  getFeatureFlagService().onSnapshotChanged(() => {
    const next = isAntigravityHarnessEnabled();
    if (next === enabled) return;
    enabled = next;
    invalidateAntigravityModels();
    // Hydrated Portal catalogs need an explicit push; renderer registry
    // broadcasts alone do not refresh their chat-summary projections.
    void import('../remote-projection/agent-catalog-compatibility')
      .then(({ notifyModelCatalogChanged }) => notifyModelCatalogChanged())
      .catch(() => undefined);
  });
}

export function peekAntigravityAvailability(): boolean | undefined {
  return isAntigravityHarnessEnabled() ? available : false;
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
  if (!isAntigravityHarnessEnabled()) return Promise.resolve(false);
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
  observeRollout();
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
  // Created outside the probe so a deadline that fires during runtime startup
  // or session creation, which surface as a closed connection, still counts
  // as transient below.
  const deadline = AbortSignal.timeout(DISCOVERY_DEADLINE_MS);
  const probe: Promise<ModelDiscoveryResult> = (async (): Promise<boolean> => {
    const { antigravityProfileDirectory, openAntigravityRuntime } =
      await import('./runtime');
    const cwd = join(antigravityProfileDirectory(), 'discovery');
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    const signal = deadline;
    const runtime = await openAntigravityRuntime({
      cwd,
      signal,
      owner: { kind: 'discovery', id: randomUUID() },
      onUpdate: (): void => undefined,
    });
    try {
      const session = await runtime.client.newSession({ cwd, mcpServers: [] });
      if (mine === generation) setAntigravitySignIn('connected');
      // Thinking levels are per model, so each model is selected once in
      // this disposable session and its own live options are recorded.
      const { entries, skipped } = await discoverAntigravityModels(
        runtime.client,
        session.sessionId,
        session.configOptions,
        {
          signal,
          assertCurrent: () => {
            if (mine !== generation)
              throw new Error('Google model discovery was superseded.');
          },
        },
      );
      await runtime.client.closeSession(session.sessionId);
      if (skipped.length > 0)
        logMainProcessWarn(
          '[antigravity-models] Google did not select some listed models; they were left out of the catalog',
          { skipped },
        );
      if (entries.length === 0 && skipped.length > 0)
        throw new Error('Google refused every listed model.');
      if (mine === generation) {
        initAntigravityModels(entries);
        available = entries.length > 0;
        // The runtime's plan label only; never identity, quota or billing.
        // The read succeeded even when no models are offered, so the plan
        // stays "ready"; model availability is reported by the catalog.
        const planLabel = antigravityPlanLabelFromMeta(session._meta);
        setAntigravityAccount({
          status: 'ready',
          updatedAt: new Date().toISOString(),
          ...(planLabel ? { planLabel } : {}),
        });
      }
      return mine === generation && entries.length > 0;
    } finally {
      await runtime.close();
    }
  })()
    .then((hasModels) => {
      if (mine === generation) setAntigravityDiscovery('ready');
      return hasModels;
    })
    .catch((error: unknown) => {
      if (mine === generation) setAntigravityDiscovery('inconclusive');
      // ACP reserves -32000 for authentication required.
      const requiresAuth =
        error instanceof AcpClientError &&
        error.method === 'session/new' &&
        error.rpcCode === -32000;
      // Only a transient failure (the deadline, a slow or busy runtime) keeps
      // the last good catalog. Google owns credentials shared with the user's
      // own install, so an expired or removed sign-in, a refusal or losing
      // every model never reaches Canopy's invalidation: those clear the
      // catalog and report Google unavailable, as before.
      const transient =
        !requiresAuth &&
        (deadline.aborted || isTransientDiscoveryFailure(error));
      const kept =
        mine === generation &&
        transient &&
        getAntigravityModelEntries().length > 0;
      if (
        mine === generation &&
        (requiresAuth || peekAntigravitySignIn() !== 'connected')
      )
        setAntigravitySignIn(requiresAuth ? 'required' : 'unknown');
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
  latestScan = { result: probe, running: true, requestedRefresh: recheck };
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
 * invalidation (sign-in, disconnect and rollout clear the label). A read
 * that failed is not retried here: the card points at Refresh models in
 * Settings for that, so a Usage visit never reopens Google repeatedly. It
 * never starts Google when no CLI is installed.
 */
export async function refreshAntigravityAccount(): Promise<void> {
  if (!isAntigravityHarnessEnabled()) return;
  if (peekAntigravityAccount() !== undefined) return;
  if (!(await antigravityRuntimeStatus()).installed) return;
  await ensureAntigravityDefaultAvailability();
}

function isTransientDiscoveryFailure(error: unknown): boolean {
  if (error instanceof AcpClientError)
    return error.code === 'timeout' || error.code === 'busy';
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
  setAntigravityDiscovery(discovery);
  setAntigravitySignIn(signIn);
  checkedAt = 0;
  latestScan = undefined;
  available = undefined;
  initAntigravityModels([]);
  setAntigravityAccount(undefined);
}
