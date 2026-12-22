import { randomUUID } from 'node:crypto';
import {
  CanopyClientError,
  deliverCanopy,
  toCanopyClientError,
  type CanopyClientInstructionOptions,
} from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CLIENT_LOCAL_PREFERENCE_KEYS,
  type PreferencesAuthorityRead,
  type PreferencesCodec,
  type PreferencesChange,
  type PreferencesLoadError,
  type PreferencesRepositoryHooks,
  type PreferencesUpdater,
} from '@canopy/core-runtime/node/preferences';
import { isUnknownKeyedWriteOutcome } from '@canopy/protocol/canopy-core';
import {
  ConfigDocumentOwnerUpdateParamsSchema,
  ConfigDocumentUpdateParamsSchema,
  classifyPreferenceWrite,
  isLegacyTerminalSettingsSave,
  type ConfigDocumentGetResult,
  type ConfigDocumentLoadError,
  type ConfigDocumentOwnerUpdateParams,
  type ConfigDocumentUpdateParams,
  type ConfigDocumentUpdateResult,
  type ConfigLegacyClientLocalGetResult,
  type CoreConfigCommittedPayload,
  type CoreConfigInvalidatedPayload,
} from '@canopy/protocol/canopy-core/core';
import { stableStringify } from '@canopy/protocol/plans';
import { bumpClaudeModConsentEpoch } from '@canopy/desktop-shared/node/claude/claude-mod-consent-epoch';
import type { LegacyClientLocalRead } from '../lib/client-preferences-store';
import {
  PreferencesEnablementChainBrokenError,
  type DomainPreferencesUpdateOptions,
  type ObservedClaudeModForeignEffect,
  type PortPreferencesChange,
  type PreferencesPort,
} from '../lib/preferences-domain-port';

/*
 * The daemon-backed preferences port (CAN-5722, slice E2), over the
 * CAN-7926 document operations the daemon's module serves (CAN-7956). Not
 * selected: `selectDomainPreferences` still answers in process.
 *
 * Reads come from a cache the daemon's commit events keep current. It holds
 * the stored record, the persisted view; the runtime view is projected here
 * with this process's own catalog (CAN-8045), so the daemon's facts only
 * shape how it validates a save. A write runs its updater here on the cached
 * stored record, diffs the patch down to the keys it changes and sends it
 * with the cached revision; a revision conflict re-reads and runs the
 * updater again, a bounded number of times.
 */

/** One daemon commit event, or `resync` after the subscription missed some. */
export type PreferencesDocumentEvent =
  | {
      readonly name: 'core.config.committed';
      readonly payload: CoreConfigCommittedPayload;
    }
  | {
      readonly name: 'core.config.invalidated';
      readonly payload: CoreConfigInvalidatedPayload;
    }
  | { readonly name: 'resync' };

/**
 * The daemon connection the client calls. `clientInstanceId` is the one the
 * daemon attributes this connection's commits to (`publishedBy`), and
 * `ownerClientInstanceId` the owner connection's, when owner writes go over
 * a session of their own (`daemon-preferences-route.ts`).
 */
export interface PreferencesDocumentRoute {
  readonly clientInstanceId: string;
  readonly ownerClientInstanceId?: string;
  /**
   * The live interface session, compared by identity, or null with none: a
   * cached read stands only while the session it came over lives (CAN-8593).
   */
  session(): object | null;
  get(): Promise<ConfigDocumentGetResult>;
  migrateNotificationOffer?(): Promise<ConfigDocumentGetResult>;
  update(
    params: ConfigDocumentUpdateParams,
    options: CanopyClientInstructionOptions,
  ): Promise<ConfigDocumentUpdateResult>;
  ownerUpdate(
    params: ConfigDocumentOwnerUpdateParams,
    options: CanopyClientInstructionOptions,
  ): Promise<ConfigDocumentGetResult>;
  acknowledgeLoadError(params: {
    readonly timestamp: string;
  }): Promise<unknown>;
  /** Returns the unsubscribe. */
  subscribe(listener: (event: PreferencesDocumentEvent) => void): () => void;
}

/** A commit another client made, in the shape `applyForeignPreferenceCommit` takes. */
export interface DaemonForeignCommit<T> {
  readonly previous: T;
  readonly next: T;
  /** Increases with every commit this process applies; never reused. */
  readonly revision: number;
  readonly changedKeys: ReadonlySet<string>;
  /**
   * False while saves are queued over it, or while the document served was
   * read before a commit made outside this client (a global approval rule
   * write): approval authority stays unconfirmed. Asked when the commit
   * applies, since a save may queue between hand-over and apply.
   */
  readonly confirmsAuthority?: () => boolean;
  /**
   * The latest document when the commit applies: it can wait behind this
   * process's own saves, so `next` may predate them.
   */
  readonly latest?: () => T;
  /**
   * Claude Mod host effects observed on the foreign transition(s) in this
   * batch, preserved independently of any subsequent own write's merged state.
   */
  readonly claudeModEffect?: ObservedClaudeModForeignEffect;
}

/** The repository hooks an own save runs, in the repository's order. */
export type DaemonPreferencesHooks<T> = Pick<
  PreferencesRepositoryHooks<T>,
  | 'trackSave'
  | 'onSaveOutcomeUnknown'
  | 'onSaveDurable'
  | 'afterSave'
  | 'onCommitted'
