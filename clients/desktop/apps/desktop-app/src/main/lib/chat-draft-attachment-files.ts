import type { Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  readdir,
  realpath,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getResolvedCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { createWorkspaceItemStoreLocks } from '@canopy/core-runtime/node/workspace/workspace-note-items';
import type { CoreWorkspaceAttachmentEntry } from '@canopy/core-runtime/node/workspace/workspace-items';
import { filesystemErrorCode } from '@canopy/core-runtime/node/workspace/cowork-folder';
import { logMainProcessWarn } from './main-process-logging';
import { getChatDraftAttachmentsRoot, getDataDir } from './paths';

export function isSafeAttachmentLeaf(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    Buffer.byteLength(name, 'utf8') <= 255 &&
    Buffer.from(name).toString('utf8') === name &&
    !/[<>:"/\\|?*]/.test(name) &&
    !Array.from(name).some((character) => character.charCodeAt(0) < 32) &&
    !/[. ]$/.test(name) &&
    !/^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(
      name,
    )
  );
}

export async function statAttachmentPath(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (filesystemErrorCode(error) !== 'ENOENT') throw error;
    return null;
  }
}

export async function checkedAttachmentDirectory(
  base: string,
  directory: string,
  create = false,
): Promise<string | null> {
  const suffix = relative(resolve(base), resolve(directory));
  if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`))
    throw new Error('Invalid attachment directory');
  const baseInfo = await statAttachmentPath(base);
  if (!baseInfo) return null;
  if (!baseInfo.isDirectory()) throw new Error('Unsafe attachment directory');
  let current = await realpath(base);
  for (const part of suffix.split(sep).filter(Boolean)) {
    current = join(current, part);
    let info = await statAttachmentPath(current);
    if (!info && create) {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (error) {
        if (filesystemErrorCode(error) !== 'EEXIST') throw error;
      }
      info = await statAttachmentPath(current);
    }
    if (!info) return null;
    if (
      !info.isDirectory() ||
      relative(current, await realpath(current)) !== ''
    )
      throw new Error('Unsafe attachment directory');
  }
  return current;
}

const purges = new Map<string, Promise<void>>();
const withDraftDirectory = createWorkspaceItemStoreLocks();
const issuedNames = new Map<string, Set<string>>();

async function purgeDraftDirectory(
  base: string,
  directory: string,
  depth: number,
): Promise<void> {
  const checked = await checkedAttachmentDirectory(base, directory);
  if (!checked) return;
  for (const name of await readdir(checked)) {
    const target = join(checked, name);
    if (depth > 0) {
      await purgeDraftDirectory(base, target, depth - 1);
    } else {
      const info = await statAttachmentPath(target);
      if (!info) continue;
      if (!info.isFile() || !isSafeAttachmentLeaf(name))
        throw new Error('Unsafe draft attachment entry');
      await unlink(target);
    }
  }
  await rmdir(checked);
}

export async function writeChatDraftAttachment<Result>(
  directory: string,
  write: (checked: string, names: Set<string>) => Promise<Result>,
): Promise<Result> {
  const base = getDataDir();
  return withDraftDirectory(directory, async () => {
    await mkdir(base, { recursive: true, mode: 0o700 });
    const defaultRoot = getResolvedCanopyDataDir();
    if (
      !__CANOPY_E2E__ &&
      defaultRoot.source !== 'override' &&
      defaultRoot.path === base
    ) {
      const canonicalBase = await checkedAttachmentDirectory(base, base);
      if (!canonicalBase)
        throw new Error('Chat draft attachment directory is unavailable');
      const key = join(
        canonicalBase,
        relative(base, getChatDraftAttachmentsRoot()),
      );
      let purge = purges.get(key);
      if (!purge) {
        purge = purgeDraftDirectory(canonicalBase, key, 2).catch(
          (error: unknown) => {
            logMainProcessWarn(
              'Could not purge old chat draft attachments',
              error,
            );
          },
        );
        purges.set(key, purge);
      }
      await purge;
    }
    const checked = await checkedAttachmentDirectory(base, directory, true);
    if (!checked)
      throw new Error('Chat draft attachment directory is unavailable');
    const names = issuedNames.get(checked) ?? new Set<string>();
    issuedNames.set(checked, names);
    return write(checked, names);
  });
}

export async function listChatDraftAttachments(
  directory: string,
): Promise<CoreWorkspaceAttachmentEntry[]> {
  return withDraftDirectory(directory, async () => {
    const checked = await checkedAttachmentDirectory(getDataDir(), directory);
    if (!checked) return [];
    const entries = [];
    for (const name of await readdir(checked)) {
      if (!isSafeAttachmentLeaf(name)) continue;
      const info = await statAttachmentPath(join(checked, name));
      if (info?.isFile())
        entries.push({
          name,
          sizeBytes: info.size,
          createdAt: info.birthtime.toISOString(),
        });
    }
    return entries.sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) ||
        left.name.localeCompare(right.name),
    );
  });
}

export async function checkedChatDraftAttachment(
  directory: string,
  name: string,
): Promise<string | null> {
  if (!isSafeAttachmentLeaf(name))
    throw new Error('Invalid attachment filename');
  const checked = await checkedAttachmentDirectory(getDataDir(), directory);
  if (!checked) return null;
  const target = join(checked, name);
  return (await statAttachmentPath(target))?.isFile() ? target : null;
}

export async function deleteChatDraftAttachment(
  directory: string,
  name: string,
): Promise<boolean> {
  return withDraftDirectory(directory, async () => {
    const target = await checkedChatDraftAttachment(directory, name);
    if (!target) return false;
    try {
      await unlink(target);
    } catch (error) {
      if (filesystemErrorCode(error) === 'ENOENT') return false;
      throw error;
    }
    await rmdir(dirname(target)).catch(() => undefined);
    return true;
  });
}
