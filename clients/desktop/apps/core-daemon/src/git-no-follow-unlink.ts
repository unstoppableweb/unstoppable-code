import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import {
  loadFolderEntryUnlink,
  type FolderEntryUnlink,
} from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  GitCheckoutWriteRefusal,
  type WorkerGitRecordFiles,
} from '@canopy/core-runtime/node/git';

const changed = (): GitCheckoutWriteRefusal =>
  new GitCheckoutWriteRefusal(
    'invalid_argument',
    'worker.git.checkoutWrite.invalidPath',
    'File path changed while resolving confinement.',
  );

const identity = async (path: string): Promise<string | null> => {
  const info = await lstat(path, { bigint: true }).catch(() => null);
  return info && `${info.dev}:${info.ino}`;
};

/**
 * CAN-9912 L6 (Ruling 20:24): the recorded Git hosts' `files.unlink` for the
 * daemon. The hosts check an untracked file's real parent, then unlink it by
 * path, which resolves every component again. Here the owned-child addon
 * walks that real path from a fixed anchor (the real home when the path is
 * under it, else the filesystem, drive or UNC root) without following any
 * link, checks the parent and entry are the ones just observed, and unlinks
 * relative to that folder handle. A component swapped for a link or junction
 * after the check refuses; a link leaf goes itself. No addon refuses too:
 * there is no path-unlink fallback.
 */
export function daemonGitRecordFiles(options: {
  readonly os: PlatformOperatingSystem;
  readonly addonPath: string | undefined;
  readonly home?: string;
}): Pick<WorkerGitRecordFiles, 'unlink'> {
  const paths = options.os === 'win32' ? win32 : posix;
  let unlinkAt: FolderEntryUnlink | null | undefined;
  let home: Promise<string | null> | undefined;
  const load = (): FolderEntryUnlink | null => {
    if (unlinkAt === undefined) {
      try {
        unlinkAt =
          options.addonPath === undefined
            ? null
            : loadFolderEntryUnlink(options.os, options.addonPath);
      } catch {
        unlinkAt = null;
      }
    }
    return unlinkAt;
  };
  return {
    unlink: async (absolutePath) => {
      const unlinkEntry = load();
      if (unlinkEntry === null)
        throw new GitCheckoutWriteRefusal(
          'failed_precondition',
          'worker.git.checkoutWrite.invalidPath',
          'Untracked files cannot be removed safely without the native helper.',
        );
      home ??= realpath(options.home ?? homedir()).catch(() => null);
      const homeReal = await home;
      const anchor =
        homeReal !== null && absolutePath.startsWith(homeReal + paths.sep)
          ? homeReal
          : paths.parse(absolutePath).root;
      const [folder, entry] = await Promise.all([
        identity(paths.dirname(absolutePath)),
        identity(absolutePath),
      ]);
      if (entry === null) return;
      if (folder === null) throw changed();
      const components = absolutePath
        .slice(anchor.length)
        .split(paths.sep)
        .filter((part, at) => at > 0 || part !== '');
      try {
        unlinkEntry(anchor, { components, folder, entry });
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === 'ENOENT') return;
        if (code === 'ERR_MEMORY_FOLDER_CHANGED') throw changed();
        throw error;
      }
    },
  };
}
