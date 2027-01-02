import { realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { namesOfSecretFile } from '@canopy/core-runtime/node/agent/secrets';
import {
  parseGitNameStatusZ,
  parseGitPathListZ,
} from '@canopy/core-runtime/node/git/change-set';
import {
  readGitDefaultBranchFreshnessAt,
  selectGitDefaultBranch,
} from '@canopy/core-runtime/node/git/default-branch';
import {
  GIT_CONVENTIONAL_DEFAULT_BRANCHES,
  type GitRepositoryRead,
  type GitRepositoryReader,
} from '@canopy/core-runtime/node/git/repository-reads';
import { isReviewBranchName } from '@canopy/core-runtime/node/git/review-fingerprint-reads';
import type { ViewSecrets } from './agent-secret-guard';

const GIT_TIMEOUT_MS = 60_000;
const LOCAL_BRANCH = 'refs/heads/';
const ORIGIN_BRANCH = 'refs/remotes/origin/';
const LIKELY_DEFAULTS = ['main', 'master', 'develop', 'dev', 'trunk'];

export interface SharedRunCheckout {
  readonly path: string;
  readonly baseBranch: string | null;
}

export interface SharedRunDiffOptions {
  readonly dataRoot: string;
  readonly git: Pick<GitRepositoryReader, 'read'>;
  readonly signal: AbortSignal;
}

type Read = (read: GitRepositoryRead, path?: string) => Promise<string | null>;

const branchUnder = (prefix: string, ref: string | null): string | null =>
  ref?.startsWith(prefix) === true
    ? ref.replace(/\r?\n$/, '').slice(prefix.length) || null
    : null;

async function localDefaultBranch(
  read: Read,
  commonDir: string | null,
): Promise<string | null> {
  const current = branchUnder(
    LOCAL_BRANCH,
    await read({ kind: 'symbolic-head' }),
  );
  const atRoot = commonDir
    ? branchUnder(
        LOCAL_BRANCH,
        await read({ kind: 'symbolic-head' }, dirname(commonDir)),
      )
    : null;
  if (atRoot && atRoot !== current) return atRoot;
  const rank = (name: string): number => {
    const at = LIKELY_DEFAULTS.indexOf(name.toLowerCase());
    return at === -1 ? LIKELY_DEFAULTS.length : at;
  };
  const names = ((await read({ kind: 'branch-refs' })) ?? '')
    .split('\n')
    .flatMap(
      (line) => branchUnder(LOCAL_BRANCH, line.split('\t')[0] ?? null) ?? [],
    )
    .filter((name) => name !== current)
    .sort(
      (left, right) => rank(left) - rank(right) || left.localeCompare(right),
    );
  return names[0] ?? null;
}

async function defaultBranch(
  read: Read,
  dataRoot: string,
  path: string,
): Promise<string | null> {
  const [commonDirText, originUrl] = await Promise.all([
    read({ kind: 'common-dir' }),
    read({ kind: 'origin-url' }),
  ]);
  const commonDir = commonDirText
    ? await realpath(resolve(path, commonDirText.trim())).catch(() => null)
    : null;
  const { defaultBranch: selected } = await selectGitDefaultBranch(
    {
      readHint: async () =>
        commonDir && originUrl?.trim()
          ? readGitDefaultBranchFreshnessAt(
              join(dataRoot, 'git-default-branch-freshness.json'),
              { commonDir, originUrl: originUrl.trim() },
            )
          : null,
      readRemoteHead: () => Promise.resolve(null),
      readLocalOriginHead: async () =>
        branchUnder(ORIGIN_BRANCH, await read({ kind: 'origin-head' })),
      readConventional: async () => {
        for (const branch of GIT_CONVENTIONAL_DEFAULT_BRANCHES)
          if ((await read({ kind: 'origin-branch', branch })) !== null)
            return branch;
        return null;
      },
    },
    { now: Date.now(), allowRemoteLookup: false },
  );
  return selected ?? localDefaultBranch(read, commonDir);
}

async function comparisonBase(
  read: Read,
  { path, baseBranch }: SharedRunCheckout,
  dataRoot: string,
): Promise<string> {
  const branch = baseBranch ?? (await defaultBranch(read, dataRoot, path));
  if (!branch) return 'HEAD';
  if (/^[a-f0-9]{40}$/i.test(branch)) {
    const base = (await read({ kind: 'merge-base', ref: branch }))?.trim();
    if (base) return base;
  }
  if (!isReviewBranchName(branch)) return 'HEAD';
  for (const ref of [`${ORIGIN_BRANCH}${branch}`, `${LOCAL_BRANCH}${branch}`]) {
    if ((await read({ kind: 'review-ref-exists', ref })) === null) continue;
    return (await read({ kind: 'review-merge-base', ref }))?.trim() || 'HEAD';
  }
  return 'HEAD';
}

async function touchesSecretFile(
  path: string,
  changed: readonly string[],
  files: ReadonlySet<string>,
): Promise<boolean> {
  if (files.size === 0) return false;
  for (const name of changed) {
    const named = join(path, name);
    const target = await realpath(named).catch(() => named);
    if (
      [...namesOfSecretFile(target), ...namesOfSecretFile(named)].some((one) =>
        files.has(one),
      )
    )
      return true;
  }
  return false;
}

export async function readSharedRunPatch(
  checkout: SharedRunCheckout,
  secrets: ViewSecrets,
  options: SharedRunDiffOptions,
): Promise<string> {
  const { path } = checkout;
  const invocation = {
    signal: AbortSignal.any([
      options.signal,
      AbortSignal.timeout(GIT_TIMEOUT_MS),
    ]),
    environment: undefined,
  };
  const read: Read = (command, cwd = path) =>
    options.git.read(command, cwd, invocation).catch(() => {
      invocation.signal.throwIfAborted();
      return null;
    });
  const base = await comparisonBase(read, checkout, options.dataRoot);
  const [patch, names, untracked] = await Promise.all([
    read({ kind: 'review-patch', base }),
    read({ kind: 'diff-name-status', range: { kind: 'worktree', base } }),
    read({ kind: 'untracked-files' }),
  ]);
  if (patch === null || names === null || untracked === null) return '';
  const changed = [
    ...parseGitNameStatusZ(names).flatMap(({ path: name, previousPath }) =>
      previousPath === undefined ? [name] : [name, previousPath],
    ),
    ...parseGitPathListZ(untracked),
  ];
  return (await touchesSecretFile(path, changed, secrets.files))
    ? ''
    : patch.trimEnd();
}
