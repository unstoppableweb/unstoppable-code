import type { LedgerScopeRecord } from './store';
import { canonicalizeLedgerInstant } from './store/time';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import {
  drainLedgerScopeBeforePurge,
  getObservabilityService,
  ledgerJournal,
  ledgerLifecyclePersistence,
  requestLedgerSync,
  statLedgerDatabase,
  type ArchivedContainerKind,
  type ArchivedContainerManifest,
} from './host-ports';
import {
  invalidateLedgerOwnerEligibility,
  withLedgerOwnerAdmission,
  type LedgerOwnerEligibilityTarget,
} from './actor-directory';
import {
  getLedgerCallerBindingRegistry,
  type LedgerCallerBindingRegistry,
} from './caller-bindings';
import type { LedgerStoreClient } from './ledger-store-client';
import {
  archivedLedgerIncarnation,
  isSafeLedgerContainerId,
  workEntryLedgerIncarnation,
  worktreeLedgerIncarnation,
} from './lifecycle-containers';
import {
  DEFAULT_MAX_INTENTS,
  LedgerLifecycleIntentError,
  LedgerLifecycleIntentJournal,
  ledgerIncarnationKey,
  ledgerIntentGapCovers,
  ledgerIntentIdentity,
  type LedgerLifecycleIntent,
  type LedgerLifecycleIntentKey,
  type LedgerLifecycleIntentKind,
} from './lifecycle-intents';
import {
  ledgerContainerKey,
  worktreeSavedReferencesForContainer,
  worktreeSavedReferencesForIncarnation,
} from './scope-bindings';
import { getLedgerStoreClient } from './storage-client';
import { LedgerStorageHostError } from './storage-host';
import {
  registerLedgerSessionEndSink,
  type LedgerSessionEndTransition,
} from './session-end-sweep-ports';
import { LedgerSessionEndSweep } from './session-end-sweep';
import { DESKTOP_LEDGER_LIFECYCLE_PERSISTENCE } from './lifecycle-persistence';

export { DESKTOP_LEDGER_LIFECYCLE_PERSISTENCE };

export interface LedgerContainerIncarnation {
  readonly container: LedgerContainer;
  readonly containerCreatedAt: string;
}

export interface LedgerContainerArchivedOptions {
  readonly retained: boolean;
}

export function notifyLedgerContainerArchived(
  incarnation: LedgerContainerIncarnation,
  options: LedgerContainerArchivedOptions,
): void {
  try {
    getDesktopLedgerLifecycle().containerArchived(incarnation, options);
  } catch {}
}

export function notifyLedgerContainerRestored(
  archived: LedgerContainerIncarnation,
  restored: LedgerContainerIncarnation,
): void {
  try {
    getDesktopLedgerLifecycle().containerRestored(archived, restored);
  } catch {}
}

export function notifyLedgerContainerMoved(
  from: LedgerContainerIncarnation,
  to: LedgerContainerIncarnation,
): void {
  try {
    getDesktopLedgerLifecycle().containerMoved(from, to);
  } catch {}
}

export type LedgerIntentRecording = 'recorded' | 'not_needed' | 'not_durable';

export const LEDGER_INTENT_REFUSING_WAIT_MS = 5_000;

export interface LedgerIntentRecordOptions {
  readonly waitMs?: number;
}

export function recordLedgerRestoreIntent(
  archived: LedgerContainerIncarnation,
  restored: LedgerContainerIncarnation,
  options: LedgerIntentRecordOptions = {},
): Promise<LedgerIntentRecording> {
  return recordDesktopIntent('rebind', archived, restored, options.waitMs);
}

export function recordLedgerMoveIntent(
  from: LedgerContainerIncarnation,
  to: LedgerContainerIncarnation,
  options: LedgerIntentRecordOptions = {},
): Promise<LedgerIntentRecording> {
  return recordDesktopIntent('move', from, to, options.waitMs);
}

export function discardLedgerMoveIntent(
  from: LedgerContainerIncarnation,
  to: LedgerContainerIncarnation,
): void {
  try {
    getDesktopLedgerLifecycle().discardIntent({ kind: 'move', from, to });
  } catch {}
}

export interface LedgerWorkspaceCapture {
  readonly incarnations: readonly LedgerContainerIncarnation[];
}

export function captureLedgerWorkspaceIncarnations(
  workspaceId: string,
  archivedManifests: readonly ArchivedContainerManifest[],
): Promise<LedgerWorkspaceCapture | null> {
  try {
    return settleWithin(
      getDesktopLedgerLifecycle().captureWorkspace(
        workspaceId,
        archivedManifests,
      ),
      null,
      HOST_WAIT_MS,
    );
  } catch {
    return Promise.resolve(null);
  }
}

export function ledgerDatabaseMayExist(): Promise<boolean> {
  try {
    return settleWithin(
      getDesktopLedgerLifecycle().databaseMayExist(),
      true,
      HOST_WAIT_MS,
    );
  } catch {
    return Promise.resolve(true);
  }
}

export function notifyLedgerWorkspaceDeleted(
  capture: LedgerWorkspaceCapture | null,
): void {
  if (capture === null) return;
  try {
    getDesktopLedgerLifecycle().workspaceDeleted(capture);
  } catch {}
}

export function notifyLedgerContainerPurged(
  incarnation: LedgerContainerIncarnation,
): void {
  try {
    getDesktopLedgerLifecycle().containerPurged(incarnation);
  } catch {}
}

export type LedgerStartupPassOutcome = 'settled' | 'incomplete';

export function reconcileLedgerScopesAtStartup(): Promise<LedgerStartupPassOutcome> {
  try {
    return getDesktopLedgerLifecycle().reconcileAtStartup();
  } catch {
    return Promise.resolve('incomplete');
  }
}

export function whenLedgerLifecycleIdle(): Promise<void> {
  const lifecycleIdle = desktopLifecycle?.whenIdle();
  const sessionEndIdle = desktopSessionEndSweep?.whenIdle();
  if (lifecycleIdle === undefined) return sessionEndIdle ?? Promise.resolve();
  if (sessionEndIdle === undefined) return lifecycleIdle;
  return Promise.all([lifecycleIdle, sessionEndIdle]).then(
    (): void => undefined,
  );
}

export interface LedgerLifecycleCaches {
  forgetContainer(container: LedgerContainer): void;
  forgetLedger(ledgerId: string): void;
}

let desktopCaches: LedgerLifecycleCaches | undefined;

export function registerLedgerLifecycleCaches(
  caches: LedgerLifecycleCaches,
): void {
  desktopCaches = caches;
}

export type LedgerLifecycleOperation =
  | 'archive'
  | 'delete'
  | 'purge'
  | 'restore'
  | 'move'
  | 'workspace_deletion'
  | 'intent_journal'
  | 'reconcile'
  | 'session_end_sweep';

export interface LedgerLifecycleFailure {
  readonly operation: LedgerLifecycleOperation;
  readonly reason: string;
}

export type LedgerContainerRegistryKind = 'worktrees' | 'work_entries';

export type LedgerContainerRegistryRead =
  | {
      readonly status: 'ok';
      readonly createdAtById: ReadonlyMap<string, string>;
      readonly idBySavedReference: ReadonlyMap<string, string>;
      readonly rows: readonly {
        readonly id: string;
        readonly createdAt: string;
      }[];
    }
  | { readonly status: 'absent' }
  | { readonly status: 'unreadable' };

export interface LedgerArchivedContainerRecord {
  readonly kind: ArchivedContainerKind;
  readonly id: string;
  readonly projectId: string;
  readonly createdAt: string;
  readonly restoredTo: {
    readonly kind: ArchivedContainerKind;
    readonly id: string;
    readonly createdAt: string | null;
  } | null;
}

export type LedgerArchivedContainerRead =
  | { readonly status: 'absent' }
  | { readonly status: 'ok'; readonly record: LedgerArchivedContainerRecord }
  | { readonly status: 'unreadable' };

export interface LedgerLifecyclePersistence {
  readWorkspaceIndex(): Promise<ReadonlyMap<string, WorkspaceType> | null>;
  readContainerRegistry(
    registry: LedgerContainerRegistryKind,
    parentId: string,
  ): Promise<LedgerContainerRegistryRead>;
  readArchivedContainer(
    parentId: string,
    containerId: string,
  ): Promise<LedgerArchivedContainerRead>;
}

