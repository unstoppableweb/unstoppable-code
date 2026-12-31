import { readFile } from 'node:fs/promises';
import {
  createWorkspaceApprovalsManifestReader,
  createWorkspaceApprovalsStore,
  type WorkspaceApprovalsManifest,
  type WorkspaceApprovalsReadResult,
} from '@canopy/core-runtime/node/agent/approvals/approvals-persistence';
import type { WorkspaceConfigFile } from '@canopy/desktop-shared/types';
import { guardBotStorage } from '../bots/bot-entry-guard';
import { getProjectConfigFileCandidates, readCanopyJson } from './canopy-json';
import { getChatWorkspaceRootDir } from './paths';
import { resolveProjectReferenceRepoPath } from './project-reference-repo';
import { readWorkspaceConfig } from './workspace-persistence';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';
import { approvalRuleRevisions } from '../approvals/live-approval-modes';
import { logMainProcessError } from './main-process-logging';

export type { WorkspaceApprovalsManifest, WorkspaceApprovalsReadResult };

/**
 * The core daemon is the only writer of `workspace_approvals` on macOS, Linux
 * and Windows (CAN-9909). Electron main keeps the store for reads, for the
 * per-workspace barriers that make its readers wait while a daemon mutation is
 * in flight, and for the unconfirmed-save latches; its file writes refuse.
 */
function refuseWorkspaceApprovalsWrite(): Promise<never> {
  return Promise.reject(
    new Error(
      'Electron main does not write workspace approvals; the core daemon owns them.',
    ),
  );
}

const store = createWorkspaceApprovalsStore({
  workspaceRootDir: getChatWorkspaceRootDir,
  guardStorage: guardBotStorage,
  io: {
    readText: (filePath) => readFile(filePath, 'utf8'),
    ensureDirectoryDurably: refuseWorkspaceApprovalsWrite,
    writeFileAtomically: refuseWorkspaceApprovalsWrite,
  },
  revisions: approvalRuleRevisions,
  logError: logMainProcessError,
});

async function resolveManifestRepoRoot(
  config: WorkspaceConfigFile,
): Promise<string | undefined> {
  if (config.type === 'single-repo') {
    if (!config.repoPath) {
      return undefined;
    }
    return resolveProjectReferenceRepoPath(config.repoPath);
  }
  if (config.type === 'multi-repo' && config.sourceRepoPath) {
    return resolveWorkspaceReferenceRepoPath(config.sourceRepoPath);
  }
  return undefined;
}

const manifestReader = createWorkspaceApprovalsManifestReader({
  resolveRepoRoot: async (workspaceId) => {
    const config = await readWorkspaceConfig(workspaceId);
    return resolveManifestRepoRoot(config);
  },
  canopyJson: {
    candidates: (dirPath) => getProjectConfigFileCandidates(dirPath),
    async read(dirPath) {
      try {
        const file = await readCanopyJson(dirPath);
        return file === null
          ? { kind: 'missing' }
          : { kind: 'valid', path: dirPath, file };
      } catch (error) {
        return {
          kind: 'invalid',
          path: dirPath,
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
  },
  revisions: approvalRuleRevisions,
});

export const {
  stopWatchers: stopWorkspaceApprovalsManifestWatchers,
  readWorkspaceApprovalsManifest,
} = manifestReader;

export const {
  getWorkspaceApprovalsFilePath,
  readWorkspaceApprovalsResult,
  readWorkspaceApprovals,
  recordUnconfirmedWorkspaceSave,
  clearUnconfirmedWorkspaceSave,
  runWithWorkspaceWriteBarrier,
} = store;
