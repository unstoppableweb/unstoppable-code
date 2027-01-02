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
  isPreferencesCopyCurrent,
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
  beforeSave?(
    change: PreferencesChange<T>,
    document: PreferencesDocument,
  ): Promise<void>;
  onRecoveryLatched?(details: PreferencesLoadError): void;
  onRecovered?(restored: T): void;
  onProvisionalResolved?(): void;
  trackSave?(save: Promise<void>, change: PreferencesChange<T>): Promise<void>;
  onSaveOutcomeUnknown?(change: PreferencesChange<T>): void;
  onSaveDurable?(change: PreferencesChange<T>): void;
  afterSave?(change: PreferencesChange<T>): Promise<void>;
  onCommitted?(committed: T): void;
}

export interface PreferencesRepositoryOptions<T extends object> {
  readonly document: () => PreferencesDocument;
  readonly codec: PreferencesCodec<T>;
  readonly hooks?: PreferencesRepositoryHooks<T>;
  readonly log: PreferencesLog;
  readonly writeVersion?: number;
  readonly lastGoodWriteVersion?: number;
  readonly trackEnablementChain?: boolean;
  readonly readMayRecover?: () => boolean;
  readonly assertExternalWritesSettled?: () => void;
}

export type PreferencesReadOutcome = 'read' | 'missing' | 'pending';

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
  readStoredPayload(): Promise<StoredPreferencesPayloadRead>;
  read(view: PreferencesReadView): Promise<T>;
  readServed(view: PreferencesReadView): Promise<PreferencesServedRead<T>>;
  readAuthority(options?: {
    readonly includeServed?: boolean;
  }): Promise<PreferencesAuthorityRead<T>>;
  readEnablementSnapshot(): Promise<PreferencesEnablementSnapshot>;
  hasPersistedState(): Promise<boolean>;
  update(
    updater: PreferencesUpdater<T>,
    onCommitted?: (committed: T) => void,
  ): Promise<PreferencesChange<T>>;
  stampGeneration(
    isStopped?: () => boolean,
  ): Promise<PreferencesGenerationStamp>;
  runSerialized<R>(
    operation: (
      readAuthorityDirect: (options?: {
        includeServed?: boolean;
      }) => Promise<PreferencesAuthorityRead<T>>,
      readCurrentDirect?: () => Promise<T>,
      adoptCommittedDirect?: (options?: {
        readOnly?: boolean;
      }) => Promise<boolean>,
    ) => Promise<R>,
  ): Promise<R>;
  flush(): Promise<void>;
  idle(): Promise<void>;
  isRecoveryLatched(): boolean;
  peekLoadError(): PreferencesLoadError | null;
  acknowledgeLoadError(): void;
  migrationTimestamp(): string;
  resetForTests(): void;
}

export interface PreferencesOwnerRepository<
  T extends object,
> extends PreferencesRepository<T> {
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
  interface StoredPreferences {
    preferences: T;
    generation: number | null;
    persisted: boolean;
    lastEnablementAwareGeneration: number | null;
    enablementChainSinceGeneration: number | null;
    provisional?: true;
    absent?: true;
  }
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

  async function recoverPreferencesFile(
    document: PreferencesDocument,
    error: PreferencesLoadError,
    rawContent: string | null,
    parsedContent: unknown,
    lastGood: LastGoodPreferencesRead,
    mayWrite: boolean,
  ): Promise<StoredPreferences> {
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
    if (
      !(await isPreferencesCopyCurrent(
        document,
        lastGood.generation,
        parsedContent,
      ))
    ) {
      throw new PreferencesRecoveryRequiredError({
        ...error,
        backupPath: undefined,
        message: `${error.message} The last known good preferences may be older than the latest save, so they were not restored.`,
      });
    }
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
      return absent && !failedPreferencesRecoveries.has(document.key)
        ? { preferences: codec.defaults, authority: 'absent' }
        : unreadable();
    }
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
    } catch {}
    return unreadable();
  }
  async function readAuthority(
    options: { includeServed?: boolean } = {},
  ): Promise<PreferencesAuthorityRead<T>> {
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
      if (!(await hasPersistedDocument(document))) return 'fresh';
      if (isStopped()) return 'stopped';
      await enqueuePreferencesOperation(() =>
        updateDocument(document, async () => {
          if (await isPreferencesSaveRecorded(document)) return null;
          outcome = 'stamped';
          return {};
        }),
      );
    } catch (error) {
      if (error instanceof StorageRowOwnerError) return 'refused';
      return error instanceof PreferencesRecoveryRequiredError
        ? 'degraded'
        : 'failed';
    }
    return outcome;
  }
  async function refreshLastGoodVersion(): Promise<boolean> {
    if (lastGoodWriteVersion === writeVersion) return false;
    const document = resolveDocument();
    return enqueuePreferencesOperation(async () => {
      if (failedPreferencesRecoveries.has(document.key)) return false;
      await refresher.wait(document);
      let lastGood: unknown;
      try {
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
