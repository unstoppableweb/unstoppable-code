import { createHash, randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import * as path from 'node:path';
import { parsePipelineText } from '@canopy/pipeline-interop/parse-pipeline';
import { isSafeCapabilityRelativePath } from '@canopy/protocol/capability-files';
import {
  normalizeWorkflowProvenanceEvent,
  type WorkflowProvenanceEvent,
} from '@canopy/protocol/pipelines';
import type { PipelineAssetInstallPlan } from './assets';
import type {
  PipelineDefinitionStore,
  StoredPipelineWriteResult,
} from './definitions-store';

type MaybePromise<T> = T | Promise<T>;

export interface PipelineInstallJournalRecord {
  readonly pipelineContentHash: string;
  readonly distributionMode?: 'package' | 'definition_only';
  readonly packageDigest?: string;
  readonly originExternalId?: string;
  readonly localContentHash?: string;
}

interface PipelineInstallOwner {
  readonly kind: 'pipeline';
  readonly localPipelineId: string;
}

export class PipelineInstallCleanupPendingError extends Error {
  constructor() {
    super('The workflow was installed. Restart the app to finish the install.');
    this.name = 'PipelineInstallCleanupPendingError';
  }
}

export type PipelineInstallJournalHostPort =
  | 'install_records'
  | 'install_receipts'
  | 'shared_item_ledger'
  | 'agent_markers'
  | 'commit_receipt';

export interface UnresolvedCommittedImportReceipt {
  readonly intentId: string;
  readonly commitReceiptCiphertext: string;
  readonly definitionIds: readonly string[];
  readonly remoteId?: string;
}

interface CommittedPipelineSubscription {
  readonly localId: string;
  readonly remoteId: string;
  readonly sourceKind: 'shared' | 'public';
  readonly contentHash: string | null;
  readonly observedLedgerVersion?: string | null;
}

export interface CommittedMarkerClear {
  readonly definitionId: string;
  readonly revision: number;
  readonly event?: WorkflowProvenanceEvent;
}

export class PipelineInstallJournalLeftForHostError extends Error {
  readonly reason = 'needs_host_port';
  readonly port: PipelineInstallJournalHostPort;

  constructor(port: PipelineInstallJournalHostPort) {
    super(
      `An install record needs the ${port} store, so it is left for a host that has it`,
    );
    this.name = 'PipelineInstallJournalLeftForHostError';
    this.port = port;
  }
}

export interface PipelineInstallJournalEnvironment<
  TReceipt,
  TRecord extends PipelineInstallJournalRecord,
> {
  readonly getPipelineInstallIntentsDir: () => string;
  readonly getDataDir: () => string;
  readonly getPipelineAssetsDir: (definitionId: string) => string;
  readonly getPipelineAssetsManifestPath: (definitionId: string) => string;
  readonly assertWritable: () => void | Promise<void>;
  readonly createDirectoryDurably: (
    directoryPath: string,
    options: { readonly dataRoot: string },
  ) => Promise<void>;
  readonly syncDirectory: (directoryPath: string) => Promise<void>;
  readonly writeFileAtomically: (
    targetPath: string,
    data: string | Uint8Array,
    options: { readonly mode?: number; readonly durable: true },
  ) => Promise<void>;
  readonly writeStoreFileDurably: (
    targetPath: string,
    data: string,
    options: { readonly encoding: 'utf8'; readonly mode: number },
  ) => Promise<void>;
  readonly definitions: Pick<
    PipelineDefinitionStore,
    'inspectStoredPipelineDocument'
  > & {
    readonly removeUnlistedStoredPipelineDocument: (
      id: string,
      expectedSha256: string,
      undoKey?: string,
    ) => MaybePromise<
      ReturnType<
        PipelineDefinitionStore['removeUnlistedStoredPipelineDocument']
      >
    >;
    readonly removeStoredPipeline: (
      id: string,
      options?: { readonly expectedRevision?: number | null },
      undoKey?: string,
    ) => MaybePromise<
      ReturnType<PipelineDefinitionStore['removeStoredPipeline']>
    >;
    readonly writeStoredPipeline: (
      input: Parameters<PipelineDefinitionStore['writeStoredPipeline']>[0],
      options?: Parameters<PipelineDefinitionStore['writeStoredPipeline']>[1],
      undoKey?: string,
    ) => MaybePromise<StoredPipelineWriteResult<{ readonly revision: number }>>;
  };
  readonly pipelineService: {
    readonly getPipeline: PipelineDefinitionStore['getStoredPipeline'];
    readonly getPipelineText: PipelineDefinitionStore['getStoredPipelineText'];
  };
  readonly deleteUserPipelineLocalMetadata: (definitionId: string) => void;
  readonly clearInstalledPipelineMarker?: (
    marker: CommittedMarkerClear,
  ) => void;
  readonly recordCommittedSubscription?: (
    subscription: CommittedPipelineSubscription,
    recovery: 'live' | 'replay',
  ) => Promise<void>;
  readonly finalizeCommittedImportReceipt?: (
    commitReceiptCiphertext: string,
    context: {
      readonly intentId: string;
      readonly recovery: 'live' | 'replay';
      readonly skipReplayReceiptPublication?: boolean;
    },
  ) => Promise<void>;
  readonly installRecords?: {
    readonly find: (owner: PipelineInstallOwner) => Promise<TRecord | null>;
    readonly restore: (
      owner: PipelineInstallOwner,
      expected: TRecord | null,
      replacement: TRecord | null,
    ) => Promise<boolean>;
  };
  readonly installReceipts?: (accountId: string) => {
    readonly rollbackInstall: (
      receipt: TReceipt,
      previous: TReceipt | undefined,
    ) => Promise<void>;
  };
  readonly isInstallReceipt: (value: unknown) => value is TReceipt;
  readonly recordSharedItemLocalUninstall?: (item: {
    readonly kind: 'pipeline';
    readonly localId: string;
  }) => void;
  readonly removePath: (
    target: string,
    options?: { readonly recursive?: boolean; readonly force?: boolean },
  ) => Promise<void>;
  readonly removeEmptyFolder: (folder: string) => Promise<void>;
  readonly renamePath: (source: string, destination: string) => Promise<void>;
  readonly makeFolder: (
    folder: string,
    options: { readonly recursive: true; readonly mode: number },
  ) => Promise<unknown>;
  readonly pruneDamagedCopies: (names: {
    readonly directory: string;
    readonly prefix: RegExp;
  }) => Promise<unknown>;
  readonly noteDefinitionRemoved: (
    definitionId: string,
    removal: 'undone',
  ) => void;
  readonly definitionRemoval: (
    definitionId: string,
  ) => 'undone' | 'deleted' | undefined;
  readonly warn: (message: string, context?: unknown) => void;
  readonly setTimeout: (run: () => void, waitMs: number) => NodeJS.Timeout;
  readonly clearTimeout: (timer: NodeJS.Timeout) => void;
}

function hashPipelinePackageYaml(rawPipeline: string): string {
  return createHash('sha256').update(rawPipeline).digest('hex');
}

export const PIPELINE_INSTALL_INTENTS_DIR_NAME = 'pipeline-install-intents';
const INTENT_VERSION = 7;
const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
export const INTENT_FILE = /^[0-9a-f-]{36}\.json$/;
const INTENT_ID = /^[0-9a-f-]{36}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const UNREADABLE_INTENT_PREFIX = /[0-9a-f-]{36}\.json\.unreadable-/;
const UNREADABLE_SNAPSHOTS = /^([0-9a-f-]{36})(\.unreadable-\d+)$/;
const UNOPENABLE_SUFFIX = '.unopenable';
const UNOPENABLE_INTENT = /^([0-9a-f-]{36})\.json\.unopenable$/;

export type PipelineInstallIntentSource =
  | 'shared'
  | 'curated'
  | 'package_share'
  | 'automation';

interface ReplacedDefinition {
  text: string;
  name: string;
  description: string;
  icon: string;
}

type PreviousAssetFile =
  | { kind: 'file'; sha256: string; mode: number }
  | { kind: 'symlink'; target: string };

interface IntentAssetFile {
  path: string;
  next: string;
  previous: PreviousAssetFile | null;
}

interface IntentAssets {
  files: IntentAssetFile[];
  createdDirectories: string[];
  manifest: { previous: string | null; next: string };
  staging?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReceiptPublicationDeferred(error: unknown): boolean {
  return isRecord(error) && error.reason === 'replay_unavailable';
}

function isReceiptUnopenable(error: unknown): boolean {
  return isRecord(error) && error.reason === 'receipt_unopenable';
}

const CAUSE_MESSAGE_LIMIT = 200;
const OPAQUE_VALUE = /[A-Za-z0-9+=_-]{32,}/g;

function describeCause(error: unknown): {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
} {
  const cause = isRecord(error) ? error.cause : undefined;
  if (!isRecord(cause) || typeof cause.message !== 'string')
    return { name: 'unknown', message: 'No cause was recorded.' };
  return {
    name: typeof cause.name === 'string' ? cause.name : 'Error',
    message: cause.message
      .replace(OPAQUE_VALUE, '[redacted]')
      .slice(0, CAUSE_MESSAGE_LIMIT),
    ...(typeof cause.code === 'string' && { code: cause.code }),
  };
}

function isAssetRelativePath(value: unknown): value is string {
  return value === '.' || isSafeCapabilityRelativePath(value);
}

function parsePreviousAssetFile(
  value: unknown,
): PreviousAssetFile | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  if (
    value.kind === 'file' &&
    typeof value.sha256 === 'string' &&
    SHA256.test(value.sha256) &&
    typeof value.mode === 'number' &&
    Number.isInteger(value.mode)
  )
    return { kind: 'file', sha256: value.sha256, mode: value.mode };
  if (value.kind === 'symlink' && typeof value.target === 'string')
    return { kind: 'symlink', target: value.target };
  return undefined;
}

function parseIntentAssets(value: unknown): IntentAssets | null {
  if (
    !isRecord(value) ||
    !Array.isArray(value.files) ||
    !Array.isArray(value.createdDirectories) ||
    !isRecord(value.manifest) ||
    (value.manifest.previous !== null &&
      typeof value.manifest.previous !== 'string') ||
    typeof value.manifest.next !== 'string'
  )
    return null;
  const files: IntentAssetFile[] = [];
  for (const file of value.files) {
    if (
      !isRecord(file) ||
      !isSafeCapabilityRelativePath(file.path) ||
      typeof file.next !== 'string'
    )
      return null;
    const previous = parsePreviousAssetFile(file.previous);
    if (previous === undefined) return null;
    files.push({ path: file.path, next: file.next, previous });
  }
  const createdDirectories: string[] = [];
  for (const folder of value.createdDirectories) {
    if (!isAssetRelativePath(folder)) return null;
    createdDirectories.push(folder);
  }
  const assets: IntentAssets = {
    files,
    createdDirectories,
    manifest: { previous: value.manifest.previous, next: value.manifest.next },
  };
  if (value.staging !== undefined) {
    if (
      typeof value.staging !== 'string' ||
      !INSTALL_STAGING.test(value.staging)
    )
      return null;
    assets.staging = value.staging;
  }
  return assets;
}

const STORED_PIPELINE_ID = /^[A-Za-z0-9_-]+$/;

function sha256Of(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

type FolderChain = 'real' | 'missing' | 'refused';

type RollbackLeftReason =
  | 'link_restore_retired'
  | 'asset_path_link'
  | 'staging_cleanup_failed';

const ROLLBACK_LEFT_MESSAGES: Record<RollbackLeftReason, string> = {
  link_restore_retired:
    '[pipeline-install] Left an installed file where a link used to be',
  asset_path_link:
    '[pipeline-install] Left a supporting file whose folder is a link or not a folder',
  staging_cleanup_failed:
    '[pipeline-install] Could not remove an install staging folder',
};

type AssetFileState =
  | { kind: 'absent' }
  | { kind: 'file'; sha256: string; mode: number; bytes: Buffer }
  | { kind: 'symlink'; target: string }
  | { kind: 'other' };

async function readAssetFile(file: string): Promise<AssetFileState> {
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(file);
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return { kind: 'absent' };
    throw error;
  }
  if (stats.isSymbolicLink())
    return { kind: 'symlink', target: await readlink(file) };
  if (!stats.isFile()) return { kind: 'other' };
  const bytes = await readFile(file);
  return {
    kind: 'file',
    sha256: sha256Of(bytes),
    mode: stats.mode & 0o777,
    bytes,
  };
}

function holdsPrevious(
  current: AssetFileState,
  previous: PreviousAssetFile | null,
): boolean {
  if (previous === null) return current.kind === 'absent';
  if (previous.kind === 'file')
    return current.kind === 'file' && current.sha256 === previous.sha256;
  return current.kind === 'symlink' && current.target === previous.target;
}

const INSTALL_TEMPORARY = /^(.+)\.[0-9a-f-]{36}\.tmp$/;
const DURABLE_INSTALL_TEMPORARY = /^\.(.+)\.[0-9]+\.[0-9a-f-]{36}\.tmp$/;

const INSTALL_STAGING =
  /^\.install-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type DefinitionState =
  | { kind: 'absent' }
  | { kind: 'stored'; hash: string; revision: number }
  | { kind: 'unlisted'; hash: string };

export type PipelineDefinitionRecovery =
  | 'ready'
  | 'restoring'
  | 'installing'
  | 'unconfirmed'
  | 'removed';

type SettledRecovery = 'ready' | 'unconfirmed' | 'removed';

type LiveInstallEnd = 'finished' | 'undone' | 'unconfirmed';

type SettleRecovery = (
  outcome: 'ready' | 'unconfirmed',
  removed: ReadonlySet<string>,
) => void;

export const RUN_START_RECOVERY_WAIT_MS = 60_000;

const RUN_START_RECOVERY_WAIT_TEST_OVERRIDE = Symbol.for(
  'canopy.test.runStartRecoveryWaitMs',
);

function runningUnderJest(): boolean {
  return process.env.JEST_WORKER_ID !== undefined;
}

function runStartRecoveryWaitOverride(): number | undefined {
  const stored: unknown = Reflect.get(
    globalThis,
    RUN_START_RECOVERY_WAIT_TEST_OVERRIDE,
  );
  return typeof stored === 'number' ? stored : undefined;
}

export function setRunStartRecoveryWaitForTests(
  waitMs: number | undefined,
): number | undefined {
  if (!runningUnderJest())
    throw new Error('setRunStartRecoveryWaitForTests is test-only');
  if (waitMs !== undefined && (!Number.isInteger(waitMs) || waitMs <= 0))
    throw new Error(`Invalid run start recovery wait: ${waitMs}`);
  const previous = runStartRecoveryWaitOverride();
  if (waitMs === undefined)
    Reflect.deleteProperty(globalThis, RUN_START_RECOVERY_WAIT_TEST_OVERRIDE);
  else Reflect.set(globalThis, RUN_START_RECOVERY_WAIT_TEST_OVERRIDE, waitMs);
  return previous;
}

export function runStartRecoveryWaitMs(): number {
  if (!runningUnderJest()) return RUN_START_RECOVERY_WAIT_MS;
  return runStartRecoveryWaitOverride() ?? RUN_START_RECOVERY_WAIT_MS;
}

export const LIVE_INSTALL_WAIT_MS = 300_000;

export const PIPELINE_DEFINITION_RESTORING_MESSAGE =
  "An update to this workflow didn't finish and is still being undone. Try again in a moment.";
export const PIPELINE_DEFINITION_UNCONFIRMED_MESSAGE =
  "An update to this workflow didn't finish and couldn't be undone. Restart the app to try again.";
export const PIPELINE_DEFINITION_REMOVED_MESSAGE = 'Workflow not found.';
export const PIPELINE_DEFINITION_INSTALLING_MESSAGE =
  "Couldn't start this workflow because it's still being installed. Try again once the install finishes.";

export interface PipelineDefinitionRecoveryRefusal {
  error: string;
  errorCode:
    | 'pipeline_definition_restoring'
    | 'pipeline_definition_installing'
    | 'pipeline_definition_unconfirmed'
    | 'pipeline_definition_removed';
}

export interface PipelineInstallJournalIntent<
  TReceipt,
  TNextRecord extends PipelineInstallJournalRecord,
> {
  readonly id: string;
  noteDefinition(input: {
    definitionId: string;
    change: 'created' | 'replaced' | 'linked';
    contentHash: string;
    assets?: true;
  }): Promise<void>;
  noteDefinitionWritten(definitionId: string, revision: number): Promise<void>;
  noteAssetFiles(
    definitionId: string,
    plan: PipelineAssetInstallPlan,
  ): Promise<void>;
  noteInstallRecord(
    definitionId: string,
    next: TNextRecord | null,
  ): Promise<void>;
  removeInstallRecord(definitionId: string): Promise<void>;
  noteReceipt(
    definitionId: string,
    effect: {
      accountId: string;
      receipt: TReceipt;
      previous: TReceipt | undefined;
    },
  ): Promise<void>;
  finish(
    markerClears?: readonly CommittedMarkerClear[],
    subscription?: CommittedPipelineSubscription,
    commitReceiptCiphertext?: string,
    options?: { readonly deferCommitReceiptFinalization?: boolean },
  ): Promise<void>;
  rollBack(onRestored?: (revision: number) => void): Promise<void>;
}

export interface PipelineInstallJournal<
  TReceipt,
  TNextRecord extends PipelineInstallJournalRecord,
> {
  readonly recoverInterruptedPipelineInstalls: (options?: {
    onListed?: () => void;
  }) => Promise<void>;
  readonly isPipelineDefinitionClaimed: (definitionId: string) => boolean;
  readonly openInstallDefinitionIds: () => Promise<ReadonlySet<string> | null>;
  readonly whenPipelineInstallsRecovered: () => Promise<void>;
  readonly whenPipelineDefinitionRecovered: (
    definitionId: string,
    waitMs?: number,
  ) => Promise<PipelineDefinitionRecovery>;
  readonly pipelineDefinitionRecoveryRefusal: (
    definitionId: string,
  ) => Promise<PipelineDefinitionRecoveryRefusal | null>;
  readonly beginPipelineInstallIntent: (
    source: PipelineInstallIntentSource,
  ) => Promise<PipelineInstallJournalIntent<TReceipt, TNextRecord>>;
  readonly listUnresolvedCommittedReceipts: () => readonly UnresolvedCommittedImportReceipt[];
  readonly resumeCommittedImportIntent: (intentId: string) => Promise<void>;
  readonly settleLiveCommittedImportIntent: (intentId: string) => Promise<void>;
}

export function createPipelineInstallJournal<
  TReceipt,
  TRecord extends PipelineInstallJournalRecord,
  TNextRecord extends PipelineInstallJournalRecord,
>(
  environment: PipelineInstallJournalEnvironment<TReceipt, TRecord>,
): PipelineInstallJournal<TReceipt, TNextRecord> {
  type InstallReceipt = TReceipt;
  type CapabilityPackageInstallRecordV1 = TRecord;
  type PipelinePackageInstallRecordV1 = TNextRecord;
  type PipelineInstallIntent = PipelineInstallJournalIntent<
    TReceipt,
    TNextRecord
  >;
  type Environment = PipelineInstallJournalEnvironment<TReceipt, TRecord>;
  type InstallRecords = NonNullable<Environment['installRecords']>;
  const {
    getPipelineInstallIntentsDir,
    getDataDir,
    getPipelineAssetsDir,
    getPipelineAssetsManifestPath,
    assertWritable,
    createDirectoryDurably,
    syncDirectory,
    writeFileAtomically,
    writeStoreFileDurably,
    definitions: {
      inspectStoredPipelineDocument,
      removeUnlistedStoredPipelineDocument,
      removeStoredPipeline,
      writeStoredPipeline,
    },
    pipelineService: localPipelineService,
    deleteUserPipelineLocalMetadata,
    isInstallReceipt,
    noteDefinitionRemoved,
    definitionRemoval,
    warn: logMainProcessWarn,
    setTimeout,
    clearTimeout,
    removePath: rm,
    removeEmptyFolder: rmdir,
    renamePath: rename,
    makeFolder: mkdir,
    pruneDamagedCopies,
  } = environment;
  const lacking = (port: PipelineInstallJournalHostPort) => (): never => {
    throw new PipelineInstallJournalLeftForHostError(port);
  };
  const installRecords = environment.installRecords;
  const findCapabilityPackageInstallByOwner: InstallRecords['find'] =
    installRecords?.find ?? lacking('install_records');
  const restoreCapabilityPackageInstall: InstallRecords['restore'] =
    installRecords?.restore ?? lacking('install_records');
  const createResourceInstallReceiptsStore: NonNullable<
    Environment['installReceipts']
  > = environment.installReceipts ?? lacking('install_receipts');
  const recordSharedItemLocalUninstall: NonNullable<
    Environment['recordSharedItemLocalUninstall']
  > =
    environment.recordSharedItemLocalUninstall ?? lacking('shared_item_ledger');
  type IntentDefinition = IntentDefinitionOf<
    InstallReceipt,
    CapabilityPackageInstallRecordV1
  >;
  type IntentFile = IntentFileOf<
    InstallReceipt,
    CapabilityPackageInstallRecordV1
  >;
  const parseIntentFile = (
    text: string,
  ): ParsedIntent<InstallReceipt, CapabilityPackageInstallRecordV1> =>
    parseIntentRecord(text, isInstallReceipt);

  function intentPath(id: string): string {
    return path.join(getPipelineInstallIntentsDir(), `${id}.json`);
  }

  function snapshotsDir(id: string): string {
    return path.join(getPipelineInstallIntentsDir(), id);
  }

  async function writeIntent(intent: IntentFile): Promise<void> {
    await createDirectoryDurably(getPipelineInstallIntentsDir(), {
      dataRoot: getDataDir(),
    });
    const version =
      intent.commitReceiptCiphertext !== undefined
        ? 7
        : intent.markerClears?.some(({ event }) => event !== undefined)
          ? 6
          : intent.subscription
            ? 4
            : intent.markerClears
              ? 3
              : intent.definitions.some(
                    (entry) => entry.writtenRevision !== undefined,
                  )
                ? 5
                : intent.definitions.some((entry) => entry.assetFiles)
                  ? 2
                  : 1;
    await writeStoreFileDurably(
      intentPath(intent.id),
      `${JSON.stringify({ ...intent, version }, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
  }

  async function removeIntent(id: string): Promise<void> {
    await rm(intentPath(id), { force: true });
    try {
      await syncDirectory(getPipelineInstallIntentsDir());
    } catch (error) {
      logMainProcessWarn(
        '[pipeline-install] Removed an install record, but its folder flush failed',
        error,
      );
      return;
    }
    await rm(snapshotsDir(id), { recursive: true, force: true }).catch(
      (error: unknown) => {
        logMainProcessWarn(
          '[pipeline-install] Could not remove the files an install kept',
          error,
        );
      },
    );
  }

  function assetPath(definitionId: string, relativePath: string): string {
    const root = getPipelineAssetsDir(definitionId);
    return relativePath === '.'
      ? root
      : path.join(root, ...relativePath.split('/'));
  }

  async function folderChain(
    definitionId: string,
    folder: string,
  ): Promise<FolderChain> {
    const top = path.dirname(getPipelineAssetsDir(definitionId));
    const relative = path.relative(top, folder);
    if (
      relative === '..' ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      return 'refused';
    let current = top;
    for (const segment of ['', ...relative.split(path.sep).filter(Boolean)]) {
      if (segment) current = path.join(current, segment);
      let stats: Awaited<ReturnType<typeof lstat>>;
      try {
        stats = await lstat(current);
      } catch (error) {
        if (isRecord(error) && error.code === 'ENOENT') return 'missing';
        throw error;
      }
      if (stats.isSymbolicLink() || !stats.isDirectory()) return 'refused';
    }
    return 'real';
  }

  function logRollbackLeft(
    reason: RollbackLeftReason,
    details: { definitionId: string; error?: unknown },
  ): void {
    logMainProcessWarn(ROLLBACK_LEFT_MESSAGES[reason], { reason, ...details });
  }

  async function mayChange(
    definitionId: string,
    folder: string,
  ): Promise<boolean> {
    const chain = await folderChain(definitionId, folder);
    if (chain === 'refused')
      logRollbackLeft('asset_path_link', { definitionId });
    return chain === 'real';
  }

  async function restoreAssetFile(
    intentId: string,
    definitionId: string,
    target: string,
    previous: PreviousAssetFile | null,
  ): Promise<void> {
    if (previous === null) {
      await rm(target, { force: true });
      return;
    }
    if (previous.kind === 'file') {
      const bytes = await readFile(
        path.join(snapshotsDir(intentId), previous.sha256),
      );
      if (sha256Of(bytes) !== previous.sha256)
        throw new Error(`The kept copy of ${target} does not match its hash`);
      await writeFileAtomically(target, bytes, {
        mode: previous.mode,
        durable: true,
      });
      return;
    }
    logRollbackLeft('link_restore_retired', { definitionId });
  }

  async function removeInstallTemporaries(
    definitionId: string,
    targets: readonly string[],
  ): Promise<void> {
    const names = new Map<string, Set<string>>();
    for (const target of targets) {
      const folder = path.dirname(target);
      const inFolder = names.get(folder) ?? new Set<string>();
      inFolder.add(path.basename(target));
      names.set(folder, inFolder);
    }
    for (const [folder, inFolder] of names) {
      if (!(await mayChange(definitionId, folder))) continue;
      let entries: string[];
      try {
        entries = await readdir(folder);
      } catch (error) {
        if (isRecord(error) && error.code === 'ENOENT') continue;
        throw error;
      }
      for (const entry of entries) {
        const name = INSTALL_TEMPORARY.exec(entry)?.[1];
        const durableName = DURABLE_INSTALL_TEMPORARY.exec(entry)?.[1];
        if (
          (name !== undefined && inFolder.has(name)) ||
          (durableName !== undefined && inFolder.has(durableName))
        )
          await rm(path.join(folder, entry), { force: true });
      }
    }
  }

  async function removeInstallStaging(
    definitionId: string,
    files: readonly string[],
    staging: string,
  ): Promise<void> {
    const folders = new Set(files.map((file) => path.dirname(file)));
    for (const folder of folders) {
      try {
        if (!(await mayChange(definitionId, folder))) continue;
        const target = path.join(folder, staging);
        let stats: Awaited<ReturnType<typeof lstat>>;
        try {
          stats = await lstat(target);
        } catch (error) {
          if (isRecord(error) && error.code === 'ENOENT') continue;
          throw error;
        }
        if (stats.isSymbolicLink() || !stats.isDirectory()) continue;
        await rm(target, { recursive: true, force: true });
        await syncDirectory(folder);
      } catch (error) {
        logRollbackLeft('staging_cleanup_failed', { definitionId, error });
      }
    }
  }

  async function flushFolder(
    definitionId: string,
    folder: string,
  ): Promise<void> {
    if ((await folderChain(definitionId, folder)) === 'real')
      await syncDirectory(folder);
  }

  async function removeEmptyFolder(
    definitionId: string,
    folder: string,
  ): Promise<void> {
    if (!(await mayChange(definitionId, folder))) return;
    try {
      await rmdir(folder);
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined;
      if (
        code === 'ENOENT' ||
        code === 'ENOTEMPTY' ||
        code === 'EEXIST' ||
        code === 'ENOTDIR'
      )
        return;
      throw error;
    }
  }

  async function undoAssetFiles(
    intentId: string,
    definition: IntentDefinition,
  ): Promise<void> {
    const assets = definition.assetFiles;
    if (!assets) return;
    const id = definition.definitionId;
    if (assets.staging !== undefined)
      await removeInstallStaging(
        id,
        assets.files.map((file) => assetPath(id, file.path)),
        assets.staging,
      );
    const manifestPath = getPipelineAssetsManifestPath(id);
    if (!(await mayChange(id, path.dirname(manifestPath)))) return;
    await removeInstallTemporaries(id, [
      ...assets.files.map((file) => assetPath(id, file.path)),
      manifestPath,
    ]);
    for (const file of [...assets.files].reverse()) {
      const target = assetPath(id, file.path);
      if (!(await mayChange(id, path.dirname(target)))) continue;
      const current = await readAssetFile(target);
      if (holdsPrevious(current, file.previous)) {
        if (
          current.kind === 'file' &&
          file.previous?.kind === 'file' &&
          current.sha256 === file.next &&
          current.mode !== file.previous.mode
        )
          await writeFileAtomically(target, current.bytes, {
            mode: file.previous.mode,
            durable: true,
          });
        continue;
      }
      if (current.kind !== 'file' || current.sha256 !== file.next) continue;
      await restoreAssetFile(intentId, id, target, file.previous);
    }
    const manifest = await readAssetFile(manifestPath);
    if (manifest.kind === 'file' && manifest.sha256 === assets.manifest.next) {
      if (assets.manifest.previous === null)
        await rm(manifestPath, { force: true });
      else
        await writeFileAtomically(manifestPath, assets.manifest.previous, {
          durable: true,
        });
    }
    for (const folder of [...assets.createdDirectories].reverse())
      await removeEmptyFolder(id, assetPath(id, folder));
    const folders = new Set<string>([path.dirname(manifestPath)]);
    for (const file of assets.files)
      folders.add(path.dirname(assetPath(id, file.path)));
    for (const folder of assets.createdDirectories)
      folders.add(path.dirname(assetPath(id, folder)));
    for (const folder of folders) await flushFolder(id, folder);
  }

  function readDefinition(definitionId: string): DefinitionState {
    const state = inspectStoredPipelineDocument(definitionId);
    if (state.kind === 'unreadable') throw new Error(state.message);
    if (state.kind === 'absent') return state;
    const hash = hashPipelinePackageYaml(state.rawContent);
    return state.kind === 'stored'
      ? { kind: 'stored', hash, revision: state.revision }
      : { kind: 'unlisted', hash };
  }

  function installRecordIdentity(
    record: CapabilityPackageInstallRecordV1 | PipelinePackageInstallRecordV1,
  ): string {
    return JSON.stringify([
      record.pipelineContentHash,
      record.distributionMode === 'definition_only'
        ? 'definition_only'
        : 'package',
      record.packageDigest ?? null,
      record.originExternalId ?? null,
      'localContentHash' in record ? (record.localContentHash ?? null) : null,
    ]);
  }

  function identityOf(
    record: CapabilityPackageInstallRecordV1 | null,
  ): string | null {
    return record === null ? null : installRecordIdentity(record);
  }

  async function removeCreatedAssets(
    definition: IntentDefinition,
  ): Promise<void> {
    if (!definition.assets) return;
    const id = definition.definitionId;
    const folder = path.dirname(getPipelineAssetsManifestPath(id));
    if (!(await mayChange(id, folder))) return;
    await rm(getPipelineAssetsDir(id), { recursive: true, force: true });
    await rm(getPipelineAssetsManifestPath(id), { force: true });
    await flushFolder(id, folder);
  }

  function undoKey(
    intentId: string,
    step: 'remove' | 'restore' | 'remove-unlisted',
    definitionId: string,
    version: number | string,
  ): string {
    return `install-undo:${intentId}:${step}:${definitionId}:${version}`;
  }

  async function undoDefinition(
    intentId: string,
    definition: IntentDefinition,
  ): Promise<'removed' | 'undone' | 'edited' | 'kept' | number> {
    const id = definition.definitionId;
    if (definition.change === 'linked') return 'undone';
    const state = readDefinition(id);
    const { writtenRevision, restoredRevision } = definition;
    if (restoredRevision !== undefined) {
      return state.kind === 'stored' &&
        state.revision === restoredRevision &&
        definition.previous &&
        state.hash === hashPipelinePackageYaml(definition.previous.text)
        ? 'undone'
        : 'edited';
    }
    if (
      definition.change === 'replaced' &&
      definition.previous &&
      state.kind === 'stored' &&
      state.revision !== writtenRevision &&
      state.hash === hashPipelinePackageYaml(definition.previous.text)
    )
      return 'undone';
    if (
      state.kind === 'stored' &&
      writtenRevision !== undefined &&
      state.revision > writtenRevision
    )
      return 'edited';
    if (definition.change === 'created') {
      if (state.kind === 'absent') {
        deleteUserPipelineLocalMetadata(id);
        await removeCreatedAssets(definition);
        return 'undone';
      }
      if (state.hash !== definition.contentHash) return 'edited';
      if (state.kind === 'unlisted') {
        const removed = await removeUnlistedStoredPipelineDocument(
          id,
          definition.contentHash,
          undoKey(intentId, 'remove-unlisted', id, definition.contentHash),
        );
        if (!removed.ok) throw new Error(removed.message);
        await removeCreatedAssets(definition);
        return 'undone';
      }
      const record = identityOf(
        await findCapabilityPackageInstallByOwner({
          kind: 'pipeline',
          localPipelineId: id,
        }),
      );
      if (
        record !== null &&
        record !== (definition.installRecord?.next ?? null)
      )
        return 'kept';
      const current = inspectStoredPipelineDocument(id);
      if (
        current.kind !== 'stored' ||
        current.revision !== state.revision ||
        hashPipelinePackageYaml(current.rawContent) !== definition.contentHash
      )
        return 'edited';
      const removed = await removeStoredPipeline(
        id,
        { expectedRevision: current.revision },
        undoKey(intentId, 'remove', id, current.revision),
      );
      if (!removed.ok) {
        if (removed.reason === 'revision_conflict') return 'edited';
        throw new Error(removed.message);
      }
      deleteUserPipelineLocalMetadata(id);
      await removeCreatedAssets(definition);
      return 'removed';
    }
    const previous = definition.previous;
    if (!previous) return 'kept';
    if (state.kind !== 'stored') return 'edited';
    if (state.hash !== definition.contentHash) return 'edited';
    const restored = await writeStoredPipeline(
      {
        id,
        name: previous.name,
        description: previous.description,
        icon: previous.icon,
        content: parsePipelineText(previous.text),
        rawContent: previous.text,
      },
      { expectedRevision: state.revision, requireExisting: true },
      undoKey(intentId, 'restore', id, state.revision),
    );
    if (!restored.ok) {
      if (restored.reason === 'revision_conflict') return 'edited';
      throw new Error(restored.message);
    }
    return restored.value.revision;
  }

  async function undoInstallRecord(
    definition: IntentDefinition,
  ): Promise<void> {
    const effect = definition.installRecord;
    if (!effect) return;
    const owner = {
      kind: 'pipeline' as const,
      localPipelineId: definition.definitionId,
    };
    const observed = await findCapabilityPackageInstallByOwner(owner);
    const current = identityOf(observed);
    if (current !== effect.next || current === identityOf(effect.previous))
      return;
    const previous = definition.change === 'created' ? null : effect.previous;
    if (!(await restoreCapabilityPackageInstall(owner, observed, previous)))
      throw new Error('The package install changed during recovery.');
  }

  function lackingPortFor(
    intent: IntentFile,
  ): PipelineInstallJournalHostPort | null {
    for (const definition of intent.definitions) {
      if (definition.receipt && !environment.installReceipts)
        return 'install_receipts';
      if (definition.installRecord && !installRecords) return 'install_records';
      if (definition.change === 'created') {
        if (!environment.recordSharedItemLocalUninstall)
          return 'shared_item_ledger';
        if (!installRecords) return 'install_records';
      }
    }
    return null;
  }

  async function finalizeCommittedIntent(
    id: string,
    markerClears: readonly CommittedMarkerClear[],
    subscription: CommittedPipelineSubscription | undefined,
    commitReceiptCiphertext: string | undefined,
    recovery: 'live' | 'replay',
    options?: {
      readonly keepIntentFile?: boolean;
      readonly skipReplayReceiptPublication?: boolean;
    },
  ): Promise<void> {
    await assertWritable();
    if (markerClears.length > 0) {
      const clearMarker = environment.clearInstalledPipelineMarker;
      if (!clearMarker)
        throw new PipelineInstallJournalLeftForHostError('agent_markers');
      await syncDirectory(getPipelineInstallIntentsDir());
      for (const marker of markerClears) clearMarker(marker);
    }
    if (subscription) {
      const record = environment.recordCommittedSubscription;
      if (!record)
        throw new PipelineInstallJournalLeftForHostError('shared_item_ledger');
      const stored = inspectStoredPipelineDocument(subscription.localId);
      if (stored.kind === 'unreadable')
        throw new Error('The installed workflow could not be confirmed.');
      if (stored.kind === 'stored') await record(subscription, recovery);
    }
    if (commitReceiptCiphertext !== undefined) {
      const finalizeReceipt = environment.finalizeCommittedImportReceipt;
      if (!finalizeReceipt)
        throw new PipelineInstallJournalLeftForHostError('commit_receipt');
      await finalizeReceipt(commitReceiptCiphertext, {
        intentId: id,
        recovery,
        ...(options?.skipReplayReceiptPublication
          ? { skipReplayReceiptPublication: true }
          : {}),
      });
    }
    if (!options?.keepIntentFile) {
      await removeIntent(id);
    }
  }

  async function rollBackIntent(
    intent: IntentFile,
    onRestored?: (revision: number) => void,
  ): Promise<void> {
    await assertWritable();
    const lackingPort = lackingPortFor(intent);
    if (lackingPort) {
      logMainProcessWarn(
        '[pipeline-install] Left an install record for a host that can undo it',
        { reason: 'needs_host_port', port: lackingPort, intentId: intent.id },
      );
      throw new PipelineInstallJournalLeftForHostError(lackingPort);
    }
    const failures: string[] = [];
    const undone: Array<{ definition: IntentDefinition; removed: boolean }> =
      [];
    for (const definition of [...intent.definitions].reverse()) {
      try {
        const outcome = await undoDefinition(intent.id, definition);
        if (typeof outcome === 'number') {
          if (definition.writtenRevision !== undefined) {
            definition.restoredRevision = outcome;
            await writeIntent(intent);
          }
          onRestored?.(outcome);
        }
        if (outcome === 'kept') continue;
        if (outcome === 'edited') {
          await undoAssetFiles(intent.id, definition);
          continue;
        }
        await undoAssetFiles(intent.id, definition);
        await undoInstallRecord(definition);
        undone.push({ definition, removed: outcome === 'removed' });
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (failures.length === 0) {
      for (const { definition, removed } of undone) {
        try {
          const effect = definition.receipt;
          if (effect)
            await createResourceInstallReceiptsStore(
              effect.accountId,
            ).rollbackInstall(effect.receipt, effect.previous ?? undefined);
          if (removed)
            recordSharedItemLocalUninstall({
              kind: 'pipeline',
              localId: definition.definitionId,
            });
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error));
        }
      }
    }
    if (failures.length > 0)
      throw new Error(
        `Could not roll back an interrupted workflow install: ${failures.join('; ')}`,
      );
    await removeIntent(intent.id);
  }

  async function pruneSetAsideRecords(): Promise<void> {
    const directory = getPipelineInstallIntentsDir();
    await pruneDamagedCopies({ directory, prefix: UNREADABLE_INTENT_PREFIX });
    const names = await readdir(directory).catch((): string[] => []);
    for (const name of names) {
      const match = UNREADABLE_SNAPSHOTS.exec(name);
      if (match && !names.includes(`${match[1]}.json${match[2]}`))
        await rm(path.join(directory, name), {
          recursive: true,
          force: true,
        }).catch(() => undefined);
    }
  }

  async function setAsideUnopenableIntent(id: string): Promise<boolean> {
    try {
      await rename(
        snapshotsDir(id),
        `${snapshotsDir(id)}${UNOPENABLE_SUFFIX}`,
      ).catch((error: unknown) => {
        if (!isRecord(error) || error.code !== 'ENOENT') throw error;
      });
      await rename(intentPath(id), `${intentPath(id)}${UNOPENABLE_SUFFIX}`);
    } catch (error) {
      logMainProcessWarn(
        '[pipeline-install] Could not set aside a committed import',
        error,
      );
      return false;
    }
    await syncDirectory(getPipelineInstallIntentsDir()).catch(
      (error: unknown) => {
        logMainProcessWarn(
          '[pipeline-install] Set aside a committed import, but its folder flush failed',
          error,
        );
      },
    );
    return true;
  }

  async function readSetAsideIntents(names: readonly string[]): Promise<void> {
    setAsideCommittedIntents.clear();
    for (const name of names) {
      const id = UNOPENABLE_INTENT.exec(name)?.[1];
      if (id === undefined) continue;
      try {
        const parsed = parseIntentFile(
          await readFile(
            path.join(getPipelineInstallIntentsDir(), name),
            'utf8',
          ),
        );
        if (parsed.kind !== 'intent' || parsed.intent.id !== id)
          throw new Error('The import record is not readable.');
        setAsideCommittedIntents.set(id, parsed.intent);
      } catch (error) {
        logMainProcessWarn(
          '[pipeline-install] Could not read a committed import that was set aside',
          error,
        );
      }
    }
  }

  async function recoverInterruptedPipelineInstalls(
    options: { onListed?: () => void } = {},
  ): Promise<void> {
    const refusal = await Promise.resolve()
      .then(assertWritable)
      .then(
        () => undefined,
        (error: unknown) =>
          error instanceof Error ? error : new Error(String(error)),
      );
    let names: string[];
    try {
      names = await readdir(getPipelineInstallIntentsDir());
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') {
        if (refusal) throw refusal;
        return;
      }
      throw error;
    }
    await readSetAsideIntents(names);
    const pending: Array<{ intent: IntentFile; settle: SettleRecovery }> = [];
    for (const name of names.sort()) {
      if (!INTENT_FILE.test(name)) continue;
      const id = name.slice(0, -'.json'.length);
      const file = intentPath(id);
      try {
        const parsed = parseIntentFile(await readFile(file, 'utf8'));
        if (parsed.kind === 'newer') {
          logMainProcessWarn(
            '[pipeline-install] Left an install record from a newer version',
            { id },
          );
          continue;
        }
        if (parsed.kind === 'unreadable' || parsed.intent.id !== id) {
          if (refusal) continue;
          const setAside = `.unreadable-${Date.now()}`;
          await rename(file, `${file}${setAside}`);
          await rename(
            snapshotsDir(id),
            `${snapshotsDir(id)}${setAside}`,
          ).catch((error: unknown) => {
            if (!isRecord(error) || error.code !== 'ENOENT') throw error;
          });
          await pruneSetAsideRecords();
          logMainProcessWarn(
            '[pipeline-install] Set aside an unreadable install record',
            { id },
          );
          continue;
        }
        if (refusal) {
          claimDefinitions(parsed.intent);
          unconfirmedIntents.add(parsed.intent.id);
          continue;
        }
        pending.push({
          intent: parsed.intent,
          settle: noteDefinitionsRecovering(parsed.intent),
        });
      } catch (error) {
        logMainProcessWarn(
          '[pipeline-install] Could not recover an interrupted install',
          error,
        );
      }
    }
    options.onListed?.();
    if (refusal) throw refusal;
    for (const { intent, settle } of pending) {
      try {
        if (intent.markerClears) {
          await finalizeCommittedIntent(
            intent.id,
            intent.markerClears,
            intent.subscription,
            intent.commitReceiptCiphertext,
            'replay',
          );
        } else {
          await rollBackIntent(intent);
        }
        releaseClaims(intent.id);
        unconfirmedIntents.delete(intent.id);
        unresolvedCommittedIntents.delete(intent.id);
        settle(
          'ready',
          intent.markerClears ? new Set() : noteUndoneDefinitions(intent),
        );
      } catch (error) {
        const committedImport =
          intent.markerClears !== undefined &&
          intent.commitReceiptCiphertext !== undefined;
        if (committedImport && isReceiptUnopenable(error)) {
          unresolvedCommittedIntents.set(intent.id, intent);
          releaseClaims(intent.id);
          unconfirmedIntents.delete(intent.id);
          settle('ready', new Set());
          const setAside = await setAsideUnopenableIntent(intent.id);
          if (setAside) {
            setAsideCommittedIntents.set(intent.id, intent);
            unresolvedCommittedIntents.delete(intent.id);
          }
          logMainProcessWarn(
            setAside
              ? '[pipeline-install] Kept a committed import set aside because its receipt cannot be opened'
              : '[pipeline-install] Kept a committed import for the next recovery',
            {
              intentId: intent.id,
              reason: 'receipt_unopenable',
              cause: describeCause(error),
            },
          );
          continue;
        }
        if (committedImport && isReceiptPublicationDeferred(error)) {
          unresolvedCommittedIntents.set(intent.id, intent);
          settle('ready', new Set());
          logMainProcessWarn(
            '[pipeline-install] Kept a committed import for the next recovery',
            {
              intentId: intent.id,
              reason: 'replay_unavailable',
              cause: describeCause(error),
            },
          );
          continue;
        }
        claimDefinitions(intent);
        unconfirmedIntents.add(intent.id);
        if (
          intent.markerClears &&
          intent.commitReceiptCiphertext !== undefined
        ) {
          unresolvedCommittedIntents.set(intent.id, intent);
        }
        settle('unconfirmed', new Set());
        logMainProcessWarn(
          '[pipeline-install] Could not recover an interrupted install',
          error,
        );
      }
    }
    for (const name of names) {
      if (!INTENT_ID.test(name) || names.includes(`${name}.json`)) continue;
      await rm(snapshotsDir(name), { recursive: true, force: true }).catch(
        (error: unknown) => {
          logMainProcessWarn(
            '[pipeline-install] Could not remove the files an install kept',
            error,
          );
        },
      );
    }
  }

  const claimedDefinitions = new Map<string, string>();

  function claimDefinitions(intent: IntentFile): void {
    for (const definition of intent.definitions)
      claimedDefinitions.set(definition.definitionId, intent.id);
  }

  function releaseClaims(intentId: string): void {
    for (const [definitionId, owner] of Array.from(claimedDefinitions))
      if (owner === intentId) claimedDefinitions.delete(definitionId);
  }

  const liveInstalls = new Map<string, Promise<LiveInstallEnd>>();

  function liveInstallOf(
    definitionId: string,
  ): Promise<LiveInstallEnd> | undefined {
    const owner = claimedDefinitions.get(definitionId);
    return owner === undefined ? undefined : liveInstalls.get(owner);
  }

  function noteUndoneDefinitions(intent: IntentFile): Set<string> {
    const removed = new Set<string>();
    for (const { definitionId } of intent.definitions)
      if (inspectStoredPipelineDocument(definitionId).kind === 'absent') {
        removed.add(definitionId);
        noteDefinitionRemoved(definitionId, 'undone');
      }
    return removed;
  }

  function isPipelineDefinitionClaimed(definitionId: string): boolean {
    return claimedDefinitions.has(definitionId);
  }

  async function openInstallDefinitionIds(): Promise<ReadonlySet<string> | null> {
    const recorded = await readInstallIntentDefinitionIds(
      getPipelineInstallIntentsDir(),
      isInstallReceipt,
    );
    return recorded && new Set([...claimedDefinitions.keys(), ...recorded]);
  }

  const unconfirmedIntents = new Set<string>();
  const unresolvedCommittedIntents = new Map<string, IntentFile>();
  const setAsideCommittedIntents = new Map<string, IntentFile>();

  function listUnresolvedCommittedReceipts(): readonly UnresolvedCommittedImportReceipt[] {
    const results: UnresolvedCommittedImportReceipt[] = [];
    for (const intent of [
      ...unresolvedCommittedIntents.values(),
      ...setAsideCommittedIntents.values(),
    ]) {
      if (intent.commitReceiptCiphertext === undefined) continue;
      results.push({
        intentId: intent.id,
        commitReceiptCiphertext: intent.commitReceiptCiphertext,
        definitionIds: intent.definitions.map((d) => d.definitionId),
        ...(intent.subscription && { remoteId: intent.subscription.remoteId }),
      });
    }
    return results;
  }

  async function resumeCommittedImportIntent(intentId: string): Promise<void> {
    const intent = unresolvedCommittedIntents.get(intentId);
    if (!intent || !intent.markerClears) return;
    await finalizeCommittedIntent(
      intent.id,
      intent.markerClears,
      intent.subscription,
      intent.commitReceiptCiphertext,
      'replay',
    );
    releaseClaims(intent.id);
    unconfirmedIntents.delete(intent.id);
    unresolvedCommittedIntents.delete(intent.id);
  }

  async function settleLiveCommittedImportIntent(
    intentId: string,
  ): Promise<void> {
    const intent = unresolvedCommittedIntents.get(intentId);
    if (!intent || !intent.markerClears) return;
    await finalizeCommittedIntent(
      intent.id,
      [],
      undefined,
      intent.commitReceiptCiphertext,
      'live',
      { skipReplayReceiptPublication: true },
    );
    releaseClaims(intent.id);
    unconfirmedIntents.delete(intent.id);
    unresolvedCommittedIntents.delete(intent.id);
  }

  const recoveringDefinitions = new Map<string, Promise<SettledRecovery>>();

  function noteDefinitionsRecovering(intent: IntentFile): SettleRecovery {
    let settle: SettleRecovery = () => undefined;
    const settled = new Promise<{
      outcome: 'ready' | 'unconfirmed';
      removed: ReadonlySet<string>;
    }>((resolve) => {
      settle = (outcome, removed): void => resolve({ outcome, removed });
    });
    for (const { definitionId } of intent.definitions) {
      const own: Promise<SettledRecovery> = settled.then(
        ({ outcome, removed }) =>
          outcome === 'unconfirmed'
            ? 'unconfirmed'
            : removed.has(definitionId)
              ? 'removed'
              : 'ready',
      );
      const earlier = recoveringDefinitions.get(definitionId);
      const outcome = earlier
        ? Promise.all([earlier, own]).then(([first, last]) =>
            first === 'unconfirmed' ? 'unconfirmed' : last,
          )
        : own;
      recoveringDefinitions.set(definitionId, outcome);
      void outcome.then(() => {
        if (recoveringDefinitions.get(definitionId) === outcome)
          recoveringDefinitions.delete(definitionId);
      });
    }
    return settle;
  }

  let recovery: Promise<void> | undefined;
  let listed: Promise<void> = Promise.resolve();

  function whenPipelineInstallsRecovered(): Promise<void> {
    if (recovery) return recovery;
    let markListed: () => void = () => undefined;
    listed = new Promise<void>((resolve) => {
      markListed = resolve;
    });
    recovery = recoverInterruptedPipelineInstalls({ onListed: markListed })
      .catch((error: unknown) => {
        logMainProcessWarn(
          '[pipeline-install] Install recovery did not finish',
          error,
        );
      })
      .finally(markListed);
    return recovery;
  }

  async function definitionRecovery(
    definitionId: string,
    onLiveInstall: () => void,
  ): Promise<SettledRecovery> {
    await listed;
    const pending = recoveringDefinitions.get(definitionId);
    if (pending) {
      logMainProcessWarn(
        '[pipeline-install] A run is waiting for an interrupted update to be undone',
        { definitionId },
      );
      return pending;
    }
    if (definitionRemoval(definitionId) === 'undone') return 'removed';
    let live = liveInstallOf(definitionId);
    if (live) {
      onLiveInstall();
      logMainProcessWarn(
        '[pipeline-install] A run is waiting for an install of its workflow to finish',
        { definitionId },
      );
      for (; live; live = liveInstallOf(definitionId))
        if ((await live) === 'unconfirmed') return 'unconfirmed';
      if (definitionRemoval(definitionId) === 'undone') return 'removed';
    }
    const owner = claimedDefinitions.get(definitionId);
    return owner !== undefined && unconfirmedIntents.has(owner)
      ? 'unconfirmed'
      : 'ready';
  }

  function whenPipelineDefinitionRecovered(
    definitionId: string,
    waitMs: number = runStartRecoveryWaitMs(),
  ): Promise<PipelineDefinitionRecovery> {
    void whenPipelineInstallsRecovered();
    return new Promise<PipelineDefinitionRecovery>((resolve) => {
      const waitFor = (
        ms: number,
        outcome: 'restoring' | 'installing',
      ): NodeJS.Timeout => {
        const timer = setTimeout(() => resolve(outcome), ms);
        timer.unref();
        return timer;
      };
      let timer = waitFor(waitMs, 'restoring');
      void definitionRecovery(definitionId, () => {
        clearTimeout(timer);
        timer = waitFor(LIVE_INSTALL_WAIT_MS, 'installing');
      }).then((outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      });
    });
  }

  async function pipelineDefinitionRecoveryRefusal(
    definitionId: string,
  ): Promise<PipelineDefinitionRecoveryRefusal | null> {
    const outcome = await whenPipelineDefinitionRecovered(definitionId);
    switch (outcome) {
      case 'ready':
        return null;
      case 'restoring':
        return {
          error: PIPELINE_DEFINITION_RESTORING_MESSAGE,
          errorCode: 'pipeline_definition_restoring',
        };
      case 'installing':
        return {
          error: PIPELINE_DEFINITION_INSTALLING_MESSAGE,
          errorCode: 'pipeline_definition_installing',
        };
      case 'unconfirmed':
        return {
          error: PIPELINE_DEFINITION_UNCONFIRMED_MESSAGE,
          errorCode: 'pipeline_definition_unconfirmed',
        };
      case 'removed':
        return {
          error: PIPELINE_DEFINITION_REMOVED_MESSAGE,
          errorCode: 'pipeline_definition_removed',
        };
    }
  }

  async function beginPipelineInstallIntent(
    source: PipelineInstallIntentSource,
  ): Promise<PipelineInstallIntent> {
    await whenPipelineInstallsRecovered();
    await assertWritable();
    const intent: IntentFile = {
      id: randomUUID(),
      source,
      startedAt: new Date().toISOString(),
      definitions: [],
    };
    let written = false;
    let end: (how: LiveInstallEnd) => void = () => undefined;
    liveInstalls.set(
      intent.id,
      new Promise<LiveInstallEnd>((resolve) => {
        end = resolve;
      }),
    );
    const ended = (how: LiveInstallEnd): void => {
      liveInstalls.delete(intent.id);
      end(how);
    };
    const save = async (): Promise<void> => {
      await assertWritable();
      await writeIntent(intent);
      written = true;
    };
    const definitionFor = (definitionId: string): IntentDefinition => {
      const definition = intent.definitions.find(
        (entry) => entry.definitionId === definitionId,
      );
      if (!definition)
        throw new Error(`Install intent has no definition ${definitionId}`);
      return definition;
    };
    const release = (): void => {
      releaseClaims(intent.id);
    };
    const leftForOwner = (error: unknown): never => {
      unconfirmedIntents.add(intent.id);
      ended('unconfirmed');
      throw error;
    };
    const settle = async (): Promise<void> => {
      if (written)
        await Promise.resolve().then(assertWritable).catch(leftForOwner);
      try {
        if (written) await removeIntent(intent.id);
        written = false;
        release();
      } finally {
        ended('finished');
      }
    };
    const noteInstallRecord = async (
      definitionId: string,
      next: TNextRecord | null,
    ): Promise<void> => {
      if (!installRecords)
        throw new PipelineInstallJournalLeftForHostError('install_records');
      const definition = definitionFor(definitionId);
      const previous = definition.installRecord
        ? definition.installRecord.previous
        : await findCapabilityPackageInstallByOwner({
            kind: 'pipeline',
            localPipelineId: definitionId,
          });
      definition.installRecord = {
        previous,
        next: next === null ? null : installRecordIdentity(next),
      };
      await save();
    };
    return {
      id: intent.id,
      async noteDefinition(input): Promise<void> {
        if (
          intent.definitions.some(
            (entry) => entry.definitionId === input.definitionId,
          )
        )
          throw new Error(`Install intent already has ${input.definitionId}`);
        if (claimedDefinitions.has(input.definitionId))
          throw new Error(
            'Another install is changing this workflow. Try again when it finishes.',
          );
        const definition: IntentDefinition = {
          definitionId: input.definitionId,
          change: input.change,
          contentHash: input.contentHash,
          ...(input.assets ? { assets: true } : {}),
        };
        if (input.change === 'replaced') {
          const info = localPipelineService.getPipeline(input.definitionId);
          const text = localPipelineService.getPipelineText(input.definitionId);
          if (!info.success || !info.data || !text.success || !text.data)
            throw new Error(
              info.error ?? text.error ?? 'Failed to read the workflow',
            );
          definition.previous = {
            text: text.data,
            name: info.data.info.name,
            description: info.data.info.description,
            icon: info.data.info.icon,
          };
        }
        intent.definitions.push(definition);
        claimedDefinitions.set(input.definitionId, intent.id);
        await save();
      },
      async noteDefinitionWritten(definitionId, revision): Promise<void> {
        definitionFor(definitionId).writtenRevision = revision;
        await save();
      },
      async noteAssetFiles(definitionId, plan): Promise<void> {
        const definition = definitionFor(definitionId);
        if (definition.assetFiles)
          throw new Error(
            `Install intent already noted files of ${definitionId}`,
          );
        if (!INSTALL_STAGING.test(plan.stagingName))
          throw new Error(
            `Install intent got a staging folder name that is not an install's: ${plan.stagingName}`,
          );
        await assertWritable();
        const kept = snapshotsDir(intent.id);
        let keptDirReady = false;
        const files: IntentAssetFile[] = [];
        for (const write of plan.files) {
          const current = await readAssetFile(
            assetPath(definitionId, write.path),
          );
          let previous: PreviousAssetFile | null;
          if (current.kind === 'absent') previous = null;
          else if (current.kind === 'symlink')
            throw new Error(
              `The workflow file ${write.path} is a link, so the update cannot replace it.`,
            );
          else if (current.kind === 'file') {
            if (!keptDirReady) {
              await mkdir(kept, { recursive: true, mode: 0o700 });
              await syncDirectory(getPipelineInstallIntentsDir());
              keptDirReady = true;
            }
            const copy = path.join(kept, current.sha256);
            if ((await readAssetFile(copy)).kind === 'absent')
              await writeFileAtomically(copy, current.bytes, {
                mode: 0o600,
                durable: true,
              });
            previous = {
              kind: 'file',
              sha256: current.sha256,
              mode: current.mode,
            };
          } else
            throw new Error(
              `The workflow file ${write.path} is a folder or special file, so the update cannot replace it.`,
            );
          files.push({ path: write.path, next: write.sha256, previous });
        }
        const manifest = await readAssetFile(
          getPipelineAssetsManifestPath(definitionId),
        );
        if (manifest.kind === 'symlink' || manifest.kind === 'other')
          throw new Error(
            `The file record of workflow ${definitionId} is not a file, so the update cannot replace it.`,
          );
        definition.assetFiles = {
          files,
          staging: plan.stagingName,
          createdDirectories: [...plan.createdDirectories],
          manifest: {
            previous:
              manifest.kind === 'file' ? manifest.bytes.toString('utf8') : null,
            next: sha256Of(plan.manifestText),
          },
        };
        await save();
      },
      noteInstallRecord,
      async removeInstallRecord(definitionId): Promise<void> {
        const definition = definitionFor(definitionId);
        if (definition.installRecord)
          throw new Error('The install already recorded a package change.');
        await noteInstallRecord(definitionId, null);
        const owner = {
          kind: 'pipeline' as const,
          localPipelineId: definitionId,
        };
        const previous =
          definitionFor(definitionId).installRecord?.previous ?? null;
        if (!(await restoreCapabilityPackageInstall(owner, previous, null))) {
          delete definition.installRecord;
          await save();
          throw new Error('The workflow package changed during cleanup.');
        }
      },
      async noteReceipt(definitionId, effect): Promise<void> {
        if (!environment.installReceipts)
          throw new PipelineInstallJournalLeftForHostError('install_receipts');
        const definition = definitionFor(definitionId);
        definition.receipt = {
          accountId: effect.accountId,
          receipt: effect.receipt,
          previous: definition.receipt
            ? definition.receipt.previous
            : (effect.previous ?? null),
        };
        await save();
      },
      async finish(
        markerClears = [],
        subscription,
        commitReceiptCiphertext,
        finishOptions,
      ): Promise<void> {
        if (markerClears.length === 0) return settle();
        if (
          commitReceiptCiphertext !== undefined &&
          (commitReceiptCiphertext.length === 0 ||
            !BASE64_PATTERN.test(commitReceiptCiphertext))
        ) {
          throw new Error('Invalid commit receipt ciphertext.');
        }
        await assertWritable();
        const committedIntent: IntentFile = {
          ...intent,
          markerClears,
          ...(subscription && { subscription }),
          ...(commitReceiptCiphertext !== undefined && {
            commitReceiptCiphertext,
          }),
        };
        await writeIntent(committedIntent);
        intent.markerClears = markerClears;
        if (subscription) intent.subscription = subscription;
        if (commitReceiptCiphertext !== undefined) {
          intent.commitReceiptCiphertext = commitReceiptCiphertext;
        }
        const deferReceipt =
          commitReceiptCiphertext !== undefined &&
          finishOptions?.deferCommitReceiptFinalization === true;
        try {
          await finalizeCommittedIntent(
            intent.id,
            markerClears,
            subscription,
            deferReceipt ? undefined : commitReceiptCiphertext,
            'live',
            deferReceipt ? { keepIntentFile: true } : undefined,
          );
          if (deferReceipt) {
            unresolvedCommittedIntents.set(intent.id, committedIntent);
          }
          written = false;
          release();
          ended('finished');
        } catch (error) {
          unconfirmedIntents.add(intent.id);
          if (commitReceiptCiphertext !== undefined) {
            unresolvedCommittedIntents.set(intent.id, committedIntent);
          }
          ended('unconfirmed');
          logMainProcessWarn(
            '[pipeline-install] Committed install needs marker cleanup',
            error,
          );
          throw new PipelineInstallCleanupPendingError();
        }
      },
      async rollBack(onRestored): Promise<void> {
        if (intent.markerClears) return;
        if (written) {
          await Promise.resolve().then(assertWritable).catch(leftForOwner);
          await rollBackIntent(intent, onRestored).catch((error: unknown) => {
            unconfirmedIntents.add(intent.id);
            ended('unconfirmed');
            throw error;
          });
          noteUndoneDefinitions(intent);
        }
        written = false;
        release();
        ended('undone');
      },
    };
  }

  return {
    recoverInterruptedPipelineInstalls,
    isPipelineDefinitionClaimed,
    openInstallDefinitionIds,
    whenPipelineInstallsRecovered,
    whenPipelineDefinitionRecovered,
    pipelineDefinitionRecoveryRefusal,
    beginPipelineInstallIntent,
    listUnresolvedCommittedReceipts,
    resumeCommittedImportIntent,
    settleLiveCommittedImportIntent,
  };
}

