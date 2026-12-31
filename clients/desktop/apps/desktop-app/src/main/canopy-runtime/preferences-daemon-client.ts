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

export interface PreferencesDocumentRoute {
  readonly clientInstanceId: string;
  readonly ownerClientInstanceId?: string;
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
  subscribe(listener: (event: PreferencesDocumentEvent) => void): () => void;
}

export interface DaemonForeignCommit<T> {
  readonly previous: T;
  readonly next: T;
  readonly revision: number;
  readonly changedKeys: ReadonlySet<string>;
  readonly confirmsAuthority?: () => boolean;
  readonly latest?: () => T;
  readonly claudeModEffect?: ObservedClaudeModForeignEffect;
}

export type DaemonPreferencesHooks<T> = Pick<
  PreferencesRepositoryHooks<T>,
  | 'trackSave'
  | 'onSaveOutcomeUnknown'
  | 'onSaveDurable'
  | 'afterSave'
  | 'onCommitted'
> & {
  readonly beforeSave?: (
    change: PreferencesChange<T>,
    sent?: Readonly<Record<string, unknown>>,
  ) => Promise<void>;
};

export interface DaemonPreferencesClientOptions<T extends object> {
  readonly route: PreferencesDocumentRoute;
  readonly codec: Pick<
    PreferencesCodec<T>,
    'defaults' | 'normalize' | 'project'
  >;
  readonly hooks?: DaemonPreferencesHooks<T>;
  readonly applyForeignCommit?: (
    commit: DaemonForeignCommit<T>,
  ) => Promise<void>;
  readonly paths: { readonly document: string; readonly lastGood: string };
  readonly onWritesOpened?: () => void;
  readonly onSnapshotChanged?: () => void;
  readonly beforeDiscoveredServed?: (previous: T, next: T) => void;
  readonly log: { error(message: string, error?: unknown): void };
}

export interface DaemonPreferencesClient<
  T extends object,
> extends PreferencesPort<T> {
  runSerialized<R>(
    operation: (
      readAuthorityDirect: (options?: {
        includeServed?: boolean;
      }) => Promise<PreferencesAuthorityRead<T>>,
      readPersistedDirect: () => Promise<T>,
      adoptCommittedDirect: (options?: {
        readOnly?: boolean;
      }) => Promise<boolean>,
    ) => Promise<R>,
  ): Promise<R>;
  holdsSaves(): boolean;
  isLive(): boolean;
  acknowledged(): T | null;
  refresh(): Promise<void>;
  dispose(): void;
}

export class DaemonPreferencesSendInDoubtError extends CanopyOutcomeUnknownError {
  public constructor(public readonly sent: Record<string, unknown>) {
    super();
  }
}

export const DAEMON_PREFERENCES_UPDATE_ATTEMPTS = 3;
const MAX_PENDING_ECHOES = 64;

const CLIENT_LOCAL_KEYS: ReadonlySet<string> = new Set(
  CLIENT_LOCAL_PREFERENCE_KEYS,
);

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

let foreignCommitSequence = 0;

interface Snapshot<T> {
  readonly revision: string;
  readonly stored: T;
  readonly loadError: ConfigDocumentLoadError | null;
  readonly legacy: ConfigLegacyClientLocalGetResult;
  readonly persisted: boolean;
  readonly savesHeld: boolean;
  readonly session: object | null;
  readonly readMark: number;
}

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
  let invalidatedBaseline: Snapshot<T> | null = null;
  let loading: Promise<Snapshot<T>> | null = null;
  let migrationTimestamp: string | undefined;
  let pendingEchoes: string[] = [];
  let discovered: {
    previous: T;
    keys: Set<string>;
    claudeModEffect?: ObservedClaudeModForeignEffect;
  } | null = null;
  let writesOpened = false;
  let announced: Snapshot<T> | null = null;
  let readSequence = 0;
  let externalCommitMark = 0;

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

  const decode = (document: ConfigDocumentGetResult): T =>
    codec.normalize(document.stored ?? document.value, 'persisted');

  async function fetchSnapshot(
    readDocument: () => Promise<ConfigDocumentGetResult> = () => route.get(),
  ): Promise<Snapshot<T>> {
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
      if (modTransition?.bumpConsentEpoch === true) {
        bumpClaudeModConsentEpoch();
      }
      options.beforeDiscoveredServed?.(before.stored, next.stored);
    }
    snapshot = next;
    if (before === null) return;
    if (origin === 'own') {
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
    snapshot = baseline;
    adopt(next, 'discovered');
  }

  async function current(): Promise<Snapshot<T>> {
    if (live(snapshot)) return snapshot;
    const next = await fetchSnapshot();
    adoptDiscovered(next);
    return next;
  }

  function loaded(): Promise<Snapshot<T>> {
    if (live(snapshot)) return Promise.resolve(snapshot);
    loading ??= runSerial(current).finally(() => {
      loading = null;
    });
    return loading;
  }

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
        adoptDiscovered(await fetchSnapshot());
      }).catch((error: unknown) =>
        log.error('Preferences could not be re-read from the daemon.', error),
      );
      return;
    }
    queueResync(event.name === 'resync' || event.payload.writesOpened === true);
  }
  const unsubscribe = route.subscribe(onEvent);

  async function send(
    base: Snapshot<T>,
    patch: Partial<T>,
    sent: Record<string, unknown>,
    writeRoute: DomainPreferencesUpdateOptions['route'],
    expectedEnablement: DomainPreferencesUpdateOptions['expectedEnablement'],
  ): Promise<SaveOutcome<T>> {
    const idempotencyKey = randomUUID();
    const params = {
      patch: sent,
      expectedRevision: base.revision,
      ...(expectedEnablement !== undefined && { expectedEnablement }),
      _meta: { idempotencyKey },
    };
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
      if (base.legacy.kind === 'pending' && !base.savesHeld)
        throw new DaemonPreferencesRecoveryRequiredError();
      const previous = base.stored;
      const patch = await updater(previous);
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
    runSerialized: (operation) => {
      const run = runSerial(() =>
        operation(
          (readOptions) => readAuthorityUnqueued(readOptions, current),
          async () => (await current()).stored,
          async (adoptOptions) => {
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
    readStoredPayload: async () => {
      try {
        return (await loaded()).persisted
          ? { kind: 'unreadable' }
          : { kind: 'missing' };
      } catch {
        return { kind: 'unreadable' };
      }
    },
    stampGeneration: () => Promise.resolve('present'),
    flush: () => writesTail,
    idle: () => writesTail,
    refresh: async () => {
      await writesTail;
      await runSerial(async () => {
        try {
          adoptDiscovered(await fetchSnapshot());
        } catch (error: unknown) {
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
