import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export interface CheckoutReads<Remote> {
  currentBranch(repoPath: string): Promise<string>;
  remote(repoPath: string): Promise<Remote | null>;
}

interface LinkedCheckout {
  repository: string;
  branch: string | null;
}

async function isMissing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return Reflect.get(Object(error), 'code') === 'ENOENT';
  }
}

async function readLinkedCheckout(
  repoPath: string,
): Promise<LinkedCheckout | null> {
  const user = process.getuid?.();
  if (user === undefined) return null;
  const pointerPath = join(repoPath, '.git');
  const pointerStats = await lstat(pointerPath);
  if (!pointerStats.isFile()) return null;
  const pointer = /^gitdir: ([^\r\n]+)\n?$/.exec(
    await readFile(pointerPath, 'utf8'),
  );
  if (!pointer) return null;
  const gitDirectory = resolve(repoPath, pointer[1]);
  const owners = [
    pointerStats,
    await stat(repoPath),
    await stat(gitDirectory),
  ].map(({ uid }) => uid);
  if (owners.some((uid) => uid !== user)) return null;
  if (!(await isMissing(join(gitDirectory, 'config.worktree')))) return null;
  const common = /^([^\r\n]+)\n?$/.exec(
    await readFile(join(gitDirectory, 'commondir'), 'utf8'),
  );
  if (!common) return null;
  const head = /^ref: refs\/heads\/([^\s.]\S*)\n?$/.exec(
    await readFile(join(gitDirectory, 'HEAD'), 'utf8'),
  );
  return {
    repository: await realpath(resolve(gitDirectory, common[1])),
    branch: head?.[1] ?? null,
  };
}

export function createSweepCheckoutReads<Remote>(
  direct: CheckoutReads<Remote>,
): CheckoutReads<Remote> {
  const remotes = new Map<string, Remote>();
  const linked = (repoPath: string): Promise<LinkedCheckout | null> =>
    readLinkedCheckout(repoPath).catch(() => null);
  return {
    async currentBranch(repoPath): Promise<string> {
      const checkout = remotes.size > 0 ? await linked(repoPath) : null;
      return checkout?.branch && remotes.has(checkout.repository)
        ? checkout.branch
        : direct.currentBranch(repoPath);
    },
    async remote(repoPath): Promise<Remote | null> {
      const checkout = await linked(repoPath);
      const known = checkout && remotes.get(checkout.repository);
      if (known) return known;
      const remote = await direct.remote(repoPath);
      if (checkout && remote) remotes.set(checkout.repository, remote);
      return remote;
    },
  };
}
