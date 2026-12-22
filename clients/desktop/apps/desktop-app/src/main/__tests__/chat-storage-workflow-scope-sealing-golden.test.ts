/**
 * Golden for sealed workflow assistant chat storage, phase 01d1 of the
 * workflow assistant history plan.
 *
 * A workflow assistant scope (`wf-<uuid>`) keeps its chat storage under
 * `<dataDir>/workflow-assistant-chats-v1/`. Its whole-file records (the
 * manifest, the live, archive and recovery indexes, the metadata journal, the
 * checkpoint marker and staged indexes) are `CWF1` envelopes that authenticate
 * the scope id and file name. The real V2 backend writes, checkpoints and
 * reloads such a scope here, in version 2 and in format 4. Its delta journal
 * frames are sealed (phase 01d2), and so is every committed row of its primary
 * transcript logs and of the staged files those rows pass through (phase
 * 01d3a): each log line is the base64 of an envelope bound to the scope, the
 * chat and the line's offset. Its delegation child streams (phase 01d3c) and
 * delegation result registry (phase 01d3d) are sealed the same way, so no
 * file under its `transcripts/delegations/` holds plaintext. Its tool output
 * and visual artifacts, and its staged visuals, are sealed too (phase 01d4):
 * an artifact file is its plaintext's chunks, each an envelope bound to the
 * artifact and the chunk's index. A chat written, reloaded and archived
 * across restarts leaves no plaintext anywhere under the data directory, and
 * the modules that read chat files directly read a sealed scope only through
 * its codec in main, or skip it (phase 01d5). Every other scope keeps its
 * plaintext bytes, which the chat storage commit golden pins byte for byte.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomUUID,
} from 'node:crypto';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
  isPipelineEditorTurnTarget,
  type ChatCommandRequest,
  type ChatCommandResult,
  type ChatStateCommandPort,
  type ChatTranscriptSearchResult,
  type PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import {
  parseWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  WorkflowChatScopeAccessError,
  assertWorkflowChatScopeAccess,
  assertRetainedLibraryAuditAccess,
  guardWorkflowChatStatePort,
  isWorkflowScopeVisibleNow,
  invalidateWorkflowScopeOwnerCache,
  setWorkflowScopeOwnerSourcesForTesting,
  setWorkflowScopeSelectedOwnerReader,
  visibleWorkflowEntries,
} from '../pipeline-editor/workflow-scope-access';
import { withVisibleWorkflowChatEvents } from '../canopy-runtime/core-chat-events-adapter';
import type {
  WorkflowArchiveParams,
  WorkflowArchiveResult,
} from '../canopy-runtime/daemon-chat-scope-workflow-archive-route';
import { archiveWorkflowLibraryInDaemon } from '../pipeline-editor/workflow-library-archive';
import { writeFileAtomically } from '../lib/atomic-file';
import {
  createWorkflowChatRegistry,
  workflowChatTargetKey,
  WorkflowChatScopeOwnerError,
  WorkflowDraftInterruptedConflictError,
  WorkflowDraftPromotionError,
  WorkflowDraftReconciliationError,
  type WorkflowChatRegistry,
} from '../pipeline-editor/workflow-chat-registry';
import {
  resolveWorkflowChatScopeForRenderer,
  WorkflowChatScopeOwnerChangedError,
  type UserPipelineOwners,
  type UserPipelineOwnership,
} from '../pipeline-editor/workflow-scope-resolution';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { resolveWorkOwner } from '../agents/work-owner';
import { resolveProjectSavedOwner } from '../lib/project-owner';
import {
  getChatStateCommandPort,
  setChatStateCommandPort,
} from '../ipc/chat-state';
import type {
  PersistedToolOutputReference,
  PersistedVisualReference,
} from '@canopy/agent-transcript/types';
import { resetResolvedCanopyDataDirForTests } from '@canopy/execution-engine/canopy-paths';
import {
  ChatStorageV2,
  assertChatStorageIndexes,
  type ChatMigrationEntry,
  type ChatMigrationSource,
} from '../lib/chat-storage-v2';
import {
  type ChatScopeSealing,
  chatArtifactChunkCodec,
  chatDelegationRegistryRecordCodec,
  chatDelegationStreamRowCodec,
  chatMessageLocatorRecord,
  chatStagedArtifactChunkCodec,
  chatTranscriptIndexRecord,
  chatTranscriptRowCodec,
  encodeChatScopeRecordText,
  isSealedChatScopeId,
  readChatScopeDerivedRecordText,
  setChatScopeSealedStorageForTesting,
  setChatScopeSealedStorageProvider,
} from '../lib/chat-scope-file-codec';
import * as directorySync from '../lib/fsync-directory';
import { peekObservabilityService } from '../observability';
import * as cooperativeJson from '@canopy/core-runtime/node/chat/storage/cooperative-json';
import {
  ChatTranscriptLog,
  TranscriptStreamStore,
} from '../lib/chat-transcript-log';
import {
  getAppWorkspacesRootDir,
  getWorkflowAssistantChatsDir,
  getWorkspacesRootDir,
} from '../lib/paths';
import {
  SealedChatScopeLegacyFileError,
  migrateLegacyChatScope,
} from '@canopy/core-runtime/node/chat/state/lib/legacy-chat-migration';
import {
  WorkflowAssistantChatScopeUnavailableError,
  resolveChatArchivesFilePath,
  resolveChatJournalFilePath,
  resolveChatTabsFilePath,
  setWorkflowAssistantChatScopesAdmittedForTesting,
} from '../lib/resolve-worktree';
import {
  createWorkflowSealedStorage,
  isWorkflowSealedEnvelope,
  WorkflowSealedStorageError,
  type WorkflowVaultEncryptionPort,
} from '../pipeline-editor/workflow-sealed-storage';
import { createWorkflowRecordSealer } from '@canopy/core-runtime/node/workflow/sealed-records';
import { createDaemonWorkflowRecordSealer } from '@canopy/core-runtime/node/vault';
import { createWorkflowVaultKeySeedSource } from '../lib/workflow-vault-key-seed';
import * as workflowRegistry from '../pipeline-editor/workflow-chat-registry';
import {
  getWorkflowAttachmentStore,
  setWorkflowAttachmentOwnersForTesting,
  WorkflowSourceAttachmentUnavailableError,
} from '../pipeline-editor/workflow-attachments';
import { ChatStateService } from '../services/chat-state-service';
import { ChatStateV2Backend } from '../services/chat-state-v2-backend';
import {
  DELTA_JOURNAL_V2_FILE_NAME,
  FRAME_HEADER_BYTES,
  scanDeltaJournalFrames,
} from '../lib/chat-delta-journal/format';
import type { DeltaJournalBoundary } from '../lib/chat-delta-journal/writer';
import {
  loadStreamCatalog,
  loadStreamRegistry,
  streamCatalogPath,
  streamRegistryPaths,
  validateStreamClosure,
  validateStreamTarget,
} from '../lib/chat-delta-journal/stream-registry';
import {
  delegationStreamKey,
  delegationTranscriptPaths,
} from '../lib/transcript-stream-paths';
import { copyStreamClosure } from '../lib/chat-delta-journal/stream-closure-copy';
import { openReplayedChatScope } from '../lib/chat-delta-journal/reader';
import {
  DelegationRegistryStore,
  registrySnapshotDigest,
  scanDelegationRegistryAnswerReferences,
} from '../lib/chat-delta-journal/delegation-registry-store';
import { registryOwnerDirectory } from '../lib/chat-delta-journal/delegation-registry-owner';
import type { DelegationRegistryJournalEffect } from '../lib/chat-delta-journal/delegation-registry-api';
import type { DelegationTranscriptReceiptEntry } from '@canopy/core-runtime/node/chat/delegation/transcript-port';
import { fitDelegationStopReceipt } from '@canopy/core-runtime/node/chat/delegation/receipt-reply';
import {
  ChatTranscriptArtifacts,
  CreatedArtifacts,
} from '../lib/chat-transcript-artifacts';
import { VisualStagingStoreImpl } from '../lib/visual-staging';
import type { DelegationChildRow } from '@canopy/agent-transcript';
import type { CardStateV1 } from '@canopy/protocol/canopy-core';
import { ChatStateV2Repository } from '../services/chat-state-v2-repository';
import { readChatStorageDiscoveryIndex } from '../lib/chat-storage-discovery';
import { scanInterruptedWork } from '../lib/interrupted-work-scan-worker';
import { interruptedWorkScanStartMessage } from '../lib/interrupted-work-scan-message';
import { discoverStartupStreamRepairScopes } from '../agents/delegation/startup-stream-repair';
import { FeedbackBundleBuilder } from '../feedback/feedback-archive';
import { feedbackChatDetailsForTests } from '../feedback/feedback-bundle';
import {
  listChatFormat4SweepCandidates,
  resolveChatFormat4SweepStore,
} from '../services/chat-format4-sweep';

const SECRET_TITLE = 'org-secret-workflow-title';
const SECRET_RENAME = 'org-secret-renamed-title';
const SECRET_MESSAGE = 'org-secret-journal-message';
const SECRET_ROW = 'org-secret-transcript-row';

let secureStorageReadable = true;

const encryption: WorkflowVaultEncryptionPort = {
  assertCanRead: (): void => {
    if (!secureStorageReadable) throw new Error('Secure storage unavailable');
  },
  assertCanWrite: (): void => undefined,
  encrypt: (text: string): Buffer =>
    Buffer.from(Buffer.from(text, 'utf8').toString('base64'), 'latin1'),
  decrypt: (ciphertext: Buffer): string =>
    Buffer.from(ciphertext.toString('latin1'), 'base64').toString('utf8'),
};

const message = (
  id: string,
  text: string,
  role: PersistedChatMessage['role'] = 'assistant',
): PersistedChatMessage => ({
  id,
  role,
  timestamp: 1,
  blocks: [{ type: 'text', text }],
});

function scopeSource(
  chatId: string,
  firstText = 'hello',
  attachmentPath?: string,
): () => Promise<ChatMigrationSource> {
  return () =>
    Promise.resolve({
      revision: 0,
      index: { activeTabId: chatId, runtimeByChatId: {} },
      recovery: {
        receipts: [],
        mutationIds: [],
        removedTabIds: [],
        removedArchiveEntryIds: [],
        removedMessageIds: [],
      },
      chats: (async function* (): AsyncGenerator<ChatMigrationEntry> {
        yield await Promise.resolve({
          metadata: {
            id: chatId,
            title: SECRET_TITLE,
            createdAt: '2026-11-29',
          },
          messages: (async function* (): AsyncGenerator<PersistedChatMessage> {
            yield await Promise.resolve({
              ...message('m0', firstText, 'user'),
              ...(attachmentPath === undefined
                ? {}
                : { attachmentPaths: [attachmentPath] }),
            });
          })(),
        });
      })(),
    });
}

async function* files(root: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else yield path;
  }
}

/** The whole-file records of a scope: everything but transcripts and the delta journal. */
async function wholeFileRecords(store: ChatStorageV2): Promise<string[]> {
  const records = [store.manifestPath];
  for await (const path of files(store.directory)) {
    const relativePath = relative(store.directory, path);
    if (relativePath.split(sep)[0] === 'transcripts') continue;
    if (relativePath.startsWith('delta-journal')) continue;
    records.push(path);
  }
  return records;
}

async function expectSealed(store: ChatStorageV2): Promise<string[]> {
  const records = await wholeFileRecords(store);
  const names: string[] = [];
  for (const path of records) {
    const bytes = await readFile(path);
    names.push(relative(store.directory, path));
    expect(isWorkflowSealedEnvelope(bytes)).toBe(true);
    expect(bytes.includes(SECRET_TITLE)).toBe(false);
    expect(bytes.includes(SECRET_RENAME)).toBe(false);
    expect(bytes.includes('"version"')).toBe(false);
  }
  return names;
}

async function renameChat(
  backend: ChatStateV2Backend,
  chatId: string,
  mutationId: string,
): Promise<void> {
  await backend.transact(
    () => [
      {
        type: 'tab.metadata_patched',
        tabId: chatId,
        patch: { title: SECRET_RENAME },
      },
    ],
    { source: 'automation', mutationId, chatIds: [chatId] },
  );
}

