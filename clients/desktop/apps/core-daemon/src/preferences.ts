import { posix } from 'node:path';
import {
  createCoreEventsModule,
  defineRuntimeModule,
  type CoreEventRecord,
  type EventJournal,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  createConfigCommitEvents,
  configDocumentRevision,
  type ConfigCommitEvents,
} from '@canopy/core-runtime/node/preferences/commit-events';
import {
  createDaemonPreferences,
  type DaemonPreferences,
  type DaemonStoredPreferences,
} from '@canopy/core-runtime/node/preferences/daemon-document';
import { isDaemonPreferencesWriter } from '@canopy/core-runtime/node/preferences/daemon-writer-row';
import { createCoreConfigDocumentHandlers } from '@canopy/core-runtime/node/preferences/document-handlers';
import {
  logPreferencesWarning,
  type PreferencesLog,
} from '@canopy/core-runtime/node/preferences/document';
import {
  CHAT_SUMMARY_MODEL_SELECTION_MIGRATION_KEY,
  DEFAULT_PREFERENCES,
  DESKTOP_PREFERENCES_CODEC,
  LOCAL_MEMORY_MODEL_FROM_SUMMARY_MIGRATION_KEY,
  createPreferenceFormatMigrations,
  installPreferencesNormalizationEnvironment,
  type PreferenceMigrationLedger,
  type PreferenceMigrationSnapshots,
  type PreferenceMigrationStore,
} from '@canopy/core-runtime/node/preferences/domain';
import { DOMAIN_PREFERENCES_RECORD_CODEC } from '@canopy/core-runtime/node/preferences/domain/record-codec';
import { PREFERENCES_BACKUPS_FOLDER } from '@canopy/core-runtime/node/preferences/family';
import { openDaemonPreferenceMigrationLedger } from '@canopy/core-runtime/node/preferences/migration-ledger';
import {
  activatePreferencesOwnerFlip,
  type PreferencesOwnerFlipOutcome,
} from '@canopy/core-runtime/node/preferences/owner-flip-activation';
import type {
  PreferencesGenerationStamp,
  PreferencesRepository,
} from '@canopy/core-runtime/node/preferences/repository';
import type { CanopyHandlerContext } from '@canopy/core-runtime/runtime/types';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  CONFIG_DOCUMENT_WRITES_HELD_REASON,
  CONFIG_GRANTS,
  CORE_CONFIG_INVALIDATED_EVENT,
  CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
  CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
  CORE_CONFIG_EVENT_FAMILY,
} from '@canopy/protocol/canopy-core';
import type { McpRemovalSavesHeldCause } from '@canopy/protocol/mcp-removal';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type {
  ClaudeModPreferencesPatch,
  ClaudeModPreferencesSnapshot,
} from '@canopy/core-runtime/node/catalog/claude-mods-handlers';
import { USAGE_DATA_KEYS } from '@canopy/protocol/usage-data';
import { createDaemonPreferenceModelFacts } from './preference-model-facts';
import type { KeepAwakePreferenceSource } from './wake-lock';
import { createWriteLatch, type WriteLatch } from './write-latch';

/*
 * The daemon's preference document (CAN-8106, CAN-5722 slice D2a): D1's
 * module over the domain codec and the static model facts, its commit events
 * on `core.events`, and the CAN-7926 operations. The daemon composes it
 * where the ownership rows make it the preferences writer, including the
 * compiled rows (CAN-8422). Interface callers read the document and its
 * client-local seed and write through the shared save rules; the proven
 * owner writes on the owner path.
 * At load (CAN-8139, slice F1a) it runs the owner-flip activation (CAN-8052)
 * and saves at envelope version 2. The daemon loads only once it holds its
 * endpoint, and its readiness waits up to `PREFERENCE_ACTIVATION_READINESS_MS`
 * for it (CAN-8592), so a daemon that loses the endpoint never writes here.
 * Reads are served throughout; writes are refused by one latch until the
 * activation admits them, the format migrations ran from the payload captured
 * before it, and the generation is stamped.
 */

