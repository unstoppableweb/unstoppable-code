import { createHash, randomBytes } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { STRICT_REMOTE_CONFIG } from '@canopy/core-runtime/node/catalog/plugin-write-security';
import { parseRemoteDefaultBranch } from '@canopy/core-runtime/node/git';
import type { DaemonPluginGit } from './plugin-install-host';

/*
 * CAN-9911 A1: main's CAN-10103 / CAN-10114 Codex leg for a share-named
 * marketplace (plugin-service.ts prepareSharedCodexMarketplace). Codex never
 * fetches it; Canopy makes its own LFS-free strict checkout, at the folder
 * main uses, and Codex adds that folder. Only the first checkout is the
 * daemon's: replacing one could pull the files from under a Codex install
 * main still has open (CAN-7546), so a folder or any leftover of one goes
 * back to main before any effect.
 */

export const SHARED_MARKETPLACE_CODEX_REFUSAL =
  "Codex doesn't add a marketplace that came from a share. Its files could make Codex contact a server the marketplace names.";
export const SHARED_MARKETPLACE_CODEX_PREPARE_FAILURE =
  "Codex couldn't get a copy of a marketplace that came from a share. Try again later.";

const CLONE_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 30_000;
/** As main: https without credentials, or `git@host:path`; else refused. */
const CLONEABLE_SOURCE = /^(?:https:\/\/[^/@\s]+\/[^\s]+|git@[^:/\s]+:[^\s]+)$/;
const FULL_COMMIT = /^[0-9a-f]{40}$/;

export const sharedCodexCheckoutRoot = (dataRoot: string): string =>
  join(dataRoot, 'codex-shared-marketplaces');

/** `repo` and `repo.git` name the same repository, so they share a folder. */
export function sharedCodexCheckoutKey(source: string): string {
  return createHash('sha256')
    .update(source.replace(/\/+$/, '').replace(/\.git$/, ''))
    .digest('hex')
    .slice(0, 32);
}

/**
 * What the daemon may do for this source before any effect: refuse it (as
 * main), clone it (no checkout or leftover yet), or leave it to main.
 */
export async function planSharedCodexCheckout(
  dataRoot: string,
  source: string,
): Promise<'refuse' | 'clone' | 'main'> {
  if (!CLONEABLE_SOURCE.test(source)) return 'refuse';
  const key = sharedCodexCheckoutKey(source);
  const names = await readdir(sharedCodexCheckoutRoot(dataRoot)).catch(
    (error: unknown) => {
      if (Reflect.get(Object(error), 'code') === 'ENOENT') return [];
      throw error;
    },
  );
  return names.some(
    (name) =>
      name === key ||
      name.startsWith(`.stage-${key}-`) ||
      name.startsWith(`.retired-${key}-`),
  )
    ? 'main'
    : 'clone';
}

