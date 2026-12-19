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
  const ok = async (
    args: readonly string[],
    timeoutMs: number,
  ): Promise<string | undefined> => {
    const out = await git(args, { timeoutMs, skipLfsSmudge: true });
    return out.code === 0 ? out.stdout.trim() : undefined;
  };
  try {
    await mkdir(root, { recursive: true });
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
    const symbolic = await git(
      ['-C', stage, 'symbolic-ref', '--quiet', 'HEAD'],
      {
        timeoutMs: PROBE_TIMEOUT_MS,
        skipLfsSmudge: true,
      },
    );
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
