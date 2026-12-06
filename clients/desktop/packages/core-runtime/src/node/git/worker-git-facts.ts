import {
  WorkerGitObjectIdSchema,
  type WORKER_GIT_FACT_QUERY_DEFINITIONS,
  type WorkerGitFactScope,
  type WorkerGitMergeBaseGetResult,
} from '@canopy/protocol/canopy-core';
import type {
  CanopyHandlerContext,
  CanopyDispatcherHandlerMap,
} from '../../runtime/types';
import { CanopyOperationError } from '../../runtime/errors';
import {
  GitRepositoryReadError,
  type GitRepositoryRead,
} from './repository-reads';
import {
  assertWorkerGitServedSelection,
  type WorkerGitServedSelection,
} from './worker-git-selection';
import { WorkerGitScopeError } from './worker-git-branch-list';

export interface WorkerGitFactsHost<Checkout> extends WorkerGitServedSelection {
  resolveRepository(
    scope: WorkerGitFactScope,
    context: CanopyHandlerContext,
  ): Promise<Checkout>;
  read(
    checkout: Checkout,
    read: GitRepositoryRead,
    context: CanopyHandlerContext,
  ): Promise<string>;
  /** False on a host that does not run the fact commands; refused before resolution. */
  readonly servesFacts?: boolean;
  /** Retained desktop helper preserves its legacy environment and error semantics. */
  publication?(
    checkout: Checkout,
    context: CanopyHandlerContext,
  ): Promise<boolean | null>;
}

export type WorkerGitFactsHandlers = CanopyDispatcherHandlerMap<
  typeof WORKER_GIT_FACT_QUERY_DEFINITIONS
>;

/** Missing facts are exit 1 only; cancellation, selection and transport failures propagate. */
async function optionalFact(read: Promise<string>): Promise<string | null> {
  try {
    return (await read).trim() || null;
  } catch (error) {
    if (
      error instanceof GitRepositoryReadError &&
      error.code === 'exit_status' &&
      error.exitCode === 1
    )
      return null;
    throw error;
  }
}

const BRANCH_REF_PREFIX = 'refs/heads/';

export function createWorkerGitFactsHandlers<Checkout>(
  host: WorkerGitFactsHost<Checkout>,
): WorkerGitFactsHandlers {
  async function checkout(
    scope: WorkerGitFactScope,
    context: CanopyHandlerContext,
  ): Promise<Checkout> {
    assertWorkerGitServedSelection(scope, host);
    if (host.servesFacts === false)
      throw new CanopyOperationError({
        kind: 'capability_unavailable',
        message: 'This host does not run the Git fact commands.',
        retry: { kind: 'never' },
      });
    try {
      return await host.resolveRepository(scope, context);
    } catch (error) {
      if (error instanceof WorkerGitScopeError)
        throw new CanopyOperationError(
          {
            kind:
              error.reason === 'invalid'
                ? 'invalid_argument'
                : 'failed_precondition',
            code:
              error.reason === 'invalid'
                ? 'worker.git.facts.invalidScope'
                : 'worker.git.facts.scopeUnsupported',
            message: 'The recorded Git checkout is unavailable.',
            retry: { kind: 'never' },
          },
          error,
        );
      throw error;
    }
  }
  const read = (
    repository: Checkout,
    context: CanopyHandlerContext,
    command: GitRepositoryRead,
  ): Promise<string> => host.read(repository, command, context);
  return {
    'worker.git.mergeBase.get': async (
      { scope, candidates },
      context,
    ): Promise<WorkerGitMergeBaseGetResult> => {
      const repository = await checkout(scope, context);
      for (const ref of candidates) {
        const exists = await optionalFact(
          read(repository, context, { kind: 'ref-object', ref }),
        );
        if (exists === null) continue;
        const head = await optionalFact(
          read(repository, context, { kind: 'head-commit' }),
        );
        if (head === null) return { selectedRef: ref, mergeBaseSha: null };
        const base = await optionalFact(
          read(repository, context, { kind: 'merge-base', ref }),
        );
        return {
          selectedRef: ref,
          mergeBaseSha:
            base === null ? null : WorkerGitObjectIdSchema.parse(base),
        };
      }
      return { selectedRef: null, mergeBaseSha: null };
    },
    'worker.git.branch.publication.get': async ({ scope }, context) => {
      const repository = await checkout(scope, context);
      if (host.publication) {
        context.signal.throwIfAborted();
        const published = await host.publication(repository, context);
        context.signal.throwIfAborted();
        return { published };
      }
      try {
        // An unborn branch reads its origin ref, as the desktop helper does.
        const head = await optionalFact(
          read(repository, context, { kind: 'symbolic-head' }),
        );
        if (head === null || !head.startsWith(BRANCH_REF_PREFIX))
          return { published: null };
        return {
          published:
            (await optionalFact(
              read(repository, context, {
                kind: 'ref-object',
                ref: `refs/remotes/origin/${head.slice(BRANCH_REF_PREFIX.length)}`,
              }),
            )) !== null,
        };
      } catch {
        context.signal.throwIfAborted();
        return { published: null };
      }
    },
  };
}