export interface LedgerLifecycleOptions {
  readonly store: () => LedgerStoreClient;
  readonly statDatabase: () => Promise<{ isFile(): boolean }>;
  readonly persistence: LedgerLifecyclePersistence;
  readonly caches: () => LedgerLifecycleCaches | undefined;
  readonly callerBindings: () => Pick<
    LedgerCallerBindingRegistry,
    'revokeWhere'
  >;
  readonly withOwnerAdmission: <T>(
    ledgerId: string,
    fn: () => Promise<T>,
  ) => Promise<T>;
  readonly invalidateOwnerEligibility: (
    target: LedgerOwnerEligibilityTarget,
  ) => void;
  readonly recordFailure: (failure: LedgerLifecycleFailure) => void;
  readonly drainOutbox?: (ledgerId: string) => Promise<void>;
  readonly requestSync?: () => void;
  readonly intents: LedgerLifecycleIntentJournal;
  readonly sessionEndSweep?: Pick<LedgerSessionEndSweep, 'replay' | 'whenIdle'>;
  readonly yieldToEventLoop?: () => Promise<void>;
  readonly batchSize?: number;
  readonly now?: () => Date;
}

const MISSING_PATH_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);
const PASS_ENDING_REASONS: ReadonlySet<string> = new Set([
  'STORAGE_UNAVAILABLE',
  'WRITER_UNAVAILABLE',
  'UNSUPPORTED_SCHEMA',
]);
const DEFAULT_BATCH_SIZE = 100;
const HOST_WAIT_MS = 500;
const FINAL_INTENT_REASONS: ReadonlySet<string> = new Set([
  'FORBIDDEN',
  'INVALID_INPUT',
  'NOT_FOUND',
  'SCOPE_RETIRED',
]);
const MAX_INTENT_CHAIN_HOPS = DEFAULT_MAX_INTENTS;
const MAX_REPLAY_ROUNDS = 4 * DEFAULT_MAX_INTENTS;
const CODE_WORKSPACE_TYPES: readonly WorkspaceType[] = [
  'single-repo',
  'multi-repo',
];

class LedgerLifecycleError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`Ledger lifecycle step refused: ${reason}`);
    this.name = 'LedgerLifecycleError';
    this.reason = reason;
  }
}

function systemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

function fileSystemErrorCode(error: unknown): string | null {
  const code = systemErrorCode(error);
  return code !== undefined && /^E[A-Z0-9]+$/.test(code) ? code : null;
}

function isMissingPath(error: unknown): boolean {
  const code = fileSystemErrorCode(error);
  return code !== null && MISSING_PATH_CODES.has(code);
}

function failureReason(error: unknown): string {
  if (error instanceof LedgerStorageHostError) return error.reason;
  if (error instanceof LedgerLifecycleError) return error.reason;
  if (error instanceof LedgerLifecycleIntentError) return error.reason;
  return fileSystemErrorCode(error) ?? 'UNEXPECTED';
}

function noop(): void {}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(() => resolve());
  });
}

function settleWithin<T>(
  work: Promise<T>,
  fallback: T,
  milliseconds: number,
): Promise<T> {
  let cancel = (): void => undefined;
  const timeout = new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), milliseconds);
    cancel = (): void => clearTimeout(timer);
  });
  return Promise.race([work.catch((): T => fallback), timeout]).finally(() =>
    cancel(),
  );
}

function snapshotIncarnation(
  incarnation: LedgerContainerIncarnation,
): LedgerContainerIncarnation {
  return {
    container: { ...incarnation.container },
    containerCreatedAt: incarnation.containerCreatedAt,
  };
}

interface LedgerContainerLocation {
  readonly parentId: string;
  readonly itemId: string;
  readonly registry: LedgerContainerRegistryKind;
  readonly archiveKind: ArchivedContainerKind;
  readonly workspaceTypes: readonly WorkspaceType[] | null;
}

function locateContainer(container: LedgerContainer): LedgerContainerLocation {
  switch (container.kind) {
    case 'code_worktree':
      return {
        parentId: container.workspaceId,
        itemId: container.worktreeId,
        registry: 'worktrees',
        archiveKind: 'worktree',
        workspaceTypes: CODE_WORKSPACE_TYPES,
      };
    case 'cowork_entry':
      return {
        parentId: container.workspaceId,
        itemId: container.entryId,
        registry: 'work_entries',
        archiveKind: 'work-entry',
        workspaceTypes: ['cowork'],
      };
    case 'advisor_entry':
      return {
        parentId: container.appWorkspaceId,
        itemId: container.entryId,
        registry: 'work_entries',
        archiveKind: 'work-entry',
        workspaceTypes: null,
      };
    case 'global':
      throw new LedgerLifecycleError('GLOBAL_SCOPE');
  }
}

function withItemId(
  container: LedgerContainer,
  itemId: string,
): LedgerContainer {
  switch (container.kind) {
    case 'code_worktree':
      return { ...container, worktreeId: itemId };
    case 'cowork_entry':
      return { ...container, entryId: itemId };
    case 'advisor_entry':
      return { ...container, entryId: itemId };
    case 'global':
      throw new LedgerLifecycleError('GLOBAL_SCOPE');
  }
}

function isSameIncarnation(
  left: LedgerScopeRecord,
  right: LedgerScopeRecord,
): boolean {
  return (
    ledgerContainerKey(left.scope.container) ===
      ledgerContainerKey(right.scope.container) &&
    left.containerCreatedAt === right.containerCreatedAt
  );
}

function isSameInstant(
  persisted: string | undefined,
  canonical: string,
): boolean | null {
  if (persisted === undefined) return false;
  const instant = canonicalizeLedgerInstant(persisted);
  return instant === null ? null : instant === canonical;
}

type LedgerContainerPresence =
  | { readonly kind: 'live' }
  | {
      readonly kind: 'archived';
      readonly restoredTo: LedgerContainerIncarnation | null;
    }
  | { readonly kind: 'gone' }
  | { readonly kind: 'unknown' };

const LIVE: LedgerContainerPresence = { kind: 'live' };
const GONE: LedgerContainerPresence = { kind: 'gone' };
const UNKNOWN: LedgerContainerPresence = { kind: 'unknown' };
const UNREADABLE_REGISTRY: LedgerContainerRegistryRead = {
  status: 'unreadable',
};
const UNREADABLE_ARCHIVE: LedgerArchivedContainerRead = {
  status: 'unreadable',
};

interface LedgerPresenceReads {
  readonly persistence: LedgerLifecyclePersistence;
  workspaceIndex(): Promise<ReadonlyMap<string, WorkspaceType> | null>;
}

async function readRegistrySafely(
  persistence: LedgerLifecyclePersistence,
  registry: LedgerContainerRegistryKind,
  parentId: string,
): Promise<LedgerContainerRegistryRead> {
  try {
    return await persistence.readContainerRegistry(registry, parentId);
  } catch {
    return UNREADABLE_REGISTRY;
  }
}

async function readArchiveSafely(
  persistence: LedgerLifecyclePersistence,
  location: LedgerContainerLocation,
): Promise<LedgerArchivedContainerRead> {
  try {
    return await persistence.readArchivedContainer(
      location.parentId,
      location.itemId,
    );
  } catch {
    return UNREADABLE_ARCHIVE;
  }
}

function provenRestoreDestination(
  container: LedgerContainer,
  record: LedgerArchivedContainerRecord,
  registry: LedgerContainerRegistryRead,
): LedgerContainerIncarnation | null {
  const destination = record.restoredTo;
  if (
    destination === null ||
    destination.createdAt === null ||
    destination.kind !== record.kind ||
    !isSafeLedgerContainerId(destination.id) ||
    registry.status !== 'ok'
  ) {
    return null;
  }
  const createdAt = canonicalizeLedgerInstant(destination.createdAt);
  if (
    createdAt === null ||
    isSameInstant(registry.createdAtById.get(destination.id), createdAt) !==
      true
  ) {
    return null;
  }
  return {
    container: withItemId(container, destination.id),
    containerCreatedAt: destination.createdAt,
  };
}

async function isRemovalProven(
  location: LedgerContainerLocation,
  registry: LedgerContainerRegistryRead,
  reads: LedgerPresenceReads,
): Promise<boolean> {
  if (location.workspaceTypes === null) return registry.status === 'ok';
  const index = await reads.workspaceIndex();
  if (index === null) return false;
  const type = index.get(location.parentId);
  if (type === undefined) return true;
  if (!location.workspaceTypes.includes(type)) return false;
  return registry.status === 'ok';
}

function isListed(
  registry: LedgerContainerRegistryRead,
  location: LedgerContainerLocation,
  createdAt: string,
): boolean | null {
  if (registry.status === 'unreadable') return null;
  if (registry.status === 'absent') return false;
  return isSameInstant(registry.createdAtById.get(location.itemId), createdAt);
}

