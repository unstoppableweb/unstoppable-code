import {
  createDirectoryDurably,
  writeFileAtomically,
  type AdmittedWriterTarget,
} from './atomic-file';
import {
  markGlobalApprovalRulesChanged,
  markPreferencesAuthorityConfirmed,
  markPreferencesAuthorityUnconfirmed,
  narrowsFileWriteRules,
  trackPreferencesAuthoritySave,
} from '../approvals/rule-revisions';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  USAGE_DATA_KEYS,
  hasHydratedGatewayCatalog,
  hasHydratedModelRegistry,
  type UsageDataKey,
} from '@canopy/desktop-shared/types';
import type {
  ModelPreferenceFallback,
  ModelSourceHydration,
} from '@canopy/protocol/preferences';
import { modelPreferenceFallbacks } from '@canopy/core-runtime/node/preferences/domain';
import {
  withUsageDataConsentJournal,
  recordUsageDataRevocations,
  type ConsentJournal,
} from './usage-data-consent-document';
import {
  denyStoredUsageData,
  usageDataConsentStateOf,
  withdrawStoredUsageDataConsent,
} from './usage-data-policy';
import {
  notifyHostAuthorityChanged,
  registerHostAuthoritySource,
} from './preference-host-authority';
import {
  type PreferencesData,
  type PreferencesLoadErrorDetails,
  type PreferencesLoadResult,
  type PreferencesProjectionOptions,
} from '@canopy/desktop-shared/types';
import { getPreferencesFilePath } from '../lib/paths';
import {
  createUsageDataDenialsPath,
  createPreferencesBackupPath,
  createPreferencesGenerationPath,
  createPreferencesLastGoodPath,
} from './preferences-file-paths';
import { getResolvedCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { pruneDamagedCopies } from '@canopy/execution-engine/node/lib/damaged-copies';
import { isOneWindowEnabled } from './one-window-switch';
import {
  applyCommittedDomainPreferences,
  applyForeignCommitOrdered,
  applyForeignHostEffects,
  applyPreferencesRecovered,
  applyPreferencesRecoveryLatched,
  claimPreferenceRevision,
  settleDomainPreferenceCommit,
  type DomainPreferenceChange,
  type ForeignPreferenceCommit,
  type ForeignPreferenceCommitChange,
} from './preference-commit-effects';
import { broadcastPreferencesChanged } from './preferences-broadcast';
import { ELECTRON_PREFERENCES_MODEL_FACTS } from './preferences-model-facts';
import {
  installPreferencesNormalizationEnvironment,
  preferencesNormalizationEnvironment,
} from '@canopy/desktop-shared/node/preferences/normalization-environment';
import { DEFAULT_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';
import {
  assertPreferencesRowWritable,
  withPreferencesOwnerCheck,
} from './preferences-row-owner';
import { isRecord } from './type-guards';
import { normalizePreferences } from '@canopy/desktop-shared/node/preferences/normalize-preferences';
import {
  CLIENT_LOCAL_PREFERENCE_KEYS,
  createPreferencesRepository,
  enablementSnapshotOfCommit,
  isPreferencesEnablementChainUnbroken,
  preserveStoredKeys,
  type ExpectedEnablementGeneration,
  type PreferencesDocument as PreferencesDocumentPort,
  type PreferencesDocumentSlot,
  type PreferencesAuthorityRead as RepositoryAuthorityRead,
  type PreferencesEnablementSnapshot,
  type PreferencesGenerationStamp,
  type PreferencesRepositoryHooks,
  type PreferencesChange,
  type StoredPreferencesPayloadRead,
} from '@canopy/core-runtime/node/preferences';
import { DESKTOP_PREFERENCES_CODEC } from '@canopy/desktop-shared/node/preferences/desktop-preferences-codec';
import {
  mergeClientLocalPreferences,
  splitPreferencesPatch,
  type ClientLocalPreferences,
  type DomainPreferencesData,
  type StoredDomainPreferences,
} from '@canopy/desktop-shared/node/preferences/client-local-preferences';
import {
  PreferencesEnablementChainBrokenError,
  selectDomainPreferences,
  type DomainPreferencesUpdateOptions,
  type StoredProductAnalyticsChoice,
} from './preferences-domain-port';
import {
  createClientLocalPreferencesStore,
  type LegacyClientLocalSource,
} from './client-preferences-store';
import { changedDaemonOwnedPreferenceKey } from '@canopy/protocol/canopy-core';
import {
  createDaemonPreferencesClient,
  type DaemonPreferencesClient,
  type DaemonPreferencesHooks,
  type PreferencesDocumentRoute,
} from '../canopy-runtime/preferences-daemon-client';
import type { CanopyRuntimeIdentity } from '@canopy/core-client';
import {
  createDaemonPreferencesRoute,
  type DaemonPreferencesRouteOptions,
} from '../canopy-runtime/daemon-preferences-route';
import { DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID } from '../canopy-runtime/daemon-owner-identity';
import { noteAccountProxyPreferenceCommit } from '../account-proxy/preference-commits';
import type { ElectronDaemonPreferenceSessions } from '../canopy-runtime/electron-daemon-access';
import type { ElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { isDaemonPreferencesWriter } from '@canopy/core-runtime/node/preferences/daemon-writer-row';
import {
  createPreferenceOutboxPort,
  narrowedRules,
  PreferenceOutboxStore,
  readPreferencesProjection,
  warnThroughDaemonHealth,
  type PreferenceOutboxClientSeam,
  type PreferenceOutboxPort,
} from './preference-outbox';

export { normalizePreferences } from '@canopy/desktop-shared/node/preferences/normalize-preferences';

export { normalizeChatTabPluginSelections } from '@canopy/desktop-shared/node/preferences/record-normalizers';

export {
  normalizeCodeGraphPreferences,
  normalizePersistableModelSelection,
} from '@canopy/desktop-shared/node/preferences/model-normalizers';

export { DEFAULT_PREFERENCES } from '@canopy/desktop-shared/node/preferences/defaults';

installPreferencesNormalizationEnvironment(ELECTRON_PREFERENCES_MODEL_FACTS);

function slotFilePath(filePath: string, slot: PreferencesDocumentSlot): string {
  switch (slot) {
    case 'primary':
      return filePath;
    case 'lastGood':
      return createPreferencesLastGoodPath(filePath);
    case 'generation':
      return createPreferencesGenerationPath(filePath);
  }
}
interface StoredChoiceReadObservation {
  journal: Array<'readable' | 'unreadable'>;
  primaryText: string | null;
}
const storedChoiceReadObservation =
  new AsyncLocalStorage<StoredChoiceReadObservation>();

function createDesktopPreferencesDocument(): PreferencesDocumentPort {
  const observation = storedChoiceReadObservation.getStore();
  const filePath = getPreferencesFilePath();
  const document: PreferencesDocumentPort = {
    key: filePath,
    readText: async (slot) => {
      const text = await readFile(slotFilePath(filePath, slot), 'utf8');
      if (slot === 'primary' && observation !== undefined) {
        observation.primaryText = text;
      }
      return text;
    },
    exists: (slot) =>
      stat(slotFilePath(filePath, slot))
        .then(() => true)
        .catch((error: unknown) => {
          if (isMissingFileError(error)) return false;
          throw error;
        }),
    install: (slot, content) => {
      switch (slot) {
        case 'primary':
          return writeTextFileAtomically(filePath, content);
        case 'lastGood':
          return writeTextFileAtomically(
            createPreferencesLastGoodPath(filePath),
            content,
          );
        case 'generation':
          return writeTextFileAtomically(
            createPreferencesGenerationPath(filePath),
            content,
          );
      }
    },
    ensureFolder: () => createPreferencesFolderDurably(filePath),
    slotPath: (slot) => slotFilePath(filePath, slot),
    backupLocation: (stamp) => createPreferencesBackupPath(filePath, stamp),
    installBackup: (location, content) =>
      writeTextFileAtomically(location, content),
    pruneBackups: async (): Promise<void> => {
      await pruneDamagedCopies({
        directory: dirname(filePath),
        prefix: 'preferences.backup-',
        suffix: '.json',
        uniqueTail: true,
      });
    },
  };
  return withUsageDataConsentJournal(
    document,
    createUsageDataConsentJournal(filePath, (status) => {
      observation?.journal.push(status);
    }),
  );
}

type UsageDataDenialJournalRead =
  | { kind: 'readable'; denied: readonly UsageDataKey[] }
  | { kind: 'unreadable' };

async function readUsageDataDenialJournal(
  journalPath: string,
): Promise<UsageDataDenialJournalRead> {
  try {
    const value: unknown = JSON.parse(await readFile(journalPath, 'utf8'));
    if (
      !Array.isArray(value) ||
      value.some((key) => !USAGE_DATA_KEYS.some((known) => known === key))
    )
      return { kind: 'unreadable' };
    return {
      kind: 'readable',
      denied: USAGE_DATA_KEYS.filter((key) => value.includes(key)),
    };
  } catch (error) {
    return isMissingFileError(error)
      ? { kind: 'readable', denied: [] }
      : { kind: 'unreadable' };
  }
}

export type { StoredProductAnalyticsChoice };

export function readStoredProductAnalyticsChoice(): Promise<StoredProductAnalyticsChoice> {
  return domainPreferences.readStoredProductAnalyticsChoice();
}

async function observeStoredProductAnalyticsChoice(): Promise<StoredProductAnalyticsChoice> {
  const observation: StoredChoiceReadObservation = {
    journal: [],
    primaryText: null,
  };
  const read = await storedChoiceReadObservation.run(observation, () =>
    preferencesRepository.readAuthority(),
  );
  if (observation.journal.includes('unreadable')) {
    return 'denial-journal-unreadable';
  }
  if (read.authority === 'unreadable' || observation.journal.length === 0) {
    return 'unconfirmed';
  }
  if (
    read.authority === 'ok' &&
    !holdsWellFormedProductAnalyticsChoice(observation.primaryText)
  ) {
    return 'unconfirmed';
  }
  return read.preferences.usageData.productAnalytics ? 'allowed' : 'denied';
}

function holdsWellFormedProductAnalyticsChoice(text: string | null): boolean {
  if (text === null) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isRecord(parsed) || !isRecord(parsed.preferences)) return false;
  const usageData = parsed.preferences.usageData;
  if (usageData === undefined) return true;
  if (!isRecord(usageData)) return false;
  const choice = usageData.productAnalytics;
  return choice === undefined || typeof choice === 'boolean';
}

function createUsageDataConsentJournal(
  filePath: string,
  onRead?: (status: 'readable' | 'unreadable') => void,
): ConsentJournal {
  const journalPath = createUsageDataDenialsPath(filePath);
  return {
    async read(): Promise<readonly UsageDataKey[]> {
      const journal = await readUsageDataDenialJournal(journalPath);
      onRead?.(journal.kind);
      return journal.kind === 'unreadable' ? USAGE_DATA_KEYS : journal.denied;
    },
    write: async (denied): Promise<void> => {
      await assertPreferencesRowWritable(filePath);
      await createPreferencesFolderDurably(filePath);
      await writeFileAtomically(journalPath, JSON.stringify(denied), {
        encoding: 'utf8',
        mode: 0o600,
        durable: true,
        admittedWriter: PREFERENCES_WRITER,
      });
    },
    deny: denyUsageData,
  };
}

function denyUsageData(denied: readonly UsageDataKey[]): void {
  denyStoredUsageData(denied);
}

function createPreferencesFolderDurably(filePath: string): Promise<void> {
  const dataRoot = dirname(filePath);
  return createDirectoryDurably(dataRoot, { dataRoot });
}

type PreferencesUpdater = (
  latest: PreferencesData,
) => Partial<PreferencesData> | null | Promise<Partial<PreferencesData> | null>;
type PreferencesCommitObserver = (committed: PreferencesData) => void;

export const DAEMON_WRITTEN_PREFERENCE_KEYS: readonly (keyof PreferencesData)[] =
  ['opencodeEnabled', 'copilotVaultSelection'];

function withoutDaemonWrittenKeys(
  patch: Partial<PreferencesData>,
): Partial<PreferencesData> {
  if (!DAEMON_WRITTEN_PREFERENCE_KEYS.some((key) => key in patch)) return patch;
  const kept = { ...patch };
  for (const key of DAEMON_WRITTEN_PREFERENCE_KEYS) delete kept[key];
  return kept;
}

let openCodeEnabledRevision = 0;
export function getOpenCodeEnabledRevision(): number {
  return openCodeEnabledRevision;
}

let providerModelConfigDefaultsRevision = 0;
export function getProviderModelConfigDefaultsRevision(): number {
  return providerModelConfigDefaultsRevision;
}
function noteProviderModelConfigDefaultsChange({
  previous,
  next,
}: Pick<DomainPreferenceChange, 'previous' | 'next'>): void {
  if (
    JSON.stringify(previous.providerModelConfigDefaults) !==
    JSON.stringify(next.providerModelConfigDefaults)
  )
    providerModelConfigDefaultsRevision++;
}

let preferencesRendererLoadOperation: Promise<PreferencesLoadResult> | null =
  null;
let rendererPreferencesCache: PreferencesData | null = null;
let rendererRuntimeProjection: {
  source: PreferencesData;
  result: PreferencesData;
} | null = null;
let modelFallbacksCache: {
  source: PreferencesData;
  runtime: PreferencesData;
  result: readonly ModelPreferenceFallback[];
} | null = null;
let projectedHydration: string | null = null;
let ollamaDiscoveryAnswered: () => boolean = () => false;
let agentModelsLoaded = false;
const warnedModelFallbacks = new Map<string, string>();

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) {
    return undefined;
  }
  const code = error.code;
  return typeof code === 'string' ? code : undefined;
}

