import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, open, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  CORE_ORG_PROJECT_CATALOG_GRANTS,
  CORE_SHARED_MULTI_REPO_INSTRUCTIONS,
  CORE_SHARED_MULTI_REPO_RECOVERY_INSTRUCTIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  CreateSharedMultiRepoOrgProjectResponse,
  PrepareSharedMultiRepoParams,
  PreparedSharedMultiRepo,
  SharedMultiRepoCreationStatus,
} from '@canopy/protocol/org-projects';
import { CanopyOperationError } from '../../runtime/errors';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import {
  evaluateStorageWrite,
  type StorageHostPlatform,
  type StorageOwnershipRow,
} from '../../storage';
import { renameReplacing } from '../rename-replacing';
import { isPlatformOperatingSystem } from '../sqlite-store/platform-gate';
import {
  createSharedMultiRepoCoordinator,
  SharedMultiRepoSelectionError,
  type SharedMultiRepoCoordinator,
  type SharedMultiRepoCreationJournal,
  type SharedMultiRepoJournalStore,
  type SharedMultiRepoPorts,
} from './org-shared-multi-repo';
import {
  SharedMultiRepoPrepareRefusal,
  sharedMultiRepoPrepareWireError,
} from './shared-multi-repo-prepare';

/*
 * CAN-9912 L6: portable core-runtime module for
 * `core.workspace.sharedMultiRepo.create`. Reuses the canonical
 * `createSharedMultiRepoCoordinator` state machine (immutable request digest,
 * serialized acceptance lock, unconfirmed-selection conflict guard, durable
 * journal write before hosted POST, validated server-error classification,
 * and startup `resumePending`) behind an ownership-gated 0600 atomic journal
 * store and typed host ports.
 */

export const SHARED_MULTI_REPO_CREATE_NAMESPACE =
  'org_shared_multi_repo_creations' as const;

export const CORE_SHARED_MULTI_REPO_CREATE_OPERATION =
  'core.workspace.sharedMultiRepo.create' as const;

/** Result of setting up a newly created shared multi-repo organization project. */
export interface SharedMultiRepoSetupResult {
  readonly state:
    | 'ready'
    | 'setup-failed'
    | 'setup-cancelled'
    | 'completion-pending';
  readonly errorCode?: string;
}

/**
 * The setup journal remains with its existing materialization owner.
 */
export interface SharedMultiRepoSetupPort {
  setup(
    this: void,
    caller: CanopyCallerDescriptor,
    journal: SharedMultiRepoCreationJournal,
  ): Promise<SharedMultiRepoSetupResult>;
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function isEexist(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'EEXIST'
  );
}

function relativeWithin(base: string, target: string): string | null {
  const rel = relative(base, target);
  if (
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    isAbsolute(rel)
  ) {
    return null;
  }
  return rel;
}

/**
 * Verifies every directory segment from canonical `dataRoot` down to `dirPath`
 * is a real directory (not a symlink or junction) confined inside `dataRoot`.
 * Returns `null` when `create` is false and a segment does not exist yet.
 */
