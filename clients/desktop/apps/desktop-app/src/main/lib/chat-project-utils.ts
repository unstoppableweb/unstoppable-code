import {
  ensureWorkspaceWriteDirectory,
  withCoworkWrite,
} from './cowork-folder-guard';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChatProjectData } from '@canopy/desktop-shared/types';
import {
  getChatProjectProjectFilePath,
  getCoworkWorkspaceRootDir,
  getWorkspaceHomeDir,
} from './paths';
import {
  isChatWriterRefusal,
  scaffoldChatHistoryOnDaemon,
} from '../canopy-runtime/daemon-chat-history-route';
import { ensureCoworkDerivedDirInDaemon } from './daemon-cowork-derived-route';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { BRAND } from '@canopy/brand/current';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { isMissingFileError } from './fs-utils';
import {
  ensureAgentsMdSymlink,
  ensureAgentsMdSymlinkOrCopy,
} from './instruction-files';
import { getWorkspaceExternalPath } from './workspace-registry';
import {
  buildDefaultStandaloneProjectFile,
  readStandaloneProjectFile,
  saveStandaloneProjectFile,
} from './standalone-project-state';

const COWORK_MANAGED_DIR_NAME = BRAND.storage.projectConfigDirNames[0];
export const STANDALONE_CHAT_CLAUDE_MD_CONTENT = [
  'This project is intended for general purpose chats.',
  "Generated outputs (files you create) go directly in this folder's root unless the user names a different location.",
  `Durable notes, reusable prompt snippets, and user-provided attachments live under ${COWORK_MANAGED_DIR_NAME}/notes, ${COWORK_MANAGED_DIR_NAME}/prompts, and ${COWORK_MANAGED_DIR_NAME}/attachments.`,
  'Archived chat history lives outside this folder and is not browsable here.',
].join(' ');

function isFileExistsError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'EEXIST'
  );
}

export async function ensureCoworkHomeScaffold(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<void> {
  const assertOpen = (): void => {
    if (signal?.aborted) throw new Error('App is closing');
  };
  assertOpen();
  await Promise.all([
    scaffoldChatHistoryOnDaemon({ workspaceId }, signal).catch(
      (error: unknown) => {
        if (!isChatWriterRefusal(error)) throw error;
      },
    ),
    ensureCoworkDerivedDirInDaemon(workspaceId, { ...(signal && { signal }) }),
  ]);
  assertOpen();

  const externalPath = getWorkspaceExternalPath(workspaceId);
  if (externalPath !== null) {
    return;
  }

  const home = getWorkspaceHomeDir(workspaceId);
  try {
    if ((await lstat(home)).isSymbolicLink()) {
      throw new Error('Managed Cowork home must not be a symbolic link');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  assertOpen();

  await Promise.all([
    mkdir(getCoworkManagedSubdir(home, 'notes'), { recursive: true }),
    mkdir(getCoworkManagedSubdir(home, 'attachments'), { recursive: true }),
    mkdir(home, { recursive: true }),
    mkdir(getCoworkManagedSubdir(home, 'prompts'), { recursive: true }),
  ]);
  assertOpen();

  const claudeMdPath = join(home, 'CLAUDE.md');
  try {
    await readFile(claudeMdPath, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) {
      assertOpen();
      try {
        await writeFile(claudeMdPath, STANDALONE_CHAT_CLAUDE_MD_CONTENT, {
          encoding: 'utf8',
          flag: 'wx',
        });
      } catch (writeError) {
        if (!isFileExistsError(writeError)) {
          throw writeError;
        }
        assertOpen();
        const existing = await lstat(claudeMdPath);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw writeError;
        }
        await readFile(claudeMdPath, 'utf8');
      }
    } else {
      throw error;
    }
  }
  assertOpen();

  try {
    await lstat(join(home, 'AGENTS.md'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      assertOpen();
      await ensureAgentsMdSymlink(home, undefined, signal);
    } else {
      throw error;
    }
  }
}

export async function ensureChatProjectDir(
  projectId: string,
  seedProject?: Partial<ChatProjectData>,
): Promise<void> {
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  await ensureCoworkHomeScaffold(workspaceId);

  const projectFilePath = getChatProjectProjectFilePath(projectId);
  try {
    await readFile(projectFilePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const existing = await readStandaloneProjectFile(projectId);
      await saveStandaloneProjectFile(
        projectId,
        existing ??
          buildDefaultStandaloneProjectFile({
            id: projectId,
            name: seedProject?.name ?? 'Untitled Project',
            createdAt: seedProject?.createdAt ?? new Date().toISOString(),
          }),
      );
    } else {
      throw error;
    }
  }

  await syncChatProjectAgentsMd(projectId);
}

export async function syncChatProjectAgentsMd(
  projectId: string,
): Promise<void> {
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  if (getWorkspaceExternalPath(workspaceId) === null) {
    await ensureAgentsMdSymlinkOrCopy(getCoworkWorkspaceRootDir(workspaceId));
    return;
  }
  await withCoworkWrite(workspaceId, async () => {
    await ensureWorkspaceWriteDirectory(getCoworkWorkspaceRootDir(workspaceId));
    await ensureAgentsMdSymlinkOrCopy(getCoworkWorkspaceRootDir(workspaceId));
  });
}
