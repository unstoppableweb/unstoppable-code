import {
  servesHistoryScope,
  historyBackend,
  type AdmitHistoryWrite,
} from './chat-host-history-transcript';
import { assertNoSymlinkChain } from './chat-host-reads';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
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
  type CoreDelegationTurnReads,
  type DelegationLifetimeTracker,
} from '@canopy/core-runtime/node/chat/delegation/reads';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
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
  readonly transcriptReader?: CoreDelegationTranscriptReader;
}

export interface DaemonDelegationReadsOptions extends DaemonDelegationReadsOverrides {
  readonly dataRoot: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly resolveScope?: FilesystemScopeResolver;
  readonly gitExecutable?: (signal: AbortSignal) => Promise<string>;
  readonly confinedReader?: W5ConfinedFileReaderSource;
  readonly getChatRepository?: () => ChatStateV2Repository | undefined;
  readonly ownership?: readonly StorageOwnershipRow[];
  readonly admitScopeWrite?: AdmitHistoryWrite;
  readonly turnReads?: CoreDelegationTurnReads;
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
  const ownershipRows = options.ownership ?? STORAGE_OWNERSHIP;
  return createCoreDelegationReadModule({
    async readHistoryTranscript(params, context) {
      const scope = {
        workspaceId: params.projectId,
        worktreeId: params.worktreeId,
        chatId: params.chatId,
      };
      if (
        !servesHistoryScope(scope, context) ||
        !isValidId(params.delegationId)
      )
        throw canopyCapabilityUnavailableError(
          'The archived delegation is unavailable.',
        );
      const backend = await historyBackend(
        dataRoot,
        scope,
        assertNoSymlinkChain,
        { ownershipRows, admitScopeWrite: options.admitScopeWrite },
      );
      return {
        items: await backend.readDelegationItems(scope.chatId, {
          delegationId: params.delegationId,
          runGeneration: params.runGeneration,
        }),
      };
    },
    delegationDirectory,
    worktreeReads,
    workspaceRoot: (projectId) => join(dataRoot, 'workspaces', projectId),
    worktreeExists,
    readLifetimeLimitPreference: () => readLifetimeLimitPreference(dataRoot),
    getModelPolicyCatalog:
      options.getModelPolicyCatalog ?? unconfiguredModelPolicyCatalog,
    activityStore,
    ...(options.turnReads && { turnReads: options.turnReads }),
    ...(transcriptReader && { transcriptReader }),
    ...(options.lifetimeTracker && {
      lifetimeTracker: options.lifetimeTracker,
    }),
    ...(options.lifetimeCap !== undefined && {
      lifetimeCap: options.lifetimeCap,
    }),
  });
}
