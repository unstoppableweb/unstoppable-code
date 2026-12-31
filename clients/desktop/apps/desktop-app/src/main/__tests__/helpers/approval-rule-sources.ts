import {
  createNodeApprovalsFileIo,
  createWorkspaceApprovalsStore,
} from '@canopy/core-runtime/node/agent/approvals';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { approvalRuleRevisions } from '../../approvals/live-approval-modes';
import { getChatWorkspaceRootDir } from '../../lib/paths';
import {
  flushPreferencesWrites,
  updatePreferencesFile,
} from '../../lib/preferences-store';

/**
 * Seeds a workspace's saved approval rules as the core daemon writes them:
 * Electron main has no approvals writer (CAN-9909). The daemon's store and file
 * I/O run here over the test data root and bump main's rule revisions, as a
 * daemon commit does.
 */
export async function seedWorkspaceApprovals(
  workspaceId: string,
  file: unknown,
): Promise<void> {
  const store = createWorkspaceApprovalsStore({
    workspaceRootDir: getChatWorkspaceRootDir,
    io: createNodeApprovalsFileIo({
      dataRoot: getCanopyDataDir(),
      // A test data root needs no power-loss durability; the daemon refuses
      // a folder whose flush is unsupported, so report it flushed.
      syncDirectory: () => Promise.resolve('flushed'),
      platform: process.platform,
    }),
    revisions: approvalRuleRevisions,
  });
  if (!(await store.writeWorkspaceApprovals(workspaceId, file))) {
    throw new Error(`Could not seed approval rules for ${workspaceId}`);
  }
}

/**
 * Writes empty approval rule tiers for these workspaces and the profile, so
 * a fresh test data root reads like a profile without rules rather than as
 * an unreadable one, which approval sessions treat as asking for everything.
 *
 * Resolves only once the preferences last-good backup has landed too. That
 * file is a protected policy path, and the save refreshes it in the
 * background: when its first write lands between `resolveExistingAncestorPath`'s
 * `realpath` and `lstat`, that function reads it as a dangling symlink and the
 * policy leaves it out, so two policies the test compares would protect
 * different files.
 */
export async function seedEmptyApprovalRuleSources(
  workspaceIds: readonly string[],
): Promise<void> {
  await Promise.all(
    workspaceIds.map((workspaceId) =>
      seedWorkspaceApprovals(workspaceId, { version: 1, rules: [] }),
    ),
  );
  await updatePreferencesFile(() => ({ globalApprovalRules: [] }));
  await flushPreferencesWrites();
}