/** What a peer connection gets where the daemon serves the document. */
export const DAEMON_PREFERENCE_CALLER_GRANTS = [
  CONFIG_GRANTS.read,
  CONFIG_GRANTS.documentWrite,
  'core.events.read',
] as const;

/** What the proven owner gets there: the owner path. */
export const DAEMON_PREFERENCE_OWNER_GRANTS = [
  CONFIG_GRANTS.documentOwn,
] as const;

/** As the desktop default (`DEFAULT_PREFERENCES.keepSystemAwakeWhileAgentsActive`). */
const KEEP_AWAKE_DEFAULT = true;

/** The envelope the daemon saves once it owns preferences (r4 section 5). */
const DAEMON_PREFERENCES_WRITE_VERSION = 2;

/**
 * Last-good stays at version 1 with the primary's generation and payload, so
 * v1.17 to v1.26, which latch on a version 2 primary, still serve it read-only
 * (CAN-8422).
 */
const DAEMON_PREFERENCES_LAST_GOOD_WRITE_VERSION = 1;

/** The least time between two retries of a deferred activation. */
const ACTIVATION_RETRY_MS = 10_000;

/** A process on this data root, from its presence record, never this one. */
export interface DaemonPreferencePeer {
  /** The record's label: `electron`, `cli`, `daemon`, `unknown`, and so on. */
  readonly hostKind: string;
  /**
   * The peer's build saves preferences through the daemon, as the flip
   * builds do: its presence record carries CAN-8141's fact.
   */
  readonly flipBuild: boolean;
}

/** Host kinds that never save preferences themselves. */
const DAEMON_HOST_KINDS: ReadonlySet<string> = new Set(['daemon']);

/**
 * The activation's `preFlipWriters`: every live peer that may still save
 * preferences itself. A peer without the flip-build fact counts, so a build
 * from before the flip, or one that can't be identified, defers the flip.
 */
export function preFlipPreferenceWriters(
  peers: readonly DaemonPreferencePeer[],
): string[] {
  return peers
    .filter(
      ({ hostKind, flipBuild }) =>
        !flipBuild && !DAEMON_HOST_KINDS.has(hostKind),
    )
    .map(({ hostKind }) => hostKind);
}

/** The activation's own copies, as `owner-flip-activation.ts` names them. */
const OWNER_FLIP_COPY = /^owner-flip-\d{8}T\d{9}Z-[0-9a-f]{8}$/;

/**
 * Trusted host proof for the activation's backup: only its own copies under
 * the daemon's data root, which is never inside a checkout.
 */
function isOwnerFlipCopyOutsideCheckouts(
  dataRootRelativePath: string,
): boolean {
  return (
    posix.dirname(dataRootRelativePath) === PREFERENCES_BACKUPS_FOLDER &&
    OWNER_FLIP_COPY.test(posix.basename(dataRootRelativePath))
  );
}

export interface DaemonPreferenceLog extends PreferencesLog {
  info(message: string, details: unknown): void;
  warn(message: string, details: unknown): void;
}

export interface DaemonPreferenceDocumentOptions {
  readonly dataRoot: string;
  /** The runtime's `daemonEpoch`, shared by the commit event journal. */
  readonly daemonEpoch: string;
  /**
   * W5e's journal where the daemon serves it: its `core.events` serves the
   * `core.config` family too, so this document composes no second one.
   */
  readonly journal?: EventJournal<CoreEventRecord>;
  /** The host platform the facts validate the focus shortcut for. */
  readonly platform: string;
  readonly syncDirectory: (path: string) => Promise<'flushed' | 'unsupported'>;
  /** The rows that made the daemon the writer; the module checks every write against them. */
  readonly ownership: readonly StorageOwnershipRow[];
  /**
   * Trusted test ledger for the raw-payload format migrations. Without one,
   * each activation attempt opens the app's migration record (CAN-8140)
   * before it captures the payload.
   */
  readonly migrationLedger?: PreferenceMigrationLedger;
  /** Host fact: a file flush needs a handle opened for writing (Windows). */
  readonly flushRequiresWriteHandle: boolean;
  /** The other live processes on this data root, for `preFlipWriters`. */
  readonly peers: () => Promise<readonly DaemonPreferencePeer[]>;
  /** The least time between two retries of a deferred activation. */
  readonly activationRetryMs?: number;
  readonly clock?: () => number;
  readonly log: DaemonPreferenceLog;
}

