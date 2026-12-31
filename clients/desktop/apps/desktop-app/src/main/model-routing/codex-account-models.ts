import type {
  CodexSpeedRead,
  CodexSpeedReadPlan,
} from '@canopy/protocol/canopy-core';
import {
  CodexSpeedUnsupportedError,
  type CodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  CODEX_SPEED_CATALOG_TTL_MS,
  CODEX_SPEED_DENIAL_TTL_MS,
  deriveCodexSpeedAvailability,
  describeCodexSpeedAvailability,
  isDefinitiveCodexSpeedRejection,
  matchCodexSpeedCatalogModel,
  readCodexWireContextWindow,
  type CodexSpeedAvailability,
  type CodexSpeedRejectionKind,
  type CodexSpeedRouteFacts,
  type CodexSpeedRouteProfile,
} from '@canopy/execution-engine/lib/codex-speed-availability';
import type {
  CodexSpeedCatalog,
  CodexSpeedCatalogModel,
  CodexSpeedCatalogRoute,
  CodexSpeedRouteCatalog,
} from '@canopy/execution-engine/types/codex-speed-capabilities';
import {
  CODEX_ACCOUNT_MODELS_TIMEOUT_MS,
  collectCodexAccountModels,
  listCodexAccountModels,
  noCodexAccountModels,
  type CodexAccountModels,
} from '@canopy/execution-engine/node/codex-runtime/account-models';
import {
  getCodexRuntimeService,
  onCodexRuntimeServiceReplaced,
} from '../codex/runtime-service';
import {
  fetchMockControlPlaneRecord,
  getMockLlmOrigin,
} from '../lib/e2e-mock-control-plane';
import { resolveModelAlias } from '@canopy/execution-engine/model-catalog';
import { logMainProcessInfo } from '../lib/main-process-logging';
import { isRecord } from '../lib/type-guards';
import { allowsAutomaticCall } from '../local-only/policy';
import { requestDesktopSessionSnapshotInvalidation } from '../services/desktop-session-snapshot-invalidation';

const CACHE_TTL_MS = CODEX_SPEED_CATALOG_TTL_MS;
const REQUEST_TIMEOUT_MS = CODEX_ACCOUNT_MODELS_TIMEOUT_MS;
const RETRY_DELAYS_MS = [10_000, 30_000, 90_000];
const CATALOG_FAILURE_MESSAGE =
  "Couldn't check Codex speed availability. Try again.";
const EMPTY_CATALOG_MESSAGE = "Codex didn't report any models for this login.";
const ROUTE_FAILURE_MESSAGE =
  "Couldn't check Ultra fast on the account proxy. Try again.";
const ROUTE_EMPTY_MESSAGE = "The account proxy didn't report any Codex models.";

interface CatalogEntry {
  generation: number;
  fetchedAt: number;
  expiresAt: number;
  truncated: boolean;
  models: CodexSpeedCatalogModel[];
  ids: ReadonlySet<string> | null;
  eligibleIds: ReadonlySet<string> | null;
}

interface CatalogFailure {
  generation: number;
  attempts: number;
  retryAt: number;
}

let generation = 0;
let entry: CatalogEntry | null = null;
let lastFetchedAt: number | null = null;
let failure: CatalogFailure | null = null;
let inFlight: { generation: number; promise: Promise<void> } | null = null;
const denials = new Map<
  string,
  { model: string; route?: 'account-proxy'; expiresAt: number }
>();
const consumers = new Set<string>();
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<(catalog: CodexSpeedCatalog) => void>();
let lastBroadcastKey: string | null = null;
let lastPersistentCatalogKey: string | undefined;
let unsubscribeAccountUpdates: (() => void) | null = null;
let unsubscribeRuntimeReplacement: (() => void) | null = null;

export interface CodexSpeedRouteCatalogFetch {
  models: CodexSpeedCatalogModel[];
  truncated: boolean;
}

export interface CodexSpeedRouteCatalogSource {
  key: () => string;
  fetch: () => Promise<CodexSpeedRouteCatalogFetch | null>;
}