function isMissingFileError(error: unknown): boolean {
  return (
    getErrorCode(error) === 'ENOENT' || getErrorMessage(error) === 'ENOENT'
  );
}

function approvalChange({
  previous,
  next,
}: PreferencesChange<DomainPreferencesData>): {
  globalRulesChanged: boolean;
  authorityChanged: boolean;
} {
  const globalRulesChanged =
    JSON.stringify(previous.globalApprovalRules) !==
    JSON.stringify(next.globalApprovalRules);
  return {
    globalRulesChanged,
    authorityChanged:
      globalRulesChanged ||
      JSON.stringify(previous.approvalDefaults) !==
        JSON.stringify(next.approvalDefaults),
  };
}
function withClientLocal(domain: StoredDomainPreferences): PreferencesData {
  return mergeClientLocalPreferences(domain, clientLocalPreferences.current());
}

async function settleDomainCommit(
  change: DomainPreferenceChange,
): Promise<void> {
  if (change.previous.opencodeEnabled !== change.next.opencodeEnabled)
    openCodeEnabledRevision++;
  noteProviderModelConfigDefaultsChange(change);
  rendererPreferencesCache = clientLocalPreferences.isReady()
    ? withClientLocal(change.next)
    : null;
  await settleDomainPreferenceCommit(change);
}