> & {
  /**
   * The client's own pre-commit steps, before each attempt is sent, on the
   * change that attempt predicts (`usageData` merged per key, as the daemon
   * merges it). The repository's `beforeSave` also takes the document; the
   * daemon runs that part itself (its consent journal). A rejection fails the
   * save with nothing sent.
   */
  readonly beforeSave?: (
    change: PreferencesChange<T>,
    /** The exact outbound patch, excluding unchanged snapshot fields. */
    sent?: Readonly<Record<string, unknown>>,
  ) => Promise<void>;
};

export interface DaemonPreferencesClientOptions<T extends object> {
  readonly route: PreferencesDocumentRoute;
  /**
   * Decodes the daemon's stored record and projects its runtime view here;
   * `defaults` answers an unreadable authority read.
   */
  readonly codec: Pick<
    PreferencesCodec<T>,
    'defaults' | 'normalize' | 'project'
  >;
  readonly hooks?: DaemonPreferencesHooks<T>;
  /** Wired to `applyForeignPreferenceCommit`; its rejection is reported, not retried. */
  readonly applyForeignCommit?: (
    commit: DaemonForeignCommit<T>,
  ) => Promise<void>;
  /** The host's own paths for the recovery notice; the daemon's are path-free. */
  readonly paths: { readonly document: string; readonly lastGood: string };
  /**
   * After the re-read that follows the daemon's `writesOpened` notice, or a
   * resync that may have missed it: the outbox sends the saves the daemon
   * refused as held (CAN-8593).
   */
  readonly onWritesOpened?: () => void;
  /**
   * After each serial task that replaced the cached document or its verdict,
   * keys changed or not: the first read, a resync, an own commit (CAN-8593).
   */
  readonly onSnapshotChanged?: () => void;
  /**
   * Synchronous, as a document another client committed replaces the cached
   * one, before any read can serve it: `previous` is what reads served until
   * now. Commit consumers run later, queued behind this process's writes.
   */
  readonly beforeDiscoveredServed?: (previous: T, next: T) => void;
  readonly log: { error(message: string, error?: unknown): void };
}

export interface DaemonPreferencesClient<
  T extends object,
> extends PreferencesPort<T> {
  /**
   * As the port's, plus the stored record read unqueued: valid only inside
   * the held slot, where `read` would wait for that slot (CAN-9909).
   */
  runSerialized<R>(
    operation: (
      readAuthorityDirect: (options?: {
        includeServed?: boolean;
      }) => Promise<PreferencesAuthorityRead<T>>,
      readPersistedDirect: () => Promise<T>,
      /**
       * Re-reads the document and adopts it before the slot releases, for a
       * commit the operation made on the daemon outside this client (a global
       * approval rule write), so no read serves the replaced copy. Resolves
       * true. `readOnly`: a retried re-read, after no new commit.
       */
      adoptCommittedDirect: (options?: {
        readOnly?: boolean;
      }) => Promise<boolean>,
    ) => Promise<R>,
  ): Promise<R>;
  /**
   * Reads are unproven, as under a latched recovery, but a save is sent and
   * the daemon holds it instead of it being refused (CAN-8593): a last-good
   * restore served before saves open (`restoreHeld`).
   */
  holdsSaves(): boolean;
  /** Whether the cache came over the session that is live now (CAN-8593). */
  isLive(): boolean;
  /** The stored record the daemon last answered; null before any read. */
  acknowledged(): T | null;
  /** Re-read the daemon's current snapshot, dropping stale cache on error. */
  refresh(): Promise<void>;
  /** Stops following the daemon's events. */
  dispose(): void;
}

/**
 * An unknown outcome that names the patch sent (CAN-8593): the outbox sends a
 * restricting one again, without its privacy opt-ins.
 */
export class DaemonPreferencesSendInDoubtError extends CanopyOutcomeUnknownError {
  public constructor(public readonly sent: Record<string, unknown>) {
    super();
  }
}

/** Updater runs per save: the first, plus re-runs after a revision conflict. */
export const DAEMON_PREFERENCES_UPDATE_ATTEMPTS = 3;
/** Own commits whose echo is still expected; older claims are dropped. */
const MAX_PENDING_ECHOES = 64;

const CLIENT_LOCAL_KEYS: ReadonlySet<string> = new Set(
  CLIENT_LOCAL_PREFERENCE_KEYS,
);

/**
 * Keys whose foreign transitions carry host side effects (such as reloading
 * active Claude sessions on a revoked Mod or kill-switch change) that an own
 * write to the same key does not settle. Keeping them in `discovered` across
 * `adopt(..., 'own')` ensures a concurrent own write (e.g. turn-end session
 * admission) cannot suppress a discovered revocation effect.
 */
const PRESERVED_FOREIGN_EFFECT_KEYS: ReadonlySet<string> = new Set([
  'claudeModAdmissions',
  'claudeModsDisabled',
]);

interface AdmissionSummary {
  readonly pluginId: string;
  readonly contentDigest: string;
}