function archivedRecordOf(
  archive: LedgerArchivedContainerRead,
  location: LedgerContainerLocation,
  createdAt: string,
): LedgerArchivedContainerRecord | 'absent' | null {
  if (archive.status !== 'ok') {
    return archive.status === 'absent' ? 'absent' : null;
  }
  const record = archive.record;
  if (
    record.kind !== location.archiveKind ||
    record.id !== location.itemId ||
    record.projectId !== location.parentId
  ) {
    return null;
  }
  const same = isSameInstant(record.createdAt, createdAt);
  if (same === null) return null;
  return same ? record : 'absent';
}

function classifyLedgerScope(
  scope: LedgerScopeRecord,
  reads: LedgerPresenceReads,
): Promise<LedgerContainerPresence> {
  return classifyIncarnation(
    {
      container: scope.scope.container,
      containerCreatedAt: scope.containerCreatedAt,
    },
    reads,
  );
}

async function classifyIncarnation(
  incarnation: LedgerContainerIncarnation,
  reads: LedgerPresenceReads,
): Promise<LedgerContainerPresence> {
  const container = incarnation.container;
  const location = locateContainer(container);
  const createdAt = canonicalizeLedgerInstant(incarnation.containerCreatedAt);
  if (
    createdAt === null ||
    !isSafeLedgerContainerId(location.parentId) ||
    !isSafeLedgerContainerId(location.itemId)
  ) {
    return UNKNOWN;
  }
  const registry = await readRegistrySafely(
    reads.persistence,
    location.registry,
    location.parentId,
  );
  const live = isListed(registry, location, createdAt);
  if (live === null) return UNKNOWN;
  const archived = archivedRecordOf(
    await readArchiveSafely(reads.persistence, location),
    location,
    createdAt,
  );
  if (archived === null) return UNKNOWN;
  if (archived !== 'absent') {
    if (live) return UNKNOWN;
    return {
      kind: 'archived',
      restoredTo: provenRestoreDestination(container, archived, registry),
    };
  }
  if (live) return LIVE;
  return (await isRemovalProven(location, registry, reads)) ? GONE : UNKNOWN;
}

type LedgerRelocation =
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'moved';
      readonly destination: LedgerContainerIncarnation;
    };

const NOT_RELOCATED: LedgerRelocation = { kind: 'none' };
const RELOCATION_UNKNOWN: LedgerRelocation = { kind: 'unknown' };

type LedgerSettleOutcome =
  | { readonly kind: 'settled' }
  | {
      readonly kind: 'hold';
      readonly containers: readonly LedgerContainer[];
    };

const SETTLED: LedgerSettleOutcome = { kind: 'settled' };

type LedgerChainedSettle =
  | { readonly kind: 'decided'; readonly outcome: LedgerSettleOutcome }
  | { readonly kind: 'unchained'; readonly scope: LedgerScopeRecord };

const DECIDED: LedgerChainedSettle = { kind: 'decided', outcome: SETTLED };

function heldKeys(containers: readonly LedgerContainer[]): ReadonlySet<string> {
  return new Set(containers.map((container) => ledgerContainerKey(container)));
}

type LedgerWorktreeContainer = Extract<
  LedgerContainer,
  { kind: 'code_worktree' }
>;

function listedElsewhere(
  registry: LedgerContainerRegistryRead,
  container: LedgerWorktreeContainer,
  workspaceId: string,
  createdAt: string,
): LedgerContainerIncarnation | 'none' | null {
  if (registry.status === 'unreadable') return null;
  if (registry.status === 'absent') return 'none';
  const same = isSameInstant(
    registry.createdAtById.get(container.worktreeId),
    createdAt,
  );
  if (same === null) return null;
  if (!same) return 'none';
  const worktreeId = registry.idBySavedReference.get(container.worktreeId);
  if (worktreeId === undefined) return null;
  return worktreeLedgerIncarnation(workspaceId, {
    uuid: worktreeId,
    createdAt,
  });
}

async function listRelocationCandidates(
  container: LedgerWorktreeContainer,
  containerCreatedAt: string,
  persistence: LedgerLifecyclePersistence,
): Promise<LedgerContainerIncarnation[] | null> {
  const createdAt = canonicalizeLedgerInstant(containerCreatedAt);
  if (createdAt === null) return null;
  const index = await persistence.readWorkspaceIndex().catch((): null => null);
  if (index === null) return null;
  const candidates: LedgerContainerIncarnation[] = [];
  for (const [workspaceId, type] of Array.from(index)) {
    if (
      workspaceId === container.workspaceId ||
      !CODE_WORKSPACE_TYPES.includes(type)
    ) {
      continue;
    }
    if (!isSafeLedgerContainerId(workspaceId)) return null;
    const listing = listedElsewhere(
      await readRegistrySafely(persistence, 'worktrees', workspaceId),
      container,
      workspaceId,
      createdAt,
    );
    if (listing === null) return null;
    if (listing !== 'none') candidates.push(listing);
  }
  return candidates;
}

class LedgerLifecycleQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly holders = new Map<string, number>();
  private readonly inFlight = new Set<Promise<void>>();

  run<T>(keys: readonly string[], task: () => Promise<T>): Promise<T> {
    const unique = Array.from(new Set(keys));
    const previous = unique.map(
      (key): Promise<void> => this.tails.get(key) ?? Promise.resolve(),
    );
    for (const key of unique) {
      this.holders.set(key, (this.holders.get(key) ?? 0) + 1);
    }
    const result = Promise.all(previous).then(() => task());
    const tail = result.then(noop, noop);
    for (const key of unique) this.tails.set(key, tail);
    this.inFlight.add(tail);
    void tail.then((): void => {
      this.inFlight.delete(tail);
      for (const key of unique) {
        const remaining = (this.holders.get(key) ?? 1) - 1;
        if (remaining > 0) this.holders.set(key, remaining);
        else this.holders.delete(key);
        if (this.tails.get(key) === tail) this.tails.delete(key);
      }
    });
    return result;
  }

  isContended(key: string): boolean {
    return (this.holders.get(key) ?? 0) > 1;
  }

  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.all(this.inFlight);
    }
  }
}

interface LedgerLifecycleStep {
  readonly operation: LedgerLifecycleOperation;
  readonly store: LedgerStoreClient;
}

function intentOperation(
  kind: LedgerLifecycleIntentKind,
): LedgerLifecycleOperation {
  return kind === 'rebind' ? 'restore' : 'move';
}

function registryRows(
  registry: LedgerContainerRegistryRead,
): readonly (readonly [string, string])[] {
  return registry.status === 'ok'
    ? registry.rows.map((row): readonly [string, string] => [
        row.id,
        row.createdAt,
      ])
    : [];
}

function findScopeForIncarnation(
  store: LedgerStoreClient,
  incarnation: LedgerContainerIncarnation,
): Promise<LedgerScopeRecord | null> {
  return store.findScope({
    container: incarnation.container,
    containerCreatedAt: incarnation.containerCreatedAt,
    worktreeSavedReferences: worktreeSavedReferencesForIncarnation(incarnation),
  });
}

function findScopesForContainer(
  store: LedgerStoreClient,
  container: LedgerContainer,
  worktreeSavedReferences = worktreeSavedReferencesForContainer(container),
): Promise<LedgerScopeRecord[]> {
  return store.findContainerScopes({ container, worktreeSavedReferences });
}

function incarnationOf(scope: LedgerScopeRecord): LedgerContainerIncarnation {
  return {
    container: scope.scope.container,
    containerCreatedAt: scope.containerCreatedAt,
  };
}

interface LedgerIntentHop {
  readonly intent: LedgerLifecycleIntent;
  readonly identity: string;
  readonly fromKey: string;
  readonly toKey: string;
}

interface LedgerIntentChains {
  readonly hops: readonly LedgerIntentHop[];
  readonly incarnations: ReadonlyMap<string, LedgerContainerIncarnation>;
}

const intentHops = new WeakMap<LedgerLifecycleIntent, LedgerIntentHop>();

function hopOf(intent: LedgerLifecycleIntent): LedgerIntentHop {
  const known = intentHops.get(intent);
  if (known !== undefined) return known;
  const hop: LedgerIntentHop = {
    intent,
    identity: ledgerIntentIdentity(intent),
    fromKey: ledgerIncarnationKey(intent.from),
    toKey: ledgerIncarnationKey(intent.to),
  };
  intentHops.set(intent, hop);
  return hop;
}