describe('workflow assistant chat scope sealing golden', () => {
  let dataDir: string;
  let previousDataDirForSuite: string | undefined;
  // Outside the data directory, so the key file's syncs never stand in for
  // the chat storage syncs asserted below.
  let keysDir: string;
  // The workflow assistant root; only scopes here are sealed.
  let root: string;
  let scopeId: string;

  const installVault = (vaultEncryption = encryption): void =>
    setChatScopeSealedStorageForTesting(
      createWorkflowSealedStorage({
        keysFilePath: join(keysDir, 'workflow-vault-keys-v1.bin'),
        encryption: vaultEncryption,
      }),
    );

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'chat-storage-workflow-sealing-'));
    keysDir = await mkdtemp(join(tmpdir(), 'chat-storage-workflow-keys-'));
    previousDataDirForSuite = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = dataDir;
    resetResolvedCanopyDataDirForTests();
    root = getWorkflowAssistantChatsDir();
    expect(root).toBe(join(dataDir, 'workflow-assistant-chats-v1'));
    scopeId = `wf-${randomUUID()}`;
    secureStorageReadable = true;
    installVault();
  });

  afterEach(async () => {
    try {
      // Chat state records observability diagnostics that the service writes
      // into `<dataDir>/agent-observability` on its own timer; let them land
      // here before the directory goes, or a later write races its removal.
      await peekObservabilityService()?.flush();
    } finally {
      if (previousDataDirForSuite === undefined)
        delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDirForSuite;
      resetResolvedCanopyDataDirForTests();
      jest.restoreAllMocks();
      setChatScopeSealedStorageForTesting(null);
      await rm(dataDir, { recursive: true, force: true });
      await rm(keysDir, { recursive: true, force: true });
    }
  });

  it('seals a version 2 scope and reads it back after a restart', async () => {
    expect(isSealedChatScopeId(scopeId)).toBe(true);
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const backend = new ChatStateV2Backend(store);
    await backend.load();
    await renameChat(backend, 'chat', 'rename-1');

    const names = await expectSealed(store);
    expect(names).toEqual(
      expect.arrayContaining([
        'live-index.json',
        'archive-index.json',
        'recovery-index.json',
        'metadata-journal.jsonl',
      ]),
    );

    const restored = new ChatStateV2Backend(new ChatStorageV2(root, scopeId));
    await restored.load();
    const state = await restored.state();
    expect(state.tabsFile.tabs.map((tab) => tab.title)).toEqual([
      SECRET_RENAME,
    ]);
    expect((await restored.page('chat')).messages).toEqual([
      message('m0', 'hello', 'user'),
    ]);
  });

  it('seals a format 4 scope through its checkpoint and reads it back', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'), undefined, { retainLegacy: true });
    const backend = new ChatStateV2Backend(store, {
      deltaJournal: {},
      enableFormat4: true,
    });
    await backend.load();
    expect(await backend.promoteToDeltaJournal()).toBe(true);
    expect(await backend.promoteToFormat4()).toBe(true);
    await renameChat(backend, 'chat', 'rename-4');
    expect(await backend.checkpointPendingJournal()).toBe(true);
    await backend.flush();
    backend.releaseJournal();
    expect(await store.format()).toBe('v4');

    await expectSealed(store);

    const restored = new ChatStateV2Backend(new ChatStorageV2(root, scopeId), {
      deltaJournal: {},
      enableFormat4: true,
    });
    await restored.load();
    expect(
      (await restored.state()).tabsFile.tabs.map((tab) => tab.title),
    ).toEqual([SECRET_RENAME]);
    restored.releaseJournal();
  });

  it('refuses a sealed index that another scope wrote', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const otherId = `wf-${randomUUID()}`;
    const other = new ChatStorageV2(root, otherId);
    await other.migrate(scopeSource('chat'));
    await copyFile(
      join(other.directory, 'live-index.json'),
      join(store.directory, 'live-index.json'),
    );
    await expect(store.indexes()).rejects.toThrow(
      'Workflow sealed storage failed: authentication_failed',
    );
    await expect(other.copyTo(store)).rejects.toThrow(
      'A workflow chat scope is only copied to its own id',
    );
  });

  it('keeps plaintext JSON for every other scope', async () => {
    const store = new ChatStorageV2(root, 'scope');
    await store.migrate(scopeSource('chat'));
    const manifest: unknown = JSON.parse(
      await readFile(store.manifestPath, 'utf8'),
    );
    expect(manifest).toMatchObject({ version: 2, scopeId: 'scope' });
    expect(
      JSON.parse(
        await readFile(join(store.directory, 'live-index.json'), 'utf8'),
      ),
    ).toMatchObject({ tabs: [{ title: SECRET_TITLE }] });
  });

  it('resolves a workflow scope to its own root and leaves other scopes', () => {
    const previousDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = dataDir;
    resetResolvedCanopyDataDirForTests();
    try {
      const sealedRoot = root;
      const tabs = resolveChatTabsFilePath(PIPELINE_EDITOR_PROJECT_ID, scopeId);
      expect(tabs).toBe(join(sealedRoot, 'chats', `${scopeId}.json`));
      expect(
        resolveChatArchivesFilePath(PIPELINE_EDITOR_PROJECT_ID, scopeId),
      ).toBe(join(sealedRoot, 'chat-archives', `${scopeId}.json`));
      expect(
        resolveChatJournalFilePath(PIPELINE_EDITOR_PROJECT_ID, scopeId),
      ).toBe(join(sealedRoot, 'chat-journals', `${scopeId}.jsonl`));
      const store = ChatStorageV2.fromLegacyPaths({
        tabs,
        archives: resolveChatArchivesFilePath(
          PIPELINE_EDITOR_PROJECT_ID,
          scopeId,
        ),
        journal: resolveChatJournalFilePath(
          PIPELINE_EDITOR_PROJECT_ID,
          scopeId,
        ),
      });
      expect(store.directory).toBe(
        join(sealedRoot, 'chat-storage-v2', scopeId),
      );
      expect(store.manifestPath).toBe(
        join(sealedRoot, 'chat-storage-manifests', `${scopeId}.json`),
      );
      expect(
        resolveChatTabsFilePath(PIPELINE_EDITOR_PROJECT_ID, 'pipeline-editor'),
      ).not.toContain('workflow-assistant-chats-v1');
    } finally {
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      resetResolvedCanopyDataDirForTests();
    }
  });
  it('copies Library history into the pinned owner’s sealed read-only archive and keeps the source', async () => {
    const registry = createWorkflowChatRegistry({
      filePath: join(dataDir, 'workflow-registry.cwfenc'),
      sealedStorage: createWorkflowSealedStorage({
        keysFilePath: join(keysDir, 'workflow-vault-keys-v1.bin'),
        encryption,
      }),
    });
    const getRegistry = jest
      .spyOn(workflowRegistry, 'getWorkflowChatRegistry')
      .mockReturnValue(registry);
    setWorkflowAttachmentOwnersForTesting(async (id) =>
      (await registry.getWorkflowChatScope(id))?.owner.kind === 'personal'
        ? 'personal'
        : null,
    );
    const repository = new ChatStateV2Repository({
      resolvePaths: ({
        worktreeId,
      }): { tabs: string; archives: string; journal: string } => ({
        tabs: join(root, 'chats', `${worktreeId}.json`),
        archives: join(root, 'chat-archives', `${worktreeId}.json`),
        journal: join(root, 'chat-journals', `${worktreeId}.jsonl`),
      }),
    });
    const service = new ChatStateService({ repository });
    try {
      const owner: WorkspaceContext = { kind: 'personal' };
      const { scopeId: libraryId } =
        await registry.resolveOrCreateWorkflowChatScope(
          { kind: 'library' },
          owner,
        );
      const attachmentStore = getWorkflowAttachmentStore();
      const attachment = await attachmentStore.importBytes(libraryId, {
        filename: 'archive-notes.txt',
        bytes: Buffer.from('Only the pinned owner can read this.'),
      });
      const orphan = await attachmentStore.importBytes(libraryId, {
        filename: 'unreferenced.txt',
        bytes: Buffer.from('An abandoned draft attachment.'),
      });
      const orphanPath = attachmentStore.blobPath(libraryId, orphan.name);
      const orphanBytes = await readFile(orphanPath);
      // Its metadata is intact, but the content envelope fails authentication.
      orphanBytes[orphanBytes.length - 1] ^= 1;
      await writeFile(orphanPath, orphanBytes);
      const sourcePath = attachmentStore.blobPath(libraryId, attachment.name);
      const library = new ChatStorageV2(root, libraryId);
      await library.migrate(
        scopeSource(
          'library-chat',
          'library history',
          `${dirname(sourcePath)}${sep}.${sep}${basename(sourcePath)}`,
        ),
      );
      const libraryScope = {
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: libraryId,
      };
      await repository.transact(
        libraryScope,
        [
          {
            type: 'tab.metadata_patched',
            tabId: 'library-chat',
            patch: {
              inputDelivery: {
                version: 1,
                epoch: 0,
                rows: [
                  {
                    id: 'held-message',
                    revision: 1,
                    createdAt: 1,
                    state: 'queued',
                    text: 'Unsent Library input',
                    payload: {
                      ...libraryScope,
                      chatId: 'library-chat',
                      userMessageId: 'held-message',
                      text: 'Unsent Library input',
                    },
                    settingsKey: 'settings',
                    attempts: [],
                  },
                ],
              },
            },
          },
          {
            type: 'runtime.patched',
            chatId: 'library-chat',
            runtime: {
              status: 'streaming',
              queuedMessageIds: [],
              queuedMessages: [
                {
                  id: 'held-message',
                  origin: 'desktop',
                  enqueuedAtMs: 1,
                  dispatching: true,
                  request: {
                    ...libraryScope,
                    chatId: 'library-chat',
                    userMessageId: 'held-message',
                    text: 'Unsent Library input',
                  },
                },
              ],
            },
          },
        ],
        { source: 'migration' },
      );

      const originalBlob = await readFile(sourcePath);
      await writeFile(sourcePath, Buffer.from('invalid attachment envelope'));
      const releaseHost = service.holdRuntimeHost({
        ...libraryScope,
        chatId: 'library-chat',
      });
      try {
        await expect(
          service.copyWorkflowLibraryArchive(libraryId),
        ).rejects.toThrow('Restore source requires all active turns to settle');
      } finally {
        releaseHost();
      }
      await expect(
        service.copyWorkflowLibraryArchive(libraryId),
      ).rejects.toThrow('The source workflow attachment is unavailable.');
      const { scopeId: archiveId } =
        await registry.resolveOrCreateLegacyWorkflowArchiveScope(owner);
      const archive = new ChatStorageV2(root, archiveId);
      const destinationPath = attachmentStore.blobPath(
        archiveId,
        attachment.name,
      );
      expect(archiveId).toMatch(/^wf-legacy-/);
      const copied = await repository.getState(
        {
          projectId: PIPELINE_EDITOR_PROJECT_ID,
          worktreeId: archiveId,
        },
        { chatIds: ['library-chat'] },
      );
      expect(copied.tabsFile.tabs).toEqual([]);
      expect(copied.runtimeByChatId).toEqual({});
      expect(
        (await repository.getState(libraryScope)).runtimeByChatId[
          'library-chat'
        ],
      ).toMatchObject({
        status: 'interrupted',
        queuedMessageIds: ['held-message'],
      });
      expect(
        (await library.indexes()).live.runtimeByChatId['library-chat']
          ?.queuedMessages?.[0],
      ).toMatchObject({
        id: 'held-message',
        request: { text: 'Unsent Library input' },
      });
      expect(
        (await library.indexes()).live.runtimeByChatId['library-chat']
          ?.queuedMessages?.[0]?.dispatching,
      ).toBeUndefined();
      expect(copied.archivesFile.archived).toHaveLength(1);
      expect(
        (await archive.indexes()).archive.archived[0]?.tab.inputDelivery,
      ).toBeUndefined();
      expect(
        (await library.indexes()).live.tabs[0]?.inputDelivery?.rows[0]?.text,
      ).toBe('Unsent Library input');
      expect(copied.archivesFile.archived[0]?.tab).toMatchObject({
        id: 'library-chat',
        readOnly: true,
        messages: [{ id: 'm0', attachmentPaths: [destinationPath] }],
      });
      expect(await attachmentStore.read(archiveId, attachment.name)).toBeNull();
      // A source that is not a file is unavailable too, and stays retryable.
      await rm(sourcePath);
      await mkdir(sourcePath);
      await expect(
        service.copyWorkflowLibraryArchive(libraryId),
      ).rejects.toThrow('The source workflow attachment is unavailable.');
      await rm(sourcePath, { recursive: true });
      // So is one the copy may not read.
      await writeFile(sourcePath, originalBlob);
      await chmod(sourcePath, 0o000);
      await expect(
        service.copyWorkflowLibraryArchive(libraryId),
      ).rejects.toThrow('The source workflow attachment is unavailable.');
      await chmod(sourcePath, 0o600);
      await service.copyWorkflowLibraryArchive(libraryId);
      await expect(
        service.copyStorageChats(
          { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: libraryId },
          { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: archiveId },
          { version: 1, activeTabId: '', tabs: [] },
        ),
      ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
      await expect(
        service.command({
          schemaVersion: 1,
          commandId: 'restore-archived-library-chat',
          projectId: PIPELINE_EDITOR_PROJECT_ID,
          worktreeId: archiveId,
          command: {
            type: 'chat.restore_archive',
            archiveEntryId: 'library-chat',
          },
        }),
      ).resolves.toMatchObject({
        outcome: 'rejected',
        reason: 'Archived workflow assistant chats are read-only.',
      });
      expect(await attachmentStore.read(archiveId, attachment.name)).toEqual(
        await attachmentStore.read(libraryId, attachment.name),
      );
      await expectSealed(archive);
      expect(await registry.getWorkflowChatScope(libraryId)).toMatchObject({
        locator: { kind: 'library' },
      });
      expect((await library.indexes()).live.tabs.map((tab) => tab.id)).toEqual([
        'library-chat',
      ]);
      expect(await attachmentStore.read(archiveId, orphan.name)).toBeNull();
      await registry.retireWorkflowChatScope(libraryId);
      let selectedOwner: WorkspaceContext = owner;
      setWorkflowScopeOwnerSourcesForTesting({
        pinnedOwner: (id): Promise<WorkspaceContext | null> =>
          Promise.resolve(id === archiveId ? owner : null),
        selectedOwner: (): Promise<WorkspaceContext> =>
          Promise.resolve(selectedOwner),
      });
      const readAttachment = (
        messageId: string,
      ): ReturnType<ChatStateService['readWorkflowArchiveAttachment']> =>
        service.readWorkflowArchiveAttachment(
          { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: archiveId },
          'library-chat',
          messageId,
          destinationPath,
        );
      await expect(readAttachment('m0')).resolves.toEqual({
        filename: 'archive-notes.txt',
        bytes: Buffer.from('Only the pinned owner can read this.'),
      });
      await expect(readAttachment('unlisted-message')).resolves.toBeNull();
      await expect(
        assertRetainedLibraryAuditAccess(PIPELINE_EDITOR_PROJECT_ID, libraryId),
      ).resolves.toBeUndefined();
      const ordinaryAudit = {
        projectId: 'ordinary-project',
        worktreeId: 'ordinary-task',
      };
      getRegistry.mockReturnValueOnce({
        ...registry,
        getLibraryAuditOwner: (): Promise<WorkspaceContext | null> =>
          Promise.reject(new Error('The sealed registry is unavailable')),
      });
      await expect(
        visibleWorkflowEntries([
          { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: libraryId },
          ordinaryAudit,
        ]),
      ).resolves.toEqual([ordinaryAudit]);
      selectedOwner = {
        kind: 'organization',
        organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
      };
      await expect(readAttachment('m0')).rejects.toBeInstanceOf(
        WorkflowChatScopeAccessError,
      );
      await expect(
        assertRetainedLibraryAuditAccess(PIPELINE_EDITOR_PROJECT_ID, libraryId),
      ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
    } finally {
      setWorkflowScopeOwnerSourcesForTesting(null);
      setWorkflowAttachmentOwnersForTesting(null);
      service.disposeTurnHandoff();
      try {
        await repository.drainAll();
      } finally {
        setChatScopeSealedStorageProvider(null);
      }
    }
  });

  // CAN-6995 (boss ruling, push 12): under the daemon route main builds no
  // chat state service, so core-daemon writes the Library archive
  // (core.chat.scope.workflowArchive) while main keeps its registry and its
  // attachment blobs. The route here stands in for the daemon's answers.
  it('archives a Library through the daemon route: plans, copies the named blobs into the owner’s archive scope, then applies', async () => {
    const registry = createWorkflowChatRegistry({
      filePath: join(dataDir, 'workflow-registry.cwfenc'),
      sealedStorage: createWorkflowSealedStorage({
        keysFilePath: join(keysDir, 'workflow-vault-keys-v1.bin'),
        encryption,
      }),
    });
    // The registry is frozen: its archive scope call is observed on a copy.
    const resolveArchive = jest.fn((archiveOwner: WorkspaceContext) =>
      registry.resolveOrCreateLegacyWorkflowArchiveScope(archiveOwner),
    );
    const observedRegistry = {
      ...registry,
      resolveOrCreateLegacyWorkflowArchiveScope: resolveArchive,
    };
    setWorkflowAttachmentOwnersForTesting(async (id) =>
      (await registry.getWorkflowChatScope(id))?.owner.kind === 'personal'
        ? 'personal'
        : null,
    );
    try {
      const owner: WorkspaceContext = { kind: 'personal' };
      const { scopeId: libraryId } =
        await registry.resolveOrCreateWorkflowChatScope(
          { kind: 'library' },
          owner,
        );
      const attachmentStore = getWorkflowAttachmentStore();
      const attachment = await attachmentStore.importBytes(libraryId, {
        filename: 'archive-notes.txt',
        bytes: Buffer.from('Only the pinned owner can read this.'),
      });
      // Each call mints its own key.
      const anyKey: unknown = expect.any(String);
      const sends: WorkflowArchiveParams[] = [];
      const answers: WorkflowArchiveResult[] = [];
      const route = {
        isDaemon: (): boolean => true,
        send: (
          params: WorkflowArchiveParams,
        ): Promise<WorkflowArchiveResult> => {
          sends.push(params);
          const answer = answers.shift();
          return answer
            ? Promise.resolve(answer)
            : Promise.reject(new Error('No daemon answer was queued.'));
        },
      };

      // ipc/pipeline-editor.ts hands in the same registry, store and errors.
      const deps = {
        route,
        registry: observedRegistry,
        attachments: attachmentStore,
        isSourceUnavailable: (
          error: unknown,
        ): error is WorkflowSourceAttachmentUnavailableError =>
          error instanceof WorkflowSourceAttachmentUnavailableError,
        accessError: (): Error => new WorkflowChatScopeAccessError(),
      };
      // An empty Library writes nothing and creates no archive scope.
      answers.push({ outcome: 'empty' });
      await archiveWorkflowLibraryInDaemon(libraryId, deps);
      expect(sends).toEqual([
        {
          sourceScopeId: libraryId,
          _meta: { idempotencyKey: anyKey },
        },
      ]);
      expect(resolveArchive).not.toHaveBeenCalled();

      // A Library with a chat: plan, the named blob into the archive, apply.
      sends.length = 0;
      answers.push(
        { outcome: 'planned', attachmentNames: [attachment.name] },
        { outcome: 'applied', archivedChatIds: ['library-chat'] },
      );
      await archiveWorkflowLibraryInDaemon(libraryId, deps);
      const { scopeId: archiveId } =
        await registry.resolveOrCreateLegacyWorkflowArchiveScope(owner);
      expect(archiveId).toMatch(/^wf-legacy-/);
      expect(sends).toEqual([
        {
          sourceScopeId: libraryId,
          _meta: { idempotencyKey: anyKey },
        },
        {
          sourceScopeId: libraryId,
          archiveScopeId: archiveId,
          attachmentNames: [attachment.name],
          _meta: { idempotencyKey: anyKey },
        },
      ]);
      expect(await attachmentStore.read(archiveId, attachment.name)).toEqual(
        await attachmentStore.read(libraryId, attachment.name),
      );

      // An unavailable source blob is still named to the daemon, and its
      // failure follows the archive write, so the Library stays registered.
      const second = await attachmentStore.importBytes(libraryId, {
        filename: 'second.txt',
        bytes: Buffer.from('Another note.'),
      });
      await writeFile(
        attachmentStore.blobPath(libraryId, second.name),
        Buffer.from('invalid attachment envelope'),
      );
      sends.length = 0;
      answers.push(
        { outcome: 'planned', attachmentNames: [second.name] },
        { outcome: 'applied', archivedChatIds: ['library-chat'] },
      );
      await expect(
        archiveWorkflowLibraryInDaemon(libraryId, deps),
      ).rejects.toThrow('The source workflow attachment is unavailable.');
      expect(sends).toHaveLength(2);
      expect(sends[1]).toMatchObject({ attachmentNames: [second.name] });

      // Only a Library scope is archived; the daemon is never asked otherwise.
      sends.length = 0;
      await expect(
        archiveWorkflowLibraryInDaemon(archiveId, deps),
      ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
      expect(sends).toEqual([]);
    } finally {
      setWorkflowAttachmentOwnersForTesting(null);
    }
  });

  it('keeps plaintext storage for an ordinary worktree whose id matches', async () => {
    const ordinary = new ChatStorageV2(
      join(dataDir, 'workspaces', 'workspace'),
      scopeId,
    );
    expect(ordinary.sealing.sealed).toBe(false);
    await ordinary.migrate(scopeSource('chat'));
    expect(
      JSON.parse(await readFile(ordinary.manifestPath, 'utf8')),
    ).toMatchObject({ version: 2, scopeId });
    const backend = new ChatStateV2Backend(ordinary);
    await backend.load();
    expect(
      (await backend.state()).tabsFile.tabs.map((tab) => tab.title),
    ).toEqual([SECRET_TITLE]);

    // A workspace folder may carry the workflow root's name; only the data
    // directory's own workflow root is sealed.
    const sameName = new ChatStorageV2(
      join(dataDir, 'workspaces', 'workflow-assistant-chats-v1'),
      scopeId,
    );
    expect(sameName.sealing.sealed).toBe(false);
    await sameName.migrate(scopeSource('chat'));
    expect(
      JSON.parse(await readFile(sameName.manifestPath, 'utf8')),
    ).toMatchObject({ version: 2, scopeId });
    await new ChatStateV2Backend(sameName).load();
  });

  it('starts a scope empty and refuses a legacy file planted in its root', async () => {
    const paths = {
      tabs: join(root, 'chats', `${scopeId}.json`),
      archives: join(root, 'chat-archives', `${scopeId}.json`),
      journal: join(root, 'chat-journals', `${scopeId}.jsonl`),
    };
    const fresh = ChatStorageV2.fromLegacyPaths(paths);
    expect(fresh.sealing.sealed).toBe(true);
    await migrateLegacyChatScope(fresh, paths);
    expect(await fresh.indexes()).toMatchObject({ live: { tabs: [] } });
    await expectSealed(fresh);

    const plantedId = `wf-${randomUUID()}`;
    const planted = {
      tabs: join(root, 'chats', `${plantedId}.json`),
      archives: join(root, 'chat-archives', `${plantedId}.json`),
      journal: join(root, 'chat-journals', `${plantedId}.jsonl`),
    };
    await mkdir(join(root, 'chats'), { recursive: true });
    await writeFile(
      planted.tabs,
      JSON.stringify({
        version: 1,
        activeTabId: 'chat',
        tabs: [
          {
            id: 'chat',
            title: 'planted',
            createdAt: '2026-11-29',
            messages: [message('p0', 'planted', 'user')],
          },
        ],
      }),
    );
    const store = ChatStorageV2.fromLegacyPaths(planted);
    await expect(migrateLegacyChatScope(store, planted)).rejects.toThrow(
      SealedChatScopeLegacyFileError,
    );
    expect(await store.authority()).toBe('v1');
  });

  it('makes a new workflow root durable in the data directory', async () => {
    const synced: string[] = [];
    const sync = directorySync.fsyncDirectory;
    jest
      .spyOn(directorySync, 'fsyncDirectory')
      .mockImplementation(async (directory) => {
        synced.push(directory);
        await sync(directory);
      });
    await new ChatStorageV2(root, scopeId).migrate(scopeSource('chat'));
    expect(synced).toEqual(expect.arrayContaining([root, dataDir]));
  });

  it('retries a scope load once OS secure storage is readable again', async () => {
    const paths = {
      tabs: join(root, 'chats', `${scopeId}.json`),
      archives: join(root, 'chat-archives', `${scopeId}.json`),
      journal: join(root, 'chat-journals', `${scopeId}.jsonl`),
    };
    const store = ChatStorageV2.fromLegacyPaths(paths);
    await store.migrate(scopeSource('chat'));
    // A fresh vault instance reads the key file again.
    installVault();
    secureStorageReadable = false;
    const repository = new ChatStateV2Repository({
      deltaJournalIdleCheckpointMs: 3_600_000,
      resolvePaths: (): typeof paths => paths,
    });
    const scope = {
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: scopeId,
    };
    try {
      await expect(repository.getState(scope)).rejects.toThrow(
        'secure_storage_unavailable',
      );
      secureStorageReadable = true;
      const state = await repository.getState(scope);
      expect(state.tabsFile.tabs.map((tab) => tab.title)).toEqual([
        SECRET_TITLE,
      ]);
    } finally {
      await repository.drainAll();
    }
  });
  it('syncs the workflow root into the data directory again on a retry', async () => {
    const synced: string[] = [];
    const sync = directorySync.fsyncDirectory;
    let failParentSync = true;
    jest
      .spyOn(directorySync, 'fsyncDirectory')
      .mockImplementation(async (directory) => {
        if (directory === dataDir && failParentSync) {
          failParentSync = false;
          throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
        synced.push(directory);
        await sync(directory);
      });
    const store = new ChatStorageV2(root, scopeId);
    await expect(store.migrate(scopeSource('chat'))).rejects.toThrow('EIO');
    await store.migrate(scopeSource('chat'));
    expect(synced).toContain(dataDir);
    expect(await store.authority()).toBe('v2');
  });

  it('refuses a legacy backup planted in a workflow root', async () => {
    const paths = {
      tabs: join(root, 'chats', `${scopeId}.json`),
      archives: join(root, 'chat-archives', `${scopeId}.json`),
      journal: join(root, 'chat-journals', `${scopeId}.jsonl`),
    };
    await mkdir(join(root, 'chat-archives'), { recursive: true });
    await writeFile(
      `${paths.archives}.bak`,
      JSON.stringify({ version: 1, archived: [] }),
    );
    const store = ChatStorageV2.fromLegacyPaths(paths);
    await expect(migrateLegacyChatScope(store, paths)).rejects.toThrow(
      SealedChatScopeLegacyFileError,
    );
    expect(await readFile(`${paths.archives}.bak`, 'utf8')).toContain(
      'archived',
    );
  });

  it('refuses a truncated metadata journal instead of reading it as cleared', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const journal = join(store.directory, 'metadata-journal.jsonl');
    const cleared = await readFile(journal);
    expect(isWorkflowSealedEnvelope(cleared)).toBe(true);
    await truncate(journal, 0);
    await expect(
      new ChatStateV2Backend(new ChatStorageV2(root, scopeId)).load(),
    ).rejects.toThrow('Workflow sealed storage failed: envelope_invalid');
  });
  it('refuses a workflow scope while they are not admitted, creating nothing', async () => {
    const previousDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = dataDir;
    resetResolvedCanopyDataDirForTests();
    setWorkflowAssistantChatScopesAdmittedForTesting(false);
    const repository = new ChatStateV2Repository({
      deltaJournalIdleCheckpointMs: 3_600_000,
    });
    let refused = false;
    try {
      expect(() =>
        resolveChatTabsFilePath(PIPELINE_EDITOR_PROJECT_ID, scopeId),
      ).toThrow(WorkflowAssistantChatScopeUnavailableError);
      // A load that is let through may never settle; never wait on it.
      const outcome = await Promise.race([
        repository
          .getState({
            projectId: PIPELINE_EDITOR_PROJECT_ID,
            worktreeId: scopeId,
          })
          .then(
            (): string => 'loaded',
            (error: unknown): unknown => error,
          ),
        new Promise<string>((resolve) => {
          setTimeout(() => resolve('still loading'), 2_000);
        }),
      ]);
      refused = outcome instanceof WorkflowAssistantChatScopeUnavailableError;
      expect(refused).toBe(true);
      await expect(readdir(root)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      setWorkflowAssistantChatScopesAdmittedForTesting(true);
      if (refused) await repository.drainAll();
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      resetResolvedCanopyDataDirForTests();
    }
  });
  it('fails closed where no sealed storage is registered, as in a worker', async () => {
    setChatScopeSealedStorageForTesting(null);
    await expect(
      new ChatStorageV2(root, scopeId).migrate(scopeSource('chat')),
    ).rejects.toThrow('Workflow assistant chat storage is not available here');
    const plain = new ChatStorageV2(join(dataDir, 'workspaces', 'ws'), 'scope');
    await plain.migrate(scopeSource('chat'));
    expect(await plain.authority()).toBe('v2');
  });
  /** A format 4 scope whose journal holds two renames, not yet checkpointed. */
  async function journaledScope(id = scopeId): Promise<ChatStorageV2> {
    const store = new ChatStorageV2(root, id);
    await store.migrate(scopeSource('chat'), undefined, { retainLegacy: true });
    const backend = new ChatStateV2Backend(store, {
      deltaJournal: {},
      enableFormat4: true,
    });
    await backend.load();
    expect(await backend.promoteToDeltaJournal()).toBe(true);
    expect(await backend.promoteToFormat4()).toBe(true);
    await renameChat(backend, 'chat', `rename-${id}`);
    // Metadata records stay in the journal until a checkpoint; a committed
    // row change would checkpoint at once.
    await backend.transact(
      () => [
        {
          type: 'tab.metadata_patched',
          tabId: 'chat',
          patch: { title: SECRET_MESSAGE },
        },
      ],
      { source: 'automation', mutationId: `title-${id}`, chatIds: ['chat'] },
    );
    backend.releaseJournal();
    return store;
  }

  async function reload(id = scopeId): Promise<ChatStateV2Backend> {
    const backend = new ChatStateV2Backend(new ChatStorageV2(root, id), {
      deltaJournal: {},
      enableFormat4: true,
    });
    await backend.load();
    return backend;
  }

  async function titles(backend: ChatStateV2Backend): Promise<string[]> {
    return (await backend.state()).tabsFile.tabs.map((tab) => tab.title);
  }

  it('seals every delta journal frame and replays them after a restart', async () => {
    const store = await journaledScope();
    const journal = await readFile(
      join(store.directory, DELTA_JOURNAL_V2_FILE_NAME),
    );
    const scan = await scanDeltaJournalFrames(journal);
    // The segment header and the two renames, each sealed.
    expect(scan.frames).toHaveLength(3);
    expect(scan.tornTail).toBeUndefined();
    for (const frame of scan.frames)
      expect(isWorkflowSealedEnvelope(frame.payload)).toBe(true);
    for (const secret of [SECRET_MESSAGE, SECRET_RENAME, scopeId, '"commit"'])
      expect(journal.includes(secret)).toBe(false);

    const restored = await reload();
    expect(await titles(restored)).toEqual([SECRET_MESSAGE]);
    restored.releaseJournal();
  });

  it('drops a torn sealed journal tail and keeps the records before it', async () => {
    const store = await journaledScope();
    const path = join(store.directory, DELTA_JOURNAL_V2_FILE_NAME);
    const frames = (await scanDeltaJournalFrames(await readFile(path))).frames;
    expect(frames).toHaveLength(3);
    // Cut the last record short, as an append interrupted before its sync.
    await truncate(path, frames[2].end - 7);
    const restored = await reload();
    expect(await titles(restored)).toEqual([SECRET_RENAME]);
    restored.releaseJournal();
  });

  it('refuses a sealed frame altered with a valid checksum, or moved to another scope', async () => {
    const store = await journaledScope();
    const path = join(store.directory, DELTA_JOURNAL_V2_FILE_NAME);
    const journal = await readFile(path);
    const frames = (await scanDeltaJournalFrames(journal)).frames;
    const target = frames[frames.length - 1];
    // Flip a ciphertext byte and rewrite the frame checksum to match, so
    // only the envelope's authentication can catch it.
    const altered = Buffer.from(journal);
    const at = target.offset + FRAME_HEADER_BYTES + 20;
    altered[at] = altered[at] ^ 0xff;
    createHash('sha256')
      .update(altered.subarray(target.offset + FRAME_HEADER_BYTES, target.end))
      .digest()
      .copy(altered, target.offset + 8);
    await writeFile(path, altered);
    await expect(reload()).rejects.toThrow(
      'Workflow sealed storage failed: authentication_failed',
    );

    const otherId = `wf-${randomUUID()}`;
    const other = await journaledScope(otherId);
    await copyFile(
      join(other.directory, DELTA_JOURNAL_V2_FILE_NAME),
      join(store.directory, DELTA_JOURNAL_V2_FILE_NAME),
    );
    await expect(reload()).rejects.toThrow(
      'Workflow sealed storage failed: authentication_failed',
    );
  });

  /** Every row of a sealed log: an envelope's base64 per line, no plaintext. */
  async function expectSealedLog(path: string): Promise<number> {
    const bytes = await readFile(path);
    expect(bytes.includes(SECRET_ROW)).toBe(false);
    expect(bytes.includes('"blocks"')).toBe(false);
    const text = bytes.toString('latin1');
    expect(text.endsWith('\n')).toBe(true);
    const rows = text.slice(0, -1).split('\n');
    for (const row of rows) {
      expect(row).toMatch(/^[A-Za-z0-9+/]+=*$/);
      expect(isWorkflowSealedEnvelope(Buffer.from(row, 'base64'))).toBe(true);
    }
    return rows.length;
  }

  /** Captures each row file chat storage writes, as written, before any cleanup. */
  function captureRowFiles(): Map<string, Buffer> {
    const written = new Map<string, Buffer>();
    const write = cooperativeJson.writeJsonValuesCooperatively;
    jest
      .spyOn(cooperativeJson, 'writeJsonValuesCooperatively')
      .mockImplementation(async (path, values, options) => {
        const bytes = await write(path, values, options);
        written.set(path, await readFile(path));
        return bytes;
      });
    return written;
  }

  /**
   * Files that hold committed rows: logs, staged appends and rewrites,
   * transaction payloads and checkpoint staging. The active sidecar and the
   * indexes beside a log are sealed by phase 01d3b.
   */
  function isRowFile(path: string): boolean {
    return (
      path.endsWith('.jsonl') ||
      path.endsWith('.append.tmp') ||
      path.endsWith('.rewrite.tmp')
    );
  }

  async function* leftovers(directory: string): AsyncGenerator<string> {
    for await (const path of files(directory))
      if (isRowFile(path) && !path.endsWith(`${sep}chat.jsonl`)) yield path;
  }

  async function appendRows(
    backend: ChatStateV2Backend,
    mutationId: string,
    rows: readonly PersistedChatMessage[],
  ): Promise<void> {
    await backend.transact(
      () =>
        rows.map((row) => ({
          type: 'message.upserted' as const,
          chatId: 'chat',
          message: row,
        })),
      { source: 'automation', mutationId, chatIds: ['chat'] },
    );
  }

  const rows = [
    message('u1', `${SECRET_ROW} question`, 'user'),
    message('a1', `${SECRET_ROW} answer`),
  ];

  it('seals committed transcript rows and their transaction payloads', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const written = captureRowFiles();
    const backend = new ChatStateV2Backend(store);
    await backend.load();
    await appendRows(backend, 'rows-1', rows);

    const log = join(store.directory, 'transcripts', 'chat.jsonl');
    expect(await expectSealedLog(log)).toBe(3);
    const payloads = Array.from(written.keys()).filter((path) =>
      path.includes(`${sep}pending-transcripts${sep}`),
    );
    expect(payloads.length).toBeGreaterThan(0);
    for (const [path, bytes] of Array.from(written)) {
      if (isRowFile(path)) {
        expect(bytes.includes(SECRET_ROW)).toBe(false);
        expect(bytes.includes('"blocks"')).toBe(false);
      }
    }
    for await (const path of leftovers(store.directory))
      expect((await readFile(path)).includes(SECRET_ROW)).toBe(false);

    const restored = new ChatStateV2Backend(new ChatStorageV2(root, scopeId));
    await restored.load();
    expect((await restored.page('chat')).messages).toEqual([
      message('m0', 'hello', 'user'),
      ...rows,
    ]);
    // A by-id read follows the row's locator to its sealed line.
    expect(await restored.hasMessage('chat', 'a1')).toBe(true);
    expect(await restored.hasMessage('chat', 'missing')).toBe(false);
    // A page before an ordinal starts at that row's sparse offset.
    expect((await restored.page('chat', 2)).messages).toEqual([
      message('m0', 'hello', 'user'),
      rows[0],
    ]);
    // The captured search preview reassembles rows from raw chunks.
    const preview = await restored.captureTranscriptPreview('chat');
    const previewed: PersistedChatMessage[] = [];
    try {
      for await (const row of preview.messages()) previewed.push(row);
    } finally {
      await preview.close();
    }
    expect(previewed).toEqual([message('m0', 'hello', 'user'), ...rows]);
    // Chat learning's thread reads raw descriptors and can't open the vault.
    await expect(
      restored.captureCommittedTranscriptPreview('chat'),
    ).rejects.toThrow('Chat learning requires a bounded committed transcript');
  });

  it('seals format 4 committed rows through a checkpoint and reads them back', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'), undefined, { retainLegacy: true });
    const written = captureRowFiles();
    const backend = new ChatStateV2Backend(store, {
      deltaJournal: {},
      enableFormat4: true,
    });
    await backend.load();
    expect(await backend.promoteToDeltaJournal()).toBe(true);
    expect(await backend.promoteToFormat4()).toBe(true);
    await appendRows(backend, 'rows-4', rows);
    await backend.checkpointPendingJournal();
    await backend.flush();
    backend.releaseJournal();
    expect(await store.format()).toBe('v4');

    expect(
      await expectSealedLog(join(store.directory, 'transcripts', 'chat.jsonl')),
    ).toBe(3);
    for (const [path, bytes] of Array.from(written))
      if (isRowFile(path)) expect(bytes.includes(SECRET_ROW)).toBe(false);
    for await (const path of leftovers(store.directory))
      expect((await readFile(path)).includes(SECRET_ROW)).toBe(false);

    const restored = await reload();
    expect((await restored.page('chat')).messages).toEqual([
      message('m0', 'hello', 'user'),
      ...rows,
    ]);
    expect(await restored.hasMessage('chat', 'u1')).toBe(true);
    restored.releaseJournal();
  });

  /** A sealed scope's log for a chat of its own, read and written directly. */
  async function directLog(
    onAppendBoundary?: (boundary: string) => Promise<void>,
  ): Promise<{ log: ChatTranscriptLog; root: string; path: string }> {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const transcripts = join(store.directory, 'transcripts');
    const log = new ChatTranscriptLog(transcripts, onAppendBoundary);
    expect(log.sealing).toEqual({ scopeId, sealed: true });
    await log.initialize('direct');
    return { log, root: transcripts, path: join(transcripts, 'direct.jsonl') };
  }

  const direct = [
    message('d1', `${SECRET_ROW} one`, 'user'),
    message('d2', `${SECRET_ROW} two`),
    message('d3', `${SECRET_ROW} three`, 'user'),
  ];

  async function readBack(
    transcripts: string,
    chatId = 'direct',
  ): Promise<PersistedChatMessage[]> {
    const read: PersistedChatMessage[] = [];
    for await (const row of new ChatTranscriptLog(transcripts).iterate(chatId))
      read.push(row);
    return read;
  }

  it('completes a sealed staged append interrupted before the log grew', async () => {
    let crash = false;
    const {
      log,
      root: transcripts,
      path,
    } = await directLog(async (boundary) => {
      await Promise.resolve();
      if (crash && boundary === 'prepared') throw new Error('crash');
    });
    await log.append('direct', direct.slice(0, 1));
    crash = true;
    await expect(log.append('direct', direct.slice(1))).rejects.toThrow(
      'crash',
    );
    crash = false;
    const staged = (await readdir(transcripts)).filter((name) =>
      name.endsWith('.append.tmp'),
    );
    expect(staged).toHaveLength(1);
    expect(await expectSealedLog(join(transcripts, staged[0] ?? ''))).toBe(2);
    expect(await expectSealedLog(path)).toBe(1);

    expect(await readBack(transcripts)).toEqual(direct);
    expect(await expectSealedLog(path)).toBe(3);
    const reopened = new ChatTranscriptLog(transcripts);
    expect(await reopened.committedMessage('direct', 'd3')).toEqual(direct[2]);
    expect(
      (await readdir(transcripts)).some((name) => name.endsWith('.tmp')),
    ).toBe(false);
  });

  it('completes a torn sealed append from its staged rows', async () => {
    let crash = false;
    const {
      log,
      root: transcripts,
      path,
    } = await directLog(async (boundary) => {
      await Promise.resolve();
      if (crash && boundary === 'appended') throw new Error('crash');
    });
    await log.append('direct', direct.slice(0, 1));
    const before = (await readFile(path)).byteLength;
    crash = true;
    await expect(log.append('direct', direct.slice(1))).rejects.toThrow(
      'crash',
    );
    crash = false;
    // Cut the second appended row short, as a crash during the copy.
    const after = (await readFile(path)).byteLength;
    await truncate(path, before + Math.floor((after - before) * 0.75));
    expect(await readBack(transcripts)).toEqual(direct);
    expect(await expectSealedLog(path)).toBe(3);
  });

  it('recovers a sealed exact-revision append from its staged rows', async () => {
    let crash = false;
    const {
      log,
      root: transcripts,
      path,
    } = await directLog(async (boundary) => {
      await Promise.resolve();
      if (crash && boundary === 'appended') throw new Error('crash');
    });
    await log.append('direct', direct.slice(0, 1));
    const revision = (await log.descriptor('direct')).transcriptRevision;
    crash = true;
    await expect(
      log.tryAppendPatch('direct', direct, 0, revision, 'format4'),
    ).rejects.toThrow('crash');
    crash = false;
    // The log holds every row; its index still ends before the append.
    expect(await expectSealedLog(path)).toBe(3);
    const reopened = new ChatTranscriptLog(transcripts);
    const descriptor = await reopened.descriptor('direct');
    expect(descriptor.committedMessageCount).toBe(3);
    expect(descriptor.committedByteLength).toBe(
      (await readFile(path)).byteLength,
    );
    expect(await reopened.committedMessage('direct', 'd2')).toEqual(direct[1]);
    expect(await readBack(transcripts)).toEqual(direct);
  });

  it('publishes a rebuilt index before clearing an append whose locator is torn', async () => {
    const { log, root: transcripts, path } = await directLog();
    await log.append('direct', direct.slice(0, 1));
    const revision = (await log.descriptor('direct')).transcriptRevision;
    // Crash after the appended rows' locators are written, before the index
    // that covers them is published and the append intent is cleared.
    const locators = join(transcripts, 'message-index', 'direct');
    const sync = directorySync.fsyncDirectory;
    const crash = jest
      .spyOn(directorySync, 'fsyncDirectory')
      .mockImplementation(async (directory) => {
        if (directory === locators) throw new Error('crash');
        await sync(directory);
      });
    await expect(
      log.tryAppendPatch('direct', direct, 0, revision, 'format4'),
    ).rejects.toThrow('crash');
    crash.mockRestore();
    expect(await expectSealedLog(path)).toBe(3);
    expect(await readdir(locators)).toHaveLength(3);
    const sealing = { scopeId, sealed: true };
    const indexPath = join(transcripts, 'direct.index.json');
    const indexed = async (): Promise<unknown> =>
      JSON.parse(
        await readChatScopeDerivedRecordText(
          chatTranscriptIndexRecord(sealing, 'direct', 'index.json'),
          indexPath,
        ),
      );
    expect(await indexed()).toMatchObject({ committedMessageCount: 1 });
    // One appended row's locator is torn, so it no longer authenticates.
    const name = `${createHash('sha256').update('d3').digest('hex')}.json`;
    const torn = await readFile(join(locators, name));
    await writeFile(join(locators, name), torn.subarray(0, 20));

    const reopened = new ChatTranscriptLog(transcripts);
    expect((await reopened.descriptor('direct')).committedMessageCount).toBe(3);
    // The index covering every row is published, and the intent cleared.
    expect(await indexed()).toMatchObject({
      committedMessageCount: 3,
      committedByteLength: (await readFile(path)).byteLength,
    });
    await expect(
      readFile(join(transcripts, 'direct.active.json')),
    ).rejects.toThrow('ENOENT');
    for (const row of direct)
      expect(await reopened.committedMessage('direct', row.id)).toEqual(row);
    const again = new ChatTranscriptLog(transcripts);
    expect((await again.page('direct')).messages).toEqual(direct);
    expect(await again.committedMessage('direct', 'd3')).toEqual(direct[2]);
    expect(await readBack(transcripts)).toEqual(direct);
  });

  it('reads a sealed index at the maintenance limit for artifact cleanup', async () => {
    const { log, root: transcripts } = await directLog();
    await log.append('direct', direct);
    const record = chatTranscriptIndexRecord(
      { scopeId, sealed: true },
      'direct',
      'index.json',
    );
    const indexPath = join(transcripts, 'direct.index.json');
    const saved: unknown = JSON.parse(
      await readChatScopeDerivedRecordText(record, indexPath),
    );
    if (typeof saved !== 'object' || saved === null) throw new Error('index');
    const candidate: Record<string, unknown> = Object.fromEntries(
      Object.entries(saved).filter(([key]) => key !== 'checksum'),
    );
    // An index whose JSON is exactly `size` bytes, with a valid checksum.
    const writeIndexOf = async (size: number): Promise<number> => {
      const unpadded = JSON.stringify({
        ...candidate,
        padding: '',
        checksum: '0'.repeat(64),
      });
      const padded = {
        ...candidate,
        padding: 'x'.repeat(size - unpadded.length),
      };
      const text = JSON.stringify({
        ...padded,
        checksum: createHash('sha256')
          .update(JSON.stringify(padded))
          .digest('hex'),
      });
      expect(Buffer.byteLength(text)).toBe(size);
      const stored = await encodeChatScopeRecordText(record, text);
      await writeFile(`${indexPath}.next`, stored);
      await rename(`${indexPath}.next`, indexPath);
      return stored.byteLength;
    };
    const limit = 1024 * 1024;
    // The sealed file is the envelope's overhead longer than the JSON.
    expect(await writeIndexOf(limit)).toBe(limit + 33);
    const slice = await new ChatTranscriptLog(
      transcripts,
    ).artifactReferenceSlice('direct', 0, limit);
    expect(slice.complete).toBe(true);
    await writeIndexOf(limit + 1);
    await expect(
      new ChatTranscriptLog(transcripts).artifactReferenceSlice(
        'direct',
        0,
        limit,
      ),
    ).rejects.toThrow('Artifact maintenance index exceeds size limit');
  });

  it('seals full and shared-prefix replacements', async () => {
    const { log, root: transcripts, path } = await directLog();
    // No trusted baseline yet: the whole log is written.
    await log.replace('direct', direct.slice(0, 2), 1);
    expect(await expectSealedLog(path)).toBe(2);
    expect(await readBack(transcripts)).toEqual(direct.slice(0, 2));
    // A shared prefix keeps its sealed lines and appends the suffix.
    const prefix = (await readFile(path)).subarray(
      0,
      (await readFile(path)).indexOf(10) + 1,
    );
    await log.replace('direct', direct, 2);
    expect(await expectSealedLog(path)).toBe(3);
    expect((await readFile(path)).subarray(0, prefix.length)).toEqual(prefix);
    expect(await readBack(transcripts)).toEqual(direct);
    // A changed row rewrites the suffix from it.
    const changed = message('d2', `${SECRET_ROW} changed`);
    await log.replace('direct', [direct[0] ?? changed, changed], 3);
    expect(await expectSealedLog(path)).toBe(2);
    // The rewrite's index, turn index and locators are sealed (01d3b),
    // checked before a read could rebuild an unreadable locator.
    await expectSealedRecord(join(transcripts, 'direct.index.json'));
    await expectSealedRecord(join(transcripts, 'direct.turns.json'));
    const locators = await locatorFiles(transcripts, 'direct');
    expect(locators).toHaveLength(2);
    for (const locator of locators) await expectSealedRecord(locator);
    expect(await readBack(transcripts)).toEqual([direct[0], changed]);
    expect(
      await new ChatTranscriptLog(transcripts).committedMessage('direct', 'd2'),
    ).toEqual(changed);
    expect(
      (await readdir(transcripts)).some((name) => name.endsWith('.tmp')),
    ).toBe(false);
  });

  it('refuses a sealed row moved to another offset or another scope', async () => {
    const { log, root: transcripts, path } = await directLog();
    await log.append('direct', direct);
    const lines = (await readFile(path, 'latin1')).slice(0, -1).split('\n');
    // Same rows, other offsets: each line still decodes but no longer
    // authenticates where it now lies.
    await writeFile(
      path,
      `${[lines[1], lines[0], lines[2]].join('\n')}\n`,
      'latin1',
    );
    await rm(join(transcripts, 'direct.index.json'), { force: true });
    await expect(readBack(transcripts)).rejects.toThrow(
      'Workflow sealed storage failed: authentication_failed',
    );

    const otherId = `wf-${randomUUID()}`;
    const other = new ChatStorageV2(root, otherId);
    await other.migrate(scopeSource('chat'));
    const otherTranscripts = join(other.directory, 'transcripts');
    await copyFile(
      join(store(scopeId), 'chat.jsonl'),
      join(otherTranscripts, 'chat.jsonl'),
    );
    await rm(join(otherTranscripts, 'chat.index.json'), { force: true });
    await expect(readBack(otherTranscripts, 'chat')).rejects.toThrow(
      'Workflow sealed storage failed: authentication_failed',
    );
  });

  function store(id: string): string {
    return join(root, 'chat-storage-v2', id, 'transcripts');
  }

  // Phase 01d3b: the active sidecar, the sparse and turn indexes and the
  // message locators beside a sealed scope's primary logs.
  const SECRET_ID = 'org-secret-message-id';
  const turn = [
    message(`${SECRET_ID}-prompt`, `${SECRET_ROW} prompt`, 'user'),
    message(`${SECRET_ID}-reply`, `${SECRET_ROW} reply`),
  ];
  const plaintextMarkers = [
    SECRET_ROW,
    SECRET_ID,
    '"version"',
    '"transcriptRevision"',
    '"messageId"',
    '"lastAssistantPreview"',
  ];

  /**
   * Replaces a sidecar's bytes as any writer does, through a new file renamed
   * over it. Its stat identity then always changes, as the transcript log's
   * snapshot caches expect of a changed file; an in-place write of the same
   * size can keep it on file systems whose timestamps are coarser than the
   * test (Linux CI), and the cached, authenticated sidecar is read instead.
   */
  async function tamperSidecar(path: string, text: string): Promise<void> {
    await writeFile(`${path}.tamper`, text, 'latin1');
    await rename(`${path}.tamper`, path);
  }

  /** A sealed sidecar: every line, header included, an envelope's base64. */
  async function expectSealedSidecar(path: string): Promise<string[]> {
    const bytes = await readFile(path);
    for (const marker of plaintextMarkers)
      expect(bytes.includes(marker)).toBe(false);
    const text = bytes.toString('latin1');
    expect(text.endsWith('\n')).toBe(true);
    const lines = text.slice(0, -1).split('\n');
    for (const line of lines) {
      expect(line).toMatch(/^[A-Za-z0-9+/]+=*$/);
      expect(isWorkflowSealedEnvelope(Buffer.from(line, 'base64'))).toBe(true);
    }
    return lines;
  }

  /** A sealed index, turn index or locator: one envelope, no plaintext. */
  async function expectSealedRecord(path: string): Promise<void> {
    const bytes = await readFile(path);
    expect(isWorkflowSealedEnvelope(bytes)).toBe(true);
    for (const marker of plaintextMarkers)
      expect(bytes.includes(marker)).toBe(false);
  }

  async function locatorFiles(
    transcripts: string,
    chatId: string,
  ): Promise<string[]> {
    const directory = join(transcripts, 'message-index', chatId);
    return (await readdir(directory)).map((name) => join(directory, name));
  }

  async function streamTurn(backend: ChatStateV2Backend): Promise<void> {
    await backend.transact(
      () => [
        {
          type: 'runtime.patched',
          chatId: 'chat',
          runtime: {
            status: 'streaming',
            queuedMessageIds: [],
            activeTurn: { userMessageId: turn[0].id, startedAt: 5 },
          },
        },
        ...turn.map((row) => ({
          type: 'message.upserted' as const,
          chatId: 'chat',
          message: row,
        })),
      ],
      { source: 'automation', mutationId: 'stream', chatIds: ['chat'] },
    );
  }

  async function finalizeTurn(backend: ChatStateV2Backend): Promise<void> {
    await backend.transact(
      () => [
        {
          type: 'runtime.patched',
          chatId: 'chat',
          runtime: { status: 'idle', queuedMessageIds: [] },
        },
      ],
      { source: 'automation', mutationId: 'finalize', chatIds: ['chat'] },
    );
  }

  it('seals an active turn sidecar line by line and reads it back', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const backend = new ChatStateV2Backend(store);
    await backend.load();
    await streamTurn(backend);

    const transcripts = join(store.directory, 'transcripts');
    const sidecar = join(transcripts, 'chat.active.json');
    // The header and the open reply; the prompt is committed.
    expect(await expectSealedSidecar(sidecar)).toHaveLength(2);

    const restored = new ChatStateV2Backend(new ChatStorageV2(root, scopeId));
    await restored.load();
    expect((await restored.page('chat')).messages).toEqual([
      message('m0', 'hello', 'user'),
      ...turn,
    ]);
    // The captured search preview opens the header and each open row.
    const preview = await restored.captureTranscriptPreview('chat');
    const previewed: PersistedChatMessage[] = [];
    try {
      for await (const row of preview.messages()) previewed.push(row);
    } finally {
      await preview.close();
    }
    expect(previewed).toEqual([message('m0', 'hello', 'user'), ...turn]);
    // Artifact maintenance resumes at stored line offsets, one line a call.
    const log = new ChatTranscriptLog(transcripts);
    let offset = 0;
    let steps = 0;
    for (;;) {
      const slice = await log.artifactActiveReferenceSlice('chat', offset, 1);
      steps += 1;
      offset = slice.nextOffset;
      if (slice.complete) break;
    }
    expect(steps).toBe(2);
    expect(offset).toBe((await readFile(sidecar)).byteLength);

    // Each line is bound to its offset: open rows swapped in place, so every
    // line still decodes, no longer authenticate.
    const second = message(`${SECRET_ID}-second`, `${SECRET_ROW} second`);
    await restored.transact(
      () => [{ type: 'message.upserted', chatId: 'chat', message: second }],
      { source: 'automation', mutationId: 'second', chatIds: ['chat'] },
    );
    const lines = await expectSealedSidecar(sidecar);
    expect(lines).toHaveLength(3);
    await tamperSidecar(
      sidecar,
      `${[lines[0], lines[2], lines[1]].join('\n')}\n`,
    );
    await expect(
      new ChatTranscriptLog(transcripts).activeMessages('chat'),
    ).rejects.toThrow('Workflow sealed storage failed: authentication_failed');
  });

  it('binds each sealed sidecar row to its snapshot', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const backend = new ChatStateV2Backend(store);
    await backend.load();
    await streamTurn(backend);
    const transcripts = join(store.directory, 'transcripts');
    const sidecar = join(transcripts, 'chat.active.json');
    const earlier = await expectSealedSidecar(sidecar);
    expect(earlier).toHaveLength(2);
    const rowOffset = Buffer.byteLength(`${earlier[0] ?? ''}\n`);
    const log = new ChatTranscriptLog(transcripts);
    const started = await log.artifactActiveReferenceSlice('chat', 0, 1);
    expect(started.nextOffset).toBe(rowOffset);

    // An equal-length update: the new snapshot's reply line has the same
    // length at the same offset as the earlier one.
    const reply = turn[1];
    const updated = message(reply.id, `${SECRET_ROW} rerun`);
    await backend.transact(
      () => [{ type: 'message.upserted', chatId: 'chat', message: updated }],
      { source: 'automation', mutationId: 'update', chatIds: ['chat'] },
    );
    const later = await expectSealedSidecar(sidecar);
    expect(later).toHaveLength(2);
    expect(later[0]?.length).toBe(earlier[0]?.length);
    expect(later[1]?.length).toBe(earlier[1]?.length);
    expect(later[1]).not.toBe(earlier[1]);
    expect(
      (await new ChatTranscriptLog(transcripts).activeMessages('chat')).map(
        (row) => row.blocks,
      ),
    ).toEqual([updated.blocks]);
    // A scan resumed across the rewrite sees a new identity and restarts.
    const resumed = await log.artifactActiveReferenceSlice(
      'chat',
      rowOffset,
      1,
    );
    expect(resumed.identity).not.toBe(started.identity);

    // The earlier snapshot's row spliced under the current header, at the
    // offset it was sealed at, is refused rather than read as stale content.
    await tamperSidecar(sidecar, `${later[0]}\n${earlier[1]}\n`);
    await expect(
      new ChatTranscriptLog(transcripts).activeMessages('chat'),
    ).rejects.toThrow('Workflow sealed storage failed: authentication_failed');
    await expect(
      new ChatTranscriptLog(transcripts).artifactActiveReferenceSlice(
        'chat',
        rowOffset,
        1,
      ),
    ).rejects.toThrow('Workflow sealed storage failed: authentication_failed');
    const restored = new ChatStateV2Backend(new ChatStorageV2(root, scopeId));
    await expect(
      restored.load().then(() => restored.page('chat')),
    ).rejects.toThrow('Workflow sealed storage failed: authentication_failed');
  });

  /** A sealed sidecar of two open rows, after the header. */
  async function twoRowSidecar(): Promise<{
    transcripts: string;
    sidecar: string;
    lines: string[];
  }> {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const backend = new ChatStateV2Backend(store);
    await backend.load();
    await streamTurn(backend);
    const second = message(`${SECRET_ID}-second`, `${SECRET_ROW} second`);
    await backend.transact(
      () => [{ type: 'message.upserted', chatId: 'chat', message: second }],
      { source: 'automation', mutationId: 'second', chatIds: ['chat'] },
    );
    const transcripts = join(store.directory, 'transcripts');
    const sidecar = join(transcripts, 'chat.active.json');
    const lines = await expectSealedSidecar(sidecar);
    expect(lines).toHaveLength(3);
    expect(
      await new ChatTranscriptLog(transcripts).activeMessages('chat'),
    ).toEqual([turn[1], second]);
    return { transcripts, sidecar, lines };
  }

  const RECORDS_DIFFER =
    'Sealed active transcript sidecar records differ from its header';

  async function expectRecordsRefused(
    transcripts: string,
    resumeAt: number,
  ): Promise<void> {
    await expect(
      new ChatTranscriptLog(transcripts).activeMessages('chat'),
    ).rejects.toThrow(RECORDS_DIFFER);
    const restored = new ChatStateV2Backend(new ChatStorageV2(root, scopeId));
    await expect(
      restored.load().then(() => restored.page('chat')),
    ).rejects.toThrow(RECORDS_DIFFER);
    // A maintenance scan resumed at the first record line.
    await expect(
      new ChatTranscriptLog(transcripts).artifactActiveReferenceSlice(
        'chat',
        resumeAt,
        1024 * 1024,
      ),
    ).rejects.toThrow(RECORDS_DIFFER);
  }

  it('refuses a sealed sidecar record blanked out with newlines', async () => {
    const { transcripts, sidecar, lines } = await twoRowSidecar();
    // The first record's bytes become newlines; the second keeps its offset
    // and still authenticates.
    await tamperSidecar(
      sidecar,
      `${lines[0]}\n${'\n'.repeat(lines[1]?.length ?? 0)}\n${lines[2]}\n`,
    );
    await expectRecordsRefused(
      transcripts,
      Buffer.byteLength(`${lines[0] ?? ''}\n`),
    );
  });

  it('refuses a sealed sidecar with its last record truncated off', async () => {
    const { transcripts, sidecar, lines } = await twoRowSidecar();
    await tamperSidecar(sidecar, `${lines[0]}\n${lines[1]}\n`);
    await expectRecordsRefused(
      transcripts,
      Buffer.byteLength(`${lines[0] ?? ''}\n`),
    );
  });

  it('seals a format 4 active sidecar a checkpoint writes', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'), undefined, { retainLegacy: true });
    const backend = new ChatStateV2Backend(store, {
      deltaJournal: {},
      enableFormat4: true,
    });
    await backend.load();
    expect(await backend.promoteToDeltaJournal()).toBe(true);
    expect(await backend.promoteToFormat4()).toBe(true);
    await streamTurn(backend);
    await backend.checkpointPendingJournal();
    await backend.flush();
    backend.releaseJournal();

    const transcripts = join(store.directory, 'transcripts');
    expect(
      (await expectSealedSidecar(join(transcripts, 'chat.active.json'))).length,
    ).toBeGreaterThan(1);
    const restored = await reload();
    expect((await restored.page('chat')).messages).toEqual([
      message('m0', 'hello', 'user'),
      ...turn,
    ]);
    await finalizeTurn(restored);
    await restored.checkpointPendingJournal();
    await restored.flush();
    restored.releaseJournal();
    await expectSealedRecord(join(transcripts, 'chat.index.json'));
    for (const path of await locatorFiles(transcripts, 'chat'))
      await expectSealedRecord(path);
    const reopened = await reload();
    expect(await reopened.hasMessage('chat', turn[1].id)).toBe(true);
    reopened.releaseJournal();
  });

  it('seals the indexes and locators of a finalized turn', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const backend = new ChatStateV2Backend(store);
    await backend.load();
    await streamTurn(backend);
    await finalizeTurn(backend);
    // A turns view builds the turn index.
    await backend.page('chat', undefined, undefined, { view: 'turns' });

    const transcripts = join(store.directory, 'transcripts');
    await expect(
      readFile(join(transcripts, 'chat.active.json')),
    ).rejects.toThrow('ENOENT');
    expect(await expectSealedLog(join(transcripts, 'chat.jsonl'))).toBe(3);
    await expectSealedRecord(join(transcripts, 'chat.index.json'));
    await expectSealedRecord(join(transcripts, 'chat.turns.json'));
    const locators = await locatorFiles(transcripts, 'chat');
    expect(locators).toHaveLength(3);
    for (const path of locators) await expectSealedRecord(path);

    const restored = new ChatStateV2Backend(new ChatStorageV2(root, scopeId));
    await restored.load();
    expect((await restored.page('chat')).messages).toEqual([
      message('m0', 'hello', 'user'),
      ...turn,
    ]);
    expect(await restored.hasMessage('chat', turn[0].id)).toBe(true);
    const log = new ChatTranscriptLog(transcripts);
    expect(await log.committedMessage('chat', turn[1].id)).toEqual(turn[1]);
    expect((await log.descriptor('chat')).lastAssistantPreview).toContain(
      SECRET_ROW,
    );
  });

  it('rebuilds a sealed index and its locators from the sealed log', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const backend = new ChatStateV2Backend(store);
    await backend.load();
    await appendRows(backend, 'rows', turn);
    const transcripts = join(store.directory, 'transcripts');
    const index = join(transcripts, 'chat.index.json');
    const indexBefore = await readFile(index);

    await rm(index);
    await rm(join(transcripts, 'message-index', 'chat'), { recursive: true });
    const log = new ChatTranscriptLog(transcripts);
    expect(await log.committedMessage('chat', turn[1].id)).toEqual(turn[1]);
    await expectSealedRecord(index);
    // Two envelopes of the same index differ, though each opens to it.
    expect((await readFile(index)).equals(indexBefore)).toBe(false);
    const locators = await locatorFiles(transcripts, 'chat');
    expect(locators).toHaveLength(3);
    for (const path of locators) await expectSealedRecord(path);
    expect((await log.descriptor('chat')).committedMessageCount).toBe(3);
  });

  it('refuses a sealed index or locator copied from another chat or scope', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const transcripts = join(store.directory, 'transcripts');
    const log = new ChatTranscriptLog(transcripts);
    // Two chats holding a row with the same id, at different offsets, so
    // their locators share a name.
    const shared = message(`${SECRET_ID}-shared`, `${SECRET_ROW} shared`);
    await log.initialize('one');
    await log.initialize('two');
    await log.append('one', [shared]);
    await log.append('two', [turn[0], { ...shared, timestamp: 2 }]);
    const sealing = { scopeId, sealed: true };
    const name = `${createHash('sha256').update(shared.id).digest('hex')}.json`;

    // A locator moved to another chat no longer authenticates there.
    await copyFile(
      join(transcripts, 'message-index', 'two', name),
      join(transcripts, 'message-index', 'one', name),
    );
    await expect(
      readChatScopeDerivedRecordText(
        chatMessageLocatorRecord(sealing, 'one', name),
        join(transcripts, 'message-index', 'one', name),
      ),
    ).rejects.toThrow('Sealed chat record failed to authenticate');
    // The log rebuilds the locator from its own rows and never follows it.
    const reopened = new ChatTranscriptLog(transcripts);
    expect(await reopened.committedMessage('one', shared.id)).toEqual(shared);
    await expect(
      readChatScopeDerivedRecordText(
        chatMessageLocatorRecord(sealing, 'one', name),
        join(transcripts, 'message-index', 'one', name),
      ),
    ).resolves.toContain('"offset":0');

    // An index moved to another chat, or from another scope, does too.
    await copyFile(
      join(transcripts, 'two.index.json'),
      join(transcripts, 'one.index.json'),
    );
    await expect(
      readChatScopeDerivedRecordText(
        chatTranscriptIndexRecord(sealing, 'one', 'index.json'),
        join(transcripts, 'one.index.json'),
      ),
    ).rejects.toThrow('Sealed chat record failed to authenticate');
    const otherId = `wf-${randomUUID()}`;
    const other = new ChatStorageV2(root, otherId);
    await other.migrate(scopeSource('chat'));
    await copyFile(
      join(other.directory, 'transcripts', 'chat.index.json'),
      join(transcripts, 'chat.index.json'),
    );
    await expect(
      readChatScopeDerivedRecordText(
        chatTranscriptIndexRecord(sealing, 'chat', 'index.json'),
        join(transcripts, 'chat.index.json'),
      ),
    ).rejects.toThrow('Sealed chat record failed to authenticate');
    const fresh = new ChatTranscriptLog(transcripts);
    expect((await fresh.descriptor('one')).committedMessageCount).toBe(1);
    expect((await fresh.descriptor('chat')).committedMessageCount).toBe(1);
    expect(await readBack(transcripts, 'one')).toEqual([shared]);
  });

  // Phase 01d3c: a workflow scope's delegation child streams and their
  // stream metadata.
  const SECRET_DELEGATION = 'org-secret-delegation-id';
  const SECRET_CHILD = 'org-secret-child-row';
  const SECRET_PREVIEW = 'org-secret-card-preview';
  const childScope = {
    projectId: PIPELINE_EDITOR_PROJECT_ID,
    worktreeId: 'workflow-assistant',
  };

  function childTarget(delegationId = SECRET_DELEGATION): {
    kind: 'delegation';
    chatId: string;
    delegationId: string;
    runGeneration: number;
  } {
    return {
      kind: 'delegation',
      chatId: 'chat',
      delegationId,
      runGeneration: 1,
    };
  }

  function childRow(
    sequence: number,
    final: boolean,
    delegationId = SECRET_DELEGATION,
  ): DelegationChildRow {
    return {
      ...message(
        `${delegationId}-item-${sequence}`,
        `${SECRET_CHILD} ${sequence}`,
      ),
      parentBlockId: `agent-${delegationId}`,
      delegationSequence: sequence,
      itemRevision: 0,
      final,
    };
  }

  function card(partialPreview: string | null): CardStateV1 {
    return {
      version: 1,
      status: 'running',
      resultIndex: null,
      error: null,
      usage: null,
      workspaceRevision: null,
      workspaceDiscarded: false,
      stopOutcome: null,
      controlOutcome: null,
      attribution: null,
      capabilitySummary: null,
      nestedChildSummary: null,
      partialPreview,
      finalPreview: null,
    };
  }

  /** A promoted format 4 scope whose chat runs stream-backed delegations. */
  async function delegationScope(
    id = scopeId,
    onBoundary?: (point: DeltaJournalBoundary) => Promise<void>,
  ): Promise<{ store: ChatStorageV2; backend: ChatStateV2Backend }> {
    const store = new ChatStorageV2(root, id);
    await store.migrate(scopeSource('chat'), undefined, { retainLegacy: true });
    const backend = new ChatStateV2Backend(store, {
      deltaJournal: onBoundary ? { onBoundary } : {},
      enableFormat4: true,
    });
    await backend.load();
    expect(await backend.promoteToDeltaJournal()).toBe(true);
    expect(await backend.promoteToFormat4()).toBe(true);
    return { store, backend };
  }

  async function openDelegation(
    backend: ChatStateV2Backend,
    delegationId = SECRET_DELEGATION,
  ): Promise<void> {
    await backend.registerGeneration({
      chatId: 'chat',
      delegationId,
      runGeneration: 1,
      createdAt: 1,
      store: 'stream',
      origin: { kind: 'launch' },
      executionMode: 'background',
    });
    await backend.registerTranscriptStream(childTarget(delegationId));
  }

  /**
   * Every file under the scope's `transcripts/delegations/`, the delegation
   * result registry's (`<chat>/registry/`) included since phase 01d3d.
   */
  async function delegationFiles(store: ChatStorageV2): Promise<string[]> {
    const base = join(store.directory, 'transcripts', 'delegations');
    const found: string[] = [];
    for await (const path of files(base))
      found.push(relative(base, path).split(sep).join('/'));
    return found.sort();
  }

  /**
   * Line files hold one envelope's base64 per line; every other file is one
   * envelope. None holds a row's text, an id, a preview, an error message or
   * an answer reference, and no file name holds an id.
   */
  async function expectSealedDelegationFiles(
    store: ChatStorageV2,
    secrets: readonly string[] = [],
  ): Promise<string[]> {
    const base = join(store.directory, 'transcripts', 'delegations');
    const names = await delegationFiles(store);
    for (const name of names) {
      const bytes = await readFile(join(base, ...name.split('/')));
      for (const secret of [
        SECRET_CHILD,
        SECRET_DELEGATION,
        SECRET_PREVIEW,
        '"version"',
        ...secrets,
      ]) {
        expect([name, bytes.includes(secret)]).toEqual([name, false]);
        expect([name, name.includes(secret)]).toEqual([name, false]);
      }
      // A child log, its staged appends, its open rows and the result
      // registry's segments are sealed line by line; the stream registry,
      // like every other metadata file, is one record.
      if (
        name.endsWith('/transcript.jsonl') ||
        name.endsWith('.append.tmp') ||
        name.endsWith('/transcript.active.json') ||
        /\/registry\/[^/]+\/segments\/segment-\d{8}\.jsonl$/.test(name)
      ) {
        const text = bytes.toString('latin1');
        if (text === '' && name.endsWith('transcript.jsonl')) continue;
        expect(text.endsWith('\n')).toBe(true);
        for (const line of text.slice(0, -1).split('\n')) {
          expect(line).toMatch(/^[A-Za-z0-9+/]+=*$/);
          expect(isWorkflowSealedEnvelope(Buffer.from(line, 'base64'))).toBe(
            true,
          );
        }
      } else
        expect([name, isWorkflowSealedEnvelope(bytes)]).toEqual([name, true]);
    }
    return names;
  }

  it('seals a delegation child stream, its card state and settlement, and reads them back', async () => {
    const { store, backend } = await delegationScope();
    await openDelegation(backend);
    const target = childTarget();
    await backend.commitChildStream(target, 'rows-1', [
      childRow(1, true),
      childRow(2, false),
    ]);
    const opened = await backend.childStreamDescriptor(target);
    if (!opened) throw new Error('Missing child stream');
    await backend.updateChildStreamCardState(
      target,
      opened.streamRevision,
      card(SECRET_PREVIEW),
    );
    expect(await backend.checkpointPendingJournal()).toBe(true);
    await backend.flush();
    backend.releaseJournal();

    const key = delegationStreamKey(target);
    expect(await expectSealedDelegationFiles(store)).toEqual(
      expect.arrayContaining([
        'stream-catalog.json',
        'chat/v2/registry.jsonl',
        `chat/v2/${key}/descriptor.json`,
        `chat/v2/${key}/transcript.jsonl`,
        `chat/v2/${key}/transcript.active.json`,
        `chat/v2/${key}/transcript.index.json`,
      ]),
    );
    const transcripts = join(store.directory, 'transcripts');
    await validateStreamClosure(
      transcripts,
      await loadStreamCatalog(transcripts),
      { deep: true },
    );

    const reopened = await reload();
    const descriptor = await reopened.childStreamDescriptor(target);
    expect(descriptor).toMatchObject({
      status: 'open',
      committedRowCount: 1,
      cardState: { partialPreview: SECRET_PREVIEW },
    });
    const revision = descriptor?.streamRevision ?? -1;
    expect(
      (
        await reopened.childStreamPage(
          childScope,
          target,
          revision,
          undefined,
          10,
        )
      ).rows.map((row) => [row.id, row.final]),
    ).toEqual([
      [childRow(1, true).id, true],
      [childRow(2, false).id, false],
    ]);
    expect(
      await reopened.childStreamMessage(target, childRow(1, true).id, revision),
    ).toMatchObject({ blocks: [{ type: 'text', text: `${SECRET_CHILD} 1` }] });

    await reopened.settleDelegationResult({
      target,
      settlementKey: 'settle-1',
      resultIndex: 1,
      outcome: { status: 'completed', finishedAt: 2 },
      finalChanges: [],
      answer: { role: 'final', text: 'Done.' },
      openRows: 'finalize',
    });
    expect(await reopened.checkpointPendingJournal()).toBe(true);
    await reopened.flush();
    reopened.releaseJournal();
    await expectSealedDelegationFiles(store);
    await validateStreamClosure(
      transcripts,
      await loadStreamCatalog(transcripts),
      { deep: true },
    );

    const restored = await reload();
    const settled = await restored.childStreamDescriptor(target);
    expect(settled).toMatchObject({ status: 'settled', committedRowCount: 2 });
    expect(settled?.settleReceipt).toMatchObject({
      committedRowCount: 2,
      committedByteLength: settled?.committedByteLength,
      committedSha256: settled?.committedSha256,
    });
    const page = await restored.childStreamPage(
      childScope,
      target,
      settled?.streamRevision ?? -1,
      undefined,
      10,
    );
    expect(page.rows.map((row) => [row.id, row.final])).toEqual([
      [childRow(1, true).id, true],
      [childRow(2, false).id, true],
    ]);
    // A later checkpoint verifies the settled receipt against the sealed log.
    await renameChat(restored, 'chat', 'rename-after-settle');
    expect(await restored.checkpointPendingJournal()).toBe(true);
    await restored.flush();
    restored.releaseJournal();
  });

  it('refuses a child row or stream metadata moved to another stream, chat or scope', async () => {
    const { store, backend } = await delegationScope();
    // As long as ours, so a moved log's length still matches its descriptor.
    const other = 'other-delegation-id-0001';
    expect(other).toHaveLength(SECRET_DELEGATION.length);
    for (const delegationId of [SECRET_DELEGATION, other]) {
      await openDelegation(backend, delegationId);
      await backend.commitChildStream(
        childTarget(delegationId),
        `rows-${delegationId}`,
        [childRow(1, true, delegationId)],
      );
    }
    expect(await backend.checkpointPendingJournal()).toBe(true);
    await backend.flush();
    backend.releaseJournal();

    const transcripts = join(store.directory, 'transcripts');
    const sealing = { scopeId, sealed: true };
    const ours = streamRegistryPaths(
      transcripts,
      'chat',
      delegationStreamKey(childTarget()),
    );
    const theirs = streamRegistryPaths(
      transcripts,
      'chat',
      delegationStreamKey(childTarget(other)),
    );
    const line = Buffer.from(
      (await readFile(ours.log, 'latin1')).split('\n')[0] ?? '',
      'latin1',
    );
    const ourCodec = chatDelegationStreamRowCodec(
      sealing,
      'chat',
      delegationStreamKey(childTarget()),
    );
    expect(
      JSON.parse((await ourCodec?.open(0, line))?.toString('utf8') ?? 'null'),
    ).toEqual(childRow(1, true));
    // Another stream of the same chat, the same stream key under another
    // chat, a primary chat's log and another scope each refuse the row.
    for (const codec of [
      chatDelegationStreamRowCodec(
        sealing,
        'chat',
        delegationStreamKey(childTarget(other)),
      ),
      chatDelegationStreamRowCodec(
        sealing,
        'another-chat',
        delegationStreamKey(childTarget()),
      ),
      chatTranscriptRowCodec(sealing, 'chat'),
      chatDelegationStreamRowCodec(
        { scopeId: `wf-${randomUUID()}`, sealed: true },
        'chat',
        delegationStreamKey(childTarget()),
      ),
    ])
      await expect(codec?.open(0, line)).rejects.toThrow(
        'Workflow sealed storage failed: authentication_failed',
      );

    // A log moved into another stream fails its deep closure check.
    const theirLog = await readFile(theirs.log);
    await copyFile(ours.log, `${theirs.log}.moved`);
    await rename(`${theirs.log}.moved`, theirs.log);
    await expect(
      validateStreamTarget(
        transcripts,
        await loadStreamCatalog(transcripts),
        childTarget(other),
        { readOnly: true },
      ),
    ).rejects.toThrow('Invalid stream log');
    await writeFile(`${theirs.log}.restored`, theirLog);
    await rename(`${theirs.log}.restored`, theirs.log);

    // So does a descriptor moved to another stream, or from another scope.
    const theirDescriptor = await readFile(theirs.descriptor);
    await copyFile(ours.descriptor, `${theirs.descriptor}.moved`);
    await rename(`${theirs.descriptor}.moved`, theirs.descriptor);
    await expect(
      validateStreamTarget(
        transcripts,
        await loadStreamCatalog(transcripts),
        childTarget(other),
        { readOnly: true },
      ),
    ).rejects.toThrow('Stream metadata failed to authenticate');
    await writeFile(`${theirs.descriptor}.restored`, theirDescriptor);
    await rename(`${theirs.descriptor}.restored`, theirs.descriptor);
    await validateStreamClosure(
      transcripts,
      await loadStreamCatalog(transcripts),
      { deep: true },
    );

    const otherId = `wf-${randomUUID()}`;
    const elsewhere = await delegationScope(otherId);
    await openDelegation(elsewhere.backend);
    await elsewhere.backend.commitChildStream(childTarget(), 'rows-elsewhere', [
      childRow(1, true),
    ]);
    expect(await elsewhere.backend.checkpointPendingJournal()).toBe(true);
    await elsewhere.backend.flush();
    elsewhere.backend.releaseJournal();
    const foreign = streamRegistryPaths(
      join(elsewhere.store.directory, 'transcripts'),
      'chat',
      delegationStreamKey(childTarget()),
    );
    await copyFile(foreign.descriptor, `${ours.descriptor}.moved`);
    await rename(`${ours.descriptor}.moved`, ours.descriptor);
    await expect(
      validateStreamTarget(
        transcripts,
        await loadStreamCatalog(transcripts),
        childTarget(),
        { readOnly: true },
      ),
    ).rejects.toThrow('Stream metadata failed to authenticate');
    await copyFile(
      streamCatalogPath(join(elsewhere.store.directory, 'transcripts')),
      `${streamCatalogPath(transcripts)}.moved`,
    );
    await rename(
      `${streamCatalogPath(transcripts)}.moved`,
      streamCatalogPath(transcripts),
    );
    await expect(loadStreamCatalog(transcripts)).rejects.toThrow(
      'Stream metadata failed to authenticate',
    );
  });

  it('completes a sealed child append a checkpoint left staged', async () => {
    let crash = false;
    const { store, backend } = await delegationScope(scopeId, async (point) => {
      await Promise.resolve();
      if (crash && point === 'checkpoint-child-append-prepared') {
        crash = false;
        throw new Error('crash');
      }
    });
    await openDelegation(backend);
    // Checkpointed first, so a reader finds the stream's own staged intent.
    expect(await backend.checkpointPendingJournal()).toBe(true);
    const target = childTarget();
    await backend.commitChildStream(target, 'rows-1', [
      childRow(1, true),
      childRow(2, true),
    ]);
    crash = true;
    await expect(backend.checkpointPendingJournal()).rejects.toThrow('crash');
    backend.releaseJournal();

    const key = delegationStreamKey(target);
    const stream = streamRegistryPaths(
      join(store.directory, 'transcripts'),
      'chat',
      key,
    ).streamDirectory;
    const staged = (await readdir(stream)).filter((name) =>
      name.endsWith('.append.tmp'),
    );
    expect(staged).toHaveLength(1);
    await expectSealedDelegationFiles(store);

    // A lease-free reader opens the sealed intent and finishes the append on
    // a scratch copy, sealed as the scope's own, without touching the scope.
    const view = await openReplayedChatScope(
      { directory: store.directory, scopeId },
      assertChatStorageIndexes,
      { maxManifestVersion: 4 },
    );
    try {
      expect((await view.stream(target)).rows.map((row) => row.id)).toEqual([
        childRow(1, true).id,
        childRow(2, true).id,
      ]);
    } finally {
      await view.dispose();
    }
    expect(
      (await readdir(stream)).filter((name) => name.endsWith('.append.tmp')),
    ).toEqual(staged);

    const restored = await reload();
    const descriptor = await restored.childStreamDescriptor(target);
    expect(descriptor).toMatchObject({ committedRowCount: 2 });
    expect(
      (
        await restored.childStreamPage(
          childScope,
          target,
          descriptor?.streamRevision ?? -1,
          undefined,
          10,
        )
      ).rows.map((row) => row.id),
    ).toEqual([childRow(1, true).id, childRow(2, true).id]);
    restored.releaseJournal();
    expect(
      (await readdir(stream)).some((name) => name.endsWith('.append.tmp')),
    ).toBe(false);
    await expectSealedDelegationFiles(store);
    const transcripts = join(store.directory, 'transcripts');
    await validateStreamClosure(
      transcripts,
      await loadStreamCatalog(transcripts),
      { deep: true },
    );
  });

  it('reseals a child stream copied to another chat and refuses a copy out of its scope', async () => {
    const { store, backend } = await delegationScope();
    await openDelegation(backend);
    const target = childTarget();
    await backend.commitChildStream(target, 'rows-1', [
      childRow(1, true),
      childRow(2, false),
    ]);
    expect(await backend.checkpointPendingJournal()).toBe(true);
    await backend.flush();
    backend.releaseJournal();

    const transcripts = join(store.directory, 'transcripts');
    const log = new ChatTranscriptLog(transcripts, undefined, {
      readOnly: true,
    });
    const destination = new ChatTranscriptLog(transcripts);
    const entries = (
      await loadStreamRegistry(transcripts, 'chat', { readOnly: true })
    ).entries;
    const selected = [
      {
        parent: {
          sourceChatId: 'chat',
          targetChatId: 'copy',
          rows: (): PersistedChatMessage[] => [],
        },
        entries,
      },
    ];
    await copyStreamClosure({
      sourceRoot: transcripts,
      destinationRoot: transcripts,
      source: log,
      destination,
      selected,
      created: new CreatedArtifacts(),
      copyPrimary: () => Promise.resolve(),
    });
    const copied = { ...target, chatId: 'copy' };
    const descriptor = await validateStreamTarget(
      transcripts,
      await loadStreamCatalog(transcripts),
      copied,
      { readOnly: true },
    );
    const original = await validateStreamTarget(
      transcripts,
      await loadStreamCatalog(transcripts),
      target,
      { readOnly: true },
    );
    expect(descriptor).toMatchObject({
      committedRowCount: original.committedRowCount,
      committedByteLength: original.committedByteLength,
      committedSha256: original.committedSha256,
    });
    const copiedLog = streamRegistryPaths(
      transcripts,
      'copy',
      delegationStreamKey(copied),
    ).log;
    expect(await readFile(copiedLog)).not.toEqual(
      await readFile(
        streamRegistryPaths(transcripts, 'chat', delegationStreamKey(target))
          .log,
      ),
    );
    const child = new TranscriptStreamStore(
      delegationTranscriptPaths(transcripts, copied),
      log.artifacts,
      undefined,
      { childMode: true, readOnly: true, sealing: { scopeId, sealed: true } },
    );
    expect(
      (await child.readChildStreamPage(delegationStreamKey(copied))).rows,
    ).toEqual([childRow(1, true)]);
    expect(await child.activeMessages(delegationStreamKey(copied))).toEqual([
      childRow(2, false),
    ]);
    await expectSealedDelegationFiles(store);

    const elsewhere = await delegationScope(`wf-${randomUUID()}`);
    elsewhere.backend.releaseJournal();
    const foreign = join(elsewhere.store.directory, 'transcripts');
    await expect(
      copyStreamClosure({
        sourceRoot: transcripts,
        destinationRoot: foreign,
        source: log,
        destination: new ChatTranscriptLog(foreign),
        selected,
        created: new CreatedArtifacts(),
        copyPrimary: () => Promise.resolve(),
      }),
    ).rejects.toThrow(
      'A workflow chat scope only copies child streams within itself',
    );
  });

  // Phase 01d3d: a workflow scope's delegation result registry.
  const REGISTRY_SEGMENT_TIMEOUT_MS = 30_000;
  const SECRET_FAILED = 'org-secret-failed-delegation';
  const SECRET_ERROR = 'org-secret-delegation-error';
  const SECRET_SETTLEMENT = 'org-secret-settlement-key';
  const SECRET_ANSWER = 'org-secret-delegation-answer';
  const registryContext = {
    projectId: PIPELINE_EDITOR_PROJECT_ID,
    worktreeId: 'workflow-assistant',
    archive: { kind: 'live' },
    storageIdentity: 'sealing-golden',
  } as const;

  function stopReceipt(key = 'a'.repeat(64)): DelegationTranscriptReceiptEntry {
    const fitted = fitDelegationStopReceipt(
      {
        chatId: 'chat',
        delegationId: SECRET_DELEGATION,
        runGeneration: 1,
        receiptKind: 'stop',
        key,
        requestHash: 'b'.repeat(64),
        operationId: 'abcdef12-3456-7890-abcd-1234567890ab',
        operation: 'stop',
        admittedAt: 3,
      },
      'accepted',
    );
    if (!fitted.ok) throw new Error(fitted.reason);
    return fitted.entry;
  }

  async function settleAnswer(backend: ChatStateV2Backend): Promise<void> {
    await backend.commitChildStream(childTarget(), 'rows-1', [
      childRow(1, true),
    ]);
    await backend.settleDelegationResult({
      target: childTarget(),
      settlementKey: `${SECRET_SETTLEMENT}-answer`,
      resultIndex: 1,
      outcome: { status: 'completed', finishedAt: 2 },
      finalChanges: [],
      answer: { role: 'final', text: SECRET_ANSWER },
    });
  }

  async function settleError(backend: ChatStateV2Backend): Promise<void> {
    await backend.settleDelegationResult({
      target: childTarget(SECRET_FAILED),
      settlementKey: `${SECRET_SETTLEMENT}-error`,
      resultIndex: 1,
      outcome: {
        status: 'failed',
        finishedAt: 3,
        error: {
          code: 'runtime_error',
          message: SECRET_ERROR,
          retryable: false,
        },
      },
      finalChanges: [],
      answer: null,
    });
  }

  async function checkpoint(backend: ChatStateV2Backend): Promise<void> {
    expect(await backend.checkpointPendingJournal()).toBe(true);
    await backend.flush();
    backend.releaseJournal();
  }

  /** A scope whose chat settled one delegation with an answer and one with an error. */
  async function settledRegistryScope(): Promise<ChatStorageV2> {
    const { store, backend } = await delegationScope();
    await openDelegation(backend);
    await openDelegation(backend, SECRET_FAILED);
    await settleAnswer(backend);
    await settleError(backend);
    await backend.appendDelegationReceipt(stopReceipt());
    await checkpoint(backend);
    return store;
  }

  function registryDirectory(
    store: ChatStorageV2,
    delegationId = SECRET_DELEGATION,
  ): string {
    return join(
      store.directory,
      'transcripts',
      'delegations',
      'chat',
      'registry',
      registryOwnerDirectory({ chatId: 'chat', delegationId }),
    );
  }

  function segmentFile(
    store: ChatStorageV2,
    delegationId = SECRET_DELEGATION,
    segment = 0,
  ): string {
    return join(
      registryDirectory(store, delegationId),
      'segments',
      `segment-${String(segment).padStart(8, '0')}.jsonl`,
    );
  }

  /** Replaces a file as the store's writers do: a new file renamed into place. */
  async function replaceFile(path: string, bytes: Buffer): Promise<void> {
    await writeFile(`${path}.planted`, bytes);
    await rename(`${path}.planted`, path);
  }

  /** The secrets no registry file may hold: ids, keys, the error and the answer's reference. */
  async function registrySecrets(
    backend: ChatStateV2Backend,
  ): Promise<string[]> {
    const answered = await backend.result({
      chatId: 'chat',
      delegationId: SECRET_DELEGATION,
      resultIndex: 1,
    });
    if (answered?.answer.kind !== 'body') throw new Error('Missing answer');
    return [
      SECRET_FAILED,
      SECRET_ERROR,
      SECRET_SETTLEMENT,
      stopReceipt().operationId,
      answered.answer.ref.artifactId,
      answered.answer.sha256,
      answered.settlementDigest,
    ];
  }

  it(
    'seals the delegation result registry and reads results, receipts and answers back',
    async () => {
      const store = await settledRegistryScope();
      const restored = await reload();
      const identity = { chatId: 'chat', delegationId: SECRET_DELEGATION };
      const failedIdentity = { chatId: 'chat', delegationId: SECRET_FAILED };
      const answered = await restored.result({ ...identity, resultIndex: 1 });
      expect(answered).toMatchObject({
        outcome: { status: 'completed' },
        answer: { kind: 'body', role: 'final' },
      });
      const failed = await restored.result({
        ...failedIdentity,
        resultIndex: 1,
      });
      expect(failed).toMatchObject({
        outcome: {
          status: 'failed',
          error: { code: 'runtime_error', message: SECRET_ERROR },
        },
        answer: { kind: 'none' },
      });
      expect(
        await restored.resultBySettlementKey({
          ...failedIdentity,
          settlementKey: `${SECRET_SETTLEMENT}-error`,
        }),
      ).toEqual(failed);
      expect(
        await restored.resultByGeneration({ ...identity, runGeneration: 1 }),
      ).toEqual(answered);
      expect(
        (
          await restored.resultsPage(
            { ...failedIdentity, limit: 10 },
            registryContext,
          )
        ).results,
      ).toEqual([failed]);
      expect(
        await restored.resultAnswerRange({
          ...identity,
          resultIndex: 1,
          offset: 0,
          limit: 1024,
        }),
      ).toMatchObject({ text: SECRET_ANSWER });
      expect(
        await restored.receipt({
          chatId: 'chat',
          receiptKind: 'stop',
          key: 'a'.repeat(64),
        }),
      ).toEqual(stopReceipt());
      const secrets = await registrySecrets(restored);

      // Every registry file is sealed, and none is named by an id or key.
      const owner = registryOwnerDirectory(identity);
      const failedOwner = registryOwnerDirectory(failedIdentity);
      const receipts = registryOwnerDirectory({
        kind: 'chat_receipts',
        chatId: 'chat',
      });
      const names = (await expectSealedDelegationFiles(store, secrets)).filter(
        (name) => name.startsWith('chat/registry/'),
      );
      // The answer's body is a sealed artifact of the parent chat (phase 01d4).
      expect(await expectSealedArtifacts(store, [SECRET_ANSWER])).toContain(
        `tool-output/chat/${secrets[4]}.txt`,
      );
      for (const directory of [owner, failedOwner, receipts])
        expect(names).toEqual(
          expect.arrayContaining([
            `chat/registry/${directory}/head.json`,
            `chat/registry/${directory}/checkpoint.json`,
            `chat/registry/${directory}/segments/segment-00000000.jsonl`,
          ]),
        );
      expect(names).toEqual(
        expect.arrayContaining([
          'chat/registry/manifest.json',
          `chat/registry/${failedOwner}/index/settlement/${createHash('sha256').update(`${SECRET_SETTLEMENT}-error`).digest('hex')}.json`,
        ]),
      );

      // A later checkpoint appends to the sealed segments in place, past a
      // segment boundary, and rewrites their heads, checkpoints and manifest.
      const manifestBefore = await registrySnapshotDigest(
        join(store.directory, 'transcripts'),
        'chat',
      );
      for (let runGeneration = 2; runGeneration <= 66; runGeneration += 1)
        await restored.registerGeneration({
          ...failedIdentity,
          runGeneration,
          createdAt: runGeneration,
          store: 'stream',
          origin: { kind: 'follow_up' },
          executionMode: 'background',
        });
      await checkpoint(restored);
      expect(
        await registrySnapshotDigest(
          join(store.directory, 'transcripts'),
          'chat',
        ),
      ).not.toBe(manifestBefore);
      await readFile(segmentFile(store, SECRET_FAILED, 1));
      await expectSealedDelegationFiles(store, secrets);

      const rotated = await reload();
      expect(
        await rotated.result({ ...failedIdentity, resultIndex: 1 }),
      ).toEqual(failed);
      expect(
        await rotated.generation({ ...failedIdentity, runGeneration: 66 }),
      ).toMatchObject({ entry: { runGeneration: 66 } });
      const pages = await rotated.generationsPage(
        { ...failedIdentity, limit: 100 },
        registryContext,
      );
      expect(pages.generations.map(({ entry }) => entry.runGeneration)).toEqual(
        Array.from({ length: 66 }, (_, index) => index + 1),
      );
      expect(
        await rotated.resultAnswerRange({
          ...identity,
          resultIndex: 1,
          offset: 0,
          limit: 1024,
        }),
      ).toMatchObject({ text: SECRET_ANSWER });
      rotated.releaseJournal();
    },
    // Its 65 extra generations cross a segment boundary; a loaded CI runner
    // can take them past Jest's default 5 s, as the crash qualification's do.
    REGISTRY_SEGMENT_TIMEOUT_MS,
  );

  it('recovers an interrupted sealed registry append', async () => {
    const { store, backend } = await delegationScope();
    await openDelegation(backend);
    await settleAnswer(backend);
    await checkpoint(backend);

    // The next checkpoint stages the failed delegation's sealed segment and
    // publishes the manifest, then crashes before any head is published.
    const failedSegment = segmentFile(store, SECRET_FAILED);
    const registry = join(registryDirectory(store), '..');
    const sync = directorySync.fsyncDirectory;
    jest
      .spyOn(directorySync, 'fsyncDirectory')
      .mockImplementation(async (path) => {
        if (
          path === registry &&
          (await readFile(failedSegment).then(
            () => true,
            () => false,
          ))
        )
          throw new Error('crash');
        return sync(path);
      });
    const interrupted = await reload();
    await openDelegation(interrupted, SECRET_FAILED);
    await settleError(interrupted);
    await expect(interrupted.checkpointPendingJournal()).rejects.toThrow(
      'crash',
    );
    interrupted.releaseJournal();
    jest.restoreAllMocks();

    // The staged records are sealed, ahead of a head that never took them.
    const staged = await readFile(failedSegment, 'latin1');
    expect(staged.split('\n').filter(Boolean)).toHaveLength(2);
    const transcripts = join(store.directory, 'transcripts');
    await expect(
      new DelegationRegistryStore(transcripts).highWater({
        chatId: 'chat',
        delegationId: SECRET_FAILED,
      }),
    ).resolves.toMatchObject({ highWater: 0 });
    const secrets = await (async (): Promise<string[]> => {
      const reader = await reload();
      try {
        return await registrySecrets(reader);
      } finally {
        reader.releaseJournal();
      }
    })();
    await expectSealedDelegationFiles(store, secrets);

    // A restart replays the journal over it and checkpoints it sealed.
    const restored = await reload();
    const failedIdentity = { chatId: 'chat', delegationId: SECRET_FAILED };
    expect(
      await restored.result({ ...failedIdentity, resultIndex: 1 }),
    ).toMatchObject({ outcome: { error: { message: SECRET_ERROR } } });
    await renameChat(restored, 'chat', 'rename-after-registry-crash');
    await checkpoint(restored);
    await expect(
      new DelegationRegistryStore(transcripts).highWater(failedIdentity),
    ).resolves.toMatchObject({ highWater: 2 });
    await expectSealedDelegationFiles(store, secrets);
    const final = await reload();
    expect(
      await final.result({ ...failedIdentity, resultIndex: 1 }),
    ).toMatchObject({ outcome: { error: { message: SECRET_ERROR } } });
    expect(
      await final.result({
        chatId: 'chat',
        delegationId: SECRET_DELEGATION,
        resultIndex: 1,
      }),
    ).toMatchObject({ answer: { kind: 'body' } });
    final.releaseJournal();
  });

  it('refuses a registry record moved, dropped or truncated', async () => {
    const store = await settledRegistryScope();
    const transcripts = join(store.directory, 'transcripts');
    const identity = { chatId: 'chat', delegationId: SECRET_DELEGATION };
    const failedIdentity = { chatId: 'chat', delegationId: SECRET_FAILED };
    const result = (
      input: typeof identity,
    ): ReturnType<DelegationRegistryStore['result']> =>
      new DelegationRegistryStore(transcripts).result({
        ...input,
        resultIndex: 1,
      });
    const scan = async (): Promise<void> => {
      for await (const reference of scanDelegationRegistryAnswerReferences(
        transcripts,
        'chat',
      ))
        void reference;
    };
    const corruption = { failure: { code: 'corruption' } };
    const answered = await result(identity);
    const failed = await result(failedIdentity);
    await scan();

    // A line opens only in its own file, at its own offset, in its own chat
    // and scope.
    const sealing = { scopeId, sealed: true };
    const relativeSegment = (delegationId: string, segment = 0): string =>
      relative(transcripts, segmentFile(store, delegationId, segment))
        .split(sep)
        .join('/');
    const segment = segmentFile(store, SECRET_FAILED);
    const original = await readFile(segment);
    const lines = original.toString('latin1').slice(0, -1).split('\n');
    expect(lines).toHaveLength(2);
    const first = Buffer.from(lines[0] ?? '', 'latin1');
    const ours = chatDelegationRegistryRecordCodec(
      sealing,
      'chat',
      relativeSegment(SECRET_FAILED),
    );
    expect(
      JSON.parse((await ours?.open(0, first))?.toString('utf8') ?? 'null'),
    ).toMatchObject({ sequence: 1 });
    for (const [codec, offset] of [
      [ours, lines[0]?.length ?? 0],
      [
        chatDelegationRegistryRecordCodec(
          sealing,
          'chat',
          relativeSegment(SECRET_FAILED, 1),
        ),
        0,
      ],
      [
        chatDelegationRegistryRecordCodec(
          sealing,
          'chat',
          relativeSegment(SECRET_DELEGATION),
        ),
        0,
      ],
      [
        chatDelegationRegistryRecordCodec(
          sealing,
          'another-chat',
          relativeSegment(SECRET_FAILED),
        ),
        0,
      ],
      [
        chatDelegationRegistryRecordCodec(
          { scopeId: `wf-${randomUUID()}`, sealed: true },
          'chat',
          relativeSegment(SECRET_FAILED),
        ),
        0,
      ],
      [chatTranscriptRowCodec(sealing, 'chat'), 0],
    ] as const)
      await expect(codec?.open(offset, first)).rejects.toThrow(
        'Workflow sealed storage failed: authentication_failed',
      );

    // A blank line is refused, never skipped.
    await expect(ours?.open(0, Buffer.alloc(0))).rejects.toThrow(
      'Workflow sealed storage failed',
    );

    // Records swapped within their segment are refused where they lie.
    await replaceFile(
      segment,
      Buffer.from(`${lines[1] ?? ''}\n${lines[0] ?? ''}\n`, 'latin1'),
    );
    await expect(result(failedIdentity)).rejects.toMatchObject(corruption);
    await expect(scan()).rejects.toMatchObject(corruption);
    // So is another delegation's segment, or a dropped or truncated tail.
    await replaceFile(segment, await readFile(segmentFile(store)));
    await expect(result(failedIdentity)).rejects.toMatchObject(corruption);
    await replaceFile(segment, Buffer.from(`${lines[0] ?? ''}\n`, 'latin1'));
    await expect(result(failedIdentity)).rejects.toMatchObject(corruption);
    await expect(scan()).rejects.toMatchObject(corruption);
    await replaceFile(segment, original.subarray(0, original.length - 9));
    await expect(result(failedIdentity)).rejects.toMatchObject(corruption);
    await expect(scan()).rejects.toMatchObject(corruption);
    await replaceFile(segment, original);
    expect(await result(failedIdentity)).toEqual(failed);
    await scan();

    // A head or manifest from another delegation or scope is refused, and a
    // locator from another key is rebuilt from the segments instead.
    const head = join(registryDirectory(store, SECRET_FAILED), 'head.json');
    const ourHead = await readFile(head);
    await replaceFile(
      head,
      await readFile(join(registryDirectory(store), 'head.json')),
    );
    await expect(result(failedIdentity)).rejects.toMatchObject(corruption);
    await replaceFile(head, ourHead);
    const locators = join(registryDirectory(store), 'index');
    const resultLocator = join(locators, 'result', `${'0'.repeat(15)}1.json`);
    await replaceFile(
      resultLocator,
      await readFile(join(locators, 'generation', `${'0'.repeat(15)}1.json`)),
    );
    expect(await result(identity)).toEqual(answered);

    const elsewhere = await delegationScope(`wf-${randomUUID()}`);
    await openDelegation(elsewhere.backend);
    await settleAnswer(elsewhere.backend);
    await checkpoint(elsewhere.backend);
    const foreignHead = join(registryDirectory(elsewhere.store), 'head.json');
    const ourAnswerHead = join(registryDirectory(store), 'head.json');
    const saved = await readFile(ourAnswerHead);
    await replaceFile(ourAnswerHead, await readFile(foreignHead));
    await expect(result(identity)).rejects.toMatchObject(corruption);
    await replaceFile(ourAnswerHead, saved);
    const manifest = join(registryDirectory(store), '..', 'manifest.json');
    await replaceFile(
      manifest,
      await readFile(
        join(registryDirectory(elsewhere.store), '..', 'manifest.json'),
      ),
    );
    await expect(
      registrySnapshotDigest(transcripts, 'chat'),
    ).rejects.toMatchObject(corruption);
  });

  it('rebuilds registry indexes from the stored segment bytes, never decoded text', async () => {
    const store = await settledRegistryScope();
    const transcripts = join(store.directory, 'transcripts');
    const failedIdentity = { chatId: 'chat', delegationId: SECRET_FAILED };
    const refused = {
      failure: {
        code: 'corruption',
        message: 'Delegation registry record failed to authenticate',
      },
    };
    const segment = segmentFile(store, SECRET_FAILED);
    const original = await readFile(segment);
    const index = join(registryDirectory(store, SECRET_FAILED), 'index');

    // A leading byte order mark, which UTF-8 decoding strips, is refused when
    // a missing locator is rebuilt, rather than indexed 3 bytes early.
    await rm(join(index, 'result', `${'0'.repeat(15)}1.json`));
    await replaceFile(
      segment,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), original]),
    );
    await expect(
      new DelegationRegistryStore(transcripts).result({
        ...failedIdentity,
        resultIndex: 1,
      }),
    ).rejects.toMatchObject(refused);
    await replaceFile(segment, original);

    // A stored byte swapped for a character whose Latin-1 encoding is that
    // byte again is refused when the index directory is rebuilt.
    const writer = new DelegationRegistryStore(transcripts);
    const generation: DelegationRegistryJournalEffect = {
      kind: 'delegation-generation',
      identity: failedIdentity,
      entry: {
        version: 1,
        kind: 'generation',
        ...failedIdentity,
        runGeneration: 2,
        createdAt: 4,
        store: 'stream',
        origin: { kind: 'follow_up' },
        executionMode: 'background',
      },
    };
    await writer.append('chat', [generation]);
    const at = original.indexOf(10) + 11;
    const swapped = Buffer.from(
      String.fromCharCode(0x100 + (original[at] ?? 0)),
      'utf8',
    );
    expect(swapped).toHaveLength(2);
    await replaceFile(
      segment,
      Buffer.concat([
        original.subarray(0, at),
        swapped,
        original.subarray(at + 1),
      ]),
    );
    await rm(index, { recursive: true });
    await expect(
      writer.checkpointChat([await writer.highWater(failedIdentity)]),
    ).rejects.toMatchObject(refused);
  });

  it('rebuilds registry indexes past a garbage line beyond the committed head', async () => {
    const store = await settledRegistryScope();
    const failedIdentity = { chatId: 'chat', delegationId: SECRET_FAILED };
    const segment = segmentFile(store, SECRET_FAILED);
    const committed = await readFile(segment);
    // An uncommitted tail record, newline-terminated but never sealed, and
    // no index to look anything up by: rebuilds stop at the head.
    await replaceFile(
      segment,
      Buffer.concat([committed, Buffer.from('not a sealed record\n')]),
    );
    await rm(join(registryDirectory(store, SECRET_FAILED), 'index'), {
      recursive: true,
    });
    const registration = {
      ...failedIdentity,
      runGeneration: 2,
      createdAt: 4,
      store: 'stream',
      origin: { kind: 'follow_up' },
      executionMode: 'background',
    } as const;

    // A pending generation is looked up again when the journal is replayed.
    const pending = await reload();
    await pending.registerGeneration(registration);
    pending.releaseJournal();
    const replayed = await reload();
    expect(
      await replayed.generation({ ...failedIdentity, runGeneration: 2 }),
    ).toMatchObject({ entry: { runGeneration: 2 } });
    await renameChat(replayed, 'chat', 'rename-after-registry-tail');
    await checkpoint(replayed);

    // The checkpoint truncated the tail and appended past the committed head.
    const rewritten = await readFile(segment);
    expect(rewritten.subarray(0, committed.length)).toEqual(committed);
    expect(rewritten.includes('not a sealed record')).toBe(false);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const reopened = await reload();
      expect(
        await reopened.result({ ...failedIdentity, resultIndex: 1 }),
      ).toMatchObject({ outcome: { error: { message: SECRET_ERROR } } });
      expect(
        await reopened.result({
          chatId: 'chat',
          delegationId: SECRET_DELEGATION,
          resultIndex: 1,
        }),
      ).toMatchObject({ answer: { kind: 'body' } });
      expect(
        await reopened.generation({ ...failedIdentity, runGeneration: 2 }),
      ).toMatchObject({ entry: { runGeneration: 2 } });
      reopened.releaseJournal();
    }
  });

  it('refuses legacy delegation logs in a sealed scope', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const log = new ChatTranscriptLog(join(store.directory, 'transcripts'));
    const run = { delegationId: SECRET_DELEGATION, runGeneration: 1 };
    await expect(log.delegations.append('chat', run, [])).rejects.toThrow(
      'A workflow chat scope keeps no legacy delegation logs',
    );
    // A valid legacy log, which an unsealed scope reads back, is never read
    // when planted where a sealed scope's legacy log would be.
    const item = {
      id: 'legacy-item',
      sequence: 0,
      occurredAt: 1,
      type: 'text',
      text: SECRET_DELEGATION,
    } as const;
    const plain = new ChatTranscriptLog(
      join(
        dataDir,
        'workspaces',
        'ws',
        'chat-storage-v2',
        'plain',
        'transcripts',
      ),
    );
    await plain.delegations.append('chat', run, [item]);
    expect(await plain.delegations.read('chat', run)).toEqual([item]);
    const planted = log.delegations.path('chat', run);
    await mkdir(join(planted, '..'), { recursive: true });
    await copyFile(plain.delegations.path('chat', run), planted);
    expect(await log.delegations.has('chat', run)).toBe(false);
    expect(await log.delegations.read('chat', run)).toEqual([]);
  });
  // Phase 01d4: a workflow scope's transcript artifacts, tool output and
  // visuals, and its staged visuals.
  const SECRET_OUTPUT = 'org-secret-tool-output';
  const SECRET_VISUAL = 'org-secret-visual-html';
  const VISUAL_ID = 'vis_0b9d4a3e-6f1c-4d2a-9e8b-5c7a1f2e3d4c';
  const CHUNK = 64 * 1024;
  const ENVELOPE = 33;

  /** UTF-8 tool output over four chunks, with multi-byte characters across their boundaries. */
  function utf8Output(marker = SECRET_OUTPUT): string {
    const line = `${marker} é€😀 line\n`;
    return line.repeat(Math.ceil((3 * CHUNK + 4000) / Buffer.byteLength(line)));
  }

  /**
   * UTF-16LE tool output (it holds a lone high surrogate): a surrogate pair
   * straddles the first chunk boundary, and a lone low surrogate starts the
   * second, so a range there looks back into the previous chunk.
   */
  function utf16Output(): string {
    return (
      '\ud800' +
      'x'.repeat(32766) +
      '😀' +
      'x'.repeat(32767) +
      '\udc00' +
      'y'.repeat(20_000) +
      SECRET_OUTPUT
    );
  }

  /** A visual over three chunks. */
  function visualHtml(marker = SECRET_VISUAL): string {
    const unit = `${marker} é `;
    return `<!doctype html><p>${unit.repeat(Math.ceil((2 * CHUNK + 5000) / Buffer.byteLength(unit)))}</p>`;
  }

  function toolRow(
    id: string,
    toolUseId: string,
    output: string,
    visualRef?: PersistedVisualReference,
  ): PersistedChatMessage {
    return {
      id,
      role: 'assistant',
      timestamp: 1,
      blocks: [
        {
          type: 'tool_result',
          toolUseId,
          toolName: 'Bash',
          output,
          isError: false,
          ...(visualRef ? { visualRef } : {}),
        },
      ],
    };
  }

  function outputRef(
    rows: readonly PersistedChatMessage[],
    id: string,
  ): PersistedToolOutputReference {
    const block = rows.find((row) => row.id === id)?.blocks[0];
    if (block?.type !== 'tool_result' || !block.fullOutputRef)
      throw new Error(`Missing tool output reference on ${id}`);
    return block.fullOutputRef;
  }

  /**
   * Every file under the scope's `transcripts/tool-output/` and
   * `transcripts/visuals/`: chunked envelopes of the plaintext length its
   * reference implies, holding none of `secrets`, and no temporary left.
   */
  async function expectSealedArtifacts(
    store: ChatStorageV2,
    secrets: readonly string[],
  ): Promise<string[]> {
    const transcripts = join(store.directory, 'transcripts');
    const names: string[] = [];
    for (const directory of ['tool-output', 'visuals'])
      for await (const path of files(join(transcripts, directory))) {
        const name = relative(transcripts, path).split(sep).join('/');
        names.push(name);
        const bytes = await readFile(path);
        expect([name, name.endsWith('.tmp')]).toEqual([name, false]);
        expect([name, isWorkflowSealedEnvelope(bytes)]).toEqual([name, true]);
        for (const secret of [...secrets, '<!doctype'])
          expect([name, bytes.includes(secret)]).toEqual([name, false]);
      }
    return names.sort();
  }

  type RangeResult =
    | { text: string; nextOffset?: number; byteLength: number }
    | { error: string };

  async function rangeOrError(
    read: () => Promise<{
      text: string;
      nextOffset?: number;
      byteLength: number;
    }>,
  ): Promise<RangeResult> {
    try {
      return await read();
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Plaintext transcript artifacts outside any workflow root: the oracle. */
  function plaintextArtifacts(): ChatTranscriptArtifacts {
    const artifacts = new ChatTranscriptArtifacts(
      join(dataDir, 'plaintext-oracle', 'transcripts'),
    );
    expect(artifacts.sealing.sealed).toBe(false);
    return artifacts;
  }

  /** A scope whose chat holds a UTF-8 and a UTF-16LE tool output and a visual. */
  async function artifactScope(id = scopeId): Promise<{
    store: ChatStorageV2;
    backend: ChatStateV2Backend;
    transcripts: string;
    utf8: PersistedToolOutputReference;
    utf16: PersistedToolOutputReference;
    visual: PersistedVisualReference;
  }> {
    const store = new ChatStorageV2(root, id);
    await store.migrate(scopeSource('chat'));
    const backend = new ChatStateV2Backend(store);
    await backend.load();
    const transcripts = join(store.directory, 'transcripts');
    const html = visualHtml();
    const content = await new ChatTranscriptLog(
      transcripts,
    ).artifacts.putVisual('chat', html);
    const visual: PersistedVisualReference = {
      version: 1,
      visualId: VISUAL_ID,
      ...content,
      mediaType: 'text/html',
      title: 'Secret view',
      maxHeight: 400,
    };
    await appendToolRows(backend, [
      toolRow('t1', 'tool-1', utf8Output()),
      toolRow('t2', 'tool-2', utf16Output(), visual),
    ]);
    const rows = (await backend.page('chat')).messages;
    return {
      store,
      backend,
      transcripts,
      utf8: outputRef(rows, 't1'),
      utf16: outputRef(rows, 't2'),
      visual,
    };
  }

  async function appendToolRows(
    backend: ChatStateV2Backend,
    rows: readonly PersistedChatMessage[],
    mutationId = 'tool-rows',
  ): Promise<void> {
    await backend.transact(
      () =>
        rows.map((row) => ({
          type: 'message.upserted' as const,
          chatId: 'chat',
          message: row,
        })),
      { source: 'automation', mutationId, chatIds: ['chat'] },
    );
  }

  /** Offsets at and around each chunk boundary of an artifact, and its ends. */
  function boundaryOffsets(byteLength: number): number[] {
    const offsets = new Set([0, 1, 2, 3, byteLength - 4, byteLength]);
    for (let boundary = CHUNK; boundary < byteLength; boundary += CHUNK)
      for (let delta = -6; delta <= 6; delta += 1)
        offsets.add(boundary + delta);
    return Array.from(offsets).filter(
      (offset) => offset >= 0 && offset <= byteLength,
    );
  }

  /** Installs a vault that records the index of each artifact chunk opened. */
  function countArtifactChunkOpens(): number[] {
    const vault = createWorkflowSealedStorage({
      keysFilePath: join(keysDir, 'workflow-vault-keys-v1.bin'),
      encryption,
    });
    const opened: number[] = [];
    setChatScopeSealedStorageForTesting({
      ...vault,
      open: (key, aad, envelope) => {
        if (aad.purpose === 'chat-artifact' && typeof aad.chunk === 'number')
          opened.push(aad.chunk);
        return vault.open(key, aad, envelope);
      },
    });
    return opened;
  }

  it('opens only the chunks a cold page read touches', async () => {
    const { transcripts, utf8, utf16, visual } = await artifactScope();
    const opened = countArtifactChunkOpens();
    expect(utf8.byteLength).toBeGreaterThan(3 * CHUNK);
    // A new store has no verified files cached, as after a restart.
    const cold = (): ChatTranscriptArtifacts =>
      new ChatTranscriptArtifacts(transcripts);
    const expected = plaintextArtifacts();
    expect(await expected.put('chat', utf8Output())).toEqual(utf8);
    expect(await expected.put('chat', utf16Output())).toEqual(utf16);
    for (const [ref, offset] of [
      [utf8, 2 * CHUNK - 3],
      [utf16, CHUNK + 2],
    ] as const) {
      opened.length = 0;
      expect(await cold().readRange('chat', ref, offset)).toEqual(
        await expected.readRange('chat', ref, offset),
      );
      expect(opened.length).toBeGreaterThan(0);
      expect(opened.length).toBeLessThanOrEqual(3);
    }
    // A UTF-16 page that starts on a lone low surrogate at the end of chunk 0
    // reads into chunk 2, then looks back into chunk 0, still cached.
    const lowSurrogate =
      '\ud800' + 'x'.repeat(CHUNK / 2 - 2) + '\udc00' + 'y'.repeat(CHUNK);
    const lookBack = await cold().put('chat', lowSurrogate);
    expect(lookBack).toEqual(await expected.put('chat', lowSurrogate));
    opened.length = 0;
    expect(await cold().readRange('chat', lookBack, CHUNK - 2)).toEqual(
      await expected.readRange('chat', lookBack, CHUNK - 2),
    );
    expect(opened).toEqual([0, 1, 2]);

    opened.length = 0;
    const page = await cold().readVisualRange('chat', visual, 0, 1024);
    expect(page.length).toBe(Math.min(1024, visual.byteLength));
    expect(opened).toEqual([0]);

    // A read at the end returns nothing but still authenticates the last
    // chunk, so a damaged envelope is refused there too.
    const last = Math.ceil(utf8.byteLength / CHUNK) - 1;
    opened.length = 0;
    expect(await cold().readRange('chat', utf8, utf8.byteLength)).toEqual(
      await expected.readRange('chat', utf8, utf8.byteLength),
    );
    expect(opened).toEqual([last]);
    opened.length = 0;
    await cold().readVisualRange('chat', visual, visual.byteLength, 1024);
    expect(opened).toEqual([Math.ceil(visual.byteLength / CHUNK) - 1]);
    const empty = await cold().put('chat', '');
    expect(empty.byteLength).toBe(0);
    opened.length = 0;
    expect(await cold().readRange('chat', empty, 0)).toEqual({
      text: '',
      byteLength: 0,
    });
    expect(opened).toEqual([0]);
    const emptyPath = join(
      transcripts,
      'tool-output',
      'chat',
      `${empty.artifactId}.txt`,
    );
    const damaged = await readFile(emptyPath);
    expect(damaged.byteLength).toBe(ENVELOPE);
    damaged[damaged.byteLength - 1] ^= 1;
    await replaceFile(emptyPath, damaged);
    await expect(cold().readRange('chat', empty, 0)).rejects.toThrow(
      'Tool output artifact failed integrity validation',
    );
  });

  it('reads a page of a sealed delegation answer without opening the whole answer', async () => {
    const { store, backend } = await delegationScope();
    await openDelegation(backend);
    await backend.commitChildStream(childTarget(), 'rows-1', [
      childRow(1, true),
    ]);
    const answer = `${SECRET_ANSWER}-${'a'.repeat(4 * CHUNK)}`;
    await backend.settleDelegationResult({
      target: childTarget(),
      settlementKey: `${SECRET_SETTLEMENT}-answer`,
      resultIndex: 1,
      outcome: { status: 'completed', finishedAt: 2 },
      finalChanges: [],
      answer: { role: 'final', text: answer },
    });
    await checkpoint(backend);
    const opened = countArtifactChunkOpens();
    const request = {
      chatId: 'chat',
      delegationId: SECRET_DELEGATION,
      resultIndex: 1,
      limit: 65_536,
    };
    const view = await openReplayedChatScope(
      { directory: store.directory, scopeId },
      assertChatStorageIndexes,
      { maxManifestVersion: 4 },
    );
    try {
      const page = await view.resultAnswerRange({
        ...request,
        offset: 2 * CHUNK - 3,
      });
      expect(page.text).toBe(answer.slice(2 * CHUNK - 3, 3 * CHUNK - 3));
      expect(opened.length).toBeGreaterThan(0);
      expect(opened.length).toBeLessThanOrEqual(3);
    } finally {
      await view.dispose();
    }
  });

  it('seals tool output and visuals in chunks and reads every range back', async () => {
    const { store, backend, transcripts, utf8, utf16, visual } =
      await artifactScope();
    const oracle = plaintextArtifacts();
    // Content addresses stay over the plaintext: the references are the ones
    // an unsealed scope publishes for the same content.
    expect(utf8).toEqual(await oracle.put('chat', utf8Output()));
    expect(utf16).toEqual(await oracle.put('chat', utf16Output()));
    expect(utf16.encoding).toBe('utf-16le');
    const html = Buffer.from(visualHtml(), 'utf8');
    expect(visual.byteLength).toBe(html.byteLength);
    expect(utf8.byteLength).toBeGreaterThan(3 * CHUNK);
    expect(utf16.byteLength).toBeGreaterThan(2 * CHUNK);

    const names = await expectSealedArtifacts(store, [
      SECRET_OUTPUT,
      SECRET_VISUAL,
    ]);
    expect(names).toEqual(
      [
        `tool-output/chat/${utf8.artifactId}.txt`,
        `tool-output/chat/${utf16.artifactId}.txt`,
        `visuals/chat/${visual.artifactId}.html`,
      ].sort(),
    );
    // Each chunk is its own envelope: the stored length is the plaintext's
    // plus one envelope's overhead per chunk.
    for (const [path, ref] of [
      [
        join(transcripts, 'tool-output', 'chat', `${utf8.artifactId}.txt`),
        utf8,
      ],
      [
        join(transcripts, 'tool-output', 'chat', `${utf16.artifactId}.txt`),
        utf16,
      ],
      [
        join(transcripts, 'visuals', 'chat', `${visual.artifactId}.html`),
        visual,
      ],
    ] as const)
      expect((await readFile(path)).byteLength).toBe(
        ref.byteLength + Math.ceil(ref.byteLength / CHUNK) * ENVELOPE,
      );

    // Each range of either output read through `reader` matches the
    // plaintext oracle, its refusals included: character splits, and a
    // UTF-16 range whose look-back reads the previous chunk.
    const expectOracleRanges = async (
      reader: ChatStateV2Backend,
      offsets: (byteLength: number) => number[],
      limits: readonly number[],
    ): Promise<void> => {
      for (const [toolUseId, messageId, ref] of [
        ['tool-1', 't1', utf8],
        ['tool-2', 't2', utf16],
      ] as const)
        for (const offset of offsets(ref.byteLength))
          for (const limit of limits)
            expect([
              offset,
              limit,
              await rangeOrError(() =>
                reader.toolOutput(
                  'chat',
                  messageId,
                  toolUseId,
                  ref,
                  offset,
                  limit,
                ),
              ),
            ]).toEqual([
              offset,
              limit,
              await rangeOrError(() =>
                oracle.readRange('chat', ref, offset, limit),
              ),
            ]);
    };
    // Every offset at and around each chunk boundary. Limits 4 and 5 are
    // short reads just before, across or just after it; 65_536 crosses it
    // and ends mid-chunk, or crosses the next one too. The range code is the
    // same after a restart, so the full matrix runs once.
    await expectOracleRanges(backend, boundaryOffsets, [4, 5, 65_536]);

    const check = async (reader: ChatStateV2Backend): Promise<void> => {
      // A row of that matrix around the first boundary, there for the
      // restored backend: a UTF-8 read across it, a UTF-8 continuation-byte
      // refusal, and the UTF-16 odd-offset and split-pair refusals. Both
      // outputs are longer than two chunks (asserted above).
      await expectOracleRanges(
        reader,
        () => [CHUNK - 1, CHUNK, CHUNK + 1],
        [4, 65_536],
      );
      expect(
        await rangeOrError(() =>
          reader.toolOutput('chat', 't2', 'tool-2', utf16, CHUNK, 64),
        ),
      ).toEqual({ error: 'Tool output offset splits a UTF-16 code unit' });
      expect(
        await reader.toolOutput('chat', 't2', 'tool-2', utf16, 2 * CHUNK, 4),
      ).toMatchObject({ text: '\udc00y' });

      // A full read, page by page, is the original output.
      for (const [toolUseId, messageId, ref, output] of [
        ['tool-1', 't1', utf8, utf8Output()],
        ['tool-2', 't2', utf16, utf16Output()],
      ] as const) {
        let text = '';
        let offset: number | undefined = 0;
        while (offset !== undefined) {
          const page: { text: string; nextOffset?: number } =
            await reader.toolOutput(
              'chat',
              messageId,
              toolUseId,
              ref,
              offset,
              65_536,
            );
          text += page.text;
          offset = page.nextOffset;
        }
        expect(text).toBe(output);
      }

      for (const [offset, limit] of [
        [0, 10],
        [CHUNK - 5, 10],
        [CHUNK, 70_000],
        [2 * CHUNK - 1, 3],
        [0, 1_048_576],
        [html.byteLength - 1, 10],
      ]) {
        const { bytes } = await reader.visual(
          'chat',
          't2',
          'tool-2',
          visual,
          offset,
          limit,
        );
        // Buffer.equals: toEqual walks a Buffer one byte at a time.
        const expected = html.subarray(offset, offset + limit);
        expect([
          offset,
          limit,
          bytes.byteLength,
          expected.equals(bytes),
        ]).toEqual([offset, limit, expected.byteLength, true]);
      }
    };
    await check(backend);

    const log = new ChatTranscriptLog(transcripts, undefined, {
      readOnly: true,
    });
    await log.artifacts.verify('chat', utf8);
    await log.artifacts.verify('chat', utf16);
    await log.artifacts.verifyVisual('chat', visual);

    // A new backend reads them back after a restart.
    const restored = new ChatStateV2Backend(new ChatStorageV2(root, scopeId));
    await restored.load();
    await check(restored);
  });

  it('streams a sealed body through sealed staging to the reference put publishes', async () => {
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat'));
    const transcripts = join(store.directory, 'transcripts');
    const { artifacts } = new ChatTranscriptLog(transcripts);
    const oracle = plaintextArtifacts();
    const directory = join(transcripts, 'tool-output', 'chat');
    // Staging holds the body's UTF-16LE code units, so the marker is looked
    // for in both encodings.
    const markers = [
      Buffer.from(SECRET_OUTPUT, 'utf8'),
      Buffer.from(SECRET_OUTPUT, 'utf16le'),
    ];
    for (const body of [utf8Output(), utf16Output()]) {
      expect(body.includes(SECRET_OUTPUT)).toBe(true);
      // Uneven chunks, empty ones, and a surrogate pair split between two.
      const pair = body.indexOf('😀');
      const cuts = [0, 7, pair + 1, pair + 1, 40_000, 100_001, body.length];
      let stagedChunks = 0;
      async function* chunks(): AsyncGenerator<string> {
        for (let index = 1; index < cuts.length; index += 1) {
          yield await Promise.resolve(body.slice(cuts[index - 1], cuts[index]));
          // No plaintext reaches the disk while the body is staged: each
          // staged file holds sealed chunks, back to back.
          for await (const path of files(directory)) {
            const bytes = await readFile(path);
            for (const marker of markers)
              expect([path, bytes.includes(marker)]).toEqual([path, false]);
            if (!path.endsWith('.tmp')) continue;
            const whole = Math.floor(bytes.byteLength / (CHUNK + ENVELOPE));
            for (let chunk = 0; chunk < whole; chunk += 1)
              expect([
                path,
                chunk,
                isWorkflowSealedEnvelope(
                  bytes.subarray(chunk * (CHUNK + ENVELOPE)),
                ),
              ]).toEqual([path, chunk, true]);
            stagedChunks = Math.max(stagedChunks, whole);
          }
        }
      }
      const ref = await artifacts.putStream('chat', chunks());
      // The checks above saw sealed staged chunks, not an empty file.
      expect(stagedChunks).toBeGreaterThan(1);
      expect(ref).toEqual(await oracle.put('chat', body));
      let text = '';
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const page: { text: string; nextOffset?: number } =
          await artifacts.readRange('chat', ref, offset, 65_536);
        text += page.text;
        offset = page.nextOffset;
      }
      expect(text).toBe(body);
    }
    // An empty body is still one envelope.
    const empty = await artifacts.putStream('chat', ['', '']);
    expect(empty).toEqual(await oracle.put('chat', ''));
    expect(
      (await readFile(join(directory, `${empty.artifactId}.txt`))).byteLength,
    ).toBe(ENVELOPE);
    expect(await artifacts.readRange('chat', empty)).toEqual({
      text: '',
      byteLength: 0,
    });
    await expectSealedArtifacts(store, [SECRET_OUTPUT]);
  });

  it('reseals an artifact copied to another chat and refuses a copy out of its scope', async () => {
    const { store, transcripts, utf8, visual } = await artifactScope();
    const { artifacts } = new ChatTranscriptLog(transcripts);
    await artifacts.copyToChat('chat', 'copy', utf8);
    await artifacts.copyArtifactToChat('chat', 'copy', {
      family: 'visual',
      reference: visual,
    });
    const source = join(
      transcripts,
      'tool-output',
      'chat',
      `${utf8.artifactId}.txt`,
    );
    const copy = join(
      transcripts,
      'tool-output',
      'copy',
      `${utf8.artifactId}.txt`,
    );
    // Resealed under the target chat, so the bytes differ but the length doesn't.
    expect(await readFile(copy)).not.toEqual(await readFile(source));
    expect((await readFile(copy)).byteLength).toBe(
      (await readFile(source)).byteLength,
    );
    const fresh = new ChatTranscriptLog(transcripts, undefined, {
      readOnly: true,
    }).artifacts;
    await fresh.verify('copy', utf8);
    await fresh.verifyVisual('copy', visual);
    const oracle = plaintextArtifacts();
    await oracle.put('chat', utf8Output());
    expect(await fresh.readRange('copy', utf8, CHUNK - 3, 64)).toEqual(
      await oracle.readRange('chat', utf8, CHUNK - 3, 64),
    );
    expect(
      (await fresh.readVisualRange('copy', visual, CHUNK - 2, 4)).bytes,
    ).toEqual(Buffer.from(visualHtml(), 'utf8').subarray(CHUNK - 2, CHUNK + 2));
    await expectSealedArtifacts(store, [SECRET_OUTPUT, SECRET_VISUAL]);

    // Another workflow scope and a plaintext scope each refuse the copy.
    const other = new ChatStorageV2(root, `wf-${randomUUID()}`);
    await other.migrate(scopeSource('chat'));
    for (const destination of [
      new ChatTranscriptLog(join(other.directory, 'transcripts')).artifacts,
      plaintextArtifacts(),
    ]) {
      await expect(
        artifacts.copyToChat('chat', 'chat', utf8, destination),
      ).rejects.toThrow(
        'A workflow chat scope only copies artifacts within itself',
      );
      await expect(
        artifacts.copyArtifactToChat(
          'chat',
          'chat',
          { family: 'visual', reference: visual },
          destination,
        ),
      ).rejects.toThrow(
        'A workflow chat scope only copies artifacts within itself',
      );
    }
    await expect(
      plaintextArtifacts().copyToChat(
        'chat',
        'chat',
        await plaintextArtifacts().put('chat', utf8Output()),
        artifacts,
      ),
    ).rejects.toThrow(
      'A workflow chat scope only copies artifacts within itself',
    );
  });

  it('refuses an artifact moved from another chat, scope or artifact, or with a chunk reordered, dropped or cut', async () => {
    const { transcripts, utf8, visual } = await artifactScope();
    const otherId = `wf-${randomUUID()}`;
    const other = await artifactScope(otherId);
    const { artifacts } = new ChatTranscriptLog(transcripts);
    // The same content in another chat of the scope, and another output of
    // the same length, so only authentication can tell them apart.
    await artifacts.put('elsewhere', utf8Output());
    const lookalike = await artifacts.put(
      'chat',
      utf8Output('org-secret-tool-0utput'),
    );
    expect(lookalike.byteLength).toBe(utf8.byteLength);
    // A tool output with a visual's bytes has the visual's address.
    const asToolOutput = await artifacts.put('chat', visualHtml());
    expect(asToolOutput.artifactId).toBe(visual.artifactId);

    const toolPath = (base: string, chatId: string, id: string): string =>
      join(base, 'tool-output', chatId, `${id}.txt`);
    const target = toolPath(transcripts, 'chat', utf8.artifactId);
    const visualPath = join(
      transcripts,
      'visuals',
      'chat',
      `${visual.artifactId}.html`,
    );
    const original = await readFile(target);
    const originalVisual = await readFile(visualPath);
    const chunk = (index: number): Buffer =>
      original.subarray(
        index * (CHUNK + ENVELOPE),
        (index + 1) * (CHUNK + ENVELOPE),
      );
    const refused = async (): Promise<void> => {
      // A new store, so no earlier verification is reused.
      const fresh = new ChatTranscriptLog(transcripts, undefined, {
        readOnly: true,
      }).artifacts;
      await expect(fresh.verify('chat', utf8)).rejects.toThrow(
        'Tool output artifact failed integrity validation',
      );
      await expect(fresh.readRange('chat', utf8, CHUNK, 64)).rejects.toThrow(
        'Tool output artifact failed integrity validation',
      );
    };
    for (const planted of [
      await readFile(toolPath(transcripts, 'elsewhere', utf8.artifactId)),
      await readFile(toolPath(other.transcripts, 'chat', utf8.artifactId)),
      await readFile(toolPath(transcripts, 'chat', lookalike.artifactId)),
      Buffer.concat([
        chunk(1),
        chunk(0),
        original.subarray(2 * (CHUNK + ENVELOPE)),
      ]),
      Buffer.concat([chunk(0), original.subarray(2 * (CHUNK + ENVELOPE))]),
      Buffer.concat([original, Buffer.from('x')]),
      original.subarray(0, original.byteLength - 1),
      original.subarray(0, 3 * (CHUNK + ENVELOPE)),
      Buffer.alloc(0),
    ]) {
      await replaceFile(target, planted);
      await refused();
    }
    await replaceFile(target, original);
    await new ChatTranscriptLog(transcripts, undefined, {
      readOnly: true,
    }).artifacts.verify('chat', utf8);

    // Each chunk opens only at its own index, for its own chat, scope,
    // family, artifact id and length; never as a staged chunk.
    const sealing = { scopeId, sealed: true };
    const first = await chatArtifactChunkCodec(
      sealing,
      'chat',
      'tool-output',
      utf8,
    )?.open(0, chunk(0));
    expect(first).toEqual(Buffer.from(utf8Output(), 'utf8').subarray(0, CHUNK));
    for (const [codec, index] of [
      [chatArtifactChunkCodec(sealing, 'chat', 'tool-output', utf8), 1],
      [chatArtifactChunkCodec(sealing, 'elsewhere', 'tool-output', utf8), 0],
      [
        chatArtifactChunkCodec(
          { scopeId: otherId, sealed: true },
          'chat',
          'tool-output',
          utf8,
        ),
        0,
      ],
      [chatArtifactChunkCodec(sealing, 'chat', 'visual', utf8), 0],
      [chatArtifactChunkCodec(sealing, 'chat', 'tool-output', lookalike), 0],
      [
        chatArtifactChunkCodec(sealing, 'chat', 'tool-output', {
          artifactId: utf8.artifactId,
          byteLength: utf8.byteLength + CHUNK,
        }),
        0,
      ],
      [chatStagedArtifactChunkCodec(sealing, 'chat', '.staged.tmp'), 0],
    ] as const)
      await expect(codec?.open(index, chunk(0))).rejects.toThrow(
        'Workflow sealed storage failed: authentication_failed',
      );

    // A visual planted from the same bytes stored as tool output, or from
    // another scope, or emptied, is refused as well.
    for (const planted of [
      await readFile(toolPath(transcripts, 'chat', asToolOutput.artifactId)),
      await readFile(
        join(other.transcripts, 'visuals', 'chat', `${visual.artifactId}.html`),
      ),
      Buffer.alloc(0),
    ]) {
      await replaceFile(visualPath, planted);
      await expect(
        new ChatTranscriptLog(transcripts, undefined, {
          readOnly: true,
        }).artifacts.readVisualRange('chat', visual, 0, 16),
      ).rejects.toThrow('Visual artifact failed integrity validation');
    }
    await replaceFile(visualPath, originalVisual);

    // Publishing the content again replaces a damaged file with a sealed one.
    await replaceFile(target, chunk(0));
    await artifacts.put('chat', utf8Output());
    expect(await readFile(target)).not.toEqual(chunk(0));
    await new ChatTranscriptLog(transcripts, undefined, {
      readOnly: true,
    }).artifacts.verify('chat', utf8);
    other.backend.releaseJournal();
  });

  it('keeps reachable sealed artifacts through maintenance and capture', async () => {
    const { store, backend, transcripts, utf8, utf16, visual } =
      await artifactScope();
    const orphan = await new ChatTranscriptLog(transcripts).artifacts.put(
      'chat',
      utf8Output('org-secret-orphan-output'),
    );
    for (let pass = 0; pass < 32; pass += 1)
      if ((await backend.maintainArtifacts('chat', 1024 * 1024)).complete)
        break;
    const names = await expectSealedArtifacts(store, [
      SECRET_OUTPUT,
      SECRET_VISUAL,
    ]);
    expect(names).not.toContain(`tool-output/chat/${orphan.artifactId}.txt`);
    expect(names).toEqual(
      [
        `tool-output/chat/${utf8.artifactId}.txt`,
        `tool-output/chat/${utf16.artifactId}.txt`,
        `visuals/chat/${visual.artifactId}.html`,
      ].sort(),
    );
    await backend.flush();

    // Capture copies the scope's reachable files byte for byte. Its
    // destination is the same workflow scope id in another data directory.
    const movedDataDir = await mkdtemp(
      join(tmpdir(), 'chat-storage-workflow-moved-'),
    );
    try {
      process.env.CANOPY_DATA_DIR = movedDataDir;
      resetResolvedCanopyDataDirForTests();
      const destination = new ChatStorageV2(
        getWorkflowAssistantChatsDir(),
        scopeId,
      );
      expect(destination.sealing).toEqual({ scopeId, sealed: true });
      await store.copyTo(destination);
      for (const name of names)
        expect(
          await readFile(
            join(destination.directory, 'transcripts', ...name.split('/')),
          ),
        ).toEqual(await readFile(join(transcripts, ...name.split('/'))));
      const moved = new ChatStateV2Backend(destination);
      await moved.load();
      const oracle = plaintextArtifacts();
      await oracle.put('chat', utf8Output());
      expect(
        await moved.toolOutput('chat', 't1', 'tool-1', utf8, CHUNK - 3, 8),
      ).toEqual(await oracle.readRange('chat', utf8, CHUNK - 3, 8));
      expect(
        Buffer.from(
          (await moved.visual('chat', 't2', 'tool-2', visual, 0, 32)).bytes,
        ),
      ).toEqual(Buffer.from(visualHtml(), 'utf8').subarray(0, 32));
    } finally {
      process.env.CANOPY_DATA_DIR = dataDir;
      resetResolvedCanopyDataDirForTests();
      await rm(movedDataDir, { recursive: true, force: true });
    }
  });

  it('seals staged visuals and refuses one moved from another scope', async () => {
    const stagingOf = (id: string): string =>
      join(root, 'chat-storage-v2', id, 'visual-staging');
    const staging = new VisualStagingStoreImpl(stagingOf(scopeId));
    const html = visualHtml();
    const sidecar = await staging.stage(
      { chatId: 'chat' },
      { visualId: VISUAL_ID, html, title: 'Secret view', maxHeight: 400 },
    );
    for await (const path of files(stagingOf(scopeId))) {
      const bytes = await readFile(path);
      expect(isWorkflowSealedEnvelope(bytes)).toBe(true);
      for (const secret of [
        SECRET_VISUAL,
        'Secret view',
        VISUAL_ID.slice(4),
        '"version"',
      ])
        expect(bytes.includes(secret)).toBe(false);
    }
    expect(
      await new VisualStagingStoreImpl(stagingOf(scopeId)).readCandidate(
        'chat',
        VISUAL_ID,
      ),
    ).toEqual({ sidecar, html });

    // The same visual staged in another scope doesn't open in this one.
    const otherId = `wf-${randomUUID()}`;
    await new VisualStagingStoreImpl(stagingOf(otherId)).stage(
      { chatId: 'chat' },
      { visualId: VISUAL_ID, html, title: 'Secret view', maxHeight: 400 },
    );
    const htmlFile = join(stagingOf(scopeId), `${VISUAL_ID}.html`);
    const ours = await readFile(htmlFile);
    await replaceFile(
      htmlFile,
      await readFile(join(stagingOf(otherId), `${VISUAL_ID}.html`)),
    );
    expect(
      await new VisualStagingStoreImpl(stagingOf(scopeId)).readCandidate(
        'chat',
        VISUAL_ID,
      ),
    ).toBeUndefined();
    await replaceFile(htmlFile, ours);
    const sidecarFile = join(stagingOf(scopeId), `${VISUAL_ID}.json`);
    await replaceFile(
      sidecarFile,
      await readFile(join(stagingOf(otherId), `${VISUAL_ID}.json`)),
    );
    expect(
      await new VisualStagingStoreImpl(stagingOf(scopeId)).readCandidate(
        'chat',
        VISUAL_ID,
      ),
    ).toBeUndefined();

    // A staged visual outside a workflow root keeps its plaintext bytes.
    const plainStaging = join(
      dataDir,
      'workspaces',
      'ws',
      'chat-storage-v2',
      'plain',
      'visual-staging',
    );
    await new VisualStagingStoreImpl(plainStaging).stage(
      { chatId: 'chat' },
      { visualId: VISUAL_ID, html, title: 'Secret view', maxHeight: 400 },
    );
    expect(
      await readFile(join(plainStaging, `${VISUAL_ID}.html`), 'utf8'),
    ).toBe(html);
  });

  /** Every file under `directory` that holds a marker, in UTF-8 or UTF-16LE. */
  async function plaintextFiles(
    directory: string,
    markers: readonly string[],
  ): Promise<string[]> {
    const found: string[] = [];
    for await (const path of files(directory)) {
      const bytes = await readFile(path);
      if (
        markers.some(
          (marker) =>
            bytes.includes(Buffer.from(marker, 'utf8')) ||
            bytes.includes(Buffer.from(marker, 'utf16le')),
        )
      )
        found.push(relative(directory, path));
    }
    return found;
  }

  it('writes, reloads and archives a chat across restarts with no plaintext under the data directory', async () => {
    const firstText = 'org-secret-first-user-message';
    const markers = [SECRET_TITLE, SECRET_RENAME, SECRET_ROW, firstText];
    let decryptCalls = 0;
    const restartEncryption: WorkflowVaultEncryptionPort = {
      ...encryption,
      decrypt: (ciphertext: Buffer): string => {
        decryptCalls += 1;
        return encryption.decrypt(ciphertext);
      },
    };
    const reloadWithFreshVault = async (): Promise<ChatStateV2Backend> => {
      installVault(restartEncryption);
      const beforeReload = decryptCalls;
      const backend = await reload();
      expect(decryptCalls).toBeGreaterThan(beforeReload);
      return backend;
    };
    const store = new ChatStorageV2(root, scopeId);
    await store.migrate(scopeSource('chat', firstText), undefined, {
      retainLegacy: true,
    });
    const backend = new ChatStateV2Backend(store, {
      deltaJournal: {},
      enableFormat4: true,
    });
    await backend.load();
    expect(await backend.promoteToDeltaJournal()).toBe(true);
    expect(await backend.promoteToFormat4()).toBe(true);
    await appendRows(backend, 'restart-rows', rows);
    await renameChat(backend, 'chat', 'restart-rename');
    await backend.flush();
    backend.releaseJournal();
    // A plaintext scope beside it proves the sweep below sees plaintext.
    const plain = new ChatStorageV2(join(dataDir, 'workspaces', 'ws'), 'plain');
    await plain.migrate(scopeSource('chat', firstText));
    expect(await plaintextFiles(plain.directory, markers)).not.toEqual([]);
    await rm(join(dataDir, 'workspaces'), { recursive: true, force: true });
    // Nothing written before the first restart is plaintext either.
    expect(await plaintextFiles(dataDir, markers)).toEqual([]);

    const reloaded = await reloadWithFreshVault();
    expect(await titles(reloaded)).toEqual([SECRET_RENAME]);
    expect((await reloaded.page('chat')).messages).toEqual([
      message('m0', firstText, 'user'),
      ...rows,
    ]);
    await reloaded.transact(
      (current) => {
        const tab = current.tabsFile.tabs.find((each) => each.id === 'chat');
        if (!tab) throw new Error('Missing chat');
        return [
          { type: 'tab.removed', tabId: 'chat' },
          {
            type: 'archive.upserted',
            entry: { tab, archivedAt: '2026-11-30', turnCount: 1 },
          },
        ];
      },
      {
        source: 'automation',
        mutationId: 'restart-archive',
        chatIds: ['chat'],
      },
    );
    expect(await reloaded.checkpointPendingJournal()).toBe(true);
    await reloaded.flush();
    reloaded.releaseJournal();

    const restarted = await reloadWithFreshVault();
    const state = await restarted.state();
    expect(state.tabsFile.tabs).toEqual([]);
    expect(state.archivesFile.archived.map((entry) => entry.tab.title)).toEqual(
      [SECRET_RENAME],
    );
    expect((await restarted.page('chat')).messages).toEqual([
      message('m0', firstText, 'user'),
      ...rows,
    ]);
    restarted.releaseJournal();
    expect(await store.format()).toBe('v4');

    expect(await plaintextFiles(dataDir, markers)).toEqual([]);
  });

  it('reads a sealed scope discovery index through the codec in main', async () => {
    const versionTwo = new ChatStorageV2(root, scopeId);
    await versionTwo.migrate(scopeSource('chat'));
    const v2 = await readChatStorageDiscoveryIndex(root, scopeId);
    expect(v2.tabs.map((tab) => tab.title)).toEqual([SECRET_TITLE]);
    expect(v2.pendingJournal).toBe(false);

    const journaled = await journaledScope(`wf-${randomUUID()}`);
    const v4 = await readChatStorageDiscoveryIndex(
      root,
      journaled.sealing.scopeId,
    );
    expect(v4.tabs.map((tab) => tab.title)).toEqual([SECRET_MESSAGE]);
    expect(v4.pendingJournal).toBe(true);

    // An envelope of another scope's manifest doesn't open as this one's.
    await copyFile(journaled.manifestPath, versionTwo.manifestPath);
    await expect(
      readChatStorageDiscoveryIndex(root, scopeId),
    ).rejects.toThrow();

    // A worker has no sealed storage and refuses without reading plaintext.
    setChatScopeSealedStorageForTesting(null);
    await expect(
      readChatStorageDiscoveryIndex(root, journaled.sealing.scopeId),
    ).rejects.toThrow('Workflow assistant chat storage is not available here');
  });

  it('skips a sealed scope in the interrupted work scan, which runs in a worker', async () => {
    await journaledScope();
    // An ordinary scope with the same id elsewhere is still scanned.
    const plainRoot = join(dataDir, 'workspaces', 'ws');
    await new ChatStorageV2(plainRoot, scopeId).migrate(scopeSource('chat'));
    // A pending metadata transaction makes it a recovery candidate.
    await writeFile(
      join(plainRoot, 'chat-storage-v2', scopeId, 'metadata-journal.jsonl'),
      '{}\n',
    );
    setChatScopeSealedStorageForTesting(null);
    const scan = await scanInterruptedWork(
      [dataDir, join(dataDir, 'workspaces')],
      join(dataDir, 'none'),
      root,
    );
    expect(scan.errors).toEqual([]);
    expect(scan.chatScopes).toEqual([{ projectId: 'ws', worktreeId: scopeId }]);
  });

  it('skips sealed legacy names in the interrupted work scan', async () => {
    const secret = 'org-secret-legacy-workflow-scope';
    const legacyScopeId = `wf-${randomUUID()}`;
    const activeTurn = {
      type: 'turn_timer',
      completedAt: null,
      pausedAt: null,
      resumedAt: null,
      secret,
    };
    await mkdir(join(root, 'chats'), { recursive: true });
    await mkdir(join(root, 'chat-journals'), { recursive: true });
    await writeFile(
      join(root, 'chats', `${legacyScopeId}.json`),
      JSON.stringify({
        tabs: [
          {
            id: 'legacy-chat',
            title: secret,
            messages: [{ blocks: [activeTurn] }],
          },
        ],
      }),
    );
    await writeFile(
      join(root, 'chat-journals', `${legacyScopeId}.jsonl`),
      `${JSON.stringify({
        secret,
        mutations: [
          {
            type: 'runtime.patched',
            chatId: 'legacy-chat',
            runtime: { status: 'streaming' },
          },
        ],
      })}\n`,
    );

    const scan = await scanInterruptedWork(
      [dataDir],
      join(dataDir, 'none'),
      root,
    );
    expect(scan.errors).toEqual([]);
    expect(scan.chatScopes).not.toContainEqual({
      projectId: 'workflow-assistant-chats-v1',
      worktreeId: legacyScopeId,
    });
  });

  it('fails closed on sealed scope ids when the workflow root is omitted', async () => {
    const sealedCanonicalId = `wf-${randomUUID()}`;
    await journaledScope(sealedCanonicalId);
    await mkdir(join(root, 'chats'), { recursive: true });
    await mkdir(join(root, 'chat-journals'), { recursive: true });
    const legacySealedId = `wf-legacy-${randomUUID()}`;
    const activeTurn = {
      type: 'turn_timer',
      completedAt: null,
      pausedAt: null,
      resumedAt: null,
    };
    await writeFile(
      join(root, 'chats', `${legacySealedId}.json`),
      JSON.stringify({
        tabs: [
          {
            id: 'legacy-sealed-chat',
            messages: [{ blocks: [activeTurn] }],
          },
        ],
      }),
    );
    const ordinaryId = 'ordinary';
    await writeFile(
      join(root, 'chats', `${ordinaryId}.json`),
      JSON.stringify({
        tabs: [{ id: 'ordinary-chat', messages: [{ blocks: [activeTurn] }] }],
      }),
    );

    const scan = await scanInterruptedWork([dataDir], join(dataDir, 'none'));
    expect(scan.errors).toEqual([]);
    expect(scan.chatScopes).toEqual([
      { projectId: 'workflow-assistant-chats-v1', worktreeId: ordinaryId },
    ]);
    expect(scan.chatScopes).not.toContainEqual({
      projectId: 'workflow-assistant-chats-v1',
      worktreeId: sealedCanonicalId,
    });
    expect(scan.chatScopes).not.toContainEqual({
      projectId: 'workflow-assistant-chats-v1',
      worktreeId: legacySealedId,
    });
  });

  it('starts interrupted-work scans with all roots and the sealed workflow root', () => {
    expect(interruptedWorkScanStartMessage('x')).toEqual({
      roots: [getWorkspacesRootDir(), getAppWorkspacesRootDir()],
      executionsDir: 'x',
      workflowAssistantChatsDir: getWorkflowAssistantChatsDir(),
    });
  });

  it('skips sealed pipeline-editor scopes during startup stream repair discovery', async () => {
    const worktreeData = join(
      getAppWorkspacesRootDir(),
      PIPELINE_EDITOR_PROJECT_ID,
      'worktree-data',
    );
    await mkdir(getWorkspacesRootDir(), { recursive: true });
    await mkdir(worktreeData, { recursive: true });
    // A `runs` path that is a file, not a directory, fails discovery for any
    // scope it reads.
    const brokenRuns = async (worktreeId: string): Promise<void> => {
      await mkdir(join(worktreeData, worktreeId, 'delegation'), {
        recursive: true,
      });
      await writeFile(
        join(worktreeData, worktreeId, 'delegation', 'runs'),
        SECRET_MESSAGE,
      );
    };
    const failures = async (): Promise<number> =>
      (await discoverStartupStreamRepairScopes()).failed;
    const baseline = await failures();

    // An ordinary scope's runs are read, so the broken one is a failure.
    await brokenRuns('ordinary');
    expect(await failures()).toBe(baseline + 1);

    // A sealed workflow scope's runs are never read: no new failure, and the
    // scope is never offered for repair.
    await brokenRuns(scopeId);
    const discovery = await discoverStartupStreamRepairScopes();
    expect(discovery.failed).toBe(baseline + 1);
    expect(discovery.scopes.map((scope) => scope.worktreeId)).not.toContain(
      scopeId,
    );
  });

  it('leaves a sealed scope out of a feedback bundle without reading it', async () => {
    const store = await journaledScope();
    await mkdir(join(root, 'chats'), { recursive: true });
    await writeFile(
      join(root, 'chats', `${scopeId}.json`),
      JSON.stringify({ tabs: [{ id: 'chat', title: SECRET_TITLE }] }),
    );
    const builder = new FeedbackBundleBuilder();
    await feedbackChatDetailsForTests.includeCanonicalChatDetails(
      builder,
      root,
      scopeId,
    );
    await feedbackChatDetailsForTests.addLegacyChatTabsIfCurrent(
      builder,
      root,
      scopeId,
      join(root, 'chats', `${scopeId}.json`),
    );
    expect(builder.includedFiles()).toEqual([]);
    const zipPath = (path: string): string =>
      relative(dataDir, path).split(sep).join('/');
    expect(builder.skippedFiles()).toEqual(
      expect.arrayContaining([
        { path: zipPath(store.manifestPath), reason: 'policy-excluded' },
        { path: zipPath(store.directory), reason: 'policy-excluded' },
        {
          path: zipPath(join(root, 'chats', `${scopeId}.json`)),
          reason: 'policy-excluded',
        },
      ]),
    );

    // An ordinary scope with the same id keeps its evidence.
    const plainRoot = join(dataDir, 'workspaces', 'ws');
    const plain = new ChatStorageV2(plainRoot, scopeId);
    await plain.migrate(scopeSource('chat'));
    const plainBuilder = new FeedbackBundleBuilder();
    await feedbackChatDetailsForTests.includeCanonicalChatDetails(
      plainBuilder,
      plainRoot,
      scopeId,
    );
    expect(plainBuilder.includedFiles()).toContain(zipPath(plain.manifestPath));
  });

  it('never offers a sealed scope to the format 4 sweep', async () => {
    await journaledScope();
    const plain = new ChatStorageV2(join(dataDir, 'workspaces', 'ws'), 'plain');
    await plain.migrate(scopeSource('chat'));
    const read: ChatScopeSealing[] = [];
    const inventory = await listChatFormat4SweepCandidates(
      dataDir,
      resolveChatFormat4SweepStore,
      {
        readFormat: (store) => {
          read.push(store.sealing);
          return store.format();
        },
      },
    );
    expect(inventory.unmapped).toBe(0);
    expect(inventory.candidates.map((candidate) => candidate.scope)).toEqual([
      { projectId: 'ws', worktreeId: 'plain' },
    ]);
    expect(read).toEqual([{ scopeId: 'plain', sealed: false }]);
  });
});

