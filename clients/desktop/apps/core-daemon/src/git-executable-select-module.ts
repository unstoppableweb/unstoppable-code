import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { GitCandidateVerdict } from '@canopy/core-platform/git-read/host';
import {
  configDocumentRevision,
  type ConfigCommitEvents,
} from '@canopy/core-runtime/node/preferences/commit-events';
import type {
  DaemonPreferences,
  DaemonStoredPreferences,
} from '@canopy/core-runtime/node/preferences/daemon-document';
import {
  isStorageOutcomeUnknownError,
  StorageWriteRefusedError,
} from '@canopy/core-runtime/storage';
import {
  CORE_CONFIG_GIT_EXECUTABLE_INSTRUCTION_DEFINITIONS,
  type ConfigGitExecutableRejection,
  type ConfigGitExecutableSelectResult,
} from '@canopy/protocol/canopy-core';
import type { WriteLatch } from './write-latch';

/*
 * `core.config.gitExecutable.select` (CAN-9912): Settings' Browse. The
 * daemon validates the chosen file with its Git read host's selection rules
 * and saves it as `gitExecutablePath` through the preferences repository
 * queue, write latch and `core.config` commit publisher `core.config.update`
 * uses, attributed to the caller, so Electron main's preference client reads
 * the commit as foreign and re-reads it. Composed only where the daemon owns
 * preferences; its `core.config.write` grant is the proven desktop peer's.
 */

const REJECTION_MESSAGES: Readonly<
  Record<ConfigGitExecutableRejection, string>
> = {
  'not-absolute': 'Select an absolute Git executable path.',
  'not-git-exe': 'Selected file must be git.exe.',
  shim: 'Select the installed Git binary, not the Apple or Homebrew shim.',
  missing: 'The selected Git executable does not exist.',
  'not-a-file': 'The selected Git executable is not a file.',
  'not-executable':
    'The selected Git executable is not executable by this user.',
  inaccessible: 'The selected Git executable cannot be accessed.',
  'no-version': 'The selected executable did not report a Git version.',
  'smoke-failed': 'The selected Git executable could not create a repository.',
};

export interface DaemonGitExecutableSelectOptions {
  readonly preferences: DaemonPreferences;
  readonly latch: Pick<WriteLatch, 'admit'>;
  readonly events: ConfigCommitEvents;
  /** The daemon Git read host's `validateExecutable`. */
  readonly validate: (
    candidate: string,
    signal: AbortSignal,
  ) => Promise<GitCandidateVerdict>;
}

function unavailable(message: string, cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.config.gitExecutable.unavailable',
      message,
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

function isPreferenceRefusal(error: unknown): boolean {
  if (error instanceof StorageWriteRefusedError) return true;
  if (error instanceof Error && error.name === 'StorageRowOwnerError')
    return true;
  return Reflect.get(Object(error), 'code') === 'PREFERENCES_RECOVERY_REQUIRED';
}

async function validated(
  options: DaemonGitExecutableSelectOptions,
  candidate: string,
  signal: AbortSignal,
): Promise<{ readonly path: string; readonly version: string }> {
  let verdict: GitCandidateVerdict;
  try {
    verdict = await options.validate(candidate, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    throw unavailable("Git can't be checked right now.", error);
  }
  if (!verdict.accepted)
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      code: 'core.config.gitExecutable.rejected',
      message: REJECTION_MESSAGES[verdict.reason],
      details: { reason: verdict.reason },
      retry: { kind: 'never' },
    });
  return verdict;
}

/**
 * The preferences write latch's refusal as this operation's typed refusal
 * (CAN-9912 review Run 2): nothing was saved, so it claims no effects and
 * keeps the latch's reason and retry.
 */
function admit(latch: Pick<WriteLatch, 'admit'>): void {
  try {
    latch.admit('client');
  } catch (error) {
    if (!(error instanceof CanopyOperationError) || error.payload.code)
      throw error;
    const { details } = error.payload;
    throw new CanopyOperationError(
      {
        ...error.payload,
        code: 'core.config.gitExecutable.unavailable',
        details: {
          ...(typeof details === 'object' &&
          details !== null &&
          !Array.isArray(details)
            ? details
            : {}),
          effects: 'none',
        },
      },
      error,
    );
  }
}

async function save(
  options: DaemonGitExecutableSelectOptions,
  path: string,
  context: CanopyHandlerContext,
): Promise<void> {
  const { repository, codec } = options.preferences;
  admit(options.latch);
  const patch = { gitExecutablePath: path };
  let previous: DaemonStoredPreferences | undefined;
  try {
    await repository.update(
      (latest) => {
        previous = undefined;
        const next = codec.merge(latest, patch, {
          loadError: repository.peekLoadError(),
          migrationTimestamp: () => repository.migrationTimestamp(),
        });
        if (configDocumentRevision(next) === configDocumentRevision(latest))
          return null;
        previous = latest;
        return patch;
      },
      (committed) => {
        if (previous !== undefined)
          options.events.committed(
            { previous, next: committed },
            context.caller.clientInstanceId,
          );
      },
    );
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    if (isStorageOutcomeUnknownError(error))
      throw unavailable('The Git selection may not have been saved.', error);
    if (isPreferenceRefusal(error))
      throw unavailable("Preferences can't be saved right now.", error);
    throw error;
  }
}

export function createDaemonGitExecutableSelectModule(
  options: DaemonGitExecutableSelectOptions,
): RuntimeModule {
  return defineRuntimeModule({
    name: 'core.config.gitExecutable',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_CONFIG_GIT_EXECUTABLE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        'core.config.gitExecutable.select': async (
          { candidate },
          context,
        ): Promise<ConfigGitExecutableSelectResult> => {
          const { signal } = context;
          const { path, version } = await validated(options, candidate, signal);
          signal.throwIfAborted();
          await save(options, path, context);
          return { path, version, source: 'browse' };
        },
      },
      streams: {},
    },
  });
}
