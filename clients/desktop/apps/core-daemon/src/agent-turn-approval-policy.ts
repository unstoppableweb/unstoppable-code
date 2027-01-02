import { join } from 'node:path';
import {
  managedWorkingFolders,
  mayExemptSessionFolder,
} from '@canopy/core-runtime/node/agent/approvals/data-root-protection';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import type { DaemonChatTurnApprovalPolicy } from './agent-claude-turn-approvals';

export function daemonTurnApprovalPolicy(turn: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly mode: () => ApprovalMode;
}): DaemonChatTurnApprovalPolicy {
  const { dataRoot, cwd } = turn;
  const workspaceFolder = join(dataRoot, 'workspaces', turn.workspaceId);
  const ownFolder = mayExemptSessionFolder(cwd, dataRoot);
  return {
    mode: turn.mode,
    protectedPaths: [dataRoot, join(dataRoot, '**')],
    protectedFiles: [
      join(dataRoot, 'preferences.json'),
      join(workspaceFolder, 'approvals.json'),
      join(workspaceFolder, 'CLAUDE.md'),
      join(workspaceFolder, 'AGENTS.md'),
    ],
    exemptPaths: [
      ...managedWorkingFolders(dataRoot),
      ...(ownFolder ? [cwd] : []),
    ],
    grantsInOwnFolder: ownFolder,
  };
}