function applyDomainCommitted(next: StoredDomainPreferences): void {
  applyCommittedDomainPreferences(
    next,
    withClientLocal(next),
    arePreferencesUnconfirmed(),
  );
}

export interface UnsettledDaemonPreferencesWrite {
  readonly idempotencyKey: string;
  readonly narrowsFileWrites: boolean;
  readonly settle: () => Promise<void>;
}

export class UnsettledDaemonPreferencesWriteError extends Error {
  public readonly idempotencyKey: string;

  public constructor(idempotencyKey: string) {
    super(
      `Preferences write refused while daemon approval mutation (${idempotencyKey}) is unsettled.`,
    );
    this.name = 'UnsettledDaemonPreferencesWriteError';
    this.idempotencyKey = idempotencyKey;
  }
}

const unsettledDaemonPreferencesWrites: Array<
  UnsettledDaemonPreferencesWrite & {
    acknowledged: boolean;
  }
> = [];

export function hasUnsettledDaemonPreferencesWrite(): boolean {
  return unsettledDaemonPreferencesWrites.length > 0;
}

export function latchUnsettledDaemonPreferencesWrite(
  entry: UnsettledDaemonPreferencesWrite,
): void {
  unsettledDaemonPreferencesWrites.push({ ...entry, acknowledged: false });
}

function assertExternalDaemonPreferencesWritesSettled(): void {
  const pending = unsettledDaemonPreferencesWrites[0];
  if (!pending) return;
  throw new UnsettledDaemonPreferencesWriteError(pending.idempotencyKey);
}

const saveHooks: Omit<
  DaemonPreferencesHooks<StoredDomainPreferences>,
  'beforeSave'
> = {
  trackSave: (save, change) =>
    approvalChange(change).authorityChanged
      ? trackPreferencesAuthoritySave(save, {
          narrowsFileWrites: narrowsFileWriteRules(
            change.previous.globalApprovalRules,
            change.next.globalApprovalRules,
          ),
        })
      : save,
  onSaveOutcomeUnknown: (change) => {
    if (approvalChange(change).authorityChanged)
      markPreferencesAuthorityUnconfirmed({
        globalApprovalRules: narrowedRules(
          change.previous.globalApprovalRules,
          change.next.globalApprovalRules,
        ),
        approvalDefaults: change.previous.approvalDefaults,
      });
    invalidateRendererPreferencesCache();
  },
  onSaveDurable: (change) => {
    if (approvalChange(change).globalRulesChanged)
      markGlobalApprovalRulesChanged();
    if (!hasUnsettledDaemonPreferencesWrite())
      markPreferencesAuthorityConfirmed();
    noteAccountProxyPreferenceCommit(change);
  },
  afterSave: (change) => settleDomainCommit(change),
  onCommitted: (next) => applyDomainCommitted(next),
};

type PipelineEnablementChangeObserver = (
  changedIds: readonly string[],
) => Promise<void>;

const pipelineEnablementChangeObservers =
  new Set<PipelineEnablementChangeObserver>();

export function registerPipelineEnablementChangeObserver(
  observer: PipelineEnablementChangeObserver,
): () => void {
  pipelineEnablementChangeObservers.add(observer);
  return () => {
    pipelineEnablementChangeObservers.delete(observer);
  };
}

function changedDisabledPipelineIds(
  previous: readonly string[],
  next: readonly string[],
): string[] {
  const prevSet = new Set(previous);
  const nextSet = new Set(next);
  const changed: string[] = [];
  for (const id of prevSet) if (!nextSet.has(id)) changed.push(id);
  for (const id of nextSet) if (!prevSet.has(id)) changed.push(id);
  return changed;
}

async function notifyPipelineEnablementChange(
  change: DomainPreferenceChange,
): Promise<void> {
  if (pipelineEnablementChangeObservers.size === 0) return;
  const changed = changedDisabledPipelineIds(
    change.previous.disabledPipelineIds,
    change.next.disabledPipelineIds,
  );
  if (changed.length === 0) return;
  for (const observer of pipelineEnablementChangeObservers) {
    await observer(changed);
  }
}

const preferencesHooks: PreferencesRepositoryHooks<StoredDomainPreferences> = {
  ...saveHooks,
  beforeSave: async (change, document): Promise<void> => {
    noteProviderModelConfigDefaultsChange(change);
    await notifyPipelineEnablementChange(change);
    await recordUsageDataRevocations(
      createUsageDataConsentJournal(document.key),
      change.next.usageData,
    );
  },
  onRecoveryLatched: () => {
    providerModelConfigDefaultsRevision++;
    invalidateRendererPreferencesCache();
    applyPreferencesRecoveryLatched();
  },
  onRecovered: (restored) => {
    providerModelConfigDefaultsRevision++;
    rendererPreferencesCache = clientLocalPreferences.isReady()
      ? withClientLocal(restored)
      : null;
    applyPreferencesRecovered(restored, arePreferencesUnconfirmed());
  },
};
const preferencesRepository =
  createPreferencesRepository<StoredDomainPreferences>({
    document: () =>
      withPreferencesOwnerCheck(createDesktopPreferencesDocument()),
    codec: preserveStoredKeys(
      DESKTOP_PREFERENCES_CODEC,
      CLIENT_LOCAL_PREFERENCE_KEYS,
    ),
    hooks: preferencesHooks,
    readMayRecover: () => !hasUnsettledDaemonPreferencesWrite(),
    assertExternalWritesSettled: assertExternalDaemonPreferencesWritesSettled,
    log: {
      error: (message, error) => {
        // eslint-disable-next-line no-console
        console.error(message, error);
      },
    },
  });
const daemonPreferencesHooks: DaemonPreferencesHooks<StoredDomainPreferences> =
  {
    ...saveHooks,
    beforeSave: async (change): Promise<void> => {
      noteProviderModelConfigDefaultsChange(change);
      await notifyPipelineEnablementChange(change);
      const revoked = USAGE_DATA_KEYS.filter(
        (key) => change.next.usageData[key] === false,
      );
      if (revoked.length > 0) denyUsageData(revoked);
      if (
        usageDataConsentStateOf(change.previous).accepted &&
        !usageDataConsentStateOf(change.next).accepted
      )
        withdrawStoredUsageDataConsent();
      return Promise.resolve();
    },
  };

