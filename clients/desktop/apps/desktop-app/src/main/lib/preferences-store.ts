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
import { CONFIG_DOCUMENT_DAEMON_OWNED_KEYS } from '@canopy/protocol/canopy-core';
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
/**
 * What one stored-choice read saw: the state of every journal read it made
 * and the raw primary document text the repository read (before any journal
 * overlay). Scoped to that read's async context, so saves and other reads
 * running at the same time are never recorded here.
 */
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
      // The raw text, before the journal overlay can rewrite a malformed
      // section into a well-formed one.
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
    // A missing journal means nothing was revoked.
    return isMissingFileError(error)
      ? { kind: 'readable', denied: [] }
      : { kind: 'unreadable' };
  }
}

export type { StoredProductAnalyticsChoice };

/**
 * The member's stored Usage analytics choice, from one authority read of the
 * preferences (the repository's `readAuthority`: after any save in flight,
 * without recovery writes) that also reports the state of the write-ahead
 * revocation journal that same read saw. While the journal can't be read,
 * every usage-data key reads as denied, which says nothing about the member's
 * own choice, so that is its own `denial-journal-unreadable` answer and never
 * a `denied`. `unconfirmed` is every other case where no saved choice is
 * proven: a latched recovery, an unreadable file, a read that never reached
 * the journal, and a saved value that is present but not a boolean or a
 * usage-data section that isn't an object (the repository normalizes those to
 * the default, on), judged on the saved text before any journal denial is
 * applied, so a journal denial never repairs one. A missing file is a fresh
 * install, whose default is allowed, and so is a field that is absent.
 */
export function readStoredProductAnalyticsChoice(): Promise<StoredProductAnalyticsChoice> {
  return domainPreferences.readStoredProductAnalyticsChoice();
}

/** The in-process port's source: what one authority read of the document saw. */
async function observeStoredProductAnalyticsChoice(): Promise<StoredProductAnalyticsChoice> {
  const observation: StoredChoiceReadObservation = {
    journal: [],
    primaryText: null,
  };
  // Only the in-process document can record what this read saw.
  const read = await storedChoiceReadObservation.run(observation, () =>
    preferencesRepository.readAuthority(),
  );
  if (observation.journal.includes('unreadable')) {
    return 'denial-journal-unreadable';
  }
  // Every read of the document reads the journal; none leaves it unknown.
  if (read.authority === 'unreadable' || observation.journal.length === 0) {
    return 'unconfirmed';
  }
  // Judged on the saved text before the journal overlay, which can rewrite a
  // malformed section into a well-formed one. A malformed section proves no
  // choice, even when the journal denies a key; only once the saved section
  // is well formed does the overlaid value decide.
  if (
    read.authority === 'ok' &&
    !holdsWellFormedProductAnalyticsChoice(observation.primaryText)
  ) {
    return 'unconfirmed';
  }
  return read.preferences.usageData.productAnalytics ? 'allowed' : 'denied';
}

/**
 * Whether the saved `usageData.productAnalytics`, in the raw document text the
 * authority read saw (before the journal overlay), is a boolean or absent,
 * rather than a value that normalization replaced with the default.
 */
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
      // An unreadable journal denies every usage-data flow.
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

/** Turns `denied` off in main's live usage-data policy. */
function denyUsageData(denied: readonly UsageDataKey[]): void {
  denyStoredUsageData(denied);
}

/** Preferences sit in the data root itself (`getPreferencesFilePath`). */
function createPreferencesFolderDurably(filePath: string): Promise<void> {
  const dataRoot = dirname(filePath);
  return createDirectoryDurably(dataRoot, { dataRoot });
}

type PreferencesUpdater = (
  latest: PreferencesData,
) => Partial<PreferencesData> | null | Promise<Partial<PreferencesData> | null>;
type PreferencesCommitObserver = (committed: PreferencesData) => void;

/**
 * Keys the core daemon alone writes (CAN-9909 single writer): main's saves
 * drop them, so no main write path can change them. Main reads them through
 * the daemon-owned document as before.
 */
export const DAEMON_WRITTEN_PREFERENCE_KEYS: readonly (keyof PreferencesData)[] =
  ['opencodeEnabled'];

function withoutDaemonWrittenKeys(
  patch: Partial<PreferencesData>,
): Partial<PreferencesData> {
  if (!DAEMON_WRITTEN_PREFERENCE_KEYS.some((key) => key in patch)) return patch;
  const kept = { ...patch };
  for (const key of DAEMON_WRITTEN_PREFERENCE_KEYS) delete kept[key];
  return kept;
}

