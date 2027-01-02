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
  settledBeforeStop,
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

export const DAEMON_PREFERENCE_CALLER_GRANTS = [
  CONFIG_GRANTS.read,
  CONFIG_GRANTS.documentWrite,
  'core.events.read',
] as const;

export const DAEMON_PREFERENCE_OWNER_GRANTS = [
  CONFIG_GRANTS.documentOwn,
] as const;

const KEEP_AWAKE_DEFAULT = true;

const DAEMON_PREFERENCES_WRITE_VERSION = 2;

const DAEMON_PREFERENCES_LAST_GOOD_WRITE_VERSION = 1;

const ACTIVATION_RETRY_MS = 10_000;

export interface DaemonPreferencePeer {
  readonly hostKind: string;
  readonly flipBuild: boolean;
}

const DAEMON_HOST_KINDS: ReadonlySet<string> = new Set(['daemon']);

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

const OWNER_FLIP_COPY = /^owner-flip-\d{8}T\d{9}Z-[0-9a-f]{8}$/;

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
  readonly daemonEpoch: string;
  readonly journal?: EventJournal<CoreEventRecord>;
  readonly platform: string;
  readonly syncDirectory: (path: string) => Promise<'flushed' | 'unsupported'>;
  readonly ownership: readonly StorageOwnershipRow[];
  readonly migrationLedger?: PreferenceMigrationLedger;
  readonly flushRequiresWriteHandle: boolean;
  readonly peers: () => Promise<readonly DaemonPreferencePeer[]>;
  readonly activationRetryMs?: number;
  readonly clock?: () => number;
  readonly log: DaemonPreferenceLog;
}

export interface DaemonPreferenceDocument {
  readonly preferences: DaemonPreferences;
  readonly commitEvents: ConfigCommitEvents;
  readonly module: RuntimeModule;
  readonly events: readonly RuntimeModule[];
  readonly keepAwake: KeepAwakePreferenceSource;
  readTyped(): Promise<{
    preferences: PreferencesData;
    authority: 'ok' | 'absent' | 'unreadable';
  }>;
  updateTyped(
    updater: (latest: PreferencesData) => Partial<PreferencesData> | null,
  ): Promise<{ previous: PreferencesData; next: PreferencesData }>;
  readonly writes: Pick<WriteLatch, 'admit' | 'state'>;
  savesHeldBy(): McpRemovalSavesHeldCause | undefined;
  waitForSavesOpen(signal: AbortSignal): Promise<void>;
  readonly notifyCommitted: (change: {
    readonly previous: DaemonStoredPreferences;
    readonly next: DaemonStoredPreferences;
  }) => void;
  readClaudeModsPreferences(): Promise<ClaudeModPreferencesSnapshot>;
  updateClaudeModsPreferences(
    updater: (
      latest: Omit<ClaudeModPreferencesSnapshot, 'authority'>,
    ) => ClaudeModPreferencesPatch | null,
  ): Promise<void>;
  readonly hostStore: Pick<PreferenceMigrationStore, 'read' | 'update'>;
  load(): Promise<void>;
  retryActivation(): void;
  quiesce(): Promise<void>;
}

const claudeAnswersOf = ({
  claudeModAdmissions,
  claudeModsDisabled,
  claudeProjectServerAdmissions = [],
  claudeProjectServerRefusals = [],
}: PreferencesData): Omit<ClaudeModPreferencesSnapshot, 'authority'> => ({
  claudeModAdmissions: [...claudeModAdmissions],
  claudeModsDisabled,
  claudeProjectServerAdmissions: [...claudeProjectServerAdmissions],
  claudeProjectServerRefusals: [...claudeProjectServerRefusals],
});

type FinishedActivation = Exclude<
  PreferencesOwnerFlipOutcome,
  { kind: 'stopped' }
>;

function logActivation(
  log: DaemonPreferenceLog,
  outcome: FinishedActivation,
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
      log.warn(
        'The daemon serves preferences without its owner record; the next launch retries it.',
        { outcome: outcome.kind, step: outcome.step },
      );
      return;
  }
}

