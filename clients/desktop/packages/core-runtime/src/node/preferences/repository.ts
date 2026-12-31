import { randomUUID } from 'node:crypto';
import { isRecord } from '../w5/commit-log/is-record';
import { isStorageOutcomeUnknownError } from '../../storage';
import { StorageRowOwnerError } from '../../storage/owner-records';
import {
  type PreferencesDocument,
  type PreferencesLog,
  getErrorMessage,
  getErrorCode,
  isMissingDocumentError,
} from './document';
import type {
  PreferencesCodec,
  PreferencesReadView,
  PreferencesLoadError,
  PreferencesLoadErrorReason,
} from './codec';
import { PreferencesRecoveryRequiredError } from './errors';
import { createLastGoodRefresher } from './last-good-refresh';
import {
  PREFERENCES_ENVELOPE_WRITE_VERSION,
  isReadablePreferencesEnvelopeVersion,
  readPreferencesEnvelopeRecord,
} from '@canopy/protocol/preferences';
import {
  documentEnablementChain,
  documentGeneration,
  readPreferencesGeneration,
  writePreferencesGeneration,
  nextPreferencesGeneration,
  type PreferencesEnablementSnapshot,
} from './generation';

export interface PreferencesChange<T> {
  readonly previous: T;
  readonly next: T;
}
export interface PreferencesUpdateContext {
  readonly persisted: boolean;
  readonly generation: number | null;
  readonly lastEnablementAwareGeneration: number | null;
  readonly enablementChainSinceGeneration: number | null;
}

export type PreferencesUpdater<T> = (
  latest: T,
  context?: PreferencesUpdateContext,
) => Partial<T> | null | Promise<Partial<T> | null>;
export interface PreferencesAuthorityRead<T> {
  preferences: T;
  authority: 'ok' | 'absent' | 'unreadable';
  served?: T;
}
export type PreferencesGenerationStamp =
  | 'stamped'
  | 'present'
  | 'fresh'
  | 'degraded'
  | 'refused'
  | 'failed'
  | 'stopped';

export interface PreferencesRepositoryHooks<T> {
  /** Host durability prerequisites, before folder or generation bookkeeping. */
  beforeSave?(
    change: PreferencesChange<T>,
    document: PreferencesDocument,
  ): Promise<void>;
  /** Recovery failed and latched; after the latch and load error are set. */
  onRecoveryLatched?(details: PreferencesLoadError): void;
  /** Recovery restored last-good over the primary; before the load error is set. */
  onRecovered?(restored: T): void;
  /**
   * A read no longer serves a restore it could not write (`readMayRecover`),
   * so what readers were served is proven or settled otherwise.
   */
  onProvisionalResolved?(): void;
  /** Called synchronously when a save starts (its record write is in flight); returns a promise settling with `save`. */
  trackSave?(save: Promise<void>, change: PreferencesChange<T>): Promise<void>;
  /** Inside the save, when main's install has an unknown outcome, before the save rejects. */
  onSaveOutcomeUnknown?(change: PreferencesChange<T>): void;
  /** Inside the save, after main is durable, before the save resolves. */
  onSaveDurable?(change: PreferencesChange<T>): void;
  /** In the queue after the save, before the last-good refresh is scheduled. */
  afterSave?(change: PreferencesChange<T>): Promise<void>;
  /** In the queue after the refresh is scheduled, before the caller's observer. */
  onCommitted?(committed: T): void;
}

export interface PreferencesRepositoryOptions<T extends object> {
  /** Resolved at the start of every operation: the injected root. */
  readonly document: () => PreferencesDocument;
  readonly codec: PreferencesCodec<T>;
  readonly hooks?: PreferencesRepositoryHooks<T>;
  readonly log: PreferencesLog;
  /** The envelope version saves write; a readable version (T23). */
  readonly writeVersion?: number;
  /**
   * The envelope version last-good is refreshed at, no newer than
   * `writeVersion`; defaults to it (CAN-8422). Older builds that can't read the
   * primary's version still serve a last-good they can read.
   */
  readonly lastGoodWriteVersion?: number;
  /**
   * Persist `lastEnablementAwareGeneration` and `enablementChainSinceGeneration`
   * in the envelope. Defaults to true when `codec.defaults` defines
   * `disabledPipelineIds`.
   */
  readonly trackEnablementChain?: boolean;
  /**
   * Whether a read may write the restore it finds due now. The daemon says
   * no until its write latch admits writes, while another process may still
   * write the family (CAN-8592). Such a read serves the last-good it would
   * restore, in memory, with no backup, prune, primary or load error, and
   * marks it provisional (`readServed`), never authority; a restore that is
   * refused latches as before, which writes nothing. Saves never ask.
   * Defaults to yes.
   */
  readonly readMayRecover?: () => boolean;
  /**
   * Optional fence checked before every local preferences write (`update` and
   * `stampGeneration`). When an external writer (such as a daemon global
   * approval mutation) has an uncertain in-flight outcome, throwing here
   * prevents local saves from reading or overwriting `preferences.json` until
   * that external mutation settles.
   */
  readonly assertExternalWritesSettled?: () => void;
}

