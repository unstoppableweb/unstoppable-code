import { readFile } from 'node:fs/promises';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  isSameWorkspaceContext,
  parseWorkspaceContext,
  type WorkspaceContext,
  type WorkspaceContextBroadcast,
  type WorkspaceContextChangeReason,
  type WorkspaceContextOrganization,
  type WorkspaceContextState,
} from '@canopy/desktop-shared/types';
import { isWorkspaceContextOrganizationRole } from '@canopy/protocol/workspace-context';
import { messageOwnerOf } from '@canopy/desktop-shared/lib/guest-account';
import {
  peekCanopyCloudAccount,
  peekCanopyCloudAccountIdentity,
  subscribeCanopyCloudAccountReads,
  subscribeCanopyCloudAccountConfirmations,
  readCanopyCloudAccountWithStatus,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from './canopy-cloud-account-store';
import { hasStoredCanopyCloudAccount } from './canopy-cloud-credential-port';
import { getWorkspaceContextFilePath } from './paths';
import { organizationProjectsAvailable } from '../local-only/hosted-features';

export type {
  WorkspaceContextBroadcast,
  WorkspaceContextState,
} from '@canopy/desktop-shared/types';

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
  initialize(): Promise<void>;
  getState(): WorkspaceContextState;
  setContext(
    context: WorkspaceContext,
    expectedRevision?: number,
  ): Promise<WorkspaceContextState>;
  subscribe(listener: (state: WorkspaceContextBroadcast) => void): () => void;
  whenIdle(): Promise<void>;
  withSelectionLock<T>(run: () => Promise<T>): Promise<T>;
  accountEpoch(): number;
  identityGeneration(): number;
  guestGeneration(): number | undefined;
  adoptedIdentity(): {
    identityGeneration: number;
    guestGeneration?: number;
    messageOwner?: string;
    messageOwnerEnrichedFrom?: string;
  };
  accountId(): string | null;
  accountUnavailable(): boolean;
  personalOrganizationId(): string | null;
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
    return normalizePersistedFile(null);
  }
}

const STARTUP_READ_RETRY_DELAYS_MS: readonly number[] = [
  2_000, 5_000, 15_000, 30_000, 60_000,
];

type AccountRead =
  | { kind: 'read'; entry: CanopyCloudAccountEntry | null }
  | { kind: 'unavailable' };

function accountKey(entry: CanopyCloudAccountEntry | null): string | null {
  const rawId = entry?.account?.id;
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  return id && id.length <= 512 ? id : null;
}

function identifiedEntry(
  entry: CanopyCloudAccountEntry | null,
): CanopyCloudAccountEntry | null {
  return accountKey(entry) === null ? null : entry;
}

function isUnidentified(entry: CanopyCloudAccountEntry | null): boolean {
  return entry !== null && accountKey(entry) === null;
}

async function readAccountForStartup(): Promise<AccountRead> {
  try {
    const result = await readCanopyCloudAccountWithStatus({ cache: false });
    if (result.status === 'ok') return { kind: 'read', entry: result.entry };
    return (await hasStoredCanopyCloudAccount())
      ? { kind: 'unavailable' }
      : { kind: 'read', entry: null };
  } catch {
    return { kind: 'unavailable' };
  }
}