function connectedIntents(
  intents: readonly LedgerLifecycleIntent[],
  seeds: readonly LedgerContainerIncarnation[],
): LedgerIntentChains {
  const hops = intents
    .filter((intent) => intent.conflicted !== true)
    .map(hopOf);
  const reached = new Set(seeds.map((seed) => ledgerIncarnationKey(seed)));
  const connected = new Set<LedgerIntentHop>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const hop of hops) {
      if (
        connected.has(hop) ||
        (!reached.has(hop.fromKey) && !reached.has(hop.toKey))
      ) {
        continue;
      }
      connected.add(hop);
      reached.add(hop.fromKey);
      reached.add(hop.toKey);
      grew = true;
    }
  }
  const chained = hops.filter((hop) => connected.has(hop));
  const incarnations = new Map<string, LedgerContainerIncarnation>();
  for (const hop of chained) {
    if (!incarnations.has(hop.fromKey)) {
      incarnations.set(hop.fromKey, hop.intent.from);
    }
    if (!incarnations.has(hop.toKey)) {
      incarnations.set(hop.toKey, hop.intent.to);
    }
  }
  return { hops: chained, incarnations };
}

function chainContainers(chains: LedgerIntentChains): LedgerContainer[] {
  return Array.from(
    chains.incarnations.values(),
    (incarnation) => incarnation.container,
  );
}

function isHeld(
  chains: LedgerIntentChains,
  held: ReadonlySet<string>,
): boolean {
  return chainContainers(chains).every((container) =>
    held.has(ledgerContainerKey(container)),
  );
}

function isSameHops(
  left: readonly LedgerIntentHop[],
  right: readonly LedgerIntentHop[],
): boolean {
  const identities = new Set(right.map((hop) => hop.identity));
  return (
    left.length === right.length &&
    left.every((hop) => identities.has(hop.identity))
  );
}

function arrivalPosition(
  hops: readonly LedgerIntentHop[],
  key: string,
): number {
  let position = -1;
  hops.forEach((hop, index) => {
    if (hop.toKey === key) position = index;
  });
  return position;
}

function departurePosition(
  hops: readonly LedgerIntentHop[],
  key: string,
): number {
  const position = hops.findIndex((hop) => hop.fromKey === key);
  return position < 0 ? hops.length : position;
}

interface LedgerChainEnd {
  readonly incarnation: LedgerContainerIncarnation;
  readonly archived: boolean;
  readonly arrival: number;
}

type LedgerChainOutcome =
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'ends';
      readonly ends: ReadonlyMap<string, LedgerChainEnd>;
    };

const CHAIN_UNKNOWN: LedgerChainOutcome = { kind: 'unknown' };

function endingAt(key: string, end: LedgerChainEnd): LedgerChainOutcome {
  return { kind: 'ends', ends: new Map([[key, end]]) };
}

function mayHaveLeft(
  kind: LedgerLifecycleIntentKind,
  presence: LedgerContainerPresence,
): boolean {
  if (presence.kind === 'gone') return true;
  return kind === 'rebind' && presence.kind === 'archived';
}

class LedgerChainWalk {
  private readonly hops: readonly LedgerIntentHop[];
  private readonly presence: ReadonlyMap<string, LedgerContainerPresence>;
  private readonly onward: LedgerChainOutcome[] = [];

  constructor(
    hops: readonly LedgerIntentHop[],
    presence: ReadonlyMap<string, LedgerContainerPresence>,
  ) {
    this.hops = hops;
    this.presence = presence;
    for (let index = hops.length - 1; index >= 0; index -= 1) {
      const hop = hops[index];
      this.onward[index] = this.leadsFrom(hop.toKey, hop.intent.to, index);
    }
  }

  from(start: LedgerContainerIncarnation): LedgerChainOutcome {
    return this.leadsFrom(ledgerIncarnationKey(start), start, -1);
  }

  private leadsFrom(
    key: string,
    incarnation: LedgerContainerIncarnation,
    position: number,
  ): LedgerChainOutcome {
    const presence = this.presence.get(key) ?? UNKNOWN;
    if (presence.kind === 'unknown') return CHAIN_UNKNOWN;
    if (presence.kind === 'live') {
      return endingAt(key, { incarnation, archived: false, arrival: position });
    }
    const ends = new Map<string, LedgerChainEnd>();
    for (let next = position + 1; next < this.hops.length; next += 1) {
      const hop = this.hops[next];
      if (hop.fromKey !== key || !mayHaveLeft(hop.intent.kind, presence)) {
        continue;
      }
      const onward = this.onward[next];
      if (onward.kind === 'unknown') return CHAIN_UNKNOWN;
      onward.ends.forEach((end, endKey) => {
        const known = ends.get(endKey);
        if (known === undefined || end.arrival < known.arrival) {
          ends.set(endKey, end);
        }
      });
    }
    if (ends.size > 0 || presence.kind === 'gone') {
      return { kind: 'ends', ends };
    }
    return endingAt(key, { incarnation, archived: true, arrival: position });
  }
}

interface LedgerChainMove {
  readonly scope: LedgerScopeRecord;
  readonly end: LedgerChainEnd;
  readonly sourceGone: boolean;
  readonly arrival: number;
  readonly departure: number;
}

function compareChainMoves(
  left: LedgerChainMove,
  right: LedgerChainMove,
): number {
  if (left.end.arrival !== right.end.arrival) {
    return left.end.arrival - right.end.arrival;
  }
  if (left.arrival !== right.arrival) return right.arrival - left.arrival;
  return left.departure - right.departure;
}

export class LedgerLifecycle {
  private readonly options: LedgerLifecycleOptions;
  private readonly queue = new LedgerLifecycleQueue();
  private databaseFound = false;
  private startupPass: Promise<LedgerStartupPassOutcome> | undefined;
  private journalGapReported = false;
  private readonly hostWork = new Set<Promise<unknown>>();
  private readonly intentWrites = new Map<string, Promise<void>>();

  constructor(options: LedgerLifecycleOptions) {
    this.options = options;
  }

  containerArchived(
    incarnation: LedgerContainerIncarnation,
    options: LedgerContainerArchivedOptions,
  ): void {
    try {
      const archived = snapshotIncarnation(incarnation);
      const retained = options.retained;
      this.dispatch(
        retained ? 'archive' : 'delete',
        [archived.container],
        (step) => this.onArchived(step, archived, retained),
      );
    } catch (error) {
      this.fail('archive', error);
    }
  }

  containerRestored(
    archived: LedgerContainerIncarnation,
    restored: LedgerContainerIncarnation,
  ): void {
    try {
      const from = snapshotIncarnation(archived);
      const to = snapshotIncarnation(restored);
      this.dispatch('restore', [from.container, to.container], (step) =>
        this.applyingIntent(step, { kind: 'rebind', from, to }, () =>
          this.onRestored(step, from, to),
        ),
      );
    } catch (error) {
      this.fail('restore', error);
    }
  }

  containerMoved(
    from: LedgerContainerIncarnation,
    to: LedgerContainerIncarnation,
  ): void {
    try {
      const source = snapshotIncarnation(from);
      const destination = snapshotIncarnation(to);
      this.dispatch('move', [source.container, destination.container], (step) =>
        this.applyingIntent(
          step,
          { kind: 'move', from: source, to: destination },
          () => this.onMoved(step, source, destination),
        ),
      );
    } catch (error) {
      this.fail('move', error);
    }
  }

  recordIntent(
    intent: LedgerLifecycleIntentKey,
  ): Promise<LedgerIntentRecording> {
    const operation = intentOperation(intent.kind);
    try {
      const recorded: LedgerLifecycleIntent = {
        kind: intent.kind,
        from: snapshotIncarnation(intent.from),
        to: snapshotIncarnation(intent.to),
        recordedAt: (this.options.now?.() ?? new Date()).toISOString(),
      };
      return this.trackHostWork(
        this.orderIntentWrite(
          recorded,
          async (): Promise<LedgerIntentRecording> => {
            const database = await this.databaseState(operation);
            if (database === 'missing') return 'not_needed';
            if (database === 'unknown') return 'not_durable';
            if ((await this.options.intents.add(recorded)) === 'full') {
              this.record('intent_journal', 'FULL');
              return 'not_durable';
            }
            return 'recorded';
          },
        ).catch((error: unknown): LedgerIntentRecording => {
          this.fail(operation, error);
          return 'not_durable';
        }),
      );
    } catch (error) {
      this.fail(operation, error);
      return Promise.resolve('not_durable');
    }
  }