export interface DaemonPreferenceDocument {
  readonly preferences: DaemonPreferences;
  /** The `core.config` commit event publisher shared with sibling config modules. */
  readonly commitEvents: ConfigCommitEvents;
  /** `core.config.document.*`, `.legacyClientLocal.get` and `.loadError.acknowledge`. */
  readonly module: RuntimeModule;
  /** The `core.events` modules this document adds: none on a shared journal. */
  readonly events: readonly RuntimeModule[];
  /** The keep-awake preference, read from this document. */
  readonly keepAwake: KeepAwakePreferenceSource;
  /**
   * The typed preferences and whether they could be read (CAN-9911 T05:
   * the global catalog selection). Writes nothing.
   */
  readTyped(): Promise<{
    preferences: PreferencesData;
    authority: 'ok' | 'absent' | 'unreadable';
  }>;
  /**
   * A client's typed change, through the write latch and the commit events
   * every save publishes (CAN-9911 T05). `null`, or a change that leaves the
   * document as it is, writes nothing.
   */
  updateTyped(
    updater: (latest: PreferencesData) => Partial<PreferencesData> | null,
  ): Promise<{ previous: PreferencesData; next: PreferencesData }>;
  /** The one admission check every preferences write path asks first. */
  readonly writes: Pick<WriteLatch, 'admit' | 'state'>;
  /** Why client saves are refused now; undefined once they are open. */
  savesHeldBy(): McpRemovalSavesHeldCause | undefined;
  /**
   * Resolves on this document's `writesOpened` event, or once `signal`
   * aborts: the caller bounds it. As a refused save does, it asks for the
   * retry a deferred activation is due.
   */
  waitForSavesOpen(signal: AbortSignal): Promise<void>;
  /** Publishes a `core.config.committed` event after a direct repository update. */
  readonly notifyCommitted: (change: {
    readonly previous: DaemonStoredPreferences;
    readonly next: DaemonStoredPreferences;
  }) => void;
  /** Read Claude Mod admission fields with authority status from this document. */
  readClaudeModsPreferences(): Promise<ClaudeModPreferencesSnapshot>;
  /** Commit a Claude Mod admission patch through the write latch and commit events. */
  updateClaudeModsPreferences(
    updater: (
      latest: Pick<
        ClaudeModPreferencesSnapshot,
        'claudeModAdmissions' | 'claudeModsDisabled'
      >,
    ) => ClaudeModPreferencesPatch | null,
  ): Promise<void>;
  /**
   * The daemon's own reads and saves of the document for its other modules
   * (CAN-9909 P1: the Ollama preferences): each save asks the latch as a
   * host write and publishes its commit as the document handlers do.
   */
  readonly hostStore: Pick<PreferenceMigrationStore, 'read' | 'update'>;
  /**
   * Captures the stored payload, runs the owner-flip activation, and on an
   * outcome that admits writes runs the format migrations that need the
   * payload as stored (finding 8) from that capture, stamps the generation
   * once and opens writes. The host runs it once, after it publishes its
   * endpoint and before it serves it, never at graph start: a daemon that
   * loses the endpoint must not write (CAN-8592). Every outcome is logged,
   * nothing is thrown. A later call only waits for a retry in flight.
   */
  load(): Promise<void>;
  /**
   * Retries a deferred activation: the host calls it on each new
   * connection, and a refused write calls it too. At most one runs, and at
   * most once every `activationRetryMs`: a call during an attempt, or sooner
   * than that, runs once when both allow.
   */
  retryActivation(): void;
  /**
   * Stops retries and resolves once no activation attempt or queued save can
   * still write the family; never rejects. Memoized: the stop hook and the
   * host's own wait share one (CAN-8592). A phase deadline can end the
   * hook's wait early, so the host awaits this before it withdraws its
   * endpoint.
   */
  quiesce(): Promise<void>;
}