// CAN-8244 phase 01f1: a workflow assistant scope is served only while the
// owner pinned in its registry entry is the selected owner. Chat IPC, the
// `core.chat.*` adapters and agent-to-chat orchestration all read and write
// through the guarded chat state port; owner resolution uses the pinned
// owner, never live navigation.
describe('workflow assistant scope access', () => {
  const ORG_A = 'org:3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718';
  const ORG_A_ID = '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718';
  const SCOPE = 'wf-7c1e2d3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
  const UNKNOWN_SCOPE = 'wf-0d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6';
  let selected: WorkspaceContext | null;
  let pinnedReads: string[];

  beforeEach(() => {
    selected = { kind: 'personal' };
    pinnedReads = [];
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: (scopeId) => {
        pinnedReads.push(scopeId);
        return Promise.resolve(
          scopeId === SCOPE ? parseWorkspaceContext(ORG_A) : null,
        );
      },
      selectedOwner: () => Promise.resolve(selected),
    });
  });

  afterEach(() => setWorkflowScopeOwnerSourcesForTesting(null));

  const orgA = (): WorkspaceContext => ({
    kind: 'organization',
    organizationId: ORG_A_ID,
  });

  it('streams core.chat.events of a workflow scope only to its pinned owner', async () => {
    setWorkflowScopeSelectedOwnerReader(() => selected);
    try {
      type Handler = Parameters<typeof withVisibleWorkflowChatEvents>[0];
      type Sink = Parameters<Handler>[2];
      type Item = Parameters<Sink['emit']>[0];
      const item = (worktreeId: string, revision: number): Item => ({
        schemaVersion: 1,
        eventId: `event-${worktreeId}-${revision}`,
        occurredAt: '2026-12-02T00:00:00.000Z',
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId,
        baseRevision: revision - 1,
        revision,
        changes: [],
      });
      let opened: Sink | null = null;
      const events = withVisibleWorkflowChatEvents(
        (_params, _context, sink) => {
          opened = sink;
          return Promise.resolve((): void => undefined);
        },
      );
      const contextFor = (clientInstanceId: string): CanopyHandlerContext => ({
        requestId: 'request-1',
        caller: {
          principalId: 'local',
          clientInstanceId,
          authorityId: 'local-desktop',
          interfaceKind: 'desktop',
          grants: ['core.chat.read'],
        },
        metadata: {},
        signal: new AbortController().signal,
      });
      const delivered: Item[] = [];
      let endCode: string | undefined;
      let sequence = 0;
      const sink: Sink = {
        emit: (value, onCursorAssigned) => {
          delivered.push(value);
          sequence += 1;
          const cursor = { daemonEpoch: 'epoch', sequence };
          onCursorAssigned?.(cursor);
          return cursor;
        },
        emitAt: (cursor, value) => {
          delivered.push(value);
          return cursor;
        },
        end: (_outcome, error) => {
          endCode = error?.code ?? 'ended';
        },
        endAt: () => undefined,
      };
      const openSink = (): Sink => {
        if (opened === null) throw new Error('Stream not opened');
        return opened;
      };
      const scoped = {
        scope: { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: SCOPE },
      };

      // Another owner cannot open the scope's stream.
      await expect(
        events(scoped, contextFor('renderer'), sink),
      ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
      expect(opened).toBeNull();

      // The pinned owner's stream ends with snapshotRequired once another
      // owner is selected, so the client reads a checked snapshot again.
      selected = orgA();
      await events(scoped, contextFor('renderer'), sink);
      const at = { daemonEpoch: 'epoch', sequence: 1 };
      expect(openSink().emitAt(at, item(SCOPE, 1))).toEqual(at);
      selected = { kind: 'personal' };
      expect(
        openSink().emitAt({ ...at, sequence: 2 }, item(SCOPE, 2)),
      ).toBeNull();
      expect(endCode).toBe('core.chat.snapshotRequired');
      expect(delivered).toEqual([item(SCOPE, 1)]);

      // A stream of every scope leaves out the hidden scope's events.
      delivered.length = 0;
      endCode = undefined;
      await events({ scope: 'all' }, contextFor('renderer'), sink);
      expect(openSink().emit(item(SCOPE, 3))).toBeNull();
      const pastHidden = openSink().emit(item('wt-1', 1));
      expect(pastHidden).not.toBeNull();
      expect(delivered).toEqual([item('wt-1', 1)]);
      // Having left an event out, the stream is bound to its owner: it ends
      // once org A is selected, and its cursor does not resume under org A,
      // which would skip the event org A may now see.
      selected = orgA();
      expect(openSink().emit(item(SCOPE, 4))).toBeNull();
      expect(endCode).toBe('core.chat.snapshotRequired');
      expect(delivered).toEqual([item('wt-1', 1)]);
      endCode = undefined;
      opened = null;
      await events(
        { scope: 'all', cursor: pastHidden },
        contextFor('renderer'),
        sink,
      );
      expect(endCode).toBe('core.chat.snapshotRequired');
      expect(opened).toBeNull();
      // A stream that left nothing out is not bound to an owner.
      endCode = undefined;
      delivered.length = 0;
      await events({ scope: 'all' }, contextFor('renderer'), sink);
      expect(openSink().emit(item(SCOPE, 5))).not.toBeNull();
      selected = { kind: 'personal' };
      expect(openSink().emit(item('wt-1', 2))).not.toBeNull();
      expect(endCode).toBeUndefined();
      expect(delivered).toEqual([item(SCOPE, 5), item('wt-1', 2)]);
      // It binds at its first left-out event, to the owner selected then:
      // opened under org A, hiding org A's event under Personal binds it to
      // Personal, so switching back to org A ends it.
      endCode = undefined;
      selected = orgA();
      await events({ scope: 'all' }, contextFor('renderer'), sink);
      selected = { kind: 'personal' };
      expect(openSink().emit(item(SCOPE, 6))).toBeNull();
      expect(endCode).toBeUndefined();
      selected = orgA();
      expect(openSink().emit(item('wt-1', 3))).toBeNull();
      expect(endCode).toBe('core.chat.snapshotRequired');

      // Main's legacy chat push is filtered at window delivery instead.
      selected = { kind: 'personal' };
      delivered.length = 0;
      await events(
        { scope: 'all' },
        contextFor('electron-main-chat-push'),
        sink,
      );
      expect(openSink()).toBe(sink);
      // So is the Orchestrator's reaction to Bot chat initiations, in main.
      opened = null;
      await events(
        { scope: 'all' },
        contextFor('electron-main-initiated-presentation'),
        sink,
      );
      expect(openSink()).toBe(sink);
    } finally {
      setWorkflowScopeSelectedOwnerReader(null);
    }
  });

  it('keeps a bounded set of scopes the registry does not know', async () => {
    const settle = (): Promise<void> =>
      new Promise((resolve) => setImmediate(resolve));
    const visible = (worktreeId: string): boolean =>
      isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, worktreeId);
    expect(visible(UNKNOWN_SCOPE)).toBe(false);
    await settle();
    expect(visible(UNKNOWN_SCOPE)).toBe(false);
    expect(pinnedReads).toEqual([UNKNOWN_SCOPE]);
    // Made-up ids evict the oldest unknown scope rather than growing.
    for (let index = 0; index < 256; index += 1) visible(`wf-${randomUUID()}`);
    await settle();
    pinnedReads = [];
    expect(visible(UNKNOWN_SCOPE)).toBe(false);
    expect(pinnedReads).toEqual([UNKNOWN_SCOPE]);
  });

  it('serves a workflow scope only to its pinned owner', async () => {
    const check = (worktreeId: string): Promise<void> =>
      assertWorkflowChatScopeAccess(PIPELINE_EDITOR_PROJECT_ID, worktreeId);
    await expect(check(SCOPE)).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
    selected = orgA();
    await expect(check(SCOPE)).resolves.toBeUndefined();
    selected = {
      kind: 'organization',
      organizationId: ORG_A_ID.toUpperCase(),
    };
    await expect(check(SCOPE)).resolves.toBeUndefined();
    selected = {
      kind: 'organization',
      organizationId: '00000000-0000-4000-8000-000000000000',
    };
    await expect(check(SCOPE)).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
    // An unknown or retired scope, or an unreadable selection, is refused.
    selected = orgA();
    await expect(check(UNKNOWN_SCOPE)).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
    selected = null;
    await expect(check(SCOPE)).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
    // Every other scope is never looked up.
    pinnedReads = [];
    await expect(
      assertWorkflowChatScopeAccess(
        PIPELINE_EDITOR_PROJECT_ID,
        'pipeline-editor',
      ),
    ).resolves.toBeUndefined();
    await expect(
      assertWorkflowChatScopeAccess('code-ws', SCOPE),
    ).resolves.toBeUndefined();
    expect(pinnedReads).toEqual([]);
  });

  it('guards every chat state port read and command of a workflow scope', async () => {
    const calls: string[] = [];
    const scope = { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: SCOPE };
    const found: ChatTranscriptSearchResult = { matches: [], totalCount: 7 };
    let switchOwnerDuringRead = false;
    const unused = (): Promise<never> => Promise.reject(new Error('unused'));
    const inner: ChatStateCommandPort = {
      searchTranscript: (request) => {
        calls.push(`search:${request.worktreeId}`);
        if (switchOwnerDuringRead) selected = { kind: 'personal' };
        return Promise.resolve(found);
      },
      getState: unused,
      getTranscriptPage: unused,
      readToolOutput: unused,
      readVisual: unused,
      command: (request): Promise<ChatCommandResult> => {
        calls.push(`command:${request.worktreeId}`);
        return Promise.resolve({
          commandId: request.commandId,
          revision: 1,
          outcome: 'applied',
        });
      },
      subscribe: (listener) => {
        subscribed.push(listener);
        return unsubscribe;
      },
    };
    const subscribed: unknown[] = [];
    const unsubscribe = (): void => undefined;
    const port = guardWorkflowChatStatePort(inner);
    // Subscriptions are forwarded unchanged; their filtering is phase 01f2.
    const listener = (): void => undefined;
    expect(port.subscribe(listener)).toBe(unsubscribe);
    expect(subscribed).toEqual([listener]);
    const search = (
      projectId: string,
      worktreeId: string,
    ): Promise<ChatTranscriptSearchResult> =>
      port.searchTranscript({
        projectId,
        worktreeId,
        chatId: 'chat-1',
        query: 'org',
        requestId: 'search-1',
      });
    const command: ChatCommandRequest = {
      schemaVersion: 1,
      commandId: 'cmd-1',
      ...scope,
      command: { type: 'chat.mark_all_archives_read' },
    };

    // Another owner reaches neither the read nor the command.
    await expect(
      search(PIPELINE_EDITOR_PROJECT_ID, SCOPE),
    ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
    await expect(port.command(command)).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
    expect(calls).toEqual([]);

    // The pinned owner is served.
    selected = orgA();
    await expect(search(PIPELINE_EDITOR_PROJECT_ID, SCOPE)).resolves.toEqual(
      found,
    );
    await expect(port.command(command)).resolves.toMatchObject({
      outcome: 'applied',
    });
    expect(calls).toEqual([`search:${SCOPE}`, `command:${SCOPE}`]);

    // An owner switch during a read returns nothing.
    switchOwnerDuringRead = true;
    await expect(
      search(PIPELINE_EDITOR_PROJECT_ID, SCOPE),
    ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);

    // Every other scope passes straight through.
    selected = { kind: 'personal' };
    switchOwnerDuringRead = false;
    await expect(search('code-ws', 'wt-1')).resolves.toEqual(found);
  });

  it('reads the selected owner after the registry lookup finishes', async () => {
    selected = orgA();
    let finishLookup: () => void = () => undefined;
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: () =>
        new Promise((resolve) => {
          finishLookup = (): void => resolve(parseWorkspaceContext(ORG_A));
        }),
      selectedOwner: () => Promise.resolve(selected),
    });
    const check = assertWorkflowChatScopeAccess(
      PIPELINE_EDITOR_PROJECT_ID,
      SCOPE,
    );
    // The user switches to Personal while the registry is still read.
    selected = { kind: 'personal' };
    finishLookup();
    await expect(check).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
  });

  it('issues the commands of one workflow scope to the port in admission order', async () => {
    selected = orgA();
    const gates: Array<() => void> = [];
    let lookup = 0;
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: () => {
        lookup += 1;
        // The first command's owner check finishes last.
        return lookup === 1
          ? new Promise((resolve) => {
              gates.push((): void => resolve(parseWorkspaceContext(ORG_A)));
            })
          : Promise.resolve(parseWorkspaceContext(ORG_A));
      },
      selectedOwner: () => Promise.resolve(selected),
    });
    const issued: string[] = [];
    const unused = (): Promise<never> => Promise.reject(new Error('unused'));
    const port = guardWorkflowChatStatePort({
      searchTranscript: unused,
      getState: unused,
      getTranscriptPage: unused,
      readToolOutput: unused,
      readVisual: unused,
      command: (request): Promise<ChatCommandResult> => {
        issued.push(request.commandId);
        return Promise.resolve({
          commandId: request.commandId,
          revision: issued.length,
          outcome: 'applied',
        });
      },
      subscribe: (): (() => void) => () => undefined,
    });
    const command = (commandId: string): ChatCommandRequest => ({
      schemaVersion: 1,
      commandId,
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: SCOPE,
      command: { type: 'chat.mark_all_archives_read' },
    });
    const first = port.command(command('first'));
    const second = port.command(command('second'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(issued).toEqual([]);
    gates[0]?.();
    await Promise.all([first, second]);
    expect(issued).toEqual(['first', 'second']);
  });

  it('resolves a workflow scope owner from its pinned registry entry', async () => {
    // Live navigation is Personal; the pinned owner wins.
    await expect(
      resolveWorkOwner(
        { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: SCOPE },
        { kind: 'personal' },
      ),
    ).resolves.toEqual({ kind: 'organization', organizationId: ORG_A_ID });
    await expect(
      resolveWorkOwner(
        { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: UNKNOWN_SCOPE },
        orgA(),
      ),
    ).rejects.toThrow('no pinned owner');
    await expect(
      resolveProjectSavedOwner({
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: SCOPE,
      }),
    ).resolves.toEqual({ kind: 'organization', organizationId: ORG_A_ID });
    await expect(
      resolveProjectSavedOwner({
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: UNKNOWN_SCOPE,
      }),
    ).resolves.toEqual({ kind: 'unknown' });
  });
});