  discardIntent(intent: LedgerLifecycleIntentKey): void {
    const operation = intentOperation(intent.kind);
    try {
      const discarded: LedgerLifecycleIntentKey = {
        kind: intent.kind,
        from: snapshotIncarnation(intent.from),
        to: snapshotIncarnation(intent.to),
      };
      void this.trackHostWork(
        this.orderIntentWrite(discarded, async (): Promise<void> => {
          if (!(await this.databaseExists(operation))) return;
          await this.options.intents.remove(discarded);
        }).catch((error: unknown): void => this.fail(operation, error)),
      );
    } catch (error) {
      this.fail(operation, error);
    }
  }

  captureWorkspace(
    workspaceId: string,
    archivedManifests: readonly ArchivedContainerManifest[],
  ): Promise<LedgerWorkspaceCapture | null> {
    return this.trackHostWork(
      this.readWorkspaceIncarnations(workspaceId, archivedManifests).catch(
        (error: unknown): null => {
          this.fail('workspace_deletion', error);
          return null;
        },
      ),
    );
  }

  workspaceDeleted(capture: LedgerWorkspaceCapture): void {
    for (const incarnation of capture.incarnations) {
      try {
        const deleted = snapshotIncarnation(incarnation);
        this.dispatch('workspace_deletion', [deleted.container], (step) =>
          this.onContainerDeleted(step, deleted),
        );
      } catch (error) {
        this.fail('workspace_deletion', error);
      }
    }
  }

  containerPurged(incarnation: LedgerContainerIncarnation): void {
    try {
      const purged = snapshotIncarnation(incarnation);
      this.dispatch('purge', [purged.container], (step) =>
        this.onPurged(step, purged),
      );
    } catch (error) {
      this.fail('purge', error);
    }
  }

  reconcileAtStartup(): Promise<LedgerStartupPassOutcome> {
    this.startupPass ??= this.runStartupPass().catch(
      (error: unknown): LedgerStartupPassOutcome => {
        this.fail('reconcile', error);
        return 'incomplete';
      },
    );
    return this.startupPass;
  }

  databaseMayExist(): Promise<boolean> {
    return this.trackHostWork(
      this.databaseState('delete').then(
        (state): boolean => state !== 'missing',
        (): boolean => true,
      ),
    );
  }

  async whenIdle(): Promise<void> {
    if (this.startupPass !== undefined) await this.startupPass;
    while (this.hostWork.size > 0) {
      await Promise.all(this.hostWork);
    }
    await this.queue.whenIdle();
    await this.options.sessionEndSweep?.whenIdle();
  }

  private dispatch(
    operation: LedgerLifecycleOperation,
    containers: readonly LedgerContainer[],
    work: (step: LedgerLifecycleStep) => Promise<void>,
  ): void {
    const keys = containers.map((container) => ledgerContainerKey(container));
    const task = this.queue.run(keys, async (): Promise<void> => {
      if (!(await this.databaseExists(operation))) return;
      await work({ operation, store: this.options.store() });
    });
    void task.catch((error: unknown): void => this.fail(operation, error));
  }

  private orderIntentWrite<T>(
    intent: LedgerLifecycleIntentKey,
    write: () => Promise<T>,
  ): Promise<T> {
    const identity = ledgerIntentIdentity(intent);
    const previous = this.intentWrites.get(identity) ?? Promise.resolve();
    const result = previous.then(write);
    const settled = result.then(
      (): void => undefined,
      (): void => undefined,
    );
    this.intentWrites.set(identity, settled);
    void settled.then((): void => {
      if (this.intentWrites.get(identity) === settled) {
        this.intentWrites.delete(identity);
      }
    });
    return result;
  }

  private trackHostWork<T>(work: Promise<T>): Promise<T> {
    this.hostWork.add(work);
    const settled = (): void => {
      this.hostWork.delete(work);
    };
    void work.then(settled, settled);
    return work;
  }

  private async readWorkspaceIncarnations(
    workspaceId: string,
    archivedManifests: readonly ArchivedContainerManifest[],
  ): Promise<LedgerWorkspaceCapture | null> {
    if (!isSafeLedgerContainerId(workspaceId)) return null;
    if (!(await this.databaseExists('workspace_deletion'))) return null;
    const persistence = this.options.persistence;
    const [worktrees, entries] = await Promise.all([
      readRegistrySafely(persistence, 'worktrees', workspaceId),
      readRegistrySafely(persistence, 'work_entries', workspaceId),
    ]);
    const incarnations: LedgerContainerIncarnation[] = [];
    const storageKeys = new Map<string, string>();
    if (worktrees.status === 'ok')
      for (const [reference, id] of worktrees.idBySavedReference)
        if (reference !== id) storageKeys.set(id, reference);
    for (const [id, createdAt] of registryRows(worktrees)) {
      const storageKey = storageKeys.get(id);
      incarnations.push(
        worktreeLedgerIncarnation(workspaceId, {
          uuid: id,
          ...(storageKey === undefined ? {} : { storageKey }),
          createdAt,
        }),
      );
    }
    for (const [id, createdAt] of registryRows(entries)) {
      incarnations.push(
        workEntryLedgerIncarnation(workspaceId, { id, createdAt }),
      );
    }
    for (const manifest of archivedManifests) {
      incarnations.push(archivedLedgerIncarnation(manifest));
    }
    return { incarnations };
  }

  private async onArchived(
    step: LedgerLifecycleStep,
    incarnation: LedgerContainerIncarnation,
    retained: boolean,
  ): Promise<void> {
    const scope = await findScopeForIncarnation(step.store, incarnation);
    if (scope === null) return;
    if (!retained || scope.lifecycleState === 'retirement_pending') {
      await this.retireScope(step, scope);
      return;
    }
    await this.archiveScope(step, scope);
  }

  private async onPurged(
    step: LedgerLifecycleStep,
    incarnation: LedgerContainerIncarnation,
  ): Promise<void> {
    const scope = await findScopeForIncarnation(step.store, incarnation);
    if (scope !== null) await this.retireScope(step, scope);
  }

  private async onRestored(
    step: LedgerLifecycleStep,
    archived: LedgerContainerIncarnation,
    restored: LedgerContainerIncarnation,
  ): Promise<boolean | 'kept'> {
    const createdAt = canonicalizeLedgerInstant(archived.containerCreatedAt);
    if (createdAt === null) throw new LedgerLifecycleError('INVALID_INPUT');
    const matches = (
      await findScopesForContainer(
        step.store,
        archived.container,
        worktreeSavedReferencesForIncarnation(archived),
      )
    ).filter(
      (scope) =>
        canonicalizeLedgerInstant(scope.containerCreatedAt) === createdAt,
    );
    if (matches.length !== 1) return false;
    const [scope] = matches;
    if (scope.lifecycleState !== 'archived') {
      throw new LedgerLifecycleError('SCOPE_NOT_ARCHIVED');
    }
    if (await this.hasOtherLedger(step, scope, restored)) {
      await this.keepConflictedRestore(step, archived, restored);
      return 'kept';
    }
    try {
      await this.rebindScope(step, scope, restored);
    } catch (error) {
      if (
        failureReason(error) !== 'FORBIDDEN' ||
        !(await this.hasOtherLedger(step, scope, restored))
      ) {
        throw error;
      }
      await this.keepConflictedRestore(step, archived, restored);
      return 'kept';
    }
    return true;
  }

  private async hasOtherLedger(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
    target: LedgerContainerIncarnation,
  ): Promise<boolean> {
    const occupant = await findScopeForIncarnation(step.store, target);
    return (
      occupant !== null && occupant.scope.ledgerId !== scope.scope.ledgerId
    );
  }

  private async keepConflictedRestore(
    step: LedgerLifecycleStep,
    archived: LedgerContainerIncarnation,
    restored: LedgerContainerIncarnation,
  ): Promise<void> {
    this.record(step.operation, 'DESTINATION_HAS_SCOPE');
    const kept = await this.options.intents.markConflicted(
      { kind: 'rebind', from: archived, to: restored },
      (this.options.now?.() ?? new Date()).toISOString(),
    );
    if (kept === 'full') this.record('intent_journal', 'FULL');
  }