/** Every outcome but a deferral either admits writes or holds them until restart. */
function logActivation(
  log: DaemonPreferenceLog,
  outcome: PreferencesOwnerFlipOutcome,
): void {
  switch (outcome.kind) {
    case 'inert':
      log.warn(
        'The preferences owner flip is inert under these rows; preference saves are held.',
        { outcome: outcome.kind },
      );
      return;
    case 'deferred':
      log.warn(
        'An app from before the preferences owner flip is running; preference saves are held until it quits.',
        { outcome: outcome.kind, peers: outcome.peers },
      );
      return;
    case 'active':
      log.info('The daemon owns preferences.', { outcome: outcome.kind });
      return;
    case 'owned-elsewhere':
      log.warn(
        'The preferences owner record names another owner; preference saves are held.',
        { outcome: outcome.kind, owner: outcome.owner },
      );
      return;
    case 'record-unreadable':
      log.warn(
        'The preferences owner record could not be read; preference saves are held.',
        { outcome: outcome.kind, reason: outcome.reason },
      );
      return;
    case 'activated':
      log.info(
        'The daemon took over preferences: backed up, saved at version 2 and recorded as the owner.',
        { outcome: outcome.kind, backupPath: outcome.backup.backupPath },
      );
      return;
    case 'pending':
      // The activation logged the step's error.
      log.warn(
        'The daemon serves preferences without its owner record; the next launch retries it.',
        { outcome: outcome.kind, step: outcome.step },
      );
      return;
  }
}

/** Why saves stay held after `outcome`, for the person whose change waits. */
function savesHeldCause(
  outcome: PreferencesOwnerFlipOutcome,
): McpRemovalSavesHeldCause {
  switch (outcome.kind) {
    case 'deferred':
      // `unknown` alone may be a list that failed, not an app that runs.
      return outcome.peers.some((peer) => peer !== 'unknown')
        ? 'olderApp'
        : 'starting';
    case 'record-unreadable':
      return 'ownerUnreadable';
    case 'owned-elsewhere':
    case 'inert':
      return 'otherOwner';
    case 'active':
    case 'activated':
    case 'pending':
      return 'starting';
  }
}

function logStamp(
  log: DaemonPreferenceLog,
  stamp: PreferencesGenerationStamp,
): void {
  if (stamp === 'stamped' || stamp === 'present' || stamp === 'fresh')
    log.info('The preferences generation is recorded.', { stamp });
  else
    logPreferencesWarning(
      log,
      'The preferences generation could not be recorded.',
      { stamp },
    );
}

/**
 * How long the daemon's readiness waits for the first activation attempt
 * (CAN-8592): about 15 ms at steady state and 95 ms on the first flip launch.
 * 1 s absorbs a slow disk; past it the attempt finishes in the background and
 * the latch refuses writes meanwhile, which the outbox holds. Revisit if
 * first-flip-launch readiness regresses materially.
 */
export const PREFERENCE_ACTIVATION_READINESS_MS = 1_000;

/** A write handler that asks the latch first. */
function gated<P, R>(
  latch: WriteLatch,
  handler: (params: P, context: CanopyHandlerContext) => Promise<R>,
): (params: P, context: CanopyHandlerContext) => Promise<R> {
  return async (params, context) => {
    latch.admit('client');
    return handler(params, context);
  };
}