const daemonPreferencesLog = {
  error: (message: string, error?: unknown): void => {
    // eslint-disable-next-line no-console
    console.error(message, error);
  },
};

export function createDaemonDomainPreferences(
  route: PreferencesDocumentRoute,
  seam: PreferenceOutboxClientSeam<StoredDomainPreferences> = {
    hooks: daemonPreferencesHooks,
    applyForeignCommit: applyForeignPreferenceCommit,
  },
): DaemonPreferencesClient<StoredDomainPreferences> {
  return createDaemonPreferencesClient<StoredDomainPreferences>({
    route,
    codec: preserveStoredKeys(
      DESKTOP_PREFERENCES_CODEC,
      CLIENT_LOCAL_PREFERENCE_KEYS,
    ),
    hooks: seam.hooks,
    ...(seam.applyForeignCommit !== undefined && {
      applyForeignCommit: seam.applyForeignCommit,
    }),
    ...(seam.onWritesOpened !== undefined && {
      onWritesOpened: seam.onWritesOpened,
    }),
    ...(seam.onSnapshotChanged !== undefined && {
      onSnapshotChanged: seam.onSnapshotChanged,
    }),
    beforeDiscoveredServed: (previous, next) => {
      if (seam.beforeDiscoveredServed) {
        seam.beforeDiscoveredServed(previous, next);
      } else {
        noteProviderModelConfigDefaultsChange({ previous, next });
        noteAccountProxyPreferenceCommit({ previous, next });
      }
    },
    paths: {
      get document(): string {
        return getPreferencesFilePath();
      },
      get lastGood(): string {
        return createPreferencesLastGoodPath(getPreferencesFilePath());
      },
    },
    log: daemonPreferencesLog,
  });
}

export interface DaemonPreferenceSessions
  extends
    Pick<
      DaemonPreferencesRouteOptions,
      'client' | 'ownerClient' | 'waitingForAnotherBuild' | 'isReconnecting'
    >,
    Pick<ElectronDaemonPreferenceSessions, 'attempted' | 'onReached'> {
  isAnotherBuild(identity: CanopyRuntimeIdentity): boolean;
}

export interface DaemonPreferencesHost {
  readonly sessions: (
    clientInstanceId: string,
  ) => Promise<DaemonPreferenceSessions>;
  readonly health: () => Promise<
    Pick<
      ElectronDaemonHealth,
      'noteFallback' | 'noteSettingsHeld' | 'setConsumerEnabled'
    >
  >;
}

const MAIN_DAEMON_PREFERENCES_HOST: DaemonPreferencesHost = {
  sessions: async (clientInstanceId) =>
    (
      await import('../canopy-runtime/electron-daemon-access')
    ).getElectronDaemonPreferenceSessions(clientInstanceId),
  health: async () =>
    (
      await import('../canopy-runtime/electron-daemon-health')
    ).getElectronDaemonHealth(),
};

export function createDaemonOwnedDomainPreferences(
  host: DaemonPreferencesHost = MAIN_DAEMON_PREFERENCES_HOST,
): PreferenceOutboxPort<StoredDomainPreferences> {
  const clientInstanceId = `electron-main:preferences:${randomUUID()}`;
  const loaded = Promise.all([host.sessions(clientInstanceId), host.health()]);
  let sessions: DaemonPreferenceSessions | null = null;
  let warn: ((cause?: unknown) => void) | null = null;
  let held = false;
  let noteSettingsHeld: ((held: boolean) => void) | null = null;
  const reconnected = new Set<() => void>();
  const onReconnect = (listener: () => void): (() => void) => {
    reconnected.add(listener);
    return () => {
      reconnected.delete(listener);
    };
  };
  const reconnect = (): void => {
    for (const listener of Array.from(reconnected)) listener();
  };
  const route = createDaemonPreferencesRoute({
    clientInstanceId,
    ownerClientInstanceId: DAEMON_PIPELINE_OWNER_CLIENT_INSTANCE_ID,
    client: () => sessions?.client() ?? null,
    waitingForAnotherBuild: () => sessions?.waitingForAnotherBuild?.() ?? false,
    isReconnecting: () => sessions?.isReconnecting?.() ?? false,
    ownerClient: async () => (await loaded)[0].ownerClient(),
    onReconnect,
    isAnotherBuild: (identity) => sessions?.isAnotherBuild(identity) ?? false,
    log: {
      warn: (message, error) => {
        // eslint-disable-next-line no-console
        console.warn(message, error);
      },
    },
  });
  const port = createPreferenceOutboxPort<StoredDomainPreferences>({
    createClient: (seam) => createDaemonDomainPreferences(route, seam),
    hooks: daemonPreferencesHooks,
    applyForeignCommit: applyForeignPreferenceCommit,
    codec: preserveStoredKeys(
      DESKTOP_PREFERENCES_CODEC,
      CLIENT_LOCAL_PREFERENCE_KEYS,
    ),
    store: new PreferenceOutboxStore(() => dirname(getPreferencesFilePath())),
    readProjection: (signal) => {
      const filePath = getPreferencesFilePath();
      return readPreferencesProjection(
        {
          document: filePath,
          lastGood: createPreferencesLastGoodPath(filePath),
          usageDataDenials: createUsageDataDenialsPath(filePath),
        },
        USAGE_DATA_KEYS,
        signal,
      );
    },
    usageDataKeys: USAGE_DATA_KEYS,
    denyUsageData: (flows) =>
      denyUsageData(USAGE_DATA_KEYS.filter((key) => flows.includes(key))),
    withdrawUsageDataConsent: withdrawStoredUsageDataConsent,
    warn: (cause) => warn?.(cause),
    onHeldChanged: (next) => {
      held = next;
      noteSettingsHeld?.(next);
    },
    onReconnect,
    onHostAuthorityChanged: notifyHostAuthorityChanged,
    onServedChanged: () => {
      invalidateRendererPreferencesCache();
      broadcastPreferencesChanged();
    },
    beforeDiscoveredServed: (previous, next) => {
      noteProviderModelConfigDefaultsChange({ previous, next });
      noteAccountProxyPreferenceCommit({ previous, next });
    },
    beforeBaseChanges: (previous, next) => {
      noteProviderModelConfigDefaultsChange({ previous, next });
      noteAccountProxyPreferenceCommit({ previous, next });
    },
    log: daemonPreferencesLog,
  });
  const unregister = registerHostAuthoritySource(() => port.hostAuthority());
  void loaded
    .then(async ([found, health]) => {
      sessions = found;
      warn = warnThroughDaemonHealth(health);
      noteSettingsHeld = (next): void => health.noteSettingsHeld(next);
      health.noteSettingsHeld(held);
      found.onReached(reconnect);
      await found.attempted;
      health.setConsumerEnabled('preferences', true);
      reconnect();
    })
    .catch((error: unknown) =>
      daemonPreferencesLog.error(
        'Preferences could not reach the background service.',
        error,
      ),
    );
  return {
    ...port,
    dispose: () => {
      unregister();
      port.dispose();
    },
  };
}