interface RouteCatalogState {
  source: CodexSpeedRouteCatalogSource | null;
  requested: boolean;
  epoch: number;
  revision: number;
  entry: {
    key: string;
    fetchedAt: number;
    expiresAt: number;
    truncated: boolean;
    models: CodexSpeedCatalogModel[];
  } | null;
  failure: { key: string; attempts: number; retryAt: number } | null;
  inFlight: Promise<void> | null;
}

const accountProxyCatalog: RouteCatalogState = {
  source: null,
  requested: false,
  epoch: 0,
  revision: 0,
  entry: null,
  failure: null,
  inFlight: null,
};

const CONTEXT_WINDOW_WAIT_MS = 2_000;
let lastContextWindows: ReadonlyMap<
  string,
  ReturnType<typeof readCodexWireContextWindow>
> = new Map();

function ensureRuntimeReplacementSubscription(): void {
  if (unsubscribeRuntimeReplacement) return;
  unsubscribeRuntimeReplacement = onCodexRuntimeServiceReplaced(() => {
    invalidateCodexSpeedCatalog('runtime-replaced');
  });
}

function releaseAccountSubscription(): void {
  const unsubscribe = unsubscribeAccountUpdates;
  unsubscribeAccountUpdates = null;
  unsubscribe?.();
}

async function listAccountModels(): Promise<CodexAccountModels> {
  if (__CANOPY_E2E__) {
    const mockOrigin = getMockLlmOrigin();
    if (!mockOrigin) throw new Error('E2E Codex model list has no mock origin');
    const result = noCodexAccountModels();
    collectCodexAccountModels(
      await fetchMockControlPlaneRecord(mockOrigin, '/__mock/codex/models'),
      result,
    );
    return result;
  }
  const contextWindows = withTimeout(
    readAccountContextWindows(generation),
    CONTEXT_WINDOW_WAIT_MS,
  ).catch(() => undefined);
  const admin = getCodexRuntimeService().admin();
  releaseAccountSubscription();
  const startedGeneration = generation;
  unsubscribeAccountUpdates = admin.onAccountUpdated(() => {
    if (startedGeneration === generation) {
      invalidateCodexSpeedCatalog('account-updated');
    }
  });
  const result = await listCodexAccountModels(admin);
  const read = await contextWindows;
  const windows =
    startedGeneration === generation
      ? (read ?? lastContextWindows)
      : new Map<string, ReturnType<typeof readCodexWireContextWindow>>();
  mergeContextWindows(result.models, windows);
  return result;
}

function mergeContextWindows(
  models: readonly CodexSpeedCatalogModel[],
  windows: NonNullable<typeof lastContextWindows>,
): void {
  for (const model of models) {
    const fields = windows.get(model.model) ?? windows.get(model.id);
    if (fields) Object.assign(model, fields);
  }
}

