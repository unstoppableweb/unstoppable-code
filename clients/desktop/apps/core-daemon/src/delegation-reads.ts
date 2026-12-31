import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  canopyCapabilityUnavailableError,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  listFilesystemScopeRoots,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import { readDesktopPreferencesRecord } from '@canopy/core-runtime/node/filesystem/directory-read-preferences';
import {
  createCoreDelegationReadModule,
  DelegationActivityStore,
  type CoreDelegationTranscriptReader,
  type DelegationLifetimeTracker,
} from '@canopy/core-runtime/node/chat/delegation/reads';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { createDelegationWorktreeReadWorker } from '@canopy/core-runtime/node/git/worker-delegation-worktree-reads';
import { isErrnoException } from '@canopy/core-runtime/node/type-guards';
import type { W5ConfinedFileReaderSource } from '@canopy/core-runtime/node/w5/commit-log/worker-contract';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  MANAGED_DELEGATION_GRANTS,
  type DelegationScopeParams,
} from '@canopy/protocol/canopy-core';
import type { ManagedDelegationPolicyCatalog } from '@canopy/protocol/delegation/model-policy';
import { createDaemonDelegationTranscriptReader } from './chat-host-delegation-transcripts';

/** What a leased caller needs for the delegation reads and streams this module serves. */
export const CORE_DELEGATION_READ_CALLER_GRANTS = [
  MANAGED_DELEGATION_GRANTS.read,
] as const;

const PREFERENCES_FILE = 'preferences.json';

export interface DaemonDelegationReadsOverrides {
  readonly activityStore?: DelegationActivityStore;
  readonly lifetimeTracker?: DelegationLifetimeTracker;
  readonly worktreeExists?: (scope: DelegationScopeParams) => Promise<boolean>;
  readonly getModelPolicyCatalog?: () =>
    | ManagedDelegationPolicyCatalog
    | Promise<ManagedDelegationPolicyCatalog>;
  readonly lifetimeCap?: number;
  /** Optional override for the format-v4 / stream-backed delegation transcript reader. */
  readonly transcriptReader?: CoreDelegationTranscriptReader;
}

export interface DaemonDelegationReadsOptions extends DaemonDelegationReadsOverrides {
  /** The canonical data root the daemon serves. */
  readonly dataRoot: string;
  /** Daemon process environment for API-key route visibility. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Resolves worktree scopes to verify worktree existence for lifetime status. */
  readonly resolveScope?: FilesystemScopeResolver;
  /** Resolves the validated git executable for isolated worktree reads. */
  readonly gitExecutable?: (signal: AbortSignal) => Promise<string>;
  /**
   * Windows: the owned-child addon's handle-anchored file reader. Without it
   * Windows worktree reads answer `capability_unavailable`.
   */
  readonly confinedReader?: W5ConfinedFileReaderSource;
  /** Supplies the daemon chat host's composed repository for format-v4 delegation reads. */
  readonly getChatRepository?: () => ChatStateV2Repository | undefined;
}

function unconfiguredModelPolicyCatalog(): never {
  throw canopyCapabilityUnavailableError(
    'Authoritative multi-provider model policy catalog is not yet hosted on core-daemon.',
  );
}

async function readLifetimeLimitPreference(
  dataRoot: string,
): Promise<
  | { readonly readable: true; readonly value: unknown }
  | { readonly readable: false }
> {
  let raw: string;
  try {
    raw = await readFile(join(dataRoot, PREFERENCES_FILE), 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { readable: true, value: undefined };
    }
    return { readable: false };
  }
  const record = readDesktopPreferencesRecord(raw);
  if (!record) return { readable: false };
  return { readable: true, value: record.managedDelegationLifetimeLimit };
}

/**
 * Composes `core.managedDelegation.*` read queries and change streams over the
 * daemon's data root. Installs the delegation host ports idempotently before
 * any `FileDelegationStorage` read runs.
 */
export function createDaemonDelegationReadModule(
  options: DaemonDelegationReadsOptions,
): RuntimeModule {
  const { dataRoot, resolveScope } = options;
  const activityStore = options.activityStore ?? new DelegationActivityStore();

  const worktreeExists =
    options.worktreeExists ??
    (async (scope: DelegationScopeParams): Promise<boolean> => {
      if (!resolveScope) return false;
      try {
        const dependencies = await resolveScope(
          { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
          'roots',
        );
        const result = await listFilesystemScopeRoots(
          {
            scope: {
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
            },
          },
          dependencies,
        );
        return result.roots.length > 0;
      } catch {
        return false;
      }
    });

  const delegationDirectory = ({
    projectId,
    worktreeId,
  }: DelegationScopeParams): string =>
    join(
      dataRoot,
      'workspaces',
      projectId,
      'worktree-data',
      worktreeStorageKey(projectId, worktreeId),
      'delegation',
    );
  const worktreeReads = createDelegationWorktreeReadWorker({
    directory: delegationDirectory,
    gitExecutable:
      options.gitExecutable ??
      ((): Promise<string> =>
        Promise.reject(
          canopyCapabilityUnavailableError(
            'Validated git executable is unavailable on this daemon composition.',
          ),
        )),
    ...(options.confinedReader && { confinedReader: options.confinedReader }),
  });
  const transcriptReader =
    options.transcriptReader ??
    (options.getChatRepository
      ? createDaemonDelegationTranscriptReader({
          dataRoot,
          getRepository: options.getChatRepository,
        })
      : undefined);
  return createCoreDelegationReadModule({
    delegationDirectory,
    worktreeReads,
    workspaceRoot: (projectId) => join(dataRoot, 'workspaces', projectId),
    worktreeExists,
    readLifetimeLimitPreference: () => readLifetimeLimitPreference(dataRoot),
    getModelPolicyCatalog:
      options.getModelPolicyCatalog ?? unconfiguredModelPolicyCatalog,
    activityStore,
    ...(transcriptReader && { transcriptReader }),
    ...(options.lifetimeTracker && {
      lifetimeTracker: options.lifetimeTracker,
    }),
    ...(options.lifetimeCap !== undefined && {
      lifetimeCap: options.lifetimeCap,
    }),
  });
}
