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
  getWorkspaceChatHistoryRootDir,
  getWorkspaceHomeDir,
} from './paths';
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

// Describes the current cowork on-disk layout: the agent works directly in
// this folder's root (where durable generated outputs are written), the
// `.{brand}/` managed subfolder holds durable notes/prompts/
// user-provided attachments (see `getCoworkManagedSubdir`), and archived
// chat history lives entirely outside this folder in app-level storage. Keep
// this in sync with `buildCoworkSystemPromptAppend` (`cowork-chat-system-
// prompt.ts`), which describes the same layout to the agent at turn time.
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

/**
 * Scaffolds a cowork workspace so it is ready for chat use.
 *
 * - **Managed** (no attached `externalPath`): scaffolds the managed `home/`
 *   directory — the `notes`, `attachments`, and `prompts` managed subfolders,
 *   a default `CLAUDE.md` (only if one doesn't already exist), and the
 *   `AGENTS.md` compatibility link (a relative symlink on POSIX, or a hard
 *   link/copy on Windows). This is the scaffolder cowork workspace CREATE
 *   paths (`cowork-workspace-crud.ts`) use — it never
 *   touches the legacy `standalone-chat/{project}/project.json` file, since a
 *   newly created cowork workspace has no legacy on-disk counterpart to seed.
 * - **External** (`externalPath` registered via {@link getWorkspaceExternalPath}):
 *   never creates the user's chosen directory. It deliberately does NOT
 *   seed `CLAUDE.md`/`AGENTS.md` or proactively create the `.{brand}/`
 *   managed subfolder there — the user's folder stays untouched until a
 *   managed feature (notes/prompts/attachments) actually writes to it, and
 *   CLAUDE.md seeding stays managed-home-only.
 *
 * The `chat-history`/`derived` sibling dirs always live under
 * `workspaces/{id}/` (Canopy's own metadata root), never inside the folder
 * itself, so both branches scaffold them the same way. Core-daemon is the
 * `derived` folder's writer (CAN-9912 L6): main asks it and never creates
 * that folder itself; the request is best effort, bounded by a short
 * deadline and this scaffold's signal, and never fails the scaffold (see
 * `daemon-cowork-derived-route.ts`).
 */
export async function ensureCoworkHomeScaffold(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<void> {
  const assertOpen = (): void => {
    if (signal?.aborted) throw new Error('App is closing');
  };
  assertOpen();
  await Promise.all([
    mkdir(getWorkspaceChatHistoryRootDir(workspaceId), { recursive: true }),
    ensureCoworkDerivedDirInDaemon(workspaceId, { ...(signal && { signal }) }),
  ]);
  assertOpen();

  const externalPath = getWorkspaceExternalPath(workspaceId);
  if (externalPath !== null) {
    // Selection and history reads must never recreate a user-owned root.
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

/**
 * Legacy standalone-chat scaffolder: does everything
 * {@link ensureCoworkHomeScaffold} does (via `resolveCoworkWorkspaceId`) and
 * additionally seeds the legacy `standalone-chat/{project}/project.json`
 * file. Only the not-yet-reshaped standalone export/import-project flows in
 * `ipc/standalone-chat.ts` still call this — they read/write the legacy
 * on-disk shape directly (see that file's `exportProject`/`importProject`
 * comment). Cowork workspace CREATE paths must use
 * {@link ensureCoworkHomeScaffold} instead so no legacy `project.json`
 * artifact is created for workspaces that never had one.
 */
export async function ensureChatProjectDir(
  projectId: string,
  seedProject?: Partial<ChatProjectData>,
): Promise<void> {
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  await ensureCoworkHomeScaffold(workspaceId);

  // `project.json` is the legacy pre-migration settings file; the migrated
  // cowork layout has no equivalent (settings now live on the workspace's
  // `CoworkSidebarItem`/`workspace.json`). This legacy read/seed is kept only
  // so `readStandaloneProjectFile`/`saveStandaloneProjectFile` — still used
  // by the standalone export/import-project CRUD flows in
  // `ipc/standalone-chat.ts` — keep working until that surface is reshaped
  // to bundle from the new workspace layout.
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

/** Managed-home scaffolding, template seeding and legacy forks only. Interactive saves use the non-destructive layout-aware service. */
export async function syncChatProjectAgentsMd(
  projectId: string,
): Promise<void> {
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  // Managed blueprint staging seeds instructions before sidebar publication.
  // This trusted seeder may address that app-owned home; public folder checks
  // still reject unknown project IDs.
  if (getWorkspaceExternalPath(workspaceId) === null) {
    await ensureAgentsMdSymlinkOrCopy(getCoworkWorkspaceRootDir(workspaceId));
    return;
  }
  await withCoworkWrite(workspaceId, async () => {
    await ensureWorkspaceWriteDirectory(getCoworkWorkspaceRootDir(workspaceId));
    await ensureAgentsMdSymlinkOrCopy(getCoworkWorkspaceRootDir(workspaceId));
  });
}