describe('the installed chat state port', () => {
  afterEach(() => {
    setChatStateCommandPort(null);
    setWorkflowScopeOwnerSourcesForTesting(null);
  });

  it('is always the guarded port', async () => {
    const SCOPE = 'wf-1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: () =>
        Promise.resolve({
          kind: 'organization',
          organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
        }),
      selectedOwner: () => Promise.resolve({ kind: 'personal' }),
    });
    const searched: string[] = [];
    const unused = (): Promise<never> => Promise.reject(new Error('unused'));
    const inner: ChatStateCommandPort = {
      searchTranscript: (request) => {
        searched.push(request.worktreeId);
        return Promise.resolve({ matches: [], totalCount: 0 });
      },
      getState: unused,
      getTranscriptPage: unused,
      readToolOutput: unused,
      readVisual: unused,
      command: unused,
      subscribe: () => () => undefined,
    };
    setChatStateCommandPort(inner);
    const installed = getChatStateCommandPort();
    if (!installed) throw new Error('No port installed');
    await expect(
      installed.searchTranscript({
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: SCOPE,
        chatId: 'chat-1',
        query: 'org',
        requestId: 'search-1',
      }),
    ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
    expect(searched).toEqual([]);
    // Installing the guarded port again keeps the same object.
    expect(guardWorkflowChatStatePort(installed)).toBe(installed);
    setChatStateCommandPort(installed);
    expect(getChatStateCommandPort()).toBe(installed);
  });
});