/** The typed preferences the format migrations read and patch. */
function typed(record: DaemonStoredPreferences): PreferencesData {
  return {
    ...DEFAULT_PREFERENCES,
    ...DESKTOP_PREFERENCES_CODEC.normalize(record, 'persisted'),
  };
}

const recordOf = (value: object): Record<string, unknown> => ({ ...value });

/** The format migrations the daemon runs at load, from the captured payload. */
const LOAD_MIGRATION_KEYS = [
  CHAT_SUMMARY_MODEL_SELECTION_MIGRATION_KEY,
  LOCAL_MEMORY_MODEL_FROM_SUMMARY_MIGRATION_KEY,
] as const;

/**
 * `ledger` with whether each load migration has run decided now, with the
 * capture, before the activation's version 2 save. A record that can't be
 * read counts as run, so the migrations skip and saves still open, as
 * Electron main skips on a ledger it can't trust (r8 section 4). The version
 * 2 save then marks them for every later launch (CAN-8140).
 */
async function decidedLedger(
  ledger: PreferenceMigrationLedger,
  log: DaemonPreferenceLog,
): Promise<PreferenceMigrationLedger> {
  const decided = new Map<string, boolean>();
  for (const key of LOAD_MIGRATION_KEYS) {
    try {
      decided.set(key, await ledger.hasRun(key));
    } catch (error) {
      decided.set(key, true);
      log.warn(
        'The migration record could not be read; skipping a preference format migration.',
        { key, error: String(error) },
      );
    }
  }
  return {
    hasRun: (key) => {
      const run = decided.get(key);
      return run === undefined ? ledger.hasRun(key) : Promise.resolve(run);
    },
    markRun: async (key) => {
      await ledger.markRun(key);
      if (decided.has(key)) decided.set(key, true);
    },
  };
}

