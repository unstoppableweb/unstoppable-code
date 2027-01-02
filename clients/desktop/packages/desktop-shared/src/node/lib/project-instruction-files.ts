import { constants } from 'node:fs';
import {
  access,
  copyFile,
  lstat,
  readFile,
  readlink,
  symlink,
  writeFile,
} from 'node:fs/promises';
import {
  isProjectInstructionFileReadable as isReadableWithPorts,
  resolveOptionalProjectInstructionFile as resolveOptionalWithPorts,
  resolveProjectInstructionFile as resolveWithPorts,
  restoreProjectInstructionFiles as restoreWithPorts,
  writeProjectInstructionFile as writeWithPorts,
  type InstructionFilePorts,
} from '@canopy/core-runtime/node/workspace/instruction-files';

import type { ProjectInstructionFile } from '../../types/project-instructions';
export type { ProjectInstructionFile } from '../../types/project-instructions';

export const nodeInstructionFilePorts: InstructionFilePorts = {
  lstat: (path) => lstat(path),
  readlink: (path) => readlink(path),
  readText: (path) => readFile(path, 'utf8'),
  assertReadable: (path) => access(path, constants.R_OK),
  writeText: (path, content) => writeFile(path, content, 'utf8'),
  copyFileExclusive: (source, destination) =>
    copyFile(source, destination, constants.COPYFILE_EXCL),
  symlink: (target, path) => symlink(target, path),
};

export function isProjectInstructionFileReadable(
  dir: string,
  name: 'AGENTS.md' | 'CLAUDE.md',
): Promise<boolean> {
  return isReadableWithPorts(dir, name, nodeInstructionFilePorts);
}

export function resolveProjectInstructionFile(
  dir: string,
): Promise<ProjectInstructionFile> {
  return resolveWithPorts(dir, nodeInstructionFilePorts);
}

export function resolveOptionalProjectInstructionFile(
  dir: string,
): Promise<ProjectInstructionFile | undefined> {
  return resolveOptionalWithPorts(dir, nodeInstructionFilePorts);
}

export function writeProjectInstructionFile(
  target: Pick<ProjectInstructionFile, 'filePath' | 'mirrorPath'>,
  content: string,
): Promise<void> {
  return writeWithPorts(target, content, nodeInstructionFilePorts);
}

export function restoreProjectInstructionFiles(
  source: ProjectInstructionFile,
  target: ProjectInstructionFile,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  return restoreWithPorts(source, target, platform, nodeInstructionFilePorts);
}