// The handler behind pipeline-editor:resolve-workflow-chat-scope
// (IPC_CHANNELS.pipelineEditorResolveWorkflowChatScope), over a sealed
// registry.
describe('workflow chat scope resolution (phase 01g1)', () => {
  const ORG_A: WorkspaceContext = {
    kind: 'organization',
    organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
  };
  const ORG_A_KEY = 'org:3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718';
  let dir: string;
  let sealedStorage: ReturnType<typeof createWorkflowSealedStorage>;
  let registry: WorkflowChatRegistry;
  let selectedOwners: Array<WorkspaceContext | null>;
  // The selection's revision per read, like selectedOwners.
  let selectionRevisions: number[];
  // Each read takes the next queued owner, then the last one stays.
  const selectNext = (): WorkspaceContext | null =>
    selectedOwners.length > 1
      ? (selectedOwners.shift() ?? null)
      : (selectedOwners[0] ?? null);
  // Stored owners of the local user pipelines the cases open.
  let userPipelineOwners: Record<string, UserPipelineOwnership>;
  // Whether stored owners reach disk; false while the flush fails.
  let ownersDurable: boolean;
  const userPipelines: UserPipelineOwners = {
    read: (pipelineId) =>
      Object.prototype.hasOwnProperty.call(userPipelineOwners, pipelineId)
        ? userPipelineOwners[pipelineId]
        : 'missing',
    bindUnowned: (pipelineId, owner) => {
      const current = userPipelineOwners[pipelineId];
      if (typeof current !== 'object') return false;
      if (current.owner === undefined)
        userPipelineOwners[pipelineId] = { owner };
      const bound = userPipelineOwners[pipelineId];
      return typeof bound === 'object' && bound.owner === owner;
    },
    confirmDurable: () => ownersDurable,
  };
  const loadUserPipelines = (): Promise<UserPipelineOwners> =>
    Promise.resolve(userPipelines);
  // A pending async owner read the access check waits on, when set.
  let gateNextAccessCheck = false;
  let releaseAccessCheck: (owner: WorkspaceContext) => void = (): void =>
    undefined;
  let accessCheckReached: () => void = (): void => undefined;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'workflow-scope-resolution-'));
    sealedStorage = createWorkflowSealedStorage({
      keysFilePath: join(dir, 'workflow-vault-keys-v1.bin'),
      encryption,
    });
    registry = createWorkflowChatRegistry({
      filePath: join(dir, 'workflow-chat-registry-v1.cwfenc'),
      sealedStorage,
    });
    selectedOwners = [{ kind: 'personal' }];
    userPipelineOwners = {
      'pipeline-1': { owner: 'personal' },
      'pipeline-org': { owner: ORG_A_KEY },
      'pipeline-legacy': { owner: undefined },
      'pipeline-unreadable': 'unreadable',
    };
    gateNextAccessCheck = false;
    ownersDurable = true;
    const current = (): WorkspaceContext | null => selectedOwners[0] ?? null;
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: async (scopeId) =>
        (await registry.getWorkflowChatScope(scopeId))?.owner ?? null,
      selectedOwner: () => {
        if (!gateNextAccessCheck) return Promise.resolve(current());
        gateNextAccessCheck = false;
        return new Promise((resolve) => {
          releaseAccessCheck = resolve;
          accessCheckReached();
        });
      },
    });
    selectionRevisions = [1];
    setWorkflowScopeSelectedOwnerReader(selectNext, () =>
      selectionRevisions.length > 1
        ? (selectionRevisions.shift() ?? 0)
        : (selectionRevisions[0] ?? 0),
    );
  });
  afterEach(async () => {
    setWorkflowScopeOwnerSourcesForTesting(null);
    setWorkflowScopeSelectedOwnerReader(null);
    await rm(dir, { recursive: true, force: true });
  });

  const resolve = (locator: unknown): Promise<{ scopeId: string }> =>
    resolveWorkflowChatScopeForRenderer(
      { locator },
      registry,
      loadUserPipelines,
    );

  it("resolves each workflow or draft to one stable scope of the selected owner's", async () => {
    const user = await resolve({ kind: 'user', pipelineId: 'pipeline-1' });
    expect(user.scopeId).toMatch(/^wf-[0-9a-f-]{36}$/);
    await expect(
      resolve({ kind: 'user', pipelineId: 'pipeline-1' }),
    ).resolves.toEqual(user);
    const draft = await resolve({ kind: 'draft', draftKey: 'draft-1' });
    expect(draft.scopeId).not.toBe(user.scopeId);
    const sharedPersonal = await resolve({ kind: 'shared', remoteId: 'r-1' });
    // A definition several owners can open has one scope per owner.
    selectedOwners = [ORG_A];
    const sharedOrg = await resolve({ kind: 'shared', remoteId: 'r-1' });
    expect(sharedOrg.scopeId).not.toBe(sharedPersonal.scopeId);
    await expect(
      registry.getWorkflowChatScope(sharedOrg.scopeId),
    ).resolves.toMatchObject({ owner: ORG_A });
    // A person's own workflow resolves only for the owner it is stored with.
    await expect(
      resolve({ kind: 'user', pipelineId: 'pipeline-1' }),
    ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
    expect(
      (await resolve({ kind: 'user', pipelineId: 'pipeline-org' })).scopeId,
    ).toMatch(/^wf-/);
  });

  it("never pins another owner's workflow, or one that does not exist", async () => {
    // Personal is selected: org A's pipeline and an unknown id are refused,
    // and neither leaves a binding behind.
    await expect(
      resolve({ kind: 'user', pipelineId: 'pipeline-org' }),
    ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
    await expect(
      resolve({ kind: 'user', pipelineId: 'pipeline-missing' }),
    ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
    selectedOwners = [ORG_A];
    const org = await resolve({ kind: 'user', pipelineId: 'pipeline-org' });
    await expect(
      registry.getWorkflowChatScope(org.scopeId),
    ).resolves.toMatchObject({ owner: ORG_A });
    // A legacy pipeline with no stored owner is bound to the one opening it.
    expect(
      (await resolve({ kind: 'user', pipelineId: 'pipeline-legacy' })).scopeId,
    ).toMatch(/^wf-/);
    expect(userPipelineOwners['pipeline-legacy']).toEqual({ owner: ORG_A_KEY });
    // Owner metadata that can't be read is refused before the registry is
    // touched, so it pins nothing.
    let registryCalls = 0;
    const counted: WorkflowChatRegistry = {
      ...registry,
      resolveOrCreateWorkflowChatScope: (locator, owner, options) => {
        registryCalls += 1;
        return registry.resolveOrCreateWorkflowChatScope(
          locator,
          owner,
          options,
        );
      },
    };
    await expect(
      resolveWorkflowChatScopeForRenderer(
        { locator: { kind: 'user', pipelineId: 'pipeline-unreadable' } },
        counted,
        loadUserPipelines,
      ),
    ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
    expect(registryCalls).toBe(0);
  });

  it('withdraws a scope whose owner binding did not reach disk', async () => {
    ownersDurable = false;
    await expect(
      resolve({ kind: 'user', pipelineId: 'pipeline-legacy' }),
    ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
    // Once the flush succeeds, the same owner resolves it.
    ownersDurable = true;
    expect(
      (await resolve({ kind: 'user', pipelineId: 'pipeline-legacy' })).scopeId,
    ).toMatch(/^wf-/);
  });

  it("replaces a stale scope pinned to another owner than the pipeline's", async () => {
    // A scope pinned to Personal before the pipeline was bound to org A.
    const stale = await registry.resolveOrCreateWorkflowChatScope(
      { kind: 'user', pipelineId: 'pipeline-org' },
      { kind: 'personal' },
    );
    selectedOwners = [ORG_A];
    const org = await resolve({ kind: 'user', pipelineId: 'pipeline-org' });
    expect(org.scopeId).not.toBe(stale.scopeId);
    await expect(
      registry.getWorkflowChatScope(org.scopeId),
    ).resolves.toMatchObject({ owner: ORG_A });
  });

  it('withholds a scope another call minted until its checks pass', async () => {
    // The first call mints the draft's scope, then waits on its access check.
    gateNextAccessCheck = true;
    const reached = new Promise<void>((resolve) => {
      accessCheckReached = resolve;
    });
    let releaseRetire: () => void = (): void => undefined;
    const retireGate = new Promise<void>((resolve) => {
      releaseRetire = resolve;
    });
    const slowRetire: WorkflowChatRegistry = {
      ...registry,
      retireWorkflowChatScope: async (scopeId) => {
        await retireGate;
        await registry.retireWorkflowChatScope(scopeId);
      },
    };
    const first = resolveWorkflowChatScopeForRenderer(
      { locator: { kind: 'draft', draftKey: 'draft-race' } },
      slowRetire,
      loadUserPipelines,
    );
    const firstSettled = first.catch((error: unknown) => error);
    await reached;
    // A second call for the same draft finds the scope while it is pending.
    let secondFound: () => void = (): void => undefined;
    const found = new Promise<void>((resolve) => {
      secondFound = resolve;
    });
    const watched: WorkflowChatRegistry = {
      ...registry,
      resolveOrCreateWorkflowChatScope: async (locator, owner, options) => {
        const scope = await registry.resolveOrCreateWorkflowChatScope(
          locator,
          owner,
          options,
        );
        secondFound();
        return scope;
      },
    };
    const second = resolveWorkflowChatScopeForRenderer(
      { locator: { kind: 'draft', draftKey: 'draft-race' } },
      watched,
      loadUserPipelines,
    );
    const secondSettled = second.catch((error: unknown) => error);
    await found;
    await Promise.resolve();
    // The first call's owner switched: its scope is withdrawn, and the second
    // call gets nothing rather than a retired scope.
    releaseAccessCheck(ORG_A);
    expect(await secondSettled).toBeInstanceOf(
      WorkflowChatScopeOwnerChangedError,
    );
    // While the first call's retirement is held, a third call either is
    // refused or gets a fresh scope (the second call retried the
    // retirement): never one that is retired after it returns.
    const during = await resolveWorkflowChatScopeForRenderer(
      { locator: { kind: 'draft', draftKey: 'draft-race' } },
      registry,
      loadUserPipelines,
    ).catch((error: unknown) => error);
    releaseRetire();
    expect(await firstSettled).toBeInstanceOf(
      WorkflowChatScopeOwnerChangedError,
    );
    if (during instanceof Error) {
      expect(during).toBeInstanceOf(WorkflowChatScopeOwnerChangedError);
    } else if (
      typeof during === 'object' &&
      during !== null &&
      'scopeId' in during &&
      typeof during.scopeId === 'string'
    ) {
      await expect(
        registry.getWorkflowChatScope(during.scopeId),
      ).resolves.toMatchObject({ owner: { kind: 'personal' } });
    } else {
      throw new Error('Unexpected resolution result');
    }
    const again = await resolve({ kind: 'draft', draftKey: 'draft-race' });
    await expect(
      registry.getWorkflowChatScope(again.scopeId),
    ).resolves.toMatchObject({ owner: { kind: 'personal' } });
  });

  it('refuses a resolution that spans an owner switch and leaves no binding', async () => {
    // Personal when the request starts, org A by the time the scope is minted.
    selectedOwners = [{ kind: 'personal' }, ORG_A];
    await expect(
      resolve({ kind: 'draft', draftKey: 'draft-2' }),
    ).rejects.toBeInstanceOf(WorkflowChatScopeOwnerChangedError);
    // The draft was not pinned to Personal: org A resolves it now.
    const draft = await resolve({ kind: 'draft', draftKey: 'draft-2' });
    await expect(
      registry.getWorkflowChatScope(draft.scopeId),
    ).resolves.toMatchObject({ owner: ORG_A });
    // A switch after the scope was written retires it again.
    selectedOwners = [ORG_A, ORG_A, ORG_A, { kind: 'personal' }];
    await expect(
      resolve({ kind: 'draft', draftKey: 'draft-3' }),
    ).rejects.toBeInstanceOf(WorkflowChatScopeOwnerChangedError);
    const retried = await resolve({ kind: 'draft', draftKey: 'draft-3' });
    await expect(
      registry.getWorkflowChatScope(retried.scopeId),
    ).resolves.toMatchObject({ owner: { kind: 'personal' } });
    selectedOwners = [null];
    await expect(
      resolve({ kind: 'draft', draftKey: 'draft-4' }),
    ).rejects.toBeInstanceOf(WorkflowChatScopeOwnerChangedError);
  });

  it('refuses a switch away and back, which leaves the same owner selected', async () => {
    // Personal throughout, but the selection moved on before the mint.
    selectionRevisions = [1, 3];
    await expect(
      resolve({ kind: 'draft', draftKey: 'draft-round-trip' }),
    ).rejects.toBeInstanceOf(WorkflowChatScopeOwnerChangedError);
    selectionRevisions = [3];
    const draft = await resolve({
      kind: 'draft',
      draftKey: 'draft-round-trip',
    });
    expect(draft.scopeId).toMatch(/^wf-/);
  });

  it('withdraws the scope of a pipeline deleted while it resolved', async () => {
    let reads = 0;
    const deletedMidway: UserPipelineOwners = {
      ...userPipelines,
      read: (pipelineId) => {
        reads += 1;
        return reads === 1 ? userPipelines.read(pipelineId) : 'missing';
      },
    };
    let minted: string | undefined;
    const watching: WorkflowChatRegistry = {
      ...registry,
      resolveOrCreateWorkflowChatScope: async (locator, owner, options) => {
        const scope = await registry.resolveOrCreateWorkflowChatScope(
          locator,
          owner,
          options,
        );
        minted = scope.scopeId;
        return scope;
      },
    };
    await expect(
      resolveWorkflowChatScopeForRenderer(
        { locator: { kind: 'user', pipelineId: 'pipeline-1' } },
        watching,
        () => Promise.resolve(deletedMidway),
      ),
    ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
    if (minted === undefined) throw new Error('No scope was minted');
    await expect(registry.getWorkflowChatScope(minted)).resolves.toBeNull();
  });

  it('never lets a draft scope left with one owner keep another owner out', async () => {
    // A draft scope stays pinned to Personal, as when its withdrawal could
    // not be written; org A still gets the draft's chat.
    const personal = await resolve({ kind: 'draft', draftKey: 'draft-left' });
    selectedOwners = [ORG_A];
    const org = await resolve({ kind: 'draft', draftKey: 'draft-left' });
    expect(org.scopeId).not.toBe(personal.scopeId);
    await expect(
      registry.getWorkflowChatScope(org.scopeId),
    ).resolves.toMatchObject({ owner: ORG_A });
  });

  it('confirms a write whose flush failed before handing out what it wrote', async () => {
    // The registry file lands, then its directory flush fails.
    let failNextWrite = true;
    let flushFails = true;
    let flushes = 0;
    const flaky = createWorkflowChatRegistry({
      filePath: join(dir, 'flaky-registry-v1.cwfenc'),
      sealedStorage: createWorkflowSealedStorage({
        keysFilePath: join(dir, 'workflow-vault-keys-v1.bin'),
        encryption,
      }),
      writeFile: async (path, data, writeOptions) => {
        await writeFileAtomically(path, data, writeOptions);
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error('directory flush failed');
        }
      },
      flushDirectory: () => {
        flushes += 1;
        return flushFails
          ? Promise.reject(new Error('directory flush failed'))
          : Promise.resolve();
      },
    });
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: async (scopeId) =>
        (await flaky.getWorkflowChatScope(scopeId))?.owner ?? null,
      selectedOwner: () => Promise.resolve(selectedOwners[0] ?? null),
    });
    const resolveFlaky = (): Promise<{ scopeId: string }> =>
      resolveWorkflowChatScopeForRenderer(
        { locator: { kind: 'draft', draftKey: 'draft-flaky' } },
        flaky,
        loadUserPipelines,
      );
    await expect(resolveFlaky()).rejects.toThrow('directory flush failed');
    // A retry that finds the written scope flushes first, and is refused
    // while the flush still fails.
    await expect(resolveFlaky()).rejects.toThrow('directory flush failed');
    expect(flushes).toBe(1);
    flushFails = false;
    expect((await resolveFlaky()).scopeId).toMatch(/^wf-/);
    expect(flushes).toBe(2);
    // Once confirmed, later calls need no flush.
    await resolveFlaky();
    expect(flushes).toBe(2);
    // A new process may find a write the last one never confirmed: its
    // registry flushes before its first lookup hands anything out.
    let reopenedFlushes = 0;
    const reopened = createWorkflowChatRegistry({
      filePath: join(dir, 'flaky-registry-v1.cwfenc'),
      sealedStorage: createWorkflowSealedStorage({
        keysFilePath: join(dir, 'workflow-vault-keys-v1.bin'),
        encryption,
      }),
      flushDirectory: () => {
        reopenedFlushes += 1;
        return Promise.resolve();
      },
    });
    await reopened.resolveOrCreateWorkflowChatScope(
      { kind: 'draft', draftKey: 'draft-flaky' },
      { kind: 'personal' },
    );
    expect(reopenedFlushes).toBe(1);
  });

  it('rejects malformed locators before touching the registry', async () => {
    for (const locator of [
      undefined,
      { kind: 'nope', pipelineId: 'x' },
      { kind: 'user', pipelineId: '../escape' },
      { kind: 'user', pipelineId: 'Release.v2' },
      { kind: 'shared', remoteId: '-leading-dash' },
      { kind: 'draft', draftKey: '' },
      { kind: 'curated', pipelineId: 'bad\u0000name' },
      {
        kind: 'project',
        projectId: 'p-1',
        worktreeId: 'w-1',
        relativePath: '../outside.yml',
      },
      {
        kind: 'project',
        projectId: 'p-1',
        worktreeId: 'w-1',
        relativePath: 'C:/workflows/build.yml',
      },
      {
        kind: 'project',
        projectId: 'p-1',
        worktreeId: 'w-1',
        relativePath: 'nested/./build.yml',
      },
    ]) {
      await expect(resolve(locator)).rejects.toThrow(/Invalid/);
    }
    expect(
      (await resolve({ kind: 'curated', pipelineId: 'catalog/daily-digest' }))
        .scopeId,
    ).toMatch(/^wf-/);
    // Each source's own id contract: the user store's and shared remote ids.
    userPipelineOwners.Nightly_Build = { owner: 'personal' };
    const longId = `p${'x'.repeat(200)}`;
    userPipelineOwners[longId] = { owner: 'personal' };
    expect(
      (await resolve({ kind: 'user', pipelineId: longId })).scopeId,
    ).toMatch(/^wf-/);
    expect(
      (await resolve({ kind: 'user', pipelineId: 'Nightly_Build' })).scopeId,
    ).toMatch(/^wf-/);
    expect(
      (await resolve({ kind: 'shared', remoteId: 'Team.Release_v2' })).scopeId,
    ).toMatch(/^wf-/);
    const project = await resolve({
      kind: 'project',
      projectId: 'p-1',
      worktreeId: 'w-1',
      relativePath: '.canopy/pipelines/build.yml',
    });
    expect(project.scopeId).toMatch(/^wf-/);
  });

  it('phase 01g2: refuses a request made for another owner than the one selected, binding nothing', async () => {
    const send = (expectedOwner: unknown): Promise<{ scopeId: string }> =>
      resolveWorkflowChatScopeForRenderer(
        {
          locator: { kind: 'user', pipelineId: 'pipeline-legacy' },
          expectedOwner,
        },
        registry,
        loadUserPipelines,
      );
    // Personal is selected; the window still asks for org A.
    await expect(send(ORG_A_KEY)).rejects.toBeInstanceOf(
      WorkflowChatScopeOwnerChangedError,
    );
    expect(userPipelineOwners['pipeline-legacy']).toEqual({ owner: undefined });
    await expect(send(42)).rejects.toThrow('Invalid expectedOwner');
    // Asked for the owner selected now, it resolves and binds.
    expect((await send('personal')).scopeId).toMatch(/^wf-/);
    expect(userPipelineOwners['pipeline-legacy']).toEqual({
      owner: 'personal',
    });
  });

  it('looks up only the selected owner’s existing legacy workflow archive', async () => {
    const request = { kind: 'legacy_archive' };
    await expect(resolve(request)).resolves.toMatchObject({
      archiveMissing: true,
    });
    await expect(
      registry.getLegacyWorkflowArchiveScope({ kind: 'personal' }),
    ).resolves.toBeNull();

    const personal = await registry.resolveOrCreateLegacyWorkflowArchiveScope({
      kind: 'personal',
    });
    const organization =
      await registry.resolveOrCreateLegacyWorkflowArchiveScope(ORG_A);
    await expect(resolve(request)).resolves.toMatchObject({
      scopeId: personal.scopeId,
    });
    await expect(
      resolveWorkflowChatScopeForRenderer(
        { locator: request, expectedOwner: 'personal' },
        registry,
        undefined,
        (): Promise<void> =>
          Promise.reject(new Error('Attachment unavailable')),
      ),
    ).resolves.toMatchObject({
      scopeId: personal.scopeId,
      archiveMigrationFailed: true,
    });

    selectedOwners = [ORG_A];
    await expect(resolve(request)).resolves.toMatchObject({
      scopeId: organization.scopeId,
    });
    await expect(
      resolveWorkflowChatScopeForRenderer(
        { locator: request, expectedOwner: 'personal' },
        registry,
      ),
    ).rejects.toBeInstanceOf(WorkflowChatScopeOwnerChangedError);
  });

  it('rechecks the owner after the Library archive migration returns', async () => {
    await registry.resolveOrCreateLegacyWorkflowArchiveScope({
      kind: 'personal',
    });
    const migrate = jest.fn((): Promise<void> => {
      selectedOwners = [ORG_A];
      return Promise.resolve();
    });
    await expect(
      resolveWorkflowChatScopeForRenderer(
        { locator: { kind: 'legacy_archive' }, expectedOwner: 'personal' },
        registry,
        undefined,
        migrate,
      ),
    ).rejects.toBeInstanceOf(WorkflowChatScopeOwnerChangedError);
    expect(migrate).toHaveBeenCalledWith({ kind: 'personal' });
  });

  it('keeps existing Library locators for migration and refuses renderer requests for them', async () => {
    const personal = await registry.resolveOrCreateWorkflowChatScope(
      { kind: 'library' },
      { kind: 'personal' },
    );
    expect(personal.scopeId).toMatch(/^wf-[0-9a-f-]{36}$/);
    await expect(resolve({ kind: 'library' })).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
    const draft = await resolve({ kind: 'draft', draftKey: 'draft-1' });
    expect(draft.scopeId).not.toBe(personal.scopeId);
    selectedOwners = [ORG_A];
    const org = await registry.resolveOrCreateWorkflowChatScope(
      { kind: 'library' },
      ORG_A,
    );
    expect(org.scopeId).not.toBe(personal.scopeId);
    const stored = await registry.getWorkflowChatScope(org.scopeId);
    expect(stored).toMatchObject({ owner: ORG_A });
    // It names no workflow, so its turns may open and create workflows; a
    // draft's scope names its draft and stays on it.
    if (!stored?.locator) throw new Error('no locator');
    expect(workflowChatTargetKey(stored.locator)).toBeNull();
    const draftScope = await registry.getWorkflowChatScope(draft.scopeId);
    if (!draftScope?.locator) throw new Error('no locator');
    expect(workflowChatTargetKey(draftScope.locator)).not.toBeNull();
    // A send to the legacy scope or a workflow assistant scope is an editor
    // turn; any other pipeline-editor scope, or another project, is not.
    expect(
      isPipelineEditorTurnTarget(PIPELINE_EDITOR_PROJECT_ID, org.scopeId),
    ).toBe(true);
    expect(
      isPipelineEditorTurnTarget(
        PIPELINE_EDITOR_PROJECT_ID,
        PIPELINE_EDITOR_WORKTREE_ID,
      ),
    ).toBe(true);
    expect(
      isPipelineEditorTurnTarget(
        PIPELINE_EDITOR_PROJECT_ID,
        'wf-legacy-personal-v1',
      ),
    ).toBe(false);
    expect(isPipelineEditorTurnTarget('other-project', org.scopeId)).toBe(
      false,
    );
  });

  it('phase 01h1: stages and promotes a draft with immutable promotedRevision, enforces interrupted conflict reconciliation, and seals all state', async () => {
    const personal: WorkspaceContext = { kind: 'personal' };
    const secretMarker = 'secret-yaml-content-01h1';
    const draftScope = await registry.resolveOrCreateWorkflowChatScope(
      { kind: 'draft', draftKey: 'draft-promote-1' },
      ORG_A,
    );
    const staged = {
      createIdempotencyKey: 'idem-create-1',
      callerKey: 'a'.repeat(64),
      kind: 'upsert' as const,
      stagedPayload: { name: 'Deploy', text: secretMarker },
      requestFingerprint: 'fp-create-1',
    };
    // Cross-owner staging is refused.
    await expect(
      registry.stageDraftWorkflowCreate('draft-promote-1', personal, staged),
    ).rejects.toBeInstanceOf(WorkflowDraftPromotionError);

    await expect(
      registry.stageDraftWorkflowCreate('draft-promote-1', ORG_A, staged),
    ).resolves.toMatchObject({ scopeId: draftScope.scopeId });
    await expect(
      registry.stageDraftWorkflowCreate('draft-promote-1', ORG_A, staged),
    ).rejects.toBeInstanceOf(WorkflowDraftPromotionError);
    await expect(
      registry.stageDraftWorkflowCreate(
        'draft-promote-1',
        ORG_A,
        { ...staged, requestFingerprint: 'fp-create-2' },
        { replaceExisting: true },
      ),
    ).resolves.toMatchObject({
      stagedCreate: { requestFingerprint: 'fp-create-2' },
    });

    // Kind mismatch on promotion fails closed.
    await expect(
      registry.promoteDraftWorkflowChatScope({
        draftKey: 'draft-promote-1',
        owner: ORG_A,
        receipt: {
          definitionId: 'wf-saved-1',
          revision: 1,
          checksum: 'sha256:rev1',
          enabled: true,
          kind: 'import',
        },
      }),
    ).rejects.toBeInstanceOf(WorkflowDraftPromotionError);

    // Promote from receipt: keeps the same scopeId and pins promotedRevision=1.
    const promoted = await registry.promoteDraftWorkflowChatScope({
      draftKey: 'draft-promote-1',
      owner: ORG_A,
      receipt: {
        definitionId: 'wf-saved-1',
        revision: 1,
        checksum: 'sha256:rev1',
        enabled: true,
        kind: 'upsert',
      },
    });
    expect(promoted).toMatchObject({
      draftKey: 'draft-promote-1',
      scopeId: draftScope.scopeId,
      owner: ORG_A,
      promotedDefinitionId: 'wf-saved-1',
      promotedRevision: 1,
      promotedChecksum: 'sha256:rev1',
      promotedEnabled: true,
    });
    // Both draft and saved user locators resolve to the exact same scopeId.
    await expect(
      registry.resolveOrCreateWorkflowChatScope(
        { kind: 'user', pipelineId: 'wf-saved-1' },
        ORG_A,
      ),
    ).resolves.toMatchObject({ scopeId: draftScope.scopeId, created: false });
    await expect(
      registry.resolveOrCreateWorkflowChatScope(
        { kind: 'draft', draftKey: 'draft-promote-1' },
        ORG_A,
      ),
    ).resolves.toMatchObject({ scopeId: draftScope.scopeId, created: false });
    await expect(
      registry.getWorkflowChatScope(draftScope.scopeId),
    ).resolves.toEqual({
      scopeId: draftScope.scopeId,
      owner: ORG_A,
      locator: { kind: 'user', pipelineId: 'wf-saved-1' },
    });

    // Re-promoting with a higher revision keeps promotedRevision strictly immutable.
    const repromoted = await registry.promoteDraftWorkflowChatScope({
      draftKey: 'draft-promote-1',
      owner: ORG_A,
      receipt: {
        definitionId: 'wf-saved-1',
        revision: 9,
        checksum: 'sha256:rev9',
        enabled: true,
        kind: 'upsert',
      },
    });
    expect(repromoted.promotedRevision).toBe(1);
    await expect(
      registry.promoteDraftWorkflowChatScope({
        draftKey: 'draft-promote-1',
        owner: ORG_A,
        receipt: {
          definitionId: 'wf-other',
          revision: 1,
          checksum: 'sha256:other',
          enabled: true,
          kind: 'upsert',
        },
      }),
    ).rejects.toBeInstanceOf(WorkflowDraftPromotionError);

    // Post-promotion receipt records cleanly without mutating promotedRevision.
    const withReceipt = await registry.recordDraftPostPromotionReceipt(
      'draft-promote-1',
      ORG_A,
      {
        definitionId: 'wf-saved-1',
        revision: 2,
        checksum: 'sha256:rev2',
        enabled: true,
        requestFingerprint: 'fp-edit-2',
      },
    );
    expect(withReceipt.promotedRevision).toBe(1);
    expect(withReceipt.postPromotionReceipts['fp-edit-2']?.revision).toBe(2);

    // Latch interruptedUpsertConflict: blocks saves and post-promotion receipts unconditionally.
    const conflicted = await registry.recordDraftInterruptedUpsertConflict(
      'draft-promote-1',
      ORG_A,
      {
        requestFingerprint: 'fp-edit-3',
        baseRevision: 2,
        observedRevision: 3,
      },
    );
    expect(conflicted.promotedRevision).toBe(1);
    await expect(
      registry.assertDraftSaveNotBlockedByConflict('draft-promote-1', ORG_A),
    ).rejects.toBeInstanceOf(WorkflowDraftInterruptedConflictError);
    await expect(
      registry.recordDraftPostPromotionReceipt('draft-promote-1', ORG_A, {
        definitionId: 'wf-saved-1',
        revision: 4,
        checksum: 'sha256:rev4',
        enabled: true,
        requestFingerprint: 'fp-edit-4',
      }),
    ).rejects.toBeInstanceOf(WorkflowDraftInterruptedConflictError);

    // Another owner with the same draftKey stays isolated and cannot promote into ORG_A's user workflow.
    const personalDraft = await registry.resolveOrCreateWorkflowChatScope(
      { kind: 'draft', draftKey: 'draft-promote-1' },
      personal,
    );
    expect(personalDraft.scopeId).not.toBe(draftScope.scopeId);
    await expect(
      registry.getDraftWorkflowState('draft-promote-1', personal),
    ).resolves.toEqual({ kind: 'none' });
    await expect(
      registry.promoteDraftWorkflowChatScope({
        draftKey: 'draft-promote-1',
        owner: personal,
        stagedCreate: staged,
        receipt: {
          definitionId: 'wf-saved-1',
          revision: 1,
          checksum: 'sha256:rev1',
          enabled: true,
          kind: 'upsert',
        },
      }),
    ).rejects.toBeInstanceOf(WorkflowChatScopeOwnerError);

    // Reconciliation refuses wrong owner, wrong id, stale stored revision, or < observedRevision.
    await expect(
      registry.acknowledgeWorkflowDraftReconciliation({
        draftKey: 'draft-promote-1',
        owner: personal,
        definitionId: 'wf-saved-1',
        reconciledRevision: 3,
        readStoredRevision: () => 3,
      }),
    ).rejects.toBeInstanceOf(WorkflowDraftReconciliationError);
    await expect(
      registry.acknowledgeWorkflowDraftReconciliation({
        draftKey: 'draft-promote-1',
        owner: ORG_A,
        definitionId: 'wf-wrong',
        reconciledRevision: 3,
        readStoredRevision: () => 3,
      }),
    ).rejects.toBeInstanceOf(WorkflowDraftReconciliationError);
    await expect(
      registry.acknowledgeWorkflowDraftReconciliation({
        draftKey: 'draft-promote-1',
        owner: ORG_A,
        definitionId: 'wf-saved-1',
        reconciledRevision: 3,
        readStoredRevision: () => 4,
      }),
    ).rejects.toBeInstanceOf(WorkflowDraftReconciliationError);
    await expect(
      registry.acknowledgeWorkflowDraftReconciliation({
        draftKey: 'draft-promote-1',
        owner: ORG_A,
        definitionId: 'wf-saved-1',
        reconciledRevision: 2,
        readStoredRevision: () => 2,
      }),
    ).rejects.toBeInstanceOf(WorkflowDraftReconciliationError);

    // Valid reconciliation clears only the conflict and keeps promotedRevision immutable at 1.
    const reconciled = await registry.acknowledgeWorkflowDraftReconciliation({
      draftKey: 'draft-promote-1',
      owner: ORG_A,
      definitionId: 'wf-saved-1',
      reconciledRevision: 3,
      readStoredRevision: () => 3,
    });
    expect(reconciled.cleared).toBe(true);
    expect(reconciled.record.interruptedUpsertConflict).toBeUndefined();
    expect(reconciled.record.promotedRevision).toBe(1);
    await expect(
      registry.assertDraftSaveNotBlockedByConflict('draft-promote-1', ORG_A),
    ).resolves.toBeUndefined();

    // Persists across fresh registry instance and leaks zero plaintext to disk.
    const reloaded = createWorkflowChatRegistry({
      filePath: join(dir, 'workflow-chat-registry-v1.cwfenc'),
      sealedStorage,
    });
    const state = await reloaded.getDraftWorkflowState(
      'draft-promote-1',
      ORG_A,
    );
    expect(state).toMatchObject({
      kind: 'promoted',
      scopeId: draftScope.scopeId,
      promotedDefinitionId: 'wf-saved-1',
      promotedRevision: 1,
    });
    const rawDisk = await readFile(
      join(dir, 'workflow-chat-registry-v1.cwfenc'),
      'latin1',
    );
    expect(rawDisk).not.toContain(secretMarker);
    expect(rawDisk).not.toContain('wf-saved-1');
    expect(rawDisk).not.toContain('draft-promote-1');
    expect(rawDisk).not.toContain(ORG_A.organizationId);

    // Retiring the saved user workflow retires both the scope and its promoted draft state.
    await reloaded.retireWorkflowChatScopesForLocator({
      kind: 'user',
      pipelineId: 'wf-saved-1',
    });
    expect(await reloaded.getWorkflowChatScope(draftScope.scopeId)).toBeNull();
    expect(
      await reloaded.getDraftWorkflowState('draft-promote-1', ORG_A),
    ).toEqual({ kind: 'none' });
  });

  it('phase 01h1: retires shared, bundled, curated and worktree project scopes and evicts the visibility cache', async () => {
    const cachedRegistry = createWorkflowChatRegistry({
      filePath: join(dir, 'workflow-chat-registry-retire-v1.cwfenc'),
      sealedStorage,
      onScopesRetired: invalidateWorkflowScopeOwnerCache,
    });
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: async (scopeId) =>
        (await cachedRegistry.getWorkflowChatScope(scopeId))?.owner ?? null,
      selectedOwner: () => Promise.resolve(ORG_A),
    });
    setWorkflowScopeSelectedOwnerReader(() => ORG_A);

    const shared = await cachedRegistry.resolveOrCreateWorkflowChatScope(
      { kind: 'shared', remoteId: 'remote-share-1' },
      ORG_A,
    );
    const bundled = await cachedRegistry.resolveOrCreateWorkflowChatScope(
      { kind: 'bundled', pipelineId: 'bundled-review' },
      ORG_A,
    );
    const curated = await cachedRegistry.resolveOrCreateWorkflowChatScope(
      { kind: 'curated', pipelineId: 'catalog/nightly' },
      ORG_A,
    );
    const projWt1 = await cachedRegistry.resolveOrCreateWorkflowChatScope(
      {
        kind: 'project',
        projectId: 'proj-1',
        worktreeId: 'wt-1',
        relativePath: '.canopy/pipelines/ci.yml',
      },
      ORG_A,
    );
    const projWt2 = await cachedRegistry.resolveOrCreateWorkflowChatScope(
      {
        kind: 'project',
        projectId: 'proj-1',
        worktreeId: 'wt-2',
        relativePath: '.canopy/pipelines/ci.yml',
      },
      ORG_A,
    );

    // Warm the synchronous visibility cache.
    await assertWorkflowChatScopeAccess(
      PIPELINE_EDITOR_PROJECT_ID,
      shared.scopeId,
    );
    await assertWorkflowChatScopeAccess(
      PIPELINE_EDITOR_PROJECT_ID,
      projWt1.scopeId,
    );
    await assertWorkflowChatScopeAccess(
      PIPELINE_EDITOR_PROJECT_ID,
      projWt2.scopeId,
    );
    expect(
      isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, shared.scopeId),
    ).toBe(true);
    expect(
      isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, projWt1.scopeId),
    ).toBe(true);

    // Retiring shared, bundled, curated and wt-1 immediately hides them while leaving wt-2 live.
    await cachedRegistry.retireWorkflowChatScopesForLocator({
      kind: 'shared',
      remoteId: 'remote-share-1',
    });
    await cachedRegistry.retireWorkflowChatScopesForLocator({
      kind: 'bundled',
      pipelineId: 'bundled-review',
    });
    await cachedRegistry.retireWorkflowChatScopesForLocator({
      kind: 'curated',
      pipelineId: 'catalog/nightly',
    });
    await cachedRegistry.retireWorkflowChatScopesForWorktree('proj-1', 'wt-1');

    expect(
      isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, shared.scopeId),
    ).toBe(false);
    expect(
      isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, projWt1.scopeId),
    ).toBe(false);
    expect(
      isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, projWt2.scopeId),
    ).toBe(true);
    expect(
      await cachedRegistry.getWorkflowChatScope(shared.scopeId),
    ).toBeNull();
    expect(
      await cachedRegistry.getWorkflowChatScope(bundled.scopeId),
    ).toBeNull();
    expect(
      await cachedRegistry.getWorkflowChatScope(curated.scopeId),
    ).toBeNull();
    expect(
      await cachedRegistry.getWorkflowChatScope(projWt1.scopeId),
    ).toBeNull();
    expect(
      await cachedRegistry.getWorkflowChatScope(projWt2.scopeId),
    ).not.toBeNull();
  });

  it('phase 01h1: discards an in-flight owner lookup when retirement invalidates the scope mid-lookup', async () => {
    const scopeId = `wf-${randomUUID()}`;
    const pendingResolvers: Array<(owner: WorkspaceContext | null) => void> =
      [];
    let notifySecondStarted: () => void = (): void => undefined;
    const bothLookupsStarted = new Promise<void>((resolve) => {
      notifySecondStarted = resolve;
    });
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: (requestedScopeId) => {
        if (requestedScopeId !== scopeId) return Promise.resolve(null);
        return new Promise<WorkspaceContext | null>((finish) => {
          pendingResolvers.push(finish);
          if (pendingResolvers.length >= 2) notifySecondStarted();
        });
      },
      selectedOwner: () => Promise.resolve(ORG_A),
    });
    setWorkflowScopeSelectedOwnerReader(() => ORG_A);

    // Start both a background visibility lookup and a direct access check while active.
    expect(isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, scopeId)).toBe(
      false,
    );
    const accessPromise = assertWorkflowChatScopeAccess(
      PIPELINE_EDITOR_PROJECT_ID,
      scopeId,
    );
    await bothLookupsStarted;

    // Retire and invalidate while both lookups are still in flight.
    invalidateWorkflowScopeOwnerCache([scopeId]);
    for (const resolveLookup of pendingResolvers) resolveLookup(ORG_A);

    await expect(accessPromise).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
    await Promise.resolve();
    expect(isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, scopeId)).toBe(
      false,
    );
  });

  it('phase 01h1: evicts a retired scope from the visibility cache after retrying a write whose directory flush failed', async () => {
    let failNextFlush = false;
    let flushDirectoryCalls = 0;
    const retryRegistry = createWorkflowChatRegistry({
      filePath: join(dir, 'workflow-chat-registry-retry-flush-v1.cwfenc'),
      sealedStorage,
      writeFile: async (targetPath, data, opts) => {
        await writeFileAtomically(targetPath, data, {
          ...opts,
          durable: false,
        });
        if (failNextFlush) {
          failNextFlush = false;
          throw new Error('simulated directory flush failure after rename');
        }
      },
      flushDirectory: () => {
        flushDirectoryCalls += 1;
        return Promise.resolve();
      },
      onScopesRetired: invalidateWorkflowScopeOwnerCache,
    });
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: async (scopeId) =>
        (await retryRegistry.getWorkflowChatScope(scopeId))?.owner ?? null,
      selectedOwner: () => Promise.resolve(ORG_A),
    });
    setWorkflowScopeSelectedOwnerReader(() => ORG_A);

    const shared = await retryRegistry.resolveOrCreateWorkflowChatScope(
      { kind: 'shared', remoteId: 'remote-retry-flush-1' },
      ORG_A,
    );
    await assertWorkflowChatScopeAccess(
      PIPELINE_EDITOR_PROJECT_ID,
      shared.scopeId,
    );
    expect(
      isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, shared.scopeId),
    ).toBe(true);

    // First retirement installs the retired entry on disk, then fails on directory flush.
    // Even before any retry runs, rereading the installed registry immediately evicts the retired scope.
    failNextFlush = true;
    await expect(
      retryRegistry.retireWorkflowChatScope(shared.scopeId),
    ).rejects.toThrow('simulated directory flush failure after rename');
    expect(
      isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, shared.scopeId),
    ).toBe(false);

    // Retry still flushes the directory cleanly to confirm durability on disk.
    await expect(
      retryRegistry.retireWorkflowChatScope(shared.scopeId),
    ).resolves.toBeUndefined();
    expect(flushDirectoryCalls).toBeGreaterThanOrEqual(1);
    expect(
      isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, shared.scopeId),
    ).toBe(false);
  });

  it('phase 01h1: refuses assertWorkflowChatScopeAccess when retirement invalidates the scope during selected-owner lookup', async () => {
    const scopeId = `wf-${randomUUID()}`;
    let releaseSelectedOwner: (
      owner: WorkspaceContext | null,
    ) => void = (): void => undefined;
    let notifySelectedStarted: () => void = (): void => undefined;
    const selectedLookupStarted = new Promise<void>((resolve) => {
      notifySelectedStarted = resolve;
    });
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: (requestedScopeId) =>
        Promise.resolve(requestedScopeId === scopeId ? ORG_A : null),
      selectedOwner: () => {
        notifySelectedStarted();
        return new Promise<WorkspaceContext | null>((finish) => {
          releaseSelectedOwner = finish;
        });
      },
    });
    setWorkflowScopeSelectedOwnerReader(() => ORG_A);

    const accessPromise = assertWorkflowChatScopeAccess(
      PIPELINE_EDITOR_PROJECT_ID,
      scopeId,
    );
    await selectedLookupStarted;

    // Scope is retired after pinnedOwner resolved, while selectedOwner is still awaited.
    invalidateWorkflowScopeOwnerCache([scopeId]);
    releaseSelectedOwner(ORG_A);

    await expect(accessPromise).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
    expect(isWorkflowScopeVisibleNow(PIPELINE_EDITOR_PROJECT_ID, scopeId)).toBe(
      false,
    );
  });
});