// Setup rollback owns a committed enablement value, not a runtime generation.
// Track only durable changes to this field so unrelated preference saves do
// not prevent rollback and a newer disable/re-enable cannot be overwritten.
let openCodeEnabledRevision = 0;
export function getOpenCodeEnabledRevision(): number {
  return openCodeEnabledRevision;
}

// Moves before any read can serve changed provider model defaults: when a
// save that changes them starts, when the daemon client adopts another
// client's commit, when reads switch to or from the disk projection, and on
// recovery or latch; and again when a commit settles. A typed steer snapshots
// it before reading the defaults and refuses at each later boundary if it
// moved (CAN-9617); a synchronous check cannot repeat the async read.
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
export type CopilotSelectionAuthorityChange =
  | { kind: 'changing'; selection: PreferencesData['copilotVaultSelection'] }
  | { kind: 'unavailable' };
const copilotSelectionObservers = new Set<
  (change: CopilotSelectionAuthorityChange) => void
>();
/** Synchronous invalidation only: observers must never await the credential or preferences queue. */
export function observeCopilotSelectionAuthority(
  observer: (change: CopilotSelectionAuthorityChange) => void,
): () => void {
  copilotSelectionObservers.add(observer);
  return () => {
    copilotSelectionObservers.delete(observer);
  };
}
function notifyCopilotSelectionAuthority(
  change: CopilotSelectionAuthorityChange,
): void {
  for (const observer of copilotSelectionObservers) observer(change);
}
/**
 * The merged view of a domain value, client-local part last (CAN-4472). Until
 * the client-local document is ready its values aren't known, so callers that
 * cache a merged value skip it then.
 */
function withClientLocal(domain: StoredDomainPreferences): PreferencesData {
  return mergeClientLocalPreferences(domain, clientLocalPreferences.current());
}

/** The store's own state for a domain commit, then the consumer's settle stage. */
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

/** An own save is about to change the Copilot selection: its pre-commit notice. */
function noticeCopilotSelectionChanging({
  previous,
  next,
}: DomainPreferenceChange): void {
  if (
    copilotSelectionObservers.size > 0 &&
    JSON.stringify(previous.copilotVaultSelection) !==
      JSON.stringify(next.copilotVaultSelection)
  )
    notifyCopilotSelectionAuthority({
      kind: 'changing',
      selection: next.copilotVaultSelection,
    });
}

export interface UnsettledDaemonPreferencesWrite {
  readonly idempotencyKey: string;
  readonly narrowsFileWrites: boolean;
  readonly settle: () => Promise<void>;
}

/**
 * Thrown when Electron main attempts to write `preferences.json` while a
 * daemon global approval mutation still has an uncertain in-flight outcome.
 */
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

// An acknowledged write still blocks until its document is adopted. A retry
// of that read must neither resend the mutation nor advance its read floor.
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

/** What every own save runs around its commit, on either port. */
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
    notifyCopilotSelectionAuthority({ kind: 'unavailable' });
    if (approvalChange(change).authorityChanged)
      // Either may have landed: only allows both hold, and every deny.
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
    // Synchronous at durability/adoption, before any client-local write or
    // host effect: updates AI Credits routing cache and fences proxy usage
    // and route lookups (CAN-9909).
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