interface IntentDefinitionOf<TReceipt, TRecord> {
  definitionId: string;
  change: 'created' | 'replaced' | 'linked';
  contentHash: string;
  writtenRevision?: number;
  restoredRevision?: number;
  previous?: ReplacedDefinition;
  assets?: true;
  assetFiles?: IntentAssets;
  installRecord?: {
    previous: TRecord | null;
    next: string | null;
  };
  receipt?: {
    accountId: string;
    receipt: TReceipt;
    previous: TReceipt | null;
  };
}

interface IntentFileOf<TReceipt, TRecord> {
  markerClears?: readonly CommittedMarkerClear[];
  subscription?: CommittedPipelineSubscription;
  commitReceiptCiphertext?: string;
  id: string;
  source: PipelineInstallIntentSource;
  startedAt: string;
  definitions: IntentDefinitionOf<TReceipt, TRecord>[];
}

function isInstallRecordOrNull<TRecord>(
  value: unknown,
): value is TRecord | null {
  return (
    value === null ||
    (isRecord(value) &&
      isRecord(value.owner) &&
      typeof value.pipelineContentHash === 'string')
  );
}

function parseDefinition<TReceipt, TRecord>(
  value: unknown,
  isInstallReceipt: (value: unknown) => value is TReceipt,
): IntentDefinitionOf<TReceipt, TRecord> | null {
  if (
    !isRecord(value) ||
    typeof value.definitionId !== 'string' ||
    !STORED_PIPELINE_ID.test(value.definitionId) ||
    typeof value.contentHash !== 'string' ||
    (value.change !== 'created' &&
      value.change !== 'replaced' &&
      value.change !== 'linked')
  )
    return null;
  const definition: IntentDefinitionOf<TReceipt, TRecord> = {
    definitionId: value.definitionId,
    change: value.change,
    contentHash: value.contentHash,
  };
  if (value.writtenRevision !== undefined) {
    if (
      typeof value.writtenRevision !== 'number' ||
      !Number.isSafeInteger(value.writtenRevision) ||
      value.writtenRevision < 1 ||
      definition.change === 'linked'
    )
      return null;
    definition.writtenRevision = value.writtenRevision;
  }
  if (value.restoredRevision !== undefined) {
    if (
      definition.change !== 'replaced' ||
      definition.writtenRevision === undefined ||
      typeof value.restoredRevision !== 'number' ||
      !Number.isSafeInteger(value.restoredRevision) ||
      value.restoredRevision < 1
    )
      return null;
    definition.restoredRevision = value.restoredRevision;
  }
  const previous = value.previous;
  if (previous !== undefined) {
    if (
      !isRecord(previous) ||
      typeof previous.text !== 'string' ||
      typeof previous.name !== 'string' ||
      typeof previous.description !== 'string' ||
      typeof previous.icon !== 'string'
    )
      return null;
    definition.previous = {
      text: previous.text,
      name: previous.name,
      description: previous.description,
      icon: previous.icon,
    };
  }
  if (definition.change === 'replaced' && !definition.previous) return null;
  if (value.assets === true) definition.assets = true;
  if (value.assetFiles !== undefined) {
    const assetFiles = parseIntentAssets(value.assetFiles);
    if (!assetFiles) return null;
    definition.assetFiles = assetFiles;
  }
  const installRecord = value.installRecord;
  if (installRecord !== undefined) {
    if (
      !isRecord(installRecord) ||
      !isInstallRecordOrNull<TRecord>(installRecord.previous) ||
      (installRecord.next !== null && typeof installRecord.next !== 'string')
    )
      return null;
    definition.installRecord = {
      previous: installRecord.previous,
      next: installRecord.next,
    };
  }
  const receipt = value.receipt;
  if (receipt !== undefined) {
    if (
      !isRecord(receipt) ||
      typeof receipt.accountId !== 'string' ||
      !isInstallReceipt(receipt.receipt) ||
      (receipt.previous !== null && !isInstallReceipt(receipt.previous))
    )
      return null;
    definition.receipt = {
      accountId: receipt.accountId,
      receipt: receipt.receipt,
      previous: receipt.previous,
    };
  }
  return definition;
}

