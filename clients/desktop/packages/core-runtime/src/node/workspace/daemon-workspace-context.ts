import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CORE_WORKSPACE_CONTEXT_GRANTS,
  CORE_WORKSPACE_CONTEXT_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_CONTEXT_QUERY_DEFINITIONS,
  CORE_WORKSPACE_CONTEXT_SCHEMA_REVISIONS,
  CORE_WORKSPACE_CONTEXT_STREAM_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreWorkspaceContextChangeReason,
  type CoreWorkspaceContextEvent,
  type CoreWorkspaceContextOrganization,
  type CoreWorkspaceContextSelection,
  type CoreWorkspaceContextSnapshot,
  type CoreWorkspaceContextSyncAccountParams,
} from '@canopy/protocol/canopy-core';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  isSameWorkspaceContext,
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { IdentifierValidationError, validateId } from '../identifiers';
import {
  renameReplacing,
  type RenameReplacingOptions,
} from '../rename-replacing';

/*
 * CAN-9912: daemon-hosted account-scoped workspace navigation context
 * (`core.workspace.context.{get,set,syncAccount,events}`). Persists selections
 * under `<dataRoot>/workspace-context.json`, enforces monotonic per-account
 * revisions with cross-account fencing, and broadcasts changes to subscribers.
 */

const WORKSPACE_CONTEXT_FILE_VERSION = 1;

interface PersistedWorkspaceContextEntry {
  readonly context: string;
  readonly revision: number;
}

interface PersistedWorkspaceContextFile {
  readonly version: number;
  readonly byAccount: Readonly<Record<string, PersistedWorkspaceContextEntry>>;
}

export const CORE_WORKSPACE_CONTEXT_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [
  CORE_WORKSPACE_CONTEXT_GRANTS.read,
  CORE_WORKSPACE_CONTEXT_GRANTS.write,
  CORE_WORKSPACE_CONTEXT_GRANTS.sync,
];

