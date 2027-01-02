import { constants, type Stats } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const SHELF = 'root-converting';
const DAEMON_SHELF = 'root-repair';
const KEPT = 'root-kept';

const DAEMON_SHELF_IN_USE_MS = 30 * 60_000;

export type DefaultInstructions = () => Promise<string>;

type ReturnFiles = (
  root: string,
  defaultInstructions: DefaultInstructions,
) => Promise<void>;

export interface KeptRootFiles {
  readonly root: string;
  readonly kept: string;
  readonly entries: readonly string[];
}

export interface WorkspaceRootShelfPorts {
  configFileNames(root: string): readonly string[];
  onKept(files: KeptRootFiles): void;
}

export interface WorkspaceRootShelf {
  readonly shelvePlainRoot: (root: string) => Promise<void>;
  readonly returnShelvedFiles: ReturnFiles;
  readonly recoverShelvedFiles: ReturnFiles;
  readonly shelveDaemonRoot: (root: string) => Promise<void>;
  readonly undoShelveDaemonRoot: (root: string) => Promise<void>;
  readonly returnDaemonShelvedFiles: ReturnFiles;
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

function beside(root: string, name: string): string {
  return join(dirname(root), `.${basename(root)}-${name}`);
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

async function removeIfEmpty(folder: string): Promise<boolean> {
  try {
    await rmdir(folder);
    return true;
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOTEMPTY' || code === 'EEXIST') return false;
    throw error;
  }
}

async function shelvePlainRoot(root: string): Promise<void> {
  if ((await lstat(root)).isSymbolicLink())
    throw new Error(
      `"${root}" is a link to another folder, so it can't become a checkout.`,
    );
  await access(root, constants.W_OK);
  for (const entry of await readdir(root, { withFileTypes: true }))
    if (entry.isDirectory())
      await access(join(root, entry.name), constants.W_OK);
  await rename(root, beside(root, SHELF));
}

async function shelveDaemonRoot(root: string): Promise<void> {
  if ((await lstat(root)).isSymbolicLink())
    throw new Error(
      `"${root}" is a link to another folder, so it can't become a checkout.`,
    );
  const shelf = beside(root, DAEMON_SHELF);
  await mkdir(shelf);
  for (const name of await readdir(root))
    await rename(join(root, name), join(shelf, name));
  await rmdir(root);
}

export function createWorkspaceRootShelf(
  ports: WorkspaceRootShelfPorts,
): WorkspaceRootShelf {
  const returnShelvedFiles: ReturnFiles = (root, defaultInstructions) =>
    emptyShelf(beside(root, SHELF), root, defaultInstructions, ports);
  const returnDaemonShelvedFiles: ReturnFiles = (root, defaultInstructions) =>
    emptyShelf(beside(root, DAEMON_SHELF), root, defaultInstructions, ports);
  return {
    shelvePlainRoot,
    returnShelvedFiles,
    recoverShelvedFiles: async (root, defaultInstructions) => {
      const daemonShelf = beside(root, DAEMON_SHELF);
      const found = await lstatOrNull(daemonShelf);
      if (found && Date.now() - found.mtimeMs < DAEMON_SHELF_IN_USE_MS)
        throw new Error(
          `Files of "${root}" are in "${daemonShelf}", which may still be in use. They are moved back when the project is loaded later.`,
        );
      await returnShelvedFiles(root, defaultInstructions);
      await returnDaemonShelvedFiles(root, defaultInstructions);
    },
    shelveDaemonRoot,
    undoShelveDaemonRoot: (root) =>
      emptyShelf(beside(root, DAEMON_SHELF), root, null, ports),
    returnDaemonShelvedFiles,
  };
}

async function emptyShelf(
  shelf: string,
  root: string,
  defaultInstructions: DefaultInstructions | null,
  ports: WorkspaceRootShelfPorts,
): Promise<void> {
  if (!(await lstatOrNull(shelf))) return;
  const current = await lstatOrNull(root);
  if (!current) {
    await rename(shelf, root);
    return;
  }
  if (!current.isDirectory())
    throw new Error(
      `"${root}" is not a folder. Its earlier files are in "${shelf}".`,
    );

  const failures: unknown[] = [];
  await moveInto(
    shelf,
    root,
    defaultInstructions && (await lstatOrNull(join(root, '.git')))
      ? checkoutRules(ports.configFileNames(root), defaultInstructions)
      : NO_RULES,
    failures,
  );
  if (failures.length > 0) {
    const [first] = failures;
    throw new Error(
      `Couldn't move every file back to "${root}". The others are in "${shelf}" and are moved back when the project is loaded again: ${first instanceof Error ? first.message : String(first)}`,
    );
  }
  if (await removeIfEmpty(shelf)) return;

  let kept = beside(root, KEPT);
  for (let copy = 2; await lstatOrNull(kept); copy += 1)
    kept = `${beside(root, KEPT)}-${copy}`;
  await rename(shelf, kept);
  ports.onKept({ root, kept, entries: await readdir(kept).catch(() => []) });
}

interface MoveRules {
  readonly heldBack: ReadonlySet<string>;
  isDefault(name: string, source: string): Promise<boolean>;
}

const NO_RULES: MoveRules = {
  heldBack: new Set(),
  isDefault: () => Promise.resolve(false),
};

function checkoutRules(
  configFileNames: readonly string[],
  defaultInstructions: DefaultInstructions,
): MoveRules {
  return {
    heldBack: new Set(['.git', '.gitignore', ...configFileNames]),
    isDefault: async (name, source) => {
      if (name !== 'CLAUDE.md' && name !== 'AGENTS.md') return false;
      try {
        const stats = await lstat(source);
        if (stats.isSymbolicLink())
          return (
            name === 'AGENTS.md' && (await readlink(source)) === 'CLAUDE.md'
          );
        return (
          stats.isFile() &&
          (await readFile(source, 'utf8')) === (await defaultInstructions())
        );
      } catch {
        return false;
      }
    },
  };
}

async function moveInto(
  from: string,
  to: string,
  rules: MoveRules,
  failures: unknown[],
): Promise<void> {
  for (const name of await readdir(from)) {
    const source = join(from, name);
    const target = join(to, name);
    try {
      if (!(await lstatOrNull(target))) {
        if (!rules.heldBack.has(name)) await rename(source, target);
      } else if (await areFoldersToMerge(source, target)) {
        await moveInto(source, target, NO_RULES, failures);
        await removeIfEmpty(source);
      } else if (
        (await isSameFile(source, target)) ||
        (await rules.isDefault(name, source))
      ) {
        await unlink(source);
      }
    } catch (error) {
      failures.push(error);
    }
  }
}

async function areFoldersToMerge(
  source: string,
  target: string,
): Promise<boolean> {
  if (basename(source) === '.git') return false;
  try {
    const [mine, theirs] = await Promise.all([lstat(source), lstat(target)]);
    if (!mine.isDirectory() || !theirs.isDirectory()) return false;
    return (
      !(await readdir(source)).includes('.git') ||
      (await readdir(target)).length === 0
    );
  } catch {
    return false;
  }
}

async function isSameFile(source: string, target: string): Promise<boolean> {
  try {
    const [mine, theirs] = await Promise.all([lstat(source), lstat(target)]);
    if (mine.isSymbolicLink() && theirs.isSymbolicLink())
      return (await readlink(source)) === (await readlink(target));
    if (
      !mine.isFile() ||
      !theirs.isFile() ||
      mine.size !== theirs.size ||
      (mine.mode & 0o100) !== (theirs.mode & 0o100)
    )
      return false;
    const [mineBytes, theirBytes] = await Promise.all([
      readFile(source),
      readFile(target),
    ]);
    return mineBytes.equals(theirBytes);
  } catch {
    return false;
  }
}