async function readAccountContextWindows(
  startedGeneration: number,
): Promise<typeof lastContextWindows | undefined> {
  try {
    const catalog = await getCodexRuntimeService().getAccountModelCatalog();
    const entries =
      isRecord(catalog) && Array.isArray(catalog.models) ? catalog.models : [];
    const windows = new Map<
      string,
      ReturnType<typeof readCodexWireContextWindow>
    >();
    for (const entry of entries) {
      if (isRecord(entry) && typeof entry.slug === 'string') {
        windows.set(entry.slug, readCodexWireContextWindow(entry));
      }
    }
    if (startedGeneration !== generation) return undefined;
    lastContextWindows = windows;
    const cached = currentEntry();
    if (cached) {
      mergeContextWindows(cached.models, windows);
      broadcast();
    }
    return windows;
  } catch (error) {
    logMainProcessInfo('codex-speed: context window bounds unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Codex model/list timed out'));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function currentEntry(): CatalogEntry | null {
  return entry && entry.generation === generation ? entry : null;
}

function currentFailure(): CatalogFailure | null {
  return failure && failure.generation === generation ? failure : null;
}

function isFresh(candidate: CatalogEntry, now: number): boolean {
  return now - candidate.fetchedAt <= CACHE_TTL_MS;
}

function pruneDenials(now: number): boolean {
  let pruned = false;
  for (const [key, denial] of Array.from(denials)) {
    if (denial.expiresAt <= now) {
      denials.delete(key);
      pruned = true;
    }
  }
  return pruned;
}

function routeKey(state: RouteCatalogState): string | null {
  return state.source ? state.source.key() : null;
}

function currentRouteEntry(
  state: RouteCatalogState,
): RouteCatalogState['entry'] {
  const key = routeKey(state);
  return state.entry && state.entry.key === key ? state.entry : null;
}

function currentRouteFailure(
  state: RouteCatalogState,
): RouteCatalogState['failure'] {
  const key = routeKey(state);
  return state.failure && state.failure.key === key ? state.failure : null;
}

function buildRouteSnapshot(
  state: RouteCatalogState,
): CodexSpeedRouteCatalog | null {
  if (!state.requested) return null;
  const cached = currentRouteEntry(state);
  const failed = currentRouteFailure(state);
  const ready = cached !== null && cached.models.length > 0;
  const error = failed
    ? ROUTE_FAILURE_MESSAGE
    : cached && !ready
      ? ROUTE_EMPTY_MESSAGE
      : undefined;
  return {
    revision: state.revision,
    status: ready ? 'ready' : 'unknown',
    fetchedAt: cached?.fetchedAt ?? null,
    expiresAt:
      failed && (!cached || failed.retryAt < cached.expiresAt)
        ? failed.retryAt
        : (cached?.expiresAt ?? null),
    truncated: cached?.truncated ?? false,
    models: ready
      ? cached.models.map((model) => ({
          ...model,
          tiers: model.tiers ? [...model.tiers] : null,
        }))
      : [],
    ...(error ? { error } : {}),
  };
}

function buildSnapshot(): CodexSpeedCatalog {
  const now = Date.now();
  pruneDenials(now);
  const cached = currentEntry();
  const failed = currentFailure();
  const ready = cached !== null && cached.models.length > 0;
  const expiresAt =
    failed && (!cached || failed.retryAt < cached.expiresAt)
      ? failed.retryAt
      : (cached?.expiresAt ?? null);
  const error = failed
    ? CATALOG_FAILURE_MESSAGE
    : cached && !ready
      ? EMPTY_CATALOG_MESSAGE
      : undefined;
  const accountProxy = buildRouteSnapshot(accountProxyCatalog);
  return {
    generation,
    status: ready ? 'ready' : 'unknown',
    fetchedAt: lastFetchedAt,
    expiresAt,
    truncated: cached?.truncated ?? false,
    models: ready
      ? cached.models.map((model) => ({
          ...model,
          tiers: model.tiers ? [...model.tiers] : null,
        }))
      : [],
    denials: Array.from(denials.values(), (denial) => ({ ...denial })),
    ...(error ? { error } : {}),
    ...(accountProxy ? { routes: { 'account-proxy': accountProxy } } : {}),
  };
}

function stalePersistentCatalogIfChanged(): void {
  const cached = currentEntry();
  const support = new Map<string, boolean>();
  if (
    cached &&
    !cached.truncated &&
    !currentFailure() &&
    cached.expiresAt > Date.now()
  ) {
    for (const row of cached.models) {
      support.set(
        row.model,
        support.get(row.model) !== false &&
          !row.hidden &&
          row.reasoningEfforts?.includes('persistent') === true,
      );
    }
  }
  const eligible = Array.from(support.keys())
    .filter((model) => support.get(model))
    .sort();
  const key = JSON.stringify([generation, eligible]);
  if (key === lastPersistentCatalogKey) return;
  lastPersistentCatalogKey = key;
  requestDesktopSessionSnapshotInvalidation('model-catalog.codex-persistent');
}

function broadcast(): void {
  stalePersistentCatalogIfChanged();
  if (listeners.size === 0) return;
  const snapshot = buildSnapshot();
  const key = JSON.stringify(snapshot);
  if (key === lastBroadcastKey) return;
  lastBroadcastKey = key;
  for (const listener of Array.from(listeners)) {
    try {
      listener(snapshot);
    } catch {}
  }
}

function clearRefreshTimer(): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = null;
}

