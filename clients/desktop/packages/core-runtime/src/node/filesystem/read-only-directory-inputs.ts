import type { PlatformOperatingSystem } from '../../platform/platform-services';
import type {
  DirectoryReadOptions,
  GitIgnoreReadPort,
} from './directory-reader';
import type {
  DirectoryReadPreferenceSnapshot,
  DirectoryReadPreferenceSource,
} from './directory-read-preferences';
import {
  buildFileExplorerGlobMatcher,
  buildFileGlobMatcher,
  type FileIndexingMatchPolicy,
} from './file-indexing';
import type {
  FilesystemSearchInputs,
  FilesystemSearchPurpose,
} from './file-search';

export type GitIgnoreHostFailureCode =
  | 'git_unavailable'
  | 'selection_rejected'
  | 'invalid_request'
  | 'environment_invalid'
  | 'unsupported_command'
  | 'timeout'
  | 'deadline_exceeded'
  | 'output_limit'
  | 'exit_status'
  | 'cleanup_unconfirmed'
  | 'stopped';

const GIT_IGNORE_HOST_FAILURE_MESSAGES: Record<
  GitIgnoreHostFailureCode,
  string
> = {
  git_unavailable: 'Git is unavailable.',
  selection_rejected: 'The selected Git executable cannot be accessed.',
  invalid_request: 'The Git ignore request was rejected.',
  environment_invalid: 'The Git host environment is invalid.',
  unsupported_command: 'The Git command is not supported.',
  timeout: 'Git timed out.',
  deadline_exceeded: 'The Git ignore request deadline was exceeded.',
  output_limit: 'Git output exceeded its limit.',
  exit_status: 'Git exited with an unexpected status.',
  cleanup_unconfirmed: 'Git process cleanup could not be confirmed.',
  stopped: 'The Git host stopped.',
};

export class GitIgnoreHostError extends Error {
  readonly code: GitIgnoreHostFailureCode;

  constructor(code: GitIgnoreHostFailureCode) {
    super(GIT_IGNORE_HOST_FAILURE_MESSAGES[code]);
    this.name = 'GitIgnoreHostError';
    this.code = code;
  }
}

export interface GitIgnoreCheckRequest {
  readonly root: string;
  readonly relativePaths: readonly string[];
  readonly readSavedExecutablePath: (signal: AbortSignal) => Promise<string>;
  readonly signal: AbortSignal;
}

export interface GitIgnoredListingRequest {
  readonly root: string;
  readonly readSavedExecutablePath: (signal: AbortSignal) => Promise<string>;
  readonly signal: AbortSignal;
}

export interface GitRepositoryToplevelRequest {
  readonly cwd: string;
  readonly readSavedExecutablePath: (signal: AbortSignal) => Promise<string>;
  readonly signal: AbortSignal;
}

export interface GitIgnoreHostPort {
  checkIgnoredPaths(
    this: void,
    request: GitIgnoreCheckRequest,
  ): Promise<Set<string>>;
  listIgnoredPathEntries(
    this: void,
    request: GitIgnoredListingRequest,
  ): Promise<string[]>;
  readonly readRepositoryToplevel?: (
    this: void,
    request: GitRepositoryToplevelRequest,
  ) => Promise<string | null>;
  readonly operatingSystem?: PlatformOperatingSystem;
}

type ReadOnlyDirectoryReadOptions = DirectoryReadOptions & {
  readonly gitIgnore: GitIgnoreReadPort;
};

export interface ReadOnlyDirectoryInputs {
  readOptions(
    this: void,
    signal: AbortSignal,
  ): Promise<ReadOnlyDirectoryReadOptions>;
  searchOptions(
    this: void,
    signal: AbortSignal,
    purpose: FilesystemSearchPurpose,
  ): Promise<FilesystemSearchInputs>;
  readonly readRepositoryToplevel?: (
    this: void,
    repoPath: string,
    signal: AbortSignal,
  ) => Promise<string | null>;
  readonly operatingSystem?: PlatformOperatingSystem;
}

