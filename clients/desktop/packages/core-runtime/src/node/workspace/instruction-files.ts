import { basename, dirname, join, resolve } from 'node:path';

export type InstructionFileName = 'AGENTS.md' | 'CLAUDE.md';

export interface InstructionFileTarget {
  filePath: string;
  exists: boolean;
  aliasPath?: string;
  mirrorPath?: string;
}

export interface InstructionFileEntry {
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface InstructionFileReadPort {
  lstat(path: string): Promise<InstructionFileEntry>;
  readlink(path: string): Promise<string>;
  readText(path: string): Promise<string>;
  assertReadable(path: string): Promise<void>;
}

export interface InstructionFileWritePort {
  writeText(path: string, content: string): Promise<void>;
  copyFileExclusive(source: string, destination: string): Promise<void>;
  symlink(target: string, path: string): Promise<void>;
}

export type InstructionFilePorts = InstructionFileReadPort &
  InstructionFileWritePort;

export interface InstructionAliasPort {
  lstat(path: string): Promise<InstructionFileEntry>;
  readlink(path: string): Promise<string>;
  readText(path: string): Promise<string>;
  remove(path: string): Promise<void>;
  symlink(target: string, path: string): Promise<void>;
  hardLink(existingPath: string, path: string): Promise<void>;
  copyFile(source: string, destination: string): Promise<void>;
}

export interface InstructionAliasRules {
  readonly parentSegments: 'reject' | 'allow';
  readonly danglingTarget: 'allow' | 'reject';
}

export const EDITABLE_INSTRUCTION_ALIAS_RULES: InstructionAliasRules = {
  parentSegments: 'reject',
  danglingTarget: 'allow',
};

export const READABLE_INSTRUCTION_ALIAS_RULES: InstructionAliasRules = {
  parentSegments: 'reject',
  danglingTarget: 'reject',
};

export class UnsupportedInstructionLayoutError extends Error {}

export function instructionFileErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function counterpartName(name: string): InstructionFileName {
  return name === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
}

export async function isDirectInstructionAlias(
  linkPath: string,
  counterpart: string,
  files: Pick<InstructionFileReadPort, 'readlink'>,
  rules: InstructionAliasRules,
): Promise<boolean> {
  const linkTarget = await files.readlink(linkPath);
  return (
    (rules.parentSegments === 'allow' ||
      !linkTarget.split(/[\\/]/).includes('..')) &&
    resolve(dirname(linkPath), linkTarget) === resolve(counterpart)
  );
}

export async function isProjectInstructionFileReadable(
  dir: string,
  name: InstructionFileName,
  files: InstructionFileReadPort,
): Promise<boolean> {
  try {
    let filePath = join(dir, name);
    let entry = await files.lstat(filePath);
    if (entry.isSymbolicLink()) {
      const counterpart = join(dir, counterpartName(name));
      if (
        !(await isDirectInstructionAlias(
          filePath,
          counterpart,
          files,
          READABLE_INSTRUCTION_ALIAS_RULES,
        ))
      )
        return false;
      filePath = counterpart;
      entry = await files.lstat(filePath);
    }
    if (!entry.isFile() || entry.isSymbolicLink()) return false;
    await files.assertReadable(filePath);
    return true;
  } catch (error) {
    const code = instructionFileErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

async function optionalEntry(
  path: string,
  files: Pick<InstructionFileReadPort, 'lstat'>,
): Promise<InstructionFileEntry | undefined> {
  try {
    return await files.lstat(path);
  } catch (error) {
    if (instructionFileErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

export async function resolveProjectInstructionFile(
  dir: string,
  files: InstructionFileReadPort,
  rules: InstructionAliasRules = EDITABLE_INSTRUCTION_ALIAS_RULES,
): Promise<InstructionFileTarget> {
  const agentsPath = join(dir, 'AGENTS.md');
  const claudePath = join(dir, 'CLAUDE.md');
  const [agents, claude] = await Promise.all([
    optionalEntry(agentsPath, files),
    optionalEntry(claudePath, files),
  ]);
  if (agents?.isSymbolicLink()) {
    if (
      (claude
        ? claude.isFile() && !claude.isSymbolicLink()
        : rules.danglingTarget === 'allow') &&
      (await isDirectInstructionAlias(agentsPath, claudePath, files, rules))
    ) {
      return {
        filePath: claudePath,
        exists: Boolean(claude),
        aliasPath: agentsPath,
      };
    }
    throw new UnsupportedInstructionLayoutError(
      'Cannot edit AGENTS.md through this symbolic link. Use a regular file or a link to CLAUDE.md in the same folder.',
    );
  }
  if (agents) {
    if (!agents.isFile())
      throw new UnsupportedInstructionLayoutError(
        'AGENTS.md must be a regular file.',
      );
    const mirrored =
      claude?.isFile() &&
      !claude.isSymbolicLink() &&
      (await files.readText(agentsPath)) === (await files.readText(claudePath));
    return {
      filePath: agentsPath,
      exists: true,
      ...(mirrored ? { mirrorPath: claudePath } : {}),
    };
  }
  if (claude) {
    if (claude.isSymbolicLink()) {
      if (
        rules.danglingTarget === 'allow' &&
        (await isDirectInstructionAlias(claudePath, agentsPath, files, rules))
      ) {
        return { filePath: agentsPath, exists: false, aliasPath: claudePath };
      }
      throw new UnsupportedInstructionLayoutError(
        'Cannot edit CLAUDE.md through this symbolic link. Use a regular instruction file.',
      );
    }
    if (!claude.isFile())
      throw new UnsupportedInstructionLayoutError(
        'CLAUDE.md must be a regular file.',
      );
    return { filePath: claudePath, exists: true };
  }
  return { filePath: agentsPath, exists: false };
}

export async function resolveOptionalProjectInstructionFile(
  dir: string,
  files: InstructionFileReadPort,
): Promise<InstructionFileTarget | undefined> {
  try {
    return await resolveProjectInstructionFile(dir, files);
  } catch (error) {
    if (error instanceof UnsupportedInstructionLayoutError) return undefined;
    throw error;
  }
}

export async function writeProjectInstructionFile(
  target: Pick<InstructionFileTarget, 'filePath' | 'mirrorPath'>,
  content: string,
  files: Pick<InstructionFileWritePort, 'writeText'>,
): Promise<void> {
  await files.writeText(target.filePath, content);
  if (target.mirrorPath) await files.writeText(target.mirrorPath, content);
}

export async function restoreProjectInstructionFiles(
  source: InstructionFileTarget,
  target: InstructionFileTarget,
  platform: NodeJS.Platform,
  files: InstructionFilePorts,
): Promise<void> {
  if (!source.exists || target.exists) return;
  const targetDir = dirname(target.filePath);
  const primaryName = basename(source.filePath);
  const destination = target.aliasPath
    ? target.filePath
    : join(targetDir, primaryName);
  await files.copyFileExclusive(source.filePath, destination);
  if (target.aliasPath) return;

  const counterpart = join(
    dirname(source.filePath),
    counterpartName(primaryName),
  );
  const entry = await optionalEntry(counterpart, files);
  if (!entry) return;
  const counterpartDestination = join(targetDir, counterpartName(primaryName));
  if (entry.isFile() && !entry.isSymbolicLink()) {
    await files.copyFileExclusive(counterpart, counterpartDestination);
  } else if (
    entry.isSymbolicLink() &&
    (await isDirectInstructionAlias(
      counterpart,
      source.filePath,
      files,
      EDITABLE_INSTRUCTION_ALIAS_RULES,
    ))
  ) {
    if (platform !== 'win32') {
      try {
        await files.symlink(primaryName, counterpartDestination);
        return;
      } catch (error) {
        const code = instructionFileErrorCode(error);
        if (code !== 'EPERM' && code !== 'EACCES') throw error;
      }
    }
    await files.copyFileExclusive(destination, counterpartDestination);
  }
}

function symlinkTargetsMatch(
  linkPath: string,
  existingTarget: string,
  expectedTarget: string,
): boolean {
  if (existingTarget === expectedTarget) return true;
  const linkDir = dirname(linkPath);
  return resolve(linkDir, existingTarget) === resolve(linkDir, expectedTarget);
}

export async function ensureRelativeSymlink(
  linkPath: string,
  targetPath: string,
  alias: InstructionAliasPort,
): Promise<void> {
  try {
    const existing = await alias.lstat(linkPath);
    if (existing.isSymbolicLink()) {
      const existingTarget = await alias.readlink(linkPath);
      if (symlinkTargetsMatch(linkPath, existingTarget, targetPath)) return;
    }
    await alias.remove(linkPath);
  } catch (error) {
    if (instructionFileErrorCode(error) !== 'ENOENT') throw error;
  }

  try {
    await alias.symlink(targetPath, linkPath);
  } catch (error) {
    if (instructionFileErrorCode(error) !== 'EEXIST') throw error;
    const existing = await alias.lstat(linkPath);
    if (!existing.isSymbolicLink()) throw error;
    const existingTarget = await alias.readlink(linkPath);
    if (!symlinkTargetsMatch(linkPath, existingTarget, targetPath)) throw error;
  }
}

async function replaceWithHardLinkOrCopy(
  linkPath: string,
  targetPath: string,
  alias: InstructionAliasPort,
): Promise<void> {
  const resolvedTargetPath = resolve(dirname(linkPath), targetPath);
  await alias.remove(linkPath);
  try {
    await alias.hardLink(resolvedTargetPath, linkPath);
  } catch {
    await alias.copyFile(resolvedTargetPath, linkPath);
  }
}

export async function ensureRelativeAlias(
  linkPath: string,
  targetPath: string,
  options: {
    readonly platform: NodeJS.Platform;
    readonly posixPermissionFallback: boolean;
  },
  alias: InstructionAliasPort,
): Promise<void> {
  if (options.platform === 'win32') {
    await replaceWithHardLinkOrCopy(linkPath, targetPath, alias);
    return;
  }
  if (!options.posixPermissionFallback) {
    await ensureRelativeSymlink(linkPath, targetPath, alias);
    return;
  }
  try {
    await ensureRelativeSymlink(linkPath, targetPath, alias);
  } catch (error) {
    const code = instructionFileErrorCode(error);
    if (code !== 'EPERM' && code !== 'EACCES') throw error;
    await replaceWithHardLinkOrCopy(linkPath, targetPath, alias);
  }
}

export class InstructionCounterpartCopyError extends Error {
  readonly copyError: unknown;

  constructor(cause: unknown) {
    super('The instruction counterpart could not be fully copied.');
    this.name = 'InstructionCounterpartCopyError';
    this.copyError = cause;
  }
}

export async function createRelativeAliasExclusive(
  linkPath: string,
  targetPath: string,
  platform: NodeJS.Platform,
  files: Pick<InstructionAliasPort, 'symlink' | 'hardLink'> &
    Pick<InstructionFileWritePort, 'copyFileExclusive'>,
  options: { allowWindowsCompatibilityFallback?: boolean } = {},
): Promise<'symlink' | 'hard-link' | 'copy'> {
  if (platform !== 'win32') {
    await files.symlink(targetPath, linkPath);
    return 'symlink';
  }
  const source = resolve(dirname(linkPath), targetPath);
  try {
    await files.hardLink(source, linkPath);
    return 'hard-link';
  } catch (error) {
    const code = instructionFileErrorCode(error);
    const compatibilityFallback =
      options.allowWindowsCompatibilityFallback &&
      (code === 'EPERM' || code === 'EACCES' || code === 'EISDIR');
    if (
      !compatibilityFallback &&
      !['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(code ?? '')
    )
      throw error;
    try {
      await files.copyFileExclusive(source, linkPath);
      return 'copy';
    } catch (copyError) {
      if (instructionFileErrorCode(copyError) === 'EEXIST') throw copyError;
      throw new InstructionCounterpartCopyError(copyError);
    }
  }
}

export interface MultiRepoGuidanceHeadings {
  readonly current: string;
  readonly legacy: string;
}

export function mergeMultiRepoGuidance(
  existingContent: string,
  defaultContent: string,
  headings: MultiRepoGuidanceHeadings,
): string {
  const currentIndex = existingContent.indexOf(headings.current);
  const headingIndex =
    currentIndex === -1
      ? existingContent.indexOf(headings.legacy)
      : currentIndex;
  const guidanceBlock = `${headings.current}\n\n${defaultContent.trim()}\n`;

  if (headingIndex === -1) {
    const trimmed = existingContent.trimEnd();
    return trimmed.length === 0
      ? `${guidanceBlock}\n`
      : `${trimmed}\n\n${guidanceBlock}\n`;
  }

  const before = existingContent.slice(0, headingIndex).trimEnd();
  return before.length === 0
    ? `${guidanceBlock}\n`
    : `${before}\n\n${guidanceBlock}\n`;
}