const domainPreferences = selectDomainPreferences(
  preferencesRepository,
  { readStoredProductAnalyticsChoice: observeStoredProductAnalyticsChoice },
  isDaemonPreferencesWriter()
    ? { daemon: createDaemonOwnedDomainPreferences() }
    : {},
);

const legacyClientLocalSource: LegacyClientLocalSource = {
  read: () => domainPreferences.readLegacyClientLocal(),
};

const clientLocalPreferences = createClientLocalPreferencesStore({
  legacy: legacyClientLocalSource,
  warn: (message, error) => {
    // eslint-disable-next-line no-console
    console.warn(message, error);
  },
});

let compositeWriteQueue: Promise<void> = Promise.resolve();
function enqueueCompositeWrite<Result>(
  operation: () => Promise<Result>,
): Promise<Result> {
  const result = compositeWriteQueue.then(operation);
  compositeWriteQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function hasKeys(patch: object): boolean {
  return Object.keys(patch).length > 0;
}

export const VOICE_DICTATION_PREFERENCE_KEYS = [
  'voiceDictationEnabled',
  'voiceReadAloudVoice',
  'voiceSpeakingSpeed',
  'voiceSpeechModel',
  'voiceCloudVoice',
  'voiceAgentModel',
  'voiceHandoffAsksFirst',
  'voiceMicrophoneDeviceId',
] as const;

let voiceDictationDaemonOwnershipOverrideForTests: boolean | null = null;

export function setVoiceDictationDaemonOwnershipOverrideForTests(
  owned: boolean | null,
): void {
  voiceDictationDaemonOwnershipOverrideForTests = owned;
}

export function assertVoiceDictationPreferencesDaemonOwned(
  patch: Partial<PreferencesData>,
  isDaemonOwned: boolean,
  current?: PreferencesData,
): void {
  if (isDaemonOwned) return;
  for (const key of VOICE_DICTATION_PREFERENCE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    if (current !== undefined && Object.is(patch[key], current[key])) {
      continue;
    }
    throw new Error(
      `Preference "${key}" is owned by core-daemon and cannot be written in process by Electron main.`,
    );
  }
}

const PREFERENCES_WRITER: AdmittedWriterTarget = {
  namespace: 'preferences',
  writer: 'electron_main',
  module: 'main/lib/preferences-store',
};

async function writeTextFileAtomically(
  filePath: string,
  content: string,
): Promise<void> {
  const existingMode = await stat(filePath)
    .then((stats) => stats.mode & 0o7777)
    .catch((error: unknown) => {
      if (isMissingFileError(error)) {
        return undefined;
      }
      throw error;
    });
  await writeFileAtomically(filePath, content, {
    encoding: 'utf8',
    mode: existingMode,
    durable: true,
    admittedWriter: PREFERENCES_WRITER,
  });
}

export async function readPreferencesFile(): Promise<PreferencesData> {
  await clientLocalPreferences.ready();
  return withClientLocal(await domainPreferences.read('runtime'));
}

export type PreferencesAuthorityRead = RepositoryAuthorityRead<PreferencesData>;

export async function readPreferencesFileDetailed(
  options: { includeServed?: boolean } = {},
): Promise<PreferencesAuthorityRead> {
  await clientLocalPreferences.ready();
  const read = await domainPreferences.readAuthority(options);
  return {
    preferences: withClientLocal(read.preferences),
    authority: read.authority,
    ...(read.served === undefined
      ? {}
      : { served: withClientLocal(read.served) }),
  };
}

export async function syncPreferencesFromAuthority(): Promise<void> {
  await domainPreferences.refresh?.();
}

let telemetrySharingChoiceRevision = 0;

export function readTelemetrySharingChoiceRevision(): number {
  return telemetrySharingChoiceRevision;
}

export type SerializedAfterPreferenceOutboxResult<Result> =
  | { readonly status: 'ran'; readonly result: Result }
  | { readonly status: 'pending-outbox' };

export async function runAfterPendingPreferenceSaves<Result>(
  operation: () => Promise<Result>,
): Promise<SerializedAfterPreferenceOutboxResult<Result>> {
  return enqueueCompositeWrite(async () => {
    await domainPreferences.drain?.();
    await domainPreferences.flush();
    if (await domainPreferences.hasPendingOverlay()) {
      return { status: 'pending-outbox' };
    }
    return { status: 'ran', result: await operation() };
  });
}

export async function readPersistedPreferencesFile(): Promise<PreferencesData> {
  await clientLocalPreferences.ready();
  return withClientLocal(await domainPreferences.read('persisted'));
}

export async function hasPersistedPreferencesFile(): Promise<boolean> {
  return domainPreferences.hasPersistedState();
}

export async function readPreferencesEnablementSnapshot(): Promise<PreferencesEnablementSnapshot> {
  await domainPreferences.idle();
  return preferencesRepository.readEnablementSnapshot();
}

export async function updatePipelineEnabledIfChainUnbroken(
  definitionId: string,
  enabled: boolean,
  expected: ExpectedEnablementGeneration,
): Promise<{
  readonly applied: boolean;
  readonly currentEnabled: boolean;
  readonly committed?: PreferencesData;
}> {
  return enqueueCompositeWrite(async () => {
    await clientLocalPreferences.ready();
    if (hasUnsettledDaemonPreferencesWrite()) {
      await reconcileUnsettledDaemonPreferencesWrites();
    }
    const preSnapshot = await readPreferencesEnablementSnapshot();
    if (preSnapshot.status === 'unreadable') {
      throw new Error(
        'Preferences are unreadable; workflow enablement cannot be confirmed.',
      );
    }
    if (!isPreferencesEnablementChainUnbroken(expected, preSnapshot)) {
      return {
        applied: false,
        currentEnabled: !preSnapshot.disabledPipelineIds.includes(definitionId),
      };
    }
    let applied = false;
    let change: Awaited<ReturnType<typeof domainPreferences.update>>;
    try {
      change = await domainPreferences.update(
        (latest, context) => {
          applied = false;
          const snapshot =
            context === undefined
              ? preSnapshot
              : enablementSnapshotOfCommit(context, latest.disabledPipelineIds);
          if (!isPreferencesEnablementChainUnbroken(expected, snapshot)) {
            return null;
          }
          const ids = new Set(latest.disabledPipelineIds);
          if (enabled) ids.delete(definitionId);
          else ids.add(definitionId);
          applied = true;
          return { disabledPipelineIds: Array.from(ids) };
        },
        undefined,
        { route: 'internal', expectedEnablement: expected },
      );
    } catch (error) {
      if (!(error instanceof PreferencesEnablementChainBrokenError))
        throw error;
      const current = await domainPreferences.read('persisted');
      return {
        applied: false,
        currentEnabled: !current.disabledPipelineIds.includes(definitionId),
      };
    }
    const merged = withClientLocal(change.next);
    return {
      applied,
      currentEnabled: !change.next.disabledPipelineIds.includes(definitionId),
      ...(applied ? { committed: merged } : {}),
    };
  });
}

export async function readLocalMemoryEnabledPreference(): Promise<boolean> {
  try {
    const preferences = await readPreferencesFile();
    return preferences.localMemoryEnabled === true;
  } catch {
    return DEFAULT_PREFERENCES.localMemoryEnabled;
  }
}

export function projectPreferencesForRuntime(
  preferences: PreferencesData,
): PreferencesData {
  if (rendererRuntimeProjection?.source === preferences) {
    return rendererRuntimeProjection.result;
  }
  const result = normalizePreferences(preferences);
  rendererRuntimeProjection = { source: preferences, result };
  return result;
}

export function invalidateRendererRuntimePreferencesCache(): void {
  rendererRuntimeProjection = null;
}

export function setOllamaDiscoveryProbe(probe: () => boolean): void {
  ollamaDiscoveryAnswered = probe;
}

export function markAgentModelsLoaded(): void {
  agentModelsLoaded = true;
}

export function readModelSourceHydration(): ModelSourceHydration {
  return {
    modelRegistry: hasHydratedModelRegistry(),
    gatewayCatalog: hasHydratedGatewayCatalog(),
    ollama: ollamaDiscoveryAnswered(),
    agentModels: agentModelsLoaded,
  };
}

function warnChangedModelFallbacks(
  fallbacks: readonly ModelPreferenceFallback[],
): void {
  const current = new Map(
    fallbacks.map((fallback) => [
      fallback.key,
      `saved ${fallback.storedModel}, using ${fallback.inUseModel ?? 'none'} (${fallback.status})`,
    ]),
  );
  for (const [key, line] of current) {
    if (warnedModelFallbacks.get(key) === line) continue;
    // eslint-disable-next-line no-console
    console.warn(`[preferences] Replacing saved model choice ${key}: ${line}`);
  }
  warnedModelFallbacks.clear();
  for (const [key, line] of current) warnedModelFallbacks.set(key, line);
}

export function modelFallbacksForRuntime(
  preferences: PreferencesData,
): readonly ModelPreferenceFallback[] {
  const hydration = readModelSourceHydration();
  const signature = Object.values(hydration).join('/');
  if (projectedHydration !== signature) {
    rendererRuntimeProjection = null;
    projectedHydration = signature;
  }
  const runtime = projectPreferencesForRuntime(preferences);
  if (
    modelFallbacksCache?.source === preferences &&
    modelFallbacksCache.runtime === runtime
  ) {
    return modelFallbacksCache.result;
  }
  const result = modelPreferenceFallbacks(
    preferences,
    runtime,
    preferencesNormalizationEnvironment(),
    hydration,
  );
  modelFallbacksCache = { source: preferences, runtime, result };
  warnChangedModelFallbacks(result);
  return result;
}

function servedModelFallbacks(
  preferences: PreferencesData,
): Pick<PreferencesLoadResult, '__modelFallbacks'> {
  try {
    return { __modelFallbacks: modelFallbacksForRuntime(preferences) };
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(
      '[preferences] Could not list the replaced saved model choices',
      error,
    );
    return {};
  }
}

export async function readPreferencesFileForRenderer(
  options?: PreferencesProjectionOptions,
): Promise<PreferencesLoadResult> {
  const persisted = await readPersistedPreferencesForRenderer();
  const source = rendererPreferencesCache ?? persisted;
  const mainState = {
    ...(arePreferencesUnconfirmed() ? { __preferencesUnconfirmed: true } : {}),
    __oneWindowEnabled: isOneWindowEnabled(),
    ...servedModelFallbacks(source),
  };
  if (options?.view === 'persisted') return { ...persisted, ...mainState };
  return {
    ...projectPreferencesForRuntime(source),
    ...(persisted.__dataDir ? { __dataDir: persisted.__dataDir } : {}),
    ...(persisted.__error ? { __error: persisted.__error } : {}),
    ...mainState,
  };
}

async function readPersistedPreferencesForRenderer(): Promise<PreferencesLoadResult> {
  if (rendererPreferencesCache) {
    const loadError = domainPreferences.peekLoadError();
    return {
      ...rendererPreferencesCache,
      __dataDir: getResolvedCanopyDataDir(),
      ...(loadError ? { __error: loadError } : {}),
    };
  }
  if (preferencesRendererLoadOperation) {
    return preferencesRendererLoadOperation;
  }

  const loadOperation = (async (): Promise<PreferencesLoadResult> => {
    let preferences: PreferencesData;
    if (domainPreferences.isDaemonOwned()) {
      if (!domainPreferences.migrateNotificationOffer) {
        throw new Error(
          'Daemon-owned preferences port is missing migrateNotificationOffer.',
        );
      }
      await clientLocalPreferences.ready();
      const domain = await domainPreferences.migrateNotificationOffer();
      preferences = mergeClientLocalPreferences(
        domain,
        clientLocalPreferences.current(),
      );
    } else {
      preferences = await readPersistedPreferencesFile();
      if (
        domainPreferences.peekLoadError() === null &&
        !domainPreferences.isRecoveryLatched() &&
        preferences.osNotifications.enabled &&
        preferences.osNotificationOfferAnsweredAt === undefined
      ) {
        preferences = await updatePreferencesFile((current) => {
          if (domainPreferences.peekLoadError() !== null) {
            throw new Error(
              'Preferences could not be read for notification offer migration.',
            );
          }
          if (
            !current.osNotifications.enabled ||
            current.osNotificationOfferAnsweredAt !== undefined
          ) {
            return null;
          }
          return {
            osNotificationOfferAnsweredAt:
              notificationOfferMigrationTimestamp(),
          };
        });
      }
    }
    rendererPreferencesCache = preferences;
    const dataDir = getResolvedCanopyDataDir();
    const loadError = domainPreferences.peekLoadError();
    if (loadError) {
      return {
        ...preferences,
        __dataDir: dataDir,
        __error: loadError,
      };
    }
    return {
      ...preferences,
      __dataDir: dataDir,
    };
  })();

  preferencesRendererLoadOperation = loadOperation;
  try {
    return await loadOperation;
  } finally {
    if (preferencesRendererLoadOperation === loadOperation) {
      preferencesRendererLoadOperation = null;
    }
  }
}

function assertNoDaemonOwnedPreferenceChange(
  patch: object,
  latest: object,
): void {
  const key = changedDaemonOwnedPreferenceKey(patch, latest);
  if (key !== undefined)
    throw new Error(
      `${key} is written only by the background service and can't be saved here.`,
    );
}

export async function writePreferencesFile(
  preferences: Partial<PreferencesData>,
): Promise<PreferencesData> {
  return updatePreferencesFile(() => preferences);
}

export async function updatePreferencesFile(
  updater: PreferencesUpdater,
  onCommitted?: PreferencesCommitObserver,
  options?: DomainPreferencesUpdateOptions,
): Promise<PreferencesData> {
  const result = await updatePreferencesFileWithPrevious(
    updater,
    onCommitted,
    options,
  );
  return result.next;
}

function notificationOfferMigrationTimestamp(): string {
  return domainPreferences.migrationTimestamp();
}

export async function updatePreferencesFileWithPrevious(
  updater: PreferencesUpdater,
  onCommitted?: PreferencesCommitObserver,
  options: DomainPreferencesUpdateOptions = { route: 'internal' },
): Promise<{
  previous: PreferencesData;
  next: PreferencesData;
  domainUnread?: true;
}> {
  return enqueueCompositeWrite(async () => {
    await clientLocalPreferences.ready();
    if (hasUnsettledDaemonPreferencesWrite()) {
      await reconcileUnsettledDaemonPreferencesWrites();
    }
    const clientBefore = clientLocalPreferences.current();
    let clientPatch: Partial<ClientLocalPreferences> = {};
    let patched = false;
    let clientOnly = false;
    const change = await domainPreferences.update(
      async (latest) => {
        clientPatch = {};
        patched = false;
        clientOnly = false;
        const mergedBefore = mergeClientLocalPreferences(latest, clientBefore);
        const proposed = await updater(mergedBefore);
        if (proposed === null) return null;
        assertNoDaemonOwnedPreferenceChange(proposed, latest);
        const isWholeDocument = Object.keys(mergedBefore).every((key) =>
          Object.prototype.hasOwnProperty.call(proposed, key),
        );
        const patch = withoutDaemonWrittenKeys(proposed);
        assertVoiceDictationPreferencesDaemonOwned(
          patch,
          voiceDictationDaemonOwnershipOverrideForTests ??
            domainPreferences.isDaemonOwned(),
          isWholeDocument ? mergedBefore : undefined,
        );
        patched = true;
        if (Object.prototype.hasOwnProperty.call(patch, 'telemetrySharing'))
          telemetrySharingChoiceRevision += 1;
        const split = splitPreferencesPatch(patch);
        clientPatch = split.clientLocal;
        clientOnly = hasKeys(split.clientLocal) && !hasKeys(split.domain);
        return clientOnly ? null : patch;
      },
      undefined,
      { ...options, isClientOnly: () => clientOnly },
    );
    const clientAfter = hasKeys(clientPatch)
      ? await clientLocalPreferences.write(clientPatch)
      : clientBefore;
    const result = {
      previous: mergeClientLocalPreferences(change.previous, clientBefore),
      next: mergeClientLocalPreferences(change.next, clientAfter),
    };
    if (change.unread === true) return { ...result, domainUnread: true };
    if (patched) {
      rendererPreferencesCache = result.next;
      onCommitted?.(result.next);
    }
    return result;
  });
}

export async function applyForeignPreferenceCommit(
  commit: ForeignPreferenceCommit,
): Promise<void> {
  if (!claimPreferenceRevision(commit.revision)) return;
  const change = await enqueueCompositeWrite(async () => {
    await clientLocalPreferences.ready();
    const current = currentForeignCommit(commit);
    if (approvalChange(current).authorityChanged)
      markGlobalApprovalRulesChanged();
    const confirms = commit.confirmsAuthority?.();
    if (confirms === true && unsettledDaemonPreferencesWrites[0]?.acknowledged)
      unsettledDaemonPreferencesWrites.shift();
    if (confirms !== false && !hasUnsettledDaemonPreferencesWrite())
      markPreferencesAuthorityConfirmed();
    await settleDomainCommit(current);
    applyDomainCommitted(current.next);
    const merged: ForeignPreferenceCommitChange = {
      origin: 'foreign',
      previous: withClientLocal(current.previous),
      next: withClientLocal(current.next),
      changedKeys: commit.changedKeys,
      ...(commit.claudeModEffect !== undefined
        ? { claudeModEffect: commit.claudeModEffect }
        : {}),
    };
    applyForeignCommitOrdered(merged);
    return merged;
  });
  await applyForeignHostEffects(change);
}

function currentForeignCommit(
  commit: ForeignPreferenceCommit,
): DomainPreferenceChange {
  const next: StoredDomainPreferences = {
    ...(commit.latest?.() ?? commit.next),
  };
  const previous: StoredDomainPreferences = { ...next };
  for (const key of commit.changedKeys) {
    if (Object.prototype.hasOwnProperty.call(commit.previous, key))
      Reflect.set(previous, key, Reflect.get(commit.previous, key));
    else Reflect.deleteProperty(previous, key);
  }
  return { previous, next };
}

export async function flushPreferencesWrites(): Promise<void> {
  for (let round = 0; round < 5; round += 1) {
    const queue = compositeWriteQueue;
    await queue;
    await domainPreferences.flush();
    await clientLocalPreferences.flush();
    if (queue === compositeWriteQueue) return;
  }
}

let adoptRetry: ReturnType<typeof setTimeout> | undefined;
let adoptRetryEpoch = 0;

export function confirmAuthorityAfterAdopt(adopted: boolean): void {
  if (adopted && !hasUnsettledDaemonPreferencesWrite())
    markPreferencesAuthorityConfirmed();
}

export function retryAdopt(attempt = 0): void {
  clearTimeout(adoptRetry);
  const epoch = adoptRetryEpoch;
  if (attempt < 8)
    adoptRetry = setTimeout(
      () => {
        if (epoch !== adoptRetryEpoch) return;
        void runSerializedWithPreferencesWrites(async (slot) => {
          const adopted = await slot.adoptCommittedDirect({ readOnly: true });
          if (epoch === adoptRetryEpoch) confirmAuthorityAfterAdopt(adopted);
        }).catch(() => {
          if (epoch === adoptRetryEpoch) retryAdopt(attempt + 1);
        });
      },
      Math.min(30_000, 1_000 * 2 ** attempt),
    ).unref();
}

async function settleUnsettledDaemonPreferencesWritesUnqueued(
  adoptCommitted: (options?: { readOnly?: boolean }) => Promise<boolean> = () =>
    Promise.resolve(true),
): Promise<void> {
  if (unsettledDaemonPreferencesWrites.length === 0) return;
  let adopted = true;
  while (unsettledDaemonPreferencesWrites.length > 0) {
    const entry = unsettledDaemonPreferencesWrites[0];
    if (!entry) break;
    await trackPreferencesAuthoritySave(
      (async (): Promise<void> => {
        const readOnly = entry.acknowledged;
        if (!readOnly) {
          await entry.settle();
          entry.acknowledged = true;
        }
        try {
          const served = await adoptCommitted({ readOnly });
          adopted &&= served;
        } catch (error) {
          retryAdopt();
          throw error;
        }
      })(),
      { narrowsFileWrites: entry.narrowsFileWrites },
    );
    unsettledDaemonPreferencesWrites.shift();
  }
  confirmAuthorityAfterAdopt(adopted);
  invalidateRendererPreferencesCache();
  markGlobalApprovalRulesChanged();
}

async function reconcileUnsettledDaemonPreferencesWrites(): Promise<void> {
  if (unsettledDaemonPreferencesWrites.length === 0) return;
  await domainPreferences.runSerialized((_read, _readCurrent, adoptCommitted) =>
    settleUnsettledDaemonPreferencesWritesUnqueued(adoptCommitted),
  );
}

export function runSerializedWithPreferencesWrites<T>(
  operation: (helpers: {
    readAuthorityDirect: (options?: {
      includeServed?: boolean;
    }) => Promise<PreferencesAuthorityRead>;
    adoptCommittedDirect: (options?: {
      readOnly?: boolean;
    }) => Promise<boolean>;
  }) => Promise<T>,
): Promise<T> {
  return enqueueCompositeWrite(async () => {
    await clientLocalPreferences.ready();
    return domainPreferences.runSerialized(
      async (readDomainAuthorityDirect, _readCurrentDirect, adoptCommitted) => {
        await settleUnsettledDaemonPreferencesWritesUnqueued(adoptCommitted);
        const readAuthorityDirect = async (
          options: { includeServed?: boolean } = {},
        ): Promise<PreferencesAuthorityRead> => {
          const read = await readDomainAuthorityDirect(options);
          return {
            preferences: withClientLocal(read.preferences),
            authority: read.authority,
            ...(read.served === undefined
              ? {}
              : { served: withClientLocal(read.served) }),
          };
        };
        try {
          return await operation({
            readAuthorityDirect,
            adoptCommittedDirect:
              adoptCommitted ?? (() => Promise.resolve(true)),
          });
        } finally {
          invalidateRendererPreferencesCache();
        }
      },
    );
  });
}

export type { PreferencesGenerationStamp } from '@canopy/core-runtime/node/preferences';

export async function stampPreferencesGeneration(
  isStopped: () => boolean = (): boolean => false,
): Promise<PreferencesGenerationStamp> {
  return domainPreferences.stampGeneration(isStopped);
}

const PREFERENCES_GENERATION_STAMP_DELAYS_MS = [
  30_000, 30_000, 60_000, 120_000, 300_000,
] as const;

type StampWait = (delayMs: number) => Promise<boolean>;

let preferencesGenerationStamp: {
  run: Promise<PreferencesGenerationStamp>;
  stop: () => void;
} | null = null;

export function startPreferencesGenerationStamp(
  wait?: StampWait,
): Promise<PreferencesGenerationStamp> {
  if (preferencesGenerationStamp) return preferencesGenerationStamp.run;
  let stopped = false;
  const isStopped = (): boolean => stopped;
  let cancelTimer = (): void => undefined;
  const waitForTimer: StampWait = (delayMs) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(true), delayMs);
      timer.unref();
      cancelTimer = (): void => {
        clearTimeout(timer);
        resolve(false);
      };
    });
  const waitBeforeAttempt = wait ?? waitForTimer;
  const run = (async (): Promise<PreferencesGenerationStamp> => {
    for (let attempt = 0; ; attempt += 1) {
      const delayMs =
        PREFERENCES_GENERATION_STAMP_DELAYS_MS[
          Math.min(attempt, PREFERENCES_GENERATION_STAMP_DELAYS_MS.length - 1)
        ];
      if (stopped || !(await waitBeforeAttempt(delayMs)) || stopped)
        return 'stopped';
      const outcome = await stampPreferencesGeneration(isStopped);
      if (outcome === 'refused') {
        // eslint-disable-next-line no-console
        console.warn(
          'Another owner keeps the preferences, so the generation stays unrecorded.',
        );
      }
      if (outcome !== 'failed') return outcome;
      // eslint-disable-next-line no-console
      console.error(
        'Failed to record the preferences generation; retrying in the background.',
      );
    }
  })();
  const stamp = {
    run,
    stop: (): void => {
      stopped = true;
      cancelTimer();
      release();
    },
  };
  function release(): void {
    if (preferencesGenerationStamp === stamp) preferencesGenerationStamp = null;
  }
  preferencesGenerationStamp = stamp;
  void run.then(release, release);
  return run;
}