/**
 * What a read served, judged inside that read (CAN-8592): `read`, a document
 * it accepted or restored; `missing`, defaults with neither file; `pending`,
 * a fallback, latched or provisional, that proves nothing.
 */
export type PreferencesReadOutcome = 'read' | 'missing' | 'pending';

/** A read as served: `provisional` when it is a restore not yet written. */
export interface PreferencesServedRead<T> {
  readonly preferences: T;
  readonly provisional: boolean;
  readonly outcome: PreferencesReadOutcome;
}

export type StoredPreferencesPayloadRead =
  | { kind: 'missing' }
  | { kind: 'unreadable' }
  | {
      kind: 'read';
      source: 'primary' | 'last-good';
      payload: Record<string, unknown>;
    };

export interface PreferencesRepository<T extends object> {
  /** The stored payload as written, no queue, no recovery, no refresh wait. */
  readStoredPayload(): Promise<StoredPreferencesPayloadRead>;
  read(view: PreferencesReadView): Promise<T>;
  /** `read`, with whether it served a restore not yet written. */
  readServed(view: PreferencesReadView): Promise<PreferencesServedRead<T>>;
  readAuthority(options?: {
    readonly includeServed?: boolean;
  }): Promise<PreferencesAuthorityRead<T>>;
  /**
   * Read the current `preferences.json` generation and enablement-chain state
   * without running recovery writes (CAN-8244 phase 01h3).
   */
  readEnablementSnapshot(): Promise<PreferencesEnablementSnapshot>;
  hasPersistedState(): Promise<boolean>;
  update(
    updater: PreferencesUpdater<T>,
    onCommitted?: (committed: T) => void,
  ): Promise<PreferencesChange<T>>;
  stampGeneration(
    isStopped?: () => boolean,
  ): Promise<PreferencesGenerationStamp>;
  /**
   * Serializes an external preferences write (such as a daemon-routed global
   * approval rule mutation) on the repository's own mutation queue and waits
   * for any in-flight last-good refreshes before running, so background
   * generation stamps or recovery writes cannot interleave with or overwrite
   * the external commit. Provides an unqueued authority reader valid inside
   * the held queue slot.
   */
  runSerialized<R>(
    operation: (
      readAuthorityDirect: (options?: {
        includeServed?: boolean;
      }) => Promise<PreferencesAuthorityRead<T>>,
      readCurrentDirect?: () => Promise<T>,
      /**
       * Where reads serve a cached copy (the daemon client), adopts the
       * stored document before the slot releases; absent in process, where
       * every read is from the file. Resolves false while saves queued over
       * it are served instead. `readOnly`: a re-read after no new commit.
       */
      adoptCommittedDirect?: (options?: {
        readOnly?: boolean;
      }) => Promise<boolean>,
    ) => Promise<R>,
  ): Promise<R>;
  flush(): Promise<void>;
  /** The queue's current tail. */
  idle(): Promise<void>;
  isRecoveryLatched(): boolean;
  peekLoadError(): PreferencesLoadError | null;
  acknowledgeLoadError(): void;
  migrationTimestamp(): string;
  /** Clears latches, the load error and migration timestamps. Not the queue or refreshes. */
  resetForTests(): void;
}

/** The repository itself, as its composing host holds it. */
export interface PreferencesOwnerRepository<
  T extends object,
> extends PreferencesRepository<T> {
  /**
   * Rewrites a last-good left at another envelope version, at the generation
   * record's generation, at `lastGoodWriteVersion` with every other field as
   * stored (CAN-8422). Resolves whether it scheduled the rewrite.
   */
  refreshLastGoodVersion(): Promise<boolean>;
}

