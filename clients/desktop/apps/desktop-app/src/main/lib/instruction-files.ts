import {
  copyFile,
  link,
  lstat,
  readFile,
  readlink,
  rm,
  symlink,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  ensureRelativeAlias,
  type InstructionAliasPort,
} from '@canopy/core-runtime/node/workspace/instruction-files';

export {
  isProjectInstructionFileReadable,
  resolveOptionalProjectInstructionFile,
  resolveProjectInstructionFile,
  restoreProjectInstructionFiles,
  writeProjectInstructionFile,
  type ProjectInstructionFile,
} from '@canopy/desktop-shared/node/lib/project-instruction-files';

const aliasPort: InstructionAliasPort = {
  lstat: (path) => lstat(path),
  readlink: (path) => readlink(path),
  readText: (path) => readFile(path, 'utf8'),
  remove: (path) => rm(path, { recursive: true, force: true }),
  symlink: (target, path) => symlink(target, path),
  hardLink: (existingPath, path) => link(existingPath, path),
  copyFile: (source, destination) => copyFile(source, destination),
};

export function ensureRelativeSymlinkOrCopy(
  linkPath: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  return ensureRelativeAlias(
    linkPath,
    targetPath,
    { platform, posixPermissionFallback: true },
    aliasPort,
  );
}

function fencedAliasPort(signal?: AbortSignal): InstructionAliasPort {
  if (!signal) return aliasPort;
  const check = (): void => {
    if (signal.aborted) throw new Error('App is closing');
  };
  return {
    lstat: async (path) => {
      check();
      return aliasPort.lstat(path);
    },
    readlink: async (path) => {
      check();
      return aliasPort.readlink(path);
    },
    readText: async (path) => {
      check();
      return aliasPort.readText(path);
    },
    remove: async (path) => {
      check();
      return aliasPort.remove(path);
    },
    symlink: async (target, path) => {
      check();
      return aliasPort.symlink(target, path);
    },
    hardLink: async (existingPath, path) => {
      check();
      return aliasPort.hardLink(existingPath, path);
    },
    copyFile: async (source, destination) => {
      check();
      return aliasPort.copyFile(source, destination);
    },
  };
}

export function ensureAgentsMdSymlink(
  dir: string,
  platform: NodeJS.Platform = process.platform,
  signal?: AbortSignal,
): Promise<void> {
  return ensureRelativeAlias(
    join(dir, 'AGENTS.md'),
    'CLAUDE.md',
    { platform, posixPermissionFallback: false },
    fencedAliasPort(signal),
  );
}

export function ensureAgentsMdSymlinkOrCopy(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  return ensureRelativeSymlinkOrCopy(
    join(dir, 'AGENTS.md'),
    'CLAUDE.md',
    platform,
  );
}