function nativeDueAt(now: number): number | null {
  if (inFlight && inFlight.generation === generation) return null;
  const cached = currentEntry();
  const failed = currentFailure();
  const due: number[] = Array.from(
    denials.values(),
    (denial) => denial.expiresAt,
  );
  due.push(failed ? failed.retryAt : (cached?.expiresAt ?? now));
  return Math.min(...due);
}

function routeDueAt(state: RouteCatalogState, now: number): number | null {
  if (!state.requested || !state.source || state.inFlight) return null;
  const failed = currentRouteFailure(state);
  if (failed) return failed.retryAt;
  return currentRouteEntry(state)?.expiresAt ?? now;
}

function scheduleRefresh(): void {
  clearRefreshTimer();
  const now = Date.now();
  const active = consumers.size > 0;
  const automatic =
    active && allowsAutomaticCall('models.codex-account-refresh');
  let delay: number;
  if (active) {
    pruneDenials(now);
    const due = [nativeDueAt(now), routeDueAt(accountProxyCatalog, now)].filter(
      (at): at is number => at !== null,
    );
    if (due.length === 0) return;
    delay = Math.min(...due) - now;
    if (delay <= 0) {
      refreshDue(false);
      return;
    }
  } else {
    delay = 0;
  }
  if (!automatic) {
    const cached = currentEntry();
    if (
      !cached ||
      cached.expiresAt <= now ||
      !cached.models.some(
        (row) => !row.hidden && row.reasoningEfforts?.includes('persistent'),
      )
    )
      return;
    delay = cached.expiresAt - now;
  }
  refreshTimer = setTimeout(
    automatic ? onRefreshTimer : stalePersistentCatalogIfChanged,
    delay,
  );
  refreshTimer.unref?.();
}

function refreshDue(revalidateNative: boolean): boolean {
  const now = Date.now();
  let started = false;
  const route = routeDueAt(accountProxyCatalog, now);
  if (route !== null && route <= now) {
    void startRouteFetch(accountProxyCatalog);
    started = true;
  }
  const native = nativeDueAt(now);
  if (native !== null && (revalidateNative || native <= now)) {
    void startFetch();
    started = true;
  }
  return started;
}

function onRefreshTimer(): void {
  refreshTimer = null;
  stalePersistentCatalogIfChanged();
  if (consumers.size === 0) return;
  const lapsed = pruneDenials(Date.now());
  if (lapsed) broadcast();
  if (!refreshDue(lapsed)) scheduleRefresh();
}

function applySuccess(result: CodexAccountModels): void {
  const now = Date.now();
  entry = {
    generation,
    fetchedAt: now,
    expiresAt: now + CACHE_TTL_MS,
    truncated: result.truncated,
    models: result.models,
    ids: result.ids.size > 0 ? result.ids : null,
    eligibleIds:
      !result.truncated && result.eligibleIds.size > 0
        ? result.eligibleIds
        : null,
  };
  lastFetchedAt = now;
  failure = null;
}

function applyFailure(): void {
  const now = Date.now();
  const attempts = (currentFailure()?.attempts ?? 0) + 1;
  failure = {
    generation,
    attempts,
    retryAt: now + (RETRY_DELAYS_MS[attempts - 1] ?? CACHE_TTL_MS),
  };
  const cached = currentEntry();
  if (cached && !isFresh(cached, now)) entry = null;
}

function startFetch(): Promise<void> {
  if (inFlight && inFlight.generation === generation) return inFlight.promise;
  clearRefreshTimer();
  const startedGeneration = generation;
  const promise = withTimeout(listAccountModels(), REQUEST_TIMEOUT_MS)
    .then(
      (result) => {
        if (startedGeneration === generation) applySuccess(result);
      },
      () => {
        if (startedGeneration === generation) applyFailure();
      },
    )
    .finally(() => {
      if (inFlight?.promise !== promise) return;
      inFlight = null;
      broadcast();
      scheduleRefresh();
    });
  inFlight = { generation: startedGeneration, promise };
  return promise;
}

