import type {
  ScriptRunLogRef,
  ScriptRunLogSnapshotResult,
} from '@canopy/core-runtime/node/script/execution';
import { desktopScriptWorker } from './script-runner';

export type { ScriptRunLogRef, ScriptRunLogSnapshotResult };

export function deleteScriptRunLogsForWorktree(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  return desktopScriptWorker.logs.deleteWorktree(projectId, worktreeId);
}

export function snapshotScriptRunLog(args: {
  ref: ScriptRunLogRef;
  targetPath: string;
}): Promise<ScriptRunLogSnapshotResult> {
  return desktopScriptWorker.logs.snapshot(args);
}