  private async onMoved(
    step: LedgerLifecycleStep,
    from: LedgerContainerIncarnation,
    to: LedgerContainerIncarnation,
  ): Promise<boolean> {
    if (
      from.container.kind !== to.container.kind ||
      canonicalizeLedgerInstant(from.containerCreatedAt) === null ||
      canonicalizeLedgerInstant(to.containerCreatedAt) === null
    ) {
      throw new LedgerLifecycleError('INVALID_INPUT');
    }
    const scope = await findScopeForIncarnation(step.store, from);
    if (scope === null) return false;
    await this.moveUnlessOccupied(step, scope, to, async () => {
      const source = await classifyIncarnation(from, this.presenceReads());
      return source.kind === 'gone';
    });
    return true;
  }

  private async moveUnlessOccupied(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
    to: LedgerContainerIncarnation,
    isSourceGone: () => Promise<boolean>,
  ): Promise<LedgerScopeRecord | null> {
    const occupant = await findScopeForIncarnation(step.store, to);
    if (occupant?.scope.ledgerId === scope.scope.ledgerId) return occupant;
    if (occupant === null) return this.moveScope(step, scope, to);
    if (scope.lifecycleState !== 'archived' && (await isSourceGone())) {
      await this.retireScope(step, scope);
      return null;
    }
    this.record(step.operation, 'DESTINATION_HAS_SCOPE');
    return null;
  }

  private async applyingIntent(
    step: LedgerLifecycleStep,
    intent: LedgerLifecycleIntentKey,
    work: () => Promise<boolean | 'kept'>,
  ): Promise<void> {
    let carried: boolean | 'kept';
    try {
      carried = await work();
    } catch (error) {
      if (FINAL_INTENT_REASONS.has(failureReason(error))) {
        await this.forgetIntent(step, intent);
      }
      throw error;
    }
    if (carried === 'kept') return;
    if (!carried && (await this.continuesPendingChain(intent))) return;
    await this.forgetIntent(step, intent);
  }

  private async continuesPendingChain(
    intent: LedgerLifecycleIntentKey,
  ): Promise<boolean> {
    const journal = await this.options.intents.read();
    if (journal.status !== 'ok') return true;
    const source = ledgerIncarnationKey(intent.from);
    return journal.intents.some(
      (pending) =>
        pending.conflicted !== true &&
        ledgerIncarnationKey(pending.to) === source,
    );
  }

  private async forgetIntent(
    step: LedgerLifecycleStep,
    intent: LedgerLifecycleIntentKey,
  ): Promise<void> {
    try {
      await this.options.intents.remove(intent);
    } catch (error) {
      this.fail(step.operation, error);
    }
  }

  private async resolveIntentChains(
    step: LedgerLifecycleStep,
    chains: LedgerIntentChains,
  ): Promise<boolean> {
    if (chains.hops.length > MAX_INTENT_CHAIN_HOPS) {
      throw new LedgerLifecycleError('INTENT_CHAIN_TOO_LONG');
    }
    const scopes = await this.scopesOnChains(step, chains);
    if (scopes.length > 0) {
      const moves = await this.planChainMoves(chains, scopes);
      if (moves === null) return false;
      for (const move of moves) await this.applyChainMove(step, move, chains);
    }
    const journal = await this.options.intents.read();
    if (journal.status !== 'ok') return false;
    const current = connectedIntents(
      journal.intents,
      Array.from(chains.incarnations.values()),
    );
    if (!isSameHops(current.hops, chains.hops)) return false;
    await this.options.intents.removeAll(chains.hops.map((hop) => hop.intent));
    return true;
  }

  private async scopesOnChains(
    step: LedgerLifecycleStep,
    chains: LedgerIntentChains,
  ): Promise<LedgerScopeRecord[]> {
    const scopes: LedgerScopeRecord[] = [];
    for (const incarnation of Array.from(chains.incarnations.values())) {
      const scope = await findScopeForIncarnation(step.store, incarnation);
      if (scope !== null && scope.lifecycleState !== 'retirement_pending') {
        scopes.push(scope);
      }
    }
    return scopes;
  }

  private async planChainMoves(
    chains: LedgerIntentChains,
    scopes: readonly LedgerScopeRecord[],
  ): Promise<LedgerChainMove[] | null> {
    const reads = this.presenceReads();
    const presence = new Map<string, LedgerContainerPresence>();
    for (const [key, incarnation] of Array.from(chains.incarnations)) {
      presence.set(key, await classifyIncarnation(incarnation, reads));
    }
    const walk = new LedgerChainWalk(chains.hops, presence);
    const moves: LedgerChainMove[] = [];
    for (const scope of scopes) {
      const start = incarnationOf(scope);
      const outcome = walk.from(start);
      if (outcome.kind === 'unknown') return null;
      const ends = Array.from(outcome.ends.values());
      if (ends.length > 1) {
        throw new LedgerLifecycleError('INTENT_CHAIN_AMBIGUOUS');
      }
      const startKey = ledgerIncarnationKey(start);
      const end = ends.find(
        (candidate) => ledgerIncarnationKey(candidate.incarnation) !== startKey,
      );
      if (end === undefined) continue;
      moves.push({
        scope,
        end,
        sourceGone: presence.get(startKey)?.kind === 'gone',
        arrival: arrivalPosition(chains.hops, startKey),
        departure: departurePosition(chains.hops, startKey),
      });
    }
    return moves.sort(compareChainMoves);
  }

  private async applyChainMove(
    step: LedgerLifecycleStep,
    move: LedgerChainMove,
    chains: LedgerIntentChains,
  ): Promise<void> {
    const scope = await step.store.getScope(move.scope.scope.ledgerId);
    if (
      scope === null ||
      scope.lifecycleState === 'retirement_pending' ||
      !isSameIncarnation(scope, move.scope)
    ) {
      return;
    }
    if (
      scope.lifecycleState === 'archived' &&
      (await this.hasOtherLedger(step, scope, move.end.incarnation))
    ) {
      await this.keepConflictedChain(step, scope, chains);
      return;
    }
    const moved = await this.moveUnlessOccupied(
      step,
      scope,
      move.end.incarnation,
      () => Promise.resolve(move.sourceGone),
    );
    if (moved !== null && move.end.archived) {
      await this.archiveScope(step, moved);
    }
  }

  private async keepConflictedChain(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
    chains: LedgerIntentChains,
  ): Promise<void> {
    this.record(step.operation, 'DESTINATION_HAS_SCOPE');
    const origin = ledgerIncarnationKey(incarnationOf(scope));
    const recordedAt = (this.options.now?.() ?? new Date()).toISOString();
    for (const hop of chains.hops) {
      if (hop.fromKey !== origin) continue;
      const kept = await this.options.intents.markConflicted(
        hop.intent,
        recordedAt,
      );
      if (kept === 'full') this.record('intent_journal', 'FULL');
    }
  }

  private async onContainerDeleted(
    step: LedgerLifecycleStep,
    incarnation: LedgerContainerIncarnation,
  ): Promise<void> {
    const scope = await findScopeForIncarnation(step.store, incarnation);
    if (scope === null) return;
    const outcome = await this.settleScope(
      step,
      scope,
      this.presenceReads(),
      undefined,
    );
    if (outcome.kind === 'hold') {
      this.settleHolding(step.operation, scope, outcome.containers);
    }
  }

  private settleHolding(
    operation: LedgerLifecycleOperation,
    scope: LedgerScopeRecord,
    containers: readonly LedgerContainer[],
  ): void {
    const held = heldKeys([scope.scope.container, ...containers]);
    this.dispatch(
      operation,
      [scope.scope.container, ...containers],
      async (step): Promise<void> => {
        await this.settleListedScope(step, scope, this.presenceReads(), held);
      },
    );
  }

  private async runStartupPass(): Promise<LedgerStartupPassOutcome> {
    const database = await this.databaseState('reconcile');
    if (database === 'missing') return 'settled';
    if (database === 'unknown') return 'incomplete';
    const step: LedgerLifecycleStep = {
      operation: 'reconcile',
      store: this.options.store(),
    };
    const recorded = new Set<string>();
    if (!(await this.replayIntents(step, recorded))) return 'incomplete';
    try {
      await this.options.sessionEndSweep?.replay();
    } catch {
      this.record('session_end_sweep', 'REPLAY_FAILED');
    }
    const listed = (await step.store.listScopes()).filter(
      (scope) => scope.scope.container.kind !== 'global',
    );
    const reads = this.presenceReads();
    const batchSize = Math.max(1, this.options.batchSize ?? DEFAULT_BATCH_SIZE);
    const pause = this.options.yieldToEventLoop ?? yieldToEventLoop;
    for (let start = 0; start < listed.length; start += batchSize) {
      if (start > 0) await pause();
      for (const scope of listed.slice(start, start + batchSize)) {
        const ended = await this.passStep(recorded, () =>
          this.reconcileListedScope(step, scope, reads),
        );
        if (ended) return 'incomplete';
      }
    }
    await this.passStep(recorded, () => this.dropSpentConflicts(step));
    return recorded.size === 0 ? 'settled' : 'incomplete';
  }