function startRouteFetch(state: RouteCatalogState): Promise<void> {
  if (state.inFlight) return state.inFlight;
  const source = state.source;
  if (!source) return Promise.resolve();
  const startedEpoch = state.epoch;
  const key = source.key();
  const promise = withTimeout(source.fetch(), REQUEST_TIMEOUT_MS)
    .then(
      (result) => {
        if (startedEpoch !== state.epoch) return;
        const now = Date.now();
        state.entry = {
          key,
          fetchedAt: now,
          expiresAt: now + CACHE_TTL_MS,
          truncated: result?.truncated ?? false,
          models: result?.models ?? [],
        };
        state.failure = null;
        state.revision += 1;
      },
      () => {
        if (startedEpoch !== state.epoch) return;
        const now = Date.now();
        const previous = currentRouteFailure(state);
        const attempts = (previous?.attempts ?? 0) + 1;
        state.failure = {
          key,
          attempts,
          retryAt: now + (RETRY_DELAYS_MS[attempts - 1] ?? CACHE_TTL_MS),
        };
        const cached = currentRouteEntry(state);
        if (cached && now >= cached.expiresAt) state.entry = null;
        state.revision += 1;
      },
    )
    .finally(() => {
      if (state.inFlight !== promise) return;
      state.inFlight = null;
      broadcast();
      scheduleRefresh();
    });
  state.inFlight = promise;
  return promise;
}

function needsRouteFetch(
  state: RouteCatalogState,
  force: boolean,
  now: number,
): boolean {
  if (!state.source) return false;
  if (force) return true;
  const cached = currentRouteEntry(state);
  if (cached && now - cached.fetchedAt <= CACHE_TTL_MS) return false;
  const failed = currentRouteFailure(state);
  return !failed || failed.retryAt <= now;
}

async function readRouteCatalog(
  state: RouteCatalogState,
  force: boolean,
): Promise<void> {
  const firstRequest = !state.requested;
  state.requested = true;
  if (state.inFlight) {
    await state.inFlight;
    return;
  }
  if (needsRouteFetch(state, force, Date.now())) {
    await startRouteFetch(state);
  } else if (firstRequest) {
    scheduleRefresh();
  }
}

export async function readCodexProxyWindow(
  model: string,
): Promise<number | null | undefined> {
  const key = routeKey(accountProxyCatalog);
  await readRouteCatalog(accountProxyCatalog, false);
  const catalog = currentRouteEntry(accountProxyCatalog);
  if (
    !catalog ||
    catalog.key !== key ||
    catalog.models.length === 0 ||
    catalog.expiresAt <= Date.now()
  )
    return undefined;
  const match = matchCodexSpeedCatalogModel(catalog, [
    model,
    resolveModelAlias(model),
  ]);
  return match.kind === 'match'
    ? (match.model.maxContextWindow ?? match.model.contextWindow ?? null)
    : null;
}

export function setCodexSpeedRouteCatalogSource(
  route: CodexSpeedCatalogRoute,
  source: CodexSpeedRouteCatalogSource | null,
): void {
  if (route !== 'account-proxy') return;
  const state = accountProxyCatalog;
  state.source = source;
  state.epoch += 1;
  state.entry = null;
  state.failure = null;
  state.inFlight = null;
  state.revision += 1;
  broadcast();
  scheduleRefresh();
}

function needsFetch(force: boolean, now: number): boolean {
  if (force) return true;
  const cached = currentEntry();
  if (cached && isFresh(cached, now)) return false;
  const failed = currentFailure();
  return !failed || failed.retryAt <= now;
}