function organizationsOf(
  entry: CanopyCloudAccountEntry | null,
): WorkspaceContextOrganization[] {
  return (entry?.organizations ?? []).map((organization) => {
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
  revisionFloor?: number;
  hasPriorAccount?: boolean;
}

export interface WorkspaceContextDaemonSyncParams {
  accountUnavailable?: boolean;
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
  getRevision(): number;
  onDaemonSynced(
    snapshot: WorkspaceContextDaemonSnapshot,
    syncedFallbackGeneration: number,
  ): void;
  runSerialized<T>(task: () => Promise<T>): Promise<T>;
  onEvent(event: WorkspaceContextDaemonEvent): void;
}

export interface WorkspaceContextDaemonBridge {
  setContext(params: {
    readonly context: WorkspaceContext;
    readonly expectedRevision?: number;
  }): Promise<WorkspaceContextDaemonSnapshot>;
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
  let accountUnavailable = false;
  let revisionFloor = 0;
  let adoptedAccounts = 0;
  let startupRetry: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let accountGeneration = 0;
  let identityGeneration = 0;
  let guestSignIn: { from: number; to: number } | undefined;
  let observedOwner: string | null | undefined;
  let unsubscribeRead: (() => void) | undefined;
  let unsubscribeConfirmation: (() => void) | undefined;
  let observations = 0;
  let adopted: ReturnType<WorkspaceContextService['adoptedIdentity']> = {
    identityGeneration,
  };
  let lastDaemonAccountEpoch = 0;
  let syncingAccount = false;
  let localFallbackGeneration = 0;
  let reconciledFallbackGeneration = 0;
  let state: WorkspaceContextState = {
    context: PERSONAL_WORKSPACE_CONTEXT,
    revision: 0,
    organizations: [],
  };
  let syncedOrganizations: WorkspaceContextOrganization[] = [];
  const listeners = new Set<(state: WorkspaceContextBroadcast) => void>();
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
      ...adopted,
      reason,
    };
    listeners.forEach((listener) => {
      try {
        listener(payload);
      } catch {}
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
    hadPriorAccount?: boolean,
  ): WorkspaceContextDaemonSyncParams {
    const base: WorkspaceContextDaemonSyncParams = {
      accountUnavailable,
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
    const hasPriorAccount =
      hadPriorAccount ?? (accountId === null && adoptedAccounts > 0);
    if (!hasPriorAccount && revisionFloor === 0) {
      return base;
    }
    return {
      ...base,
      reconcile: {
        revisionFloor,
        ...(hasPriorAccount ? { hasPriorAccount: true } : {}),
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
  }

  function ensureDaemonSyncProvider(
    bridge: WorkspaceContextDaemonBridge,
  ): void {
    if (disposed || unsubscribeDaemonSync !== null) return;
    unsubscribeDaemonSync = bridge.registerSyncProvider({
      getSyncParams: () => buildSyncParams(syncedOrganizations),
      getFallbackGeneration: () => localFallbackGeneration,
      getRevision: () => state.revision,
      onDaemonSynced: (daemonSnapshot, syncedFallbackGeneration) => {
        if (disposed) return;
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
        const moved = !isSameWorkspaceContext(
          daemonSnapshot.context,
          state.context,
        );
        const changed = daemonSnapshot.revision !== state.revision || moved;
        applyDaemonSnapshot(daemonSnapshot, state.organizations);
        if (changed) {
          broadcast(moved ? 'switch' : 'organizations');
        }
      },
      runSerialized: (task) => enqueue(task),
      onEvent: (event) => {
        if (disposed || syncingAccount || hasPendingFallbackSync()) return;
        const moved = !isSameWorkspaceContext(event.context, state.context);
        const differs = event.revision !== state.revision || moved;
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
            broadcast(
              !moved &&
                (event.reason === 'account-change' || event.reason === 'switch')
                ? 'organizations'
                : event.reason === 'account-change'
                  ? 'switch'
                  : event.reason,
            );
          }
        }
      },
    });
  }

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
        const persisted = accountId
          ? (await readPersistedFile()).byAccount[accountId]
          : undefined;
        const restored = persisted
          ? parseWorkspaceContext(persisted.context)
          : null;
        const restoredIsCurrent =
          restored !== null && isMember(restored, organizations);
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
          state = { ...state, revision: state.revision + 1 };
          revisionFloor = Math.max(revisionFloor, state.revision);
        }
        localFallbackGeneration += 1;
        return snapshot();
      };

    syncingAccount = true;
    try {
      const bridge = await resolveDaemonBridge();
      ensureDaemonSyncProvider(bridge);
      const syncFallbackGeneration = localFallbackGeneration;
      const daemonSnapshot = await bridge.syncAccount(
        buildSyncParams(organizations, hadAdoptedAccount),
        adoptInProcess,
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
        await adoptInProcess();
      }
    } finally {
      syncingAccount = false;
    }
  }

  function cachedOwner(): string | null | undefined {
    const held = peekCanopyCloudAccountIdentity?.();
    if (held === undefined) return undefined;
    if (held === null) return 'signed-out';
    return messageOwnerOf(peekCanopyCloudAccount(), true) ?? null;
  }

  function reconcileRead(entry: CanopyCloudAccountEntry | null): void {
    if (
      disposed ||
      adopted.messageOwner !== undefined ||
      messageOwnerOf(entry, entry !== null) === undefined
    )
      return;
    observe(entry, false);
  }

  function observe(
    entry: CanopyCloudAccountEntry | null,
    write: boolean,
    enrichedFrom?: string,
  ): void {
    observations += 1;
    const owner = messageOwnerOf(entry, entry !== null) ?? null;
    const confirmed =
      enrichedFrom !== undefined && enrichedFrom === observedOwner;
    const replacing =
      observedOwner === undefined
        ? write
        : (observedOwner !== owner && !confirmed) || (write && owner === null);
    const fromGuest =
      observedOwner?.startsWith('guest:') === true &&
      owner?.startsWith('account:') === true;
    observedOwner = owner;
    if (owner !== null) {
      unsubscribeRead?.();
      unsubscribeConfirmation?.();
    }
    if (replacing) {
      if (fromGuest)
        guestSignIn = { from: identityGeneration, to: identityGeneration + 1 };
      identityGeneration += 1;
    }
    const generation = identityGeneration;
    void enqueue(() =>
      handleAccountChange(
        entry,
        replacing,
        generation,
        confirmed ? enrichedFrom : undefined,
      ),
    );
  }

  async function handleAccountChange(
    held: CanopyCloudAccountEntry | null,
    replacing: boolean,
    generation: number,
    enrichedFrom?: string,
  ): Promise<void> {
    if (disposed) return;
    accountGeneration += 1;
    if (startupRetry) {
      clearTimeout(startupRetry);
      startupRetry = null;
    }
    accountUnavailable = isUnidentified(held);
    if (accountUnavailable) scheduleStartupRetry(0);
    const entry = identifiedEntry(held);
    const nextAccountId = accountKey(entry);
    const previousKey =
      enrichedFrom ??
      (generation === adopted.identityGeneration
        ? adopted.messageOwnerEnrichedFrom
        : undefined);
    const identity = {
      identityGeneration: generation,
      messageOwner: messageOwnerOf(held, held !== null),
      ...(guestSignIn?.to === generation && {
        guestGeneration: guestSignIn.from,
      }),
      ...(previousKey ? { messageOwnerEnrichedFrom: previousKey } : {}),
    };
    if (replacing || nextAccountId !== accountId) {
      await adoptAccount(entry);
      adopted = identity;
      broadcast(replacing ? 'account-change' : 'organizations');
      return;
    }
    personalOrganizationId = entry?.personalOrganizationId ?? null;
    const organizations = organizationsOf(entry);
    syncedOrganizations = organizations;
    const previousContext = state.context;
    const departed = !isMember(previousContext, organizations);
    let ranInProcess = false;
    const updateInProcess = (): Promise<WorkspaceContextDaemonSnapshot> => {
      ranInProcess = true;
      state = departed
        ? {
            context: PERSONAL_WORKSPACE_CONTEXT,
            revision: state.revision + 1,
            organizations,
          }
        : { ...state, organizations };
      revisionFloor = Math.max(revisionFloor, state.revision);
      localFallbackGeneration += 1;
      return Promise.resolve(snapshot());
    };

    syncingAccount = true;
    try {
      const bridge = await resolveDaemonBridge();
      ensureDaemonSyncProvider(bridge);
      const syncFallbackGeneration = localFallbackGeneration;
      const daemonSnapshot = await bridge.syncAccount(
        buildSyncParams(organizations),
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

    adopted = identity;
    if (departed) {
      broadcast('departed');
      return;
    }
    broadcast('organizations');
  }

  function changesAccount(entry: CanopyCloudAccountEntry | null): boolean {
    if (!isUnidentified(entry)) return true;
    const owner = messageOwnerOf(entry, true);
    return (
      (owner ?? null) !== observedOwner ||
      owner !== adopted.messageOwner ||
      accountId !== null
    );
  }

  function scheduleStartupRetry(attempt: number): void {
    if (disposed) return;
    if (startupRetry) clearTimeout(startupRetry);
    const index = Math.min(attempt, STARTUP_READ_RETRY_DELAYS_MS.length - 1);
    startupRetry = setTimeout(() => {
      startupRetry = null;
      const generation = observations;
      if (observedOwner === undefined) observedOwner = cachedOwner();
      void readAccountForStartup().then((result) => {
        if (disposed || observations !== generation) {
          return;
        }
        if (result.kind === 'read' && changesAccount(result.entry)) {
          observe(result.entry, false);
          return;
        }
        scheduleStartupRetry(index + 1);
      });
    }, STARTUP_READ_RETRY_DELAYS_MS[index]);
    startupRetry.unref?.();
  }

  return {
    initialize(): Promise<void> {
      if (initialized) return initialized;
      if (disposed) return Promise.resolve();
      observedOwner = cachedOwner();
      unsubscribeAccount = subscribeCanopyCloudAccountChanges(
        (entry, enrichedFrom) => {
          observe(entry, true, enrichedFrom);
        },
        { includeOwnerTransition: true },
      );
      unsubscribeRead = subscribeCanopyCloudAccountReads?.(reconcileRead);
      unsubscribeConfirmation = subscribeCanopyCloudAccountConfirmations?.(
        () => {
          if (cachedOwner() !== undefined)
            reconcileRead(peekCanopyCloudAccount());
        },
      );
      initialized = enqueue(async () => {
        if (disposed || observations) return;
        const startup = await readAccountForStartup();
        if (disposed || observations !== 0) return;
        if (startup.kind === 'read') {
          const owner =
            messageOwnerOf(startup.entry, startup.entry !== null) ?? null;
          if (observedOwner !== undefined && observedOwner !== owner)
            identityGeneration += 1;
          observedOwner = owner;
          if (owner !== null) {
            unsubscribeRead?.();
            unsubscribeConfirmation?.();
          }
        } else if (observedOwner === undefined) {
          observedOwner = cachedOwner();
        }
        const generation = identityGeneration;
        const held = startup.kind === 'read' ? startup.entry : null;
        accountUnavailable =
          startup.kind === 'unavailable' || isUnidentified(held);
        await adoptAccount(identifiedEntry(held));
        if (startup.kind === 'read')
          adopted = {
            identityGeneration: generation,
            messageOwner: messageOwnerOf(held, held !== null),
          };
        if (!disposed && !observations && accountUnavailable)
          scheduleStartupRetry(0);
      });
      return initialized;
    },
    getState(): WorkspaceContextState {
      return projected();
    },
    setContext(context, expectedRevision): Promise<WorkspaceContextState> {
      const pressed = { accountId, accountGeneration };
      return enqueue(async () => {
        if (
          pressed.accountGeneration !== accountGeneration &&
          pressed.accountId !== accountId
        ) {
          throw new WorkspaceContextError(
            'stale-revision',
            'The account changed while switching the workspace context.',
          );
        }
        const bridge = await resolveDaemonBridge();
        ensureDaemonSyncProvider(bridge);
        let next: WorkspaceContextDaemonSnapshot;
        try {
          next = await bridge.setContext({
            context,
            ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          });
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
        const changed =
          next.revision !== state.revision ||
          !isSameWorkspaceContext(next.context, state.context);
        applyDaemonSnapshot(next, state.organizations);
        if (changed) broadcast('switch');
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
    identityGeneration(): number {
      return identityGeneration;
    },
    guestGeneration(): number | undefined {
      return guestSignIn?.to === identityGeneration
        ? guestSignIn.from
        : undefined;
    },
    adoptedIdentity() {
      if (observedOwner === undefined) observedOwner = cachedOwner();
      return { ...adopted };
    },
    accountId(): string | null {
      return accountId;
    },
    accountUnavailable(): boolean {
      return accountUnavailable;
    },
    personalOrganizationId(): string | null {
      return organizationProjectsAvailable() ? personalOrganizationId : null;
    },
    dispose(): void {
      disposed = true;
      unsubscribeAccount?.();
      unsubscribeRead?.();
      unsubscribeConfirmation?.();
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

export function getWorkspaceScopingContext(): WorkspaceContext | undefined {
  return organizationProjectsAvailable()
    ? getWorkspaceContextService().getState().context
    : undefined;
}

export function __resetWorkspaceContextServiceForTests(): void {
  singleton?.dispose();
  singleton = null;
}
