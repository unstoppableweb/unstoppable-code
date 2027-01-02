import { randomBytes, randomUUID } from 'node:crypto';
import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DelegationChildRow } from '@canopy/agent-transcript';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import { toCanopyClientError } from '@canopy/core-client';
import type * as HostingModule from '@canopy/core-runtime/node/agent/hosting';
import type * as RepositoryModule from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type * as ArtifactsModule from '@canopy/core-runtime/node/chat/storage/chat-transcript-artifacts';
import type * as FileCodecModule from '@canopy/core-runtime/node/chat/storage/chat-scope-file-codec';
import { WORKFLOW_CHAT_REGISTRY_FILE } from '@canopy/core-runtime/node/workflow/attachment-blobs';
import type { WorkflowRecordAad } from '@canopy/core-runtime/node/workflow/sealed-records';
import type * as StorageModule from '@canopy/core-runtime/storage';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  IPC_CHANNELS,
  type ResolveWorkflowChatScopeResult,
  type WorkflowChatLocator,
} from '@canopy/desktop-shared/types';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  WORKFLOW_ASSISTANT_CHAT_ROOT_NAME,
} from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type * as PortsModule from '../../../../../core-daemon/src/chat-host-ports';
import type * as OptionsModule from '../../../../../core-daemon/src/chat-host-repository-options';
import type * as RowsModule from '../../../../../core-daemon/src/worktree-row-source';
import type * as ScopeModule from '../../../../../core-daemon/src/chat-host-scope';
import type * as SealedStorageModule from '../workflow-sealed-storage';
import type * as WorkflowAttachmentsModule from '../workflow-attachments';
import type * as WorkflowRegistryModule from '../workflow-chat-registry';

type Kind = 'tool' | 'text' | 'visual' | 'delegated' | 'finalText';
type Repository = RepositoryModule.ChatStateV2Repository;
type Mutations = Parameters<Repository['transact']>[1];
type ArchivedChat = Extract<
  Mutations[number],
  { type: 'archive.upserted' }
>['entry'];
interface DelegationTarget {
  readonly kind: 'delegation';
  readonly chatId: string;
  readonly delegationId: string;
  readonly runGeneration: number;
}
interface DaemonModules {
  readonly repository: typeof RepositoryModule;
  readonly artifacts: typeof ArtifactsModule;
  readonly codec: typeof FileCodecModule;
  readonly hosting: typeof HostingModule;
  readonly storage: typeof StorageModule;
  readonly scopes: typeof ScopeModule;
  readonly options: typeof OptionsModule;
  readonly ports: typeof PortsModule;
  readonly rows: typeof RowsModule;
}
interface Scope {
  readonly projectId: string;
  readonly worktreeId: string;
}
interface Harness {
  readonly registry: ReturnType<
    (typeof WorkflowRegistryModule)['getWorkflowChatRegistry']
  >;
  readonly attachments: ReturnType<
    (typeof WorkflowAttachmentsModule)['getWorkflowAttachmentStore']
  >;
  readonly codec: typeof FileCodecModule;
  readonly open: (promotes: boolean) => Promise<Repository>;
  readonly archiveInDaemon: (source: Scope, archive: Scope) => Promise<unknown>;
  readonly openLibraryTab: () => Promise<ResolveWorkflowChatScopeResult>;
  readonly putVisual: (
    scopeId: string,
    chatId: string,
    html: string,
  ) => Promise<{ artifactId: string; byteLength: number; sha256: string }>;
}
type Handler = (params: unknown, context: unknown) => Promise<unknown>;

const SECRET = 'Rotate the deploy key';
const LONG = `${SECRET} ${'long content '.repeat(7_000)}and its end`;
const CHANGED_AT = 60_000;
const OTHER = `${LONG.slice(0, CHANGED_AT)}CHANGED${LONG.slice(CHANGED_AT + 7)}`;
const NOTES = Buffer.from('The notes attached to a Library chat.');
const CREATED_AT = '2026-12-20T00:00:00.000Z';
const BIG = 'chat-big';
const SMALL = 'chat-small';
const EARLIER = 'chat-earlier';
const DELEGATION = '66666666-6666-4666-8666-666666666617';
const STOPPED = 'The disk stopped answering.';
const QUIT = 'The process stopped after the copy.';
const FORMAT_REFUSAL = 'Child stream copy requires a format-4 destination';
const ARTIFACT_REFUSAL =
  'A workflow chat scope only copies artifacts within itself';
const STREAM_REFUSAL =
  'A workflow chat scope only copies child streams within itself';

const scopeOf = (worktreeId: string): Scope => ({
  projectId: PIPELINE_EDITOR_PROJECT_ID,
  worktreeId,
});
const text = (
  id: string,
  role: 'user' | 'assistant',
  body: string,
): PersistedChatMessage => ({
  id,
  role,
  timestamp: 1,
  blocks: [{ type: 'text', text: body }],
});
const childTarget = (chatId: string): DelegationTarget => ({
  kind: 'delegation',
  chatId,
  delegationId: DELEGATION,
  runGeneration: 1,
});
const childRow = (sequence: number, body: string): DelegationChildRow => ({
  ...text(`delegated-agent-${DELEGATION}:child-${sequence}`, 'assistant', body),
  parentBlockId: `delegated-agent-${DELEGATION}`,
  delegationSequence: sequence,
  itemRevision: 0,
  final: true,
});
const causesOf = (error: unknown): string => {
  const messages: string[] = [];
  for (
    let current = error;
    current instanceof Object && messages.length < 8;
    current =
      Reflect.get(current, 'runtimeCause') ?? Reflect.get(current, 'cause')
  )
    messages.push(String(Reflect.get(current, 'message')));
  const payload: unknown =
    error instanceof Object ? Reflect.get(error, 'payload') : undefined;
  const details: unknown =
    payload instanceof Object ? Reflect.get(payload, 'details') : undefined;
  return `${messages.join(' < ')} ${JSON.stringify(details ?? null)}`;
};

