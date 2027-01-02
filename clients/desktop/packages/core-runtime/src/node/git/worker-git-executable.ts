import {
  WORKER_GIT_EXECUTABLE_MESSAGE_MAX_LENGTH,
  WORKER_GIT_EXECUTABLE_PATH_MAX_LENGTH,
  WORKER_GIT_EXECUTABLE_SCHEMA_REVISION,
  type CanopyQueryHandler,
  type WorkerGitExecutableGetResult,
  type WorkerGitExecutableIssue,
  type WorkerGitExecutableSource,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  assertWorkerGitServedSelection,
  type WorkerGitServedSelection,
} from './worker-git-selection';

export interface WorkerGitExecutableObservation {
  readonly status: {
    readonly platform: string;
    readonly required: boolean;
    readonly ready: boolean;
    readonly version: string | null;
    readonly source: WorkerGitExecutableSource;
    readonly wingetAvailable: boolean;
    readonly checkedAt: string;
    readonly path?: string | null;
    readonly error?: string;
  };
  readonly issue: WorkerGitExecutableIssue | null;
}

export interface WorkerGitExecutableHost extends WorkerGitServedSelection {
  detect(
    request: { readonly recheck: boolean },
    context: CanopyHandlerContext,
  ): Promise<WorkerGitExecutableObservation>;
}

export interface WorkerGitExecutableHandlers {
  'worker.git.executable.get': CanopyQueryHandler<
    'worker.git.executable.get',
    CanopyHandlerContext
  >;
}

function boundedPath(path: string | null | undefined): string | null {
  return path && path.length <= WORKER_GIT_EXECUTABLE_PATH_MAX_LENGTH
    ? path
    : null;
}

function boundedMessage(message: string | undefined): string | null {
  if (!message) return null;
  return message.length <= WORKER_GIT_EXECUTABLE_MESSAGE_MAX_LENGTH
    ? message
    : `${message.slice(0, WORKER_GIT_EXECUTABLE_MESSAGE_MAX_LENGTH - 1)}…`;
}

export interface WorkerGitExecutableOptions {
  readonly executableRevision?: typeof WORKER_GIT_EXECUTABLE_SCHEMA_REVISION;
}

export function createWorkerGitExecutableHandlers(
  host: WorkerGitExecutableHost,
  options: WorkerGitExecutableOptions = {},
): WorkerGitExecutableHandlers {
  return {
    'worker.git.executable.get': async (
      { scope, recheck, revision },
      context,
    ): Promise<WorkerGitExecutableGetResult> => {
      assertWorkerGitServedSelection(scope, host);
      if (revision !== undefined && revision !== options.executableRevision)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message: 'This worker does not serve this revision.',
          details: { unsupported: ['revision'], reason: 'unserved' },
          retry: {
            kind: 'after_refresh',
            resource: 'core.runtime.manifest.get',
          },
        });
      let observation: WorkerGitExecutableObservation;
      try {
        observation = await host.detect({ recheck }, context);
      } catch (error) {
        if (error instanceof CanopyOperationError) throw error;
        throw new CanopyOperationError(
          {
            kind: 'internal',
            code: 'worker.git.executable.detectionFailed',
            message: 'Git executable detection failed.',
            retry: { kind: 'never' },
          },
          error,
        );
      }
      const { status, issue } = observation;
      return {
        platform: status.platform,
        required: status.required,
        ready: status.ready,
        version: status.version,
        source: status.source,
        wingetAvailable: status.wingetAvailable,
        checkedAt: status.checkedAt,
        issue: status.ready ? null : (issue ?? 'not-found'),
        ...(revision === WORKER_GIT_EXECUTABLE_SCHEMA_REVISION && {
          path: boundedPath(status.path),
          message: status.ready ? null : boundedMessage(status.error),
        }),
      };
    },
  };
}
