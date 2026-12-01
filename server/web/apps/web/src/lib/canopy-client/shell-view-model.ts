import type { SessionViewModel } from '@canopy/app-core';
import { resolveWorkspaceLayout } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlSessionShellState as BrowserShellState } from '@/components/remote-control/remote-control-types';

/**
 * Bridge the browser-local `/state` projection (from
 * {@link hydrateShellStateFromStateResponse}) to the app-core
 * {@link SessionViewModel}.
 *
 * `SessionViewModel` is the *protocol* `RemoteControlSessionShellState`; the
 * browser-local shell shape has drifted to be structurally looser in a few
 * places (e.g. `workspaces[].type` optional vs. required) and carries an extra
 * streaming-only `completedCommandIds` the view-model omits. This aligns only
 * those divergent fields — filling required-but-locally-optional discriminants
 * with the runtime value (the `/state` server always populates them) or a safe
 * default — so we reuse the shared projection helper instead of duplicating it.
 *
 * TODO(CAN-742): reconcile the two `RemoteControlSessionShellState` declarations so
 * this alignment can collapse to identity.
 */
function mapRecordValues<TIn, TOut>(
  record: Record<string, TIn>,
  mapper: (value: TIn) => TOut,
): Record<string, TOut> {
  const result: Record<string, TOut> = {};
  for (const [key, value] of Object.entries(record)) {
    result[key] = mapper(value);
  }
  return result;
}

export function alignShellToSessionViewModel(
  shell: BrowserShellState,
): SessionViewModel {
  const { completedCommandIds: _ignored, ...rest } = shell;
  void _ignored;
  return {
    ...rest,
    workspaces: shell.workspaces.map((workspace) => ({
      ...workspace,
      type: workspace.type ?? 'single-repo',
      // REG-2819 ingestion boundary: resolve the layout axis once here, so no
      // downstream placement predicate has to fall back to `type` itself.
      layout: resolveWorkspaceLayout(workspace),
    })),
    worktrees: shell.worktrees,
    standaloneChats: shell.standaloneChats.map((chat) => ({
      ...chat,
      projectLocalId: chat.projectLocalId ?? '',
    })),
    scriptDescriptors: shell.scriptDescriptors.map((descriptor) => ({
      ...descriptor,
      scriptKey: descriptor.scriptKey ?? '',
    })),
    scriptRuns: shell.scriptRuns.map((run) => ({
      ...run,
      scriptKey: run.scriptKey ?? '',
    })),
    hookDescriptors: shell.hookDescriptors.map((descriptor) => ({
      ...descriptor,
      hookKey: descriptor.hookKey ?? '',
      triggerName: descriptor.triggerName ?? '',
    })),
    hookRuns: shell.hookRuns.map((run) => ({
      ...run,
      hookKey: run.hookKey ?? '',
      triggerName: run.triggerName ?? '',
    })),
    fileRoots: shell.fileRoots.map((root) => ({
      ...root,
      worktreeLocalId: root.worktreeLocalId ?? '',
    })),
    changedFiles: mapRecordValues(shell.changedFiles, (entry) => ({
      ...entry,
      worktreeLocalId: entry.worktreeLocalId ?? '',
    })),
    diffSnapshots: mapRecordValues(shell.diffSnapshots, (entry) => ({
      ...entry,
      filePath: entry.filePath ?? '',
    })),
    prStatuses: mapRecordValues(shell.prStatuses, (entry) => ({
      ...entry,
      worktreeLocalId: entry.worktreeLocalId ?? '',
    })),
    filePreviews: mapRecordValues(shell.filePreviews, (entry) => ({
      ...entry,
      // The browser-local preview entity keys the path as `relativePath`; the
      // view-model projection calls it `filePath`. Same value, different name.
      filePath: entry.relativePath,
    })),
    // The browser-local `/state` projection does not surface standalone chat
    // *projects*; default to empty until the home-screen adopt slice projects
    // them into the shared view-model.
    chatProjects: [],
  };
}