  private async replayIntents(
    step: LedgerLifecycleStep,
    recorded: Set<string>,
  ): Promise<boolean> {
    const attempted = new Set<string>();
    for (let round = 0; round < MAX_REPLAY_ROUNDS; round += 1) {
      const journal = await this.options.intents.read();
      if (journal.status !== 'ok') {
        this.record('reconcile', 'INTENT_JOURNAL_UNREADABLE');
        recorded.add('INTENT_JOURNAL_UNREADABLE');
        return true;
      }
      const next = journal.intents.find(
        (intent) =>
          intent.conflicted !== true && !attempted.has(hopOf(intent).identity),
      );
      if (next === undefined) return true;
      const chains = connectedIntents(journal.intents, [next.from]);
      for (const hop of chains.hops) attempted.add(hop.identity);
      const ended = await this.passStep(recorded, () =>
        this.resolveQueued(step, chains),
      );
      if (ended) return false;
    }
    return true;
  }

  private async resolveQueued(
    step: LedgerLifecycleStep,
    chains: LedgerIntentChains,
  ): Promise<void> {
    const held = heldKeys(chainContainers(chains));
    await this.queue.run(Array.from(held), async (): Promise<void> => {
      const journal = await this.options.intents.read();
      if (journal.status !== 'ok') return;
      const current = connectedIntents(
        journal.intents,
        Array.from(chains.incarnations.values()),
      );
      if (current.hops.length === 0 || !isHeld(current, held)) return;
      await this.resolveIntentChains(step, current);
    });
  }

  private async passStep(
    recorded: Set<string>,
    work: () => Promise<void>,
  ): Promise<boolean> {
    try {
      await work();
      return false;
    } catch (error) {
      const reason = failureReason(error);
      if (PASS_ENDING_REASONS.has(reason)) {
        this.record('reconcile', reason);
        return true;
      }
      if (!recorded.has(reason)) {
        recorded.add(reason);
        this.record('reconcile', reason);
      }
      return false;
    }
  }

  private async reconcileListedScope(
    step: LedgerLifecycleStep,
    listed: LedgerScopeRecord,
    reads: LedgerPresenceReads,
  ): Promise<void> {
    const key = ledgerContainerKey(listed.scope.container);
    const outcome = await this.queue.run([key], () =>
      this.settleListedScope(step, listed, reads, undefined),
    );
    if (outcome.kind !== 'hold') return;
    const held = heldKeys([listed.scope.container, ...outcome.containers]);
    await this.queue.run(Array.from(held), () =>
      this.settleListedScope(step, listed, this.presenceReads(), held),
    );
  }

  private async settleListedScope(
    step: LedgerLifecycleStep,
    listed: LedgerScopeRecord,
    reads: LedgerPresenceReads,
    held: ReadonlySet<string> | undefined,
  ): Promise<LedgerSettleOutcome> {
    const scope = await step.store.getScope(listed.scope.ledgerId);
    if (scope === null || !isSameIncarnation(scope, listed)) return SETTLED;
    return this.settleScope(step, scope, reads, held);
  }

  private async settleScope(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
    reads: LedgerPresenceReads,
    held: ReadonlySet<string> | undefined,
  ): Promise<LedgerSettleOutcome> {
    if (scope.scope.container.kind === 'global') return SETTLED;
    if (scope.lifecycleState === 'retirement_pending') {
      await this.retireScope(step, scope);
      return SETTLED;
    }
    const presence = await classifyLedgerScope(scope, reads);
    switch (presence.kind) {
      case 'live':
        if (scope.lifecycleState === 'archived') {
          this.recorded(
            scope,
            await step.store.setScopeLifecycle({
              ledgerId: scope.scope.ledgerId,
              state: 'active',
            }),
          );
        }
        return SETTLED;
      case 'archived': {
        const archived = await this.archiveScope(step, scope);
        if (
          presence.restoredTo !== null &&
          archived.lifecycleState === 'archived'
        ) {
          if (await this.hasOtherLedger(step, archived, presence.restoredTo)) {
            await this.keepConflictedRestore(
              step,
              incarnationOf(archived),
              presence.restoredTo,
            );
          } else {
            await this.rebindScope(step, archived, presence.restoredTo);
          }
        }
        return SETTLED;
      }
      case 'gone':
        return this.settleGoneScope(step, scope, held);
      case 'unknown':
        return SETTLED;
    }
  }

  private async settleGoneScope(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
    held: ReadonlySet<string> | undefined,
  ): Promise<LedgerSettleOutcome> {
    if (this.queue.isContended(ledgerContainerKey(scope.scope.container))) {
      return SETTLED;
    }
    if (await this.isKeptByConflict(scope)) return SETTLED;
    const chained = await this.settleChainsOf(step, scope, held);
    if (chained.kind === 'decided') return chained.outcome;
    return this.settleUnchained(step, chained.scope, held);
  }

  private async isKeptByConflict(scope: LedgerScopeRecord): Promise<boolean> {
    const journal = await this.options.intents.read();
    if (journal.status !== 'ok') return true;
    const origin = ledgerIncarnationKey(incarnationOf(scope));
    const reads = this.presenceReads();
    for (const intent of journal.intents) {
      if (
        intent.conflicted !== true ||
        ledgerIncarnationKey(intent.from) !== origin
      ) {
        continue;
      }
      const destination = await classifyIncarnation(intent.to, reads);
      if (destination.kind !== 'gone') return true;
    }
    return false;
  }

  private async dropSpentConflicts(step: LedgerLifecycleStep): Promise<void> {
    const journal = await this.options.intents.read();
    if (journal.status !== 'ok') return;
    const spent: LedgerLifecycleIntent[] = [];
    for (const intent of journal.intents) {
      if (intent.conflicted !== true) continue;
      if ((await findScopeForIncarnation(step.store, intent.from)) === null) {
        spent.push(intent);
      }
    }
    if (spent.length > 0) await this.options.intents.removeAll(spent);
  }

  private async settleChainsOf(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
    held: ReadonlySet<string> | undefined,
  ): Promise<LedgerChainedSettle> {
    const journal = await this.options.intents.read();
    if (journal.status !== 'ok') return DECIDED;
    const chains = connectedIntents(journal.intents, [incarnationOf(scope)]);
    if (chains.hops.length === 0) return { kind: 'unchained', scope };
    if (held === undefined) {
      return {
        kind: 'decided',
        outcome: { kind: 'hold', containers: chainContainers(chains) },
      };
    }
    if (
      !isHeld(chains, held) ||
      !(await this.resolveIntentChains(step, chains))
    ) {
      return DECIDED;
    }
    const current = await step.store.getScope(scope.scope.ledgerId);
    if (current === null || !isSameIncarnation(current, scope)) return DECIDED;
    return { kind: 'unchained', scope: current };
  }

  private async settleUnchained(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
    held: ReadonlySet<string> | undefined,
  ): Promise<LedgerSettleOutcome> {
    const relocation = await this.findRelocation(step, scope);
    switch (relocation.kind) {
      case 'none':
        if (await this.mayBeNamedByLostIntent(step, scope)) return SETTLED;
        await this.retireScope(step, scope);
        return SETTLED;
      case 'unknown':
        return SETTLED;
      case 'moved': {
        const destination = relocation.destination;
        if (held === undefined) {
          return { kind: 'hold', containers: [destination.container] };
        }
        if (held.has(ledgerContainerKey(destination.container))) {
          await this.moveScope(step, scope, destination);
        }
        return SETTLED;
      }
    }
  }

  private async mayBeNamedByLostIntent(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
  ): Promise<boolean> {
    const journal = await this.options.intents.read();
    const covered =
      journal.status !== 'ok' ||
      ledgerIntentGapCovers(journal.gap, scope.createdAt);
    if (covered && !this.journalGapReported) {
      this.journalGapReported = true;
      this.record(step.operation, 'INTENT_JOURNAL_INCOMPLETE');
    }
    return covered;
  }

  private async findRelocation(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
  ): Promise<LedgerRelocation> {
    const container = scope.scope.container;
    if (container.kind !== 'code_worktree') return NOT_RELOCATED;
    const candidates = await listRelocationCandidates(
      container,
      scope.containerCreatedAt,
      this.options.persistence,
    );
    if (candidates === null || candidates.length > 1) {
      return RELOCATION_UNKNOWN;
    }
    if (candidates.length === 0) return NOT_RELOCATED;
    const [destination] = candidates;
    if ((await findScopeForIncarnation(step.store, destination)) !== null) {
      return RELOCATION_UNKNOWN;
    }
    return { kind: 'moved', destination };
  }

