/**
 * Main-process half of prompt-mention handling.
 *
 * Owns the path-validated workspace prompt read (shared by the renderer's
 * `workspacePromptsReadByPath` IPC and the portal send path) and the portal
 * send-time expansion: portal `portal.chat.send` commands enter main directly
 * via `handlePortalChatSend` and never pass through the renderer, so the
 * renderer's `promptMentionExpansion.ts` cannot expand them. Both sides run
 * the same shared algorithm from
 * `@canopy/desktop-shared/lib/prompt-mention-expansion`.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  expandPromptMentionsWithReader,
  type ExpandedPromptMentions,
  type PromptMentionReference,
} from '@canopy/desktop-shared/lib/prompt-mention-expansion';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { workspaceTextItemsFolder } from '@canopy/core-runtime/node/workspace/workspace-text-item-paths';
import {
  getBotHomeDirForProjectId,
  getCoworkWorkspaceRootDir,
  getDataDir,
} from './paths';
import { guardBotEntry } from '../bots/bot-entry-guard';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { isWorkEntryWorkspace } from './workspace-registry';
import { isPathInside } from './path-safety';
import { parseFrontmatterAndBody } from './frontmatter';

/** A Work Entry's root: a Bot's home (a custom Bot its own), or a Cowork root. */
function workEntryRoot(projectId: string): string {
  return isBotProjectId(projectId)
    ? getBotHomeDirForProjectId(projectId)
    : getCoworkWorkspaceRootDir(resolveCoworkWorkspaceId(projectId));
}

/**
 * Prompts dir a by-path read is allowed to resolve into, per workspace. A
 * code workspace's prompts are the daemon's store (CAN-9912); this read only
 * confines a path to it and never writes there.
 */
function promptsDirForProject(projectId: string): string {
  if (!isWorkEntryWorkspace(projectId)) {
    const folder = workspaceTextItemsFolder(getDataDir(), projectId, 'prompt');
    if (folder === null)
      throw new Error('Prompt path is outside the project prompts directory');
    return folder;
  }
  return getCoworkManagedSubdir(workEntryRoot(projectId), 'prompts');
}

/**
 * Read a workspace prompt's markdown body by absolute path. Throws when the
 * path does not canonically resolve to a Markdown file inside the workspace's
 * prompts directory (and, for cowork workspaces, when the prompts directory
 * itself escapes the workspace root via a symlinked managed dir).
 */
export async function readWorkspacePromptBodyByPath(
  projectId: string,
  requestedPath: string,
): Promise<string> {
  const coworkRoot = isWorkEntryWorkspace(projectId)
    ? workEntryRoot(projectId)
    : null;
  const promptsDir = promptsDirForProject(projectId);
  const absolutePath = resolve(requestedPath);
  if (!isPathInside(promptsDir, absolutePath)) {
    throw new Error('Prompt path is outside the project prompts directory');
  }
  // A custom Bot's prompts sit in its own home (CAN-7410): its entry guard
  // runs before any file is touched (CAN-7448).
  await guardBotEntry(projectId, [promptsDir, absolutePath]);
  const [canonicalPromptsDir, canonicalPath, canonicalCoworkRoot] =
    await Promise.all([
      realpath(promptsDir),
      realpath(absolutePath),
      coworkRoot === null ? Promise.resolve(null) : realpath(coworkRoot),
    ]);
  if (
    canonicalCoworkRoot !== null &&
    !isPathInside(canonicalCoworkRoot, canonicalPromptsDir)
  ) {
    throw new Error('Project prompts directory is outside the project');
  }
  if (!isPathInside(canonicalPromptsDir, canonicalPath)) {
    throw new Error('Prompt path is outside the project prompts directory');
  }
  const fileStat = await stat(canonicalPath);
  if (!fileStat.isFile() || extname(canonicalPath).toLowerCase() !== '.md') {
    throw new Error('Prompt path must reference a Markdown file');
  }
  const raw = await readFile(canonicalPath, 'utf8');
  return parseFrontmatterAndBody(raw).body;
}

/**
 * Expand `@`-mentioned prompt references for a send entering main directly
 * (the portal path). Prompt bodies are read through the same path-validated
 * read the renderer IPC uses; an unreadable/invalid prompt keeps its pill so
 * the reference is never silently dropped.
 */
export async function expandWorkspacePromptMentions<
  T extends PromptMentionReference,
>(
  projectId: string,
  text: string,
  fileReferences: readonly T[],
): Promise<ExpandedPromptMentions<T>> {
  return expandPromptMentionsWithReader(text, fileReferences, (absolutePath) =>
    readWorkspacePromptBodyByPath(projectId, absolutePath),
  );
}
