import {
  createWorkspaceSettingsCommands,
  type ScriptHookSettingsSource,
  type WorkspaceHooksUpdateRequest,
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
import { captureBackgroundExecutionContext } from '../services/background-execution-context';
import {
  routeWorktreeHookPause,
  type HookPauseRouteCaller,
} from './daemon-hook-pause-route';
import {
  routeWorkspaceHooksUpdate,
  type HookSettingsRouteCaller,
} from './daemon-hook-settings-route';
import {
  routeWorkspaceScriptsUpdate,
  type WorkspaceScriptsRouteCaller,
} from './daemon-workspace-scripts-route';
import { isWritableScope, READ_ONLY_SCOPE_ERROR } from './read-only-scope';
import {
  wireW5Decode,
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
import { updateWorkspaceWorktrees } from './workspace-persistence';

export {
  ScriptHookSettingsRefusedError,
  type ScriptHookSettingsRefusal,
  type ScriptHookSettingsSource,
  type WorkspaceHooksChange,
  type WorkspaceHooksUpdateRequest,
  type WorkspacePlanDetectionUpdateRequest,
  type WorkspaceScriptsChange,
  type WorkspaceScriptsUpdateRequest,
} from '@canopy/core-runtime/node/w5/workspace-metadata/settings';

export {
  normalizePausedHookKeys,
  type WorktreeHookPauseChange,
  type WorktreeHooksSetPausedRequest,
} from '@canopy/core-runtime/node/w5/workspace-metadata/hook-pause';

export interface WorktreeHooksSetPausedOutcome {
  /** The persisted row after the change. */
  worktree: WorktreeData;
  /** The row's paused hook keys after the change, sorted. */
  pausedHookKeys: string[];
  /** False when the row already had this paused set; nothing was written. */
  changed: boolean;
}

/** Main's selected navigation context, read once its switches settle. */
export function captureDesktopHookExecutionContext(): Promise<
  string | undefined
> {
  return captureBackgroundExecutionContext();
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
    normalizeHookInputMap,
    captureHookExecutionContext: captureDesktopHookExecutionContext,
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
 *
 * On a selected host the local window's own save runs on the daemon instead
 * (CAN-9912); every other caller stays here.
 */
export async function updateWorkspaceScripts(
  request: WorkspaceScriptsUpdateRequest,
  routeCaller?: WorkspaceScriptsRouteCaller,
): Promise<void> {
  if (routeCaller !== undefined) {
    const routed = await routeWorkspaceScriptsUpdate(request, routeCaller);
    if (routed) return;
  }
  return workspaceSettingsCommands().updateScripts(request);
}

/**
 * The typed in-process boundary of `core.workspace.hooks.update`: the
 * renderer's `project:save-hooks`, `workspace:save-hooks` and
 * `workspace:save-repo-hooks`, decided by the core-runtime command. On a
 * selected host the local window's own save runs on the daemon instead
 * (CAN-4413); every other caller, and a wired call whose receipt lives in
 * main, stays here. `wire` is the registered operation's wire call (W7b-1b).
 */
export async function updateWorkspaceHooks(
  request: WorkspaceHooksUpdateRequest,
  wire?: W5WireDecisionCall<void>,
  routeCaller?: HookSettingsRouteCaller,
): Promise<void> {
  const routed = wire
    ? false
    : await routeWorkspaceHooksUpdate(request, routeCaller);
  if (routed) return;
  const host = wire
    ? desktopW5WireCommandHost<ScriptHookSettingsSource>(
        wire.principalId,
        wire.admitAddress ?? ((): Promise<void> => Promise.resolve()),
      )
    : desktopW5WorkspaceCommandHost<ScriptHookSettingsSource>();
  return createDesktopWorkspaceSettingsCommands(host).updateHooks(request);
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