export const CORE_WORKSPACE_CONTEXT_OPERATIONS: readonly string[] = [
  'core.workspace.context.get',
  'core.workspace.context.set',
  'core.workspace.context.syncAccount',
  'core.workspace.context.events',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePersistedFile(value: unknown): PersistedWorkspaceContextFile {
  const empty: PersistedWorkspaceContextFile = {
    version: WORKSPACE_CONTEXT_FILE_VERSION,
    byAccount: {},
  };
  if (
    !isRecord(value) ||
    value.version !== WORKSPACE_CONTEXT_FILE_VERSION ||
    !isRecord(value.byAccount)
  ) {
    return empty;
  }
  const byAccount: Record<string, PersistedWorkspaceContextEntry> = {};
  for (const [accountId, entry] of Object.entries(value.byAccount)) {
    if (
      isRecord(entry) &&
      typeof entry.context === 'string' &&
      parseWorkspaceContext(entry.context) !== null &&
      typeof entry.revision === 'number' &&
      Number.isInteger(entry.revision) &&
      entry.revision >= 0
    ) {
      byAccount[accountId] = {
        context: entry.context,
        revision: entry.revision,
      };
    }
  }
  return { version: WORKSPACE_CONTEXT_FILE_VERSION, byAccount };
}

function isMember(
  context: CoreWorkspaceContextSelection,
  organizations: readonly CoreWorkspaceContextOrganization[],
): boolean {
  return (
    context.kind === 'personal' ||
    organizations.some(
      (organization) => organization.id === context.organizationId,
    )
  );
}

async function writeJsonAtomically(
  filePath: string,
  payload: string,
  renameOptions: RenameReplacingOptions,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.workspace-context.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    await renameReplacing(tempPath, filePath, renameOptions);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface DaemonWorkspaceContextStore {
  get(): Promise<CoreWorkspaceContextSnapshot>;
  set(
    context: CoreWorkspaceContextSelection,
    expectedRevision?: number,
  ): Promise<CoreWorkspaceContextSnapshot>;
  syncAccount(
    input: CoreWorkspaceContextSyncAccountParams,
  ): Promise<CoreWorkspaceContextSnapshot>;
  subscribe(listener: (event: CoreWorkspaceContextEvent) => void): () => void;
  dispose(): void;
  /** The last `syncAccount`'s flag (CAN-9911 R1: the resource context guard). */
  organizationProjectsAvailable(): boolean;
  /** The account the last `syncAccount` named, null signed out (CAN-9911 R1). */
  accountId(): string | null;
  /**
   * Runs `work` on the context's queue with its current state (CAN-10242):
   * no sync, switch or set lands until `work` settles, so a scope `work`
   * checks still holds for the writes it makes. Keep `work` short.
   */
  hold<T>(
    work: (current: DaemonWorkspaceContextHeld) => Promise<T>,
  ): Promise<T>;
}

/** The context as one `hold` callback sees it, all read at the same point. */
export interface DaemonWorkspaceContextHeld {
  readonly snapshot: CoreWorkspaceContextSnapshot;
  /** Drawn when this store is created, once per core start (CAN-10242). */
  readonly instanceId: string;
  readonly accountId: string | null;
  readonly organizationProjectsAvailable: boolean;
}

export interface DaemonWorkspaceContextOptions {
  /** The canonical data root where `workspace-context.json` lives. */
  readonly dataRoot: string;
  /** The daemon host OS; `win32` retries a replacing rename (CAN-9905). */
  readonly os?: string | null;
  /** Optional rename override for tests. */
  readonly rename?: RenameReplacingOptions['rename'];
  /** Optional retry backoff delay override for tests. */
  readonly sleep?: RenameReplacingOptions['sleep'];
}

export function createDaemonWorkspaceContextStore({
  dataRoot,
  os = null,
  rename: renameFn,
  sleep,
}: DaemonWorkspaceContextOptions): DaemonWorkspaceContextStore {
  const renameOptions: RenameReplacingOptions = {
    platform: os,
    ...(renameFn ? { rename: renameFn } : {}),
    ...(sleep ? { sleep } : {}),
  };
  const filePath = join(dataRoot, 'workspace-context.json');
  const instanceId = randomUUID();
  let accountId: string | null = null;
  let organizationProjectsAvailable = true;
  let revisionFloor = 0;
  let adoptedAccounts = 0;
  let accountGeneration = 0;
  let state: {
    context: CoreWorkspaceContextSelection;
    revision: number;
    organizations: readonly CoreWorkspaceContextOrganization[];
  } = {
    context: PERSONAL_WORKSPACE_CONTEXT,
    revision: 0,
    organizations: [],
  };
  let persistedFile: PersistedWorkspaceContextFile | null = null;
  const listeners = new Set<(event: CoreWorkspaceContextEvent) => void>();
  let chain: Promise<unknown> = Promise.resolve();

  function projected(): CoreWorkspaceContextSnapshot {
    return organizationProjectsAvailable
      ? {
          context: state.context,
          revision: state.revision,
          organizations: [...state.organizations],
          accountEpoch: accountGeneration,
        }
      : {
          context: PERSONAL_WORKSPACE_CONTEXT,
          revision: state.revision,
          organizations: [],
          accountEpoch: accountGeneration,
        };
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = chain.then(task, task);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function broadcast(reason: CoreWorkspaceContextChangeReason): void {
    const event: CoreWorkspaceContextEvent = {
      ...projected(),
      reason,
    };
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // A faulty subscriber must not break context delivery for others.
      }
    }
  }

  async function readPersistedFile(): Promise<PersistedWorkspaceContextFile> {
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      return normalizePersistedFile(parsed);
    } catch {
      return normalizePersistedFile(null);
    }
  }

  async function persist(): Promise<void> {
    if (!accountId) return;
    const file = persistedFile ?? (await readPersistedFile());
    persistedFile = {
      version: WORKSPACE_CONTEXT_FILE_VERSION,
      byAccount: {
        ...file.byAccount,
        [accountId]: {
          context: serializeWorkspaceContext(state.context),
          revision: state.revision,
        },
      },
    };
    try {
      await writeJsonAtomically(
        filePath,
        `${JSON.stringify(persistedFile, null, 2)}\n`,
        renameOptions,
      );
    } catch {
      // Persistence is best-effort: in-memory state stays authoritative for
      // this daemon epoch, matching desktop WorkspaceContextService.
    }
  }

  async function adoptAccount(
    nextAccountId: string | null,
    organizations: readonly CoreWorkspaceContextOrganization[],
  ): Promise<void> {
    accountId = nextAccountId;
    persistedFile ??= await readPersistedFile();
    const persisted = accountId
      ? persistedFile.byAccount[accountId]
      : undefined;
    const restored = persisted
      ? parseWorkspaceContext(persisted.context)
      : null;
    const restoredIsCurrent =
      restored !== null && isMember(restored, organizations);
    const fencedRevision = accountId
      ? Math.max(
          persisted?.revision ?? 0,
          adoptedAccounts > 0 ? revisionFloor + 1 : revisionFloor,
        )
      : 0;
    if (accountId) {
      adoptedAccounts += 1;
    }
    state = {
      context: restoredIsCurrent ? restored : PERSONAL_WORKSPACE_CONTEXT,
      revision: fencedRevision,
      organizations: [...organizations],
    };
    revisionFloor = Math.max(revisionFloor, state.revision);
    if (
      restored !== null &&
      restored.kind === 'organization' &&
      !restoredIsCurrent
    ) {
      state = { ...state, revision: state.revision + 1 };
      revisionFloor = Math.max(revisionFloor, state.revision);
      await persist();
    } else if (
      accountId !== null &&
      fencedRevision > (persisted?.revision ?? 0)
    ) {
      // Persist the fenced revision so a daemon crash/restart after an account
      // roundtrip (e.g. A -> B -> A) restores the same revision rather than
      // rewinding to an older on-disk counter.
      await persist();
    }
  }

  return {
    get(): Promise<CoreWorkspaceContextSnapshot> {
      return chain.then(() => projected());
    },
    set(
      context: CoreWorkspaceContextSelection,
      expectedRevision?: number,
    ): Promise<CoreWorkspaceContextSnapshot> {
      if (context.kind === 'organization') {
        try {
          validateId(context.organizationId, 'organization id');
        } catch (error) {
          if (error instanceof IdentifierValidationError) {
            return Promise.reject(
              new CanopyOperationError(
                {
                  kind: 'invalid_argument',
                  code: 'core.workspace.context.invalidOrganizationId',
                  message: error.message,
                  retry: { kind: 'never' },
                },
                error,
              ),
            );
          }
          throw error;
        }
      }
      return enqueue(async () => {
        if (!organizationProjectsAvailable) {
          if (context.kind === 'personal') return projected();
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.workspace.context.unknownOrganization',
            message:
              'Organization projects are not available for this account yet.',
            retry: { kind: 'never' },
          });
        }
        if (
          expectedRevision !== undefined &&
          expectedRevision !== state.revision
        ) {
          throw new CanopyOperationError({
            kind: 'conflict',
            code: 'core.workspace.context.staleRevision',
            message: `Workspace context changed elsewhere (expected revision ${expectedRevision}, current ${state.revision}).`,
            retry: { kind: 'never' },
          });
        }
        if (!isMember(context, state.organizations)) {
          throw new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.workspace.context.unknownOrganization',
            message:
              'That organization is not one of your current memberships.',
            retry: { kind: 'never' },
          });
        }
        if (isSameWorkspaceContext(context, state.context)) {
          return projected();
        }
        state = { ...state, context, revision: state.revision + 1 };
        revisionFloor = Math.max(revisionFloor, state.revision);
        await persist();
        broadcast('switch');
        return projected();
      });
    },
    syncAccount(
      input: CoreWorkspaceContextSyncAccountParams,
    ): Promise<CoreWorkspaceContextSnapshot> {
      return enqueue(async () => {
        organizationProjectsAvailable = input.organizationProjectsAvailable;
        accountGeneration += 1;
        const normalizedAccountId =
          typeof input.accountId === 'string' && input.accountId.trim() !== ''
            ? input.accountId.trim()
            : null;
        const reconcile = input.reconcile;
        if (reconcile?.reloadPersisted) {
          persistedFile = await readPersistedFile();
        }
        if (reconcile?.revisionFloor !== undefined) {
          revisionFloor = Math.max(revisionFloor, reconcile.revisionFloor);
        }
        if (reconcile?.hasPriorAccount) {
          adoptedAccounts = Math.max(adoptedAccounts, 1);
        }
        if (
          normalizedAccountId !== null &&
          reconcile?.selection !== undefined
        ) {
          const { context: fallbackContext, revision: fallbackRevision } =
            reconcile.selection;
          const accountChanged = normalizedAccountId !== accountId;
          const hadPriorAccount = adoptedAccounts > 0;
          accountId = normalizedAccountId;
          if (accountChanged || adoptedAccounts === 0) {
            adoptedAccounts += 1;
          }
          const fallbackIsMember = isMember(
            fallbackContext,
            input.organizations,
          );
          const crossAccountFence =
            accountChanged && hadPriorAccount
              ? revisionFloor + 1
              : revisionFloor;
          const baseRevision = Math.max(
            accountChanged ? 0 : state.revision,
            fallbackRevision,
            crossAccountFence,
          );
          if (fallbackIsMember) {
            const keepDaemonSelection =
              !accountChanged &&
              state.revision > fallbackRevision &&
              isMember(state.context, input.organizations);
            state = {
              context: keepDaemonSelection ? state.context : fallbackContext,
              revision: baseRevision,
              organizations: [...input.organizations],
            };
            revisionFloor = Math.max(revisionFloor, state.revision);
            // Always persist the reconciled selection and revision, including
            // when `keepDaemonSelection` wins over a lower-revision fallback
            // written to disk or when `revisionFloor` advances the revision.
            await persist();
            broadcast(accountChanged ? 'account-change' : 'organizations');
            return projected();
          }
          state = {
            context: PERSONAL_WORKSPACE_CONTEXT,
            revision: baseRevision + 1,
            organizations: [...input.organizations],
          };
          revisionFloor = Math.max(revisionFloor, state.revision);
          await persist();
          broadcast(accountChanged ? 'account-change' : 'departed');
          return projected();
        }
        if (normalizedAccountId !== accountId || reconcile?.reloadPersisted) {
          await adoptAccount(normalizedAccountId, input.organizations);
          broadcast('account-change');
          return projected();
        }
        if (!isMember(state.context, input.organizations)) {
          state = {
            context: PERSONAL_WORKSPACE_CONTEXT,
            revision: Math.max(state.revision, revisionFloor) + 1,
            organizations: [...input.organizations],
          };
          revisionFloor = Math.max(revisionFloor, state.revision);
          await persist();
          broadcast('departed');
          return projected();
        }
        const nextRevision =
          accountId !== null ? Math.max(state.revision, revisionFloor) : 0;
        const revisionAdvanced = nextRevision > state.revision;
        state = {
          ...state,
          revision: nextRevision,
          organizations: [...input.organizations],
        };
        if (accountId !== null && revisionAdvanced) {
          await persist();
        }
        broadcast('organizations');
        return projected();
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    dispose(): void {
      listeners.clear();
    },
    organizationProjectsAvailable: () => organizationProjectsAvailable,
    accountId: () => accountId,
    hold: (work) =>
      enqueue(() =>
        work({
          snapshot: projected(),
          instanceId,
          accountId,
          organizationProjectsAvailable,
        }),
      ),
  };
}

const storeOfModule = new WeakMap<RuntimeModule, DaemonWorkspaceContextStore>();
/** The store a `createCoreWorkspaceContextModule` module serves (CAN-9911 R1). */
export const workspaceContextStoreOf = (
  module: RuntimeModule,
): DaemonWorkspaceContextStore | undefined => storeOfModule.get(module);

/**
 * `core.workspace.context.{get,set,syncAccount,events}` over the daemon's
 * workspace context store (CAN-9912).
 */
export function createCoreWorkspaceContextModule(
  options: DaemonWorkspaceContextOptions,
): RuntimeModule {
  const store = createDaemonWorkspaceContextStore(options);
  const module = defineRuntimeModule({
    name: 'core.workspace.context',
    plane: 'core',
    schemaRevisions: CORE_WORKSPACE_CONTEXT_SCHEMA_REVISIONS,
    services: [
      {
        name: 'core.workspace.context',
        plane: 'core',
        stop: {
          4: (): void => {
            store.dispose();
          },
        },
      },
    ],
    definitions: {
      queries: CORE_WORKSPACE_CONTEXT_QUERY_DEFINITIONS,
      instructions: CORE_WORKSPACE_CONTEXT_INSTRUCTION_DEFINITIONS,
      streams: CORE_WORKSPACE_CONTEXT_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {
        'core.workspace.context.get': (params) =>
          'revision' in params
            ? store.hold((current) =>
                Promise.resolve({
                  ...current.snapshot,
                  instanceId: current.instanceId,
                }),
              )
            : store.get(),
      },
      instructions: {
        'core.workspace.context.set': ({ context, expectedRevision }) =>
          store.set(context, expectedRevision),
        'core.workspace.context.syncAccount': (params) =>
          store.syncAccount(params),
      },
      streams: {
        'core.workspace.context.events': (_params, _context, sink) => {
          const unsubscribe = store.subscribe((event) => {
            sink.emit(event);
          });
          return Promise.resolve(unsubscribe);
        },
      },
    },
  });
  storeOfModule.set(module, store);
  return module;
}