export function createPreferencesRepository<T extends object>(
  options: PreferencesRepositoryOptions<T>,
): PreferencesOwnerRepository<T> {
  const {
    codec,
    hooks = {},
    log,
    writeVersion = PREFERENCES_ENVELOPE_WRITE_VERSION,
    lastGoodWriteVersion = writeVersion,
    readMayRecover = (): boolean => true,
  } = options;
  const trackEnablementChain =
    options.trackEnablementChain ??
    (isRecord(codec.defaults) && 'disabledPipelineIds' in codec.defaults);
  if (!isReadablePreferencesEnvelopeVersion(writeVersion))
    throw new RangeError(
      `Preferences cannot write unreadable envelope version ${writeVersion}.`,
    );
  if (
    !isReadablePreferencesEnvelopeVersion(lastGoodWriteVersion) ||
    lastGoodWriteVersion > writeVersion
  )
    throw new RangeError(
      `Preferences cannot refresh last-good at envelope version ${lastGoodWriteVersion} with saves at ${writeVersion}.`,
    );
  const refresher = createLastGoodRefresher(log);
  let writePreferencesQueue: Promise<void> = Promise.resolve();
  let loadError: PreferencesLoadError | null = null;
  const failedPreferencesRecoveries = new Map<
    string,
    { details: PreferencesLoadError; fallback: T }
  >();
  const migrationTimestamps = new Map<string, string>();
  function resolveDocument(): PreferencesDocument {
    return options.document();
  }
  interface PreferencesEnvelope {
    version: number;
    generation: number;
    lastEnablementAwareGeneration?: number;
    enablementChainSinceGeneration?: number;
    preferences: T;
  }
  /**
   * Preferences as read for a save, with the generation they were stored at;
   * null when main's `generation` is not a valid one.
   */
  interface StoredPreferences {
    preferences: T;
    generation: number | null;
    persisted: boolean;
    lastEnablementAwareGeneration: number | null;
    enablementChainSinceGeneration: number | null;
    /** A restore served in memory that `readMayRecover` kept from writing. */
    provisional?: true;
    /** Defaults served because the read found neither file. */
    absent?: true;
  }
  /** Documents whose latest read served a provisional restore. */
  const provisionalDocuments = new Set<string>();

  interface LastGoodPreferences extends StoredPreferences {
    status: 'ok';
    path: string;
    generation: number;
  }

  type LastGoodPreferencesRead =
    | LastGoodPreferences
    | { status: 'absent' }
    | { status: 'unreadable'; code?: string };
  function enqueuePreferencesOperation<Result>(
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const result = writePreferencesQueue.then(operation);
    writePreferencesQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  function recordFailedPreferencesRecovery(
    details: PreferencesLoadError,
    fallback: T = codec.defaults,
  ): void {
    failedPreferencesRecoveries.set(details.filePath, { details, fallback });
    loadError = details;
    hooks.onRecoveryLatched?.(details);
  }
  function assertPreferencesWritable(document: PreferencesDocument): void {
    const failure = failedPreferencesRecoveries.get(document.key);
    if (failure) throw new PreferencesRecoveryRequiredError(failure.details);
    options.assertExternalWritesSettled?.();
  }
  function createPreferencesRecoveryError(
    document: PreferencesDocument,
    reason: PreferencesLoadErrorReason,
    message: string,
    actualVersion?: unknown,
    code?: string,
  ): PreferencesLoadError {
    const timestamp = new Date().toISOString();
    const backupPath = document.backupLocation(`${timestamp}-${randomUUID()}`);
    return {
      timestamp,
      reason,
      message,
      filePath: document.key,
      backupPath,
      code,
      expectedVersion: writeVersion,
      actualVersion,
    };
  }

  function createPreferencesBackupPayload(
    error: PreferencesLoadError,
    rawContent: string | null,
    parsedContent: unknown,
  ): Record<string, unknown> {
    if (isRecord(parsedContent)) {
      const payload: Record<string, unknown> = {
        ...parsedContent,
        __error: error,
      };

      if (rawContent !== null) {
        payload.rawContent = rawContent;
      }

      return payload;
    }

    if (rawContent !== null) {
      return {
        __error: error,
        rawContent,
      };
    }

    return {
      __error: error,
      originalContentUnavailable: true,
    };
  }

  function disabledPipelineIdsFromValue(value: unknown): string[] {
    if (!isRecord(value) || !Array.isArray(value.disabledPipelineIds))
      return [];
    return Array.from(
      new Set(
        value.disabledPipelineIds.filter(
          (id): id is string => typeof id === 'string',
        ),
      ),
    ).sort();
  }

  function disabledPipelineIdsSignature(value: unknown): string {
    return JSON.stringify(disabledPipelineIdsFromValue(value));
  }

  function serializePreferencesFile(
    preferences: T,
    generation: number,
    enablementChain?: {
      readonly lastEnablementAwareGeneration: number | null;
      readonly enablementChainSinceGeneration: number | null;
    },
    version = writeVersion,
  ): string {
    const payload: PreferencesEnvelope = {
      version,
      generation,
      ...(enablementChain?.lastEnablementAwareGeneration != null
        ? {
            lastEnablementAwareGeneration:
              enablementChain.lastEnablementAwareGeneration,
          }
        : {}),
      ...(enablementChain?.enablementChainSinceGeneration != null
        ? {
            enablementChainSinceGeneration:
              enablementChain.enablementChainSinceGeneration,
          }
        : {}),
      preferences,
    };
    return JSON.stringify(payload, null, 2);
  }

  function normalizeParsedPreferencesFile(parsed: unknown): T | null {
    const preferences = readPreferencesEnvelopeRecord(parsed);
    return preferences ? codec.normalize(preferences, 'persisted') : null;
  }

  async function readLastGoodPreferencesFile(
    document: PreferencesDocument,
  ): Promise<LastGoodPreferencesRead> {
    await refresher.wait(document);
    const lastGoodPath = document.slotPath('lastGood');
    let raw: string;
    try {
      raw = await document.readText('lastGood');
    } catch (error) {
      return isMissingDocumentError(error)
        ? { status: 'absent' }
        : { status: 'unreadable', code: getErrorCode(error) };
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      const preferences = normalizeParsedPreferencesFile(parsed);
      // Unknown generation: it could look current, or legacy, when it is not.
      const generation = isRecord(parsed) ? documentGeneration(parsed) : null;
      if (!preferences || generation === null) {
        return { status: 'unreadable' };
      }

      const chain = isRecord(parsed)
        ? documentEnablementChain(parsed)
        : {
            lastEnablementAwareGeneration: null,
            enablementChainSinceGeneration: null,
          };
      return {
        status: 'ok',
        path: lastGoodPath,
        preferences,
        generation,
        persisted: true,
        ...chain,
      };
    } catch {
      return { status: 'unreadable' };
    }
  }

  /**
   * Restores a supported last-good file, or latches failed recovery for this
   * process. A supported last-good remains the in-memory display fallback either
   * way, named by `restoredFromPath`; it never becomes authority. Unusable
   * last-good falls back to defaults and is not named.
   */
  async function recoverOrServeFallback(
    document: PreferencesDocument,
    error: PreferencesLoadError,
    rawContent: string | null,
    parsedContent: unknown,
    knownLastGood?: LastGoodPreferencesRead,
    mayWrite = true,
  ): Promise<StoredPreferences> {
    const lastGood =
      knownLastGood ?? (await readLastGoodPreferencesFile(document));
    try {
      return await recoverPreferencesFile(
        document,
        error,
        rawContent,
        parsedContent,
        lastGood,
        mayWrite,
      );
    } catch (failure) {
      const details =
        failure instanceof PreferencesRecoveryRequiredError
          ? failure.details
          : { ...error, backupPath: undefined };
      // Latched, so this generation never reaches a save.
      if (lastGood.status !== 'ok') {
        recordFailedPreferencesRecovery(details);
        return {
          preferences: codec.defaults,
          generation: 0,
          persisted: false,
          lastEnablementAwareGeneration: null,
          enablementChainSinceGeneration: null,
        };
      }
      recordFailedPreferencesRecovery(
        { ...details, restoredFromPath: lastGood.path },
        lastGood.preferences,
      );
      return {
        preferences: lastGood.preferences,
        generation: 0,
        persisted: true,
        lastEnablementAwareGeneration: null,
        enablementChainSinceGeneration: null,
      };
    }
  }

  /**
   * Last-good is current only when the generation record proves it: a save
   * whose refresh failed or was lost leaves last-good behind the record, and
   * restoring it would undo that save (Mike, CAN-4469 O5 and Q3). An unreadable
   * record proves nothing, so recovery is refused.
   *
   * With no record file, a profile whose last-good and main carry no generation
   * was saved only by builds before CAN-5154, and its last-good stays the
   * starting point until a save writes the record (Mike, 2026-10-31). Saves
   * write generation 1 or more, so a generation means a record was written and
   * lost: refused. So is an invalid one, which may hide a generation.
   */
  async function isLastGoodCurrent(
    document: PreferencesDocument,
    lastGood: LastGoodPreferences,
    parsedMain: unknown,
  ): Promise<boolean> {
    const recorded = await readPreferencesGeneration(document);
    if (recorded.status === 'ok')
      return lastGood.generation >= recorded.generation;
    return (
      recorded.status === 'absent' &&
      lastGood.generation === 0 &&
      !(isRecord(parsedMain) && documentGeneration(parsedMain) !== 0)
    );
  }

  async function recoverPreferencesFile(
    document: PreferencesDocument,
    error: PreferencesLoadError,
    rawContent: string | null,
    parsedContent: unknown,
    lastGood: LastGoodPreferencesRead,
    mayWrite: boolean,
  ): Promise<StoredPreferences> {
    // Unreadable bytes and newer formats are not evidence we may replace.
    if (
      lastGood.status !== 'ok' ||
      error.reason === 'version' ||
      (error.reason === 'read' && error.code !== 'ENOENT')
    ) {
      throw new PreferencesRecoveryRequiredError({
        ...error,
        backupPath: undefined,
      });
    }
    if (!(await isLastGoodCurrent(document, lastGood, parsedContent))) {
      throw new PreferencesRecoveryRequiredError({
        ...error,
        backupPath: undefined,
        message: `${error.message} The last known good preferences may be older than the latest save, so they were not restored.`,
      });
    }
    // Due but not admitted: served as restored, written by a later read or save.
    if (!mayWrite)
      return {
        preferences: lastGood.preferences,
        generation: lastGood.generation,
        provisional: true,
        persisted: false,
        lastEnablementAwareGeneration: null,
        enablementChainSinceGeneration: null,
      };
    const recoveryError = { ...error, restoredFromPath: lastGood.path };
    const backupPath = recoveryError.backupPath;
    if (!backupPath)
      throw new Error('Preferences recovery backup path is missing.');
    let backupWritten = false;
    try {
      await document.ensureFolder();
      await document.installBackup(
        backupPath,
        JSON.stringify(
          createPreferencesBackupPayload(
            recoveryError,
            rawContent,
            parsedContent,
          ),
          null,
          2,
        ),
      );
      backupWritten = true;
      await document.pruneBackups();
      await document.install(
        'primary',
        serializePreferencesFile(lastGood.preferences, lastGood.generation, {
          lastEnablementAwareGeneration: lastGood.lastEnablementAwareGeneration,
          enablementChainSinceGeneration:
            lastGood.enablementChainSinceGeneration,
        }),
      );
    } catch (failure) {
      throw new PreferencesRecoveryRequiredError({
        ...recoveryError,
        backupPath: backupWritten ? backupPath : undefined,
        message: `Automatic preferences recovery failed: ${getErrorMessage(failure)}`,
      });
    }
    // The source is already good. Rewriting it adds a destructive failure stage.
    // Its own notice tells readers to re-read, so no provisional one follows.
    provisionalDocuments.delete(document.key);
    hooks.onRecovered?.(lastGood.preferences);
    loadError = recoveryError;
    return {
      preferences: lastGood.preferences,
      generation: lastGood.generation,
      persisted: true,
      lastEnablementAwareGeneration: lastGood.lastEnablementAwareGeneration,
      enablementChainSinceGeneration: lastGood.enablementChainSinceGeneration,
    };
  }

  /**
   * The supported last-good (or latched) fallback `readPreferencesFile()` serves,
   * read without recovery or writes. Never authority.
   */
  async function readServedPreferencesFallback(
    document: PreferencesDocument,
  ): Promise<T> {
    const latched = failedPreferencesRecoveries.get(document.key);
    if (latched) return codec.project(latched.fallback);
    const lastGood = await readLastGoodPreferencesFile(document);
    const latchedDuringRead = failedPreferencesRecoveries.get(document.key);
    if (latchedDuringRead) return codec.project(latchedDuringRead.fallback);
    return codec.project(
      lastGood.status === 'ok' ? lastGood.preferences : codec.defaults,
    );
  }

  /**
   * Tracks whether the document's latest read served a provisional restore.
   * Readers are told to re-read when one no longer does, whatever replaced it.
   */
  async function readStoredPreferences(
    document: PreferencesDocument,
    validation: PreferencesReadView,
    mayRecover = true,
  ): Promise<StoredPreferences> {
    const stored = await readStoredPreferencesFrom(
      document,
      validation,
      mayRecover,
    );
    if (stored.provisional) provisionalDocuments.add(document.key);
    else if (provisionalDocuments.delete(document.key))
      hooks.onProvisionalResolved?.();
    return stored;
  }

  async function readStoredPreferencesFrom(
    document: PreferencesDocument,
    validation: PreferencesReadView,
    mayRecover: boolean,
  ): Promise<StoredPreferences> {
    const projectRecovery = ({
      preferences,
      ...rest
    }: StoredPreferences): StoredPreferences => ({
      ...rest,
      preferences:
        validation === 'runtime' ? codec.project(preferences) : preferences,
    });
    const fresh: StoredPreferences = {
      preferences: codec.defaults,
      generation: 0,
      persisted: false,
      lastEnablementAwareGeneration: null,
      enablementChainSinceGeneration: null,
    };
    const failure = failedPreferencesRecoveries.get(document.key);
    if (failure)
      return projectRecovery({
        preferences: failure.fallback,
        generation: 0,
        persisted: false,
        lastEnablementAwareGeneration: null,
        enablementChainSinceGeneration: null,
      });
    const recover = (
      error: PreferencesLoadError,
      rawContent: string | null,
      parsedContent: unknown,
      knownLastGood?: LastGoodPreferencesRead,
    ): Promise<StoredPreferences> =>
      recoverOrServeFallback(
        document,
        error,
        rawContent,
        parsedContent,
        knownLastGood,
        mayRecover,
      );
    let raw: string;

    try {
      raw = await document.readText('primary');
    } catch (error) {
      if (isMissingDocumentError(error)) {
        const lastGood = await readLastGoodPreferencesFile(document);
        if (lastGood.status === 'ok') {
          return projectRecovery(
            await recover(
              createPreferencesRecoveryError(
                document,
                'read',
                'Preferences file is missing.',
                undefined,
                'ENOENT',
              ),
              null,
              undefined,
              lastGood,
            ),
          );
        }

        if (lastGood.status === 'unreadable') {
          recordFailedPreferencesRecovery({
            ...createPreferencesRecoveryError(
              document,
              'read',
              'Preferences file is missing and the last known good preferences could not be read.',
              undefined,
              lastGood.code,
            ),
            backupPath: undefined,
          });
        }
        // Both missing: fresh install (Full Access, no global rules) whatever the
        // generation record says; it is not existence proof (CAN-4469 T1, Mike).
        return projectRecovery(
          lastGood.status === 'absent' ? { ...fresh, absent: true } : fresh,
        );
      }

      return projectRecovery(
        await recover(
          createPreferencesRecoveryError(
            document,
            'read',
            getErrorMessage(error),
            undefined,
            getErrorCode(error),
          ),
          null,
          undefined,
        ),
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return projectRecovery(
        await recover(
          createPreferencesRecoveryError(
            document,
            'parse',
            getErrorMessage(error),
          ),
          raw,
          null,
        ),
      );
    }

    if (
      !isRecord(parsed) ||
      !isReadablePreferencesEnvelopeVersion(parsed.version)
    ) {
      return projectRecovery(
        await recover(
          createPreferencesRecoveryError(
            document,
            'version',
            'Unsupported preferences file version.',
            isRecord(parsed) ? parsed.version : undefined,
          ),
          raw,
          parsed,
        ),
      );
    }

    if (!isRecord(parsed.preferences)) {
      return projectRecovery(
        await recover(
          createPreferencesRecoveryError(
            document,
            'parse',
            'Preferences payload does not contain a valid preferences object.',
          ),
          raw,
          parsed,
        ),
      );
    }

    const inspection = codec.inspect(parsed.preferences);
    if (inspection !== null) {
      loadError = {
        timestamp: new Date().toISOString(),
        filePath: document.key,
        reason: 'parse',
        message: inspection,
      };
    }
    return {
      preferences: codec.normalize(parsed.preferences, validation),
      generation: documentGeneration(parsed),
      persisted: true,
      ...documentEnablementChain(parsed),
    };
  }

  /**
   * A save landed under the record: main carries the recorded generation. A
   * record whose save failed before main, or that an older build left behind
   * main, does not count.
   */
  async function isPreferencesSaveRecorded(
    document: PreferencesDocument,
  ): Promise<boolean> {
    const recorded = await readPreferencesGeneration(document);
    if (recorded.status !== 'ok') return false;
    try {
      const parsed: unknown = JSON.parse(await document.readText('primary'));
      const generation = isRecord(parsed) ? documentGeneration(parsed) : null;
      return generation !== null && generation >= recorded.generation;
    } catch {
      return false;
    }
  }
  /**
   * Read authority without recovery writes, for decisions that can delete
   * persisted state. `preferences` is defaults unless authority is `ok`;
   * `includeServed` adds the served fallback for non-authority settings.
   */
  async function readAuthorityUnqueued(
    options: { includeServed?: boolean } = {},
  ): Promise<PreferencesAuthorityRead<T>> {
    const document = resolveDocument();
    const unreadable = async (): Promise<PreferencesAuthorityRead<T>> => ({
      preferences: codec.defaults,
      authority: 'unreadable',
      ...(options.includeServed === true
        ? { served: await readServedPreferencesFallback(document) }
        : {}),
    });
    if (failedPreferencesRecoveries.has(document.key)) {
      return unreadable();
    }
    let raw: string;
    try {
      raw = await document.readText('primary');
    } catch (error) {
      await refresher.wait(document);
      const absent =
        isMissingDocumentError(error) &&
        (await document.exists('lastGood').then(
          (exists): boolean => !exists,
          (): boolean => false,
        ));
      // T1: the generation record cannot turn absent into degraded; see
      // readStoredPreferences.
      return absent && !failedPreferencesRecoveries.has(document.key)
        ? { preferences: codec.defaults, authority: 'absent' }
        : unreadable();
    }
    // Recovery may have failed while this non-mutating read was in flight.
    if (failedPreferencesRecoveries.has(document.key)) {
      return unreadable();
    }
    try {
      const preferences = readPreferencesEnvelopeRecord(JSON.parse(raw));
      if (preferences) {
        return {
          preferences: codec.normalize(preferences, 'runtime'),
          authority: 'ok',
        };
      }
    } catch {
      // Corrupt preferences cannot authorize destructive cleanup.
    }
    return unreadable();
  }
  async function readAuthority(
    options: { includeServed?: boolean } = {},
  ): Promise<PreferencesAuthorityRead<T>> {
    // Main's durability only; last-good is awaited only where it is read.
    await writePreferencesQueue;
    return readAuthorityUnqueued(options);
  }
  function runSerialized<R>(
    operation: (
      readAuthorityDirect: (options?: {
        includeServed?: boolean;
      }) => Promise<PreferencesAuthorityRead<T>>,
    ) => Promise<R>,
  ): Promise<R> {
    return enqueuePreferencesOperation(async () => {
      await Promise.all(refresher.running());
      return operation(readAuthorityUnqueued);
    });
  }
  async function readEnablementSnapshot(): Promise<PreferencesEnablementSnapshot> {
    await writePreferencesQueue;
    const document = resolveDocument();
    const unreadable = (): PreferencesEnablementSnapshot => ({
      status: 'unreadable',
      generation: 0,
      lastEnablementAwareGeneration: null,
      enablementChainSinceGeneration: null,
      disabledPipelineIds: [],
    });
    if (failedPreferencesRecoveries.has(document.key)) return unreadable();
    let raw: string;
    try {
      raw = await document.readText('primary');
    } catch (error) {
      await refresher.wait(document);
      const absent =
        isMissingDocumentError(error) &&
        (await document.exists('lastGood').then(
          (exists): boolean => !exists,
          (): boolean => false,
        ));
      return absent && !failedPreferencesRecoveries.has(document.key)
        ? {
            status: 'absent',
            generation: 0,
            lastEnablementAwareGeneration: null,
            enablementChainSinceGeneration: null,
            disabledPipelineIds: [],
          }
        : unreadable();
    }
    if (failedPreferencesRecoveries.has(document.key)) return unreadable();
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return unreadable();
      const preferences = readPreferencesEnvelopeRecord(parsed);
      const generation = documentGeneration(parsed);
      if (!preferences || generation === null) return unreadable();
      const normalized = codec.normalize(preferences, 'persisted');
      const chain = documentEnablementChain(parsed);
      return {
        status: 'ok',
        generation,
        lastEnablementAwareGeneration: chain.lastEnablementAwareGeneration,
        enablementChainSinceGeneration: chain.enablementChainSinceGeneration,
        disabledPipelineIds: disabledPipelineIdsFromValue(normalized),
      };
    } catch {
      return unreadable();
    }
  }

  async function readStoredPayload(): Promise<StoredPreferencesPayloadRead> {
    const document = resolveDocument();
    if (!(await hasPersistedDocument(document))) return { kind: 'missing' };
    const candidates: Array<{
      slot: 'primary' | 'lastGood';
      source: 'primary' | 'last-good';
    }> = [
      { slot: 'primary', source: 'primary' },
      { slot: 'lastGood', source: 'last-good' },
    ];
    for (const candidate of candidates) {
      try {
        const payload = readPreferencesEnvelopeRecord(
          JSON.parse(await document.readText(candidate.slot)),
        );
        if (!payload) continue;
        return { kind: 'read', source: candidate.source, payload };
      } catch {
        continue;
      }
    }
    return { kind: 'unreadable' };
  }

  /**
   * Inside the queued read, before the queue moves on: only a queued read
   * latches, so a latch now is one whose fallback this read served.
   */
  function readOutcome(
    document: PreferencesDocument,
    provisional: boolean,
    absent: boolean,
  ): PreferencesReadOutcome {
    if (provisional || failedPreferencesRecoveries.has(document.key))
      return 'pending';
    return absent ? 'missing' : 'read';
  }
  function readServed(
    view: PreferencesReadView,
  ): Promise<PreferencesServedRead<T>> {
    return enqueuePreferencesOperation(async () => {
      const document = resolveDocument();
      const { preferences, provisional, absent } = await readStoredPreferences(
        document,
        view,
        // Asked when the read runs: the answer may change while it waits.
        readMayRecover(),
      );
      return {
        preferences,
        provisional: provisional === true,
        outcome: readOutcome(document, provisional === true, absent === true),
      };
    });
  }
  async function read(view: PreferencesReadView): Promise<T> {
    return (await readServed(view)).preferences;
  }
  async function hasPersistedDocument(
    document: PreferencesDocument,
  ): Promise<boolean> {
    return (await document.exists('primary')) || document.exists('lastGood');
  }
  function hasPersistedState(): Promise<boolean> {
    return hasPersistedDocument(resolveDocument());
  }
  function migrationTimestampFor(document: PreferencesDocument): string {
    const existing = migrationTimestamps.get(document.key);
    if (existing !== undefined) return existing;
    const timestamp = new Date().toISOString();
    migrationTimestamps.set(document.key, timestamp);
    return timestamp;
  }
  async function updateDocument(
    document: PreferencesDocument,
    updater: PreferencesUpdater<T>,
    onCommitted?: (committed: T) => void,
  ): Promise<PreferencesChange<T>> {
    assertPreferencesWritable(document);
    const stored = await readStoredPreferences(document, 'persisted');
    const { preferences: existing, generation: storedGeneration } = stored;
    assertPreferencesWritable(document);
    const patch = await updater(existing, {
      persisted: stored.persisted,
      generation: stored.generation,
      lastEnablementAwareGeneration: stored.lastEnablementAwareGeneration,
      enablementChainSinceGeneration: stored.enablementChainSinceGeneration,
    });
    if (patch === null) return { previous: existing, next: existing };
    const next = codec.merge(existing, patch, {
      loadError,
      migrationTimestamp: () => migrationTimestampFor(document),
    });
    const change = { previous: existing, next };
    await hooks.beforeSave?.(change, document);
    await document.ensureFolder();
    const generation = await nextPreferencesGeneration(
      document,
      refresher,
      storedGeneration,
    );
    const enablementChanged =
      disabledPipelineIdsSignature(existing) !==
      disabledPipelineIdsSignature(next);
    const generationSkipped =
      storedGeneration !== null && generation !== storedGeneration + 1;
    const gapDetected =
      generationSkipped ||
      (stored.persisted &&
        (storedGeneration === null ||
          stored.lastEnablementAwareGeneration !== storedGeneration ||
          stored.enablementChainSinceGeneration === null));
    const enablementChainSinceGeneration =
      enablementChanged || gapDetected
        ? generation
        : stored.persisted
          ? (stored.enablementChainSinceGeneration ?? generation)
          : 0;
    const enablementChain = trackEnablementChain
      ? {
          lastEnablementAwareGeneration: generation,
          enablementChainSinceGeneration,
        }
      : undefined;
    const content = serializePreferencesFile(next, generation, enablementChain);
    // Last-good is the same confirmed envelope, at its own version.
    const lastGoodContent =
      lastGoodWriteVersion === writeVersion
        ? content
        : serializePreferencesFile(
            next,
            generation,
            enablementChain,
            lastGoodWriteVersion,
          );
    const save = (async (): Promise<void> => {
      await writePreferencesGeneration(document, generation);
      try {
        await document.install('primary', content);
      } catch (error) {
        if (isStorageOutcomeUnknownError(error))
          hooks.onSaveOutcomeUnknown?.(change);
        throw error;
      }
      hooks.onSaveDurable?.(change);
    })();
    await (hooks.trackSave ? hooks.trackSave(save, change) : save);
    await hooks.afterSave?.(change);
    refresher.schedule(document, lastGoodContent);
    hooks.onCommitted?.(next);
    onCommitted?.(next);
    return change;
  }
  function update(
    updater: PreferencesUpdater<T>,
    onCommitted?: (committed: T) => void,
  ): Promise<PreferencesChange<T>> {
    return enqueuePreferencesOperation(() =>
      updateDocument(resolveDocument(), updater, onCommitted),
    );
  }
  /**
   * One save of the stored preferences, unless a save already landed under the
   * record. For a profile without a record, that save writes it and retires the
   * legacy last-good as a starting point. Queued like any save; rechecked inside
   * the queue, so a user save that got there first ends it. A latched recovery
   * refuses it until restart. `isStopped` is checked with no await before the
   * save is queued; a queued save completes like any save.
   */
  async function stampGeneration(
    isStopped: () => boolean = (): boolean => false,
  ): Promise<PreferencesGenerationStamp> {
    const document = resolveDocument();
    if (failedPreferencesRecoveries.has(document.key)) return 'degraded';
    try {
      options.assertExternalWritesSettled?.();
    } catch {
      return 'degraded';
    }
    let outcome: PreferencesGenerationStamp = 'present';
    try {
      if (await isPreferencesSaveRecorded(document)) return 'present';
      // Without main or last-good there is no legacy copy; any save records.
      if (!(await hasPersistedDocument(document))) return 'fresh';
      if (isStopped()) return 'stopped';
      // Queued synchronously: from here quit's flush waits for this save.
      await enqueuePreferencesOperation(() =>
        updateDocument(document, async () => {
          if (await isPreferencesSaveRecorded(document)) return null;
          outcome = 'stamped';
          return {};
        }),
      );
    } catch (error) {
      // Another owner keeps the row; a retry can't write it either.
      if (error instanceof StorageRowOwnerError) return 'refused';
      return error instanceof PreferencesRecoveryRequiredError
        ? 'degraded'
        : 'failed';
    }
    return outcome;
  }
  /**
   * A profile last saved before last-good took its own version keeps a
   * last-good at the saves' version until the next save; this brings it to
   * `lastGoodWriteVersion` without one. Queued like a save and after its
   * refresh lands, so it never rewrites bytes a newer refresh replaces; only a
   * last-good at the record's own generation is the confirmed state.
   */
  async function refreshLastGoodVersion(): Promise<boolean> {
    if (lastGoodWriteVersion === writeVersion) return false;
    const document = resolveDocument();
    return enqueuePreferencesOperation(async () => {
      if (failedPreferencesRecoveries.has(document.key)) return false;
      await refresher.wait(document);
      let lastGood: unknown;
      try {
        // As stored: a read overlay, such as journaled denials, is not part
        // of the confirmed state the rewrite keeps.
        lastGood = JSON.parse(
          await (document.readStoredText
            ? document.readStoredText('lastGood')
            : document.readText('lastGood')),
        );
      } catch {
        return false;
      }
      if (
        !isRecord(lastGood) ||
        lastGood.version === lastGoodWriteVersion ||
        !isReadablePreferencesEnvelopeVersion(lastGood.version)
      )
        return false;
      const generation = documentGeneration(lastGood);
      const recorded = await readPreferencesGeneration(document);
      if (
        generation === null ||
        recorded.status !== 'ok' ||
        generation !== recorded.generation
      )
        return false;
      refresher.schedule(
        document,
        JSON.stringify({ ...lastGood, version: lastGoodWriteVersion }, null, 2),
      );
      return true;
    });
  }
  /**
   * Waits for queued saves and the last-good refreshes they started, again for
   * saves queued meanwhile. Bounded, so a steady writer cannot hold quit open.
   */
  async function flush(): Promise<void> {
    for (let round = 0; round < 5; round += 1) {
      const queue = writePreferencesQueue;
      await queue;
      const refreshes = refresher.running();
      if (refreshes.length === 0 && queue === writePreferencesQueue) return;
      await Promise.all(refreshes);
    }
  }
  return {
    readStoredPayload,
    read,
    readServed,
    readAuthority,
    readEnablementSnapshot,
    hasPersistedState,
    update,
    stampGeneration,
    runSerialized,
    refreshLastGoodVersion,
    flush,
    idle: (): Promise<void> => writePreferencesQueue,
    isRecoveryLatched: (): boolean =>
      failedPreferencesRecoveries.has(resolveDocument().key),
    peekLoadError: (): PreferencesLoadError | null => loadError,
    acknowledgeLoadError: (): void => {
      loadError = null;
    },
    migrationTimestamp: (): string => migrationTimestampFor(resolveDocument()),
    resetForTests: (): void => {
      failedPreferencesRecoveries.clear();
      provisionalDocuments.clear();
      loadError = null;
      migrationTimestamps.clear();
    },
  };
}