async function assertConfinedDirectory(
  dataRoot: string,
  dirPath: string,
  label: string,
  create: boolean,
): Promise<string | null> {
  let canonicalDataRoot: string;
  try {
    canonicalDataRoot = await realpath(dataRoot);
  } catch (error) {
    if (!create && isEnoent(error)) return null;
    throw error;
  }
  const rel =
    relativeWithin(canonicalDataRoot, dirPath) ??
    relativeWithin(dataRoot, dirPath);
  if (rel === null) {
    throw new Error(`Shared creation ${label} outside data root`);
  }
  const segments = rel.split(/[/\\]+/).filter((segment) => segment.length > 0);
  let current = canonicalDataRoot;
  for (const segment of segments) {
    current = join(current, segment);
    let info: Stats;
    try {
      info = await lstat(current);
    } catch (error) {
      if (!isEnoent(error)) throw error;
      if (!create) return null;
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (mkdirError) {
        if (!isEexist(mkdirError)) throw mkdirError;
      }
      info = await lstat(current);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Shared creation ${label} changed`);
    }
    if ((await realpath(current)) !== current) {
      throw new Error(`Shared creation ${label} changed`);
    }
  }
  return current;
}

/**
 * The host platform the ownership row is decided on (CAN-7524). A host the
 * authority does not know decides the row as written, for the daemon.
 */
function storageHostPlatformOf(platform: string | null): StorageHostPlatform {
  return isPlatformOperatingSystem(platform) ? platform : null;
}

/**
 * Atomic 0600 temp-file write + `renameReplacing` for one journal file.
 * Fails closed whenever compiled/injected storage ownership does not grant
 * `org_shared_multi_repo_creations` write authority to `daemon`.
 *
 * When `stagingDir` is supplied, temp files are written in that isolated
 * same-filesystem staging directory instead of inside the scanned account
 * directory so concurrent `list()` scans and crash leftovers cannot collide
 * with strict journal filename validation.
 */
export async function writeGuardedSharedMultiRepoJournalFile(
  filePath: string,
  content: string,
  options: {
    readonly ownership: readonly StorageOwnershipRow[];
    readonly platform: string | null;
    readonly dataRoot?: string;
    readonly stagingDir?: string;
    readonly rename?: typeof renameReplacing;
  },
): Promise<void> {
  const decision = evaluateStorageWrite(
    SHARED_MULTI_REPO_CREATE_NAMESPACE,
    'daemon',
    options.ownership,
    storageHostPlatformOf(options.platform),
  );
  if (!decision.allowed) {
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'core.workspace.sharedMultiRepo.conflict',
      message: `Shared multi-repo creation journal writes are refused (${decision.reason})`,
      retry: { kind: 'never' },
    });
  }
  let stageDir: string;
  if (options.stagingDir !== undefined) {
    if (options.dataRoot !== undefined) {
      const confined = await assertConfinedDirectory(
        options.dataRoot,
        options.stagingDir,
        'staging directory',
        true,
      );
      if (confined === null) {
        throw new Error('Shared creation staging directory unavailable');
      }
      stageDir = confined;
    } else {
      await mkdir(options.stagingDir, { recursive: true, mode: 0o700 });
      const info = await lstat(options.stagingDir);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error('Shared creation staging directory changed');
      }
      stageDir = await realpath(options.stagingDir);
    }
  } else {
    stageDir = dirname(filePath);
  }
  const tempPath = join(stageDir, `.${process.pid}.${randomUUID()}.tmp`);
  const doRename = options.rename ?? renameReplacing;
  try {
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await doRename(tempPath, filePath, { platform: options.platform });
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Wraps a {@link SharedMultiRepoJournalStore} with an explicit ownership check
 * before every write and canonical `dataRoot` confinement for the journal
 * namespace root before every read, list, and write so an unflipped ownership
 * table or redirected journal root can never read or persist daemon records.
 */
export function createGuardedSharedMultiRepoJournalStore(options: {
  readonly store: SharedMultiRepoJournalStore;
  readonly ownership: readonly StorageOwnershipRow[];
  /** The host's operating system, `null` when unknown. */
  readonly platform: string | null;
  readonly dataRoot?: string;
  readonly rootDir?: string;
}): SharedMultiRepoJournalStore {
  const platform = storageHostPlatformOf(options.platform);
  async function verifyRoot(create: boolean): Promise<boolean> {
    if (options.dataRoot === undefined || options.rootDir === undefined) {
      return true;
    }
    const confined = await assertConfinedDirectory(
      options.dataRoot,
      options.rootDir,
      'journal root',
      create,
    );
    return confined !== null;
  }
  return {
    read: async (accountId, creationKey) => {
      if (!(await verifyRoot(false))) return null;
      return options.store.read(accountId, creationKey);
    },
    list: async (accountId) => {
      if (!(await verifyRoot(false))) return [];
      return options.store.list(accountId);
    },
    write: async (journal) => {
      const decision = evaluateStorageWrite(
        SHARED_MULTI_REPO_CREATE_NAMESPACE,
        'daemon',
        options.ownership,
        platform,
      );
      if (!decision.allowed) {
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          code: 'core.workspace.sharedMultiRepo.conflict',
          message: `Shared multi-repo creation journal writes are refused (${decision.reason})`,
          retry: { kind: 'never' },
        });
      }
      await verifyRoot(true);
      await options.store.write(journal);
    },
  };
}

/**
 * Only the launching desktop's proven peer holds the peer-only
 * `core.orgProject.catalog.write` grant. Refused before reading the daemon's
 * Cloud account or touching disk.
 */
function requireSharedMultiRepoCreatePeer(
  caller: CanopyCallerDescriptor,
): void {
  if (caller.grants.includes(CORE_ORG_PROJECT_CATALOG_GRANTS.write)) return;
  throw new CanopyOperationError({
    kind: 'permission_denied',
    code: 'core.workspace.sharedMultiRepo.accessBlocked',
    message: 'Shared project creation is available only to the desktop app',
    retry: { kind: 'never' },
  });
}

/** Main's caller rule: a local desktop window, or a paired portal session. */
function requireDesktopOrPairedCaller(caller: CanopyCallerDescriptor): void {
  if (caller.interfaceKind === 'desktop') return;
  if (
    caller.interfaceKind === 'portal' &&
    caller.clientInstanceId.startsWith('portal-session:')
  ) {
    return;
  }
  throw new CanopyOperationError({
    kind: 'permission_denied',
    code: 'core.workspace.sharedMultiRepo.accessBlocked',
    message: 'A local or paired desktop session is required',
    retry: { kind: 'never' },
  });
}

/** Maps coordinator/selection/refusal errors onto the protocol error codes. */
export function sharedMultiRepoCreateWireError(
  error: unknown,
): CanopyOperationError {
  if (error instanceof CanopyOperationError) {
    if (error.payload.kind === 'conflict' && error.payload.code === undefined) {
      return new CanopyOperationError({
        kind: 'conflict',
        code: 'core.workspace.sharedMultiRepo.conflict',
        message: error.payload.message,
        retry: error.payload.retry,
      });
    }
    return error;
  }
  if (
    error instanceof SharedMultiRepoSelectionError ||
    error instanceof SharedMultiRepoPrepareRefusal
  ) {
    const mapped = sharedMultiRepoPrepareWireError(error);
    if (mapped instanceof CanopyOperationError) return mapped;
  }
  return new CanopyOperationError({
    kind: 'internal',
    message:
      error instanceof Error ? error.message : 'Shared project creation failed',
    retry: { kind: 'never' },
  });
}

export interface CoreSharedMultiRepoCreateModuleOptions {
  readonly identity: (
    caller: CanopyCallerDescriptor,
  ) => Promise<{ accountId: string; deviceId: string }>;
  readonly authorize: (
    caller: CanopyCallerDescriptor,
    organizationId: string,
  ) => Promise<void>;
  readonly inspect: (
    caller: CanopyCallerDescriptor,
    params: PrepareSharedMultiRepoParams,
  ) => Promise<PreparedSharedMultiRepo>;
  readonly create: (
    caller: CanopyCallerDescriptor,
    journal: SharedMultiRepoCreationJournal,
  ) => Promise<CreateSharedMultiRepoOrgProjectResponse>;
  readonly setup: SharedMultiRepoSetupPort['setup'];
  readonly refresh: (organizationId: string) => Promise<void>;
  readonly journal: SharedMultiRepoJournalStore;
  readonly now?: () => string;
  readonly reportError?: (error: unknown) => void;
}

export interface CoreSharedMultiRepoCreateModule {
  readonly module: RuntimeModule;
  readonly coordinator: SharedMultiRepoCoordinator;
  resumePending(caller: CanopyCallerDescriptor): Promise<void>;
}

const CREATE_DEFINITIONS = {
  ...CORE_SHARED_MULTI_REPO_RECOVERY_INSTRUCTIONS,
  [CORE_SHARED_MULTI_REPO_CREATE_OPERATION]:
    CORE_SHARED_MULTI_REPO_INSTRUCTIONS[
      CORE_SHARED_MULTI_REPO_CREATE_OPERATION
    ],
};

/**
 * Composes `core.workspace.sharedMultiRepo.create` over the canonical
 * `createSharedMultiRepoCoordinator` with peer-grant and desktop-caller gates.
 */
export function createCoreSharedMultiRepoCreateModule(
  options: CoreSharedMultiRepoCreateModuleOptions,
): CoreSharedMultiRepoCreateModule {
  const ports: SharedMultiRepoPorts = {
    identity: options.identity,
    authorize: options.authorize,
    inspect: options.inspect,
    create: options.create,
    setup: options.setup,
    refresh: options.refresh,
    journal: options.journal,
    now: options.now ?? ((): string => new Date().toISOString()),
    reportError: options.reportError ?? ((): void => undefined),
  };

  const coordinator = createSharedMultiRepoCoordinator(ports);

  const module = defineRuntimeModule({
    name: CORE_SHARED_MULTI_REPO_CREATE_OPERATION,
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CREATE_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.workspace.sharedMultiRepo.resumePending': async (_, context) => {
          requireSharedMultiRepoCreatePeer(context.caller);
          try {
            requireDesktopOrPairedCaller(context.caller);
            await coordinator.resumePending(context.caller);
            return { scheduled: true };
          } catch (error) {
            throw sharedMultiRepoCreateWireError(error);
          }
        },
        [CORE_SHARED_MULTI_REPO_CREATE_OPERATION]: async (
          params,
          context,
        ): Promise<SharedMultiRepoCreationStatus> => {
          requireSharedMultiRepoCreatePeer(context.caller);
          try {
            requireDesktopOrPairedCaller(context.caller);
            return await coordinator.create(context.caller, params);
          } catch (error) {
            throw sharedMultiRepoCreateWireError(error);
          }
        },
      },
      streams: {},
    },
  });

  return {
    module,
    coordinator,
    resumePending: (caller) => coordinator.resumePending(caller),
  };
}
