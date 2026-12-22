import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  isSameWorkspaceContext,
  parseWorkspaceContext,
  serializeWorkspaceContext,
  type WorkspaceContext,
  type WorkspaceContextBroadcast,
  type WorkspaceContextChangeReason,
  type WorkspaceContextOrganization,
  type WorkspaceContextState,
} from '@canopy/desktop-shared/types';
import { isWorkspaceContextOrganizationRole } from '@canopy/protocol/workspace-context';
import { writeFileAtomically } from './atomic-file';
import {
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from './canopy-cloud-account-store';
import { getWorkspaceContextFilePath } from './paths';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

export type {
  WorkspaceContextBroadcast,
  WorkspaceContextState,
} from '@canopy/desktop-shared/types';

/**
 * Main-owned, account-scoped selection of the navigation context: the user's
 * Personal projects or one organization's projects (CAN-2952, plan chapter 03
 * "Context and navigation").
 *
 * The context is a navigation fact only. Selecting an organization never
 * grants access or changes execution ownership. Telemetry snapshots this
 * selection at enqueue as a delivery ceiling (CAN-3278); every consumer still
 * re-derives authorization from live membership. What this service
 * guarantees:
 *
 * - One authority. Renderer windows read and switch through IPC and receive
 *   the same broadcast, so two windows can never disagree.
 * - Serialized switches with a monotonic `revision` per account, so a caller
 *   that passes the revision it last saw is rejected when it is stale.
 * - Persistence per account under `<dataDir>/workspace-context.json`. A
 *   different account never inherits another account's selection, and a
 *   signed-out account's selection survives for its next sign-in.
 * - Fallback to Personal whenever the selected organization is not a current
 *   membership: on restore, on a membership refresh that drops it
 *   (`departed`), and on sign-out or account change (`account-change`).
 */

const WORKSPACE_CONTEXT_FILE_VERSION = 1;

interface PersistedWorkspaceContextEntry {
  context: string;
  revision: number;
}

interface PersistedWorkspaceContextFile {
  version: number;
  byAccount: Record<string, PersistedWorkspaceContextEntry>;
}

export type WorkspaceContextErrorCode =
  | 'unknown-organization'
  | 'stale-revision';

export class WorkspaceContextError extends Error {
  readonly code: WorkspaceContextErrorCode;

  constructor(code: WorkspaceContextErrorCode, message: string) {
    super(message);
    this.name = 'WorkspaceContextError';
    this.code = code;
  }
}

export interface WorkspaceContextService {
  /** Load the account and the persisted selection. Idempotent. */
  initialize(): Promise<void>;
  getState(): WorkspaceContextState;
  /**
   * Switch context. Resolves with the new state (unchanged when the context
   * is already selected). Rejects with {@link WorkspaceContextError} when the
   * organization is not a current membership or `expectedRevision` is stale.
   */
  setContext(
    context: WorkspaceContext,
    expectedRevision?: number,
  ): Promise<WorkspaceContextState>;
  subscribe(listener: (state: WorkspaceContextBroadcast) => void): () => void;
  /** Resolves once every queued switch and account transition has settled. */
  whenIdle(): Promise<void>;
  /**
   * Runs `run` serialized against workspace context switches, account
   * changes, and rollout updates so callers can check selection and publish
   * state without a selection change landing mid-write.
   */
  withSelectionLock<T>(run: () => Promise<T>): Promise<T>;
  /**
   * Monotonic counter bumped on EVERY account event, including a sign-out and
   * sign-in that lands back on the same account id. A long operation captures
   * it once and re-checks before each side effect; the account id alone cannot
   * see a same-id transition.
   */
  accountEpoch(): number;
  /** The signed-in account's id as synced to the core, null signed out. */
  accountId(): string | null;
  /** Main-only resource mapping, never a switcher organization. */
  personalOrganizationId(): string | null;
  /** Terminal: stops retries and subscriptions, including a pending initialize. */
  dispose(): void;
}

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

async function readPersistedFile(): Promise<PersistedWorkspaceContextFile> {
  try {
    const raw = await readFile(getWorkspaceContextFilePath(), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return normalizePersistedFile(parsed);
  } catch {
    // Missing or corrupt state starts from Personal; nothing here is worth
    // failing startup over.
    return normalizePersistedFile(null);
  }
}

function accountKey(entry: CanopyCloudAccountEntry | null): string | null {
  // The store normalizes entries, but a partially written or legacy record can
  // still surface without an id; treat it as signed out rather than crash.
  const rawId = entry?.account?.id;
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  return id ? id : null;
}

/** Backoff for re-reading an account store that was unavailable at startup. */
const STARTUP_READ_RETRY_DELAYS_MS: readonly number[] = [
  2_000, 5_000, 15_000, 30_000, 60_000,
];

/** What startup learned about the account: a real answer, or nothing yet. */
type StartupAccountRead =
  | { kind: 'read'; entry: CanopyCloudAccountEntry | null }
  | { kind: 'unavailable' };

/**
 * Read the cloud account for startup, keeping "signed out" apart from "could
 * not read". Secure storage can be unavailable (a locked keychain, a corrupt
 * store); the context then starts from Personal WITHOUT adopting a sign-out,
 * and the account-change subscription delivers the real entry once the store
 * recovers. Startup never fails on it.
 */
async function readAccountForStartup(): Promise<StartupAccountRead> {
  try {
    const result = await readCanopyCloudAccountWithStatus({ cache: false });
    return result.status === 'ok'
      ? { kind: 'read', entry: result.entry }
      : { kind: 'unavailable' };
  } catch {
    return { kind: 'unavailable' };
  }
}

function organizationsOf(
  entry: CanopyCloudAccountEntry | null,
): WorkspaceContextOrganization[] {
  return (entry?.organizations ?? []).map((organization) => {
    // `role` reaches the summary with CAN-2940; until both land together it
    // is read structurally. Absent or unknown means the least privileged role
    // for the client; the server re-checks the real role on every operation.
    const raw: Record<string, unknown> = { ...organization };
    return {
      id: organization.id,
      name: organization.name,
      ...(typeof organization.logoUrl === 'string' &&
      organization.logoUrl.length > 0
        ? { logoUrl: organization.logoUrl }
        : {}),
      role: isWorkspaceContextOrganizationRole(raw.role) ? raw.role : 'MEMBER',
    };
  });
}

function isMember(
  context: WorkspaceContext,
  organizations: readonly WorkspaceContextOrganization[],
): boolean {
  return (
    context.kind === 'personal' ||
    organizations.some(
      (organization) => organization.id === context.organizationId,
    )
  );
}

export interface WorkspaceContextDaemonReconcile {
  reloadPersisted?: boolean;
  selection?: {
    context: WorkspaceContext;
    revision: number;
  };
  revisionFloor?: number;
  hasPriorAccount?: boolean;
}

export interface WorkspaceContextDaemonSyncParams {
  accountId: string | null;
  personalOrganizationId: string | null;
  organizations: WorkspaceContextOrganization[];
  organizationProjectsAvailable: boolean;
  reconcile?: WorkspaceContextDaemonReconcile;
}

export interface WorkspaceContextDaemonSnapshot {
  context: WorkspaceContext;
  revision: number;
  organizations: WorkspaceContextOrganization[];
  accountEpoch: number;
}

export interface WorkspaceContextDaemonEvent extends WorkspaceContextDaemonSnapshot {
  readonly reason: WorkspaceContextChangeReason;
}

export interface WorkspaceContextDaemonSyncProvider {
  getSyncParams(): WorkspaceContextDaemonSyncParams;
  getFallbackGeneration(): number;
  /**
   * Main's current revision, which equals the daemon's once a sync has
   * applied: the revision a set without one is checked against (CAN-10139).
   */
  getRevision(): number;
  onDaemonSynced(
    snapshot: WorkspaceContextDaemonSnapshot,
    syncedFallbackGeneration: number,
  ): void;
  runSerialized<T>(task: () => Promise<T>): Promise<T>;
  onEvent(event: WorkspaceContextDaemonEvent): void;
}

export interface WorkspaceContextDaemonBridge {
  setContext(
    params: {
      readonly context: WorkspaceContext;
      readonly expectedRevision?: number;
    },
    inProcess: () => Promise<WorkspaceContextDaemonSnapshot>,
  ): Promise<WorkspaceContextDaemonSnapshot>;
  syncAccount(
    params: WorkspaceContextDaemonSyncParams,
    inProcess: () => Promise<WorkspaceContextDaemonSnapshot>,
  ): Promise<WorkspaceContextDaemonSnapshot>;
  registerSyncProvider(
    provider: WorkspaceContextDaemonSyncProvider,
  ): () => void;
  classifyError(error: unknown): WorkspaceContextErrorCode | null;
}

export interface WorkspaceContextServiceOptions {
  readonly daemonBridge?: WorkspaceContextDaemonBridge;
}

let defaultDaemonBridge: Promise<WorkspaceContextDaemonBridge> | null = null;

/**
 * Lazy-load the daemon route only when the service initializes or mutates
 * context, keeping `canopy-runtime` and `@canopy/core-runtime` out of the
 * static import graph of main-process modules that only read context state.
 */
function loadDefaultDaemonBridge(): Promise<WorkspaceContextDaemonBridge> {
  defaultDaemonBridge ??=
    import('../canopy-runtime/daemon-workspace-items-route').then(
      (route) => route.workspaceContextDaemonBridge,
    );
  return defaultDaemonBridge;
}

export function createWorkspaceContextService(
  options: WorkspaceContextServiceOptions = {},
): WorkspaceContextService {
  let accountId: string | null = null;
  /** Highest revision this process has handed out, across accounts. */
  let revisionFloor = 0;
  /** Signed-in accounts adopted so far; every later adoption is a transition. */
  let adoptedAccounts = 0;
  /** Pending retry of a startup read that found secure storage unavailable. */
  let startupRetry: ReturnType<typeof setTimeout> | null = null;
  /** Set by dispose(), so a retry read still in flight never re-arms. */
  let disposed = false;
  /**
   * Bumped on every account event the service processes. A startup retry
   * captures it before reading and discards its result when it moved, so a
   * read that raced a sign-in, sign-out, or account switch can never re-adopt
   * stale account state.
   */
  let accountGeneration = 0;
  /** Highest daemon-side account epoch already applied to this mirror. */
  let lastDaemonAccountEpoch = 0;
  /** True while an explicit syncAccount RPC from this service is in flight. */
  let syncingAccount = false;
  /**
   * Monotonic counter bumped whenever an in-process fallback commits a context
   * change or revision-fenced fallback while the daemon is unavailable. Stays
   * ahead of `reconciledFallbackGeneration` until a daemon `syncAccount`
   * reconciles the acknowledged state and revision floor.
   */
  let localFallbackGeneration = 0;
  let reconciledFallbackGeneration = 0;
  let state: WorkspaceContextState = {
    context: PERSONAL_WORKSPACE_CONTEXT,
    revision: 0,
    organizations: [],
  };
  /** Latest account memberships for daemon reconnect sync before state settles. */
  let syncedOrganizations: WorkspaceContextOrganization[] = [];
  let persistedFile: PersistedWorkspaceContextFile | null = null;
  const listeners = new Set<(state: WorkspaceContextBroadcast) => void>();
  // Every mutation (switch, account transition) runs on this chain so a
  // revision is assigned exactly once and in order across windows.
  let chain: Promise<unknown> = Promise.resolve();
  let initialized: Promise<void> | null = null;
  let unsubscribeAccount: (() => void) | null = null;
  let unsubscribeDaemonSync: (() => void) | null = null;
  let personalOrganizationId: string | null = null;

  function resolveDaemonBridge(): Promise<WorkspaceContextDaemonBridge> {
    return options.daemonBridge !== undefined
      ? Promise.resolve(options.daemonBridge)
      : loadDefaultDaemonBridge();
  }

  /**
   * CAN-2960: a build without organization projects (local-only) projects
   * the Personal context and no memberships to every consumer of this
   * service (renderer, telemetry, catalog, background bindings), whatever
   * selection is persisted; the stored selection is left untouched.
   */
  function projected(): WorkspaceContextState {
    return organizationProjectsAvailable()
      ? state
      : { ...state, context: PERSONAL_WORKSPACE_CONTEXT, organizations: [] };
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = chain.then(task, task);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function broadcast(reason: WorkspaceContextChangeReason): void {
    const payload: WorkspaceContextBroadcast = {
      ...projected(),
      accountEpoch: accountGeneration,
      reason,
    };
    listeners.forEach((listener) => {
      try {
        listener(payload);
      } catch {
        // A faulty subscriber must not break the switch for the others.
      }
    });
  }

  function snapshot(): WorkspaceContextDaemonSnapshot {
    const current = projected();
    return {
      context: current.context,
      revision: current.revision,
      organizations: [...current.organizations],
      accountEpoch: accountGeneration,
    };
  }

  function hasPendingFallbackSync(): boolean {
    return localFallbackGeneration > reconciledFallbackGeneration;
  }

  function buildSyncParams(
    organizations: readonly WorkspaceContextOrganization[],
    options: {
      readonly includeSelection?: boolean;
      readonly hadPriorAccount?: boolean;
    } = {},
  ): WorkspaceContextDaemonSyncParams {
    const base: WorkspaceContextDaemonSyncParams = {
      accountId,
      personalOrganizationId,
      organizations: organizations.map((organization) => ({
        id: organization.id,
        name: organization.name,
        ...(organization.logoUrl !== undefined
          ? { logoUrl: organization.logoUrl }
          : {}),
        role: organization.role,
      })),
      organizationProjectsAvailable: organizationProjectsAvailable(),
    };
    const pendingFallback = hasPendingFallbackSync();
    const hasPriorAccount =
      options.hadPriorAccount ?? (accountId === null && adoptedAccounts > 0);
    if (!pendingFallback && !hasPriorAccount && revisionFloor === 0) {
      return base;
    }
    return {
      ...base,
      reconcile: {
        ...(pendingFallback ? { reloadPersisted: true } : {}),
        revisionFloor,
        ...(hasPriorAccount ? { hasPriorAccount: true } : {}),
        ...(pendingFallback &&
        options.includeSelection !== false &&
        accountId !== null
          ? {
              selection: {
                context: state.context,
                revision: state.revision,
              },
            }
          : {}),
      },
    };
  }

  function applyDaemonSnapshot(
    daemonSnapshot: WorkspaceContextDaemonSnapshot,
    organizations: readonly WorkspaceContextOrganization[],
  ): void {
    state = {
      context: daemonSnapshot.context,
      revision: daemonSnapshot.revision,
      organizations: [...organizations],
    };
    revisionFloor = Math.max(revisionFloor, daemonSnapshot.revision);
    lastDaemonAccountEpoch = Math.max(
      lastDaemonAccountEpoch,
      daemonSnapshot.accountEpoch,
    );
    // The daemon owns workspace-context.json while reachable; drop any local
    // cached copy so a later in-process fallback reads the daemon's latest
    // persisted file from disk instead of restoring stale state.
    persistedFile = null;
  }

  function ensureDaemonSyncProvider(
    bridge: WorkspaceContextDaemonBridge,
  ): void {
    if (disposed || unsubscribeDaemonSync !== null) return;
    unsubscribeDaemonSync = bridge.registerSyncProvider({
      getSyncParams: () =>
        buildSyncParams(syncedOrganizations, { includeSelection: true }),
      getFallbackGeneration: () => localFallbackGeneration,
      getRevision: () => state.revision,
      onDaemonSynced: (daemonSnapshot, syncedFallbackGeneration) => {
        if (disposed) return;
        // Never rewind an acknowledged revision or overwrite a newer local
        // fallback that committed while this sync was in flight.
        if (
          syncedFallbackGeneration < localFallbackGeneration ||
          (accountId !== null && daemonSnapshot.revision < state.revision)
        ) {
          return;
        }
        reconciledFallbackGeneration = Math.max(
          reconciledFallbackGeneration,
          syncedFallbackGeneration,
        );
        const changed =
          daemonSnapshot.revision !== state.revision ||
          !isSameWorkspaceContext(daemonSnapshot.context, state.context);
        applyDaemonSnapshot(daemonSnapshot, state.organizations);
        if (changed) {
          broadcast('account-change');
        }
      },
      runSerialized: (task) => enqueue(task),
      onEvent: (event) => {
        // Single-writer invariant: Electron main is the only caller granted
        // workspace-context write/sync on the daemon (`peer && window === null`),
        // so dropping stream frames during an in-flight syncAccount or pending
        // local fallback cannot miss an external writer's update.
        if (disposed || syncingAccount || hasPendingFallbackSync()) return;
        const differs =
          event.revision !== state.revision ||
          !isSameWorkspaceContext(event.context, state.context);
        const newerDaemonEpoch = event.accountEpoch > lastDaemonAccountEpoch;
        if (
          event.revision > state.revision ||
          (event.revision === state.revision &&
            (newerDaemonEpoch ||
              (event.accountEpoch >= lastDaemonAccountEpoch && differs)))
        ) {
          const nextOrganizations = organizationProjectsAvailable()
            ? [...event.organizations]
            : state.organizations;
          applyDaemonSnapshot(event, nextOrganizations);
          if (differs || event.reason !== 'account-change') {
            broadcast(event.reason);
          }
        }
      },
    });
  }

  async function persist(): Promise<void> {
    if (!accountId) {
      return;
    }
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
    const filePath = getWorkspaceContextFilePath();
    try {
      await mkdir(dirname(filePath), { recursive: true });
      await writeFileAtomically(
        filePath,
        `${JSON.stringify(persistedFile, null, 2)}\n`,
        { mode: 0o600 },
      );
    } catch {
      // Persistence is best effort: the in-memory state is still authoritative
      // for this process, and the next successful write catches up.
    }
  }

  /** Replace the in-memory state for `entry`, restoring its persisted selection. */
  async function adoptAccount(
    entry: CanopyCloudAccountEntry | null,
  ): Promise<void> {
    const hadAdoptedAccount = adoptedAccounts > 0;
    accountId = accountKey(entry);
    personalOrganizationId = entry?.personalOrganizationId ?? null;
    const organizations = organizationsOf(entry);
    if (accountId) {
      adoptedAccounts += 1;
    }
    // Expose the incoming memberships to reconnect sync before awaiting the
    // daemon without exposing the previous account's context under the new
    // account's memberships.
    syncedOrganizations = organizations;
    state = {
      context: PERSONAL_WORKSPACE_CONTEXT,
      revision: state.revision,
      organizations,
    };

    let ranInProcess = false;
    const adoptInProcess =
      async (): Promise<WorkspaceContextDaemonSnapshot> => {
        ranInProcess = true;
        persistedFile ??= await readPersistedFile();
        const persisted = accountId
          ? persistedFile.byAccount[accountId]
          : undefined;
        const restored = persisted
          ? parseWorkspaceContext(persisted.context)
          : null;
        const restoredIsCurrent =
          restored !== null && isMember(restored, organizations);
        // Revisions are fenced across accounts within this process: an account
        // switch always moves past every revision handed out so far, so a switch
        // request minted under the previous account can never match by
        // coincidence and land on the new one.
        // Signed out has no revision space to fence: nothing persists and every
        // organization switch is rejected as an unknown membership. Every
        // account-to-account transition advances the fence, even from revision 0,
        // so a delayed request from the previous account can never match.
        const fencedRevision = accountId
          ? Math.max(
              persisted?.revision ?? 0,
              hadAdoptedAccount ? revisionFloor + 1 : 0,
            )
          : 0;
        state = {
          context: restoredIsCurrent ? restored : PERSONAL_WORKSPACE_CONTEXT,
          revision: fencedRevision,
          organizations,
        };
        revisionFloor = Math.max(revisionFloor, state.revision);
        if (
          restored !== null &&
          restored.kind === 'organization' &&
          !restoredIsCurrent
        ) {
          // The persisted selection names an organization the account no longer
          // belongs to. Record the fallback like the live departure path does, so
          // a membership that returns before the next restart cannot resurrect
          // the stale selection.
          state = { ...state, revision: state.revision + 1 };
          revisionFloor = Math.max(revisionFloor, state.revision);
          await persist();
        }
        // Any in-process account adoption leaves a live daemon client out of
        // date until the next syncAccount reconciles account state.
        localFallbackGeneration += 1;
        return snapshot();
      };

    syncingAccount = true;
    try {
      const bridge = await resolveDaemonBridge();
      ensureDaemonSyncProvider(bridge);
      const syncFallbackGeneration = localFallbackGeneration;
      const daemonSnapshot = await bridge.syncAccount(
        buildSyncParams(organizations, {
          includeSelection: false,
          hadPriorAccount: hadAdoptedAccount,
        }),
        adoptInProcess,
      );
      if (!ranInProcess) {
        reconciledFallbackGeneration = Math.max(
          reconciledFallbackGeneration,
          syncFallbackGeneration,
        );
        // Unconditionally adopt the daemon's settled snapshot for this account
        // transition, even when its revision equals a local counter.
        applyDaemonSnapshot(daemonSnapshot, organizations);
      }
    } catch {
      if (!ranInProcess) {
        await adoptInProcess();
      }
    } finally {
      syncingAccount = false;
    }
  }

  async function handleAccountChange(
    entry: CanopyCloudAccountEntry | null,
  ): Promise<void> {
    accountGeneration += 1;
    if (startupRetry) {
      // A real account event supersedes the startup read entirely.
      clearTimeout(startupRetry);
      startupRetry = null;
    }
    const nextAccountId = accountKey(entry);
    if (nextAccountId !== accountId) {
      await adoptAccount(entry);
      broadcast('account-change');
      return;
    }
    personalOrganizationId = entry?.personalOrganizationId ?? null;
    const organizations = organizationsOf(entry);
    syncedOrganizations = organizations;
    const previousContext = state.context;
    const departed = !isMember(previousContext, organizations);
    let ranInProcess = false;
    const updateInProcess =
      async (): Promise<WorkspaceContextDaemonSnapshot> => {
        ranInProcess = true;
        if (departed) {
          state = {
            context: PERSONAL_WORKSPACE_CONTEXT,
            revision: state.revision + 1,
            organizations,
          };
          revisionFloor = Math.max(revisionFloor, state.revision);
          await persist();
          localFallbackGeneration += 1;
          return snapshot();
        }
        state = { ...state, organizations };
        localFallbackGeneration += 1;
        return snapshot();
      };

    syncingAccount = true;
    try {
      const bridge = await resolveDaemonBridge();
      ensureDaemonSyncProvider(bridge);
      const syncFallbackGeneration = localFallbackGeneration;
      const daemonSnapshot = await bridge.syncAccount(
        buildSyncParams(organizations, { includeSelection: true }),
        updateInProcess,
      );
      if (!ranInProcess) {
        reconciledFallbackGeneration = Math.max(
          reconciledFallbackGeneration,
          syncFallbackGeneration,
        );
        applyDaemonSnapshot(daemonSnapshot, organizations);
      }
    } catch {
      if (!ranInProcess) {
        await updateInProcess();
      }
    } finally {
      syncingAccount = false;
    }

    if (departed) {
      broadcast('departed');
      return;
    }
    // The account event still advances accountGeneration. Publish it even
    // when the projected memberships are unchanged so renderers cannot keep
    // issuing requests from the preceding authority generation.
    broadcast('organizations');
  }

  /**
   * Secure storage that was unavailable at startup usually becomes readable
   * shortly after (keychain unlock, first-run migration). The account-change
   * subscription only fires on writes, so poll the read a bounded number of
   * times and adopt the entry through the normal account-change path once it
   * answers; give up quietly after the last attempt.
   */
  function scheduleStartupRetry(attempt: number): void {
    if (disposed || attempt >= STARTUP_READ_RETRY_DELAYS_MS.length) {
      return;
    }
    startupRetry = setTimeout(() => {
      startupRetry = null;
      const generation = accountGeneration;
      void readAccountForStartup().then((result) => {
        if (accountGeneration !== generation) {
          // An account event landed while the read was in flight; its state
          // is newer than anything this read can report.
          return;
        }
        if (result.kind === 'read') {
          void enqueue(() => {
            if (accountGeneration !== generation) return Promise.resolve();
            return handleAccountChange(result.entry);
          });
          return;
        }
        scheduleStartupRetry(attempt + 1);
      });
    }, STARTUP_READ_RETRY_DELAYS_MS[attempt]);
    startupRetry.unref?.();
  }

  return {
    initialize(): Promise<void> {
      initialized ??= enqueue(async () => {
        const startup = await readAccountForStartup();
        await adoptAccount(startup.kind === 'read' ? startup.entry : null);
        if (disposed) return;
        if (startup.kind === 'unavailable') {
          scheduleStartupRetry(0);
        }
        unsubscribeAccount = subscribeCanopyCloudAccountChanges((entry) => {
          void enqueue(() => handleAccountChange(entry));
        });
      });
      return initialized;
    },
    getState(): WorkspaceContextState {
      return projected();
    },
    setContext(context, expectedRevision): Promise<WorkspaceContextState> {
      return enqueue(async () => {
        let ranInProcess = false;
        const inProcess = async (): Promise<WorkspaceContextDaemonSnapshot> => {
          ranInProcess = true;
          if (!organizationProjectsAvailable()) {
            if (context.kind === 'personal') return snapshot();
            throw new WorkspaceContextError(
              'unknown-organization',
              'Organization projects are not available for this account yet.',
            );
          }
          if (
            expectedRevision !== undefined &&
            expectedRevision !== state.revision
          ) {
            throw new WorkspaceContextError(
              'stale-revision',
              `Workspace context changed elsewhere (expected revision ${expectedRevision}, current ${state.revision}).`,
            );
          }
          if (!isMember(context, state.organizations)) {
            throw new WorkspaceContextError(
              'unknown-organization',
              'That organization is not one of your current memberships.',
            );
          }
          if (isSameWorkspaceContext(context, state.context)) {
            return snapshot();
          }
          state = { ...state, context, revision: state.revision + 1 };
          revisionFloor = Math.max(revisionFloor, state.revision);
          await persist();
          localFallbackGeneration += 1;
          broadcast('switch');
          return snapshot();
        };
        const bridge = await resolveDaemonBridge();
        ensureDaemonSyncProvider(bridge);
        let next: WorkspaceContextDaemonSnapshot;
        try {
          next = await bridge.setContext(
            {
              context,
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            },
            inProcess,
          );
        } catch (error) {
          const code = bridge.classifyError(error);
          if (code !== null) {
            throw new WorkspaceContextError(
              code,
              error instanceof Error ? error.message : String(error),
            );
          }
          throw error;
        }
        if (!ranInProcess) {
          const changed =
            next.revision !== state.revision ||
            !isSameWorkspaceContext(next.context, state.context);
          applyDaemonSnapshot(next, state.organizations);
          if (changed) broadcast('switch');
        }
        return projected();
      });
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    whenIdle(): Promise<void> {
      return chain.then(() => undefined);
    },
    withSelectionLock<T>(run: () => Promise<T>): Promise<T> {
      return enqueue(run);
    },
    accountEpoch(): number {
      return accountGeneration;
    },
    accountId(): string | null {
      return accountId;
    },
    personalOrganizationId(): string | null {
      return organizationProjectsAvailable() ? personalOrganizationId : null;
    },
    dispose(): void {
      disposed = true;
      unsubscribeAccount?.();
      unsubscribeDaemonSync?.();
      if (startupRetry) {
        clearTimeout(startupRetry);
        startupRetry = null;
      }
      unsubscribeAccount = null;
      unsubscribeDaemonSync = null;
      listeners.clear();
    },
  };
}

let singleton: WorkspaceContextService | null = null;

export function getWorkspaceContextService(): WorkspaceContextService {
  singleton ??= createWorkspaceContextService();
  return singleton;
}

/**
 * Main-process list/search scoping context. A build without organization
 * projects returns `undefined`, keeping all-workspace behavior.
 */
export function getWorkspaceScopingContext(): WorkspaceContext | undefined {
  return organizationProjectsAvailable()
    ? getWorkspaceContextService().getState().context
    : undefined;
}

export function __resetWorkspaceContextServiceForTests(): void {
  singleton?.dispose();
  singleton = null;
}