async function sharedCheckoutHead(
  dir: string,
  git: DaemonPluginGit,
): Promise<string | null> {
  const isRepository = await stat(join(dir, '.git')).then(
    (stats) => stats.isDirectory(),
    () => false,
  );
  if (!isRepository) return null;
  const out = await git(
    ['-C', dir, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
    { timeoutMs: PROBE_TIMEOUT_MS, skipLfsSmudge: true },
  );
  const head = out.code === 0 ? out.stdout.trim() : '';
  return FULL_COMMIT.test(head) ? head : null;
}

async function cloneStrictCheckoutToStage(
  source: string,
  stage: string,
  git: DaemonPluginGit,
): Promise<string | undefined> {
  const ok = async (
    args: readonly string[],
    timeoutMs: number,
  ): Promise<string | undefined> => {
    const out = await git(args, { timeoutMs, skipLfsSmudge: true });
    return out.code === 0 ? out.stdout.trim() : undefined;
  };
  const cloned = await ok(
    [...STRICT_REMOTE_CONFIG, 'clone', '--no-checkout', '--', source, stage],
    CLONE_TIMEOUT_MS,
  );
  if (cloned === undefined) return undefined;
  // Its own `.git` first, so no probe answers for an enclosing repository.
  const isRepository = await stat(join(stage, '.git')).then(
    (stats) => stats.isDirectory(),
    () => false,
  );
  if (!isRepository) return undefined;
  // As main's refuseInvalidClonedHead (CAN-7169): a remote HEAD naming a
  // branch Git wouldn't accept is refused. Exit 1 is no symbolic HEAD.
  const symbolic = await git(['-C', stage, 'symbolic-ref', '--quiet', 'HEAD'], {
    timeoutMs: PROBE_TIMEOUT_MS,
    skipLfsSmudge: true,
  });
  if (symbolic.code !== 0 && symbolic.code !== 1) return undefined;
  const ref = symbolic.code === 0 ? symbolic.stdout.trim() : '';
  if (
    ref.startsWith('refs/heads/') &&
    !parseRemoteDefaultBranch(ref.slice('refs/heads/'.length), 'clone-head')
  )
    return undefined;
  const head = await ok(
    ['-C', stage, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
    PROBE_TIMEOUT_MS,
  );
  if (head === undefined || !FULL_COMMIT.test(head)) return undefined;
  // As main's withoutCheckoutFilters: a template's attributes come back.
  const attributes = join(stage, '.git', 'info', 'attributes');
  const kept = await readFile(attributes).catch((error: unknown) => {
    if (Reflect.get(Object(error), 'code') === 'ENOENT') return null;
    throw error;
  });
  await mkdir(join(stage, '.git', 'info'), { recursive: true });
  await writeFile(attributes, '* -filter\n', 'utf8');
  let checkedOut: string | undefined;
  try {
    checkedOut = await ok(
      ['-C', stage, ...STRICT_REMOTE_CONFIG, 'checkout', '-q', '-f'],
      CLONE_TIMEOUT_MS,
    );
  } finally {
    await (kept === null
      ? rm(attributes, { force: true })
      : writeFile(attributes, kept));
  }
  if (checkedOut === undefined) return undefined;
  // Codex writes this only for its own checkouts, and Canopy reads a
  // marketplace's source from it: one shipped in the repository can't name
  // another source.
  await rm(join(stage, '.codex-marketplace-install.json'), { force: true });
  return head;
}

/**
 * The strict clone (redirects, hooks, submodules, bundle and promisor
 * addresses off; LFS smudging and every checkout filter off) into a fresh
 * stage, renamed to the folder once it has its own `.git` and a full-commit
 * HEAD. Undefined when any step fails; the stage never stays.
 */
export async function cloneSharedCodexCheckout(
  dataRoot: string,
  source: string,
  git: DaemonPluginGit,
): Promise<string | undefined> {
  const root = sharedCodexCheckoutRoot(dataRoot);
  const key = sharedCodexCheckoutKey(source);
  const folder = join(root, key);
  const stage = join(root, `.stage-${key}-${randomBytes(8).toString('hex')}`);
  try {
    await mkdir(root, { recursive: true });
    const head = await cloneStrictCheckoutToStage(source, stage, git);
    if (head === undefined) return undefined;
    // Never over a folder that appeared since the plan (rename replaces an
    // empty one): that checkout is main's.
    const taken = await lstat(folder).then(
      () => true,
      (error: unknown) => Reflect.get(Object(error), 'code') !== 'ENOENT',
    );
    if (taken) return undefined;
    await rename(stage, folder);
    return folder;
  } catch {
    return undefined;
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * CAN-10103 / CAN-10114 for daemon-owned `core.catalog.source.refresh`:
 * reuses or refreshes Canopy's own strict LFS-free checkout of a share-named
 * repository (recovering retired leftovers and swapping atomically) so Codex
 * always reads the local folder and never contacts the remote.
 */
const INSTALL_FENCE_PREFIX = '.codex-install-open-';

async function hasLiveCodexInstallFence(root: string): Promise<boolean> {
  const names = await readdir(root).catch(() => []);
  for (const name of names) {
    if (!name.startsWith(INSTALL_FENCE_PREFIX)) continue;
    const pid = Number(name.slice(INSTALL_FENCE_PREFIX.length));
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if (Reflect.get(Object(error), 'code') === 'EPERM') return true;
    }
  }
  return false;
}

export async function prepareSharedCodexCheckout(
  dataRoot: string,
  source: string,
  git: DaemonPluginGit,
  options: { readonly refresh: boolean },
): Promise<{ readonly folder: string; readonly changed: boolean } | undefined> {
  if (!CLONEABLE_SOURCE.test(source)) return undefined;
  const root = sharedCodexCheckoutRoot(dataRoot);
  const key = sharedCodexCheckoutKey(source);
  const folder = join(root, key);
  await mkdir(root, { recursive: true });
  const leftovers = (await readdir(root)).filter(
    (name) =>
      name.startsWith(`.stage-${key}-`) || name.startsWith(`.retired-${key}-`),
  );
  let head = await sharedCheckoutHead(folder, git);
  for (const name of leftovers) {
    const leftover = join(root, name);
    if (
      head === null &&
      name.startsWith('.retired-') &&
      (await sharedCheckoutHead(leftover, git)) !== null
    ) {
      await rm(folder, { recursive: true, force: true });
      await rename(leftover, folder);
      head = await sharedCheckoutHead(folder, git);
      continue;
    }
    await rm(leftover, { recursive: true, force: true });
  }
  if (head !== null && !options.refresh) return { folder, changed: false };
  const kept = head === null ? undefined : { folder, changed: false };
  // CAN-7546: keep an existing checkout intact while a Codex install is open.
  if (head !== null && (await hasLiveCodexInstallFence(root))) return kept;
  const random = randomBytes(8).toString('hex');
  const stage = join(root, `.stage-${key}-${random}`);
  try {
    const staged = await cloneStrictCheckoutToStage(source, stage, git);
    if (staged === undefined || staged === head) return kept;
    if (head !== null && (await hasLiveCodexInstallFence(root))) return kept;
    const retired = join(root, `.retired-${key}-${random}`);
    let moved = false;
    if (head !== null) {
      const parked = await rename(folder, retired).then(
        () => 'parked' as const,
        (error: unknown) =>
          Reflect.get(Object(error), 'code') === 'ENOENT'
            ? ('missing' as const)
            : ('failed' as const),
      );
      if (parked === 'failed') return kept;
      moved = parked === 'parked';
    } else {
      await rm(folder, { recursive: true, force: true });
    }
    try {
      await rename(stage, folder);
    } catch {
      if (!moved) return undefined;
      const restored = await rename(retired, folder).then(
        () => true,
        () => false,
      );
      return restored ? kept : undefined;
    }
    await rm(retired, { recursive: true, force: true }).catch(() => undefined);
    return { folder, changed: true };
  } catch {
    return kept;
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
  }
}