describe('workflow record envelope across the core-runtime move', () => {
  const PURPOSES = ['transcript', 'attachment', 'metadata'] as const;
  type Purpose = (typeof PURPOSES)[number];
  const KEYS: Record<Purpose, Buffer> = {
    transcript: Buffer.alloc(32, 0x11),
    attachment: Buffer.alloc(32, 0x22),
    metadata: Buffer.alloc(32, 0x33),
  };
  // Insertion order differs from sorted order, so the AAD's key sort matters.
  const aadFor = (
    purpose: Purpose,
  ): { purpose: string; scopeId: string; offset: number } => ({
    purpose,
    scopeId: 'wf-1',
    offset: 7,
  });
  const plaintextFor = (purpose: Purpose): string =>
    `develop ${purpose} record`;
  // Sealed with these keys, AADs and plaintexts by develop's
  // workflow-sealed-storage before the envelope moved to core-runtime.
  const DEVELOP_ENVELOPES: Record<Purpose, string> = {
    transcript:
      '435746310003c193c34db49dbb90cf98331f0bef9e28bb6c6ff08e798c74ca587d5aa093bc1bd79429c58d81c9829c55606cba358e1068d4fa62',
    attachment:
      '43574631005aa821aa5f24928b100fc041d396cf236022180c2daa6aeab4337c4224a183c24aa491f304a646685a827fd0e25e97c431122a2b77',
    metadata:
      '4357463100b6ecfbcb2a27afb7a1864f9d64beed510b89c89116a95ed6655e04e302b3ccd2c5c5e101395d4af2c05873f7c3154828fcf262',
  };

  // Develop's format, frozen: `CWF1\0`, a 12-byte IV, AES-256-GCM ciphertext
  // and a 16-byte tag, authenticating the sorted AAD entries plus `version: 1`.
  const developAad = (aad: Record<string, string | number>): Buffer => {
    const fields: Record<string, string | number> = { ...aad, version: 1 };
    return Buffer.from(
      JSON.stringify(
        Object.keys(fields)
          .sort()
          .map((key) => [key, fields[key]]),
      ),
      'utf8',
    );
  };
  const developSeal = (
    key: Buffer,
    aad: Record<string, string | number>,
    plaintext: string,
    iv: Buffer,
  ): Buffer => {
    const cipher = createCipheriv('aes-256-gcm', key, iv, {
      authTagLength: 16,
    });
    cipher.setAAD(developAad(aad));
    const ciphertext = Buffer.concat([
      cipher.update(Buffer.from(plaintext, 'utf8')),
      cipher.final(),
    ]);
    return Buffer.concat([
      Buffer.from('CWF1\0', 'latin1'),
      iv,
      ciphertext,
      cipher.getAuthTag(),
    ]);
  };
  const developOpen = (
    key: Buffer,
    aad: Record<string, string | number>,
    envelope: Buffer,
  ): string => {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      envelope.subarray(5, 17),
      { authTagLength: 16 },
    );
    decipher.setAAD(developAad(aad));
    decipher.setAuthTag(envelope.subarray(envelope.byteLength - 16));
    return Buffer.concat([
      decipher.update(envelope.subarray(17, envelope.byteLength - 16)),
      decipher.final(),
    ]).toString('utf8');
  };

  type Open = () => Buffer | Promise<Buffer>;
  const failureOf = async (open: Open): Promise<unknown> => {
    try {
      await open();
    } catch (failure: unknown) {
      return failure;
    }
    return null;
  };

  const sealer = createWorkflowRecordSealer(KEYS);
  let keysDir: string;
  let storage: ReturnType<typeof createWorkflowSealedStorage>;

  beforeAll(async () => {
    keysDir = await mkdtemp(join(tmpdir(), 'workflow-envelope-move-'));
    const keysFilePath = join(keysDir, 'workflow-vault-keys');
    const port: WorkflowVaultEncryptionPort = {
      assertCanRead: () => undefined,
      assertCanWrite: () => undefined,
      encrypt: (text) => Buffer.from(text, 'utf8'),
      decrypt: (wrapped) => wrapped.toString('utf8'),
    };
    await writeFile(
      keysFilePath,
      port.encrypt(
        JSON.stringify({
          version: 1,
          transcriptDekBase64: KEYS.transcript.toString('base64'),
          attachmentDekBase64: KEYS.attachment.toString('base64'),
          metadataDekBase64: KEYS.metadata.toString('base64'),
        }),
      ),
    );
    storage = createWorkflowSealedStorage({ keysFilePath, encryption: port });
  });

  afterAll(async () => {
    await rm(keysDir, { recursive: true, force: true });
  });

  it.each(PURPOSES)(
    'opens a %s envelope that develop sealed',
    async (purpose) => {
      const envelope = Buffer.from(DEVELOP_ENVELOPES[purpose], 'hex');
      // The frozen reference reproduces develop's bytes exactly.
      expect(
        developSeal(
          KEYS[purpose],
          aadFor(purpose),
          plaintextFor(purpose),
          envelope.subarray(5, 17),
        ).equals(envelope),
      ).toBe(true);
      expect(isWorkflowSealedEnvelope(envelope)).toBe(true);
      expect(
        sealer.open(purpose, aadFor(purpose), envelope).toString('utf8'),
      ).toBe(plaintextFor(purpose));
      expect(
        (await storage.open(purpose, aadFor(purpose), envelope)).toString(
          'utf8',
        ),
      ).toBe(plaintextFor(purpose));
    },
  );

  it.each(PURPOSES)(
    'develop opens a %s envelope the moved code sealed, byte for byte',
    async (purpose) => {
      for (const envelope of [
        sealer.seal(purpose, aadFor(purpose), plaintextFor(purpose)),
        sealer.seal(
          purpose,
          aadFor(purpose),
          Buffer.from(plaintextFor(purpose), 'utf8'),
        ),
        await storage.seal(purpose, aadFor(purpose), plaintextFor(purpose)),
      ]) {
        expect(developOpen(KEYS[purpose], aadFor(purpose), envelope)).toBe(
          plaintextFor(purpose),
        );
        expect(
          developSeal(
            KEYS[purpose],
            aadFor(purpose),
            plaintextFor(purpose),
            envelope.subarray(5, 17),
          ).equals(envelope),
        ).toBe(true);
      }
    },
  );

  it('opens no envelope under another purpose key or another context', async () => {
    for (const sealedAs of PURPOSES) {
      const envelope = sealer.seal(sealedAs, aadFor(sealedAs), 'record');
      for (const openAs of PURPOSES) {
        if (openAs === sealedAs) continue;
        // The same context, so only the key differs.
        const opens: Open[] = [
          () => sealer.open(openAs, aadFor(sealedAs), envelope),
          () => storage.open(openAs, aadFor(sealedAs), envelope),
        ];
        for (const open of opens) {
          expect(await failureOf(open)).toMatchObject({
            name: 'WorkflowSealedStorageError',
            code: 'authentication_failed',
          });
        }
      }
      expect(
        await failureOf(() =>
          sealer.open(sealedAs, { ...aadFor(sealedAs), offset: 8 }, envelope),
        ),
      ).toMatchObject({ code: 'authentication_failed' });
    }
  });

  it('names its errors for readers that match them by name', async () => {
    const envelope = Buffer.from(DEVELOP_ENVELOPES.metadata, 'hex');
    const tampered = Buffer.from(envelope);
    tampered[20] = (tampered[20] ?? 0) ^ 0x01;
    const notEnvelopes = [
      Buffer.from('{"version":1}', 'utf8'),
      Buffer.alloc(0),
      envelope.subarray(0, 5 + 12 + 16 - 1),
    ];
    const failures: Array<[Open, string]> = [
      [
        () => storage.open('metadata', aadFor('metadata'), tampered),
        'authentication_failed',
      ],
      [
        () => sealer.open('metadata', aadFor('metadata'), tampered),
        'authentication_failed',
      ],
      ...notEnvelopes.flatMap(
        (bytes): Array<[Open, string]> => [
          [
            () => storage.open('metadata', aadFor('metadata'), bytes),
            'envelope_invalid',
          ],
          [
            () => sealer.open('metadata', aadFor('metadata'), bytes),
            'envelope_invalid',
          ],
        ],
      ),
    ];
    for (const [open, code] of failures) {
      const error = await failureOf(open);
      expect(error).toBeInstanceOf(WorkflowSealedStorageError);
      expect(error).toMatchObject({
        name: 'WorkflowSealedStorageError',
        code,
        secureStorageFailure: null,
      });
    }
    for (const bytes of notEnvelopes) {
      expect(isWorkflowSealedEnvelope(bytes)).toBe(false);
    }
  });
});