function savesHeldCause(outcome: FinishedActivation): McpRemovalSavesHeldCause {
  switch (outcome.kind) {
    case 'deferred':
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

export const PREFERENCE_ACTIVATION_READINESS_MS = 1_000;

function gated<P, R>(
  latch: WriteLatch,
  handler: (params: P, context: CanopyHandlerContext) => Promise<R>,
): (params: P, context: CanopyHandlerContext) => Promise<R> {
  return async (params, context) => {
    latch.admit('client');
    return handler(params, context);
  };
}

function typed(record: DaemonStoredPreferences): PreferencesData {
  return {
    ...DEFAULT_PREFERENCES,
    ...DESKTOP_PREFERENCES_CODEC.normalize(record, 'persisted'),
  };
}

const recordOf = (value: object): Record<string, unknown> => ({ ...value });

const LOAD_MIGRATION_KEYS = [
  CHAT_SUMMARY_MODEL_SELECTION_MIGRATION_KEY,
  LOCAL_MEMORY_MODEL_FROM_SUMMARY_MIGRATION_KEY,
] as const;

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
  installPreferencesNormalizationEnvironment(
    createDaemonPreferenceModelFacts({ platform: options.platform }),
  );
  const events = createConfigCommitEvents({
    epoch: options.daemonEpoch,
    ...(options.journal && { journal: options.journal }),
  });
  const clock = options.clock ?? Date.now;
  const retryMs = options.activationRetryMs ?? ACTIVATION_RETRY_MS;

  let phase: 'loading' | 'deferred' | 'held' | 'admitted' = 'loading';
  let heldBy: McpRemovalSavesHeldCause = 'starting';
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  let attempting: Promise<void> | undefined;
  let triggeredDuringAttempt = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = new AbortController();
  let quiescing: Promise<void> | undefined;
  const cancelRetryTimer = (): void => {
    if (retryTimer === undefined) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };
  const retryActivation = (): void => {
    if (stop.signal.aborted) return;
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
      phase = 'held';
      heldBy = 'otherOwner';
      logActivation(log, { kind: 'inert' });
      return;
    }
    const readMigrations = async (): Promise<{
      readonly migrations: ReturnType<typeof createPreferenceFormatMigrations>;
      readonly snapshots: PreferenceMigrationSnapshots;
    }> => {
      const ledger =
        options.migrationLedger ??
        (await openDaemonPreferenceMigrationLedger({
          dataRoot: options.dataRoot,
          log,
        }));
      const migrations = createPreferenceFormatMigrations({
        ledger: await decidedLedger(ledger, log),
        store,
      });
      return {
        migrations,
        snapshots: await migrations.capturePreferenceMigrationSnapshots(),
      };
    };
    let read: Awaited<ReturnType<typeof readMigrations>>;
    let outcome: PreferencesOwnerFlipOutcome;
    try {
      const reading = readMigrations();
      if (!(await settledBeforeStop(reading, stop.signal))) return;
      read = await reading;
      outcome = await activatePreferencesOwnerFlip({
        dataRoot: options.dataRoot,
        repository: activationRepository,
        preFlipWriters: async () =>
          preFlipPreferenceWriters(await options.peers()),
        quiesce: (operation) => operation(),
        isOutsideCheckouts: isOwnerFlipCopyOutsideCheckouts,
        syncDirectory: options.syncDirectory,
        flushRequiresWriteHandle: options.flushRequiresWriteHandle,
        ownership: options.ownership,
        clock,
        log,
        signal: stop.signal,
      });
    } catch (error) {
      phase = 'deferred';
      log.error(
        'The preferences owner flip did not finish; preference saves are held and it is retried.',
        error,
      );
      return;
    }
    if (outcome.kind === 'stopped') return;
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
      await read.migrations.migrateChatSummaryModelSelection(
        read.snapshots.chatSummaryModelSelection,
      );
      await read.migrations.migrateLocalMemoryModelFromSummary(
        read.snapshots.localMemoryModel,
      );
    } catch (error) {
      log.error('Preference format migrations did not finish.', error);
    }
    logStamp(log, await repository.stampGeneration(() => stop.signal.aborted));
    if (stop.signal.aborted) return;
    try {
      await repository.refreshLastGoodVersion();
    } catch (error) {
      log.error('Preferences last-good could not be rewritten.', error);
    }
    if (stop.signal.aborted) return;
    phase = 'admitted';
    latch.open();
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
  const load = (): Promise<void> =>
    attempting ??
    (phase === 'loading' && !stop.signal.aborted ? run() : Promise.resolve());

  const waitForSavesOpen = (signal: AbortSignal): Promise<void> => {
    if (latch.state() === 'open' || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const { journal } = events;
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
    stop.abort();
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
          claudeProjectServerAdmissions: [],
          claudeProjectServerRefusals: [],
        };
      }
      return {
        authority: read.authority,
        ...claudeAnswersOf(typed(read.preferences)),
      };
    };

  const updateClaudeModsPreferences: DaemonPreferenceDocument['updateClaudeModsPreferences'] =
    async (updater) => {
      latch.admit('client');
      let previous: DaemonStoredPreferences | undefined;
      await repository.update(
        (latest) => {
          const current = typed(latest);
          const patch = updater(claudeAnswersOf(current));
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
          stop: { 7: () => quiesce() },
        },
      ],
      definitions: {
        queries: CORE_CONFIG_DOCUMENT_QUERY_DEFINITIONS,
        instructions: CORE_CONFIG_DOCUMENT_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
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