type ParsedIntent<TReceipt, TRecord> =
  | { kind: 'intent'; intent: IntentFileOf<TReceipt, TRecord> }
  | { kind: 'newer' }
  | { kind: 'unreadable' };

function parseIntentRecord<TReceipt, TRecord>(
  text: string,
  isInstallReceipt: (value: unknown) => value is TReceipt,
): ParsedIntent<TReceipt, TRecord> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: 'unreadable' };
  }
  if (!isRecord(value) || typeof value.version !== 'number')
    return { kind: 'unreadable' };
  if (value.version > INTENT_VERSION) return { kind: 'newer' };
  if (
    ![1, 2, 3, 4, 5, 6, 7].includes(value.version) ||
    typeof value.id !== 'string' ||
    typeof value.startedAt !== 'string' ||
    (value.source !== 'shared' &&
      value.source !== 'curated' &&
      value.source !== 'package_share' &&
      value.source !== 'automation') ||
    !Array.isArray(value.definitions)
  )
    return { kind: 'unreadable' };
  const definitions: IntentDefinitionOf<TReceipt, TRecord>[] = [];
  for (const entry of value.definitions) {
    const definition = parseDefinition<TReceipt, TRecord>(
      entry,
      isInstallReceipt,
    );
    if (!definition) return { kind: 'unreadable' };
    definitions.push(definition);
  }
  const committed =
    value.version === 3 ||
    value.version === 4 ||
    value.version === 6 ||
    value.version === 7;
  const markerClears: CommittedMarkerClear[] = [];
  if (committed) {
    if (!Array.isArray(value.markerClears) || value.markerClears.length === 0)
      return { kind: 'unreadable' };
    const writtenIds = new Set(
      definitions
        .filter(({ change }) => change !== 'linked')
        .map(({ definitionId }) => definitionId),
    );
    for (const marker of value.markerClears) {
      if (
        !isRecord(marker) ||
        typeof marker.definitionId !== 'string' ||
        !writtenIds.delete(marker.definitionId) ||
        typeof marker.revision !== 'number' ||
        !Number.isSafeInteger(marker.revision) ||
        marker.revision <= 0
      )
        return { kind: 'unreadable' };
      const event = normalizeWorkflowProvenanceEvent(marker.event);
      if (
        (value.source === 'curated' || marker.event !== undefined) &&
        event === undefined
      )
        return { kind: 'unreadable' };
      markerClears.push({
        ...(event && { event }),
        definitionId: marker.definitionId,
        revision: marker.revision,
      });
    }
    if (writtenIds.size > 0) return { kind: 'unreadable' };
  }
  if (
    value.version === 6 &&
    !markerClears.some(({ event }) => event !== undefined)
  )
    return { kind: 'unreadable' };
  let commitReceiptCiphertext: string | undefined;
  if (value.version === 7) {
    if (
      typeof value.commitReceiptCiphertext !== 'string' ||
      value.commitReceiptCiphertext.length === 0 ||
      !BASE64_PATTERN.test(value.commitReceiptCiphertext)
    )
      return { kind: 'unreadable' };
    commitReceiptCiphertext = value.commitReceiptCiphertext;
  } else if (value.commitReceiptCiphertext !== undefined) {
    return { kind: 'unreadable' };
  }
  let subscription: CommittedPipelineSubscription | undefined;
  if (
    value.version === 4 ||
    ((value.version === 6 || value.version === 7) &&
      value.subscription !== undefined)
  ) {
    const record = value.subscription;
    if (
      (value.source !== 'shared' && value.source !== 'package_share') ||
      !isRecord(record) ||
      typeof record.remoteId !== 'string' ||
      record.remoteId.trim() === '' ||
      typeof record.localId !== 'string' ||
      !markerClears.some(
        ({ definitionId }) => definitionId === record.localId,
      ) ||
      (record.sourceKind !== 'shared' && record.sourceKind !== 'public') ||
      (record.contentHash !== null && typeof record.contentHash !== 'string') ||
      (record.observedLedgerVersion !== undefined &&
        record.observedLedgerVersion !== null &&
        typeof record.observedLedgerVersion !== 'string')
    )
      return { kind: 'unreadable' };
    subscription = {
      remoteId: record.remoteId,
      localId: record.localId,
      sourceKind: record.sourceKind,
      contentHash: record.contentHash,
      ...(record.observedLedgerVersion !== undefined && {
        observedLedgerVersion: record.observedLedgerVersion,
      }),
    };
  }
  return {
    kind: 'intent',
    intent: {
      id: value.id,
      source: value.source,
      startedAt: value.startedAt,
      definitions,
      ...(committed && { markerClears }),
      ...(subscription && { subscription }),
      ...(commitReceiptCiphertext !== undefined && {
        commitReceiptCiphertext,
      }),
    },
  };
}

export async function readInstallIntentDefinitionIds<TReceipt>(
  intentsDir: string,
  isInstallReceipt: (value: unknown) => value is TReceipt,
): Promise<Set<string> | null> {
  const ids = new Set<string>();
  let names: string[];
  try {
    names = await readdir(intentsDir);
  } catch (error) {
    return isRecord(error) && error.code === 'ENOENT' ? ids : null;
  }
  for (const name of names) {
    if (!INTENT_FILE.test(name)) continue;
    let text: string;
    try {
      text = await readFile(path.join(intentsDir, name), 'utf8');
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') continue;
      return null;
    }
    const parsed = parseIntentRecord<TReceipt, unknown>(text, isInstallReceipt);
    if (parsed.kind !== 'intent') return null;
    for (const definition of parsed.intent.definitions)
      ids.add(definition.definitionId);
  }
  return ids;
}
