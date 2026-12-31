import type { SessionViewModel } from '@canopy/app-core';
import { resolveWorkspaceLayout } from '@canopy/protocol/remote-control/shell';
import type { RemoteControlSessionShellState as BrowserShellState } from '@/components/remote-control/remote-control-types';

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
      filePath: entry.relativePath,
    })),
    chatProjects: [],
  };
}