function readAdmissionSummaries(record: object): AdmissionSummary[] {
  const raw: unknown = Reflect.get(record, 'claudeModAdmissions');
  if (!Array.isArray(raw)) return [];
  const entries: AdmissionSummary[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const pluginId: unknown = Reflect.get(item, 'pluginId');
    const contentDigest: unknown = Reflect.get(item, 'contentDigest');
    if (typeof pluginId === 'string' && typeof contentDigest === 'string') {
      entries.push({ pluginId, contentDigest });
    }
  }
  return entries;
}

function observeClaudeModForeignTransition(
  previous: object,
  next: object,
  keys: readonly string[],
): ObservedClaudeModForeignEffect | null {
  const admissionsChanged = keys.includes('claudeModAdmissions');
  const disabledChanged = keys.includes('claudeModsDisabled');
  if (!admissionsChanged && !disabledChanged) return null;

  const prevAdmissions = readAdmissionSummaries(previous);
  const nextAdmissions = readAdmissionSummaries(next);
  const nextByPlugin = new Map(
    nextAdmissions.map((entry) => [entry.pluginId, entry.contentDigest]),
  );
  const anyRemovedOrChanged = prevAdmissions.some(
    (entry) => nextByPlugin.get(entry.pluginId) !== entry.contentDigest,
  );
  const sessionModRemoved = prevAdmissions.some(
    (entry) =>
      entry.pluginId.endsWith('@claude-session') &&
      !nextByPlugin.has(entry.pluginId),
  );
  const killSwitchEnabled =
    disabledChanged && Reflect.get(next, 'claudeModsDisabled') === true;

  return {
    reload: disabledChanged || anyRemovedOrChanged ? 'all' : 'skipped',
    bumpConsentEpoch: sessionModRemoved || killSwitchEnabled,
  };
}

function mergeClaudeModForeignEffect(
  existing: ObservedClaudeModForeignEffect | undefined,
  added: ObservedClaudeModForeignEffect,
): ObservedClaudeModForeignEffect {
  return {
    reload:
      existing?.reload === 'all' || added.reload === 'all' ? 'all' : 'skipped',
    bumpConsentEpoch:
      (existing?.bumpConsentEpoch ?? false) || added.bumpConsentEpoch,
    consentEpochAlreadyBumped:
      (existing?.consentEpochAlreadyBumped ?? false) ||
      added.consentEpochAlreadyBumped === true,
  };
}

const LOAD_ERROR_MESSAGES: Record<PreferencesLoadError['reason'], string> = {
  read: 'Preferences could not be read.',
  parse: 'Preferences could not be parsed.',
  version: 'Unsupported preferences file version.',
};

// One sequence for the process, as the commit consumer's high-water mark is.
let foreignCommitSequence = 0;

interface Snapshot<T> {
  readonly revision: string;
  /** The stored record (the persisted view); the runtime view projects it. */
  readonly stored: T;
  readonly loadError: ConfigDocumentLoadError | null;
  /** The verdict on the read `stored` came from, never another read's. */
  readonly legacy: ConfigLegacyClientLocalGetResult;
  /** A primary or last-good copy exists, so authority reads are `ok`. */
  readonly persisted: boolean;
  /** Unproven as `pending` is, but a save is sent: the daemon holds it. */
  readonly savesHeld: boolean;
  /** The session the read went over; null when none was open. */
  readonly session: object | null;
  /** When the read that answered `stored` was sent, in this client's order. */
  readonly readMark: number;
}

/**
 * The verdict a document read carries on itself (CAN-8593). One that carries
 * none proves nothing; a held restore is never proven, whatever it says.
 */
function verdictOf(
  document: ConfigDocumentGetResult,
): ConfigLegacyClientLocalGetResult {
  const verdict = document.legacyClientLocal;
  if (verdict === undefined) return { kind: 'pending', served: {} };
  if (document.restoreHeld !== true || verdict.kind === 'pending')
    return verdict;
  return {
    kind: 'pending',
    served: verdict.kind === 'read' ? verdict.values : {},
  };
}