export interface ReadOnlyDirectoryInputsOptions {
  readonly preferences: DirectoryReadPreferenceSource;
  readonly matchPolicy: FileIndexingMatchPolicy;
  readonly git: GitIgnoreHostPort;
}

export function createReadOnlyDirectoryInputs(
  options: ReadOnlyDirectoryInputsOptions,
): ReadOnlyDirectoryInputs {
  const { preferences, matchPolicy, git } = options;
  const savedExecutablePath = (
    signal: AbortSignal,
    snapshot: DirectoryReadPreferenceSnapshot,
  ): ((readSignal: AbortSignal) => Promise<string>) => {
    let snapshotPathUsed = false;
    return async (readSignal) => {
      signal.throwIfAborted();
      readSignal.throwIfAborted();
      if (!snapshotPathUsed) {
        snapshotPathUsed = true;
        return snapshot.preferences.gitExecutablePath;
      }
      let fresh: DirectoryReadPreferenceSnapshot;
      try {
        fresh = await preferences.read(
          readSignal === signal
            ? signal
            : AbortSignal.any([signal, readSignal]),
        );
      } catch (error) {
        signal.throwIfAborted();
        readSignal.throwIfAborted();
        throw error;
      }
      signal.throwIfAborted();
      readSignal.throwIfAborted();
      return fresh.preferences.gitExecutablePath;
    };
  };
  const readToplevelPort = git.readRepositoryToplevel;
  const { operatingSystem } = git;
  return {
    ...(operatingSystem !== undefined ? { operatingSystem } : {}),
    ...(readToplevelPort
      ? {
          async readRepositoryToplevel(
            repoPath: string,
            signal: AbortSignal,
          ): Promise<string | null> {
            signal.throwIfAborted();
            const snapshot = await preferences.read(signal);
            signal.throwIfAborted();
            const readSavedExecutablePath = savedExecutablePath(
              signal,
              snapshot,
            );
            try {
              const toplevel = await readToplevelPort({
                cwd: repoPath,
                readSavedExecutablePath,
                signal,
              });
              signal.throwIfAborted();
              return toplevel;
            } catch (error) {
              signal.throwIfAborted();
              throw error;
            }
          },
        }
      : {}),
    async readOptions(signal): Promise<ReadOnlyDirectoryReadOptions> {
      const snapshot = await preferences.read(signal);
      signal.throwIfAborted();
      const matchingRules = buildFileGlobMatcher(
        snapshot.preferences.fileIndexing,
        matchPolicy,
      );
      const readSavedExecutablePath = savedExecutablePath(signal, snapshot);

      const gitIgnore: GitIgnoreReadPort = {
        async checkIgnoredPaths(root, relativePaths) {
          signal.throwIfAborted();
          let ignored: Set<string>;
          try {
            ignored = await git.checkIgnoredPaths({
              root,
              relativePaths,
              readSavedExecutablePath,
              signal,
            });
          } catch (error) {
            signal.throwIfAborted();
            throw error;
          }
          signal.throwIfAborted();
          return ignored;
        },
      };

      return { matchingRules, gitIgnore };
    },
    async searchOptions(signal, purpose): Promise<FilesystemSearchInputs> {
      const snapshot = await preferences.read(signal);
      signal.throwIfAborted();
      const readSavedExecutablePath = savedExecutablePath(signal, snapshot);
      return {
        matcher:
          purpose === 'file-explorer'
            ? buildFileExplorerGlobMatcher(matchPolicy)
            : buildFileGlobMatcher(
                snapshot.preferences.fileIndexing,
                matchPolicy,
              ),
        policy: matchPolicy,
        listIgnoredPathEntries: async (root): Promise<string[]> => {
          signal.throwIfAborted();
          let entries: string[];
          try {
            entries = await git.listIgnoredPathEntries({
              root,
              readSavedExecutablePath,
              signal,
            });
          } catch (error) {
            signal.throwIfAborted();
            throw error;
          }
          signal.throwIfAborted();
          return entries;
        },
      };
    },
  };
}
