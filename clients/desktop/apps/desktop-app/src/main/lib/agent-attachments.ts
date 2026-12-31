import {
  ensureWorkspaceWriteDirectory,
  assertCoworkWorkspaceRootPresent,
} from './cowork-folder-guard';
/**
 * Shared resolver for the attachments directory agents and chat surfaces
 * read/write for a given chat target. One rule everywhere:
 *
 * - Code workspaces (single-repo / multi-repo): the existing per-worktree
 *   attachments dir `workspaces/{workspaceId}/attachments/{worktreeId}`.
 * - Work Entry workspaces: the brand-managed attachments subdir under the
 *   shared workspace folder (`.{brand}/attachments`) — the same place chat
 *   uploads land (`worktree-chat-turn.ts`) and the Attachments card lists.
 *   Bots use their app-managed home (a custom Bot its own, CAN-7410; the
 *   default Bot the Orchestrator home); Cowork uses its resolved root.
 *
 * Used by the workspace-items IPC adapter, browser screenshot/recording
 * saves, and any future agent-facing attachment writes, so saved artifacts
 * always land where the UI actually looks. A path only: every entry that
 * reads, writes or copies out of a custom Bot's folder runs `guardBotEntry`
 * on it first.
 */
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
  getWorktreeAttachmentsParentDir,
} from './paths';
import { guardBotEntry } from '../bots/bot-entry-guard';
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

/**
 * Every folder where this chat's earlier uploads may be found, for reads:
 * `resolveAgentAttachmentsDir` first, then the other brand's managed folder
 * for Work Entries and Bots. Code workspaces have one folder.
 */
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

/**
 * The Orchestrator home's attachments folder, shared by the default Bot and
 * holding the items custom Bots wrote there before they had their own homes
 * (CAN-7410): no record says which Bot or chat a file in it belongs to.
 */
export function sharedBotAttachmentsDirCandidates(): string[] {
  return getCoworkManagedSubdirCandidates(
    getAppAdvisorHomeDir(),
    'attachments',
  );
}

/**
 * One folder a paired phone's attachment preview may read from, with the
 * folder this app trusts it to sit under: the workspace's own data folder
 * for a worktree. The preview proves the folder is reached from that parent
 * through real directories, no link.
 */
export interface AttachmentPreviewRoot {
  readonly anchor: string;
  readonly root: string;
}

/**
 * The folders a paired phone's attachment preview may read from (PM 262,
 * CAN-8364): a worktree scope's own attachment folder, with its trusted
 * parent, never the shared Bot folder. Every Work Entry scope gets none:
 * Bot and Orchestrator chats keep their attachments in Bot homes (the
 * shared Orchestrator-home folder, or a custom Bot's own since CAN-7410),
 * not tied to one chat, and Cowork entries of one workspace share its registered folder,
 * so no record says which entry a file belongs to; their previews are
 * refused and the phone keeps its chips. Sends and every other reader keep
 * {@link resolveAgentAttachmentsDirCandidates}.
 */
export function resolveAttachmentPreviewRoots(
  projectId: string,
  worktreeId: string,
): AttachmentPreviewRoot[] {
  if (isBotProjectId(projectId) || isCoworkWorkspace(projectId)) return [];
  const shared = new Set(sharedBotAttachmentsDirCandidates());
  const root = getWorktreeAttachmentsDir(projectId, worktreeId);
  return shared.has(root)
    ? []
    : [{ anchor: getWorktreeAttachmentsParentDir(projectId), root }];
}

/**
 * Lists plain attachment files in a directory (dotfiles excluded), newest
 * first. Missing directories and unreadable entries degrade to empty/skipped.
 * Shared by the workspace-items adapter and the archived-container viewer.
 */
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

/** Async write preparation; the pure resolver above is only an address. */
export async function prepareAgentAttachmentsDir(
  projectId: string,
  worktreeId: string,
  mode?: number,
): Promise<string> {
  if (isCoworkWorkspace(projectId))
    await assertCoworkWorkspaceRootPresent(
      projectId === STANDALONE_CHAT_PROJECT_ID ? worktreeId : projectId,
    );
  const dir = resolveAgentAttachmentsDir(projectId, worktreeId);
  // A custom Bot's folder sits in its own home (CAN-7410): its entry guard
  // runs before the folder is created.
  await guardBotEntry(projectId, [dir]);
  await ensureWorkspaceWriteDirectory(dir, mode);
  return dir;
}
