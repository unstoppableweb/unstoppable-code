import { createAndVerifyGitCheckout } from './branch-writes';
import type {
  WorkerGitWorktreeAddMode,
  WorkerGitWorktreeAdded,
} from './worker-git-worktree-writes';
import {
  madeGitWorktreeBranch,
  readGitWorktreeStartCommit,
  type GitWorktreeStartCommitPort,
} from './worktree-writes';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Host facts and effects for a revision 2 worktree add, in one repository. */
export interface GitWorktreeModeAddPort extends GitWorktreeStartCommitPort {
  fetch(): Promise<void>;
  localBranchExists(branch: string): Promise<boolean>;
  remoteBranchExists(branch: string): Promise<boolean>;
  availableBranchName(branch: string): Promise<string>;
  /** A full ref's commit, or undefined when Git has no such ref. */
  refTip(ref: string): Promise<string | undefined>;
  /** The new checkout's symbolic HEAD, or null when it is detached. */
  readTargetHeadRef(): Promise<string | null>;
  readTrackingConfig(): Promise<string>;
  /** Whether Git lists the target as a worktree and its `.git` exists. */
  targetExists(): Promise<boolean>;
  add(
    branch: string,
    startPoint: string | null,
    create: boolean,
    options?: { readonly track?: boolean; readonly noGuessRemote?: boolean },
  ): Promise<void>;
  removeTarget(): Promise<void>;
}

/** The branch a `-b` add made and the commit it made it at (CAN-10710). */
interface MadeBranch {
  readonly name: string;
  readonly commit: string | undefined;
}

async function addFromStartPoint(
  port: GitWorktreeModeAddPort,
  branch: string,
  startPoint: string,
  options: {
    readonly trackingRef?: string;
    readonly exactBranchName?: boolean;
    readonly forceTracking?: boolean;
  },
): Promise<MadeBranch> {
  const name = options.exactBranchName
    ? branch
    : await port.availableBranchName(branch);
  const { trackingRef } = options;
  const add = (): Promise<void> =>
    port.add(name, trackingRef ?? startPoint, true, {
      ...(options.forceTracking && { track: true }),
    });
  if (!trackingRef) {
    const commit = await readGitWorktreeStartCommit(port, startPoint);
    await add();
    return { name, commit };
  }
  const expectedTip = startPoint.replace(/\^\{commit\}$/, '');
  if (!OBJECT_ID.test(expectedTip))
    throw new Error('Worktree tracking requires a pinned commit.');
  await createAndVerifyGitCheckout(
    {
      readHeadRef: () => port.readTargetHeadRef(),
      branchExists: () => port.localBranchExists(name),
      readBranchTip: () => port.refTip(`refs/heads/${name}`),
      readSourceTip: () => port.refTip(trackingRef),
      readTrackingConfig: () => port.readTrackingConfig(),
      worktreeExists: () => port.targetExists(),
    },
    { branch: name, expectedTip, create: add },
  );
  // The checkout verified the branch at the pinned commit.
  return { name, commit: expectedTip };
}

/**
 * Worktree create's revision 2 add modes, as the desktop's
 * `createWorktreeFromStartPoint` and `createWorktreeForExistingBranch` run
 * them, over a host port (CAN-9221).
 */
export async function addGitWorktreeWithMode(
  port: GitWorktreeModeAddPort,
  branch: string,
  mode: WorkerGitWorktreeAddMode,
): Promise<WorkerGitWorktreeAdded> {
  // Every `-b` add makes its branch (Git refuses one that exists); checking
  // out an existing local branch does not (CAN-10536).
  if (mode.kind === 'startPoint') {
    const made = await addFromStartPoint(port, branch, mode.startPoint, {
      ...(mode.trackingRef !== undefined && {
        trackingRef: mode.trackingRef,
      }),
    });
    return madeGitWorktreeBranch(made.name, made.commit);
  }
  const { namespace } = mode;
  await port.fetch();
  if (namespace === 'origin') {
    const ref = `refs/remotes/origin/${branch}`;
    const commit = await port.refTip(ref);
    if (commit === undefined || !OBJECT_ID.test(commit))
      throw new Error(`Branch "${branch}" was not found`);
    // A local branch of the same name is a different identity; never attach it.
    if (await port.localBranchExists(branch))
      throw new Error(`Branch "${branch}" exists locally`);
    const made = await addFromStartPoint(port, branch, `${commit}^{commit}`, {
      trackingRef: ref,
      exactBranchName: true,
      forceTracking: true,
    });
    return madeGitWorktreeBranch(made.name, made.commit);
  }
  if (await port.localBranchExists(branch)) {
    await port.add(branch, null, false, {
      ...(namespace === 'local' && { noGuessRemote: true }),
    });
    if (
      namespace === 'local' &&
      (await port.readTargetHeadRef()) !== `refs/heads/${branch}`
    ) {
      await port.removeTarget();
      throw new Error(`Branch "${branch}" could not be checked out`);
    }
    return { branch, created: false };
  }
  if (namespace !== 'local' && (await port.remoteBranchExists(branch))) {
    const startPoint = `refs/remotes/origin/${branch}`;
    const commit = await readGitWorktreeStartCommit(port, startPoint);
    await port.add(branch, startPoint, true, { track: true });
    return madeGitWorktreeBranch(branch, commit);
  }
  throw new Error(`Branch "${branch}" was not found`);
}
