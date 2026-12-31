import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  getCoworkManagedSubdir,
  getCoworkManagedSubdirCandidates,
} from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import {
  getAppAdvisorHomeDir,
  getBotHomeDirForProjectId,
  getCoworkWorkspaceRootDir,
  getWorktreeAttachmentsDir,
} from './paths';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import {
  STANDALONE_CHAT_PROJECT_ID,
  type WorkspaceAttachmentItem,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isCoworkWorkspace } from './workspace-registry';

export function resolveAgentAttachmentsDir(
  projectId: string,
  worktreeId: string,
): string {
  if (isBotProjectId(projectId)) {
    return getCoworkManagedSubdir(
      getBotHomeDirForProjectId(projectId),
      'attachments',
    );
  }
  if (isCoworkWorkspace(projectId)) {
    return getCoworkManagedSubdir(
      coworkAttachmentsRoot(projectId, worktreeId),
      'attachments',
    );
  }
  return getWorktreeAttachmentsDir(projectId, worktreeId);
}

function coworkAttachmentsRoot(projectId: string, worktreeId: string): string {
  return getCoworkWorkspaceRootDir(
    resolveCoworkWorkspaceId(
      projectId === STANDALONE_CHAT_PROJECT_ID ? worktreeId : projectId,
    ),
  );
}

export function resolveAgentAttachmentsDirCandidates(
  projectId: string,
  worktreeId: string,
): string[] {
  if (isBotProjectId(projectId))
    return getCoworkManagedSubdirCandidates(
      getBotHomeDirForProjectId(projectId),
      'attachments',
    );
  if (isCoworkWorkspace(projectId))
    return getCoworkManagedSubdirCandidates(
      coworkAttachmentsRoot(projectId, worktreeId),
      'attachments',
    );
  return [getWorktreeAttachmentsDir(projectId, worktreeId)];
}

export function sharedBotAttachmentsDirCandidates(): string[] {
  return getCoworkManagedSubdirCandidates(
    getAppAdvisorHomeDir(),
    'attachments',
  );
}

export async function listAttachmentsInDir(
  dir: string,
): Promise<WorkspaceAttachmentItem[]> {
  let names: string[];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    names = entries
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const items = await Promise.all(
    names.map(async (name): Promise<WorkspaceAttachmentItem | null> => {
      const absolutePath = join(dir, name);
      try {
        const info = await stat(absolutePath);
        return {
          filename: name,
          absolutePath,
          sizeBytes: info.size,
          createdAt: info.birthtime.toISOString(),
        };
      } catch {
        return null;
      }
    }),
  );
  return items
    .filter((item): item is WorkspaceAttachmentItem => item !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