/** As the repository's refusal: callers match its `code`. */
class DaemonPreferencesRecoveryRequiredError extends Error {
  readonly code = 'PREFERENCES_RECOVERY_REQUIRED';
  constructor() {
    super('Preferences could not be read. Changes were not saved.');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const sameValue = (a: unknown, b: unknown): boolean =>
  stableStringify(a) === stableStringify(b);

function changedKeys(previous: object, next: object): string[] {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  return [...keys].filter(
    (key) => !sameValue(Reflect.get(previous, key), Reflect.get(next, key)),
  );
}

/**
 * What the daemon is sent: the domain keys whose value changes, `usageData`
 * by the flows that change (the daemon merges it per key, so the stored
 * copy of another flow is never overwritten). Client-local keys are left
 * out; the daemon keeps their stored copy anyway. The legacy terminal
 * settings intent goes as sent: one key of it alone would be dropped.
 * JSON has no `undefined`, so a key cleared with it goes as `null`, which
 * the codec normalizes as it would the absent key. Over an `unproven` copy
 * (a held restore) a clear goes even when the copy lacks the key, and a
 * flow turned off even when the copy has it off: the document the daemon
 * saves it over may not (CAN-8593).
 */
function patchToSend(
  latest: object,
  patch: object,
  unproven: boolean,
): Record<string, unknown> {
  const entries = Object.entries(patch).flatMap(
    ([key, value]): Array<[string, unknown]> => {
      if (CLIENT_LOCAL_KEYS.has(key)) return [];
      if (value !== undefined) return [[key, value]];
      return Reflect.get(latest, key) === undefined && !unproven
        ? []
        : [[key, null]];
    },
  );
  if (isLegacyTerminalSettingsSave(patch)) return Object.fromEntries(entries);
  const sent: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    const stored: unknown = Reflect.get(latest, key);
    if (key === 'usageData' && isRecord(value) && isRecord(stored)) {
      const flows = Object.entries(value).filter(
        ([flow, choice]) =>
          (unproven && choice === false) || !sameValue(choice, stored[flow]),
      );
      if (flows.length > 0) sent[key] = Object.fromEntries(flows);
    } else if (!sameValue(value, stored)) {
      sent[key] = value;
    }
  }
  return sent;
}

/** What a save of `patch` on `previous` commits, `usageData` merged per key. */
function predictNext<T extends object>(previous: T, patch: Partial<T>): T {
  const next: T = { ...previous, ...patch };
  const stored: unknown = Reflect.get(previous, 'usageData');
  const sent: unknown = Reflect.get(patch, 'usageData');
  if (isRecord(stored) && isRecord(sent))
    Reflect.set(next, 'usageData', { ...stored, ...sent });
  return next;
}

const errorPayload = (error: unknown): CanopyClientError['payload'] | null =>
  error instanceof CanopyOutcomeUnknownError
    ? null
    : toCanopyClientError(error).payload;

const isRevisionConflict = (error: unknown): boolean =>
  errorPayload(error)?.code === 'core.config.revisionConflict';

const isEnablementChainBroken = (error: unknown): boolean =>
  errorPayload(error)?.code === 'core.config.enablementChainBroken';

const isDaemonRecoveryRefusal = (error: unknown): boolean => {
  const payload = errorPayload(error);
  return (
    payload?.kind === 'failed_precondition' &&
    payload.code === 'core.config.invalidState'
  );
};

function conflictsExhausted(): CanopyClientError {
  return new CanopyClientError({
    kind: 'conflict',
    code: 'core.config.revisionConflict',
    message: 'Preferences kept changing while they were saved.',
    retry: { kind: 'after_refresh', resource: 'core.config.document' },
  });
}

type SaveOutcome<T> =
  | { readonly kind: 'committed'; readonly change: PreferencesChange<T> }
  | { readonly kind: 'conflict'; readonly error: unknown };

export function createDaemonPreferencesClient<T extends object>(
  options: DaemonPreferencesClientOptions<T>,
): DaemonPreferencesClient<T> {
  const { route, codec, hooks = {}, log } = options;
  const noop = (): void => undefined;

  let snapshot: Snapshot<T> | null = null;
  /**
   * Last readable snapshot preserved across a failed `refresh()` so commit
   * events, resyncs, and recovery reads still diff against the pre-drop
   * baseline and emit foreign-commit effects while readable cache queries
   * treat `snapshot` as null.
   */
  let invalidatedBaseline: Snapshot<T> | null = null;
  let loading: Promise<Snapshot<T>> | null = null;
  let migrationTimestamp: string | undefined;
  /** Revisions of own commits whose `committed` event has not arrived. */
  let pendingEchoes: string[] = [];
  /** Another client's change found since the last emission, and what it changed. */
  let discovered: {
    previous: T;
    keys: Set<string>;
    claudeModEffect?: ObservedClaudeModForeignEffect;
  } | null = null;
  /** The daemon may have opened writes since the last serial task ended. */
  let writesOpened = false;
  /** The snapshot `onSnapshotChanged` last announced. */
  let announced: Snapshot<T> | null = null;
  /** Counts reads as they are sent; each snapshot keeps its read's mark. */
  let readSequence = 0;
  /**
   * The last mark sent before a commit made outside this client: only a
   * snapshot read after it can confirm approval authority (CAN-9909).
   */
  let externalCommitMark = 0;

  // Own writes, event handling and the first load, in one order: a commit
  // event is only handled once the own write before it has adopted its reply.
  let serialTail: Promise<void> = Promise.resolve();
  let writesTail: Promise<void> = Promise.resolve();
  function runSerial<R>(task: () => Promise<R>): Promise<R> {
    const run = serialTail.then(task).finally(() => {
      emitDiscovered();
      emitWritesOpened();
      emitSnapshotChanged();
    });
    serialTail = run.then(noop, noop);
    return run;
  }

  // The stored record, never the daemon's projection: its fallbacks for facts
  // it lacks, saved back, would overwrite stored choices (CAN-8045). A daemon
  // that omits it serves its projection only.
  const decode = (document: ConfigDocumentGetResult): T =>
    codec.normalize(document.stored ?? document.value, 'persisted');

  /** One daemon read: the document and the verdict on that same read. */
  async function fetchSnapshot(
    readDocument: () => Promise<ConfigDocumentGetResult> = () => route.get(),
  ): Promise<Snapshot<T>> {
    // Taken before the read: a session that ends during it is re-read next.
    const session = route.session();
    readSequence += 1;
    const readMark = readSequence;
    const document = await readDocument();
    const legacy = verdictOf(document);
    return {
      revision: document.revision,
      stored: decode(document),
      loadError: document.loadError,
      legacy,
      persisted: legacy.kind !== 'missing',
      savesHeld: document.restoreHeld === true,
      session,
      readMark,
    };
  }

  /**
   * The cache, while its session lives: the commit events that keep it
   * current reach only that session. Otherwise a read must reach the daemon,
   * which with no session refuses as `unavailable`, never the warm copy.
   */
  const live = (cached: Snapshot<T> | null): cached is Snapshot<T> =>
    cached !== null &&
    cached.session !== null &&
    cached.session === route.session();

  function adopt(next: Snapshot<T>, origin: 'own' | 'discovered'): void {
    const before = snapshot;
    const keys = before === null ? [] : changedKeys(before.stored, next.stored);
    let modTransition: ObservedClaudeModForeignEffect | null = null;
    if (before !== null && origin === 'discovered') {
      modTransition = observeClaudeModForeignTransition(
        before.stored,
        next.stored,
        keys,
      );
      // Invalidate outstanding session-Mod consent synchronously before any
      // CAS retry updater can observe the foreign state and re-admit a revoked
      // Mod under a stale consent epoch.
      if (modTransition?.bumpConsentEpoch === true) {
        bumpClaudeModConsentEpoch();
      }
      options.beforeDiscoveredServed?.(before.stored, next.stored);
    }
    snapshot = next;
    if (before === null) return;
    if (origin === 'own') {
      // The own save's hooks settle these keys; the foreign commit must not,
      // except keys whose foreign transitions carry independent host effects.
      for (const key of keys) {
        if (!PRESERVED_FOREIGN_EFFECT_KEYS.has(key)) {
          discovered?.keys.delete(key);
        }
      }
      return;
    }
    if (keys.length === 0) return;
    discovered ??= { previous: before.stored, keys: new Set() };
    for (const key of keys) discovered.keys.add(key);
    if (modTransition !== null) {
      discovered.claudeModEffect = mergeClaudeModForeignEffect(
        discovered.claudeModEffect,
        {
          ...modTransition,
          consentEpochAlreadyBumped: modTransition.bumpConsentEpoch,
        },
      );
    }
  }

  /**
   * Hands what another client changed to the commit consumer, after the
   * serial task that found it. It carries the latest document, so a commit
   * found during an own save, and applied after it, never rolls back what
   * the save committed; its `previous` differs from it only in the foreign
   * keys, so the consumer never settles the save's keys twice. Its sequence
   * only increases, so the consumer's high-water mark never drops it. A
   * failure is reported and not retried: the next commit's `previous` is
   * already past it.
   */
  function emitDiscovered(): void {
    const found = discovered;
    discovered = null;
    const apply = options.applyForeignCommit;
    if (
      found === null ||
      (found.keys.size === 0 && found.claudeModEffect === undefined)
    )
      return;
    if (snapshot === null || apply === undefined) return;
    const next = snapshot.stored;
    const previous: T = { ...next };
    for (const key of found.keys) {
      if (Object.prototype.hasOwnProperty.call(found.previous, key))
        Reflect.set(previous, key, Reflect.get(found.previous, key));
      else Reflect.deleteProperty(previous, key);
    }
    foreignCommitSequence += 1;
    const commit: DaemonForeignCommit<T> = {
      previous,
      next,
      revision: foreignCommitSequence,
      changedKeys: found.keys,
      // The document served when it applies must come from a read sent after
      // any commit made outside this client since: an older read may still
      // hold what that commit removed, such as a revoked global allow.
      confirmsAuthority: () =>
        snapshot !== null && snapshot.readMark > externalCommitMark,
      latest: () => snapshot?.stored ?? next,
      ...(found.claudeModEffect !== undefined
        ? { claudeModEffect: found.claudeModEffect }
        : {}),
    };
    apply(commit).catch((error: unknown) =>
      log.error(
        'A preferences change from another client could not be applied.',
        error,
      ),
    );
  }

  function emitWritesOpened(): void {
    if (!writesOpened) return;
    writesOpened = false;
    options.onWritesOpened?.();
  }

  function emitSnapshotChanged(): void {
    if (snapshot === announced) return;
    announced = snapshot;
    try {
      options.onSnapshotChanged?.();
    } catch (error) {
      log.error('The preferences host settings could not be updated.', error);
    }
  }

  function adoptDiscovered(next: Snapshot<T>): void {
    const baseline = snapshot ?? invalidatedBaseline;
    invalidatedBaseline = null;
    if (baseline === null) {
      snapshot = next;
      return;
    }
    // Synchronous inside a serial task: restore the pre-drop baseline only for
    // `adopt`'s diff calculation (never insert an `await` before `adopt`).
    snapshot = baseline;
    adopt(next, 'discovered');
  }

  /** Inside a serial task only. */
  async function current(): Promise<Snapshot<T>> {
    if (live(snapshot)) return snapshot;
    const next = await fetchSnapshot();
    // A re-read on a new session or after a failed refresh finds what changed
    // while it was away.
    adoptDiscovered(next);
    return next;
  }

  function loaded(): Promise<Snapshot<T>> {
    if (live(snapshot)) return Promise.resolve(snapshot);
    // A failed load is not kept: the next read tries again.
    loading ??= runSerial(current).finally(() => {
      loading = null;
    });
    return loading;
  }

  /**
   * Re-reads the document after the current task; finds what changed. With
   * `opened`, the held saves are sent after it, whether or not it succeeds.
   */
  function queueResync(opened = false): void {
    runSerial(async () => {
      if (opened) writesOpened = true;
      if (snapshot !== null || invalidatedBaseline !== null) {
        adoptDiscovered(await fetchSnapshot());
      }
    }).catch((error: unknown) =>
      log.error('Preferences could not be re-read from the daemon.', error),
    );
  }

  function onEvent(event: PreferencesDocumentEvent): void {
    if (event.name === 'core.config.committed') {
      const { revision, publishedBy } = event.payload;
      runSerial(async () => {
        if (snapshot === null && invalidatedBaseline === null) return;
        if (
          publishedBy === route.clientInstanceId ||
          (publishedBy !== undefined &&
            publishedBy === route.ownerClientInstanceId)
        ) {
          const echo = pendingEchoes.indexOf(revision);
          if (echo !== -1) {
            pendingEchoes.splice(echo, 1);
            return;
          }
        }
        if (snapshot !== null && revision === snapshot.revision) return;
        // Values are re-read, never sent.
        adoptDiscovered(await fetchSnapshot());
      }).catch((error: unknown) =>
        log.error('Preferences could not be re-read from the daemon.', error),
      );
      return;
    }
    // A resync may have missed the notice that opened writes.
    queueResync(event.name === 'resync' || event.payload.writesOpened === true);
  }
  const unsubscribe = route.subscribe(onEvent);

  /**
   * Sends one diffed patch. A reply lost on the way is resent with the same
   * key, and the save's outcome is reported unknown (authority unconfirmed)
   * until the resend settles. Once any attempt is unknown, the save never
   * runs its updater again: a later conflict may be its own first commit.
   */
  async function send(
    base: Snapshot<T>,
    patch: Partial<T>,
    sent: Record<string, unknown>,
    writeRoute: DomainPreferencesUpdateOptions['route'],
    expectedEnablement: DomainPreferencesUpdateOptions['expectedEnablement'],
  ): Promise<SaveOutcome<T>> {
    const idempotencyKey = randomUUID();
    // The enablement precondition travels with every attempt, so the daemon
    // judges it in the commit that writes, never on this cached read.
    const params = {
      patch: sent,
      expectedRevision: base.revision,
      ...(expectedEnablement !== undefined && { expectedEnablement }),
      _meta: { idempotencyKey },
    };
    // The exact patch sent is classified; caller patches never are. Parsed
    // before delivery: a refused value is this save's error, never an
    // unknown outcome.
    let call: (
      callOptions: CanopyClientInstructionOptions,
    ) => Promise<ConfigDocumentGetResult>;
    if (
      writeRoute === 'internal' &&
      classifyPreferenceWrite(sent) === 'owner'
    ) {
      const ownerParams = ConfigDocumentOwnerUpdateParamsSchema.parse(params);
      call = (callOptions): Promise<ConfigDocumentGetResult> =>
        route.ownerUpdate(ownerParams, callOptions);
    } else {
      const openParams = ConfigDocumentUpdateParamsSchema.parse(params);
      call = (callOptions): Promise<ConfigDocumentGetResult> =>
        route.update(openParams, callOptions);
    }
    const predicted: PreferencesChange<T> = {
      previous: base.stored,
      next: predictNext(base.stored, patch),
    };
    await hooks.beforeSave?.(predicted, sent);
    let uncertain = false;
    let inFlight = false;
    const markUncertain = (): void => {
      if (uncertain) return;
      uncertain = true;
      hooks.onSaveOutcomeUnknown?.(predicted);
    };
    readSequence += 1;
    const readMark = readSequence;
    const saved = (async (): Promise<PreferencesChange<T>> => {
      let document: ConfigDocumentGetResult;
      try {
        document = await deliverCanopy(
          async ({ signal }) => {
            inFlight = true;
            try {
              return await call({ metadata: { idempotencyKey }, signal });
            } catch (error) {
              if (
                isUnknownKeyedWriteOutcome(toCanopyClientError(error).payload)
              )
                markUncertain();
              else if (!signal.aborted) inFlight = false;
              throw error;
            }
          },
          { replay: 'same_idempotency_key' },
        );
      } catch (error) {
        if (
          uncertain ||
          inFlight ||
          (error instanceof CanopyClientError &&
            isUnknownKeyedWriteOutcome(error.payload))
        ) {
          markUncertain();
          throw new DaemonPreferencesSendInDoubtError(sent);
        }
        throw error;
      }
      const change = { previous: base.stored, next: decode(document) };
      if (document.revision !== base.revision) {
        pendingEchoes = [...pendingEchoes, document.revision].slice(
          -MAX_PENDING_ECHOES,
        );
      }
      adopt(
        {
          revision: document.revision,
          stored: change.next,
          loadError: document.loadError,
          legacy: base.legacy,
          persisted: true,
          savesHeld: base.savesHeld,
          session: base.session,
          readMark,
        },
        'own',
      );
      hooks.onSaveDurable?.(change);
      return change;
    })();
    const save = saved.then(noop);
    try {
      await (hooks.trackSave ? hooks.trackSave(save, predicted) : save);
      return { kind: 'committed', change: await saved };
    } catch (error) {
      if (error instanceof CanopyOutcomeUnknownError) queueResync();
      if (isRevisionConflict(error)) return { kind: 'conflict', error };
      if (isEnablementChainBroken(error)) {
        queueResync();
        throw new PreferencesEnablementChainBrokenError();
      }
      if (isDaemonRecoveryRefusal(error)) {
        queueResync();
        throw new DaemonPreferencesRecoveryRequiredError();
      }
      throw error;
    }
  }

  async function write(
    updater: PreferencesUpdater<T>,
    onCommitted: ((committed: T) => void) | undefined,
    updateOptions: DomainPreferencesUpdateOptions,
  ): Promise<PortPreferencesChange<T>> {
    if (snapshot === null && updateOptions.isClientOnly !== undefined) {
      // A cold cache is no reason to reach the daemon for a client-only
      // save: the updater runs on the defaults first. Anything else it
      // answers there, a refusal included, decides nothing; the document is
      // loaded and the updater runs again (updaters may re-run). The
      // defaults stand in for a domain document nobody has read, so the
      // recovery latch stays on until a load proves it.
      const provisional = codec.defaults;
      const clientOnly = await Promise.resolve()
        .then(() => updater(provisional))
        .then(
          (patch) => patch === null && updateOptions.isClientOnly?.() === true,
          () => false,
        );
      if (clientOnly)
        return { previous: provisional, next: provisional, unread: true };
    }
    let base = await current();
    for (let attempt = 1; ; attempt += 1) {
      // A held save is sent: the daemon's write latch holds it.
      if (base.legacy.kind === 'pending' && !base.savesHeld)
        throw new DaemonPreferencesRecoveryRequiredError();
      const previous = base.stored;
      const patch = await updater(previous);
      // Over a held restore, `previous` is a domain document no read proved.
      if (patch === null && updateOptions.isClientOnly?.() === true)
        return base.legacy.kind === 'pending'
          ? { previous, next: previous, unread: true }
          : { previous, next: previous };
      const sent =
        patch === null
          ? {}
          : patchToSend(previous, patch, base.legacy.kind === 'pending');
      if (Object.keys(sent).length > 0 && patch !== null) {
        const outcome = await send(
          base,
          patch,
          sent,
          updateOptions.route,
          updateOptions.expectedEnablement,
        );
        if (outcome.kind === 'committed') {
          const { change } = outcome;
          await hooks.afterSave?.(change);
          hooks.onCommitted?.(change.next);
          onCommitted?.(change.next);
          return change;
        }
        if (attempt >= DAEMON_PREFERENCES_UPDATE_ATTEMPTS) throw outcome.error;
      } else {
        // `null`, `{}` or nothing changed: a decision on `previous`, which
        // stands only while it is the stored document.
        const latest = await fetchSnapshot();
        if (latest.revision === base.revision) {
          adopt(latest, 'discovered');
          const change = { previous, next: previous };
          if (patch !== null) {
            await hooks.afterSave?.(change);
            hooks.onCommitted?.(previous);
            onCommitted?.(previous);
          }
          return change;
        }
        adopt(latest, 'discovered');
        base = latest;
        if (attempt >= DAEMON_PREFERENCES_UPDATE_ATTEMPTS)
          throw conflictsExhausted();
        continue;
      }
      const latest = await fetchSnapshot();
      adopt(latest, 'discovered');
      base = latest;
    }
  }

  function projectLoadError(
    error: ConfigDocumentLoadError,
  ): PreferencesLoadError {
    return {
      timestamp: error.timestamp,
      reason: error.reason,
      message: LOAD_ERROR_MESSAGES[error.reason],
      filePath: options.paths.document,
      // The daemon says a copy was set aside, not where.
      ...(error.restored && { restoredFromPath: options.paths.lastGood }),
      ...(error.code !== undefined && { code: error.code }),
      ...(error.expectedVersion !== undefined && {
        expectedVersion: error.expectedVersion,
      }),
      ...(error.actualVersion !== undefined && {
        actualVersion: error.actualVersion,
      }),
    };
  }

  // Inside the held serial slot, `load` is `current`: `loaded` would queue a
  // re-read behind that same slot (CAN-9909).
  const readAuthorityUnqueued = async (
    readOptions: { includeServed?: boolean } = {},
    load: () => Promise<Snapshot<T>> = loaded,
  ): Promise<PreferencesAuthorityRead<T>> => {
    const unreadable = (served: T): PreferencesAuthorityRead<T> => ({
      preferences: codec.defaults,
      authority: 'unreadable',
      ...(readOptions.includeServed === true ? { served } : {}),
    });
    let state: Snapshot<T>;
    try {
      state = await load();
    } catch {
      // An unreachable daemon proves nothing.
      return unreadable(codec.defaults);
    }
    if (state.legacy.kind === 'pending')
      return unreadable(codec.project(state.stored));
    if (!state.persisted)
      return { preferences: codec.defaults, authority: 'absent' };
    return { preferences: codec.project(state.stored), authority: 'ok' };
  };

  return {
    update: (updater, onCommitted, updateOptions) => {
      const run = runSerial(() => write(updater, onCommitted, updateOptions));
      writesTail = run.then(noop, noop);
      return run;
    },
    // `read` waits for `writesTail` and `loaded` queues behind it, this slot
    // included: the operation reads through `current` instead (CAN-9909).
    runSerialized: (operation) => {
      const run = runSerial(() =>
        operation(
          (readOptions) => readAuthorityUnqueued(readOptions, current),
          async () => (await current()).stored,
          async (adoptOptions) => {
            // After a commit, every read sent so far may predate it, whether
            // or not this re-read lands. A read-only retry commits nothing,
            // so a read already sent since the commit keeps its proof.
            if (adoptOptions?.readOnly !== true)
              externalCommitMark = readSequence;
            if (snapshot !== null) adopt(await fetchSnapshot(), 'discovered');
            return true;
          },
        ),
      );
      writesTail = run.then(noop, noop);
      return run;
    },
    // Projected on each read with this process's live catalog, as the
    // repository projects on each read in process.
    read: async (view) => {
      await writesTail;
      const { stored } = await loaded();
      return view === 'runtime' ? codec.project(stored) : stored;
    },
    readAuthority: async (readOptions = {}) => {
      await writesTail;
      return readAuthorityUnqueued(readOptions);
    },
    hasPersistedState: async () => (await loaded()).persisted,
    // Raw stored bytes never cross the protocol: a persisted document reads
    // as unreadable, so format migrations skip it rather than guess.
    readStoredPayload: async () => {
      try {
        return (await loaded()).persisted
          ? { kind: 'unreadable' }
          : { kind: 'missing' };
      } catch {
        return { kind: 'unreadable' };
      }
    },
    // The daemon's own saves record the generation.
    stampGeneration: () => Promise.resolve('present'),
    flush: () => writesTail,
    idle: () => writesTail,
    refresh: async () => {
      await writesTail;
      await runSerial(async () => {
        try {
          adoptDiscovered(await fetchSnapshot());
        } catch (error: unknown) {
          // Drop the readable snapshot so callers cannot read a stale
          // pre-mutation preference while the daemon is unreachable, while
          // preserving the comparison baseline so delayed commits and
          // recovery reads still fire foreign-commit reload effects.
          log.error(
            'Preferences cache could not be refreshed from the daemon; dropping cached snapshot.',
            error,
          );
          if (snapshot !== null) invalidatedBaseline = snapshot;
          snapshot = null;
          loading = null;
        }
      });
    },
    // Unknown until the first read: unproven, so treated as latched.
    isRecoveryLatched: () =>
      snapshot === null || snapshot.legacy.kind === 'pending',
    holdsSaves: () => snapshot?.savesHeld === true,
    isLive: () => live(snapshot),
    acknowledged: () => snapshot?.stored ?? null,
    peekLoadError: () =>
      snapshot?.loadError ? projectLoadError(snapshot.loadError) : null,
    acknowledgeLoadError: () => {
      const pending = snapshot?.loadError;
      if (snapshot === null || !pending) return;
      snapshot = { ...snapshot, loadError: null };
      route
        .acknowledgeLoadError({ timestamp: pending.timestamp })
        .catch((error: unknown) =>
          log.error('The preferences notice could not be cleared.', error),
        );
    },
    hasPendingOverlay: () => Promise.resolve(false),
    isDaemonOwned: () => true,
    migrateNotificationOffer: async () => {
      await writesTail;
      if (!route.migrateNotificationOffer) {
        throw new Error(
          'Daemon preferences route is missing migrateNotificationOffer.',
        );
      }
      return runSerial(async () => {
        const next = await fetchSnapshot(() => {
          if (!route.migrateNotificationOffer) {
            throw new Error(
              'Daemon preferences route is missing migrateNotificationOffer.',
            );
          }
          return route.migrateNotificationOffer();
        });
        adoptDiscovered(next);
        return next.stored;
      });
    },
    migrationTimestamp: () => (migrationTimestamp ??= new Date().toISOString()),
    resetForTests: () => {
      snapshot = null;
      invalidatedBaseline = null;
      loading = null;
      migrationTimestamp = undefined;
      pendingEchoes = [];
      discovered = null;
      writesOpened = false;
      announced = null;
      readSequence = 0;
      externalCommitMark = 0;
    },
    readLegacyClientLocal: async (): Promise<LegacyClientLocalRead> => {
      let state: Snapshot<T>;
      try {
        state = await loaded();
      } catch (error) {
        if (toCanopyClientError(error).payload.kind === 'unavailable')
          return { kind: 'pending', served: {} };
        throw error;
      }
      const { legacy } = state;
      if (legacy.kind === 'read')
        return { kind: 'read', values: legacy.values };
      if (legacy.kind === 'pending')
        return { kind: 'pending', served: legacy.served };
      return { kind: 'missing' };
    },
    // A fresh authority read, as the in-process answer is, never the cache:
    // the daemon judges it on what that read saw (CAN-7991). A daemon that
    // does not report it, or cannot be reached, proves nothing.
    readStoredProductAnalyticsChoice: async () => {
      await writesTail;
      try {
        const { storedUsageData } = await route.get();
        return storedUsageData?.productAnalytics ?? 'unconfirmed';
      } catch {
        return 'unconfirmed';
      }
    },
    dispose: () => unsubscribe(),
  };
}
