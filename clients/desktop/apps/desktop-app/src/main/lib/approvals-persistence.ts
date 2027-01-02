import { lstat, readFile } from 'node:fs/promises';
import {
  createWorkspaceApprovalsManifestReader,
  createWorkspaceApprovalsStore,
  type WorkspaceApprovalsManifest,
  type WorkspaceApprovalsReadResult,
} from '@canopy/core-runtime/node/agent/approvals/approvals-persistence';
import type { WorkspaceConfigFile } from '@canopy/desktop-shared/types';
import { guardBotStorage } from '../bots/bot-entry-guard';
import { getProjectConfigFileCandidates, parseCanopyJson } from './canopy-json';
import { isMissingFileError } from './fs-utils';
import { getChatWorkspaceRootDir } from './paths';
import { resolveProjectReferenceRepoPath } from './project-reference-repo';
import { readWorkspaceConfigDetailed } from './workspace-persistence';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';
import { approvalRuleRevisions } from '../approvals/live-approval-modes';
import { logMainProcessError } from './main-process-logging';

export type { WorkspaceApprovalsManifest, WorkspaceApprovalsReadResult };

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

async function mayBeBrokenLink(filePath: string): Promise<boolean> {
  try {
    return (await lstat(filePath)).isSymbolicLink();
  } catch (error) {
    return !isMissingFileError(error);
  }
}

const manifestReader = createWorkspaceApprovalsManifestReader({
  resolveRepoRoot: async (workspaceId) => {
    const { config, authority } =
      await readWorkspaceConfigDetailed(workspaceId);
    if (authority === 'unreadable')
      throw new Error('The project configuration could not be read.');
    return resolveManifestRepoRoot(config);
  },
  canopyJson: {
    candidates: (dirPath) => getProjectConfigFileCandidates(dirPath),
    async read(dirPath) {
      for (const candidate of getProjectConfigFileCandidates(dirPath)) {
        try {
          const raw = await readFile(candidate, 'utf8');
          return {
            kind: 'valid',
            path: candidate,
            file: parseCanopyJson(raw, candidate),
          };
        } catch (error) {
          if (isMissingFileError(error) && !(await mayBeBrokenLink(candidate)))
            continue;
          return {
            kind: 'invalid',
            path: candidate,
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }
      return { kind: 'missing' };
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