/**
 * Registers an observer notified durably inside `beforeSave` whenever
 * `disabledPipelineIds` changes (CAN-8244 phase 01h3).
 */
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
    noticeCopilotSelectionChanging(change);
    await notifyPipelineEnablementChange(change);
    await recordUsageDataRevocations(
      createUsageDataConsentJournal(document.key),
      change.next.usageData,
    );
  },
  onRecoveryLatched: () => {
    providerModelConfigDefaultsRevision++;
    notifyCopilotSelectionAuthority({ kind: 'unavailable' });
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
// The domain document keeps a frozen copy of whatever it stored for the
// client-local keys and never writes them otherwise (CAN-4472): users who skip
// releases still seed from it, in any order of writers.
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
/**
 * An own save's pre-commit steps on the daemon client (CAN-7991). The
 * in-process `beforeSave` splits in two: the Copilot notice and the live
 * policy's denial are main's, so they run here before each send; the
 * revocation journal is the document's, which the daemon's module writes in
 * its own `beforeSave` (core-runtime `consent-journal.ts`).
 */
const daemonPreferencesHooks: DaemonPreferencesHooks<StoredDomainPreferences> =
  {
    ...saveHooks,
    beforeSave: async (change): Promise<void> => {
      noteProviderModelConfigDefaultsChange(change);
      noticeCopilotSelectionChanging(change);
      await notifyPipelineEnablementChange(change);
      // As the in-process journal's `deny`: a revoked flow stops in main
      // before the save can land, so an unknown outcome never leaves it on.
      const revoked = USAGE_DATA_KEYS.filter(
        (key) => change.next.usageData[key] === false,
      );
      if (revoked.length > 0) denyUsageData(revoked);
      // A consent withdrawal likewise: an unknown outcome never leaves
      // consent in force (CAN-8593).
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

/**
 * The daemon-backed domain port over `route` (CAN-5722 E2). Its hooks and
 * commit consumer are the store's own, or the outbox's wrapping of them.
 */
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
    // Resolved at each use, as the in-process document resolves them.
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

/** The route's session getters, as `electron-daemon-access` serves them. */
export interface DaemonPreferenceSessions
  extends
    Pick<DaemonPreferencesRouteOptions, 'client' | 'ownerClient'>,
    Pick<ElectronDaemonPreferenceSessions, 'attempted' | 'onReached'> {
  isAnotherBuild(identity: CanopyRuntimeIdentity): boolean;
}

/** Main's daemon modules, loaded only under a daemon-owned row. */
export interface DaemonPreferencesHost {
  /** `electron-daemon-access`'s getters (T37): the route's only sessions. */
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

/**
 * The domain port under a daemon-owned preferences row (CAN-5722 F1c1): the
 * outbox around the daemon client, over main's daemon sessions, read lazily
 * at each call. Saves are held until the first attach attempt, and only then
 * can a fallback show the background service notice and latch health, or a
 * held save its settings changes line (CAN-8237).
 */
export function createDaemonOwnedDomainPreferences(
  host: DaemonPreferencesHost = MAIN_DAEMON_PREFERENCES_HOST,
): PreferenceOutboxPort<StoredDomainPreferences> {
  // Unique per process, so no other Electron's commits count as this one's.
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
    // Paths resolve at each use, as the in-process document's do.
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
  // Main's usage-data policy, one-window switch and suggestions gate follow
  // this port, never a commit's values (CAN-8593).
  const unregister = registerHostAuthoritySource(() => port.hostAuthority());
  void loaded
    .then(async ([found, health]) => {
      sessions = found;
      warn = warnThroughDaemonHealth(health);
      noteSettingsHeld = (next): void => health.noteSettingsHeld(next);
      health.noteSettingsHeld(held);
      found.onReached(reconnect);
      await found.attempted;
      // A read before this proves nothing about the daemon (CAN-5541).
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

// Every domain read and write goes through the port (CAN-5722, slice E1):
// under a daemon-owned row, the outbox around the daemon client (F1c1).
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

/**
 * Serializes writes across both documents. Reads don't wait on it: hook code
 * that reads must never wait on a commit.
 */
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

/**
 * Voice and dictation preference keys owned exclusively by core-daemon's
 * preferences document (CAN-9909). Electron main reads these through the
 * daemon-backed domain port and has no in-process write path for them.
 */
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

/** Test seam: overrides daemon-ownership check for voice/dictation preference saves. */
export function setVoiceDictationDaemonOwnershipOverrideForTests(
  owned: boolean | null,
): void {
  voiceDictationDaemonOwnershipOverrideForTests = owned;
}

/**
 * Refuses any in-process Electron main write that sets or changes
 * voice/dictation preference keys when the domain preferences port is not
 * daemon-owned (CAN-9909). When `current` is provided, unchanged keys carried
 * forward by a whole-document spread `(latest) => ({ ...latest, ... })` are
 * allowed through.
 */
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

/**
 * Main, last-good, backups and the generation record: resolves once the file
 * and its folder are flushed. An installed write whose folder flush failed
 * rejects with `StorageOutcomeUnknownError`; no caller proceeds past one.
 */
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

/** Execution projection only. Mutations must use the stored view in updatePreferencesFile. */
export async function readPreferencesFile(): Promise<PreferencesData> {
  await clientLocalPreferences.ready();
  return withClientLocal(await domainPreferences.read('runtime'));
}

export type PreferencesAuthorityRead = RepositoryAuthorityRead<PreferencesData>;

/**
 * Read authority without recovery writes, for decisions that can delete
 * persisted state. `preferences` is defaults unless authority is `ok`;
 * `includeServed` adds the served fallback for non-authority settings.
 */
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

/**
 * Synchronize Electron main's cached preferences view with the daemon
 * authority after a daemon-side preference mutation (e.g.
 * `core.catalog.claudeMods.update`, `core.config.telemetrySharing.enable`) so
 * subsequent main-process reads observe the committed state before acting on it.
 */
export async function syncPreferencesFromAuthority(): Promise<void> {
  await domainPreferences.refresh?.();
}

let telemetrySharingChoiceRevision = 0;

/**
 * Bumped whenever a main-process save carries a `telemetrySharing` patch
 * (a Privacy choice), counted when the save's updater runs inside the
 * composite write queue, whether or not it then commits (CAN-9905). A pending
 * `core.config.telemetrySharing.enable` reads it on entry and again inside
 * `runAfterPendingPreferenceSaves`, and drops itself if a newer choice landed
 * in between, so the opt-in never overwrites it.
 */
export function readTelemetrySharingChoiceRevision(): number {
  return telemetrySharingChoiceRevision;
}

export type SerializedAfterPreferenceOutboxResult<Result> =
  | { readonly status: 'ran'; readonly result: Result }
  | { readonly status: 'pending-outbox' };

/**
 * Serializes a direct daemon preference mutation (such as
 * `core.config.telemetrySharing.enable`) behind every earlier main-process
 * preference save and drains main's preference outbox before running
 * `operation` (CAN-9905).
 *
 * If any earlier queued outbox save remains held (or the outbox cannot be
 * inspected), returns `{ status: 'pending-outbox' }` without running
 * `operation` so the direct daemon write can never overtake an earlier save.
 */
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

/**
 * The preferences as saved, before the runtime view replaces what cannot run
 * right now (a local default model while Ollama is stopped becomes the hosted
 * default there). For main code that must know what the person chose; it
 * writes nothing.
 */
export async function readPersistedPreferencesFile(): Promise<PreferencesData> {
  await clientLocalPreferences.ready();
  return withClientLocal(await domainPreferences.read('persisted'));
}

/**
 * Whether this data directory already contains durable preferences state.
 *
 * Startup migrations use this before reading normalized defaults so a truly
 * new install (no primary or last-good file) stays distinguishable from an
 * existing user whose older file simply lacks a newly introduced field.
 */
export async function hasPersistedPreferencesFile(): Promise<boolean> {
  return domainPreferences.hasPersistedState();
}

/**
 * Reads the current `preferences.json` generation and enablement-chain state
 * after waiting for queued preference writes (CAN-8244 phase 01h3).
 */
export async function readPreferencesEnablementSnapshot(): Promise<PreferencesEnablementSnapshot> {
  await domainPreferences.idle();
  return preferencesRepository.readEnablementSnapshot();
}

/**
 * Updates `disabledPipelineIds` for `definitionId` only when the enablement
 * chain from `expected` is unbroken, checked inside the serialized commit
 * that writes it: the in-process repository hands the updater that commit's
 * generation and chain; the daemon-owned port sends `expected` for the
 * daemon to check in its own commit (CAN-8422). Either way a Disable that
 * another writer commits after the pre-check below is never undone.
 */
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
          // Without the commit's context (the daemon-owned port), the
          // precondition sent with the save is what guards it; this pre-read
          // only skips a save already known to be refused.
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

/**
 * Resolve `localMemoryEnabled` for launch paths that gate harness-native
 * memory suppression. Missing or unreadable preferences use the application
 * default; an explicitly persisted `false` remains an opt-out.
 */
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

/** Whether Ollama has answered once since launch; set by its registry handlers. */
export function setOllamaDiscoveryProbe(probe: () => boolean): void {
  ollamaDiscoveryAnswered = probe;
}

/** Set once this launch has read the custom Agent models (`agent-models.ts`). */
export function markAgentModelsLoaded(): void {
  agentModelsLoaded = true;
}

function readModelSourceHydration(): ModelSourceHydration {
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

/**
 * The saved model choices the runtime view of `preferences` replaces,
 * computed from the projection it is served with, so the two never disagree.
 * Follows the projection's own invalidation (registry and gateway catalog
 * broadcasts), and a model source answering for the first time.
 */
export function modelFallbacksForRuntime(
  preferences: PreferencesData,
): readonly ModelPreferenceFallback[] {
  const hydration = readModelSourceHydration();
  const signature = Object.values(hydration).join('/');
  // Ollama's startup registers its cached models without a registry
  // broadcast, so a projection from before a source answered is stale.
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

/** The derived list never fails a load; without it the field is absent. */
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

/**
 * The replaced saved model choices `preferences:load` serves, for main's
 * other views of the same preferences (the Orchestrator settings view);
 * undefined when they cannot be listed, or while the preferences are
 * unconfirmed, as the window's own reader treats them.
 */
export async function readServedModelFallbacks(): Promise<
  readonly ModelPreferenceFallback[] | undefined
> {
  const persisted = await readPersistedPreferencesForRenderer();
  if (arePreferencesUnconfirmed()) return undefined;
  return servedModelFallbacks(rendererPreferencesCache ?? persisted)
    .__modelFallbacks;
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
    let preferences = await readPersistedPreferencesFile();
    if (
      domainPreferences.peekLoadError() === null &&
      !domainPreferences.isRecoveryLatched() &&
      preferences.osNotifications.enabled &&
      preferences.osNotificationOfferAnsweredAt === undefined
    ) {
      // The renderer must receive durable suppression for enabled profiles.
      // Re-read inside the existing queue so a concurrent answer or Settings
      // change wins. The normalizer itself remains free of writes and clocks.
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
          osNotificationOfferAnsweredAt: notificationOfferMigrationTimestamp(),
        };
      });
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

/**
 * Main has no write path for a key core-daemon owns (CAN-9909: `cursorEnabled`
 * is written only by the daemon's Cursor connection). A patch that carries
 * the stored value unchanged is not a change; any other refuses the save
 * before anything is sent or written.
 */
function assertNoDaemonOwnedPreferenceChange(
  patch: object,
  latest: object,
): void {
  for (const key of CONFIG_DOCUMENT_DAEMON_OWNED_KEYS) {
    if (
      Object.prototype.hasOwnProperty.call(patch, key) &&
      (Reflect.get(patch, key) === true) !== (Reflect.get(latest, key) === true)
    )
      throw new Error(
        `${key} is written only by the background service and can't be saved here.`,
      );
  }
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

/**
 * One save, split by document (CAN-4472): the domain part commits first, then
 * the client-local part, so a domain refusal (a latch, a corrupt record)
 * refuses the whole save with no client-local change, as before the split.
 * `previous` and `next` are distinct merged values; `onCommitted` sees the
 * merged commit once, in commit order, for every non-null patch, except a
 * client-only save the port answered `unread`: its domain part stands in for
 * a domain document no read has proven, and the result says so with
 * `domainUnread` (`arePreferencesUnconfirmed()` may already be false by
 * then). `route` defaults to `internal`; only a caller-supplied patch passes
 * `caller`. The updater may run more than once (see `DomainPreferencesPort`).
 */
export async function updatePreferencesFileWithPrevious(
  updater: PreferencesUpdater,
  onCommitted?: PreferencesCommitObserver,
  options: DomainPreferencesUpdateOptions = { route: 'internal' },
): Promise<{
  previous: PreferencesData;
  next: PreferencesData;
  domainUnread?: true;
}> {
  // Queued synchronously, as the engine queues its saves: from here quit's
  // flush waits for this save, seed included.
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
        // cursorEnabled (CAN-9909): a change refuses the save before anything
        // is sent; opencodeEnabled is dropped from it.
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
        // A purely client-local save leaves preferences.json untouched; an
        // empty patch still saves it, as `stampGeneration` relies on. The
        // port gets the whole patch: it drops client-local keys itself.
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
    // A port refuses every save while latched, except a remote port's
    // client-only save on a domain document no read has proven: that answers
    // a stand-in (see `PreferencesPort`), which no observer or cache may take
    // as the stored preferences. Judged by this save's own
    // answer: a read landing during the client write ends the latch.
    if (change.unread === true) return { ...result, domainUnread: true };
    if (patched) {
      rendererPreferencesCache = result.next;
      onCommitted?.(result.next);
    }
    return result;
  });
}

/**
 * Another client's committed revision (CAN-5722, slice F): its domain stages
 * in order with this process's writes, then its host effects, once per
 * revision. The daemon-backed port (E2) feeds it; nothing in process does.
 */
export async function applyForeignPreferenceCommit(
  commit: ForeignPreferenceCommit,
): Promise<void> {
  if (!claimPreferenceRevision(commit.revision)) return;
  const change = await enqueueCompositeWrite(async () => {
    await clientLocalPreferences.ready();
    const current = currentForeignCommit(commit);
    // What an own save's pre-commit and durability hooks apply, once durable.
    if (
      JSON.stringify(current.previous.copilotVaultSelection) !==
      JSON.stringify(current.next.copilotVaultSelection)
    )
      notifyCopilotSelectionAuthority({
        kind: 'changing',
        selection: current.next.copilotVaultSelection,
      });
    if (approvalChange(current).authorityChanged)
      markGlobalApprovalRulesChanged();
    // A queued widening must not apply before it drains (T31), and never while
    // an uncertain daemon approval mutation is still unsettled. Nor does a
    // document read before a rule commit this process made (CAN-9909): it
    // can hold an allow that commit revoked, whose re-read failed.
    const confirms = commit.confirmsAuthority?.();
    // A proven post-commit read also completes a failed adoption. Never
    // release a write whose outcome the daemon has not acknowledged.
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

/**
 * A foreign commit as of when it applies. It may have waited behind this
 * process's saves, so its captured `next` can predate them: `next` is what
 * is served now, and `previous` differs from it only in the commit's keys,
 * so nothing a newer save set is reverted.
 */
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

/**
 * Waits for queued saves and the last-good refreshes they started, again for
 * saves queued meanwhile. Bounded, so a steady writer cannot hold quit open.
 */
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
/**
 * Bumped when the store is reset: a retry armed, or a re-read already
 * started, before the reset never confirms authority after it.
 */
let adoptRetryEpoch = 0;

/**
 * Confirms approval authority after a re-read in a held slot, unless an
 * uncertain write is unsettled or saves queued over the read are served:
 * a queued widening (Ask -> Full Access) applies only once the daemon
 * commits it and the drain confirms (CAN-9909).
 */
export function confirmAuthorityAfterAdopt(adopted: boolean): void {
  if (adopted && !hasUnsettledDaemonPreferencesWrite())
    markPreferencesAuthorityConfirmed();
}

/**
 * After a rule write the daemon committed but main could not re-read, its
 * approval authority stays unconfirmed: a global allow applies only if the
 * snapshot from before the write holds it too (CAN-9909). The next committed
 * event, rule write or settled write confirms it, as does this re-read,
 * retried with backoff (1 s doubling to 30 s, 8 tries). After the eighth
 * failure it stays unconfirmed until one of those: fail closed. The re-read
 * commits nothing, so it never moves the read floor.
 */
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
    // Settled only once the daemon's document is adopted: authority is never
    // confirmed over a cached copy the write replaced. Otherwise it stays
    // latched and unconfirmed until a re-read succeeds.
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

/**
 * Serializes a daemon-routed preferences write (such as global approval rules)
 * across BOTH `compositeWriteQueue` AND `domainPreferences`'s internal write
 * queue (which also serializes background `stampGeneration` and recovery
 * writes), waiting for any in-flight last-good refreshes and settling any
 * prior uncertain daemon preferences mutations before running, and
 * invalidating the renderer preferences cache before releasing the queues.
 */
export function runSerializedWithPreferencesWrites<T>(
  operation: (helpers: {
    readAuthorityDirect: (options?: {
      includeServed?: boolean;
    }) => Promise<PreferencesAuthorityRead>;
    /**
     * After a write the operation committed on the daemon, adopts the stored
     * document before the slot releases, so no read serves the replaced copy
     * (for example a removed global allow rule). True unless saves queued
     * over it are served (`confirmAuthorityAfterAdopt`); in process, true.
     */
    adoptCommittedDirect: (options?: {
      readOnly?: boolean;
    }) => Promise<boolean>;
  }) => Promise<T>,
): Promise<T> {
  return enqueueCompositeWrite(async () => {
    // Before the slot: seeding client-local values reads the document, and
    // that read waits for every write queued ahead of it, this slot included.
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

/**
 * One save of the stored preferences, unless a save already landed under the
 * record. For a profile without a record, that save writes it and retires the
 * legacy last-good as a starting point. Queued like any save; rechecked inside
 * the queue, so a user save that got there first ends it. A latched recovery
 * refuses it until restart. `isStopped` is checked with no await before the
 * save is queued; a queued save completes like any save.
 */
export async function stampPreferencesGeneration(
  isStopped: () => boolean = (): boolean => false,
): Promise<PreferencesGenerationStamp> {
  return domainPreferences.stampGeneration(isStopped);
}

/** Waits before each attempt; the last delay repeats. */
const PREFERENCES_GENERATION_STAMP_DELAYS_MS = [
  30_000, 30_000, 60_000, 120_000, 300_000,
] as const;

type StampWait = (delayMs: number) => Promise<boolean>;

let preferencesGenerationStamp: {
  run: Promise<PreferencesGenerationStamp>;
  stop: () => void;
} | null = null;

/**
 * Starts the background save that records the generation (Mike, 2026-10-31:
 * the save must be guaranteed). Off the startup path: it waits first, then
 * retries until a save lands under the record. Each launch starts it again,
 * so a quit only defers it. `wait` resolves false once stopped; tests
 * replace it.
 */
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

/**
 * Quit stops future attempts. An attempt already queued completes, and quit's
 * flush waits for it, as for any save.
 */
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

/**
 * Read the pending preferences load/recovery error WITHOUT consuming it.
 *
 * `readPreferencesFile()` silently falls back to defaults (or to a recovered
 * last-known-good file) when the real preferences file is unreadable, corrupt,
 * or on an unsupported version — callers cannot otherwise tell a genuine
 * "user has no such preference" from "we never managed to read their file".
 * Startup migrations use this to avoid acting on, and permanently marking
 * themselves against, preferences that were never actually observed.
 *
 * Non-clearing on purpose: the app shell acknowledges the error only after it
 * has surfaced the recovery notification to the user.
 */
export function peekPreferencesLoadError(): PreferencesLoadErrorDetails | null {
  return domainPreferences.peekLoadError();
}

/**
 * Whether a failed recovery is latched, so reads serve defaults or a
 * last-good copy that may predate the latest save. Either way they are not
 * proven to be the member's current choices: callers that gate data leaving
 * the device must not treat them as consent. The latch refuses saves and
 * outlives `acknowledgePreferencesLoadError`, so this holds until restart.
 */
export function arePreferencesUnconfirmed(): boolean {
  return domainPreferences.isRecoveryLatched();
}

/**
 * Whether Electron main holds queued preference saves in its outbox that have
 * not yet drained to the daemon. Always `false` while main owns preferences.
 */
export function hasPendingPreferenceOutbox(): Promise<boolean> {
  return domainPreferences.hasPendingOverlay();
}

/** Whether the active preferences port is backed by the daemon document. */
export function isPreferencesDaemonOwned(): boolean {
  return domainPreferences.isDaemonOwned();
}

/** Clear a recovery error after the app shell has surfaced it to the user. */
export function acknowledgePreferencesLoadError(): void {
  domainPreferences.acknowledgeLoadError();
}

export function resetPreferencesLoadErrorForTests(): void {
  stopPreferencesGenerationStamp();
  // A retry another test armed must not confirm this one's authority.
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

/**
 * Whether the preference outbox currently produces a pending local override for
 * `groupChildBranchesWithBase`, evaluated through the outbox owner's parser,
 * replay rules, and loaded state without writing or quarantining (CAN-9905).
 */
export async function hasPendingGroupChildBranchesPreferenceOverrideReadOnly(
  signal?: AbortSignal,
): Promise<boolean> {
  const { base, projected } = await projectDomainPreferencesReadOnly(signal);
  return (
    base.groupChildBranchesWithBase !== projected.groupChildBranchesWithBase
  );
}

/**
 * Strictly read-only `groupChildBranchesWithBase` projection for sidebar group
 * listing (CAN-9905): projects `preferences.json` / `last-good` plus any active
 * outbox overlay via the outbox owner without initializing
 * `client-preferences.json` or running preference recovery writes.
 */
export async function readGroupChildBranchesWithBaseReadOnly(
  signal?: AbortSignal,
): Promise<boolean> {
  const { projected } = await projectDomainPreferencesReadOnly(signal);
  return projected.groupChildBranchesWithBase;
}

/**
 * Stat the preferences file for spawn-time cache identity checks (CAN-6897),
 * keeping the path resolver inside `preferences-store`.
 */
export function statPreferencesFile(): Promise<unknown> {
  return stat(getPreferencesFilePath(), { bigint: true });
}
