import { readFile } from 'node:fs/promises';
import {
  createWorkspaceApprovalsManifestReader,
  createWorkspaceApprovalsStore,
  type WorkspaceApprovalsManifest,
  type WorkspaceApprovalsReadResult,
} from '@canopy/core-runtime/node/agent/approvals/approvals-persistence';
import type { WorkspaceConfigFile } from '@canopy/desktop-shared/types';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import {
  createDirectoryDurably,
  writeFileAtomically,
  type AdmittedWriterTarget,
} from './atomic-file';
import { guardBotStorage } from '../bots/bot-entry-guard';
import { getProjectConfigFileCandidates, readCanopyJson } from './canopy-json';
import { getChatWorkspaceRootDir } from './paths';
import { resolveProjectReferenceRepoPath } from './project-reference-repo';
import { readWorkspaceConfig } from './workspace-persistence';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';
import { approvalRuleRevisions } from '../approvals/live-approval-modes';
import { logMainProcessError } from './main-process-logging';

export type { WorkspaceApprovalsManifest, WorkspaceApprovalsReadResult };

const WORKSPACE_APPROVALS_WRITER: AdmittedWriterTarget = {
  namespace: 'workspace_approvals',
  writer: 'electron_main',
  module: 'main/lib/approvals-persistence',
};

const store = createWorkspaceApprovalsStore({
  workspaceRootDir: getChatWorkspaceRootDir,
  guardStorage: guardBotStorage,
  io: {
    readText: (filePath) => readFile(filePath, 'utf8'),
    ensureDirectoryDurably: (directoryPath) =>
      createDirectoryDurably(directoryPath, { dataRoot: getCanopyDataDir() }),
    writeFileAtomically: (filePath, content) =>
      writeFileAtomically(filePath, content, {
        encoding: 'utf8',
        durable: true,
        admittedWriter: WORKSPACE_APPROVALS_WRITER,
      }),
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
  writeWorkspaceApprovals,
  addWorkspaceApprovalRule,
  removeWorkspaceApprovalRule,
  recordUnconfirmedWorkspaceSave,
  clearUnconfirmedWorkspaceSave,
  runWithWorkspaceWriteBarrier,
} = store;