  private async moveScope(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
    destination: LedgerContainerIncarnation,
  ): Promise<LedgerScopeRecord> {
    if (scope.lifecycleState === 'retirement_pending') {
      throw new LedgerLifecycleError('SCOPE_RETIRED');
    }
    const archived = await this.archiveScope(step, scope);
    return this.rebindScope(step, archived, destination);
  }

  private archiveScope(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
  ): Promise<LedgerScopeRecord> {
    if (scope.lifecycleState !== 'active') return Promise.resolve(scope);
    const ledgerId = scope.scope.ledgerId;
    return this.options.withOwnerAdmission(ledgerId, async () => {
      try {
        return this.recorded(
          scope,
          await step.store.setScopeLifecycle({ ledgerId, state: 'archived' }),
        );
      } finally {
        this.afterScopeChange(step, scope, [], { incarnationEnded: false });
      }
    });
  }

  private async retireScope(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
  ): Promise<void> {
    const ledgerId = scope.scope.ledgerId;
    await this.options.withOwnerAdmission(ledgerId, async () => {
      try {
        if (scope.lifecycleState !== 'retirement_pending') {
          await step.store.setScopeLifecycle({
            ledgerId,
            state: 'retirement_pending',
          });
        }
        await this.drainOutbox(ledgerId);
        await step.store.purgeScope(ledgerId);
      } finally {
        this.afterScopeChange(step, scope, [], { incarnationEnded: true });
      }
    });
  }

  private recorded(
    before: LedgerScopeRecord,
    after: LedgerScopeRecord,
  ): LedgerScopeRecord {
    if (after.lifecycleState !== before.lifecycleState) {
      try {
        this.options.requestSync?.();
      } catch {}
    }
    return after;
  }

  private async drainOutbox(ledgerId: string): Promise<void> {
    try {
      await this.options.drainOutbox?.(ledgerId);
    } catch {}
  }

  private rebindScope(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
    target: LedgerContainerIncarnation,
  ): Promise<LedgerScopeRecord> {
    const ledgerId = scope.scope.ledgerId;
    return this.options.withOwnerAdmission(ledgerId, async () => {
      let rebound = false;
      try {
        const record = await step.store.rebindScope({
          ledgerId,
          container: target.container,
          containerCreatedAt: target.containerCreatedAt,
          worktreeSavedReferences: worktreeSavedReferencesForContainer(
            target.container,
          ),
        });
        rebound = true;
        return this.recorded(scope, record);
      } finally {
        this.afterScopeChange(step, scope, [target.container], {
          incarnationEnded: rebound,
        });
      }
    });
  }

  private afterScopeChange(
    step: LedgerLifecycleStep,
    scope: LedgerScopeRecord,
    otherContainers: readonly LedgerContainer[],
    change: { readonly incarnationEnded: boolean },
  ): void {
    const containers = [scope.scope.container, ...otherContainers];
    try {
      for (const container of containers) {
        this.options.invalidateOwnerEligibility({ container });
      }
      if (otherContainers.length === 0 && !change.incarnationEnded) return;
      const caches = this.options.caches();
      if (caches !== undefined) {
        for (const container of containers) caches.forgetContainer(container);
        caches.forgetLedger(scope.scope.ledgerId);
      }
      if (!change.incarnationEnded) return;
      const containerKey = ledgerContainerKey(scope.scope.container);
      const createdAt = canonicalizeLedgerInstant(scope.containerCreatedAt);
      this.options
        .callerBindings()
        .revokeWhere(
          (binding) =>
            ledgerContainerKey(binding.container) === containerKey &&
            canonicalizeLedgerInstant(binding.containerCreatedAt) === createdAt,
        );
    } catch (error) {
      this.fail(step.operation, error);
    }
  }

  private presenceReads(): LedgerPresenceReads {
    const persistence = this.options.persistence;
    let index: Promise<ReadonlyMap<string, WorkspaceType> | null> | undefined;
    return {
      persistence,
      workspaceIndex: (): Promise<ReadonlyMap<
        string,
        WorkspaceType
      > | null> => {
        index ??= persistence.readWorkspaceIndex().catch((): null => null);
        return index;
      },
    };
  }

  private async databaseExists(
    operation: LedgerLifecycleOperation,
  ): Promise<boolean> {
    return (await this.databaseState(operation)) === 'present';
  }

  private async databaseState(
    operation: LedgerLifecycleOperation,
  ): Promise<'present' | 'missing' | 'unknown'> {
    if (this.databaseFound) return 'present';
    try {
      const info = await this.options.statDatabase();
      if (!info.isFile()) return 'missing';
    } catch (error) {
      if (isMissingPath(error)) return 'missing';
      this.fail(operation, error);
      return 'unknown';
    }
    this.databaseFound = true;
    return 'present';
  }

  private fail(operation: LedgerLifecycleOperation, error: unknown): void {
    this.record(operation, failureReason(error));
  }

  private record(operation: LedgerLifecycleOperation, reason: string): void {
    try {
      this.options.recordFailure({ operation, reason });
    } catch {}
  }
}

function recordLedgerLifecycleFailure(failure: LedgerLifecycleFailure): void {
  getObservabilityService().recordAppDiagnostic({
    version: 1,
    timestamp: new Date().toISOString(),
    kind: 'ledger_lifecycle_failed',
    reason: `${failure.operation}: ${failure.reason}`,
  });
}

let desktopLifecycle: LedgerLifecycle | undefined;
let desktopSessionEndSweep: LedgerSessionEndSweep | undefined;

export function resetDesktopLedgerLifecycle(): void {
  desktopLifecycle = undefined;
  desktopSessionEndSweep = undefined;
}

function getDesktopLedgerSessionEndSweep(): LedgerSessionEndSweep {
  desktopSessionEndSweep ??= new LedgerSessionEndSweep({
    store: getLedgerStoreClient,
    statDatabase: statLedgerDatabase,
    file: ledgerJournal('sessionEndIntents'),
    recordFailure: (code): void =>
      recordLedgerLifecycleFailure({
        operation: 'session_end_sweep',
        reason: code,
      }),
    requestSync: requestLedgerSync,
  });
  return desktopSessionEndSweep;
}

registerLedgerSessionEndSink((transition: LedgerSessionEndTransition) =>
  getDesktopLedgerSessionEndSweep().record(transition),
);

function getDesktopLedgerLifecycle(): LedgerLifecycle {
  desktopLifecycle ??= new LedgerLifecycle({
    store: getLedgerStoreClient,
    statDatabase: statLedgerDatabase,
    persistence:
      ledgerLifecyclePersistence() ?? DESKTOP_LEDGER_LIFECYCLE_PERSISTENCE,
    caches: (): LedgerLifecycleCaches | undefined => desktopCaches,
    callerBindings: getLedgerCallerBindingRegistry,
    withOwnerAdmission: withLedgerOwnerAdmission,
    invalidateOwnerEligibility: invalidateLedgerOwnerEligibility,
    recordFailure: recordLedgerLifecycleFailure,
    drainOutbox: drainLedgerScopeBeforePurge,
    requestSync: requestLedgerSync,
    intents: new LedgerLifecycleIntentJournal({
      file: ledgerJournal('lifecycleIntents'),
      onQuarantine: (): void =>
        recordLedgerLifecycleFailure({
          operation: 'intent_journal',
          reason: 'QUARANTINED',
        }),
    }),
    sessionEndSweep: getDesktopLedgerSessionEndSweep(),
  });
  return desktopLifecycle;
}

async function recordDesktopIntent(
  kind: LedgerLifecycleIntentKind,
  from: LedgerContainerIncarnation,
  to: LedgerContainerIncarnation,
  waitMs: number = HOST_WAIT_MS,
): Promise<LedgerIntentRecording> {
  try {
    const recording = await settleWithin<LedgerIntentRecording | 'timed_out'>(
      getDesktopLedgerLifecycle().recordIntent({ kind, from, to }),
      'timed_out',
      waitMs,
    );
    if (recording !== 'timed_out') return recording;
    recordLedgerLifecycleFailure({
      operation: intentOperation(kind),
      reason: 'INTENT_WRITE_TIMEOUT',
    });
    return 'not_durable';
  } catch {
    return 'not_durable';
  }
}