const posix = process.platform === 'win32' ? describe.skip : describe;

posix('archiving the chats of a workflow Library', () => {
  let root: string;
  let harness: Harness;
  let previousDataDir: string | undefined;
  let repository: Repository;
  let owner: WorkspaceContext;
  let libraryId: string;
  let attachment: string;
  let offline = false;
  let hasKeys = true;
  let quitsAfterCopy = false;
  let copying = false;
  type StopsAt = (aad: WorkflowRecordAad, saved: boolean) => boolean;
  let stopsAt: StopsAt | null = null;
  let journalSaved = false;
  let refusals: string[] = [];

  async function buildHarness(): Promise<Harness> {
    const { createWorkflowRecordSealer } =
      await import('@canopy/core-runtime/node/workflow/sealed-records');
    const sealer = createWorkflowRecordSealer({
      transcript: randomBytes(32),
      attachment: randomBytes(32),
      metadata: randomBytes(32),
    });
    const storage: SealedStorageModule.WorkflowSealedStorage = {
      seal: (purpose, aad, plaintext) => {
        if (copying && String(aad.scopeId).startsWith('wf-legacy-')) {
          if (stopsAt?.(aad, journalSaved))
            return Promise.reject(new Error(STOPPED));
          if (aad.fileName === 'metadata-journal.jsonl' && plaintext.length > 0)
            journalSaved = true;
        }
        return Promise.resolve(sealer.seal(purpose, aad, plaintext));
      },
      open: (purpose, aad, envelope) =>
        new Promise((resolve) => resolve(sealer.open(purpose, aad, envelope))),
    };
    let archive: Handler | undefined;
    const instruction = async (
      name: string,
      params: {
        sourceScopeId: string;
        archiveScopeId?: string;
        attachmentNames?: readonly string[];
        _meta: { idempotencyKey: string };
      },
    ): Promise<unknown> => {
      expect(name).toBe('core.chat.scope.workflowArchive');
      copying = params.archiveScopeId !== undefined;
      try {
        if (offline || !archive) throw new Error('No service.');
        const answer = await archive(params, {
          requestId: params._meta.idempotencyKey,
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:chat-scope',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: ['core.chat.host'],
          },
          metadata: params._meta,
          signal: new AbortController().signal,
        });
        if (quitsAfterCopy && copying) throw new Error(QUIT);
        return answer;
      } catch (error) {
        refusals.push(causesOf(error));
        throw toCanopyClientError(error);
      } finally {
        copying = false;
      }
    };
    const handlers = new Map<
      string,
      (event: unknown, value: unknown) => Promise<unknown>
    >();
    jest.doMock('../workflow-sealed-storage', () => ({
      ...jest.requireActual<typeof SealedStorageModule>(
        '../workflow-sealed-storage',
      ),
      getWorkflowSealedStorage: (): typeof storage => storage,
    }));
    jest.doMock('../../ipc/register', () => ({
      registerIpcHandler: (
        channel: string,
        handler: (event: unknown, value: unknown) => Promise<unknown>,
      ): void => {
        handlers.set(channel, handler);
      },
    }));
    jest.doMock('../../canopy-runtime/daemon-chat-scope-route', () => ({
      daemonSession: (): Promise<{ instruction: typeof instruction }> =>
        Promise.resolve({ instruction }),
    }));

    const access = await import('../workflow-scope-access');
    access.setWorkflowScopeSelectedOwnerReader(
      () => owner,
      () => 1,
    );
    const registry = (
      await import('../workflow-chat-registry')
    ).getWorkflowChatRegistry();
    const attachments = (
      await import('../workflow-attachments')
    ).getWorkflowAttachmentStore();
    const { registerPipelineEditorHandlers } =
      await import('../../ipc/pipeline-editor');
    registerPipelineEditorHandlers();

    const loadDaemon = async (): Promise<DaemonModules> => ({
      repository:
        await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository'),
      artifacts:
        await import('@canopy/core-runtime/node/chat/storage/chat-transcript-artifacts'),
      codec:
        await import('@canopy/core-runtime/node/chat/storage/chat-scope-file-codec'),
      hosting: await import('@canopy/core-runtime/node/agent/hosting'),
      storage: await import('@canopy/core-runtime/storage'),
      scopes: await import('../../../../../core-daemon/src/chat-host-scope'),
      options:
        await import('../../../../../core-daemon/src/chat-host-repository-options'),
      ports: await import('../../../../../core-daemon/src/chat-host-ports'),
      rows: await import('../../../../../core-daemon/src/worktree-row-source'),
    });
    let loaded: DaemonModules | undefined;
    await jest.isolateModulesAsync(async () => {
      loaded = await loadDaemon();
    });
    if (!loaded) throw new Error('Expected the core-daemon modules');
    const daemon = loaded;
    daemon.codec.setChatScopeSealedStorageForTesting(storage);
    daemon.rows.installDaemonWorktreeRowSource(root);
    daemon.ports.installDaemonChatHostPorts({
      dataRoot: root,
      toolsNamespace: 'canopy',
    });
    const hosted = new Set<string>(daemon.hosting.AGENT_HOST_NAMESPACES);
    const ownership: StorageOwnershipRow[] = [
      ...daemon.storage.STORAGE_OWNERSHIP.filter((row) => !hosted.has(row.id)),
      ...daemon.hosting.AGENT_HOST_NAMESPACES.map(
        (id): StorageOwnershipRow => ({
          id,
          transitionOwner: 'daemon',
          currentWriters: ['daemon'],
          schemaVersion: 1,
          backupPolicy: 'required_before_flip',
        }),
      ),
    ];
    const chatRoot = join(root, WORKFLOW_ASSISTANT_CHAT_ROOT_NAME);
    const fences: ScopeModule.ChatScopeFenceRegistry =
      new daemon.scopes.ChatScopeFenceRegistry({ onError: () => undefined });
    return {
      registry,
      attachments,
      codec: daemon.codec,
      open: (promotes) => {
        const opened = new daemon.repository.ChatStateV2Repository({
          ...daemon.options.DAEMON_CHAT_REPOSITORY_OPTIONS,
          format4Promotion: (): boolean => promotes,
          writerPrincipal: 'daemon',
          ownershipRows: ownership,
          resolvePaths: ({
            worktreeId,
          }): { tabs: string; archives: string; journal: string } => ({
            tabs: join(chatRoot, 'chats', `${worktreeId}.json`),
            archives: join(chatRoot, 'chat-archives', `${worktreeId}.json`),
            journal: join(chatRoot, 'chat-journals', `${worktreeId}.jsonl`),
          }),
        });
        const { handlers: served } = daemon.scopes.createDaemonChatScopeModule({
          getRepository: () => opened,
          getFences: () => fences,
          dataRoot: root,
          ownership,
          workflowRecordSealer: () =>
            hasKeys
              ? Promise.resolve(sealer)
              : Promise.reject(new Error('The keys are not available.')),
        });
        archive = Reflect.get(
          served.instructions,
          'core.chat.scope.workflowArchive',
        ) as Handler;
        return Promise.resolve(opened);
      },
      archiveInDaemon: (source, destination) =>
        instruction('core.chat.scope.workflowArchive', {
          sourceScopeId: source.worktreeId,
          archiveScopeId: destination.worktreeId,
          attachmentNames: [attachment],
          _meta: { idempotencyKey: randomUUID() },
        }),
      openLibraryTab: () => {
        const handler = handlers.get(
          IPC_CHANNELS.pipelineEditorResolveWorkflowChatScope,
        );
        if (!handler) throw new Error('Expected the Library handler');
        return handler(
          {},
          { locator: { kind: 'legacy_archive' } },
        ) as Promise<ResolveWorkflowChatScopeResult>;
      },
      putVisual: (scopeId, chatId, html) =>
        new daemon.artifacts.ChatTranscriptArtifacts(
          join(chatRoot, 'chat-storage-v2', scopeId, 'transcripts'),
        ).putVisual(chatId, html),
    };
  }

  const reopen = async (promotes = false): Promise<void> => {
    await repository.drainAll();
    repository = await harness.open(promotes);
  };

  const bigChat = async (
    scope: Scope,
    kind: Kind,
    id = BIG,
    readOnly = false,
    long = LONG,
  ): Promise<void> => {
    const messages: PersistedChatMessage[] = [
      text(`${id}-1`, 'user', 'Look into it'),
    ];
    if (kind === 'text') messages.push(text(`${id}-2`, 'assistant', long));
    if (kind === 'tool')
      messages.push({
        ...text(`${id}-2`, 'assistant', 'Here is the output'),
        blocks: [
          {
            type: 'tool_use',
            toolUseId: `${id}-tool`,
            toolName: 'Bash',
            input: '{"command":"build"}',
          },
          {
            type: 'tool_result',
            toolUseId: `${id}-tool`,
            toolName: 'Bash',
            output: long,
            isError: false,
          },
        ],
      });
    if (kind === 'visual') {
      const artifact = await harness.putVisual(
        scope.worktreeId,
        id,
        `<p>${long}</p>`,
      );
      messages.push({
        ...text(`${id}-2`, 'assistant', ''),
        blocks: [
          {
            type: 'tool_result',
            toolUseId: `${id}-tool`,
            toolName: 'show_visual',
            output: 'Shown',
            isError: false,
            visualRef: {
              version: 1,
              visualId: 'vis_66666666-6666-4666-8666-666666666618',
              ...artifact,
              mediaType: 'text/html',
              title: 'The plan',
              maxHeight: 400,
            },
          },
        ],
      });
    }
    if (kind === 'delegated' || kind === 'finalText')
      messages.push({
        ...text(`anchor-${DELEGATION}`, 'assistant', ''),
        blocks: [
          {
            type: 'delegated_agent_call',
            delegationId: DELEGATION,
            agentBlockId: `delegated-agent-${DELEGATION}`,
            parentHarnessId: 'claude',
            parentTurnId: 'turn-library',
            parentToolCallId: `tool-${DELEGATION}`,
            runGeneration: 1,
            ...(kind === 'delegated'
              ? ({
                  transcriptStore: 'chat-stream-v2',
                  status: 'running',
                } as const)
              : ({ status: 'completed', finalText: long } as const)),
            requestedModelId: 'sonnet',
            selectedModelId: 'sonnet',
            runtimeModelId: '',
            targetHarnessId: '',
            description: 'Check the workflow',
            prompt: 'Check the workflow',
            executionMode: 'background',
            sequence: 0,
            createdAt: 2,
            outputTruncated: false,
          },
        ],
      });
    const entry: ArchivedChat = {
      archivedAt: CREATED_AT,
      turnCount: 1,
      tab: {
        id,
        title: `Title of ${id}`,
        createdAt: CREATED_AT,
        ...(readOnly ? { readOnly } : {}),
        messages,
      },
    };
    await repository.transact(scope, [{ type: 'archive.upserted', entry }], {
      source: 'migration',
      mutationId: `seed-${id}`,
    });
    if (kind !== 'delegated') return;
    const target = childTarget(id);
    await repository.registerGeneration(scope, {
      chatId: id,
      delegationId: DELEGATION,
      runGeneration: 1,
      createdAt: 2,
      store: 'stream',
      origin: { kind: 'launch', anchorMessageId: `anchor-${DELEGATION}` },
      executionMode: 'background',
    });
    await repository.openChildStream(scope, target);
    await repository.commitChildStream(scope, target, 'child-0', [
      childRow(0, 'First step'),
    ]);
    await repository.commitChildStream(scope, target, 'child-1', [
      childRow(1, long),
    ]);
  };

  const formatOf = async (scope: Scope): Promise<number> =>
    (await repository.generationStoreReadiness(scope)).formatVersion;

  async function seedLibrary(
    kind: Kind,
    locator: WorkflowChatLocator | null = { kind: 'library' },
  ): Promise<Scope> {
    owner = { kind: 'organization', organizationId: randomUUID() };
    if (locator) {
      ({ scopeId: libraryId } =
        await harness.registry.resolveOrCreateWorkflowChatScope(
          locator,
          owner,
        ));
      ({ name: attachment } = await harness.attachments.importBytes(libraryId, {
        filename: 'notes.txt',
        bytes: NOTES,
      }));
    } else {
      libraryId = `wf-${randomUUID()}`;
      attachment = `${randomUUID()}.cwfblob`;
    }
    const library = scopeOf(libraryId);
    await reopen(true);
    await repository.transact(
      library,
      [
        {
          type: 'tab.created',
          tab: {
            id: SMALL,
            title: `Title of ${SMALL}`,
            createdAt: CREATED_AT,
            messages: [
              {
                ...text(`${SMALL}-1`, 'user', 'See the notes'),
                attachmentPaths: [
                  harness.attachments.blobPath(libraryId, attachment),
                ],
              },
              text(`${SMALL}-2`, 'assistant', 'I read them'),
            ],
          },
        },
      ],
      { source: 'migration', mutationId: 'seed-small' },
    );
    await bigChat(library, kind);
    expect(await formatOf(library)).toBe(4);
    await reopen();
    return library;
  }

  const archiveScope = async (): Promise<Scope> =>
    scopeOf(
      (await harness.registry.resolveOrCreateLegacyWorkflowArchiveScope(owner))
        .scopeId,
    );

  async function seedArchive(format: 3 | 4): Promise<void> {
    const scope = await archiveScope();
    await reopen(format === 4);
    await bigChat(scope, format === 4 ? 'tool' : 'text', EARLIER, true);
    expect(await formatOf(scope)).toBe(format);
    await reopen();
  }

  type Range = { text: string; nextOffset?: number };
  async function whole(
    read: (offset: number) => Promise<Range>,
  ): Promise<string> {
    let body = '';
    for (let offset: number | undefined = 0; offset !== undefined;) {
      const range: Range = await read(offset);
      body += range.text;
      offset = range.nextOffset;
    }
    return body;
  }

  async function chatsIn(scope: Scope): Promise<Record<string, unknown>[]> {
    const listed = await repository.getState(scope, { chatIds: [] });
    const ids = [
      ...listed.tabsFile.tabs,
      ...listed.archivesFile.archived.map(({ tab }) => tab),
    ].map(({ id }) => id);
    const state = await repository.getState(scope, {
      chatIds: ids,
      fullTranscript: true,
    });
    const chats: Record<string, unknown>[] = [];
    for (const tab of [
      ...state.tabsFile.tabs,
      ...state.archivesFile.archived.map((entry) => entry.tab),
    ]) {
      const contents: string[] = [];
      let delegated = false;
      for (const message of tab.messages)
        for (const [blockOrdinal, block] of message.blocks.entries()) {
          const body = (
            field: 'text' | 'input' | 'output' | 'finalText',
          ): Promise<string> =>
            whole((offset) =>
              repository.content({
                ...scope,
                chatId: tab.id,
                messageId: message.id,
                blockOrdinal,
                field,
                fieldSource: 'logical',
                requestId: 'read',
                offset,
                limit: 65_536,
              }),
            );
          if (block.type === 'text') contents.push(await body('text'));
          if (block.type === 'tool_use') contents.push(await body('input'));
          if (block.type === 'delegated_agent_call') {
            if (block.transcriptStore) delegated = true;
            else contents.push(await body('finalText'));
          }
          if (block.type !== 'tool_result') continue;
          contents.push(await body('output'));
          if (!block.visualRef) continue;
          const { bytes } = await repository.visual(
            scope,
            tab.id,
            message.id,
            block.toolUseId,
            block.visualRef,
            0,
            1_048_576,
          );
          contents.push(Buffer.from(bytes).toString('utf8'));
        }
      if (delegated) {
        const target = childTarget(tab.id);
        const stream = await repository.getChildStreamState(scope, target);
        const revision = stream?.streamRevision ?? 0;
        contents.push(`${stream?.committedRowCount ?? 0} steps`);
        for (const { id } of [childRow(0, ''), childRow(1, '')])
          contents.push(
            await whole((offset) =>
              repository.readChildStreamContent(
                scope,
                target,
                revision,
                id,
                0,
                'text',
                offset,
                65_536,
              ),
            ),
          );
      }
      chats.push({
        id: tab.id,
        title: tab.title,
        messages: tab.messages.map(({ id }) => id),
        contents,
        folders: tab.messages.flatMap(({ attachmentPaths = [] }) =>
          attachmentPaths.map((path) => dirname(path)),
        ),
      });
    }
    return chats.sort((left, right) =>
      String(left.id).localeCompare(String(right.id)),
    );
  }

  const inFolderOf = (
    chats: Record<string, unknown>[],
    scope: Scope,
  ): Record<string, unknown>[] =>
    chats.map((chat) => ({
      ...chat,
      folders: (chat.folders as string[]).map(() =>
        harness.attachments.scopeDir(scope.worktreeId),
      ),
    }));

  async function expectArchived(
    library: Scope,
    original: Record<string, unknown>[],
    earlier: Record<string, unknown>[] = [],
  ): Promise<void> {
    refusals = [];
    const answer = await harness.openLibraryTab();
    expect(refusals).toEqual([]);
    expect(answer.archiveMigrationFailed).toBeUndefined();
    const archive = await archiveScope();
    expect(answer.scopeId).toBe(archive.worktreeId);
    await reopen();
    expect(await chatsIn(archive)).toEqual(
      [...inFolderOf(original, archive), ...earlier].sort((left, right) =>
        String(left.id).localeCompare(String(right.id)),
      ),
    );
    expect(await harness.registry.getActiveLibraryScope(owner)).toBeNull();
    expect(await chatsIn(library)).toEqual(original);
    expect(
      (await harness.attachments.read(archive.worktreeId, attachment))?.bytes,
    ).toEqual(NOTES);
    expect(await harness.attachments.list(archive.worktreeId)).toHaveLength(1);
  }

  async function expectNothingReadableOnDisk(): Promise<void> {
    const entries = await readdir(root, {
      recursive: true,
      withFileTypes: true,
    });
    const readable: string[] = [];
    for (const entry of entries)
      if (
        entry.isFile() &&
        (await readFile(join(entry.parentPath, entry.name))).includes(SECRET)
      )
        readable.push(join(entry.parentPath, entry.name));
    expect(readable).toEqual([]);
  }

  async function copyAsAnEarlierRelease(
    library: Scope,
    chatIds: readonly string[],
  ): Promise<Scope> {
    const archive = await archiveScope();
    await harness.attachments.copyToScope(
      library.worktreeId,
      archive.worktreeId,
      attachment,
    );
    const { tabsFile, archivesFile } = await repository.getState(library, {
      chatIds: [],
    });
    const archived = [
      ...archivesFile.archived,
      ...tabsFile.tabs.map((tab) => ({
        tab,
        archivedAt: CREATED_AT,
        turnCount: 1,
      })),
    ]
      .filter(({ tab }) => chatIds.includes(tab.id))
      .map((entry) => {
        const { remoteTurnPendingBind: _bind, ...tab } = entry.tab;
        void _bind;
        return { ...entry, tab: { ...tab, readOnly: true } };
      });
    expect(archived).toHaveLength(chatIds.length);
    await repository.copyChats(
      library,
      archive,
      {
        tabsFile: { version: 1, activeTabId: '', tabs: [] },
        archivesFile: { version: 1, archived },
      },
      undefined,
      (message) =>
        message.attachmentPaths
          ? {
              ...message,
              attachmentPaths: [
                harness.attachments.blobPath(archive.worktreeId, attachment),
              ],
            }
          : message,
    );
    return archive;
  }

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'library-archive-')));
    previousDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = root;
    harness = await buildHarness();
    repository = await harness.open(false);
  }, 120_000);

  beforeEach(() => {
    offline = false;
    hasKeys = true;
    quitsAfterCopy = false;
    stopsAt = null;
    journalSaved = false;
    refusals = [];
  });

  afterAll(async () => {
    await repository.drainAll();
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    await rm(root, { recursive: true, force: true, maxRetries: 10 });
  });

  it.each<{ holds: string; kind: Kind; archive?: 3 | 4 }>([
    { holds: 'a long command output', kind: 'tool' },
    { holds: 'a visual', kind: 'visual' },
    { holds: 'a long answer, into a newer archive', kind: 'text', archive: 4 },
    { holds: 'a long answer, into an older archive', kind: 'text', archive: 3 },
    { holds: "an agent's transcript, into a new archive", kind: 'delegated' },
    {
      holds: "an agent's transcript, into an older archive",
      kind: 'delegated',
      archive: 3,
    },
    {
      holds: "an agent's transcript, into a newer archive",
      kind: 'delegated',
      archive: 4,
    },
  ])(
    'keeps every chat whole when one holds $holds',
    async ({ kind, archive }) => {
      const library = await seedLibrary(kind);
      const original = await chatsIn(library);
      expect(original.map(({ id }) => id)).toEqual([BIG, SMALL]);
      expect(JSON.stringify(original)).toContain('and its end');
      if (archive) await seedArchive(archive);
      const earlier = archive ? await chatsIn(await archiveScope()) : [];
      await expectArchived(library, original, earlier);
      await expectNothingReadableOnDisk();
    },
    60_000,
  );

  it('archives a Library that an earlier release refused, with nothing twice', async () => {
    const library = await seedLibrary('tool');
    const original = await chatsIn(library);
    const archive = await archiveScope();
    await harness.attachments.copyToScope(
      library.worktreeId,
      archive.worktreeId,
      attachment,
    );
    expect(await formatOf(archive)).toBe(3);
    expect(await chatsIn(archive)).toEqual([]);
    await reopen();
    await expectArchived(library, original);
  }, 60_000);

  it('finishes a Library whose long answer is already in an older archive', async () => {
    const library = await seedLibrary('text');
    const original = await chatsIn(library);
    const archive = await copyAsAnEarlierRelease(library, [BIG, SMALL]);
    await reopen();
    expect(await formatOf(archive)).toBe(3);
    expect(await chatsIn(archive)).toEqual(inFolderOf(original, archive));
    await expectArchived(library, original);
  }, 60_000);

  it.each<{
    during: string;
    kind: Kind;
    stops: StopsAt;
  }>([
    {
      during: 'a long output is copied',
      kind: 'tool',
      stops: ({ purpose, chunk }): boolean =>
        purpose === 'chat-artifact' && chunk === 1,
    },
    {
      during: "an agent's transcript is copied",
      kind: 'delegated',
      stops: ({ purpose, startOffset }): boolean =>
        purpose === 'chat-delegation-stream-record' && Number(startOffset) > 0,
    },
    {
      during: 'the finished copy is saved',
      kind: 'tool',
      stops: ({ fileName }, saved): boolean =>
        saved && fileName === 'archive-index.json',
    },
  ])(
    'keeps the Library when the disk stops while $during, and archives it after a restart',
    async ({ kind, stops }) => {
      const library = await seedLibrary(kind);
      const original = await chatsIn(library);
      stopsAt = stops;
      const answer = await harness.openLibraryTab();
      expect(refusals[0]).toContain(STOPPED);
      expect(answer.archiveMigrationFailed).toBeTruthy();
      expect(
        (await harness.registry.getActiveLibraryScope(owner))?.scopeId,
      ).toBe(library.worktreeId);
      stopsAt = null;
      await reopen();
      expect(await chatsIn(library)).toEqual(original);
      await expectArchived(library, original);
      await expectNothingReadableOnDisk();
    },
    60_000,
  );

  it.each<{ held: string; ids: readonly string[]; kind: Kind }>([
    {
      held: 'all but a long command output',
      ids: [SMALL],
      kind: 'tool',
    },
    {
      held: "all but a chat with an agent's transcript",
      ids: [SMALL],
      kind: 'delegated',
    },
    { held: 'only a long answer', ids: [BIG], kind: 'text' },
  ])(
    'archives the rest when the archive already holds $held',
    async ({ ids, kind }) => {
      const library = await seedLibrary(kind);
      const original = await chatsIn(library);
      const archive = await copyAsAnEarlierRelease(library, ids);
      await reopen();
      expect((await chatsIn(archive)).map(({ id }) => id)).toEqual(ids);
      await expectArchived(library, original);
      await expectNothingReadableOnDisk();
    },
    60_000,
  );

  it.each<{ what: string; kind: Kind }>([
    { what: 'a long command output', kind: 'tool' },
    { what: "an agent's transcript", kind: 'delegated' },
  ])(
    'finishes after a restart when the process stopped right after $what was copied',
    async ({ kind }) => {
      const library = await seedLibrary(kind);
      const original = await chatsIn(library);
      quitsAfterCopy = true;
      await harness.openLibraryTab();
      expect(refusals[0]).toContain(QUIT);
      const archive = await archiveScope();
      expect(
        (await harness.registry.getActiveLibraryScope(owner))?.scopeId,
      ).toBe(library.worktreeId);
      quitsAfterCopy = false;
      await reopen();
      expect(await chatsIn(archive)).toEqual(inFolderOf(original, archive));
      expect(await chatsIn(library)).toEqual(original);
      await expectArchived(library, original);
    },
    60_000,
  );

  it.each<{
    source: string;
    kind: Kind;
    locator?: WorkflowChatLocator | null;
    then?: 'retired' | 'damaged' | 'locked';
  }>([
    {
      source: "a normal workflow's chats with a long command output",
      kind: 'tool',
      locator: { kind: 'user', pipelineId: 'pipeline-output' },
    },
    {
      source: "a normal workflow's chats with an agent's transcript",
      kind: 'delegated',
      locator: { kind: 'user', pipelineId: 'pipeline-transcript' },
    },
    {
      source: 'a retired Library with a long command output',
      kind: 'tool',
      then: 'retired',
    },
    {
      source: "a retired Library with an agent's transcript",
      kind: 'delegated',
      then: 'retired',
    },
    {
      source: 'chats without a record, with a long command output',
      kind: 'tool',
      locator: null,
    },
    {
      source: "chats without a record, with an agent's transcript",
      kind: 'delegated',
      locator: null,
    },
    {
      source: 'a Library whose record is damaged',
      kind: 'tool',
      then: 'damaged',
    },
    {
      source: 'a Library while the keys are not available',
      kind: 'tool',
      then: 'locked',
    },
  ])(
    'refuses to archive $source',
    async ({ kind, locator, then }) => {
      const source = await seedLibrary(kind, locator);
      const original = await chatsIn(source);
      const archive = await archiveScope();
      if (then === 'retired')
        await harness.registry.retireWorkflowChatScope(source.worktreeId);
      const record = join(root, WORKFLOW_CHAT_REGISTRY_FILE);
      const saved = await readFile(record);
      if (then === 'damaged') await writeFile(record, 'damaged');
      if (then === 'locked') hasKeys = false;
      const refused = await harness.archiveInDaemon(source, archive).then(
        () => false,
        () => true,
      );
      await writeFile(record, saved);
      await reopen();
      const archived = (await chatsIn(archive)).map(({ id }) => id);
      expect({ refused, archived }).toEqual({ refused: true, archived: [] });
      expect(refusals[0]).toContain(
        kind === 'tool' ? ARTIFACT_REFUSAL : FORMAT_REFUSAL,
      );
      expect(await chatsIn(source)).toEqual(original);
      await expectNothingReadableOnDisk();
    },
    60_000,
  );

  it.each<{ destination: string; choose: () => Promise<Scope> }>([
    {
      destination: "another organization's archive",
      choose: async (): Promise<Scope> =>
        scopeOf(
          (
            await harness.registry.resolveOrCreateLegacyWorkflowArchiveScope({
              kind: 'organization',
              organizationId: randomUUID(),
            })
          ).scopeId,
        ),
    },
    {
      destination: 'a retired archive',
      choose: async (): Promise<Scope> => {
        const archive = await archiveScope();
        await harness.registry.retireWorkflowChatScope(archive.worktreeId);
        return archive;
      },
    },
    {
      destination: 'an archive without a record',
      choose: (): Promise<Scope> =>
        Promise.resolve(scopeOf(`wf-legacy-${randomUUID()}`)),
    },
  ])(
    'refuses to archive a Library into $destination',
    async ({ choose }) => {
      const library = await seedLibrary('tool');
      const original = await chatsIn(library);
      const archive = await choose();
      const refused = await harness.archiveInDaemon(library, archive).then(
        () => false,
        () => true,
      );
      await reopen();
      const archived = (await chatsIn(archive)).map(({ id }) => id);
      expect({ refused, archived }).toEqual({ refused: true, archived: [] });
      expect(refusals[0]).toContain(ARTIFACT_REFUSAL);
      expect(await chatsIn(library)).toEqual(original);
      await expectNothingReadableOnDisk();
    },
    60_000,
  );

  it.each<{ what: string; kind: Kind; format: 3 | 4 }>([
    { what: 'long answer', kind: 'text', format: 3 },
    { what: 'long answer', kind: 'text', format: 4 },
    { what: 'long command output', kind: 'tool', format: 3 },
    { what: 'long command output', kind: 'tool', format: 4 },
    { what: 'visual', kind: 'visual', format: 3 },
    { what: 'visual', kind: 'visual', format: 4 },
    { what: "agent's final text", kind: 'finalText', format: 3 },
    { what: "agent's final text", kind: 'finalText', format: 4 },
    { what: "agent's transcript", kind: 'delegated', format: 4 },
  ])(
    'never retires a Library whose archive holds another $what in format $format',
    async ({ kind, format }) => {
      expect(OTHER).toHaveLength(LONG.length);
      const library = await seedLibrary(kind);
      const original = await chatsIn(library);
      await reopen(format === 4);
      const archive = await copyAsAnEarlierRelease(library, [SMALL]);
      await bigChat(archive, kind, BIG, true, OTHER);
      expect(await formatOf(archive)).toBe(format);
      await reopen();
      const held = await chatsIn(archive);
      const same = inFolderOf(original, archive);
      expect(held[1]).toEqual(same[1]);
      expect({ ...held[0], contents: [] }).toEqual({
        ...same[0],
        contents: [],
      });
      expect(JSON.stringify(original)).not.toContain('CHANGED');
      expect(JSON.stringify(held)).toContain('CHANGED');

      const answer = await harness.openLibraryTab();
      const active = await harness.registry.getActiveLibraryScope(owner);
      expect({
        libraryKept: active?.scopeId === library.worktreeId,
        archiveFailed: answer.archiveMigrationFailed !== undefined,
      }).toEqual({ libraryKept: true, archiveFailed: true });
      expect(refusals[0]).toContain('Import would overwrite an existing chat');
      await reopen();
      expect(await chatsIn(library)).toEqual(original);
      expect(await chatsIn(archive)).toEqual(held);
    },
    60_000,
  );

  it.each<{ kind: Kind; refusal: string }>([
    { kind: 'tool', refusal: ARTIFACT_REFUSAL },
    { kind: 'delegated', refusal: STREAM_REFUSAL },
  ])(
    'copies $kind content nowhere but from a Library to its own archive',
    async ({ kind, refusal }) => {
      const library = await seedLibrary(kind);
      const archive = await archiveScope();
      await expectArchived(library, await chatsIn(library));
      const { WorkflowLibraryArchivePermit } = harness.codec;
      const permit = WorkflowLibraryArchivePermit.issue(library, archive);
      const workflow = (): Scope => scopeOf(`wf-${randomUUID()}`);
      const otherArchive = (): Scope => scopeOf(`wf-legacy-${randomUUID()}`);
      const plain = (): Scope => scopeOf(`plain-${randomUUID()}`);
      const unrelated = workflow();
      await reopen(true);
      await bigChat(unrelated, kind);
      await reopen();
      const copy = async (
        source: Scope,
        destination: Scope,
        libraryArchive?: typeof permit,
      ): Promise<void> => {
        const { archivesFile } = await repository.getState(source, {
          chatIds: [],
        });
        const archived = archivesFile.archived.flatMap((entry) => {
          const { remoteTurnPendingBind: _bind, ...tab } = entry.tab;
          void _bind;
          return tab.id === BIG
            ? [{ ...entry, tab: { ...tab, readOnly: true } }]
            : [];
        });
        expect(archived).toHaveLength(1);
        await repository.copyChats(
          source,
          destination,
          {
            tabsFile: { version: 1, activeTabId: '', tabs: [] },
            archivesFile: { version: 1, archived },
          },
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          'move',
          { format4Destination: 'any', libraryArchive },
        );
      };
      for (const [source, destination, given] of [
        [library, workflow(), undefined],
        [library, plain(), undefined],
        [library, otherArchive(), undefined],
        [library, workflow(), permit],
        [library, plain(), permit],
        [library, otherArchive(), permit],
        [archive, workflow(), permit],
        [archive, plain(), permit],
        [archive, otherArchive(), permit],
        [archive, library, permit],
        [unrelated, workflow(), undefined],
        [unrelated, workflow(), permit],
        [unrelated, otherArchive(), undefined],
        [unrelated, otherArchive(), permit],
      ] as const) {
        const attempt = copy(source, destination, given);
        await expect(attempt).rejects.toThrow(
          destination === library ? /./ : refusal,
        );
        if (destination !== library)
          expect(await chatsIn(destination)).toEqual([]);
      }
      for (const [source, destination] of [
        [library, workflow()],
        [library, plain()],
        [archive, otherArchive()],
        [archive, library],
        [plain(), archive],
        [{ ...library, projectId: 'project-1' }, archive],
      ] as const)
        expect(() =>
          WorkflowLibraryArchivePermit.issue(source, destination),
        ).toThrow('Only a workflow Library is resealed');
      await expectNothingReadableOnDisk();
    },
    60_000,
  );

  describe('what the Library tab says when archiving fails', () => {
    const expectSaid = async (expected: string): Promise<void> => {
      const { libraryArchiveFailureMessage } =
        await import('@/lib/workflows/library-archive-failure');
      const { archiveMigrationFailed } = await harness.openLibraryTab();
      const said =
        archiveMigrationFailed &&
        libraryArchiveFailureMessage(archiveMigrationFailed);
      expect({ said, refusals: said === expected ? [] : refusals }).toEqual({
        said: expected,
        refusals: [],
      });
    };

    it('says no chat was archived when none was', async () => {
      await seedLibrary('tool');
      stopsAt = ({ purpose }): boolean => purpose === 'chat-artifact';
      await expectSaid('Couldn’t archive your workflow assistant chats.');
      expect(await chatsIn(await archiveScope())).toEqual([]);
    }, 60_000);

    it('says some were not archived when the others already were and the disk stops', async () => {
      const library = await seedLibrary('tool');
      const archive = await copyAsAnEarlierRelease(library, [SMALL]);
      await reopen();
      const held = await chatsIn(archive);
      stopsAt = ({ purpose }): boolean => purpose === 'chat-artifact';
      await expectSaid('Some workflow assistant chats couldn’t be archived.');
      expect(await chatsIn(archive)).toEqual(held);
    }, 60_000);

    it('says some were not archived only when others were, and keeps both sides when the archive holds another version', async () => {
      const library = await seedLibrary('text');
      const original = await chatsIn(library);
      const archive = await archiveScope();
      await bigChat(archive, 'text', BIG, true, OTHER);
      await reopen();
      const held = await chatsIn(archive);
      expect(held.map(({ id }) => id)).toEqual([BIG]);
      await expectSaid('Some workflow assistant chats couldn’t be archived.');
      expect(
        (await harness.registry.getActiveLibraryScope(owner))?.scopeId,
      ).toBe(library.worktreeId);
      await reopen();
      expect(await chatsIn(archive)).toEqual(held);
      expect(await chatsIn(library)).toEqual(original);
    }, 60_000);

    it('names the attachments when only they are missing', async () => {
      const library = await seedLibrary('text');
      const original = await chatsIn(library);
      await writeFile(
        harness.attachments.blobPath(libraryId, attachment),
        'damaged',
      );
      await expectSaid(
        'Some attachments in your archived workflow assistant chats couldn’t be copied.',
      );
      const archive = await archiveScope();
      expect(await chatsIn(archive)).toEqual(inFolderOf(original, archive));
    }, 60_000);

    it('claims nothing about the chats when the service does not answer', async () => {
      await seedLibrary('text');
      offline = true;
      await expect(harness.openLibraryTab()).rejects.toThrow();
      const archive = await archiveScope();
      await expectSaid(
        'Couldn’t finish archiving your workflow assistant chats.',
      );
      expect(await chatsIn(archive)).toEqual([]);
    }, 60_000);
  });
});
