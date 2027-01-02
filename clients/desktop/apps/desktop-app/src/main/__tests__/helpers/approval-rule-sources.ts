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

export async function seedWorkspaceApprovals(
  workspaceId: string,
  file: unknown,
): Promise<void> {
  const store = createWorkspaceApprovalsStore({
    workspaceRootDir: getChatWorkspaceRootDir,
    io: createNodeApprovalsFileIo({
      dataRoot: getCanopyDataDir(),
      syncDirectory: () => Promise.resolve('flushed'),
      platform: process.platform,
    }),
    revisions: approvalRuleRevisions,
  });
  if (!(await store.writeWorkspaceApprovals(workspaceId, file))) {
    throw new Error(`Could not seed approval rules for ${workspaceId}`);
  }
}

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