export async function readCodexAccountModelIds(): Promise<ReadonlySet<string> | null> {
  ensureRuntimeReplacementSubscription();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const requestedGeneration = generation;
    const cached = currentEntry();
    if (cached?.ids && isFresh(cached, Date.now())) return cached.ids;
    await startFetch();
    if (requestedGeneration !== generation) continue;
    return currentEntry()?.ids ?? null;
  }
  return null;
}

export function peekCodexAccountModelIds(): ReadonlySet<string> | null {
  const cached = currentEntry();
  return cached?.eligibleIds && isFresh(cached, Date.now())
    ? cached.eligibleIds
    : null;
}

export type CodexSpeedCatalogInvalidationReason =
  | 'account-updated'
  | 'auth-transition'
  | 'runtime-replaced'
  | 'reset';

export function invalidateCodexSpeedCatalog(
  reason: CodexSpeedCatalogInvalidationReason,
): void {
  logMainProcessInfo(`codex-speed: catalog invalidated (${reason})`);
  generation += 1;
  entry = null;
  failure = null;
  lastFetchedAt = null;
  inFlight = null;
  denials.clear();
  lastContextWindows = new Map();
  releaseAccountSubscription();
  broadcast();
  scheduleRefresh();
}

export interface ReadCodexSpeedCatalogOptions {
  force?: boolean;
  route?: CodexSpeedCatalogRoute;
}

export async function readCodexSpeedCatalog(
  options: ReadCodexSpeedCatalogOptions = {},
): Promise<CodexSpeedCatalog> {
  ensureRuntimeReplacementSubscription();
  const routeRead =
    options.route === 'account-proxy'
      ? readRouteCatalog(accountProxyCatalog, options.force === true)
      : null;
  const native = readNativeCatalog(options.force === true);
  if (!routeRead) return native;
  await Promise.all([native, routeRead]);
  return buildSnapshot();
}

async function readNativeCatalog(force: boolean): Promise<CodexSpeedCatalog> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const requestedGeneration = generation;
    const pending =
      inFlight && inFlight.generation === generation
        ? inFlight.promise
        : needsFetch(force && attempt === 0, Date.now())
          ? startFetch()
          : null;
    if (pending) await pending;
    if (requestedGeneration === generation) return buildSnapshot();
  }
  return buildSnapshot();
}

export async function readSelectorCatalog(
  options: ReadCodexSpeedCatalogOptions = {},
  decide: (observation: CodexSpeedRead) => Promise<CodexSpeedReadPlan>,
): Promise<CodexSpeedCatalog> {
  ensureRuntimeReplacementSubscription();
  const proxy =
    options.route === 'account-proxy' ? accountProxyCatalog : undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const account = generation;
    const pending = inFlight?.generation === account ? inFlight.promise : null;
    const cached = currentEntry();
    const failure = currentFailure();
    const key = proxy && routeKey(proxy);
    const epoch = proxy?.epoch;
    const revision = proxy?.revision;
    const routePending = proxy?.inFlight;
    const plan = await decide({
      force: options.force === true && attempt === 0,
      native: {
        pending: !!pending,
        expiresAt: cached?.expiresAt ?? null,
        retryAt: failure?.retryAt ?? null,
      },
      ...(proxy && {
        proxy: {
          pending: !!routePending,
          expiresAt: currentRouteEntry(proxy)?.expiresAt ?? null,
          retryAt: currentRouteFailure(proxy)?.retryAt ?? null,
        },
      }),
    });
    if (
      account !== generation ||
      (proxy && (key !== routeKey(proxy) || epoch !== proxy.epoch))
    )
      continue;
    const native =
      plan.native === 'refresh' &&
      currentEntry() === cached &&
      currentFailure() === failure
        ? startFetch()
        : plan.native === 'join'
          ? pending
          : null;
    let route: Promise<void> | null = null;
    if (proxy) {
      const first = !proxy.requested;
      proxy.requested = true;
      if (plan.proxy === 'refresh' && revision === proxy.revision)
        route = startRouteFetch(proxy);
      else if (plan.proxy === 'join') route = routePending ?? null;
      if (first && !route) scheduleRefresh();
    }
    await Promise.all([native, route]);
    if (
      account === generation &&
      (!proxy || (key === routeKey(proxy) && epoch === proxy.epoch))
    )
      return buildSnapshot();
  }
  return buildSnapshot();
}

