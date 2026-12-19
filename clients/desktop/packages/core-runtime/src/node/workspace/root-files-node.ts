import { constants } from 'node:fs';
import {
  access,
  link,
  lstat,
  mkdir,
  readlink,
  rm,
  stat,
  symlink,
} from 'node:fs/promises';
import { join } from 'node:path';
import {
  ensureRelativeAlias,
  isProjectInstructionFileReadable,
  resolveProjectInstructionFile,
  restoreProjectInstructionFiles,
  type InstructionAliasPort,
  type InstructionFilePorts,
} from './instruction-files';
import {
  gitignoreTextHasReposEntry,
  gitignoreTextWithReposEntry,
  type WorkspaceRootRepairPorts,
} from './root-files';
import { restoreWorkspaceRootInstructions } from './workspace-instructions';
import {
  copyRegularFile,
  readRegularFile,
  readRegularFileIfPresent,
  writeRegularFile,
} from './regular-file-io';

/*
 * A worktree root's files over Node's filesystem (CAN-10303), for a host with
 * no desktop-shared bindings: the daemon. Each step is the desktop's
 * (`writeWorkspaceRootFiles` and desktop-shared's node instruction ports),
 * so the two hosts leave a root the same.
 */

const FILES: InstructionFilePorts = {
  lstat: (path) => lstat(path),
  readlink: (path) => readlink(path),
  readText: (path) => readRegularFile(path),
  assertReadable: (path) => access(path, constants.R_OK),
  writeText: (path, content) => writeRegularFile(path, content),
  copyFileExclusive: (source, destination) =>
    copyRegularFile(source, destination, { exclusive: true }),
  symlink: (target, path) => symlink(target, path),
};

const ALIASES: InstructionAliasPort = {
  lstat: (path) => lstat(path),
  readlink: (path) => readlink(path),
  readText: (path) => readRegularFile(path),
  remove: (path) => rm(path, { recursive: true, force: true }),
  symlink: (target, path) => symlink(target, path),
  hardLink: (existingPath, path) => link(existingPath, path),
  copyFile: (source, destination) => copyRegularFile(source, destination),
};

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** The project config's reads and write, which the host's brand decides. */
export interface NodeWorkspaceRootConfig<Manifest> {
  /** The brand's project config file name (CAN-9604). */
  configFileName(root: string): string;
  /** The config, `null` when absent; throws when it is invalid. */
  readConfig(root: string): Promise<unknown>;
  writeConfig(root: string, manifest: Manifest): Promise<void>;
}

/** The root-file ports a repair needs, less the workspace's own reads. */
export type NodeWorkspaceRootFiles<Manifest> = Omit<
  WorkspaceRootRepairPorts<Manifest>,
  'readSettings' | 'resolveReferenceRepoPath' | 'readReferenceManifest'
>;

export function nodeWorkspaceRootFiles<Manifest>(
  config: NodeWorkspaceRootConfig<Manifest>,
  platform: NodeJS.Platform,
): NodeWorkspaceRootFiles<Manifest> {
  const gitignore = (root: string): string => join(root, '.gitignore');
  return {
    gitignoreContainsReposEntry: async (root) => {
      const text = await readRegularFileIfPresent(gitignore(root)).catch(
        () => null,
      );
      return text !== null && gitignoreTextHasReposEntry(text);
    },
    gitignoreExists: (root) => exists(gitignore(root)),
    configFileName: (root) => config.configFileName(root),
    readConfig: (root) => config.readConfig(root),
    isInstructionReadable: (root, name) =>
      isProjectInstructionFileReadable(root, name, FILES).catch(() => false),
    writeRootFiles: async (root, manifest, restore, referenceRepoPath) => {
      await mkdir(root, { recursive: true });
      const existing = (await readRegularFileIfPresent(gitignore(root))) ?? '';
      const next = gitignoreTextWithReposEntry(existing);
      if (next !== null) await writeRegularFile(gitignore(root), next);
      await config.writeConfig(root, manifest);
      try {
        await restoreWorkspaceRootInstructions(
          { targetDir: root, sourceDir: referenceRepoPath, restore },
          {
            resolve: (dir) => resolveProjectInstructionFile(dir, FILES),
            agentsMdExists: () => exists(join(root, 'AGENTS.md')),
            ensureAgentsMdAlias: () =>
              ensureRelativeAlias(
                join(root, 'AGENTS.md'),
                'CLAUDE.md',
                { platform, posixPermissionFallback: false },
                ALIASES,
              ),
            restore: (source, target) =>
              restoreProjectInstructionFiles(source, target, platform, FILES),
          },
        );
      } catch {
        // As the desktop: a root whose instructions can't be restored is
        // still repaired; validation reports what is missing.
      }
    },
  };
}