export function createDaemonPreferenceDocument(
  options: DaemonPreferenceDocumentOptions,
): DaemonPreferenceDocument {
  const { log } = options;
  // Process-wide: the daemon has no other codec host.
  installPreferencesNormalizationEnvironment(
    createDaemonPreferenceModelFacts({ platform: options.platform }),
  );
  const events = createConfigCommitEvents({
    epoch: options.daemonEpoch,
    ...(options.journal && { journal: options.journal }),
  });
  const clock = options.clock ?? Date.now;
  const retryMs = options.activationRetryMs ?? ACTIVATION_RETRY_MS;

  // `deferred` retries; `held` waits for a restart; `admitted` is final.
  let phase: 'loading' | 'deferred' | 'held' | 'admitted' = 'loading';
  // What the last attempt found; an attempt that failed says nothing more.
  let heldBy: McpRemovalSavesHeldCause = 'starting';
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  let attempting: Promise<void> | undefined;
  // A trigger an attempt in flight or the interval held back, run once later:
  // the app that deferred the flip may quit between two triggers.
  let triggeredDuringAttempt = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let stopping = false;
  let quiescing: Promise<void> | undefined;
  const cancelRetryTimer = (): void => {
    if (retryTimer === undefined) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };
  const retryActivation = (): void => {
    if (stopping) return;
    // Also during the first attempt: clients connect while it runs.
    if (attempting !== undefined) {
      triggeredDuringAttempt = true;
      return;
    }
    if (phase !== 'deferred') return;
    const wait = lastAttemptAt + retryMs - clock();
    if (wait > 0) {
      retryTimer ??= setTimeout(() => {
        retryTimer = undefined;
        retryActivation();
      }, wait);
      retryTimer.unref?.();
      return;
    }
    cancelRetryTimer();
    log.info('The preferences owner flip is retried.', {});
    // Never rejects: an attempt logs its own failure.
    void run();
  };
  const latch = createWriteLatch({
    message: "Preferences can't be saved yet.",
    reason: CONFIG_DOCUMENT_WRITES_HELD_REASON,
    onRefused: retryActivation,
  });
  const preferences = createDaemonPreferences({
    dataRoot: options.dataRoot,
    codec: DOMAIN_PREFERENCES_RECORD_CODEC,
    usageDataKeys: USAGE_DATA_KEYS,
    syncDirectory: options.syncDirectory,
    ownership: options.ownership,
    writeVersion: DAEMON_PREFERENCES_WRITE_VERSION,
    lastGoodWriteVersion: DAEMON_PREFERENCES_LAST_GOOD_WRITE_VERSION,
    // Until the activation admits writes, an app from before the flip may
    // still save the family: a read serves a damaged primary's last-good
    // without restoring it (CAN-8592). Every save already asks the latch.
    readMayRecover: () => latch.state() !== 'closed',
    hooks: events.hooks,
    log,
    platform: options.platform,
  });
  const { repository, codec } = preferences;
  const handlers = createCoreConfigDocumentHandlers({
    preferences,
    events,
    admitWrite: () => latch.admit('client'),
  });

  // The activation's version 2 save publishes its commit as any other does.
  const activationRepository: Pick<
    PreferencesRepository<DaemonStoredPreferences>,
    'update' | 'hasPersistedState'
  > = {
    hasPersistedState: () => repository.hasPersistedState(),
    update: (updater, onCommitted) => {
      let previous: DaemonStoredPreferences | undefined;
      return repository.update(
        (latest) => {
          previous = latest;
          return updater(latest);
        },
        (committed) => {
          if (previous !== undefined)
            events.committed({ previous, next: committed });
          onCommitted?.(committed);
        },
      );
    },
  };

  const store: PreferenceMigrationStore = {
    read: async () => typed(await repository.read('persisted')),
    update: async (updater) => {
      latch.admit('host');
      let previous: DaemonStoredPreferences | undefined;
      const change = await repository.update(
        async (latest) => {
          const patch = await updater(typed(latest));
          if (patch === null) return null;
          const record = recordOf(patch);
          const next = codec.merge(latest, record, {
            loadError: repository.peekLoadError(),
            migrationTimestamp: () => repository.migrationTimestamp(),
          });
          // As the document handlers: an unchanged revision writes nothing.
          if (configDocumentRevision(next) === configDocumentRevision(latest))
            return null;
          previous = latest;
          return record;
        },
        (committed) => {
          if (previous !== undefined)
            events.committed({ previous, next: committed });
        },
      );
      return typed(change.next);
    },
    peekLoadError: () => repository.peekLoadError(),
    hasPersistedState: () => repository.hasPersistedState(),
    readStoredPayload: () => repository.readStoredPayload(),
  };

  const attempt = async (): Promise<void> => {
    lastAttemptAt = clock();
    if (!isDaemonPreferencesWriter(options.ownership)) {
      // Nothing is captured, and the app's migration record is never opened.
      phase = 'held';
      heldBy = 'otherOwner';
      logActivation(log, { kind: 'inert' });
      return;
    }
    let snapshots: PreferenceMigrationSnapshots;
    let migrations: ReturnType<typeof createPreferenceFormatMigrations>;
    let outcome: PreferencesOwnerFlipOutcome;
    try {
      // Per attempt: its "already version 2" fact must predate this
      // attempt's conversion, never an earlier attempt's.
      const ledger =
        options.migrationLedger ??
        (await openDaemonPreferenceMigrationLedger({
          dataRoot: options.dataRoot,
          log,
        }));
      // One read of the payload as stored, and which migrations are due,
      // before the version 2 save normalizes it; through the silent restore
      // of a downgrade reset.
      migrations = createPreferenceFormatMigrations({
        ledger: await decidedLedger(ledger, log),
        store,
      });
      snapshots = await migrations.capturePreferenceMigrationSnapshots();
      outcome = await activatePreferencesOwnerFlip({
        dataRoot: options.dataRoot,
        repository: activationRepository,
        preFlipWriters: async () =>
          preFlipPreferenceWriters(await options.peers()),
        // Every write to the row goes through this repository's queue.
        quiesce: (operation) => operation(),
        isOutsideCheckouts: isOwnerFlipCopyOutsideCheckouts,
        syncDirectory: options.syncDirectory,
        flushRequiresWriteHandle: options.flushRequiresWriteHandle,
        ownership: options.ownership,
        clock,
        log,
      });
    } catch (error) {
      phase = 'deferred';
      log.error(
        'The preferences owner flip did not finish; preference saves are held and it is retried.',
        error,
      );
      return;
    }
    logActivation(log, outcome);
    heldBy = savesHeldCause(outcome);
    if (outcome.kind === 'deferred') {
      phase = 'deferred';
      return;
    }
    if (
      outcome.kind !== 'active' &&
      outcome.kind !== 'activated' &&
      outcome.kind !== 'pending'
    ) {
      phase = 'held';
      return;
    }
    latch.admitHost();
    try {
      await migrations.migrateChatSummaryModelSelection(
        snapshots.chatSummaryModelSelection,
      );
      await migrations.migrateLocalMemoryModelFromSummary(
        snapshots.localMemoryModel,
      );
    } catch (error) {
      // Saves open regardless. The app's record counts the version 2 save
      // as the mark, so no later launch retries it (r8 section 4 residual).
      log.error('Preference format migrations did not finish.', error);
    }
    // Once: the version 2 save already recorded it; this covers a lost record.
    logStamp(log, await repository.stampGeneration(() => stopping));
    // A last-good an earlier daemon saved at version 2 goes back to version 1
    // now, not at the next save (CAN-8422). Best-effort, as any refresh.
    try {
      await repository.refreshLastGoodVersion();
    } catch (error) {
      log.error('Preferences last-good could not be rewritten.', error);
    }
    phase = 'admitted';
    latch.open();
    // The one signal that the saves this latch refused can be sent now.
    events.writesOpened();
    log.info('Preference saves are open.', { outcome: outcome.kind });
  };
  const run = (): Promise<void> => {
    const current = attempt()
      .catch((error: unknown) => {
        phase = 'deferred';
        log.error('The preferences owner flip did not finish.', error);
      })
      .finally(() => {
        attempting = undefined;
        if (!triggeredDuringAttempt) return;
        triggeredDuringAttempt = false;
        retryActivation();
      });
    attempting = current;
    return current;
  };
  // Runs once; a later call waits for a retry in flight. Never after stop.
  const load = (): Promise<void> =>
    attempting ??
    (phase === 'loading' && !stopping ? run() : Promise.resolve());

  const waitForSavesOpen = (signal: AbortSignal): Promise<void> => {
    if (latch.state() === 'open' || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const { journal } = events;
      // From the head in the same turn as the check above: none is missed.
      const subscribed = journal.subscribe(journal.head(), ({ event }) => {
        if (
          event.name === CORE_CONFIG_INVALIDATED_EVENT &&
          event.payload.writesOpened === true
        )
          end();
      });
      const end = (): void => {
        signal.removeEventListener('abort', end);
        if (subscribed.kind === 'subscribed') subscribed.unsubscribe();
        resolve();
      };
      signal.addEventListener('abort', end, { once: true });
      retryActivation();
    });
  };

  const quiesce = (): Promise<void> => {
    stopping = true;
    cancelRetryTimer();
    quiescing ??= (async (): Promise<void> => {
      try {
        await attempting;
        await repository.flush();
      } catch (error) {
        log.error(
          'Preferences did not settle before the daemon stopped.',
          error,
        );
      }
    })();
    return quiescing;
  };

  const readTyped: DaemonPreferenceDocument['readTyped'] = async () => {
    const read = await repository.readAuthority();
    return { preferences: typed(read.preferences), authority: read.authority };
  };
  const updateTyped: DaemonPreferenceDocument['updateTyped'] = async (
    updater,
  ) => {
    latch.admit('client');
    let previous: DaemonStoredPreferences | undefined;
    const change = await repository.update(
      (latest) => {
        previous = undefined;
        const patch = updater(typed(latest));
        if (patch === null) return null;
        const record = recordOf(patch);
        const next = codec.merge(latest, record, {
          loadError: repository.peekLoadError(),
          migrationTimestamp: () => repository.migrationTimestamp(),
        });
        // As the document handlers: an unchanged revision writes nothing.
        if (configDocumentRevision(next) === configDocumentRevision(latest))
          return null;
        previous = latest;
        return record;
      },
      (committed) => {
        if (previous !== undefined)
          events.committed({ previous, next: committed });
      },
    );
    return { previous: typed(change.previous), next: typed(change.next) };
  };

  const keepAwake: KeepAwakePreferenceSource = {
    read: async () => {
      const value = (await repository.read('persisted'))
        .keepSystemAwakeWhileAgentsActive;
      return typeof value === 'boolean' ? value : KEEP_AWAKE_DEFAULT;
    },
  };

  const readClaudeModsPreferences =
    async (): Promise<ClaudeModPreferencesSnapshot> => {
      const read = await repository.readAuthority();
      if (read.authority === 'unreadable') {
        return {
          authority: 'unreadable',
          claudeModAdmissions: [],
          claudeModsDisabled: false,
        };
      }
      const normalized = typed(read.preferences);
      return {
        authority: read.authority,
        claudeModAdmissions: [...normalized.claudeModAdmissions],
        claudeModsDisabled: normalized.claudeModsDisabled,
      };
    };

  const updateClaudeModsPreferences: DaemonPreferenceDocument['updateClaudeModsPreferences'] =
    async (updater) => {
      latch.admit('client');
      let previous: DaemonStoredPreferences | undefined;
      await repository.update(
        (latest) => {
          const current = typed(latest);
          const patch = updater({
            claudeModAdmissions: [...current.claudeModAdmissions],
            claudeModsDisabled: current.claudeModsDisabled,
          });
          if (patch === null) return null;
          const record = recordOf(patch);
          const next = codec.merge(latest, record, {
            loadError: repository.peekLoadError(),
            migrationTimestamp: () => repository.migrationTimestamp(),
          });
          if (configDocumentRevision(next) === configDocumentRevision(latest)) {
            return null;
          }
          previous = latest;
          return record;
        },
        (committed) => {
          if (previous !== undefined) {
            events.committed({ previous, next: committed });
          }
        },
      );
    };

  return {
    preferences,
    readTyped,
    updateTyped,
    commitEvents: events,
    module: defineRuntimeModule({
      name: 'core.config.document',
      plane: 'core',
      services: [
        {
          name: 'core.config.document',
          plane: 'core',
          // No graph-start hook: the host calls `load` once it holds the
          // endpoint (CAN-8592). Stop runs after the dispatcher's drain, as
          // Electron's quit: no queued save or the last-good refresh it
          // started is cut short, and no retried activation starts or is cut
          // short either.
          stop: { 7: () => quiesce() },
        },
      ],
      definitions: {
        queries: CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
        instructions: CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        // Reads are served in every state.
        queries: handlers.queries,
        instructions: {
          ...handlers.instructions,
          'core.config.document.update': gated(
            latch,
            handlers.instructions['core.config.document.update'],
          ),
          'core.config.document.ownerUpdate': gated(
            latch,
            handlers.instructions['core.config.document.ownerUpdate'],
          ),
        },
        streams: {},
      },
    }),
    events: options.journal
      ? []
      : [
          createCoreEventsModule({
            journal: events.journal,
            families: [CORE_CONFIG_EVENT_FAMILY],
          }),
        ],
    keepAwake,
    writes: latch,
    savesHeldBy: () => (latch.state() === 'open' ? undefined : heldBy),
    waitForSavesOpen,
    hostStore: store,
    notifyCommitted: (change): void => {
      events.committed(change);
    },
    readClaudeModsPreferences,
    updateClaudeModsPreferences,
    load,
    retryActivation,
    quiesce,
  };
}
