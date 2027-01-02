import { randomUUID } from 'node:crypto';
import {
  cp,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { DelegationChildRow } from '@canopy/agent-transcript';
import { isPersistedToolOutputReference } from '@canopy/agent-transcript/transcript-storage';
import { RepositoryDelegationTranscriptPort } from '@canopy/core-runtime/node/chat/delegation/repository-transcript-port';
import type { ChatScopeKey } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import { ChatStateV2Backend } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-backend';
import { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  ChatDeltaJournalWriter,
  DELTA_JOURNAL_MUTATION_ID_WINDOW,
  type DeltaJournalAdmission,
  type DeltaJournalCommitInput,
  type DeltaJournalCommitResult,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer';
import {
  CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  releaseChatScopeWriterLock,
} from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/writer-lock';
import { ChatStorageV2 } from '@canopy/core-runtime/node/chat/storage/chat-storage-v2';
import { ChatTranscriptArtifacts } from '@canopy/core-runtime/node/chat/storage/chat-transcript-artifacts';
import { TranscriptStreamStore } from '@canopy/core-runtime/node/chat/storage/chat-transcript-log';
import {
  delegationStreamKey,
  delegationTranscriptPaths,
} from '@canopy/core-runtime/node/chat/storage/transcript-stream-paths';
import { InMemoryDelegationTranscriptPort } from '@canopy/desktop-shared/node/delegation/in-memory-transcript-port';
import {
  describeDelegationTranscriptPortConformance,
  type DelegationTranscriptPortConformanceFixture,
  type DelegationTranscriptRegistryFaultBoundary,
} from '@canopy/desktop-shared/node/delegation/testing/transcript-port-conformance';
import type { DelegationTranscriptTarget } from '@canopy/desktop-shared/node/delegation/transcript-port';
import { createDaemonDelegationTranscriptChatState } from '../../../../core-daemon/src/chat-host-delegation-transcript-port';
import { installDaemonChatHostPorts } from '../../../../core-daemon/src/chat-host-ports';

const SCOPE: ChatScopeKey = {
  projectId: 'cowork-workspace',
  worktreeId: 'scope',
};
const CHATS = ['chat', 'chat-a', 'chat-b', 'conformance-chat'];
const CHAT_FOLDERS = [
  'delegations',
  'tool-output',
  'message-index',
  'content',
  'blocks',
];

const delegationTarget = (
  chatId: string,
  delegationId: string,
  runGeneration: number,
): DelegationTranscriptTarget => ({
  kind: 'delegation',
  chatId,
  delegationId,
  runGeneration,
});

function openRepository(
  root: string,
  onBoundary: (boundary: string) => Promise<void> = () => Promise.resolve(),
): ChatStateV2Repository {
  return new ChatStateV2Repository({
    resolvePaths: () => ({
      tabs: join(root, 'scope.json'),
      archives: join(root, 'archives.json'),
      journal: join(root, 'journal.json'),
    }),
    writerPrincipal: 'daemon',
    enableFormat4: true,
    format4Promotion: () => true,
    deltaJournalIdleCheckpointMs: 60_000,
    deltaJournalOnBoundary: onBoundary,
  });
}

const openStore = (root: string): ChatStorageV2 =>
  new ChatStorageV2(root, SCOPE.worktreeId, undefined, {
    maxManifestVersion: 4,
  });

async function withBackend(
  root: string,
  run: (backend: ChatStateV2Backend) => Promise<unknown>,
): Promise<void> {
  const store = openStore(root);
  const backend = new ChatStateV2Backend(store, {
    writerPrincipal: 'daemon',
    deltaJournal: {},
    enableFormat4: true,
  });
  try {
    await run(backend);
  } finally {
    backend.releaseJournal();
    try {
      await backend.disposeArtifactMaintenance();
    } finally {
      await releaseChatScopeWriterLock(store.directory);
    }
  }
}

const copyStore = (from: string, to: string): Promise<void> =>
  cp(from, to, {
    recursive: true,
    filter: (path) => basename(path) !== CHAT_SCOPE_WRITER_LOCKS_DIRECTORY,
  });

async function commitDirectly(
  root: string,
  mutationIds: string[],
  childWrites?: DeltaJournalCommitInput['childWrites'],
): Promise<void> {
  const store = openStore(root);
  const writer = await ChatDeltaJournalWriter.open(store, {
    writerPrincipal: 'daemon',
  });
  try {
    const { live, archive, recovery } = writer.indexes();
    await writer.commit({
      expectedRevision: live.revision,
      next: {
        live: { ...live, revision: live.revision + 1 },
        archive: { ...archive, revision: archive.revision + 1 },
        recovery: {
          ...recovery,
          mutationIds: [...recovery.mutationIds, ...mutationIds].slice(
            -DELTA_JOURNAL_MUTATION_ID_WINDOW,
          ),
        },
      },
      writes: [],
      mutationIds,
      ...(childWrites && { childWrites }),
    });
  } finally {
    await releaseChatScopeWriterLock(store.directory);
  }
}

async function createChat(
  repository: ChatStateV2Repository,
  id: string,
  message?: string,
): Promise<void> {
  await repository.transact(
    SCOPE,
    [
      {
        type: 'tab.created',
        tab: {
          id,
          title: id,
          createdAt: '2026-10-17',
          messages: message
            ? [
                {
                  id: `parent-${id}`,
                  role: 'assistant',
                  timestamp: 1,
                  blocks: [{ type: 'text', text: message }],
                },
              ]
            : [],
        },
      },
    ],
    { source: 'automation' },
  );
}

async function removeChat(
  repository: ChatStateV2Repository,
  tabId: string,
): Promise<void> {
  await repository.transact(SCOPE, [{ type: 'tab.removed', tabId }], {
    source: 'automation',
  });
}

const createPort = (
  repository: ChatStateV2Repository,
): RepositoryDelegationTranscriptPort =>
  new RepositoryDelegationTranscriptPort(
    createDaemonDelegationTranscriptChatState(() => repository),
    SCOPE,
  );

async function closeRepository(
  repository: ChatStateV2Repository,
  root: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await repository.drainAll(signal);
  } finally {
    await releaseChatScopeWriterLock(openStore(root).directory);
  }
}

function repositoryFixture(
  root: string,
): DelegationTranscriptPortConformanceFixture {
  let armed: string | undefined;
  const start = (): {
    repository: ChatStateV2Repository;
    port: RepositoryDelegationTranscriptPort;
  } => {
    const repository = openRepository(root, (boundary) => {
      if (boundary !== armed) return Promise.resolve();
      armed = undefined;
      return Promise.reject(
        new Error(`Injected registry boundary failure: ${boundary}`),
      );
    });
    return { repository, port: createPort(repository) };
  };
  let current = start();
  const whileStopped = async (run?: () => Promise<void>): Promise<void> => {
    await closeRepository(current.repository, root);
    await run?.();
    current = start();
  };
  const reopenFromJournal = async (): Promise<void> => {
    await closeRepository(current.repository, root, AbortSignal.abort());
    current = start();
  };
  const storage = openStore(root).directory;
  const storedPaths = async (): Promise<string[]> =>
    (await readdir(storage, { recursive: true })).sort();
  const removed = new Set<string>();
  const recreated: Promise<void>[] = [];
  let pathsWithoutJournal: string[] | undefined;

  return {
    get port() {
      return current.port;
    },
    foreignTarget: delegationTarget('foreign-chat', 'foreign-delegate', 1),
    ownedTarget: (chatId, delegationId, runGeneration) => {
      const target = delegationTarget(chatId, delegationId, runGeneration);
      if (removed.delete(chatId)) {
        const { repository } = current;
        recreated.push(
          repository.withChildStreamTarget(SCOPE, target, () =>
            createChat(repository, chatId),
          ),
        );
      }
      return target;
    },
    recordAbsentChat: async (chatId) => {
      await createChat(current.repository, chatId);
      await removeChat(current.repository, chatId);
    },
    removeChat: async (chatId) => {
      await removeChat(current.repository, chatId);
      removed.add(chatId);
    },
    reopen: reopenFromJournal,
    checkpoint: async () => {
      await current.repository.flushScope(SCOPE);
    },
    freshInstance: async () => {
      await whileStopped();
      return createPort(current.repository);
    },
    noJournal: async () => {
      await whileStopped(async () => {
        await withBackend(root, (backend) => backend.demoteFromDeltaJournal());
        expect(await openStore(root).journalFile()).toBeUndefined();
        pathsWithoutJournal = await storedPaths();
      });
      return current.port;
    },
    assertNoStorageCreated: async (chatId) => {
      const paths = await storedPaths();
      expect(await openStore(root).journalFile()).toBeUndefined();
      expect(paths).toEqual(pathsWithoutJournal);
      if (!chatId.startsWith('absent-') && !removed.has(chatId)) return;
      const owned = CHAT_FOLDERS.map((name) =>
        join('transcripts', name, chatId),
      );
      expect(
        paths.filter(
          (path) =>
            path.startsWith(join('transcripts', `${chatId}.`)) ||
            owned.some((folder) => path === folder || path.startsWith(folder)),
        ),
      ).toEqual([]);
    },
    readStoredToolOutputReference: async (target, messageId, blockOrdinal) => {
      if (target.kind !== 'delegation')
        throw new Error('Expected a delegation');
      const copy = `${root}-${randomUUID()}`;
      await copyStore(root, copy);
      await withBackend(copy, (backend) => backend.flush());
      const transcripts = join(openStore(copy).directory, 'transcripts');
      const streams = new TranscriptStreamStore(
        delegationTranscriptPaths(transcripts, target),
        new ChatTranscriptArtifacts(transcripts, true),
        undefined,
        { readOnly: true, childMode: true },
      );
      const key = delegationStreamKey(target);
      const row =
        (await streams.childStreamRowById(key, messageId)) ??
        (await streams.activeMessages(key)).find(({ id }) => id === messageId);
      const block = row?.blocks[blockOrdinal];
      return block?.type === 'tool_result' &&
        isPersistedToolOutputReference(block.fullOutputRef)
        ? block.fullOutputRef
        : undefined;
    },
    updateCardState: (target) =>
      whileStopped(() =>
        withBackend(root, async (backend) => {
          const descriptor = await backend.childStreamDescriptor(target);
          if (!descriptor) throw new Error('The child stream is missing');
          await backend.updateChildStreamCardState(
            target,
            descriptor.streamRevision,
            {
              version: 1,
              status: 'completed',
              resultIndex: 1,
              error: null,
              usage: null,
              workspaceRevision: null,
              workspaceDiscarded: false,
              stopOutcome: null,
              controlOutcome: null,
              attribution: null,
              capabilitySummary: null,
              nestedChildSummary: null,
              partialPreview: null,
              finalPreview: 'Updated while the store was closed',
            },
          );
        }),
      ),
    seedMetadataLessRows: (target, rows) =>
      whileStopped(async () => {
        await withBackend(root, async (backend) => {
          if (!(await backend.childStreamDescriptor(target)))
            await backend.registerTranscriptStream(target);
        });
        await commitDirectly(
          root,
          [randomUUID()],
          [{ target, rows: [...rows] }],
        );
      }),
    forgetMutationIds: () =>
      whileStopped(() =>
        commitDirectly(
          root,
          Array.from({ length: DELTA_JOURNAL_MUTATION_ID_WINDOW }, () =>
            randomUUID(),
          ),
        ),
      ),
    injectRegistryFault: (
      boundary: DelegationTranscriptRegistryFaultBoundary,
    ) => {
      armed = boundary;
    },
    injectStorageFailure: (phase) => {
      const commitSpy = jest.spyOn(ChatDeltaJournalWriter.prototype, 'commit');
      const admitSpy = jest.spyOn(ChatDeltaJournalWriter.prototype, 'admit');
      const commit = commitSpy.getMockImplementation();
      const admit = admitSpy.getMockImplementation();
      if (!commit || !admit) throw new Error('The journal writer is missing');
      let pending = true;
      const failBefore = (): void => {
        pending = false;
        if (phase === 'before-write')
          throw new Error('Injected failure before the write');
      };
      commitSpy.mockImplementation(async function (
        this: ChatDeltaJournalWriter,
        input: DeltaJournalCommitInput,
      ): Promise<DeltaJournalCommitResult> {
        if (!pending) return commit.call(this, input);
        failBefore();
        await commit.call(this, input);
        throw new Error('Injected failure after the write');
      });
      admitSpy.mockImplementation(async function (
        this: ChatDeltaJournalWriter,
        input: DeltaJournalCommitInput,
      ): Promise<DeltaJournalAdmission> {
        if (!pending || !input.childWrites?.length)
          return admit.call(this, input);
        failBefore();
        await (
          await admit.call(this, input)
        ).durable;
        throw new Error('Injected failure after the write');
      });
    },
    dispose: async () => {
      try {
        await Promise.all(recreated);
      } finally {
        await closeRepository(current.repository, root);
      }
    },
  };
}

class MemoryPort extends InMemoryDelegationTranscriptPort {
  public changeStream(
    target: DelegationTranscriptTarget,
    rows: readonly DelegationChildRow[] = [],
  ): void {
    const stream = this.streams.get(
      JSON.stringify([
        target.kind,
        target.chatId,
        target.delegationId,
        target.runGeneration,
      ]),
    );
    if (!stream) throw new Error('The child stream is missing');
    for (const row of rows) {
      stream.rows.set(row.id, row);
      stream.admissions.delete(row.id);
      if (row.final) stream.finalRows.push(row);
      else stream.openRows.set(row.id, row);
    }
    stream.state = {
      ...stream.state,
      streamRevision: stream.state.streamRevision + 1,
    };
  }
}

function memoryFixture(): DelegationTranscriptPortConformanceFixture {
  const port = new MemoryPort({
    owns: ({ chatId }): boolean => chatId !== 'foreign-chat',
    ownsChat: (chatId): boolean => chatId !== 'foreign-chat',
  });
  return {
    port,
    ownedTarget: delegationTarget,
    foreignTarget: delegationTarget('foreign-chat', 'foreign-delegate', 1),
    removeChat: (chatId) => port.removeChat(chatId),
    updateCardState: (target) => port.changeStream(target),
    seedMetadataLessRows: (target, rows) => port.changeStream(target, rows),
  };
}

const isFileHandle = (value: unknown): value is FileHandle =>
  typeof value === 'object' && value !== null && 'sync' in value;

async function skipDiskSyncs(file: string): Promise<void> {
  const handle = await open(file);
  const prototype: unknown = Object.getPrototypeOf(handle);
  await handle.close();
  if (!isFileHandle(prototype)) throw new Error('Cannot skip disk syncs');
  jest.spyOn(prototype, 'sync').mockResolvedValue(undefined);
}

describe('delegated task transcripts on disk', () => {
  let root: string;
  let seeded: string;
  let releasePorts: () => void;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'delegation-transcripts-'));
    seeded = join(root, 'seeded');
    const workspace = join(root, 'workspaces', SCOPE.projectId);
    await mkdir(workspace, { recursive: true });
    const manifest = join(workspace, 'workspace.json');
    await writeFile(
      manifest,
      JSON.stringify({ version: 1, type: 'cowork', name: 'Cowork', repos: [] }),
    );
    await skipDiskSyncs(manifest);
    releasePorts = installDaemonChatHostPorts({ dataRoot: root });
    const repository = openRepository(seeded);
    try {
      for (const chat of CHATS)
        await createChat(repository, chat, 'A message in the parent chat.');
    } finally {
      await closeRepository(repository, seeded);
    }
    expect(await openStore(seeded).journalFile()).toBeDefined();
  });

  beforeEach(() =>
    skipDiskSyncs(join(root, 'workspaces', SCOPE.projectId, 'workspace.json')),
  );

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    releasePorts();
    await rm(root, { recursive: true, force: true });
  });

  describeDelegationTranscriptPortConformance(
    'repository',
    Object.assign(
      async () => {
        const copy = join(root, randomUUID());
        await copyStore(seeded, copy);
        return repositoryFixture(copy);
      },
      {
        capabilities: {
          reopen: true,
          storageFailure: true,
          checkpoint: true,
          freshInstance: true,
          noJournal: true,
          faults: true,
          chatRemoval: true,
          registryFaults: true,
          assertNoStorageCreated: true,
          storedToolOutputReference: true,
        },
      },
    ),
    {
      registry: true,
      durability: 'repository',
      features: { receipts: true, repair: true },
    },
  );
});

describeDelegationTranscriptPortConformance(
  'in-memory',
  Object.assign(memoryFixture, {
    capabilities: {
      checkpoint: false,
      freshInstance: false,
      noJournal: false,
      faults: false,
      chatRemoval: true,
    },
  }),
  {
    registry: true,
    durability: 'memory',
    features: { receipts: true, repair: true },
  },
);
