import {
  getCurrentBranch,
  hasUncommittedChanges,
} from '@canopy/desktop-shared/lib/git';
import type {
  CloudPipelineRunCheckoutConfirmation,
  CloudPipelineRunCheckoutState,
} from '@canopy/desktop-shared/types/pipeline-cloud-runs';
import type { CloudPipelineRunCheckout } from '@canopy/protocol/canopy-core';
import {
  getAheadBehindCounts,
  getHeadCommitSha,
  getOriginPushUrls,
  getRemoteUrl,
} from '../lib/git';

export interface LocalCheckoutGit {
  branch(cwd: string): Promise<string>;
  head(cwd: string): Promise<string | null>;
  originUrl(cwd: string): Promise<string | null>;
  uncommitted(cwd: string): Promise<boolean>;
  divergence(
    cwd: string,
    branch: string,
  ): Promise<{ ahead: number; behind: number } | null>;
  pushUrls(cwd: string): Promise<readonly string[]>;
}

export type LocalCheckoutPush = (confirmed: {
  readonly branch: string;
  readonly headSha: string;
}) => Promise<void>;

export const LOCAL_CHECKOUT_GIT: LocalCheckoutGit = {
  branch: (cwd) => getCurrentBranch(cwd),
  head: (cwd) => getHeadCommitSha(cwd),
  originUrl: (cwd) => getRemoteUrl(cwd),
  uncommitted: (cwd) => hasUncommittedChanges(cwd),
  async divergence(cwd, branch) {
    try {
      return await getAheadBehindCounts(cwd, 'HEAD', `origin/${branch}`);
    } catch {
      return null;
    }
  },
  pushUrls: (cwd) => getOriginPushUrls(cwd),
};

const GITHUB_REMOTE = [
  /^https?:\/\/(?:[^@/]+@)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/,
  /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/,
];

export function githubRepositoryOfRemote(url: string): string | null {
  const trimmed = url.trim();
  for (const pattern of GITHUB_REMOTE) {
    const match = pattern.exec(trimmed);
    if (match?.[1] !== undefined && match[2] !== undefined)
      return `${match[1]}/${match[2]}`;
  }
  return null;
}

export const LOCAL_CHECKOUT_COPY = {
  notGitHub:
    "This task's repository isn't on GitHub, so it can't run in the cloud. Pick a GitHub repository under Working directory, or run it on this computer.",
  detached:
    'This task has no branch checked out. Check out a branch to run it in the cloud.',
  noCommit:
    'This task has no commits yet. Commit and push them to run it in the cloud.',
  behind:
    "This task's branch is behind GitHub. Pull it first, so the cloud runs what you see.",
  moved:
    "This task's repository, branch or commits changed since you confirmed. Review them and run again.",
  movedSinceSent:
    "This task's repository, branch or commits changed since this run was sent. Run it again from where the task is now.",
  pushElsewhere:
    "This task's origin pushes somewhere other than its GitHub repository, so it can't run in the cloud. Run it on this computer.",
} as const;

export type LocalCheckoutOutcome =
  | { readonly kind: 'ready'; readonly checkout: CloudPipelineRunCheckout }
  | {
      readonly kind: 'confirm';
      readonly state: CloudPipelineRunCheckoutState;
    }
  | { readonly kind: 'refused'; readonly message: string };

export async function resolveLocalCheckout(
  cwd: string,
  confirmed: CloudPipelineRunCheckoutConfirmation | undefined,
  push: LocalCheckoutPush,
  git: LocalCheckoutGit = LOCAL_CHECKOUT_GIT,
): Promise<LocalCheckoutOutcome> {
  const url = await git.originUrl(cwd);
  const repository = url === null ? null : githubRepositoryOfRemote(url);
  if (repository === null)
    return { kind: 'refused', message: LOCAL_CHECKOUT_COPY.notGitHub };
  const pushUrls = await git.pushUrls(cwd);
  if (
    pushUrls.some(
      (pushUrl) =>
        githubRepositoryOfRemote(pushUrl)?.toLowerCase() !==
        repository.toLowerCase(),
    )
  )
    return { kind: 'refused', message: LOCAL_CHECKOUT_COPY.pushElsewhere };
  const branch = (await git.branch(cwd)).trim();
  if (branch === '' || branch === 'HEAD')
    return { kind: 'refused', message: LOCAL_CHECKOUT_COPY.detached };
  const headSha = await git.head(cwd);
  if (headSha === null)
    return { kind: 'refused', message: LOCAL_CHECKOUT_COPY.noCommit };
  const [divergence, uncommitted] = await Promise.all([
    git.divergence(cwd, branch),
    git.uncommitted(cwd),
  ]);
  if (divergence !== null && divergence.behind > 0)
    return { kind: 'refused', message: LOCAL_CHECKOUT_COPY.behind };
  const unpushed = divergence === null ? null : divergence.ahead;
  const ready = {
    kind: 'ready',
    checkout: { repository, branch, headSha },
  } as const;
  if (
    confirmed !== undefined &&
    (confirmed.repository.toLowerCase() !== repository.toLowerCase() ||
      confirmed.branch !== branch ||
      confirmed.headSha !== headSha)
  )
    return { kind: 'refused', message: LOCAL_CHECKOUT_COPY.moved };
  if (unpushed === 0 && !uncommitted) return ready;
  if (confirmed === undefined)
    return {
      kind: 'confirm',
      state: {
        repository,
        branch,
        headSha,
        published: unpushed !== null,
        unpushedCommits: unpushed ?? 0,
        uncommittedChanges: uncommitted,
      },
    };
  if (unpushed !== 0) await push({ branch, headSha });
  return ready;
}