export function stopPreferencesGenerationStamp(): void {
  preferencesGenerationStamp?.stop();
}

export async function readLatestPreferencesFile(): Promise<PreferencesData> {
  await clientLocalPreferences.ready();
  await compositeWriteQueue;
  await domainPreferences.idle();
  return rendererPreferencesCache ?? readPreferencesFile();
}

export function invalidateRendererPreferencesCache(): void {
  rendererPreferencesCache = null;
  invalidateRendererRuntimePreferencesCache();
}

export function peekPreferencesLoadError(): PreferencesLoadErrorDetails | null {
  return domainPreferences.peekLoadError();
}

export function arePreferencesUnconfirmed(): boolean {
  return domainPreferences.isRecoveryLatched();
}

export function hasPendingPreferenceOutbox(): Promise<boolean> {
  return domainPreferences.hasPendingOverlay();
}

export function isPreferencesDaemonOwned(): boolean {
  return domainPreferences.isDaemonOwned();
}

export function acknowledgePreferencesLoadError(): void {
  domainPreferences.acknowledgeLoadError();
}

export function resetPreferencesLoadErrorForTests(): void {
  stopPreferencesGenerationStamp();
  clearTimeout(adoptRetry);
  adoptRetry = undefined;
  adoptRetryEpoch += 1;
  unsettledDaemonPreferencesWrites.length = 0;
  domainPreferences.resetForTests();
  clientLocalPreferences.resetForTests();
  preferencesRendererLoadOperation = null;
  markPreferencesAuthorityConfirmed();
  invalidateRendererPreferencesCache();
}