export function getCodexSpeedCatalogSnapshot(): CodexSpeedCatalog {
  return buildSnapshot();
}

export function subscribeCodexSpeedCatalog(
  listener: (catalog: CodexSpeedCatalog) => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
    if (listeners.size === 0) lastBroadcastKey = null;
  };
}

export function setCodexSpeedConsumerActive(
  consumerKey: string,
  active: boolean,
): void {
  ensureRuntimeReplacementSubscription();
  if (active) {
    if (consumers.has(consumerKey)) return;
    consumers.add(consumerKey);
    if (consumers.size === 1) scheduleRefresh();
    return;
  }
  if (consumers.delete(consumerKey) && consumers.size === 0) {
    scheduleRefresh();
  }
}

export interface CodexSpeedAdmissionRequest {
  speed: CodexSpeed;
  route: CodexSpeedRouteFacts;
}

export interface CodexSpeedAdmission {
  speed: CodexSpeed;
  availability: CodexSpeedAvailability;
  generation: number;
  routeProfile: CodexSpeedRouteProfile;
}

export class CodexSpeedUnavailableError extends CodexSpeedUnsupportedError {
  readonly availability: CodexSpeedAvailability;

  constructor(availability: CodexSpeedAvailability) {
    super(
      availability.speed,
      describeCodexSpeedAvailability(availability) ??
        "Couldn't confirm Ultra fast for this model. Try again, or choose Regular or Fast.",
    );
    this.name = 'CodexSpeedUnavailableError';
    this.availability = availability;
  }
}

export async function assertCodexSpeedAvailable(
  request: CodexSpeedAdmissionRequest,
): Promise<CodexSpeedAdmission> {
  const { speed, route } = request;
  if (speed !== 'ultrafast') {
    return {
      speed,
      availability: deriveCodexSpeedAvailability({
        catalog: null,
        route,
        speed,
        now: Date.now(),
      }),
      generation,
      routeProfile: route.routeProfile,
    };
  }
  const routeOnly = deriveCodexSpeedAvailability({
    catalog: null,
    route,
    speed,
    now: Date.now(),
  });
  if (routeOnly.reason !== 'catalog-unknown') {
    throw new CodexSpeedUnavailableError(routeOnly);
  }
  const catalog = await readCodexSpeedCatalog(
    route.routeProfile === 'account-proxy' ? { route: 'account-proxy' } : {},
  );
  const availability = deriveCodexSpeedAvailability({
    catalog,
    route,
    speed,
    now: Date.now(),
  });
  if (availability.status !== 'available') {
    throw new CodexSpeedUnavailableError(availability);
  }
  return {
    speed,
    availability,
    generation: catalog.generation,
    routeProfile: route.routeProfile,
  };
}

export interface CodexSpeedRejectionReport {
  speed: CodexSpeed;
  runtimeModel: string;
  kind: CodexSpeedRejectionKind;
  generation: number;
  routeProfile?: CodexSpeedRouteProfile;
}

function denialKey(model: string, route: 'account-proxy' | undefined): string {
  return route ? `${route}:${model}` : model;
}

export function reportCodexSpeedRejection(
  report: CodexSpeedRejectionReport,
): boolean {
  if (report.speed !== 'ultrafast') return false;
  if (!isDefinitiveCodexSpeedRejection(report.kind)) return false;
  if (report.generation !== generation || !report.runtimeModel) return false;
  const route =
    report.routeProfile === 'account-proxy' ? 'account-proxy' : undefined;
  denials.set(denialKey(report.runtimeModel, route), {
    model: report.runtimeModel,
    ...(route ? { route } : {}),
    expiresAt: Date.now() + CODEX_SPEED_DENIAL_TTL_MS,
  });
  broadcast();
  if (!(inFlight && inFlight.generation === generation)) scheduleRefresh();
  return true;
}
