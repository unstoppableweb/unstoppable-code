import {
  createWorkspaceSettingsCommands,
  ScriptHookSettingsRefusedError,
  type ScriptHookSettingsRefusal,
  type ScriptHookSettingsSource,
  type WorkspacePlanDetectionUpdateRequest,
  type WorkspaceScriptsUpdateRequest,
  type WorkspaceSettingsCommands,
} from '@canopy/core-runtime/node/w5/workspace-metadata/settings';
import type { W5WorkspaceCommandHost } from '@canopy/core-runtime/node/w5/workspace-metadata/ports';
import {
  decodeW5WorktreeHooksPausedOutcome,
  type W5WorktreeHooksPausedOutcome,
} from '@canopy/core-runtime/node/w5/worktree-outcome';
import {
  createWorktreeHookPauseCommand,
  type WorktreeHooksSetPausedRequest,
} from '@canopy/core-runtime/node/w5/workspace-metadata/hook-pause';
import type { WorktreeData } from '@canopy/desktop-shared/types';
import { normalizeHookInputMap } from '@canopy/desktop-shared/types';
import type { HookInputMap, HookOverrides } from '@canopy/desktop-shared/hooks';
import type { W5Resource } from '@canopy/desktop-shared/node/w5-commit-log';
import {
  bindHookContextsWithCapturedContext,
  captureBackgroundExecutionContext,
} from '../services/background-execution-context';
import {
  routeWorktreeHookPause,
  type HookPauseRouteCaller,
} from './daemon-hook-pause-route';
import { w5RecordReadPaths } from './paths';
import { isWritableScope, READ_ONLY_SCOPE_ERROR } from './read-only-scope';
import { validateId } from './validation';
import {
  checkW5ExpectedRevision,
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from './w5-boundary-operation';
import { withW5Commit } from './w5-commit-log-file-store';
import type { W5CommitOptions } from './w5-commit-scope';
import {
  createW5SingleDecisionOperation,
  wireW5Decode,
  withW5DecisionOnlyRetry,
  type W5WireDecisionCall,
} from './w5-single-decision-operation';
import {
  worktreeDataFromW5Outcome,
  w5WorktreeOutcomeFromRow,
} from './worktree-update';
import {
  desktopW5WireCommandHost,
  desktopW5WorkspaceCommandHost,
  desktopW5WorkspaceManifestEditor,
} from './w5-workspace-command-host';
import {
  readWorkspaceConfigDetailed,
  updateWorkspaceConfig,
  updateWorkspaceWorktrees,
  WorkspaceConfigUnreadableError,
} from './workspace-persistence';

export {
  ScriptHookSettingsRefusedError,
  type ScriptHookSettingsRefusal,
  type ScriptHookSettingsSource,
  type WorkspacePlanDetectionUpdateRequest,
  type WorkspaceScriptsChange,
  type WorkspaceScriptsUpdateRequest,
} from '@canopy/core-runtime/node/w5/workspace-metadata/settings';

export {
  normalizePausedHookKeys,
  type WorktreeHookPauseChange,
  type WorktreeHooksSetPausedRequest,
} from '@canopy/core-runtime/node/w5/workspace-metadata/hook-pause';

/**
 * A change to a workspace's persisted hook overrides
 * (`core.workspace.hooks.update`). `replace` sets the workspace-level hooks;
 * `repositories` replaces each named member repository's hooks and refuses
 * a repository the workspace does not have. An enabled pipeline or chat
 * action keeps the execution context it was bound to; a new one is bound to
 * the current one.
 */
export type WorkspaceHooksChange =
  | { kind: 'replace'; hooks: HookInputMap | undefined }
  | {
      kind: 'repositories';
      repos: ReadonlyArray<{ repoId: string; hooks: HookInputMap | undefined }>;
    };

/** `expectedRevision` is the workspace revision (`workspace:{id}`). */
export interface WorkspaceHooksUpdateRequest extends W5BoundaryOptions {
  workspaceId: string;
  change: WorkspaceHooksChange;
  source: ScriptHookSettingsSource;
}

export interface WorktreeHooksSetPausedOutcome {
  /** The persisted row after the change. */
  worktree: WorktreeData;
  /** The row's paused hook keys after the change, sorted. */
  pausedHookKeys: string[];
  /** False when the row already had this paused set; nothing was written. */
  changed: boolean;
}

function refuse(reason: ScriptHookSettingsRefusal, message: string): never {
  throw new ScriptHookSettingsRefusedError(reason, message);
}

/**
 * #7 and #26 (W5d2, CAN-5536): each call is a decision-only unit. #7's
 * context capture is a read in admission, and #26's list write stages no
 * sidecar before its decision (P14).
 */
const isSettingsRefusal = (error: unknown): boolean =>
  error instanceof ScriptHookSettingsRefusedError;

const runSettingsCommand = withW5DecisionOnlyRetry(
  createW5SingleDecisionOperation<ScriptHookSettingsSource>(isSettingsRefusal),
);

/** The runner for one call: a wire call's receipts name its principal. */
function settingsRunner(
  wire: W5WireDecisionCall<never> | undefined,
): typeof runSettingsCommand {
  return wire
    ? withW5DecisionOnlyRetry(
        createW5SingleDecisionOperation<ScriptHookSettingsSource>(
          isSettingsRefusal,
          wire,
        ),
      )
    : runSettingsCommand;
}

function workspaceResource(workspaceId: string): W5Resource {
  return { kind: 'workspace', workspaceId };
}

/** One commit of `workspace.json`, checking an optional workspace revision. */
function manifestCommit(
  options: W5CommitOptions,
  workspaceId: string,
  expectedRevision: number | undefined,
): W5CommitOptions {
  return {
    ...options,
    locks: [
      { kind: 'manifest', path: w5RecordReadPaths.manifest(workspaceId) },
    ],
    expectedRevisions: w5ExpectedRevision(
      workspaceResource(workspaceId),
      expectedRevision,
    ),
  };
}

function admitScope(workspaceId: string): void {
  validateId(workspaceId, 'workspaceId');
  if (!isWritableScope(workspaceId)) {
    refuse('read-only-scope', READ_ONLY_SCOPE_ERROR);
  }
}

/**
 * A missing manifest would read as the default configuration, of another
 * workspace type, so a settings change never creates one: it is refused
 * before anything is written.
 */
async function admitManifest(workspaceId: string): Promise<void> {
  const { authority } = await readWorkspaceConfigDetailed(workspaceId);
  if (authority === 'absent') {
    refuse(
      'configuration-unavailable',
      new WorkspaceConfigUnreadableError().message,
    );
  }
}

/**
 * Awaits one guarded read-modify-write of `workspace.json`, which runs in the
 * manifest write queue. An unreadable manifest is never replaced (CAN-3563):
 * the guarded write records its refusal diagnostic, and the refusal is
 * typed here. A failed write rejects with its own error and leaves the file
 * as it was.
 */
async function refuseUnreadableManifest(
  write: Promise<unknown>,
): Promise<void> {
  try {
    await write;
  } catch (error) {
    if (error instanceof WorkspaceConfigUnreadableError) {
      refuse('configuration-unavailable', error.message);
    }
    throw error;
  }
}

/** The desktop's settings commands, under `host`'s decisions and receipts. */
export function createDesktopWorkspaceSettingsCommands(
  host: W5WorkspaceCommandHost<ScriptHookSettingsSource>,
): WorkspaceSettingsCommands {
  return createWorkspaceSettingsCommands({
    ...host,
    manifest: desktopW5WorkspaceManifestEditor,
    isWritableScope: (workspaceId) => isWritableScope(workspaceId),
    readOnlyScopeMessage: READ_ONLY_SCOPE_ERROR,
  });
}

let settingsCommands: WorkspaceSettingsCommands | undefined;

function workspaceSettingsCommands(): WorkspaceSettingsCommands {
  settingsCommands ??= createDesktopWorkspaceSettingsCommands(
    desktopW5WorkspaceCommandHost<ScriptHookSettingsSource>(),
  );
  return settingsCommands;
}

/**
 * The typed in-process boundary of `core.workspace.scripts.update`
 * (CAN-3816): every script override edit, decided by the core-runtime
 * command. The renderer and portal saves (`project:save-scripts`,
 * `workspace:save-scripts`, `workspace:merge-scripts`,
 * `workspace:save-repo-scripts`, `portal.workspace.scripts.save`) reach it
 * through `core.script.definition.upsert` and `.delete` (CAN-5369). Script
 * execution stays in the scripts service.
 */
export async function updateWorkspaceScripts(
  request: WorkspaceScriptsUpdateRequest,
): Promise<void> {
  return workspaceSettingsCommands().updateScripts(request);
}

/**
 * The hooks a change names, normalized and without execution contexts: a
 * caller's context is never stored, and the bound one is host state, so
 * neither belongs to the request a key fingerprints.
 */
function admittedHooks(
  hooks: HookInputMap | undefined,
): HookOverrides | undefined {
  return bindHookContextsWithCapturedContext(
    normalizeHookInputMap(hooks),
    undefined,
    undefined,
  );
}

function admittedHooksChange(change: WorkspaceHooksChange): unknown {
  return change.kind === 'replace'
    ? { kind: change.kind, hooks: admittedHooks(change.hooks) }
    : {
        kind: change.kind,
        repos: change.repos.map((repo) => ({
          repoId: repo.repoId,
          hooks: admittedHooks(repo.hooks),
        })),
      };
}

/**
 * The typed in-process boundary of `core.workspace.hooks.update`: the
 * renderer's `project:save-hooks`, `workspace:save-hooks` and
 * `workspace:save-repo-hooks`. Hooks are bound to their execution context
 * inside the manifest write queue, from the stored hooks, so a binding is
 * never taken from a stale read. Inherited organization hook bindings are
 * recorded by the hook resolver in the same queue
 * (`internal.workspace.ownership.record`); scheduling and running hooks stay
 * in the hooks service. A keyed replay never captures the context again.
 * `wire` is the registered operation's wire call (W7b-1b).
 */
export async function updateWorkspaceHooks(
  request: WorkspaceHooksUpdateRequest,
  wire?: W5WireDecisionCall<void>,
): Promise<void> {
  const { workspaceId, change, expectedRevision } = request;
  admitScope(workspaceId);
  if (change.kind === 'repositories') {
    const repos: unknown = change.repos;
    if (!Array.isArray(repos)) {
      refuse('invalid-request', 'Invalid repository hooks.');
    }
    for (const update of change.repos) validateId(update.repoId, 'repoId');
  }
  return settingsRunner(wire)(
    {
      operation: 'core.workspace.hooks.update',
      source: request.source,
      idempotencyKey: request.idempotencyKey,
      parameters: () => ({ workspaceId, change: admittedHooksChange(change) }),
    },
    async () => {
      await admitManifest(workspaceId);
      const needsContext =
        change.kind === 'replace'
          ? change.hooks !== undefined
          : change.repos.some((repo) => repo.hooks !== undefined);
      return needsContext ? captureBackgroundExecutionContext() : undefined;
    },
    () => undefined,
    (context, options, save) => {
      async function stageWorkspaceHooks(): Promise<undefined> {
        await checkW5ExpectedRevision(
          workspaceResource(workspaceId),
          expectedRevision,
        );
        await refuseUnreadableManifest(
          updateWorkspaceConfig(workspaceId, (config, read): void => {
            if (read.authority === 'absent')
              refuse(
                'configuration-unavailable',
                new WorkspaceConfigUnreadableError().message,
              );
            if (change.kind === 'replace') {
              config.hooks = bindHookContextsWithCapturedContext(
                normalizeHookInputMap(change.hooks),
                config.hooks,
                context,
              );
              return;
            }
            for (const update of change.repos) {
              const repo = config.repos.find(
                (candidate) => candidate.id === update.repoId,
              );
              if (!repo) {
                refuse(
                  'not-found',
                  `Repo ${update.repoId} not found in project ${workspaceId}`,
                );
              }
              repo.hooks = bindHookContextsWithCapturedContext(
                normalizeHookInputMap(update.hooks),
                repo.hooks,
                context,
              );
            }
          }),
        );
        return save(undefined);
      }
      return withW5Commit(
        manifestCommit(options, workspaceId, expectedRevision),
        stageWorkspaceHooks,
      );
    },
  );
}

/**
 * The typed in-process boundary of `core.workspace.planDetection.update`:
 * the renderer's `workspace:save-plan-detection`, through the registered
 * operation (W7a). The configuration is normalized when written; an empty
 * one removes the key.
 */
export async function updateWorkspacePlanDetection(
  request: WorkspacePlanDetectionUpdateRequest,
): Promise<void> {
  return workspaceSettingsCommands().updatePlanDetection(request);
}

/**
 * The typed in-process boundary of `core.worktree.hooks.setPaused`: the
 * renderer's `worktree:set-paused-hooks`, the portal's `portal.hook.pause`
 * and `portal.hook.resume`, and the App Advisor `hook.pause` and
 * `hook.resume` actions. The change is applied to the latest row under the
 * worktree list lock in one write. A whole-sidebar save keeps the stored
 * paused set, so a stale snapshot never undoes a pause or brings a resumed
 * key back. Hook execution reads the set; it is not scheduled here.
 *
 * An optional row revision and key are checked in the same commit
 * (CAN-4370). A keyed attempt returns, and replays, the portable projection
 * of the row; a replacement set and a pause or resume of the same keys are
 * distinct requests. `wire` is the registered operation's wire call
 * (W7b-1b).
 */
export async function setWorktreeHooksPaused(
  request: WorktreeHooksSetPausedRequest,
  wire?: W5WireDecisionCall<W5WorktreeHooksPausedOutcome>,
  routeCaller?: HookPauseRouteCaller,
): Promise<WorktreeHooksSetPausedOutcome> {
  // A wired call's receipt and principal live in main, so it stays here.
  const routed = wire
    ? undefined
    : await routeWorktreeHookPause(request, routeCaller);
  if (routed)
    return {
      ...routed,
      worktree: {
        ...worktreeDataFromW5Outcome(request.workspaceId, routed.worktree),
        ...(routed.worktree.pausedHookKeys === undefined
          ? {}
          : { pausedHookKeys: routed.worktree.pausedHookKeys }),
      },
    };
  const host = wire
    ? desktopW5WireCommandHost<ScriptHookSettingsSource>(
        wire.principalId,
        wire.admitAddress ?? ((): Promise<void> => Promise.resolve()),
      )
    : desktopW5WorkspaceCommandHost<ScriptHookSettingsSource>();
  const { outcome, live } = await createWorktreeHookPauseCommand<WorktreeData>({
    ...host,
    worktrees: {
      edit: (workspaceId, update) =>
        updateWorkspaceWorktrees(workspaceId, update),
    },
    isWritableScope: (workspaceId) => isWritableScope(workspaceId),
    readOnlyScopeMessage: READ_ONLY_SCOPE_ERROR,
    outcomeRow: (row) => ({
      ...w5WorktreeOutcomeFromRow(row),
      ...(row.pausedHookKeys === undefined
        ? {}
        : { pausedHookKeys: row.pausedHookKeys }),
    }),
    decode: wireW5Decode(decodeW5WorktreeHooksPausedOutcome, wire),
  })(request);
  return {
    ...outcome,
    worktree:
      request.idempotencyKey === undefined && live !== undefined
        ? live
        : {
            ...worktreeDataFromW5Outcome(request.workspaceId, outcome.worktree),
            ...(outcome.worktree.pausedHookKeys === undefined
              ? {}
              : { pausedHookKeys: outcome.worktree.pausedHookKeys }),
          },
  };
}
