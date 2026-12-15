import type {
  CanopyWorkspaceScope,
  WorkerGitRecordedRepositoryScope,
} from '@canopy/protocol/canopy-core';
import type { CanopyHandlerContext } from '../../../runtime/types';
import type { readWorkspaceIndex } from '../../workspace/read-formats';
import {
  selectGitDefaultBranch,
  type GitDefaultBranchFacts,
} from '../default-branch';
import type {
  RecordedGitWorkspace,
  RecordedWorkerGitHostsOptions,
  WorkerGitRecordFiles,
} from '../recorded-worker-git-hosts';
import type { RepoShadowGit } from './repo-shadow-manager';
import type {
  GitChildEnvironment,
  GitRepositoryReadInvocation,
} from '../repository-reads';
import type { GitRepositoryWritePort } from '../repository-writes';
import { WorkerGitScopeError } from '../worker-git-branch-list';
import type { WorkerGitRepoShadowHost } from './worker-git-repo-shadow';

interface ShadowSources {
  files: WorkerGitRecordFiles;
  readIndex(this: void): Promise<ReturnType<typeof readWorkspaceIndex>>;
  writes: GitRepositoryWritePort;
  now(this: void): Date;
  readWorkspace(
    this: void,
    scope: CanopyWorkspaceScope,
  ): Promise<RecordedGitWorkspace>;
  recordedLocations(this: void, record: RecordedGitWorkspace): string[];
  recordedRepository(
    this: void,
    record: RecordedGitWorkspace,
    scope: WorkerGitRecordedRepositoryScope,
  ): string;
  linkedMainRoot(
    this: void,
    location: string,
    invocation: GitRepositoryReadInvocation,
  ): Promise<string>;
  defaultBranchFacts(
    this: void,
    location: string,
    invocation: GitRepositoryReadInvocation,
  ): GitDefaultBranchFacts;
  invocationOf(
    this: void,
    context: CanopyHandlerContext,
  ): GitRepositoryReadInvocation;
  unresolved(this: void): WorkerGitScopeError;
}

/** Compose the shadow writer only in the daemon's recorded Git host graph. */
export function createRecordedRepoShadowHost(
  options: RecordedWorkerGitHostsOptions,
  {
    files,
    writes,
    now,
    readWorkspace,
    readIndex,
    recordedLocations,
    recordedRepository,
    linkedMainRoot,
    defaultBranchFacts,
    invocationOf,
    unresolved,
  }: ShadowSources,
): WorkerGitRepoShadowHost {
  const { dataRoot, authorityId, git } = options;
  /** A recorded location's main root, which Git confirms as a work tree top. */
  async function shadowRepositoryRoot(
    location: string,
    invocation: GitRepositoryReadInvocation,
  ): Promise<string> {
    const root = await linkedMainRoot(location, invocation);
    const topLevel = (
      await git.read({ kind: 'toplevel' }, root, invocation)
    ).trim();
    const [realRoot, realTop] = await Promise.all([
      files.realpath(root),
      files.realpath(topLevel),
    ]);
    if (realRoot !== realTop) throw unresolved();
    return root;
  }

  /** Request Git never asks for a credential sign-in (CAN-9905 R6). */
  function withoutSignIn(
    environment: GitChildEnvironment | undefined,
  ): GitChildEnvironment | undefined {
    if (environment === undefined) return undefined;
    const kept: Record<string, string> = {};
    for (const [key, value] of Object.entries(environment))
      if (key.toUpperCase() !== 'GCM_INTERACTIVE') kept[key] = value;
    return { ...kept, GCM_INTERACTIVE: 'never', GIT_TERMINAL_PROMPT: '0' };
  }

  function shadowGit(invocation: GitRepositoryReadInvocation): RepoShadowGit {
    const environment = withoutSignIn(invocation.environment);
    return {
      run: (write, cwd) => writes.run(write, cwd, environment),
      defaultBranch: async (repoRoot) =>
        (
          await selectGitDefaultBranch(
            defaultBranchFacts(repoRoot, invocation),
            { now: now().getTime() },
          )
        ).defaultBranch,
      hasOriginUrl: async (repoRoot) => {
        // Git prints the remote name itself for a section with no URL.
        const url = await git
          .read({ kind: 'origin-url' }, repoRoot, invocation)
          .catch(() => '');
        invocation.signal.throwIfAborted();
        return url.trim() !== '' && url.trim() !== 'origin';
      },
      remoteHead: (repoRoot) =>
        defaultBranchFacts(repoRoot, invocation).readRemoteHead(),
      linkedRoot: (checkout) => linkedMainRoot(checkout, invocation),
    };
  }

  const backgroundInvocation: GitRepositoryReadInvocation = {
    signal: new AbortController().signal,
    environment: undefined,
  };

  const repoShadowManager = options.repoShadowManager?.({
    dataRoot,
    ...options.repoShadowPinTiming,
    backgroundGit: shadowGit(backgroundInvocation),
    recordedRoots: async () => {
      const index = await readIndex();
      if (index.authority !== 'ok' || index.unreadableEntries.length > 0)
        return { complete: false, sources: [], referenced: [] };
      let complete = true;
      const sources: string[] = [];
      const referenced: string[] = [];
      for (const entry of index.entries) {
        if (entry.type !== 'single-repo' && entry.type !== 'multi-repo')
          continue;
        let record: RecordedGitWorkspace;
        try {
          record = await readWorkspace({ workspaceId: entry.id });
        } catch {
          complete = false;
          continue;
        }
        for (const location of recordedLocations(record)) {
          // A location Git cannot resolve still counts as referenced.
          const root = await linkedMainRoot(
            location,
            backgroundInvocation,
          ).catch(() => location);
          referenced.push(root);
          if (location === record.sourceRepoPath) sources.push(root);
        }
      }
      return { complete, sources, referenced };
    },
  });

  return {
    authorityId,
    manager: repoShadowManager,
    resolveRepository: async (scope, context, source) => {
      const record = await readWorkspace(scope);
      const location = source
        ? record.sourceRepoPath
        : recordedRepository(record, scope);
      if (location === null) throw unresolved();
      try {
        return await shadowRepositoryRoot(location, invocationOf(context));
      } catch (error) {
        context.signal.throwIfAborted();
        if (error instanceof WorkerGitScopeError) throw error;
        throw new WorkerGitScopeError(
          'unsupported',
          'The recorded repository is not a Git work tree.',
          error,
        );
      }
    },
    git: (context) => shadowGit(invocationOf(context)),
  };
}