export function readStoredPreferencesPayload(): Promise<StoredPreferencesPayloadRead> {
  return domainPreferences.readStoredPayload();
}

async function projectDomainPreferencesReadOnly(signal?: AbortSignal): Promise<{
  readonly base: StoredDomainPreferences;
  readonly projected: StoredDomainPreferences;
}> {
  signal?.throwIfAborted();
  if (domainPreferences.projectReadOnly) {
    return domainPreferences.projectReadOnly(signal);
  }
  const filePath = getPreferencesFilePath();
  const projection = await readPreferencesProjection(
    {
      document: filePath,
      lastGood: createPreferencesLastGoodPath(filePath),
      usageDataDenials: createUsageDataDenialsPath(filePath),
    },
    USAGE_DATA_KEYS,
    signal,
  );
  signal?.throwIfAborted();
  const normalized = DESKTOP_PREFERENCES_CODEC.normalize(
    projection.kind === 'read' ? { ...projection.preferences } : {},
    'runtime',
  );
  return { base: normalized, projected: normalized };
}

export async function hasPendingGroupChildBranchesPreferenceOverrideReadOnly(
  signal?: AbortSignal,
): Promise<boolean> {
  const { base, projected } = await projectDomainPreferencesReadOnly(signal);
  return (
    base.groupChildBranchesWithBase !== projected.groupChildBranchesWithBase
  );
}

export async function readGroupChildBranchesWithBaseReadOnly(
  signal?: AbortSignal,
): Promise<boolean> {
  const { projected } = await projectDomainPreferencesReadOnly(signal);
  return projected.groupChildBranchesWithBase;
}

export function statPreferencesFile(): Promise<unknown> {
  return stat(getPreferencesFilePath(), { bigint: true });
}