// CAN-10549 (WF-1b): the daemon's record sealer over its vault copy of main's
// key file, as main's own seed reader sends it, opens what main sealed and
// the reverse; both holders decode the key document with one decoder.
describe('workflow data keys shared with the daemon (CAN-10549)', () => {
  const port: WorkflowVaultEncryptionPort = {
    assertCanRead: () => undefined,
    assertCanWrite: () => undefined,
    encrypt: (text) => Buffer.from(text, 'utf8').reverse(),
    decrypt: (wrapped) => Buffer.from(wrapped).reverse().toString('utf8'),
  };
  const aad = { purpose: 'transcript', scopeId: 'wf-1', offset: 3 };
  const noConflict = {
    present: (): Promise<boolean> => Promise.resolve(false),
    latched: (): boolean => false,
  };
  let keysDir: string;
  beforeEach(async () => {
    keysDir = await mkdtemp(join(tmpdir(), 'workflow-keys-daemon-'));
  });
  afterEach(async () => {
    await rm(keysDir, { recursive: true, force: true });
  });
  /** The vault copy as the daemon's authority resolves it. */
  const resolving = (
    document: () => Uint8Array | null,
  ): Parameters<typeof createDaemonWorkflowRecordSealer>[0]['authority'] => ({
    resolve: (purpose) => {
      const material = purpose === 'workflow-seal' ? document() : null;
      return Promise.resolve(
        material
          ? {
              kind: 'available',
              material: Buffer.from(material),
              admit: () => Promise.reject(new Error('Not admitted here.')),
            }
          : { kind: 'absent', reason: 'absent' },
      );
    },
  });

  it("opens main's envelopes with the daemon sealer over the seeded document, and the reverse", async () => {
    const keysFilePath = join(keysDir, 'workflow-vault-keys-v1.bin');
    const installed = jest.fn();
    const main = createWorkflowSealedStorage({
      keysFilePath,
      encryption: port,
      onKeysInstalled: installed,
    });
    const fromMain = await main.seal('transcript', aad, 'sealed by main');
    expect(installed).toHaveBeenCalledTimes(1);
    const read = await createWorkflowVaultKeySeedSource({
      keysFilePath,
      encryption: port,
    }).read();
    if (read.kind !== 'seed') throw new Error('Expected a seed.');
    let vault: Uint8Array | null = null;
    const factory = createDaemonWorkflowRecordSealer({
      authority: resolving(() => vault),
      conflicts: noConflict,
    });
    // Not seeded yet: refused, and the refusal isn't cached.
    await expect(factory()).rejects.toMatchObject({
      name: 'WorkflowSealedStorageError',
      code: 'secure_storage_unavailable',
    });
    vault = Buffer.from(read.key);
    const daemon = await factory();
    expect(await factory()).toBe(daemon);
    expect(daemon.open('transcript', aad, fromMain).toString('utf8')).toBe(
      'sealed by main',
    );
    for (const purpose of ['transcript', 'attachment', 'metadata'] as const) {
      const sealedByDaemon = daemon.seal(purpose, aad, `daemon ${purpose}`);
      expect(
        (await main.open(purpose, aad, sealedByDaemon)).toString('utf8'),
      ).toBe(`daemon ${purpose}`);
    }
    const thrownCode = (run: () => unknown): unknown => {
      try {
        run();
      } catch (error) {
        return error instanceof Error && 'code' in error ? error.code : error;
      }
      return undefined;
    };
    // A recorded seed conflict fails the factory closed, a cached sealer too,
    // and a sealer it already handed out refuses every seal and open.
    let conflicted = false;
    const guarded = createDaemonWorkflowRecordSealer({
      authority: resolving(() => vault),
      conflicts: {
        present: () => Promise.resolve(conflicted),
        latched: () => conflicted,
      },
    });
    const handedOut = await guarded();
    const beforeConflict = handedOut.seal('metadata', aad, 'before');
    conflicted = true;
    await expect(guarded()).rejects.toMatchObject({
      name: 'WorkflowSealedStorageError',
      code: 'key_conflict',
    });
    expect(thrownCode(() => handedOut.seal('metadata', aad, 'after'))).toBe(
      'key_conflict',
    );
    expect(
      thrownCode(() => handedOut.open('metadata', aad, beforeConflict)),
    ).toBe('key_conflict');
    // The resolved copy is zero-filled once the sealer holds its own keys.
    const resolvedCopies: Buffer[] = [];
    const watched = createDaemonWorkflowRecordSealer({
      conflicts: noConflict,
      authority: {
        resolve: () => {
          const material = Buffer.from(read.key);
          resolvedCopies.push(material);
          return Promise.resolve({
            kind: 'available',
            material,
            admit: () => Promise.reject(new Error('Not admitted here.')),
          });
        },
      },
    });
    await watched();
    expect(resolvedCopies).toHaveLength(1);
    expect(resolvedCopies[0]?.every((byte) => byte === 0)).toBe(true);
  });

  it('refuses a document either holder could not decode, as key_file_invalid', async () => {
    const valid = {
      version: 1,
      transcriptDekBase64: Buffer.alloc(32, 1).toString('base64'),
      attachmentDekBase64: Buffer.alloc(32, 2).toString('base64'),
      metadataDekBase64: Buffer.alloc(32, 3).toString('base64'),
    };
    const invalid = [
      'not json',
      JSON.stringify([valid]),
      JSON.stringify({ ...valid, version: 2 }),
      JSON.stringify({ ...valid, metadataDekBase64: undefined }),
      JSON.stringify({
        ...valid,
        attachmentDekBase64: Buffer.alloc(31, 2).toString('base64'),
      }),
      // Not canonical base64: the same bytes, unpadded.
      JSON.stringify({
        ...valid,
        transcriptDekBase64: valid.transcriptDekBase64.replace(/=+$/, ''),
      }),
    ];
    for (const [index, document] of invalid.entries()) {
      const keysFilePath = join(keysDir, `keys-${index}.bin`);
      await writeFile(keysFilePath, port.encrypt(document));
      const installed = jest.fn();
      const main = createWorkflowSealedStorage({
        keysFilePath,
        encryption: port,
        onKeysInstalled: installed,
      });
      await expect(main.seal('metadata', aad, 'x')).rejects.toMatchObject({
        code: 'key_file_invalid',
      });
      // An invalid file is never replaced, and is no install.
      expect(installed).not.toHaveBeenCalled();
      await expect(
        createWorkflowVaultKeySeedSource({
          keysFilePath,
          encryption: port,
        }).read(),
      ).resolves.toEqual({ kind: 'none' });
      await expect(
        createDaemonWorkflowRecordSealer({
          authority: resolving(() => Buffer.from(document)),
          conflicts: noConflict,
        })(),
      ).rejects.toMatchObject({
        name: 'WorkflowSealedStorageError',
        code: 'key_file_invalid',
      });
    }
  });
});
