import type {
  SyncConflict as MemorySyncConflict,
  SyncControlResult as MemorySyncControlResult,
  SyncState as MemorySyncState,
  SyncHistory as MemorySyncHistoryResult,
  SyncPreview as MemorySyncPreviewResult,
  SyncSettingsPatch as MemorySyncSettingsPatch,
} from '@canopy/protocol/canopy-core';
import type {
  MemoryRevisionRecord,
  MemoryScopeRef,
  MemorySyncStateFile,
} from '@canopy/protocol/memory-sync';
import type {
  MemoryFirstEnableMergeRunner,
  MemorySyncControlResult as EngineResult,
  MemorySyncEngine,
} from '@canopy/memory-store/sync/engine';
import type { ProjectMemoryScopeDirectory } from '@canopy/memory-store/sync/project-scopes';
type MemorySyncUserScope = NonNullable<MemorySyncState['user']>;
type MemorySyncScopeState = MemorySyncUserScope['state'];
type MemorySyncAuthor = Extract<
  MemorySyncHistoryResult,
  { ok: true }
>['revisions'][number]['author'];
export type MemorySyncConflictAction = 'restore' | 'dismiss';
const USER_SCOPE: MemoryScopeRef = { kind: 'user' };
function latest(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  return left > right ? left : right;
}

/**
 * The error the latest pass recorded, if any. A pass pulls first and then
 * commits and pushes, so an error recorded before the last pull is from an
 * earlier pass and no longer current; the state file keeps it regardless.
 */
function currentProblem(state: MemorySyncStateFile | null): string | null {
  const error = state?.lastError ?? null;
  if (error === null) return null;
  const pulled = state?.lastPulledAt ?? null;
  return pulled === null || Date.parse(error.at) >= Date.parse(pulled)
    ? error.code
    : null;
}

async function userScope(
  engine: MemorySyncEngine,
): Promise<MemorySyncUserScope> {
  const status = engine
    .status()
    .scopes.find((scope) => scope.scope.kind === 'user');
  const state = await engine.scopeState(USER_SCOPE).catch(() => null);
  let scopeState: MemorySyncScopeState = 'not_started';
  if (status?.mode === 'needs_first_enable') scopeState = 'needs_first_enable';
  else if (state !== null) {
    scopeState =
      state.firstEnable !== null && state.firstEnable.state !== 'done'
        ? 'merging'
        : state.mode;
  }
  const preMergeRevision =
    state?.firstEnable?.state === 'done' &&
    state.firstEnable.preMergeRevision !== null &&
    state.firstEnable.preMergeRevision >= 1 &&
    state.baseRevision > state.firstEnable.preMergeRevision
      ? state.firstEnable.preMergeRevision
      : null;
  return {
    state: scopeState,
    lastSyncedAt: latest(
      state?.lastPulledAt ?? null,
      state?.lastPushedAt ?? null,
    ),
    waitingToSend: status?.queuedOps ?? 0,
    keptOnDevice: state?.localOnlyNoteIds.length ?? 0,
    conflicts: (state?.conflicts ?? []).map((conflict) => ({
      path: conflict.path,
      detectedAt: conflict.detectedAt,
      reason: conflict.reason,
      merged: conflict.autoNotesQueued === true,
    })),
    preMergeRevision,
    problem: engine.status().retrying ? 'offline' : currentProblem(state),
  };
}

/** The ten memory sync controls, bound to one daemon's engine. */
export interface MemoryControls {
  getMemorySyncState(): Promise<MemorySyncState>;
  updateMemorySyncSettings(
    patch: MemorySyncSettingsPatch,
  ): Promise<MemorySyncControlResult>;
  previewMemorySyncMerge(
    workspaceId?: string,
  ): Promise<MemorySyncPreviewResult>;
  applyMemorySyncMerge(
    previewId: string,
    workspaceId?: string,
  ): Promise<MemorySyncControlResult>;
  readMemorySyncConflict(path: string): Promise<MemorySyncConflict | null>;
  settleMemorySyncConflict(
    path: string,
    action: MemorySyncConflictAction,
  ): Promise<MemorySyncControlResult>;
  listMemorySyncHistory(
    before: number | null,
  ): Promise<MemorySyncHistoryResult>;
  restoreMemorySyncRevision(revision: number): Promise<MemorySyncControlResult>;
  deleteMemorySyncFromCloud(): Promise<MemorySyncControlResult>;
  setMemorySyncProjectMemory(
    workspaceId: string,
    keepOnThisComputer: boolean,
  ): Promise<MemorySyncControlResult>;
}

export function memoryControls({
  currentMemorySyncEngine,
  availability,
  projectDirectory,
  refreshBindings,
  mergeRunner,
}: {
  currentMemorySyncEngine: () => MemorySyncEngine | null;
  availability: () => MemorySyncState['availability'];
  projectDirectory: ProjectMemoryScopeDirectory;
  refreshBindings: () => Promise<void>;
  mergeRunner: (
    workspaceId: string | undefined,
  ) => MemoryFirstEnableMergeRunner;
}): MemoryControls {
  const syncingEngine = currentMemorySyncEngine;
  interface WorkspaceProjectMemory {
    workspaceId: string;
    projectId: string;
    mode: 'sync' | 'device_only' | null;
    state: 'sync' | 'device_only' | 'stopped';
    reason: 'private_memory' | 'detached' | 'moved' | 'kept_on_device' | null;
    changeable: boolean;
  }

  type WorkspaceProjectMemoryModeResult =
    | { ok: true; memory: WorkspaceProjectMemory }
    | {
        ok: false;
        reason:
          | 'off'
          | 'not_bound'
          | 'private_memory'
          | 'not_syncing'
          | 'sync_disabled'
          | 'failed';
      };

  function workspaceProjectMemory(
    workspaceId: string,
  ): WorkspaceProjectMemory | null {
    const current = syncingEngine();
    if (current === null) return null;
    const target = projectDirectory
      .targets(current.accountId)
      .find((entry) => entry.workspaceId === workspaceId);
    if (target === undefined) return null;
    const mode = current.projectMode(target.scope.projectId);
    const keptHere = target.mode === 'sync' && mode === 'device_only';
    return {
      workspaceId,
      projectId: target.scope.projectId,
      mode,
      state: keptHere ? 'device_only' : target.mode,
      reason: keptHere ? 'kept_on_device' : target.reason,
      changeable: target.mode === 'sync',
    };
  }

  /**
   * Every workspace bound to a cloud project of the signed-in account, with
   * its project memory as {@link workspaceProjectMemory} answers it. Empty
   * while sync is off or signed out. Synchronous and free of I/O: the
   * bindings are the ones the last pass or binding event read.
   */
  function listWorkspaceProjectMemory(): WorkspaceProjectMemory[] {
    const current = syncingEngine();
    if (current === null) return [];
    return projectDirectory
      .targets(current.accountId)
      .flatMap(({ workspaceId }) => {
        const memory = workspaceProjectMemory(workspaceId);
        return memory === null ? [] : [memory];
      });
  }

  /**
   * The project scope a workspace is bound to, its binding read again, or
   * null when no single workspace of the signed-in account maps to one. The
   * caller addresses a project scope by its workspace, so the project a
   * control acts on is always the one the workspace names now.
   */
  async function freshWorkspaceProjectScope(
    workspaceId: string,
  ): Promise<MemoryScopeRef | null> {
    if (syncingEngine() === null) return null;
    await refreshBindings();
    const current = syncingEngine();
    if (current === null) return null;
    return (
      projectDirectory
        .targets(current.accountId)
        .find((entry) => entry.workspaceId === workspaceId)?.scope ?? null
    );
  }

  /**
   * Sets "keep memory on this device" (`device_only`) or sync for the cloud
   * project a workspace is bound to, for the signed-in account on every
   * device. Reads the workspace's binding fresh first, and refuses while sync
   * is off, the workspace is bound to no project of the account, its private
   * memory decides, or its binding no longer syncs.
   */
  async function setWorkspaceProjectMemoryMode(
    workspaceId: string,
    mode: 'sync' | 'device_only',
  ): Promise<WorkspaceProjectMemoryModeResult> {
    const session = syncingEngine();
    if (session === null) return { ok: false, reason: 'off' };
    await refreshBindings();
    const current = syncingEngine();
    if (current !== session) return { ok: false, reason: 'off' };
    const target = projectDirectory
      .targets(current.accountId)
      .find((entry) => entry.workspaceId === workspaceId);
    if (target === undefined) return { ok: false, reason: 'not_bound' };
    if (target.reason === 'private_memory') {
      return { ok: false, reason: 'private_memory' };
    }
    if (target.mode !== 'sync') return { ok: false, reason: 'not_syncing' };
    const result = await current.setProjectMode(target.scope.projectId, mode);
    if (!result.ok) {
      return {
        ok: false,
        reason: result.failure.kind === 'paused' ? 'sync_disabled' : 'failed',
      };
    }
    const memory = workspaceProjectMemory(workspaceId);
    return memory === null
      ? { ok: false, reason: 'off' }
      : { ok: true, memory };
  }

  /**
   * The bound projects' memory, as the switch and the project's own merge
   * review show it (design §22), or none while sync is off for the account:
   * a per-project choice means nothing then, and the panel offers no switch.
   * `needsFirstEnable` comes from the engine's scope status, so building this
   * state reads no files.
   */
  function projectMemory(
    engine: MemorySyncEngine,
  ): MemorySyncState['projects'] {
    if (engine.accountSettings()?.settings.enabled !== true) return [];
    const awaiting = new Set(
      engine
        .status()
        .scopes.filter(
          (scope) =>
            scope.scope.kind === 'project' &&
            (scope.mode === 'needs_first_enable' ||
              scope.mode === 'deleted_in_cloud'),
        )
        .map((scope) =>
          scope.scope.kind === 'project' ? scope.scope.projectId : '',
        ),
    );
    return listWorkspaceProjectMemory().map((memory) => ({
      workspaceId: memory.workspaceId,
      mode: memory.mode,
      state: memory.state,
      reason: memory.reason,
      changeable: memory.changeable,
      needsFirstEnable: awaiting.has(memory.projectId),
    }));
  }

  async function getMemorySyncState(): Promise<MemorySyncState> {
    const offered = availability();
    const engine = offered === 'available' ? currentMemorySyncEngine() : null;
    if (engine === null) {
      return {
        availability: offered,
        connection: null,
        settings: null,
        user: null,
        projects: [],
        deviceLabel: null,
      };
    }
    const account = engine.accountSettings();
    return {
      availability: offered,
      connection: engine.status().state,
      settings:
        account === null
          ? null
          : {
              enabled: account.settings.enabled,
              userScope: account.settings.userScope,
              defaultProjectScope: account.settings.defaultProjectScope,
              serverConsolidation: account.settings.serverConsolidation,
              serverConsolidationAvailable:
                account.policy.serverConsolidationAvailable,
            },
      user: await userScope(engine),
      projects: projectMemory(engine),
      deviceLabel: engine.deviceLabel,
    };
  }

  async function withState(
    result: EngineResult<unknown>,
  ): Promise<MemorySyncControlResult> {
    const state = await getMemorySyncState();
    return result.ok
      ? { ok: true, state }
      : { ok: false, code: result.code, state };
  }

  function engineOrRefusal(): MemorySyncEngine | { ok: false; code: string } {
    return (
      currentMemorySyncEngine() ?? { ok: false, code: 'not_running' as const }
    );
  }

  async function updateMemorySyncSettings(
    patch: MemorySyncSettingsPatch,
  ): Promise<MemorySyncControlResult> {
    const engine = engineOrRefusal();
    if ('ok' in engine) return withState(engine);
    return withState(await engine.updateSettings(patch));
  }

  /**
   * The scope a control acts on: the user scope, or the cloud project the
   * workspace is bound to, resolved from its binding read again (design §22).
   * `not_bound` refuses a workspace that maps to no project scope now, so a
   * project unbound or relinked during a review never sends its memory.
   */
  async function controlScope(
    workspaceId: string | undefined,
  ): Promise<MemoryScopeRef | { ok: false; code: string }> {
    if (workspaceId === undefined) return USER_SCOPE;
    return (
      (await freshWorkspaceProjectScope(workspaceId)) ?? {
        ok: false,
        code: 'not_bound' as const,
      }
    );
  }

  async function previewMemorySyncMerge(
    workspaceId?: string,
  ): Promise<MemorySyncPreviewResult> {
    const engine = engineOrRefusal();
    if ('ok' in engine) return engine;
    const scope = await controlScope(workspaceId);
    if ('ok' in scope) return scope;
    const result = await engine.previewFirstEnable(
      scope,
      mergeRunner(workspaceId),
    );
    return result.ok ? { ok: true, preview: result.value } : result;
  }

  async function applyMemorySyncMerge(
    previewId: string,
    workspaceId?: string,
  ): Promise<MemorySyncControlResult> {
    const engine = engineOrRefusal();
    if ('ok' in engine) return withState(engine);
    const scope = await controlScope(workspaceId);
    if ('ok' in scope) return withState(scope);
    const result = await engine.applyFirstEnable(scope, previewId);
    const state = await withState(result);
    return state.ok && result.ok
      ? { ...state, refusedNotes: result.value.refusedNotes }
      : state;
  }

  /**
   * Sets a bound project's "keep memories on this computer" switch for the
   * account, on every computer. The host reads the workspace's binding again
   * and refuses while the project is not bound, its Private memory decides,
   * or its binding no longer syncs.
   */
  async function setMemorySyncProjectMemory(
    workspaceId: string,
    keepOnThisComputer: boolean,
  ): Promise<MemorySyncControlResult> {
    const result = await setWorkspaceProjectMemoryMode(
      workspaceId,
      keepOnThisComputer ? 'device_only' : 'sync',
    );
    const state = await getMemorySyncState();
    return result.ok
      ? { ok: true, state }
      : { ok: false, code: result.reason, state };
  }

  async function readMemorySyncConflict(
    path: string,
  ): Promise<MemorySyncConflict | null> {
    const engine = currentMemorySyncEngine();
    return engine === null ? null : engine.readConflict(USER_SCOPE, path);
  }

  async function settleMemorySyncConflict(
    path: string,
    action: MemorySyncConflictAction,
  ): Promise<MemorySyncControlResult> {
    const engine = engineOrRefusal();
    if ('ok' in engine) return withState(engine);
    return withState(await engine.settleConflict(USER_SCOPE, path, action));
  }

  function author(record: MemoryRevisionRecord): MemorySyncAuthor {
    switch (record.holder.kind) {
      case 'desktop':
        return { kind: 'computer', name: record.holder.deviceLabel };
      case 'cloud':
        return { kind: 'cloud' };
      case 'web':
        return { kind: 'web' };
    }
  }

  async function listMemorySyncHistory(
    before: number | null,
  ): Promise<MemorySyncHistoryResult> {
    const engine = engineOrRefusal();
    if ('ok' in engine) return engine;
    const result = await engine.listHistory(USER_SCOPE, before);
    if (!result.ok) return result;
    return {
      ok: true,
      revisions: result.value.revisions.map((record) => ({
        revision: record.revision,
        kind: record.kind,
        committedAt: record.committedAt,
        author: author(record),
        changedDocuments: record.changedPaths.length,
        consumedNotes: record.consumedNoteCount,
        restoredFromRevision: record.restoredFromRevision,
      })),
      nextBefore: result.value.nextBefore,
      currentRevision: result.value.baseRevision,
    };
  }

  async function restoreMemorySyncRevision(
    revision: number,
  ): Promise<MemorySyncControlResult> {
    const engine = engineOrRefusal();
    if ('ok' in engine) return withState(engine);
    return withState(await engine.restoreRevision(USER_SCOPE, revision));
  }

  async function deleteMemorySyncFromCloud(): Promise<MemorySyncControlResult> {
    const engine = engineOrRefusal();
    if ('ok' in engine) return withState(engine);
    const result = await engine.deleteFromCloud();
    if (result.ok) await engine.syncNow();
    return withState(result);
  }

  return {
    getMemorySyncState,
    updateMemorySyncSettings,
    previewMemorySyncMerge,
    applyMemorySyncMerge,
    readMemorySyncConflict,
    settleMemorySyncConflict,
    listMemorySyncHistory,
    restoreMemorySyncRevision,
    deleteMemorySyncFromCloud,
    setMemorySyncProjectMemory,
  };
}
