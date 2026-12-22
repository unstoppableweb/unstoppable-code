// CAN-9910 M1a: the daemon's memory Explorer module serves CRUD on user and
// workspace scopes and admitted Bot scopes, plus route fallback/commit-boundary and
// M1b tools/scope-events route guards.
import { createHash } from 'node:crypto';
import type * as NodeFsPromises from 'node:fs/promises';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntimeProfileGraph } from '@canopy/core-runtime';
import {
  createBotRegistryStore,
  withBotRegistryFileLock,
} from '@canopy/core-runtime/node/bots/registry-store';
import { createPipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline/execution/owner-channel';
import {
  registerCanopyDataRootResolver,
  registeredCanopyDataRootResolver,
} from '@canopy/execution-engine/node/lib/canopy-data-root-registration';
import { backfillMemoryScope } from '@canopy/memory-store/backfill';
import { runWithMemoryDataDir } from '@canopy/memory-store/bot-memory-paths';
import { parseMemoryDocument } from '@canopy/memory-store/document-parser';
import { backfillMemoryScopeBeforeRead } from '@canopy/memory-store/edit-coordination';
import { updateLocalMemoryFile } from '@canopy/memory-store/explorer';
import {
  LocalMemoryWriteAdmissionError,
  moveWithoutReplacing,
  readMemoryFile,
  replaceMemoryFileDurablyIfUnchanged,
  replaceMemoryFileIfUnchanged,
  runWithMemoryWriteAdmission,
  sameMemoryFileContent,
  writeMemoryFileAtomically,
} from '@canopy/memory-store/memory-files';
import {
  memoryNoteFileName,
  memoryNoteIdAt,
  withMemoryNoteId,
} from '@canopy/memory-store/note-identity';
import {
  saveInboxNote,
  type InboxNoteTarget,
} from '@canopy/memory-store/store';
import { createMemoryReplicaHooks } from '@canopy/memory-store/sync/note-hooks';
import { settleMemoryLocalChanges } from '@canopy/memory-store/sync/outbox';
import {
  initialMemorySyncState,
  readMemorySyncOutbox,
  readMemorySyncState,
  writeMemorySyncState,
} from '@canopy/memory-store/sync/replica-files';
import { MemoryReplicaRegistry } from '@canopy/memory-store/sync/replica-registry';
import { applyMemoryReplicaSnapshot } from '@canopy/memory-store/sync/replica-writer';
import { initialMemoryChangeCursor } from '@canopy/protocol/memory-sync';
import { type CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  type WorkerPipelineHostRequestsItem,
  type WorkerPipelineHostResult,
  WorkerPipelineHostRequestsItemSchema,
  WorkerPipelineHostResultSchema,
  CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS,
  CORE_MEMORY_EXPLORER_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonMemoryExplorerModule,
  CORE_MEMORY_EXPLORER_CALLER_GRANTS,
} from '../../../core-daemon/src/memory-explorer-module';
import {
  CORE_MEMORY_CONSOLIDATION_STATUS_CALLER_GRANTS,
  createDaemonMemoryConsolidationModule,
} from '../../../core-daemon/src/memory';
import { createDaemonMemoryConsolidationStatusModule } from '../../../core-daemon/src/memory-consolidation-status-module';
import {
  CORE_MEMORY_SNAPSHOT_RESTORE_CALLER_GRANTS,
  createDaemonMemorySnapshotRestoreModule,
} from '../../../core-daemon/src/memory-snapshot-restore-module';
import { daemonMemoryConsolidationShared } from '../../../core-daemon/src/memory-consolidation-run';
import {
  beginLocalMemoryConsolidationRun,
  endLocalMemoryConsolidationRun,
  isLocalMemoryConsolidationRunning,
} from '@canopy/memory-store/sync/consolidation-run-tracker';
import type { LocalMemoryClient } from '@canopy/app-core/local-memory';
import type { CoreWorkspaceReadsLoader } from '@canopy/core-runtime/node/workspace/core-workspace-read-module';
import type { CoreWorkspaceReadHandlers } from '@canopy/core-runtime/node/workspace/core-workspace-read-handlers';
import {
  listMemoryReplacementFiles,
  memoryReplacementRevision,
} from '@canopy/memory-store/memory-replacement-files';

jest.setTimeout(30_000);

const posix = process.platform === 'win32' ? describe.skip : describe;

const CALLER: CanopyCallerDescriptor = {
  principalId: 'user',
  clientInstanceId: 'test:explorer',
  authorityId: 'local',
  interfaceKind: 'desktop',
  grants: [...CORE_MEMORY_EXPLORER_CALLER_GRANTS],
};

// A valid 32x32 PNG avatar: the registry writes version 2 when one is stored.
const V2_IMAGE_AVATAR =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAO0lEQVRIiWMwTvtPU8QwakHaaBD9H01FxqMZ7f9oUWE8WpqmjVY4xqNVZtpoq+L/aMMrbbTp+H9Qt64BH8tgWwkQEK8AAAAASUVORK5CYII=';

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

type FileList = { files: Array<{ fileKey: string }> };

posix('the daemon memory Explorer CRUD (CAN-9910 M1a)', () => {
  let dataRoot: string;
  let runtime: ReturnType<typeof createRuntimeProfileGraph>;
  let deviceLocal = true;

  beforeEach(async () => {
    dataRoot = await realpath(await mkdtemp(join(tmpdir(), 'can9910-')));
    runtime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'test',
        hostId: 'test',
        authorityId: 'local',
      },
      modules: [
        createDaemonMemoryExplorerModule({
          dataRoot,
          canWriteDeviceLocal: () => deviceLocal,
        }),
      ],
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 3_000,
    });
    await runtime.start();
  });

  afterEach(async () => {
    await runtime.shutdown('test');
    await rm(dataRoot, { recursive: true, force: true });
  });

  async function seedUserMemory(): Promise<string> {
    const memDir = join(dataRoot, 'memory');
    await mkdir(join(memDir, 'topics'), { recursive: true });
    await mkdir(join(memDir, 'inbox'), { recursive: true });
    await writeFile(join(memDir, 'MEMORY.md'), '# Memory\n');
    await writeFile(
      join(memDir, 'topics', 'a-topic.md'),
      '# A Topic\n\nSome detail.\n',
    );
    // No heading: list items are top-level roots so the test can find them directly.
    await writeFile(
      join(memDir, 'inbox', 'a-note.md'),
      '- Item one\n- Item two\n',
    );
    return memDir;
  }

  it('lists the user scope files', async () => {
    await seedUserMemory();
    const result = (await runtime.dispatcher.query(
      'core.memory.document.list',
      { target: { scope: 'user' } },
      { caller: CALLER },
    )) as FileList;
    const keys = result.files.map((f) => f.fileKey).sort();
    expect(keys).toEqual(['MEMORY.md', 'inbox/a-note.md', 'topics/a-topic.md']);
  });

  it('reads a user scope document', async () => {
    await seedUserMemory();
    const content = '# Memory\n';
    const result = await runtime.dispatcher.query(
      'core.memory.document.read',
      { target: { scope: 'user' }, fileKey: 'MEMORY.md' },
      { caller: CALLER },
    );
    expect(result).toMatchObject({
      fileKey: 'MEMORY.md',
      revision: sha256(content),
    });
  });

  it('refuses an Explorer write that lost device-local ownership before commit', async () => {
    const dir = await seedUserMemory();
    deviceLocal = false;
    try {
      await expect(
        runtime.dispatcher.instruction(
          'core.memory.document.write',
          {
            target: { scope: 'user' },
            fileKey: 'MEMORY.md',
            revision: sha256('# Memory\n'),
            body: 'Stale edit',
            _meta: { idempotencyKey: 'stale-edit' },
          },
          { caller: CALLER, metadata: { idempotencyKey: 'stale-edit' } },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      expect(await readFile(join(dir, 'MEMORY.md'), 'utf8')).toBe('# Memory\n');
    } finally {
      deviceLocal = true;
    }
  });

  it('writes a user scope document', async () => {
    await seedUserMemory();
    const original = '# Memory\n';
    const updated = '# Memory\n\nSome updated content.\n';
    const result = await runtime.dispatcher.instruction(
      'core.memory.document.write',
      {
        target: { scope: 'user' },
        fileKey: 'MEMORY.md',
        revision: sha256(original),
        title: 'Memory',
        body: 'Some updated content.',
        _meta: { idempotencyKey: 'write-1' },
      },
      { caller: CALLER, metadata: { idempotencyKey: 'write-1' } },
    );
    expect(result).toMatchObject({
      fileKey: 'MEMORY.md',
      revision: sha256(updated),
    });
  });

  it('refuses a write on a stale revision', async () => {
    await seedUserMemory();
    await expect(
      runtime.dispatcher.instruction(
        'core.memory.document.write',
        {
          target: { scope: 'user' },
          fileKey: 'MEMORY.md',
          revision: sha256('wrong content'),
          body: 'New body.',
          _meta: { idempotencyKey: 'write-stale' },
        },
        { caller: CALLER, metadata: { idempotencyKey: 'write-stale' } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
  });

  it('deletes a user scope document', async () => {
    await seedUserMemory();
    const original = '# A Topic\n\nSome detail.\n';
    const result = await runtime.dispatcher.instruction(
      'core.memory.document.delete',
      {
        target: { scope: 'user' },
        fileKey: 'topics/a-topic.md',
        revision: sha256(original),
        _meta: { idempotencyKey: 'delete-1' },
      },
      { caller: CALLER, metadata: { idempotencyKey: 'delete-1' } },
    );
    expect(result).toEqual({});
    // File is gone: a subsequent list omits it.
    const list = (await runtime.dispatcher.query(
      'core.memory.document.list',
      { target: { scope: 'user' } },
      { caller: CALLER },
    )) as FileList;
    expect(list.files.map((f) => f.fileKey)).not.toContain('topics/a-topic.md');
  });

  it('refuses a delete on a stale revision', async () => {
    await seedUserMemory();
    await expect(
      runtime.dispatcher.instruction(
        'core.memory.document.delete',
        {
          target: { scope: 'user' },
          fileKey: 'topics/a-topic.md',
          revision: sha256('wrong content'),
          _meta: { idempotencyKey: 'delete-stale' },
        },
        { caller: CALLER, metadata: { idempotencyKey: 'delete-stale' } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
  });

  it('refuses deleting a protected file (MEMORY.md) with deleteNotAllowed', async () => {
    await seedUserMemory();
    const content = '# Memory\n';
    await expect(
      runtime.dispatcher.instruction(
        'core.memory.document.delete',
        {
          target: { scope: 'user' },
          fileKey: 'MEMORY.md',
          revision: sha256(content),
          _meta: { idempotencyKey: 'delete-protected' },
        },
        { caller: CALLER, metadata: { idempotencyKey: 'delete-protected' } },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.memory.deleteNotAllowed',
      },
    });
  });

  it('updates a memory item', async () => {
    await seedUserMemory();
    // Read first to get the post-backfill revision: the backfill may add an
    // identity header to inbox notes the first time the scope lock is taken.
    type DocResult = {
      revision: string;
      items: { id: string; kind: string; text: string; children: unknown[] }[];
    };
    const doc = (await runtime.dispatcher.query(
      'core.memory.document.read',
      { target: { scope: 'user' }, fileKey: 'inbox/a-note.md' },
      { caller: CALLER },
    )) as DocResult;
    const firstItem = doc.items.find(
      (item) => item.kind === 'list-item' && item.text.includes('Item one'),
    );
    if (!firstItem) throw new Error('No list item found in fixture');
    const result = await runtime.dispatcher.instruction(
      'core.memory.item.update',
      {
        target: { scope: 'user' },
        fileKey: 'inbox/a-note.md',
        itemId: firstItem.id,
        revision: doc.revision,
        text: 'Item one (edited)',
        _meta: { idempotencyKey: 'update-1' },
      },
      { caller: CALLER, metadata: { idempotencyKey: 'update-1' } },
    );
    expect(result).toMatchObject({ fileKey: 'inbox/a-note.md' });
    expect(JSON.stringify(result)).toContain('Item one (edited)');
  });

  it('deletes a memory item', async () => {
    await seedUserMemory();
    // Read first to get the post-backfill revision (see 'updates a memory item').
    type DocResult = {
      revision: string;
      items: { id: string; kind: string; text: string; children: unknown[] }[];
    };
    const doc = (await runtime.dispatcher.query(
      'core.memory.document.read',
      { target: { scope: 'user' }, fileKey: 'inbox/a-note.md' },
      { caller: CALLER },
    )) as DocResult;
    const firstItem = doc.items.find(
      (item) => item.kind === 'list-item' && item.text.includes('Item one'),
    );
    if (!firstItem) throw new Error('No list item found in fixture');
    const result = await runtime.dispatcher.instruction(
      'core.memory.item.delete',
      {
        target: { scope: 'user' },
        fileKey: 'inbox/a-note.md',
        itemId: firstItem.id,
        revision: doc.revision,
        _meta: { idempotencyKey: 'delete-item-1' },
      },
      { caller: CALLER, metadata: { idempotencyKey: 'delete-item-1' } },
    );
    expect(result).toMatchObject({ fileKey: 'inbox/a-note.md' });
    expect(JSON.stringify(result)).not.toContain('Item one');
    expect(JSON.stringify(result)).toContain('Item two');
  });

  it('serves the bot scope from its own directory', async () => {
    // The bot scope lives at <dataRoot>/bots/<botId>/memory/; the daemon serves
    // only that directory and never crosses into other scopes.
    const botId = 'app_advisor' as const;
    const botMemDir = join(dataRoot, 'bots', botId, 'memory');
    await mkdir(botMemDir, { recursive: true });
    await writeFile(join(botMemDir, 'MEMORY.md'), '# Bot Memory\n');
    // Bot reads need live admission (CAN-9910 M-Bot): Bots Labs on.
    await admitBots(dataRoot, []);
    const result = (await runtime.dispatcher.query(
      'core.memory.document.list',
      { target: { scope: 'bot', botId } },
      { caller: CALLER },
    )) as FileList;
    expect(result.files.map((f) => f.fileKey)).toContain('MEMORY.md');
  });

  it('admits Bots from the version-2 and version-3 registries the real writer produces, and still refuses corrupt and future registries', async () => {
    await admitBots(dataRoot, []);
    const store = createBotRegistryStore({
      filePath: join(dataRoot, 'bots.json'),
      now: (): Date => new Date(),
      isEnabled: (): boolean => true,
      projectExists: (): Promise<boolean> => Promise.resolve(false),
      useFileLock: true,
      log: (): void => undefined,
    });
    await store.load();
    const imageBot = await store.create({
      name: 'Pictured',
      glyph: { kind: 'image', mediaType: 'image/png', data: V2_IMAGE_AVATAR },
    });
    const plainBot = await store.create({ name: 'Plain' });
    const botIds = [imageBot.botId, plainBot.botId];
    for (const botId of botIds) {
      const botMemDir = join(dataRoot, 'bots', botId, 'memory');
      await mkdir(botMemDir, { recursive: true });
      await writeFile(join(botMemDir, 'MEMORY.md'), `# ${botId}\n`);
    }
    const expectAdmitted = async (): Promise<void> => {
      for (const botId of botIds) {
        const listed = (await runtime.dispatcher.query(
          'core.memory.document.list',
          { target: { scope: 'bot', botId } },
          { caller: CALLER },
        )) as FileList;
        expect(listed.files.map((f) => f.fileKey)).toContain('MEMORY.md');
      }
    };
    const readRegistry = async (): Promise<{
      text: string;
      registry: { version: number; bots: Array<Record<string, unknown>> };
    }> => {
      const text = await readFile(join(dataRoot, 'bots.json'), 'utf8');
      return {
        text,
        registry: JSON.parse(text) as {
          version: number;
          bots: Array<Record<string, unknown>>;
        },
      };
    };

    const imageFile = await readRegistry();
    expect(imageFile.registry.version).toBe(2);
    await expectAdmitted();

    // A stored owner scope makes the writer produce its newest format.
    await store.update(plainBot.botId, plainBot.revision, {
      ownerScope: { kind: 'personal', basis: 'created' },
    });
    const scopedFile = await readRegistry();
    expect(scopedFile.registry.version).toBeGreaterThan(
      imageFile.registry.version,
    );
    expect(
      scopedFile.registry.bots.find((bot) => bot.botId === plainBot.botId),
    ).toMatchObject({ ownerScope: { kind: 'personal', basis: 'created' } });
    await expectAdmitted();

    // A format newer than the writer's newest, and a corrupt file of
    // either written version, still refuse every Bot.
    const corruptOf = (registry: {
      version: number;
      bots: Array<Record<string, unknown>>;
    }): string =>
      JSON.stringify({
        ...registry,
        bots: [
          ...registry.bots,
          { ...registry.bots[registry.bots.length - 1] },
        ],
      });
    for (const refused of [
      JSON.stringify({
        ...scopedFile.registry,
        version: scopedFile.registry.version + 1,
      }),
      corruptOf(imageFile.registry),
      corruptOf(scopedFile.registry),
    ]) {
      await writeFile(join(dataRoot, 'bots.json'), refused, 'utf8');
      for (const botId of botIds) {
        await expect(
          runtime.dispatcher.query(
            'core.memory.document.list',
            { target: { scope: 'bot', botId } },
            { caller: CALLER },
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
      }
    }
  });

  it('rejects a bot id that does not match the allowed format', async () => {
    // The BotIdSchema regex only allows app_advisor or bot_<ULID>; any
    // path-traversal string is rejected at schema validation before the
    // containment check even runs.
    await expect(
      runtime.dispatcher.query(
        'core.memory.document.list',
        { target: { scope: 'bot', botId: '../user' } },
        { caller: CALLER },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
  });

  it('refuses a workspace scope when no workspaceKnown is provided', async () => {
    await expect(
      runtime.dispatcher.query(
        'core.memory.document.list',
        { target: { scope: 'workspace', workspaceId: 'some-workspace' } },
        { caller: CALLER },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
  });

  it('refuses a workspace scope when the workspace is not found', async () => {
    // Runtime with a workspaceKnown that always returns false.
    const unknownRuntime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'test-ws',
        hostId: 'test-ws',
        authorityId: 'local',
      },
      modules: [
        createDaemonMemoryExplorerModule({
          dataRoot,
          workspaceKnown: () => Promise.resolve(false),
        }),
      ],
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 3_000,
    });
    await unknownRuntime.start();
    try {
      await expect(
        unknownRuntime.dispatcher.query(
          'core.memory.document.list',
          { target: { scope: 'workspace', workspaceId: 'missing-ws' } },
          { caller: CALLER },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
    } finally {
      await unknownRuntime.shutdown('test');
    }
  });

  it('refuses bot-scope write operations with capability_unavailable', async () => {
    // No live Bots gate is present, so even a local desktop caller must
    // receive a typed refusal on each write.
    // Instructions (keyed idempotency) require a valid revision (TAG, non-null)
    // and an idempotencyKey in both params._meta and call options metadata so
    // the dispatcher passes schema validation and routes to the handler where
    // the bot guard actually fires.
    const botId = 'app_advisor' as const;
    const target = { scope: 'bot' as const, botId };
    const rev = sha256('');
    const refused = {
      payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
    };
    const opts = (
      key: string,
    ): { caller: typeof CALLER; metadata: { idempotencyKey: string } } => ({
      caller: CALLER,
      metadata: { idempotencyKey: key },
    });
    const meta = (key: string): { idempotencyKey: string } => ({
      idempotencyKey: key,
    });
    await expect(
      runtime.dispatcher.instruction(
        'core.memory.document.write',
        {
          target,
          fileKey: 'MEMORY.md',
          revision: rev,
          body: '# x',
          title: 'x',
          _meta: meta('bot-write-guard-doc-write'),
        },
        opts('bot-write-guard-doc-write'),
      ),
    ).rejects.toMatchObject(refused);
    await expect(
      runtime.dispatcher.instruction(
        'core.memory.document.delete',
        {
          target,
          fileKey: 'MEMORY.md',
          revision: rev,
          _meta: meta('bot-write-guard-doc-delete'),
        },
        opts('bot-write-guard-doc-delete'),
      ),
    ).rejects.toMatchObject(refused);
    await expect(
      runtime.dispatcher.instruction(
        'core.memory.item.update',
        {
          target,
          fileKey: 'MEMORY.md',
          itemId: 'item-1',
          revision: rev,
          text: 'x',
          _meta: meta('bot-write-guard-item-update'),
        },
        opts('bot-write-guard-item-update'),
      ),
    ).rejects.toMatchObject(refused);
    await expect(
      runtime.dispatcher.instruction(
        'core.memory.item.delete',
        {
          target,
          fileKey: 'MEMORY.md',
          itemId: 'item-1',
          revision: rev,
          _meta: meta('bot-write-guard-item-delete'),
        },
        opts('bot-write-guard-item-delete'),
      ),
    ).rejects.toMatchObject(refused);
  });

  it('rejects a workspace id containing path traversal segments', async () => {
    const wsRuntime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'test-ws-trav',
        hostId: 'test-ws-trav',
        authorityId: 'local',
      },
      modules: [
        createDaemonMemoryExplorerModule({
          dataRoot,
          workspaceKnown: () => Promise.resolve(true),
        }),
      ],
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 3_000,
    });
    await wsRuntime.start();
    try {
      await expect(
        wsRuntime.dispatcher.query(
          'core.memory.document.list',
          { target: { scope: 'workspace', workspaceId: '../user' } },
          { caller: CALLER },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
    } finally {
      await wsRuntime.shutdown('test');
    }
  });

  it('serves a known workspace scope', async () => {
    const wsId = 'test-workspace';
    const wsMemDir = join(dataRoot, 'workspaces', wsId, 'memory');
    await mkdir(wsMemDir, { recursive: true });
    await writeFile(join(wsMemDir, 'MEMORY.md'), '# Workspace Memory\n');
    const wsRuntime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'test-ws2',
        hostId: 'test-ws2',
        authorityId: 'local',
      },
      modules: [
        createDaemonMemoryExplorerModule({
          dataRoot,
          workspaceKnown: (id: string) => Promise.resolve(id === wsId),
        }),
      ],
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 3_000,
    });
    await wsRuntime.start();
    try {
      const result = (await wsRuntime.dispatcher.query(
        'core.memory.document.list',
        { target: { scope: 'workspace', workspaceId: wsId } },
        { caller: CALLER },
      )) as FileList;
      expect(result.files.map((f) => f.fileKey)).toContain('MEMORY.md');
    } finally {
      await wsRuntime.shutdown('test');
    }
  });

  it('uses a scoped dataRootResolver without mutating process-global state across non-LIFO lifecycles', async () => {
    const previousGlobal = registeredCanopyDataRootResolver();
    const sentinelGlobal = (): string => join(dataRoot, 'unused-global-root');
    registerCanopyDataRootResolver(sentinelGlobal);

    const rootA = await realpath(await mkdtemp(join(tmpdir(), 'can9910-a-')));
    const rootB = await realpath(await mkdtemp(join(tmpdir(), 'can9910-b-')));
    const resolverA = jest.fn(() => rootA);
    const resolverB = jest.fn(() => rootB);

    const runtimeA = createRuntimeProfileGraph({
      profile: 'core',
      identity: { runtimeId: 'test-a', hostId: 'test-a', authorityId: 'local' },
      modules: [
        createDaemonMemoryExplorerModule({
          dataRoot: join(dataRoot, 'ignored-a'),
          dataRootResolver: resolverA,
        }),
      ],
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 3_000,
    });
    const runtimeB = createRuntimeProfileGraph({
      profile: 'core',
      identity: { runtimeId: 'test-b', hostId: 'test-b', authorityId: 'local' },
      modules: [
        createDaemonMemoryExplorerModule({
          dataRoot: join(dataRoot, 'ignored-b'),
          dataRootResolver: resolverB,
        }),
      ],
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 3_000,
    });

    try {
      await mkdir(join(rootA, 'memory'), { recursive: true });
      await writeFile(join(rootA, 'memory', 'MEMORY.md'), '# Root A\n');
      await mkdir(join(rootB, 'memory'), { recursive: true });
      await writeFile(join(rootB, 'memory', 'MEMORY.md'), '# Root B\n');
      await mkdir(join(rootB, 'bots', 'app_advisor', 'memory'), {
        recursive: true,
      });
      await writeFile(
        join(rootB, 'bots', 'app_advisor', 'memory', 'MEMORY.md'),
        '# Bot B\n',
      );
      // Bot reads need live admission under B's own root (CAN-9910 M-Bot).
      await admitBots(rootB, []);

      await runtimeA.start();
      await runtimeB.start();
      // Starting both modules must leave the process-global resolver intact.
      expect(registeredCanopyDataRootResolver()).toBe(sentinelGlobal);

      // Non-LIFO stop: stop A before B.
      await runtimeA.shutdown('test');
      expect(registeredCanopyDataRootResolver()).toBe(sentinelGlobal);

      // B still resolves its own user and bot scopes via its scoped resolver.
      const userDoc = await runtimeB.dispatcher.query(
        'core.memory.document.read',
        { target: { scope: 'user' }, fileKey: 'MEMORY.md' },
        { caller: CALLER },
      );
      expect(userDoc).toMatchObject({
        fileKey: 'MEMORY.md',
        revision: sha256('# Root B\n'),
      });
      const botList = (await runtimeB.dispatcher.query(
        'core.memory.document.list',
        { target: { scope: 'bot', botId: 'app_advisor' } },
        { caller: CALLER },
      )) as FileList;
      expect(botList.files.map((f) => f.fileKey)).toContain('MEMORY.md');
      expect(resolverB).toHaveBeenCalled();

      await runtimeB.shutdown('test');
      expect(registeredCanopyDataRootResolver()).toBe(sentinelGlobal);
    } finally {
      await runtimeA.shutdown('test').catch(() => undefined);
      await runtimeB.shutdown('test').catch(() => undefined);
      registerCanopyDataRootResolver(previousGlobal);
      await rm(rootA, { recursive: true, force: true });
      await rm(rootB, { recursive: true, force: true });
    }
  });
});

const STATUS_CALLER: CanopyCallerDescriptor = {
  principalId: 'user',
  clientInstanceId: 'test:consolidation-status',
  authorityId: 'local',
  interfaceKind: 'desktop',
  grants: [...CORE_MEMORY_CONSOLIDATION_STATUS_CALLER_GRANTS],
};

const VALID_INPUT_HASH = 'a'.repeat(64);
const SAMPLE_METRICS = {
  indexBytes: 512,
  topicCount: 3,
  topicBytes: 2048,
  inputBytes: 1024,
  growthBytes: 128,
  growthRatio: 0.25,
  brokenLinkCount: 0,
  orphanTopicCount: 1,
  repairedLinkCount: 2,
};

posix(
  'the daemon memory consolidation status for local-memory:consolidation-status (CAN-9910 M2a)',
  () => {
    let dataRoot: string;
    let runtime: ReturnType<typeof createRuntimeProfileGraph>;

    beforeEach(async () => {
      dataRoot = await realpath(await mkdtemp(join(tmpdir(), 'can9910-m2a-')));
      runtime = createRuntimeProfileGraph({
        profile: 'core',
        identity: {
          runtimeId: 'test-m2a',
          hostId: 'test-m2a',
          authorityId: 'local',
        },
        modules: [createDaemonMemoryConsolidationModule(dataRoot)],
        phaseDeadlineMs: 5_000,
        shutdownTimeoutMs: 3_000,
      });
      await runtime.start();
    });

    afterEach(async () => {
      await runtime.shutdown('test');
      await rm(dataRoot, { recursive: true, force: true });
    });

    it('returns empty status when the user scope has no files yet', async () => {
      const result = await runtime.dispatcher.query(
        'core.memory.consolidation.status.get',
        { target: { scope: 'user' } },
        { caller: STATUS_CALLER },
      );
      expect(result).toEqual({
        pendingNotes: 0,
        metrics: null,
        running: false,
        rebuilding: false,
        lastRunAt: null,
        lastResult: null,
        lastReason: null,
        lastConsolidatedAt: null,
      });
    });

    it('counts pending .md inbox notes and reads consolidation-status.json metrics', async () => {
      const memDir = join(dataRoot, 'memory');
      await mkdir(join(memDir, 'inbox', 'nested-dir'), { recursive: true });
      await writeFile(join(memDir, 'inbox', '2026-12-10-a.md'), '# Note A\n');
      await writeFile(join(memDir, 'inbox', '2026-12-10-b.md'), '# Note B\n');
      await writeFile(join(memDir, 'inbox', '.hidden.md'), '# Ignored\n');
      await writeFile(join(memDir, 'inbox', 'UPPER.MD'), '# Ignored\n');
      await writeFile(join(memDir, 'inbox', 'notes.txt'), 'Ignored\n');
      await writeFile(
        join(memDir, 'consolidation-status.json'),
        JSON.stringify({
          version: 1,
          lastConsolidatedAt: '2026-12-10T10:00:00.000Z',
          lastInputHash: VALID_INPUT_HASH,
          lastRunAt: '2026-12-10T11:00:00.000Z',
          lastResult: 'skipped',
          lastReason: 'clean',
          history: [
            {
              at: '2026-12-10T10:00:00.000Z',
              result: 'success',
              metrics: SAMPLE_METRICS,
            },
          ],
        }),
      );

      const result = await runtime.dispatcher.query(
        'core.memory.consolidation.status.get',
        { target: { scope: 'user' } },
        { caller: STATUS_CALLER },
      );
      expect(result).toEqual({
        pendingNotes: 2,
        metrics: SAMPLE_METRICS,
        running: false,
        rebuilding: false,
        lastRunAt: '2026-12-10T11:00:00.000Z',
        lastResult: 'skipped',
        lastReason: 'clean',
        lastConsolidatedAt: '2026-12-10T10:00:00.000Z',
      });
    });

    it('falls back to consolidation-state.json when status projection is absent or oversized', async () => {
      const memDir = join(dataRoot, 'memory');
      await mkdir(memDir, { recursive: true });
      await writeFile(
        join(memDir, 'consolidation-status.json'),
        JSON.stringify({
          version: 1,
          lastConsolidatedAt: '2099-12-31T00:00:00.000Z',
          lastInputHash: 'a'.repeat(64),
        }) + ' '.repeat(17_000),
      );
      await writeFile(
        join(memDir, 'consolidation-state.json'),
        JSON.stringify({
          version: 1,
          lastConsolidatedAt: '2026-12-09T09:00:00.000Z',
          lastInputHash: VALID_INPUT_HASH,
        }),
      );

      const result = await runtime.dispatcher.query(
        'core.memory.consolidation.status.get',
        { target: { scope: 'user' } },
        { caller: STATUS_CALLER },
      );
      expect(result).toEqual({
        pendingNotes: 0,
        metrics: null,
        running: false,
        rebuilding: false,
        lastRunAt: '2026-12-09T09:00:00.000Z',
        lastResult: 'success',
        lastReason: null,
        lastConsolidatedAt: '2026-12-09T09:00:00.000Z',
      });
    });

    it('serves a known workspace scope and refuses unknown or unconfigured workspace scopes', async () => {
      await expect(
        runtime.dispatcher.query(
          'core.memory.consolidation.status.get',
          { target: { scope: 'workspace', workspaceId: 'ws-1' } },
          { caller: STATUS_CALLER },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });

      const wsId = 'ws-known';
      const wsMemDir = join(dataRoot, 'workspaces', wsId, 'memory');
      await mkdir(join(wsMemDir, 'inbox'), { recursive: true });
      await writeFile(join(wsMemDir, 'inbox', 'note.md'), '# Workspace note\n');

      const wsRuntime = createRuntimeProfileGraph({
        profile: 'core',
        identity: {
          runtimeId: 'test-m2a-ws',
          hostId: 'test-m2a-ws',
          authorityId: 'local',
        },
        modules: [
          createDaemonMemoryConsolidationStatusModule({
            dataRoot,
            workspaceKnown: (id: string) => Promise.resolve(id === wsId),
          }),
        ],
        phaseDeadlineMs: 5_000,
        shutdownTimeoutMs: 3_000,
      });
      await wsRuntime.start();
      try {
        const known = await wsRuntime.dispatcher.query(
          'core.memory.consolidation.status.get',
          { target: { scope: 'workspace', workspaceId: wsId } },
          { caller: STATUS_CALLER },
        );
        expect(known).toMatchObject({ pendingNotes: 1, running: false });

        await expect(
          wsRuntime.dispatcher.query(
            'core.memory.consolidation.status.get',
            { target: { scope: 'workspace', workspaceId: 'ws-missing' } },
            { caller: STATUS_CALLER },
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'not_found',
            code: 'core.memory.workspace.notFound',
          },
        });
      } finally {
        await wsRuntime.shutdown('test');
      }
    });

    it('serves valid bot scopes, rejects symlinked bot folders without leaking host paths, and rejects malformed bot ids', async () => {
      const botId = 'bot_01j00000000000000000000001';
      const botMemDir = join(dataRoot, 'bots', botId, 'memory');
      await mkdir(join(botMemDir, 'inbox'), { recursive: true });
      await writeFile(join(botMemDir, 'inbox', 'b.md'), '# Bot note\n');
      // Bot status needs live admission (CAN-9910 M-Bot): both Bots active.
      await admitBots(dataRoot, [botId, 'bot_01j00000000000000000000002']);

      const result = await runtime.dispatcher.query(
        'core.memory.consolidation.status.get',
        { target: { scope: 'bot', botId } },
        { caller: STATUS_CALLER },
      );
      expect(result).toMatchObject({ pendingNotes: 1, running: false });

      const linkedBotId = 'bot_01j00000000000000000000002';
      const outsideDir = await realpath(
        await mkdtemp(join(tmpdir(), 'can9910-m2a-outside-')),
      );
      try {
        await mkdir(join(dataRoot, 'bots', linkedBotId), { recursive: true });
        await symlink(
          outsideDir,
          join(dataRoot, 'bots', linkedBotId, 'memory'),
        );
        let caught: unknown;
        try {
          await runtime.dispatcher.query(
            'core.memory.consolidation.status.get',
            { target: { scope: 'bot', botId: linkedBotId } },
            { caller: STATUS_CALLER },
          );
        } catch (error) {
          caught = error;
        }
        expect(caught).toMatchObject({
          payload: { kind: 'not_found', code: 'core.memory.entry.notFound' },
        });
        expect(JSON.stringify(caught)).not.toContain(dataRoot);
        expect(JSON.stringify(caught)).not.toContain(outsideDir);
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
      }

      await expect(
        runtime.dispatcher.query(
          'core.memory.consolidation.status.get',
          { target: { scope: 'bot', botId: '../user' } },
          { caller: STATUS_CALLER },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    });

    it('rejects callers without core.memory.read grant', async () => {
      await expect(
        runtime.dispatcher.query(
          'core.memory.consolidation.status.get',
          { target: { scope: 'user' } },
          { caller: { ...STATUS_CALLER, grants: [] } },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    });

    it('refuses reads after shutdown', async () => {
      const stoppedRuntime = createRuntimeProfileGraph({
        profile: 'core',
        identity: {
          runtimeId: 'test-m2a-stop',
          hostId: 'test-m2a-stop',
          authorityId: 'local',
        },
        modules: [createDaemonMemoryConsolidationModule(dataRoot)],
        phaseDeadlineMs: 5_000,
        shutdownTimeoutMs: 3_000,
      });
      await stoppedRuntime.start();
      await stoppedRuntime.shutdown('test');
      await expect(
        stoppedRuntime.dispatcher.query(
          'core.memory.consolidation.status.get',
          { target: { scope: 'user' } },
          { caller: STATUS_CALLER },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
    });
  },
);

const RESTORE_CALLER: CanopyCallerDescriptor = {
  principalId: 'user',
  clientInstanceId: 'test:snapshot-restore',
  authorityId: 'local',
  interfaceKind: 'test',
  grants: [...CORE_MEMORY_SNAPSHOT_RESTORE_CALLER_GRANTS],
};

const VALID_SNAPSHOT_ID = '2026-12-10T10-00-00-000Z-a1b2c3d4';

async function seedSnapshotFixture(
  memDir: string,
  snapshotId: string,
): Promise<void> {
  const snapshotDir = join(memDir, '.snapshots', snapshotId);
  await mkdir(join(snapshotDir, 'topics'), { recursive: true });
  await writeFile(join(snapshotDir, 'MEMORY.md'), '# Snapshot Memory\n');
  await writeFile(
    join(snapshotDir, 'topics', 'old-topic.md'),
    '# Old Topic\n\nOld detail.\n',
  );
  await writeFile(
    join(snapshotDir, 'snapshot.json'),
    JSON.stringify({
      version: 1,
      createdAt: '2026-12-10T10:00:00.000Z',
      reason: 'consolidation',
      hasIndex: true,
      topics: ['old-topic.md'],
    }),
  );
}

posix('the daemon memory snapshot restore (CAN-9910 M2a)', () => {
  let dataRoot: string;
  let runtime: ReturnType<typeof createRuntimeProfileGraph>;

  beforeEach(async () => {
    dataRoot = await realpath(
      await mkdtemp(join(tmpdir(), 'can9910-m2a-restore-')),
    );
    runtime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'test-m2a-restore',
        hostId: 'test-m2a-restore',
        authorityId: 'local',
      },
      modules: [createDaemonMemorySnapshotRestoreModule(dataRoot)],
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 3_000,
    });
    await runtime.start();
  });

  afterEach(async () => {
    await runtime.shutdown('test');
    await rm(dataRoot, { recursive: true, force: true });
  });

  it('restores a snapshot and returns the previous snapshot id', async () => {
    const memDir = join(dataRoot, 'memory');
    await mkdir(join(memDir, 'topics'), { recursive: true });
    await writeFile(join(memDir, 'MEMORY.md'), '# Current Memory\n');
    await writeFile(
      join(memDir, 'topics', 'current-topic.md'),
      '# Current Topic\n',
    );
    await seedSnapshotFixture(memDir, VALID_SNAPSHOT_ID);

    const files = await listMemoryReplacementFiles(memDir, dataRoot);
    const expectedRevision = memoryReplacementRevision(files);

    const result = await runtime.dispatcher.instruction(
      'core.memory.snapshot.restore',
      {
        target: { scope: 'user' },
        snapshotId: VALID_SNAPSHOT_ID,
        expectedRevision,
        _meta: { idempotencyKey: 'test-restore-01' },
      },
      {
        caller: RESTORE_CALLER,
        metadata: { idempotencyKey: 'test-restore-01' },
      },
    );
    expect(result).toMatchObject({
      status: 'restored',
      reason: null,
    });
    const resultRecord = result as Record<string, unknown>;
    const previousSnapshotId: unknown = resultRecord['previousSnapshotId'];
    expect(previousSnapshotId).not.toBeNull();
    if (typeof previousSnapshotId !== 'string')
      throw new Error('previousSnapshotId was not a string');
    expect(await readFile(join(memDir, 'MEMORY.md'), 'utf8')).toBe(
      '# Snapshot Memory\n',
    );
    expect(await readFile(join(memDir, 'topics', 'old-topic.md'), 'utf8')).toBe(
      '# Old Topic\n\nOld detail.\n',
    );
    await expect(
      readFile(join(memDir, 'topics', 'current-topic.md'), 'utf8'),
    ).rejects.toThrow();
    expect(
      await readFile(
        join(memDir, '.snapshots', previousSnapshotId, 'MEMORY.md'),
        'utf8',
      ),
    ).toBe('# Current Memory\n');
  });

  it('returns conflict when expectedRevision does not match', async () => {
    const memDir = join(dataRoot, 'memory');
    await mkdir(memDir, { recursive: true });
    await writeFile(join(memDir, 'MEMORY.md'), '# Memory\n');
    await seedSnapshotFixture(memDir, VALID_SNAPSHOT_ID);

    await expect(
      runtime.dispatcher.instruction(
        'core.memory.snapshot.restore',
        {
          target: { scope: 'user' },
          snapshotId: VALID_SNAPSHOT_ID,
          expectedRevision: 'a'.repeat(32),
          _meta: { idempotencyKey: 'test-restore-conflict' },
        },
        {
          caller: RESTORE_CALLER,
          metadata: { idempotencyKey: 'test-restore-conflict' },
        },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'conflict',
        code: 'core.memory.revisionConflict',
        // The revision may come from main at request time, not from a
        // listing, so the message must not claim the caller listed it.
        message:
          'Memories changed before the snapshot could be restored, so nothing was changed.',
      },
    });
    // Checked under the write lock before anything is written: no restore
    // backup snapshot, and the scope is as it was.
    expect(await readFile(join(memDir, 'MEMORY.md'), 'utf8')).toBe(
      '# Memory\n',
    );
    expect(
      (await readdir(join(memDir, '.snapshots'))).filter(
        (id) => id !== VALID_SNAPSHOT_ID,
      ),
    ).toEqual([]);
  });

  it('restores nothing into an empty scope the live replica registry no longer leaves device-local', async () => {
    // An empty live scope with a retained snapshot: first enable registers
    // the replica after the desktop chose this writer, and the revision of
    // the old folder still matches.
    const memDir = join(dataRoot, 'memory');
    await mkdir(memDir, { recursive: true });
    await seedSnapshotFixture(memDir, VALID_SNAPSHOT_ID);
    const expectedRevision = memoryReplacementRevision(
      await listMemoryReplacementFiles(memDir, dataRoot),
    );
    const asked: unknown[] = [];
    const guarded = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'test-m2a-restore-owned',
        hostId: 'test-m2a-restore-owned',
        authorityId: 'local',
      },
      modules: [
        createDaemonMemorySnapshotRestoreModule(
          dataRoot,
          undefined,
          undefined,
          undefined,
          (target) => {
            asked.push(target);
            return false;
          },
        ),
      ],
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 3_000,
    });
    await guarded.start();
    try {
      await expect(
        guarded.dispatcher.instruction(
          'core.memory.snapshot.restore',
          {
            target: { scope: 'user' },
            snapshotId: VALID_SNAPSHOT_ID,
            expectedRevision,
            _meta: { idempotencyKey: 'test-restore-moved' },
          },
          {
            caller: RESTORE_CALLER,
            metadata: { idempotencyKey: 'test-restore-moved' },
          },
        ),
      ).rejects.toMatchObject({
        payload: { kind: 'conflict', code: 'core.memory.revisionConflict' },
      });
    } finally {
      await guarded.shutdown('test');
    }
    expect(asked).toEqual([{ scope: 'user' }]);
    // Refused under the write lock before anything is written.
    await expect(readFile(join(memDir, 'MEMORY.md'), 'utf8')).rejects.toThrow();
    expect(
      (await readdir(join(memDir, '.snapshots'))).filter(
        (id) => id !== VALID_SNAPSHOT_ID,
      ),
    ).toEqual([]);
  });

  it('keeps a failed restore as its key outcome, so the key cannot restore later', async () => {
    const memDir = join(dataRoot, 'memory');
    await mkdir(memDir, { recursive: true });
    await writeFile(join(memDir, 'MEMORY.md'), '# Memory\n');
    await seedSnapshotFixture(memDir, VALID_SNAPSHOT_ID);
    const key = 'test-restore-failed-key';
    const send = (expectedRevision: string): Promise<unknown> =>
      runtime.dispatcher.instruction(
        'core.memory.snapshot.restore',
        {
          target: { scope: 'user' },
          snapshotId: VALID_SNAPSHOT_ID,
          expectedRevision,
          _meta: { idempotencyKey: key },
        },
        { caller: RESTORE_CALLER, metadata: { idempotencyKey: key } },
      );

    await expect(send('a'.repeat(32))).rejects.toMatchObject({
      payload: { kind: 'conflict', code: 'core.memory.revisionConflict' },
    });
    // The same request replays the conflict.
    await expect(send('a'.repeat(32))).rejects.toMatchObject({
      payload: { kind: 'conflict', code: 'core.memory.revisionConflict' },
    });
    // The same key with the current revision is refused, not run.
    const current = memoryReplacementRevision(
      await listMemoryReplacementFiles(memDir, dataRoot),
    );
    await expect(send(current)).rejects.toMatchObject({
      payload: {
        kind: 'conflict',
        message: 'This idempotency key was used with other parameters.',
      },
    });
    expect(await readFile(join(memDir, 'MEMORY.md'), 'utf8')).toBe(
      '# Memory\n',
    );
  });

  it('rejects an invalid snapshot id format', async () => {
    const memDir = join(dataRoot, 'memory');
    await mkdir(memDir, { recursive: true });

    const files = await listMemoryReplacementFiles(memDir, dataRoot);
    const expectedRevision = memoryReplacementRevision(files);

    await expect(
      runtime.dispatcher.instruction(
        'core.memory.snapshot.restore',
        {
          target: { scope: 'user' },
          snapshotId: 'not-a-valid-snapshot-id',
          expectedRevision,
          _meta: { idempotencyKey: 'test-restore-bad-id' },
        },
        {
          caller: RESTORE_CALLER,
          metadata: { idempotencyKey: 'test-restore-bad-id' },
        },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found', code: 'core.memory.entry.notFound' },
    });
  });

  it('rejects a valid-format snapshot id that does not exist on disk', async () => {
    const memDir = join(dataRoot, 'memory');
    await mkdir(memDir, { recursive: true });
    await writeFile(join(memDir, 'MEMORY.md'), '# Memory\n');

    const files = await listMemoryReplacementFiles(memDir, dataRoot);
    const expectedRevision = memoryReplacementRevision(files);

    await expect(
      runtime.dispatcher.instruction(
        'core.memory.snapshot.restore',
        {
          target: { scope: 'user' },
          snapshotId: '2026-12-10T12-00-00-000Z-deadbeef',
          expectedRevision,
          _meta: { idempotencyKey: 'test-restore-missing' },
        },
        {
          caller: RESTORE_CALLER,
          metadata: { idempotencyKey: 'test-restore-missing' },
        },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found', code: 'core.memory.entry.notFound' },
    });
  });

  it('rejects callers without core.memory.write grant', async () => {
    const memDir = join(dataRoot, 'memory');
    await mkdir(memDir, { recursive: true });
    const files = await listMemoryReplacementFiles(memDir, dataRoot);
    const expectedRevision = memoryReplacementRevision(files);

    await expect(
      runtime.dispatcher.instruction(
        'core.memory.snapshot.restore',
        {
          target: { scope: 'user' },
          snapshotId: VALID_SNAPSHOT_ID,
          expectedRevision,
          _meta: { idempotencyKey: 'test-restore-perm' },
        },
        {
          caller: {
            ...RESTORE_CALLER,
            grants: [RESTORE_CALLER.grants[0]], // read only, no write
          },
          metadata: { idempotencyKey: 'test-restore-perm' },
        },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
  });

  it('refuses writes after runtime shutdown', async () => {
    const stoppedRuntime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'test-restore-stop',
        hostId: 'test-restore-stop',
        authorityId: 'local',
      },
      modules: [createDaemonMemorySnapshotRestoreModule(dataRoot)],
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 3_000,
    });
    await stoppedRuntime.start();
    await stoppedRuntime.shutdown('test');

    const memDir = join(dataRoot, 'memory');
    await mkdir(memDir, { recursive: true });
    const files = await listMemoryReplacementFiles(memDir, dataRoot);
    const expectedRevision = memoryReplacementRevision(files);

    await expect(
      stoppedRuntime.dispatcher.instruction(
        'core.memory.snapshot.restore',
        {
          target: { scope: 'user' },
          snapshotId: VALID_SNAPSHOT_ID,
          expectedRevision,
          _meta: { idempotencyKey: 'test-restore-stop' },
        },
        {
          caller: RESTORE_CALLER,
          metadata: { idempotencyKey: 'test-restore-stop' },
        },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
  });

  it('restores a workspace-scope snapshot when the workspace is known to the loader', async () => {
    const wsId = 'test-ws-restore';
    const wsLoader: CoreWorkspaceReadsLoader = {
      load: () =>
        Promise.resolve({
          handlers: {
            'core.workspace.list': () =>
              Promise.resolve({
                items: [{ workspaceId: wsId }],
                nextCursor: null,
              }),
          } as unknown as CoreWorkspaceReadHandlers,
          stop: () => {},
        }),
      stop: () => Promise.resolve(),
    };
    const wsRuntime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'test-restore-ws',
        hostId: 'test-restore-ws',
        authorityId: 'local',
      },
      modules: [createDaemonMemorySnapshotRestoreModule(dataRoot, wsLoader)],
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 3_000,
    });
    await wsRuntime.start();
    try {
      const wsMemDir = join(dataRoot, 'workspaces', wsId, 'memory');
      await mkdir(join(wsMemDir, 'topics'), { recursive: true });
      await writeFile(join(wsMemDir, 'MEMORY.md'), '# Workspace Memory\n');
      await seedSnapshotFixture(wsMemDir, VALID_SNAPSHOT_ID);

      const files = await listMemoryReplacementFiles(wsMemDir, dataRoot);
      const expectedRevision = memoryReplacementRevision(files);

      const result = await wsRuntime.dispatcher.instruction(
        'core.memory.snapshot.restore',
        {
          target: { scope: 'workspace', workspaceId: wsId },
          snapshotId: VALID_SNAPSHOT_ID,
          expectedRevision,
          _meta: { idempotencyKey: 'test-ws-restore-01' },
        },
        {
          caller: RESTORE_CALLER,
          metadata: { idempotencyKey: 'test-ws-restore-01' },
        },
      );
      expect(result).toMatchObject({ status: 'restored', reason: null });
      expect(await readFile(join(wsMemDir, 'MEMORY.md'), 'utf8')).toBe(
        '# Snapshot Memory\n',
      );
    } finally {
      await wsRuntime.shutdown('test');
    }
  });

  // CAN-9910 MS(b): the daemon's consolidation tracker, its sync engine's
  // first enable and its snapshot restore take one run registry, so one
  // scope never runs two of them at once.
  it('runs one consolidate, rebuild, restore or first enable of a scope at a time', async () => {
    const memDir = join(dataRoot, 'memory');
    await mkdir(join(memDir, 'topics'), { recursive: true });
    await writeFile(join(memDir, 'MEMORY.md'), '# Current Memory\n');
    await seedSnapshotFixture(memDir, VALID_SNAPSHOT_ID);
    const expectedRevision = memoryReplacementRevision(
      await listMemoryReplacementFiles(memDir, dataRoot),
    );
    const restore = (key: string): Promise<unknown> =>
      runtime.dispatcher.instruction(
        'core.memory.snapshot.restore',
        {
          target: { scope: 'user' },
          snapshotId: VALID_SNAPSHOT_ID,
          expectedRevision,
          _meta: { idempotencyKey: key },
        },
        { caller: RESTORE_CALLER, metadata: { idempotencyKey: key } },
      );
    const busy = {
      status: 'skipped',
      reason: 'already-running',
      previousSnapshotId: null,
    };
    const { runTracker } = daemonMemoryConsolidationShared({
      resolveScope: () => null,
      consolidate: () => Promise.reject(new Error('not used')),
    });

    // A first enable holds the scope: no consolidate and no restore.
    expect(beginLocalMemoryConsolidationRun(memDir, 'first_enable')).toBe(true);
    try {
      expect(runTracker.isRunning(memDir)).toBe(true);
      expect(runTracker.begin(memDir, 'consolidation')).toBe(false);
      await expect(restore('ms-b-first-enable')).resolves.toEqual(busy);
    } finally {
      endLocalMemoryConsolidationRun(memDir);
    }

    // A rebuild holds it: no first enable and no restore.
    expect(runTracker.begin(memDir, 'rebuild')).toBe(true);
    try {
      expect(runTracker.isRebuilding(memDir)).toBe(true);
      expect(beginLocalMemoryConsolidationRun(memDir, 'first_enable')).toBe(
        false,
      );
      await expect(restore('ms-b-rebuild')).resolves.toEqual(busy);
    } finally {
      runTracker.end(memDir);
    }
    expect(await readFile(join(memDir, 'MEMORY.md'), 'utf8')).toBe(
      '# Current Memory\n',
    );

    // Two restores at once: one restores, the other finds the scope held.
    const results = await Promise.all([
      restore('ms-b-restore-a'),
      restore('ms-b-restore-b'),
    ]);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'restored', reason: null }),
        busy,
      ]),
    );
    expect(isLocalMemoryConsolidationRunning(memDir)).toBe(false);
    expect(await readFile(join(memDir, 'MEMORY.md'), 'utf8')).toBe(
      '# Snapshot Memory\n',
    );
  });
});

// D6 disposition coverage: verifies that the operation each IPC channel
// dispatches (IPC_CHANNELS.localMemoryList → core.memory.document.list, etc.)
// is registered in the protocol schema, so the type-level contract between the
// Electron route and the daemon module cannot silently drift.
describe('protocol schema: M1a IPC-to-operation bindings (CAN-9910 D6)', () => {
  it('IPC_CHANNELS.localMemoryList operation (core.memory.document.list) is registered', () => {
    expect(
      CORE_MEMORY_EXPLORER_QUERY_DEFINITIONS['core.memory.document.list'],
    ).toBeDefined();
  });
  it('IPC_CHANNELS.localMemoryRead operation (core.memory.document.read) is registered', () => {
    expect(
      CORE_MEMORY_EXPLORER_QUERY_DEFINITIONS['core.memory.document.read'],
    ).toBeDefined();
  });
  it('IPC_CHANNELS.localMemoryUpdateFile operation (core.memory.document.write) is registered', () => {
    expect(
      CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS[
        'core.memory.document.write'
      ],
    ).toBeDefined();
  });
  it('IPC_CHANNELS.localMemoryDeleteFile operation (core.memory.document.delete) is registered', () => {
    expect(
      CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS[
        'core.memory.document.delete'
      ],
    ).toBeDefined();
  });
  it('IPC_CHANNELS.localMemoryUpdateItem operation (core.memory.item.update) is registered', () => {
    expect(
      CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS['core.memory.item.update'],
    ).toBeDefined();
  });
  it('IPC_CHANNELS.localMemoryDeleteItem operation (core.memory.item.delete) is registered', () => {
    expect(
      CORE_MEMORY_EXPLORER_INSTRUCTION_DEFINITIONS['core.memory.item.delete'],
    ).toBeDefined();
  });
});

import type * as CorePlatform from '@canopy/core-platform';
// CAN-9910 M1a: covers the two pure error-classification functions that
// govern when a daemon Explorer CRUD failure falls back to in-process.
// These decisions are the ones most likely to regress silently; keeping them
// as named golden cases documents the intended contract.
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type {
  MemoryEntryGetResult,
  MemorySearchResult,
} from '@canopy/protocol/canopy-core';
import { CanopyClientError } from '@canopy/core-client';
import {
  DAEMON_MEMORY_EXPLORER_PLATFORMS,
  explorerInProcess,
  explorerWriteInProcess,
  writeMemoryDocumentInDaemon,
  deleteMemoryDocumentInDaemon,
  updateMemoryItemInDaemon,
  deleteMemoryItemInDaemon,
} from '../main/lib/daemon-memory-explorer-route';
// Snapshot restore uses the Explorer write fallback policy (CAN-9910 M2a).
import { explorerWriteInProcess as restoreInProcess } from '../main/lib/daemon-memory-explorer-route';
import type * as DaemonOwner from '../main/canopy-runtime/electron-daemon-owner';
import { INTERFACE_RELAY_ALLOWLIST } from '../main/canopy-runtime/renderer-relay/interface-allowlist.generated';

const mockGet = jest.fn();
const mockInstruction = jest.fn();
const mockOpenStream = jest.fn();
const mockDisposeListeners: Array<() => void> = [];
let mockOs: 'darwin' | 'linux' | 'win32' = 'linux';
// CAN-9913 PR 7.11y: set to fail main's daemon host lookup before any dial.
let mockHostLookupFailure: Error | null = null;
let mockCanonicalDataRoot: string | undefined;
jest.mock('@canopy/core-platform', () => ({
  ...jest.requireActual<typeof CorePlatform>('@canopy/core-platform'),
  hostPlatformOperatingSystem: (): 'darwin' | 'linux' | 'win32' => mockOs,
}));
jest.mock('../main/canopy-runtime/electron-daemon-access', () => ({
  getElectronDaemonHost: (): Promise<unknown> =>
    Promise.resolve({
      authorityId: 'local',
      launch: { dataRootHash: 'a'.repeat(64), ports: {} },
      owner: {
        isSpawnedDaemon: (): Promise<boolean> => Promise.resolve(false),
        claim: jest.fn(),
        connectClaim: jest.fn(),
      },
    }),
  getElectronDaemonFilesContext: (): Promise<{
    authorityId: string;
    canonicalDataRoot?: string;
  }> =>
    mockHostLookupFailure
      ? Promise.reject(mockHostLookupFailure)
      : Promise.resolve({
          authorityId: 'local',
          ...(mockCanonicalDataRoot !== undefined
            ? { canonicalDataRoot: mockCanonicalDataRoot }
            : {}),
        }),
  getElectronDaemonConnections: (): { get: typeof mockGet } => ({
    get: mockGet,
  }),
  onElectronDaemonConnectionsDisposed: (listener: () => void): (() => void) => {
    mockDisposeListeners.push(listener);
    return () => {
      const idx = mockDisposeListeners.indexOf(listener);
      if (idx >= 0) mockDisposeListeners.splice(idx, 1);
    };
  },
}));
/**
 * CAN-9913: Jest keeps every `jest.doMock` factory and every test function,
 * and with them the describe scope they were written in, until this file
 * ends. A describe that loads an isolated module registry assigns this to the
 * variables holding that registry's modules once its tests are done, so the
 * registry can be collected. Nothing reads them after that.
 */
const RELEASED: never = undefined as never;
/**
 * CAN-9913: called first in a describe that loads isolated module registries.
 * Once its tests are done it drops what would keep those registries alive
 * until this file ends: the calls its mocks recorded (their arguments include
 * the isolated modules' callbacks; implementations stay), and the connection
 * disposal listeners its isolated routes added to the shared access mock,
 * which an isolated registry reuses from the file's own registry.
 */
function releaseIsolatedRegistriesAfterAll(): void {
  let listenersBefore = 0;
  beforeAll(() => {
    listenersBefore = mockDisposeListeners.length;
  });
  afterAll(() => {
    mockDisposeListeners.splice(listenersBefore);
    jest.clearAllMocks();
  });
}
// CAN-9913 PR 7.11y: the fail-closed cases latch the daemon and watch the
// fallback telemetry; every other case keeps an unlatched daemon.
let mockLatched = false;
const mockNoteFallback = jest.fn();
jest.mock('../main/canopy-runtime/electron-daemon-health', () => ({
  getElectronDaemonHealth: (): {
    getHold: () => 'none';
    isLatched: () => boolean;
    setConsumerEnabled: () => void;
    noteFallback: (...args: unknown[]) => void;
  } => ({
    getHold: () => 'none',
    isLatched: (): boolean => mockLatched,
    setConsumerEnabled: (): void => undefined,
    noteFallback: (...args: unknown[]): void => {
      mockNoteFallback(...args);
    },
  }),
}));
// Scopes ("user", "workspace:<id>") the memory sync host resolves to an
// account replica; empty means every scope is device-local. The rest of the
// module stays real: the import restage case needs its folder resolvers.
const mockReplicaScopes = new Set<string>();
jest.mock('../main/memory/local/scope-resolver', () => ({
  ...jest.requireActual<object>('../main/memory/local/scope-resolver'),
  resolveLocalMemoryScope: (scope: {
    scope: string;
    workspaceId?: string;
  }): { scope: unknown; location: 'account-replica' | 'device-local' } => ({
    scope,
    location: mockReplicaScopes.has(
      scope.scope === 'workspace'
        ? `workspace:${scope.workspaceId}`
        : scope.scope,
    )
      ? 'account-replica'
      : 'device-local',
  }),
}));
jest.mock('../main/memory/local/workspace-scope', () => ({
  resolveMemoryWorkspaceId: (): Promise<string> => Promise.resolve('ws-1'),
}));

function opError(
  kind: CanopyOperationError['payload']['kind'],
  opts: {
    code?: CanopyOperationError['payload']['code'];
    retryKind?: string;
  } = {},
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message: 'test',
    ...(opts.code !== undefined ? { code: opts.code } : {}),
    retry: { kind: (opts.retryKind ?? 'never') as 'never' },
  });
}

describe('explorerInProcess fallback policy (CAN-9910 M1a)', () => {
  it('falls back on capability_unavailable (daemon unavailable or no operation)', () => {
    expect(explorerInProcess(opError('capability_unavailable'))).toBe(true);
  });

  it('falls back on not_found with no code (lapsed lease or missing session)', () => {
    expect(explorerInProcess(opError('not_found'))).toBe(true);
  });

  it('falls back on not_found with a non-core.memory code (operation not installed)', () => {
    expect(
      explorerInProcess(opError('not_found', { code: 'core.other.thing' })),
    ).toBe(true);
  });

  it('falls back on workspace.notFound (daemon index may lag, in-process resolves it)', () => {
    expect(
      explorerInProcess(
        opError('not_found', { code: 'core.memory.workspace.notFound' }),
      ),
    ).toBe(true);
  });

  it('surfaces entry.notFound directly — a genuinely missing file, not a routing issue', () => {
    expect(
      explorerInProcess(
        opError('not_found', { code: 'core.memory.entry.notFound' }),
      ),
    ).toBe(false);
  });

  it('surfaces deleteNotAllowed directly — permission error, not a routing issue', () => {
    expect(
      explorerInProcess(
        opError('failed_precondition', {
          code: 'core.memory.deleteNotAllowed',
        }),
      ),
    ).toBe(false);
  });

  it('surfaces tooManyFiles directly — capacity limit, not a routing issue', () => {
    expect(
      explorerInProcess(
        opError('failed_precondition', { code: 'core.memory.tooManyFiles' }),
      ),
    ).toBe(false);
  });

  it('surfaces conflict directly — a revision mismatch is a user-visible error', () => {
    expect(
      explorerInProcess(
        opError('conflict', { code: 'core.memory.revisionConflict' }),
      ),
    ).toBe(false);
  });

  it('does not fall back on a plain Error (not a protocol error)', () => {
    expect(explorerInProcess(new Error('some error'))).toBe(false);
  });
});

describe('explorerWriteInProcess fallback policy (CAN-9910 M1a)', () => {
  it('never falls back when retry is same_idempotency_key — write may already have committed', () => {
    expect(
      explorerWriteInProcess(
        opError('capability_unavailable', {
          retryKind: 'same_idempotency_key',
        }),
      ),
    ).toBe(false);
  });

  it('falls back on capability_unavailable without same_idempotency_key', () => {
    expect(explorerWriteInProcess(opError('capability_unavailable'))).toBe(
      true,
    );
  });

  it('falls back on not_found with no code (lapsed lease before write committed)', () => {
    expect(explorerWriteInProcess(opError('not_found'))).toBe(true);
  });

  it('surfaces entry.notFound directly — same as reads', () => {
    expect(
      explorerWriteInProcess(
        opError('not_found', { code: 'core.memory.entry.notFound' }),
      ),
    ).toBe(false);
  });
});

describe('restoreInProcess fallback policy (CAN-9910 M2a)', () => {
  it('never falls back when retry is same_idempotency_key — write may already have committed', () => {
    expect(
      restoreInProcess(
        opError('capability_unavailable', {
          retryKind: 'same_idempotency_key',
        }),
      ),
    ).toBe(false);
  });

  it('falls back on capability_unavailable without same_idempotency_key', () => {
    expect(restoreInProcess(opError('capability_unavailable'))).toBe(true);
  });

  it('falls back on not_found with no code (lapsed lease before write committed)', () => {
    expect(restoreInProcess(opError('not_found'))).toBe(true);
  });

  it('falls back on workspace.notFound (daemon index may lag, in-process resolves it)', () => {
    expect(
      restoreInProcess(
        opError('not_found', { code: 'core.memory.workspace.notFound' }),
      ),
    ).toBe(true);
  });

  it('surfaces entry.notFound directly — a genuinely missing snapshot, not a routing issue', () => {
    expect(
      restoreInProcess(
        opError('not_found', { code: 'core.memory.entry.notFound' }),
      ),
    ).toBe(false);
  });

  it('surfaces conflict directly — a revision mismatch is a user-visible error', () => {
    expect(
      restoreInProcess(
        opError('conflict', { code: 'core.memory.revisionConflict' }),
      ),
    ).toBe(false);
  });

  it('does not fall back on a plain Error (not a protocol error)', () => {
    expect(restoreInProcess(new Error('some error'))).toBe(false);
  });

  it('snapshot restore is withheld from the renderer relay (CAN-6005: write ops are daemon-only)', () => {
    expect(INTERFACE_RELAY_ALLOWLIST.authority.instruction).not.toContain(
      'core.memory.snapshot.restore',
    );
  });
});

describe('Explorer write route commit boundary', () => {
  const target = { scope: 'user' } as const;
  const request = {
    fileKey: 'topics/a.md',
    revision: 'a'.repeat(64),
    body: 'updated',
    text: 'updated',
    itemId: '0:1',
    idempotencyKey: 'write-key',
  };
  const writes = [
    ['document write', writeMemoryDocumentInDaemon],
    ['document delete', deleteMemoryDocumentInDaemon],
    ['item update', updateMemoryItemInDaemon],
    ['item delete', deleteMemoryItemInDaemon],
  ] as const;

  it.each(writes)(
    'never reruns %s in process after its connection closes',
    async (_name, write) => {
      const connection = new AbortController();
      const error = opError('capability_unavailable');
      mockInstruction.mockImplementation((): Promise<never> => {
        connection.abort();
        return Promise.reject(error);
      });
      mockGet.mockResolvedValue({
        client: { signal: connection.signal, instruction: mockInstruction },
      });
      const fallback = jest.fn(
        (): Promise<never> => Promise.reject(new Error('unexpected fallback')),
      );
      await expect(write(target, request, fallback, false)).rejects.toBe(error);
      expect(mockInstruction).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
    },
  );

  it.each(writes)(
    'can fall back for %s before it acquires a session',
    async (_name, write) => {
      mockGet.mockRejectedValue(opError('capability_unavailable'));
      const fallback = jest.fn(
        (): Promise<never> => Promise.reject(new Error('fallback reached')),
      );
      await expect(write(target, request, fallback, false)).rejects.toThrow(
        'fallback reached',
      );
      expect(mockInstruction).not.toHaveBeenCalled();
      expect(fallback).toHaveBeenCalledTimes(1);
    },
  );

  beforeEach(() => {
    mockGet.mockReset();
    mockInstruction.mockReset();
  });
});

describe('Explorer on Windows (CAN-9905)', () => {
  const target = { scope: 'user' } as const;
  const request = {
    fileKey: 'topics/a.md',
    revision: 'a'.repeat(64),
    body: 'updated',
    idempotencyKey: 'win-write-key',
  };

  beforeEach(() => {
    mockOs = 'win32';
    mockGet.mockReset();
    mockInstruction.mockReset();
  });
  afterEach(() => {
    mockOs = 'linux';
  });

  it('selects every platform: Windows main is the spawned daemon proven peer since CAN-5771 D19', () => {
    expect(DAEMON_MEMORY_EXPLORER_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it('sends a write on win32 as the proven peer', async () => {
    mockInstruction.mockResolvedValue({ revision: 'b'.repeat(64) });
    mockGet.mockResolvedValue({
      client: {
        signal: new AbortController().signal,
        instruction: mockInstruction,
      },
    });
    const fallback = jest.fn(
      (): Promise<never> => Promise.reject(new Error('unexpected fallback')),
    );
    await expect(
      writeMemoryDocumentInDaemon(target, request, fallback as never, false),
    ).resolves.toEqual({ revision: 'b'.repeat(64) });
    expect(mockInstruction).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('keeps a write in process on an attached win32 desktop: the client refuses the unadvertised op before the send', async () => {
    mockInstruction.mockRejectedValue(
      new CanopyClientError({
        kind: 'capability_unavailable',
        message: 'core.memory.document.write is not offered',
        retry: { kind: 'never' },
      }),
    );
    mockGet.mockResolvedValue({
      client: {
        signal: new AbortController().signal,
        instruction: mockInstruction,
      },
    });
    const fallback = jest.fn(
      (): Promise<never> => Promise.reject(new Error('fallback reached')),
    );
    await expect(
      writeMemoryDocumentInDaemon(target, request, fallback as never, false),
    ).rejects.toThrow('fallback reached');
    expect(fallback).toHaveBeenCalledTimes(1);
  });
});

// CAN-9913 PR 7.11y: this computer's own windows fail closed on a daemon
// outage for all eight Explorer, consolidation-status and snapshot-restore
// operations; Remote Control bridge senders keep the in-process fallback.
import { DAEMON_LEASE_REQUIRED_MESSAGE } from '@canopy/core-runtime';
import {
  DAEMON_MEMORY_CONSOLIDATION_PLATFORMS,
  DAEMON_MEMORY_SNAPSHOT_RESTORE_PLATFORMS,
  listMemoryDocumentsInDaemon as failClosedList,
  readMemoryDocumentInDaemon as failClosedRead,
  readMemoryConsolidationStatusInDaemon as failClosedStatus,
  restoreMemorySnapshotInDaemon as failClosedRestore,
} from '../main/lib/daemon-memory-explorer-route';
import { markUnreachable } from '../main/canopy-runtime/electron-daemon-connection';
import { listMemorySnapshotsInDaemon as listSnapshotsOnDaemon } from '../main/lib/daemon-memory-maintenance-read-route';
import { decodeIpcAppError } from '@canopy/desktop-shared/ipc/app-error-rejection';
import type * as LocalMemoryIpc from '../main/ipc/local-memory';
import type * as DesktopSharedTypes from '@canopy/desktop-shared/types';
import type * as CoreMemoryMaintenanceAdapter from '../main/canopy-runtime/core-memory-maintenance-adapter';

describe('memory Explorer fails closed on a daemon outage for local windows (CAN-9913 PR 7.11y)', () => {
  releaseIsolatedRegistriesAfterAll();
  const target = { scope: 'user' } as const;
  const mockQuery = jest.fn();
  type Fallback = () => Promise<never>;
  type Route = (fallback: Fallback, failClosed: boolean) => Promise<unknown>;
  const key = { idempotencyKey: 'fail-closed-key' };
  const doc = { fileKey: 'topics/a.md', revision: 'a'.repeat(64) };
  const ops: ReadonlyArray<[string, 'query' | 'instruction', Route]> = [
    [
      'core.memory.document.list',
      'query',
      (f, c) => failClosedList(target, f, c),
    ],
    [
      'core.memory.document.read',
      'query',
      (f, c) => failClosedRead(target, doc.fileKey, f, c),
    ],
    [
      'core.memory.consolidation.status.get',
      'query',
      (f, c) => failClosedStatus(target, false, f, c),
    ],
    [
      'core.memory.document.write',
      'instruction',
      (f, c) =>
        writeMemoryDocumentInDaemon(
          target,
          { ...doc, body: 'b', ...key },
          f,
          c,
        ),
    ],
    [
      'core.memory.document.delete',
      'instruction',
      (f, c) => deleteMemoryDocumentInDaemon(target, { ...doc, ...key }, f, c),
    ],
    [
      'core.memory.item.update',
      'instruction',
      (f, c) =>
        updateMemoryItemInDaemon(
          target,
          { ...doc, itemId: '0:1', text: 't', ...key },
          f,
          c,
        ),
    ],
    [
      'core.memory.item.delete',
      'instruction',
      (f, c) =>
        deleteMemoryItemInDaemon(
          target,
          { ...doc, itemId: '0:1', ...key },
          f,
          c,
        ),
    ],
    [
      'core.memory.snapshot.restore',
      'instruction',
      (f, c) =>
        failClosedRestore(
          target,
          { snapshotId: 's-1', expectedRevision: doc.revision, ...key },
          f,
          c,
        ),
    ],
  ];
  const writes = ops.filter(([, kind]) => kind === 'instruction');

  function fallback(): jest.Mock<Promise<never>, []> {
    return jest.fn(
      (): Promise<never> => Promise.reject(new Error('fallback reached')),
    );
  }

  function session(signal = new AbortController().signal): void {
    mockGet.mockResolvedValue({
      client: { signal, query: mockQuery, instruction: mockInstruction },
    });
  }

  function refuseWith(error: unknown): void {
    session();
    mockQuery.mockRejectedValue(error);
    mockInstruction.mockRejectedValue(error);
  }

  // The control plane's two code-free lease refusals: at admission (lease
  // required) and fenced in flight (lease expired during the call).
  const LEASE_EXPIRED_IN_FLIGHT = 'The client lease expired.';
  const lapses = [
    ['at admission', DAEMON_LEASE_REQUIRED_MESSAGE],
    ['in flight', LEASE_EXPIRED_IN_FLIGHT],
  ] as const;
  function leaseLapsed(
    retryKind = 'same_request',
    message: string = DAEMON_LEASE_REQUIRED_MESSAGE,
  ): CanopyClientError {
    return new CanopyClientError({
      kind: 'not_found',
      message,
      retry: { kind: retryKind as 'same_request' },
    });
  }
  const withLapses = <Row extends readonly unknown[]>(
    rows: ReadonlyArray<Row>,
  ): Array<readonly [Row[0], string, string, ...Row]> =>
    rows.flatMap((row) =>
      lapses.map(([when, message]) => [row[0], when, message, ...row] as const),
    );

  async function refusalOf(
    call: Promise<unknown>,
  ): Promise<CanopyOperationError['payload']> {
    const error: unknown = await call.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(CanopyOperationError);
    return (error as CanopyOperationError).payload;
  }
  const unavailable = { kind: 'unavailable', retry: { kind: 'same_request' } };

  beforeEach(() => {
    mockLatched = false;
    mockHostLookupFailure = null;
    mockNoteFallback.mockReset();
    mockGet.mockReset();
    mockQuery.mockReset();
    mockInstruction.mockReset();
  });
  afterAll(() => {
    mockLatched = false;
    mockHostLookupFailure = null;
  });

  // Review Run 3 (2): core-daemon's routing refusal for a user or project
  // scope is its answer, whatever main's projection says: neither the
  // Explorer reads nor the snapshot list read in process over it.
  const routingRefusal = (): CanopyClientError =>
    new CanopyClientError({
      kind: 'capability_unavailable',
      message: 'Memory routing is not settled.',
      details: { reason: 'memory_routing_unsettled' },
      retry: { kind: 'never' },
    });
  it.each(
    ops
      .filter(([op]) => op.startsWith('core.memory.document.'))
      .filter(([, kind]) => kind === 'query')
      .flatMap(([op, , route]) =>
        (
          [
            ['a local window', true],
            ['Remote Control', false],
          ] as const
        ).map(([who, failClosed]) => [op, who, failClosed, route] as const),
      ),
  )(
    '%s from %s surfaces the daemon routing refusal: never read in process (CAN-9910 PR1)',
    async (_op, _who, failClosed, route) => {
      refuseWith(routingRefusal());
      const inProcess = fallback();
      expect(await refusalOf(route(inProcess, failClosed))).toMatchObject({
        kind: 'capability_unavailable',
        details: { reason: 'memory_routing_unsettled' },
      });
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(inProcess).not.toHaveBeenCalled();
    },
  );
  it.each([{ scope: 'user' }, { scope: 'workspace', workspaceId: 'ws-1' }])(
    'the snapshot list of %o surfaces the daemon routing refusal: never listed in process (CAN-9910 PR1)',
    async (scope) => {
      refuseWith(routingRefusal());
      const inProcess = jest.fn(() =>
        Promise.resolve({ revision: 'e'.repeat(64), snapshots: [] }),
      );
      expect(
        await refusalOf(listSnapshotsOnDaemon(scope as never, inProcess)),
      ).toMatchObject({
        kind: 'capability_unavailable',
        details: { reason: 'memory_routing_unsettled' },
      });
      expect(mockQuery).toHaveBeenCalledWith('core.memory.snapshot.list', {
        target: scope,
      });
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it('keeps win32 selected for all eight operations', () => {
    for (const platforms of [
      DAEMON_MEMORY_EXPLORER_PLATFORMS,
      DAEMON_MEMORY_CONSOLIDATION_PLATFORMS,
      DAEMON_MEMORY_SNAPSHOT_RESTORE_PLATFORMS,
    ]) {
      expect(platforms).toEqual({ darwin: true, linux: true, win32: true });
    }
  });

  it.each(ops)(
    '%s refuses as unavailable on a latched daemon: no session, nothing in process',
    async (_op, _kind, route) => {
      mockLatched = true;
      const inProcess = fallback();
      expect(await refusalOf(route(inProcess, true))).toMatchObject(
        unavailable,
      );
      expect(mockGet).not.toHaveBeenCalled();
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each(ops)(
    '%s refuses as unavailable when the daemon host setup fails: no dial, nothing in process',
    async (_op, _kind, route) => {
      mockHostLookupFailure = new Error('no trusted host');
      const inProcess = fallback();
      expect(await refusalOf(route(inProcess, true))).toMatchObject(
        unavailable,
      );
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'memory_explorer',
        'host_unavailable',
      );
      expect(mockGet).not.toHaveBeenCalled();
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each(ops)(
    '%s refuses as unavailable when the daemon dial fails (start_failed)',
    async (_op, _kind, route) => {
      mockGet.mockRejectedValue(
        markUnreachable(new Error('daemon down'), 'start_failed'),
      );
      const inProcess = fallback();
      expect(await refusalOf(route(inProcess, true))).toMatchObject(
        unavailable,
      );
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'memory_explorer',
        'start_failed',
      );
      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockInstruction).not.toHaveBeenCalled();
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each(ops.filter(([, kind]) => kind === 'query'))(
    '%s refuses as unavailable when the session closes under the read',
    async (_op, _kind, route) => {
      const connection = new AbortController();
      session(connection.signal);
      mockQuery.mockImplementation((): Promise<never> => {
        connection.abort();
        return Promise.reject(new Error('closed'));
      });
      const inProcess = fallback();
      expect(await refusalOf(route(inProcess, true))).toMatchObject(
        unavailable,
      );
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'memory_explorer',
        'connection_lost',
      );
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each(
    writes.flatMap(([op, kind, route]) =>
      [
        ['a local window', true],
        ['Remote Control', false],
      ].map(([who, failClosed]) => [op, who, failClosed, kind, route] as const),
    ),
  )(
    '%s from %s surfaces a lost reply as is: never replayed, never re-sent',
    async (_op, _who, failClosed, _kind, route) => {
      const connection = new AbortController();
      session(connection.signal);
      const lost = new Error('closed');
      mockInstruction.mockImplementation((): Promise<never> => {
        connection.abort();
        return Promise.reject(lost);
      });
      const inProcess = fallback();
      await expect(route(inProcess, failClosed as boolean)).rejects.toBe(lost);
      expect(mockInstruction).toHaveBeenCalledTimes(1);
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  // A session lost before the instruction is sent (session acquisition or
  // the session's client getter) sent nothing: a typed refusal, not the raw
  // lost-reply error, and nothing is sent or run in process.
  it.each(
    writes.flatMap(([op, kind, route]) =>
      (['session acquisition', 'session client'] as const).map(
        (stage) => [op, stage, kind, route] as const,
      ),
    ),
  )(
    '%s refuses as unavailable when the session is lost before dispatch (%s)',
    async (_op, stage, _kind, route) => {
      const lost = (): unknown =>
        markUnreachable(new Error('closed'), 'connection_lost');
      if (stage === 'session acquisition') {
        mockGet.mockRejectedValue(lost());
      } else {
        mockGet.mockResolvedValue({
          get client(): never {
            throw lost();
          },
        });
      }
      const inProcess = fallback();
      expect(await refusalOf(route(inProcess, true))).toMatchObject(
        unavailable,
      );
      expect(mockNoteFallback).toHaveBeenCalledWith(
        'memory_explorer',
        'connection_lost',
      );
      expect(mockInstruction).not.toHaveBeenCalled();
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each(withLapses(ops))(
    '%s refuses as unavailable on a lease lapsed %s',
    async (_op, _when, message, _op2, _kind, route) => {
      refuseWith(leaseLapsed('same_request', message));
      const inProcess = fallback();
      expect(await refusalOf(route(inProcess, true))).toMatchObject(
        unavailable,
      );
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each(withLapses(writes))(
    '%s surfaces a fenced lease lapsed %s (same_idempotency_key) as is',
    async (_op, _when, message, _op2, _kind, route) => {
      refuseWith(leaseLapsed('same_idempotency_key', message));
      const inProcess = fallback();
      expect(await refusalOf(route(inProcess, true))).toMatchObject({
        kind: 'not_found',
        message,
      });
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each(ops)(
    '%s still runs in process for a daemon without the operation (capability_unavailable)',
    async (_op, _kind, route) => {
      refuseWith(opError('capability_unavailable'));
      const inProcess = fallback();
      await expect(route(inProcess, true)).rejects.toThrow('fallback reached');
      expect(inProcess).toHaveBeenCalledTimes(1);
    },
  );

  it.each(ops)(
    '%s still runs in process for a workspace the daemon does not know yet',
    async (_op, _kind, route) => {
      refuseWith(
        opError('not_found', { code: 'core.memory.workspace.notFound' }),
      );
      const inProcess = fallback();
      await expect(route(inProcess, true)).rejects.toThrow('fallback reached');
      expect(inProcess).toHaveBeenCalledTimes(1);
    },
  );

  // Remote Control senders keep the pre-7.11y path on every outage the local
  // window refuses: each returns the in-process result, run exactly once.
  // [outage, reads only, arrange]
  const rcOutages: ReadonlyArray<[string, boolean, () => void]> = [
    ['latched daemon', false, () => (mockLatched = true)],
    [
      'failed daemon host setup',
      false,
      () => (mockHostLookupFailure = new Error('no trusted host')),
    ],
    [
      'failed dial (start_failed)',
      false,
      () =>
        mockGet.mockRejectedValue(
          markUnreachable(new Error('daemon down'), 'start_failed'),
        ),
    ],
    ...lapses.map(([when, message]): [string, boolean, () => void] => [
      `lease lapsed ${when}`,
      false,
      () => refuseWith(leaseLapsed('same_request', message)),
    ]),
    [
      'session closed under the read',
      true,
      () => {
        const connection = new AbortController();
        session(connection.signal);
        mockQuery.mockImplementation((): Promise<never> => {
          connection.abort();
          return Promise.reject(new Error('closed'));
        });
      },
    ],
  ];

  it.each(
    ops.flatMap(([op, kind, route]) =>
      rcOutages
        .filter(([, readsOnly]) => !readsOnly || kind === 'query')
        .map(([outage, , arrange]) => [op, outage, route, arrange] as const),
    ),
  )(
    '%s from Remote Control still runs in process on a %s',
    async (_op, _outage, route, arrange) => {
      arrange();
      const local = { servedInProcess: true };
      const inProcess = jest.fn(() => Promise.resolve(local));
      await expect(
        route(inProcess as unknown as Fallback, false),
      ).resolves.toBe(local);
      expect(inProcess).toHaveBeenCalledTimes(1);
    },
  );

  it.each(withLapses(writes))(
    '%s from Remote Control surfaces a fenced lease lapsed %s (same_idempotency_key): never replayed',
    async (_op, _when, message, _op2, _kind, route) => {
      refuseWith(leaseLapsed('same_idempotency_key', message));
      const inProcess = fallback();
      expect(await refusalOf(route(inProcess, false))).toMatchObject({
        kind: 'not_found',
        message,
      });
      expect(mockInstruction).toHaveBeenCalledTimes(1);
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  it.each(writes)(
    '%s from Remote Control surfaces a session lost before dispatch as is (unchanged, not replayed)',
    async (_op, _kind, route) => {
      const lost = markUnreachable(new Error('closed'), 'connection_lost');
      mockGet.mockRejectedValue(lost);
      const inProcess = fallback();
      await expect(route(inProcess, false)).rejects.toBe(lost);
      expect(mockInstruction).not.toHaveBeenCalled();
      expect(inProcess).not.toHaveBeenCalled();
    },
  );

  describe('local-memory IPC handlers pass failClosed by sender', () => {
    releaseIsolatedRegistriesAfterAll();
    type Handler = (event: unknown, value: unknown) => Promise<unknown>;
    const handlers = new Map<string, Handler>();
    let routing: Promise<void> = Promise.resolve();
    const writeReplica = jest.fn(() => Promise.resolve({}));
    // Every in-process Explorer path; a replica scope must reach none.
    const storeSpies = {
      listDocuments: jest.fn(() => Promise.resolve([])),
      readDocument: jest.fn(() => Promise.resolve({})),
      mutateItem: jest.fn(() => Promise.resolve({})),
      deleteDocument: jest.fn(() => Promise.resolve()),
      consolidateNow: jest.fn(() => Promise.resolve({ recorded: false })),
      rebuild: jest.fn(() => Promise.resolve({ status: 'completed' })),
    };
    const readUsageSpy = jest.fn(() => Promise.resolve(null));
    const listReplacementFiles = jest.fn(() => Promise.resolve([]));
    const consolidationSpies = {
      consolidateMemoryInDaemon: jest.fn(() => Promise.resolve({})),
      rebuildMemoryInDaemon: jest.fn(() =>
        Promise.resolve({ reason: null, consolidation: {} }),
      ),
    };
    let replica = false;
    const routeSpies = {
      listMemoryDocumentsInDaemon: jest.fn(() =>
        Promise.resolve({ files: [] }),
      ),
      readMemoryDocumentInDaemon: jest.fn(() => Promise.resolve({})),
      writeMemoryDocumentInDaemon: jest.fn(() => Promise.resolve({})),
      deleteMemoryDocumentInDaemon: jest.fn(() => Promise.resolve()),
      updateMemoryItemInDaemon: jest.fn(() => Promise.resolve({})),
      deleteMemoryItemInDaemon: jest.fn(() => Promise.resolve({})),
      readMemoryConsolidationStatusInDaemon: jest.fn(() => Promise.resolve({})),
    };
    const mockBridgeSender = jest.fn<string | null, [unknown]>(() => null);
    const watchScopeSpy = jest.fn();
    let register: typeof LocalMemoryIpc.registerLocalMemoryHandlers;
    let channels: typeof DesktopSharedTypes.IPC_CHANNELS;
    const MOCKED = [
      'electron',
      '../main/ipc/register',
      '../main/memory/local/memory-store',
      '../main/memory/local/replica-hooks',
      '../main/memory/local/change-events',
      '../main/remote-control/host/bridge-window',
      '../main/services/labs-experiments-runtime',
      '../main/bots/gate',
      '../main/lib/daemon-memory-explorer-route',
      '../main/lib/daemon-memory-consolidation-run-route',
      '../main/memory/local/usage',
      '@canopy/memory-store/memory-replacement-files',
    ] as const;

    beforeAll(() => {
      jest.isolateModules(() => {
        jest.doMock('electron', () => ({
          BrowserWindow: { fromWebContents: jest.fn(() => null) },
        }));
        jest.doMock(
          '../main/lib/daemon-memory-consolidation-run-route',
          () => consolidationSpies,
        );
        jest.doMock('../main/ipc/register', () => ({
          registerIpcHandler: (channel: string, handler: Handler): void => {
            handlers.set(channel, handler);
          },
        }));
        jest.doMock('../main/memory/local/replica-hooks', () => ({
          ...jest.requireActual<object>('../main/memory/local/replica-hooks'),
          localMemoryRoutingSettled: (): Promise<void> => routing,
        }));
        jest.doMock('../main/memory/local/memory-store', () => ({
          localMemoryStore: {
            resolve: (): { dir: string; location: string } => ({
              dir: '/nonexistent/memory',
              location: replica ? 'account-replica' : 'device-local',
            }),
            writeDocument: writeReplica,
            ...storeSpies,
            consolidationStatus: (
              _scope: unknown,
              route?: (read: () => Promise<object>) => Promise<object>,
            ): Promise<object> =>
              route ? route(() => Promise.resolve({})) : Promise.resolve({}),
          },
        }));
        jest.doMock('../main/memory/local/change-events', () => ({
          broadcastLocalMemoryChanged: jest.fn(),
          dropBotLocalMemoryWatches: jest.fn(),
          unwatchLocalMemoryScope: jest.fn(),
          watchBotLocalMemoryScope: jest.fn(),
          watchLocalMemoryScope: watchScopeSpy,
        }));
        jest.doMock('../main/remote-control/host/bridge-window', () => ({
          resolveRemoteBridgeSender: (sender: unknown): string | null =>
            mockBridgeSender(sender),
        }));
        jest.doMock('../main/services/labs-experiments-runtime', () => ({
          getLabsExperimentsService: (): { onSnapshotChanged: jest.Mock } => ({
            onSnapshotChanged: jest.fn(() => jest.fn()),
          }),
        }));
        jest.doMock('../main/bots/gate', () => ({
          isBotsExperimentEnabled: jest.fn(() => false),
        }));
        jest.doMock(
          '../main/lib/daemon-memory-explorer-route',
          () => routeSpies,
        );
        jest.doMock('../main/memory/local/usage', () => ({
          readUsage: readUsageSpy,
          usageEntryFor: (): undefined => undefined,
        }));
        jest.doMock('@canopy/memory-store/memory-replacement-files', () => ({
          listMemoryReplacementFiles: listReplacementFiles,
          memoryReplacementRevision: (): string => 'a'.repeat(64),
        }));
        ({ registerLocalMemoryHandlers: register } = jest.requireActual<
          typeof LocalMemoryIpc
        >('../main/ipc/local-memory'));
        ({ IPC_CHANNELS: channels } = jest.requireActual<
          typeof DesktopSharedTypes
        >('@canopy/desktop-shared/types'));
      });
    });
    afterAll(() => {
      for (const path of MOCKED) jest.dontMock(path);
      handlers.clear();
      register = RELEASED;
      channels = RELEASED;
    });

    const request = {
      scope: 'user',
      fileKey: 'topics/a.md',
      itemId: '0:1',
      revision: 'a'.repeat(64),
      text: 't',
      body: 'b',
    };

    // CAN-9910 PR2: an account replica's manual consolidation and rebuild
    // are core-daemon's for every sender. Main sends them there, never runs
    // one in process, and reads no replica file for the rebuild revision.
    it.each([
      ['localMemoryConsolidate', 'consolidateMemoryInDaemon'],
      ['localMemoryRebuild', 'rebuildMemoryInDaemon'],
    ] as const)(
      'G10: sends %s for an account replica to the daemon, fail closed for every sender (CAN-9910 PR2)',
      async (channel, spy) => {
        handlers.clear();
        for (const fn of Object.values(consolidationSpies)) fn.mockClear();
        for (const fn of Object.values(storeSpies)) fn.mockClear();
        listReplacementFiles.mockClear();
        replica = true;
        mockBridgeSender.mockReturnValue('device-1');
        const close = register(() => true);
        try {
          const handler = handlers.get(channels[channel]);
          if (!handler) throw new Error(`Missing ${channel} handler`);
          await handler({ sender: { id: 7 } }, request);
          const calls = consolidationSpies[spy].mock.calls as unknown[][];
          expect(calls).toHaveLength(1);
          expect(calls[0]?.[0]).toEqual({ scope: 'user' });
          expect(calls[0]?.at(-1)).toBe(true);
          const fallback = calls[0]?.at(-2);
          if (typeof fallback !== 'function') throw new Error('No fallback');
          await expect(
            (fallback as () => Promise<unknown>)(),
          ).rejects.toThrow();
          for (const fn of Object.values(storeSpies))
            expect(fn).not.toHaveBeenCalled();
          expect(listReplacementFiles).not.toHaveBeenCalled();
        } finally {
          replica = false;
          mockBridgeSender.mockReturnValue(null);
          close();
        }
      },
    );

    it('G10: answers a busy account replica with the daemon status, never from main (CAN-9910 PR2)', async () => {
      handlers.clear();
      for (const fn of Object.values(consolidationSpies)) fn.mockClear();
      for (const fn of Object.values(storeSpies)) fn.mockClear();
      routeSpies.readMemoryConsolidationStatusInDaemon.mockClear();
      replica = true;
      const close = register(() => true);
      try {
        const handler = handlers.get(channels.localMemoryConsolidate);
        if (!handler) throw new Error('Missing consolidate handler');
        // A second run while the first holds main's tracker is busy.
        consolidationSpies.consolidateMemoryInDaemon.mockImplementationOnce(
          async () => {
            await handler({ sender: { id: 7 } }, request);
            return {};
          },
        );
        await handler({ sender: { id: 7 } }, request);
        expect(
          consolidationSpies.consolidateMemoryInDaemon,
        ).toHaveBeenCalledTimes(1);
        const calls = routeSpies.readMemoryConsolidationStatusInDaemon.mock
          .calls as unknown[][];
        expect(calls).toHaveLength(1);
        expect(calls[0]?.at(-1)).toBe(true);
        for (const fn of Object.values(storeSpies))
          expect(fn).not.toHaveBeenCalled();
      } finally {
        replica = false;
        close();
      }
    });

    it('settles routing before choosing the Explorer writer', async () => {
      const gate = Promise.withResolvers<void>();
      routing = gate.promise;
      routeSpies.writeMemoryDocumentInDaemon.mockClear();
      writeReplica.mockClear();
      const close = register(() => true);
      try {
        const handler = handlers.get(channels.localMemoryUpdateFile);
        if (!handler) throw new Error('Missing update handler');
        const result = handler({ sender: { id: 7 } }, request);
        await new Promise((resolve) => setImmediate(resolve));
        replica = true;
        gate.resolve();
        await result;
        // CAN-9910 PR1: the replica it settled on is core-daemon's to write.
        expect(routeSpies.writeMemoryDocumentInDaemon).toHaveBeenCalledTimes(1);
        expect(writeReplica).not.toHaveBeenCalled();
      } finally {
        gate.resolve();
        replica = false;
        close();
      }
    });

    // CAN-9910 PR1: an account replica is core-daemon's for every sender.
    // Main sends each Explorer call there and never reruns one in
    // process, so it writes no replica document itself.
    it.each([
      ['localMemoryList', 'listMemoryDocumentsInDaemon'],
      ['localMemoryRead', 'readMemoryDocumentInDaemon'],
      ['localMemoryUpdateItem', 'updateMemoryItemInDaemon'],
      ['localMemoryDeleteItem', 'deleteMemoryItemInDaemon'],
      ['localMemoryUpdateFile', 'writeMemoryDocumentInDaemon'],
      ['localMemoryDeleteFile', 'deleteMemoryDocumentInDaemon'],
      // CAN-9910 PR2: a replica's status too.
      [
        'localMemoryConsolidationStatus',
        'readMemoryConsolidationStatusInDaemon',
      ],
    ] as const)(
      'sends %s for an account replica to the daemon, fail closed for every sender',
      async (channel, spy) => {
        handlers.clear();
        for (const fn of Object.values(routeSpies)) fn.mockClear();
        for (const fn of Object.values(storeSpies)) fn.mockClear();
        writeReplica.mockClear();
        replica = true;
        mockBridgeSender.mockReturnValue('device-1');
        const close = register(() => true);
        try {
          const handler = handlers.get(channels[channel]);
          if (!handler) throw new Error(`Missing ${channel} handler`);
          await handler({ sender: { id: 7 } }, request);
          const calls = routeSpies[spy].mock.calls as unknown[][];
          expect(calls).toHaveLength(1);
          expect(calls[0]?.at(-1)).toBe(true);
          const fallback = calls[0]?.at(-2);
          if (typeof fallback !== 'function') throw new Error('No fallback');
          await expect(
            (fallback as () => Promise<unknown>)(),
          ).rejects.toThrow();
          for (const fn of Object.values(storeSpies))
            expect(fn).not.toHaveBeenCalled();
          expect(writeReplica).not.toHaveBeenCalled();
        } finally {
          replica = false;
          mockBridgeSender.mockReturnValue(null);
          close();
        }
      },
    );

    it('lists usage the daemon answers and reads no usage file in main', async () => {
      handlers.clear();
      readUsageSpy.mockClear();
      routeSpies.listMemoryDocumentsInDaemon.mockResolvedValueOnce({
        files: [{ fileKey: 'topics/a.md', usageCount: 3 }],
      } as never);
      const close = register(() => true);
      try {
        const handler = handlers.get(channels.localMemoryList);
        if (!handler) throw new Error('Missing list handler');
        await expect(handler({ sender: { id: 7 } }, request)).resolves.toEqual([
          { fileKey: 'topics/a.md', usageCount: 3 },
        ]);
        expect(readUsageSpy).not.toHaveBeenCalled();
      } finally {
        close();
      }
    });

    it('routes local-memory:watch for an account replica through watchLocalMemoryScope (CAN-9910 FU-13721)', async () => {
      handlers.clear();
      watchScopeSpy.mockClear();
      replica = true;
      const close = register(() => true);
      try {
        const handler = handlers.get(channels.localMemoryWatch);
        if (!handler) throw new Error('Missing local-memory:watch handler');
        const sender = { id: 7 };
        await handler({ sender }, { scope: 'user' });
        expect(watchScopeSpy).toHaveBeenCalledWith(
          { scope: 'user' },
          '/nonexistent/memory',
          sender,
        );
      } finally {
        replica = false;
        close();
      }
    });

    const cases: ReadonlyArray<
      [keyof typeof DesktopSharedTypes.IPC_CHANNELS, keyof typeof routeSpies]
    > = [
      ['localMemoryList', 'listMemoryDocumentsInDaemon'],
      ['localMemoryRead', 'readMemoryDocumentInDaemon'],
      ['localMemoryUpdateItem', 'updateMemoryItemInDaemon'],
      ['localMemoryDeleteItem', 'deleteMemoryItemInDaemon'],
      ['localMemoryUpdateFile', 'writeMemoryDocumentInDaemon'],
      ['localMemoryDeleteFile', 'deleteMemoryDocumentInDaemon'],
      [
        'localMemoryConsolidationStatus',
        'readMemoryConsolidationStatusInDaemon',
      ],
    ];

    it.each(
      cases.flatMap(([channel, spy]) => [
        [channel, 'this computer’s window', null, true, spy] as const,
        [channel, 'a Remote Control bridge', 'device-1', false, spy] as const,
      ]),
    )(
      '%s from %s (bridge %s): failClosed=%s',
      async (channel, _who, bridge, failClosed, spy) => {
        handlers.clear();
        for (const fn of Object.values(routeSpies)) fn.mockClear();
        mockBridgeSender.mockReturnValue(bridge);
        const close = register(() => true);
        try {
          const handler = handlers.get(channels[channel]);
          if (!handler) throw new Error(`Missing ${channel} handler`);
          await handler({ sender: { id: 7 } }, request);
          const calls = routeSpies[spy].mock.calls as unknown[][];
          expect(calls).toHaveLength(1);
          expect(calls[0]?.at(-1)).toBe(failClosed);
        } finally {
          close();
        }
      },
    );

    // CAN-9910 M-1 (Ruling 06:42 OQ-2): a device-local consolidate or rebuild
    // from a Remote Control bridge goes to the daemon fail closed,
    // and the route's in-process fallback refuses as unavailable, never
    // retried: main has no in-process run left for these.
    it.each([
      [
        'localMemoryConsolidate',
        'consolidateMemoryInDaemon',
        consolidationSpies,
      ],
      ['localMemoryRebuild', 'rebuildMemoryInDaemon', consolidationSpies],
    ] as const)(
      'M-1: %s from a Remote Control bridge is fail closed with no in-process fallback',
      async (channel, spy, spies) => {
        handlers.clear();
        for (const fn of Object.values(spies)) fn.mockClear();
        for (const fn of Object.values(storeSpies)) fn.mockClear();
        mockBridgeSender.mockReturnValue('device-1');
        const close = register(() => true);
        try {
          const handler = handlers.get(channels[channel]);
          if (!handler) throw new Error(`Missing ${channel} handler`);
          await handler({ sender: { id: 7 } }, request);
          const calls = (spies as Record<string, jest.Mock>)[spy]?.mock
            .calls as unknown[][];
          expect(calls).toHaveLength(1);
          expect(calls[0]?.at(-1)).toBe(true);
          const fallback = calls[0]?.at(-2);
          if (typeof fallback !== 'function') throw new Error('No fallback');
          await expect(
            (fallback as () => Promise<unknown>)(),
          ).rejects.toMatchObject({
            payload: { kind: 'unavailable', retry: { kind: 'never' } },
          });
          for (const fn of Object.values(storeSpies))
            expect(fn).not.toHaveBeenCalled();
        } finally {
          mockBridgeSender.mockReturnValue(null);
          close();
        }
      },
    );
  });

  // Must-fix 1 (Run 1): the window's refusal through the REGISTERED handler.
  // Real registerIpcHandler, real route, real toIpcRejection, and the
  // preload's decoding; only electron's ipcMain and the in-process store are
  // stand-ins, so nothing below can resolve a refusal by itself.
  describe('local-memory IPC refusal through registerIpcHandler and the real route', () => {
    releaseIsolatedRegistriesAfterAll();
    type Invoke = (event: unknown, value: unknown) => Promise<unknown>;
    const ipcHandlers = new Map<string, Invoke>();
    const local = { servedInProcess: true };
    const scopeDir = '/nonexistent/memory';
    const settleOwner = jest.fn(() => Promise.resolve());
    const mockOwnerProbe = jest.fn();
    let ownerSession: typeof DaemonOwner;
    let replica = false;
    let stableCopy = false;
    const store = {
      consolidateNow: jest.fn(() => Promise.resolve({ recorded: false })),
      rebuild: jest.fn(() => Promise.resolve({ status: 'success' })),
      listDocuments: jest.fn(() => Promise.resolve([])),
      readDocument: jest.fn(() => Promise.resolve(local)),
      writeDocument: jest.fn(() => Promise.resolve(local)),
      mutateItem: jest.fn(() => Promise.resolve(local)),
      deleteDocument: jest.fn(() => Promise.resolve()),
      consolidationStatusInProcess: jest.fn(() => Promise.resolve(local)),
    };
    const mockIpcBridgeSender = jest.fn<string | null, [unknown]>(() => null);
    let register: typeof LocalMemoryIpc.registerLocalMemoryHandlers;
    let channels: typeof DesktopSharedTypes.IPC_CHANNELS;
    let isolated: {
      beginLocalMemoryConsolidationRun: typeof beginLocalMemoryConsolidationRun;
      endLocalMemoryConsolidationRun: typeof endLocalMemoryConsolidationRun;
      isLocalMemoryConsolidationRunning: (dir: string) => boolean;
      markUnreachable: typeof markUnreachable;
      CanopyClientError: typeof CanopyClientError;
      restoreIpcAppError: (error: unknown) => never;
      resolveIpcOperationFailure: (message: unknown) => unknown;
    };
    const MOCKED = [
      'electron',
      '../main/ipc/app-error-policy',
      '@canopy/core-client/node',
      '../main/pipelines/daemon-pipeline-owner',
      '../main/memory/local/memory-store',
      '../main/memory/local/change-events',
      '../main/remote-control/host/bridge-window',
      '../main/services/labs-experiments-runtime',
      '../main/bots/gate',
      '@canopy/memory-store/memory-replacement-files',
    ] as const;

    beforeAll(() => {
      jest.isolateModules(() => {
        jest.doMock('electron', () => ({
          app: {
            isPackaged: false,
            getPath: (): string => '/tmp',
            on: jest.fn(),
          },
          BrowserWindow: {
            fromWebContents: jest.fn(() => null),
            getAllWindows: (): [] => [],
          },
          ipcMain: {
            handle: (channel: string, invoke: Invoke): void => {
              ipcHandlers.set(channel, invoke);
            },
            removeHandler: jest.fn(),
            on: jest.fn(),
            removeListener: jest.fn(),
          },
        }));
        const policy = jest.requireActual<{
          ipcShowsRawErrorDetail: () => boolean;
        }>('../main/ipc/app-error-policy');
        jest.doMock('../main/ipc/app-error-policy', () => ({
          ipcShowsRawErrorDetail: (): boolean =>
            !stableCopy && policy.ipcShowsRawErrorDetail(),
        }));
        jest.doMock('@canopy/core-client/node', () => ({
          ...jest.requireActual<object>('@canopy/core-client/node'),
          probeCanopyDaemon: mockOwnerProbe,
        }));
        ownerSession = jest.requireActual<typeof ownerSession>(
          '../main/canopy-runtime/electron-daemon-owner',
        );
        jest.doMock('../main/pipelines/daemon-pipeline-owner', () => ({
          setDaemonPipelineOwnerScopeHandler: jest.fn(),
          ensureDaemonPipelineOwnerSettlement: settleOwner,
        }));
        jest.doMock('../main/memory/local/memory-store', () => ({
          localMemoryStore: {
            resolve: (): { dir: string; location: string } => ({
              dir: scopeDir,
              location: replica ? 'account-replica' : 'device-local',
            }),
            ...store,
            consolidationStatus: (
              _scope: unknown,
              route?: (read: () => Promise<object>) => Promise<object>,
            ): Promise<object> =>
              route
                ? route(store.consolidationStatusInProcess)
                : store.consolidationStatusInProcess(),
          },
        }));
        jest.doMock('../main/memory/local/change-events', () => ({
          broadcastLocalMemoryChanged: jest.fn(),
          dropBotLocalMemoryWatches: jest.fn(),
          unwatchLocalMemoryScope: jest.fn(),
          watchBotLocalMemoryScope: jest.fn(),
          watchLocalMemoryScope: jest.fn(),
        }));
        jest.doMock('../main/remote-control/host/bridge-window', () => ({
          resolveRemoteBridgeSender: (sender: unknown): string | null =>
            mockIpcBridgeSender(sender),
        }));
        jest.doMock('../main/services/labs-experiments-runtime', () => ({
          getLabsExperimentsService: (): { onSnapshotChanged: jest.Mock } => ({
            onSnapshotChanged: jest.fn(() => jest.fn()),
          }),
        }));
        jest.doMock('../main/bots/gate', () => ({
          isBotsExperimentEnabled: jest.fn(() => false),
        }));
        jest.doMock('@canopy/memory-store/memory-replacement-files', () => ({
          listMemoryReplacementFiles: (): Promise<never[]> =>
            Promise.resolve([]),
          memoryReplacementRevision: (): string => 'a'.repeat(64),
        }));
        ({ registerLocalMemoryHandlers: register } = jest.requireActual<
          typeof LocalMemoryIpc
        >('../main/ipc/local-memory'));
        ({ IPC_CHANNELS: channels } = jest.requireActual<
          typeof DesktopSharedTypes
        >('@canopy/desktop-shared/types'));
        isolated = {
          ...jest.requireActual<typeof RunTracker>(
            '../main/memory/local/consolidation-run-tracker',
          ),
          markUnreachable: jest.requireActual<{
            markUnreachable: typeof markUnreachable;
          }>('../main/canopy-runtime/electron-daemon-connection')
            .markUnreachable,
          CanopyClientError: jest.requireActual<{
            CanopyClientError: typeof CanopyClientError;
          }>('@canopy/core-client').CanopyClientError,
          ...jest.requireActual<{
            restoreIpcAppError: (error: unknown) => never;
            resolveIpcOperationFailure: (message: unknown) => unknown;
          }>('../preload/ipc-app-errors'),
        };
      });
    });
    afterAll(() => {
      for (const path of MOCKED) jest.dontMock(path);
      ipcHandlers.clear();
      register = RELEASED;
      channels = RELEASED;
      isolated = RELEASED;
      ownerSession = RELEASED;
      close = RELEASED;
    });

    let close: () => void = () => undefined;
    beforeEach(() => {
      replica = false;
      stableCopy = false;
      ipcHandlers.clear();
      for (const fn of Object.values(store)) fn.mockClear();
      mockIpcBridgeSender.mockReturnValue(null);
      close = register(() => true);
    });
    afterEach(() => {
      close();
      expect(isolated.isLocalMemoryConsolidationRunning(scopeDir)).toBe(false);
    });

    const request = {
      scope: 'user',
      fileKey: 'topics/a.md',
      itemId: '0:1',
      revision: 'a'.repeat(64),
      text: 't',
      body: 'b',
    };
    const consolidation = [
      ['localMemoryConsolidate', 'instruction', 'consolidateNow'],
      ['localMemoryRebuild', 'instruction', 'rebuild'],
    ] as const;
    const channelCases: ReadonlyArray<
      readonly [
        keyof typeof DesktopSharedTypes.IPC_CHANNELS,
        'query' | 'instruction',
        keyof typeof store,
      ]
    > = [
      ...consolidation,
      ['localMemoryList', 'query', 'listDocuments'],
      ['localMemoryRead', 'query', 'readDocument'],
      [
        'localMemoryConsolidationStatus',
        'query',
        'consolidationStatusInProcess',
      ],
      ['localMemoryUpdateFile', 'instruction', 'writeDocument'],
      ['localMemoryDeleteFile', 'instruction', 'deleteDocument'],
      ['localMemoryUpdateItem', 'instruction', 'mutateItem'],
      ['localMemoryDeleteItem', 'instruction', 'mutateItem'],
    ];

    function invoke(
      channel: keyof typeof DesktopSharedTypes.IPC_CHANNELS,
    ): Promise<unknown> {
      const handler = ipcHandlers.get(channels[channel]);
      if (!handler) throw new Error(`Missing ${channel} handler`);
      return handler({ sender: { id: 7 } }, request);
    }

    async function ipcRejection(
      channel: keyof typeof DesktopSharedTypes.IPC_CHANNELS,
    ): Promise<string> {
      const rejection: unknown = await invoke(channel).then(
        () => {
          throw new Error(`${channel} resolved`);
        },
        (reason: unknown) => reason,
      );
      return `Error invoking remote method '${channels[channel]}': ${String(rejection)}`;
    }

    /** What the window reads: the preload's decoded operation failure. */
    async function windowRefusal(
      channel: keyof typeof DesktopSharedTypes.IPC_CHANNELS,
    ): Promise<unknown> {
      const message = await ipcRejection(channel);
      let restored: unknown;
      try {
        isolated.restoreIpcAppError(new Error(message));
      } catch (error) {
        restored = error;
      }
      return isolated.resolveIpcOperationFailure(
        (restored as Error | undefined)?.message,
      );
    }
    const windowUnavailable = {
      status: 'unavailable',
      retry: { kind: 'same_request' },
    };

    function nothingInProcess(): void {
      for (const fn of Object.values(store)) expect(fn).not.toHaveBeenCalled();
    }

    /** The session's daemon advertises replica runs and status (PR2). */
    function advertiseReplicaRuns(): void {
      mockGet.mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: {
            has: (): boolean => true,
            schemaRevisions: new Map([
              ['core.memory.consolidation.run', 2],
              ['core.memory.consolidation.rebuild', 2],
              ['core.memory.consolidation.status.get', 2],
            ]),
          },
          query: mockQuery,
          instruction: mockInstruction,
        },
      });
    }

    // Review Run 1 (2): an account replica's status is read only from a
    // daemon that advertises replica status.
    it('refuses an account replica status on a daemon that does not advertise it; nothing read, nothing in process', async () => {
      replica = true;
      session();
      mockQuery.mockResolvedValue({
        pendingNotes: 0,
        running: false,
        lastRunAt: null,
        lastResult: null,
        lastReason: null,
        lastConsolidatedAt: null,
      });
      await expect(invoke('localMemoryConsolidationStatus')).rejects.toThrow();
      expect(mockQuery).not.toHaveBeenCalledWith(
        'core.memory.consolidation.status.get',
        expect.anything(),
      );
      nothingInProcess();
    });

    it.each(channelCases)(
      '%s from this computer’s window: latched daemon decodes as unavailable / same_request with no code; no dial, nothing in process',
      async (channel) => {
        mockLatched = true;
        await expect(windowRefusal(channel)).resolves.toEqual(
          windowUnavailable,
        );
        expect(mockGet).not.toHaveBeenCalled();
        nothingInProcess();
      },
    );

    it.each(channelCases)(
      '%s from this computer’s window: failed daemon host setup decodes as unavailable; no dial, nothing in process',
      async (channel) => {
        mockHostLookupFailure = new Error('no trusted host');
        await expect(windowRefusal(channel)).resolves.toEqual(
          windowUnavailable,
        );
        expect(mockGet).not.toHaveBeenCalled();
        nothingInProcess();
      },
    );

    it.each(channelCases)(
      '%s from this computer’s window: a lease lapsed in flight decodes as unavailable; nothing in process',
      async (channel) => {
        const lapse = new isolated.CanopyClientError({
          kind: 'not_found',
          message: 'The client lease expired.',
          retry: { kind: 'same_request' },
        });
        session();
        mockQuery.mockRejectedValue(lapse);
        mockInstruction.mockRejectedValue(lapse);
        await expect(windowRefusal(channel)).resolves.toEqual(
          windowUnavailable,
        );
        nothingInProcess();
      },
    );

    it.each(channelCases.filter(([, kind]) => kind === 'instruction'))(
      '%s from this computer’s window: a session lost before dispatch decodes as unavailable; nothing sent, nothing in process',
      async (channel) => {
        mockGet.mockRejectedValue(
          isolated.markUnreachable(new Error('closed'), 'connection_lost'),
        );
        await expect(windowRefusal(channel)).resolves.toEqual(
          windowUnavailable,
        );
        expect(mockInstruction).not.toHaveBeenCalled();
        nothingInProcess();
      },
    );

    it.each(consolidation)(
      'busy %s answers a bridge from daemon status and refuses a latched outage without reading in main',
      async (channel) => {
        mockIpcBridgeSender.mockReturnValue('device-1');
        expect(isolated.beginLocalMemoryConsolidationRun(scopeDir)).toBe(true);
        try {
          session();
          const status = { running: true, pendingNotes: 2 };
          mockQuery.mockResolvedValue(status);
          await expect(invoke(channel)).resolves.toMatchObject(
            channel === 'localMemoryConsolidate'
              ? status
              : { rebuild: { reason: 'already-running' }, status },
          );
          expect(mockQuery).toHaveBeenCalledWith(
            'core.memory.consolidation.status.get',
            { target: { scope: 'user' } },
          );
          mockLatched = true;
          expect(
            decodeIpcAppError(await ipcRejection(channel))?.operationFailure,
          ).toEqual({ status: 'unavailable', retry: { kind: 'never' } });
          expect(mockQuery).toHaveBeenCalledTimes(1);
          expect(mockInstruction).not.toHaveBeenCalled();
          expect(isolated.isLocalMemoryConsolidationRunning(scopeDir)).toBe(
            true,
          );
          nothingInProcess();
        } finally {
          isolated.endLocalMemoryConsolidationRun(scopeDir);
        }
      },
    );

    it.each(consolidation)(
      'busy %s refuses an older peer with no status operation without reading in main',
      async (channel) => {
        expect(isolated.beginLocalMemoryConsolidationRun(scopeDir)).toBe(true);
        try {
          session();
          mockQuery.mockRejectedValue(
            new isolated.CanopyClientError({
              kind: 'capability_unavailable',
              message: 'core.memory.consolidation.status.get is not offered',
              retry: { kind: 'never' },
            }),
          );
          expect(
            decodeIpcAppError(await ipcRejection(channel))?.operationFailure,
          ).toEqual({ status: 'unavailable', retry: { kind: 'never' } });
          expect(mockQuery).toHaveBeenCalledTimes(1);
          expect(mockInstruction).not.toHaveBeenCalled();
          expect(isolated.isLocalMemoryConsolidationRunning(scopeDir)).toBe(
            true,
          );
          nothingInProcess();
        } finally {
          isolated.endLocalMemoryConsolidationRun(scopeDir);
        }
      },
    );

    // CAN-9910 M-1: consolidate and rebuild have no bridge
    // fallback left; every other channel keeps it (Ruling 19:10).
    const m1Channels: ReadonlyArray<string> = [
      'localMemoryConsolidate',
      'localMemoryRebuild',
    ];
    it.each(channelCases.filter(([channel]) => m1Channels.includes(channel)))(
      'M-1 outage: %s from a Remote Control bridge with a latched daemon decodes as unavailable / never; no dial, nothing in process',
      async (channel) => {
        mockIpcBridgeSender.mockReturnValue('device-1');
        mockLatched = true;
        // Review Run 3 (3): the bridge reply itself says never retry.
        expect(
          decodeIpcAppError(await ipcRejection(channel))?.operationFailure,
        ).toEqual({ status: 'unavailable', retry: { kind: 'never' } });
        expect(mockGet).not.toHaveBeenCalled();
        nothingInProcess();
      },
    );

    it.each(channelCases.filter(([channel]) => m1Channels.includes(channel)))(
      'M-1 outage: %s from a Remote Control bridge when daemon host setup fails decodes as unavailable / never; nothing in process',
      async (channel) => {
        mockIpcBridgeSender.mockReturnValue('device-1');
        mockHostLookupFailure = new Error('no trusted host');
        expect(
          decodeIpcAppError(await ipcRejection(channel))?.operationFailure,
        ).toEqual({ status: 'unavailable', retry: { kind: 'never' } });
        nothingInProcess();
      },
    );

    it.each(channelCases.filter(([channel]) => !m1Channels.includes(channel)))(
      '%s from a Remote Control bridge (control): latched daemon still answers in process, once',
      async (channel, _kind, inProcess) => {
        mockIpcBridgeSender.mockReturnValue('device-1');
        mockLatched = true;
        await invoke(channel);
        expect(store[inProcess]).toHaveBeenCalledTimes(1);
        expect(mockGet).not.toHaveBeenCalled();
      },
    );

    it('shows a confirmed rebuild refusal without an initial status, keeps it across status recovery and empty-list Activity rail mounts until dismissed or retried, and emits distinct telemetry keys across mounts', async () => {
      const { JSDOM } = await import('jsdom');
      const dom = new JSDOM('<main></main>', {
        pretendToBeVisual: true,
        url: 'https://localhost',
      });
      const { document } = dom.window;
      const globals = {
        window: dom.window,
        location: dom.window.location,
        MutationObserver: dom.window.MutationObserver,
        HTMLButtonElement: dom.window.HTMLButtonElement,
        HTMLInputElement: dom.window.HTMLInputElement,
        SVGElement: dom.window.SVGElement,
        DocumentFragment: dom.window.DocumentFragment,
        CustomEvent: dom.window.CustomEvent,
        MouseEvent: dom.window.MouseEvent,
        Event: dom.window.Event,
        document,
        HTMLElement: dom.window.HTMLElement,
        Element: dom.window.Element,
        Node: dom.window.Node,
        getComputedStyle: dom.window.getComputedStyle,
        requestAnimationFrame: dom.window.requestAnimationFrame,
        cancelAnimationFrame: dom.window.cancelAnimationFrame,
        ResizeObserver: class {
          observe(): void {}
          unobserve(): void {}
          disconnect(): void {}
        },
        IS_REACT_ACT_ENVIRONMENT: true,
      };
      Object.assign(dom.window, {
        ResizeObserver: globals.ResizeObserver,
        matchMedia: () => ({
          matches: false,
          addEventListener: jest.fn(),
          removeEventListener: jest.fn(),
        }),
      });
      dom.window.HTMLElement.prototype.scrollIntoView = jest.fn();
      const saved = Object.keys(globals).map(
        (key) =>
          [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
      );
      Object.assign(globalThis, globals);
      try {
        const { act, createElement } = await import('react');
        const { createRoot } = await import('react-dom/client');
        // Load only the real primitives MemoryPanel renders instead of the
        // full ui-shared barrel, and stub Skeleton (JSDOM lacks text ranges).
        jest.doMock('@canopy/ui-shared/components', () => ({
          ...jest.requireActual<object>('@canopy/ui-shared/primitives/Notice'),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/primitives/ConfirmDialog',
          ),
          ...jest.requireActual<object>('@canopy/ui-shared/primitives/Button'),
          ...jest.requireActual<object>('@canopy/ui-shared/primitives/Menu'),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/primitives/ActionMenuItems',
          ),
          ...jest.requireActual<object>('@canopy/ui-shared/primitives/Picker'),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/primitives/PickerParts',
          ),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/primitives/StatusBlocks',
          ),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/components/ActivityCardItems',
          ),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/components/PageSearchRow',
          ),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/components/DelayedLoadingPlaceholder',
          ),
          Skeleton: (): null => null,
        }));
        const { setSurfacedErrorRecorder } =
          await import('@canopy/ui-shared/lib');
        const { MemoryPanel } =
          await import('@canopy/ui-app/local-memory/MemoryPanel');
        const refusalTelemetryKeys: string[] = [];
        const uninstallRecorder = setSurfacedErrorRecorder((input) => {
          if (
            input.identifier?.startsWith('memory-consolidation-status-') &&
            'text' in input &&
            typeof input.text === 'string'
          ) {
            const [prefix, code] = input.text.split('|');
            refusalTelemetryKeys.push(`${prefix}|${code}`);
          }
          return undefined;
        });
        const refuse = async (
          channel:
            | 'localMemoryList'
            | 'localMemoryConsolidationStatus'
            | 'localMemoryRebuild',
        ): Promise<never> =>
          isolated.restoreIpcAppError(new Error(await ipcRejection(channel)));
        const historicalStatus = {
          pendingNotes: 0,
          running: false,
          rebuilding: false,
          lastRunAt: '2026-12-10T10:00:00.000Z',
          lastConsolidatedAt: '2026-12-10T10:00:00.000Z',
          lastResult: 'success' as const,
          lastReason: null,
        };
        const recoveredStatus = {
          ...historicalStatus,
          lastRunAt: '2026-12-11T10:00:00.000Z',
          lastConsolidatedAt: '2026-12-11T10:00:00.000Z',
        };
        const completedStatus = {
          ...historicalStatus,
          lastRunAt: '2026-12-13T15:00:00.000Z',
          lastConsolidatedAt: '2026-12-13T15:00:00.000Z',
        };
        const userScopes = [
          {
            scope: { scope: 'user' as const },
            label: 'Everywhere',
            savedFor: 'Every project',
          },
        ];
        const status = jest
          .fn()
          .mockImplementationOnce(() =>
            refuse('localMemoryConsolidationStatus'),
          )
          .mockImplementationOnce(() =>
            refuse('localMemoryConsolidationStatus'),
          )
          .mockResolvedValueOnce(historicalStatus)
          .mockResolvedValueOnce(recoveredStatus)
          .mockResolvedValue(completedStatus);
        const rebuild = jest
          .fn()
          .mockImplementationOnce(() => refuse('localMemoryRebuild'))
          .mockImplementationOnce(() => refuse('localMemoryRebuild'))
          .mockResolvedValueOnce({
            rebuild: { status: 'completed' as const },
            status: completedStatus,
          });
        const interact = (run: () => void): Promise<void> =>
          act(() => Promise.resolve().then(run));
        const click = async (
          element: HTMLElement | null | undefined,
        ): Promise<void> => {
          if (!element) throw new Error('Missing rebuild control');
          await interact(() => element.click());
        };
        const clickMenuItem = async (label: string): Promise<void> => {
          await click(
            document.querySelector('[data-testid="memory-panel-menu"]'),
          );
          await click(
            Array.from(
              document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
            ).find((item) => item.textContent?.includes(label)),
          );
        };
        const triggerRebuild = async (): Promise<void> => {
          await clickMenuItem('Rebuild memories');
          await click(
            document.querySelector('[data-testid="memory-rebuild-confirm"]'),
          );
        };
        mockLatched = true;
        let root = createRoot(document.body);
        try {
          await interact(() =>
            root.render(
              createElement(MemoryPanel, {
                scopes: userScopes,
                notify: jest.fn(),
                client: {
                  status,
                  rebuild,
                  list: () => Promise.resolve([]),
                  read: jest.fn(),
                  updateFile: jest.fn(),
                  deleteFile: jest.fn(),
                  watch: () => jest.fn(),
                  watchChats: () => jest.fn(),
                  lookupChats: () => Promise.resolve(new Map()),
                  openChat: jest.fn(),
                  openLink: jest.fn(),
                  openSettings: jest.fn(),
                },
              }),
            ),
          );
          expect(status).toHaveBeenCalledTimes(1);
          await triggerRebuild();
          expect(rebuild).toHaveBeenCalledTimes(1);
          expect(status).toHaveBeenCalledTimes(2);
          expect(
            document.querySelector(
              '[data-testid="memory-consolidation-status"]',
            )?.textContent,
          ).toContain("Couldn't finish rebuilding memories");
          expect(refusalTelemetryKeys).toHaveLength(1);

          // A subsequent successful refresh with a historical run timestamp
          // must not hide the confirmed rebuild refusal or re-report telemetry.
          await clickMenuItem('Refresh');
          expect(status).toHaveBeenCalledTimes(3);
          expect(
            document.querySelector(
              '[data-testid="memory-consolidation-status"]',
            )?.textContent,
          ).toContain("Couldn't finish rebuilding memories");
          expect(refusalTelemetryKeys).toHaveLength(1);

          // Dismissing clears the refusal.
          await click(
            document.querySelector<HTMLElement>(
              '[data-testid="memory-consolidation-status"] button[aria-label="Dismiss"]',
            ),
          );
          expect(
            document.querySelector(
              '[data-testid="memory-consolidation-status"]',
            ),
          ).toBeNull();

          // A second refusal survives the immediate post-rebuild status refresh
          // returning a newer historical timestamp, and clears once retried.
          await triggerRebuild();
          expect(rebuild).toHaveBeenCalledTimes(2);
          expect(status).toHaveBeenCalledTimes(4);
          expect(
            document.querySelector(
              '[data-testid="memory-consolidation-status"]',
            )?.textContent,
          ).toContain("Couldn't finish rebuilding memories");
          expect(refusalTelemetryKeys).toHaveLength(2);
          expect(refusalTelemetryKeys[1]).not.toBe(refusalTelemetryKeys[0]);

          await triggerRebuild();
          expect(rebuild).toHaveBeenCalledTimes(3);
          expect(
            document.querySelector(
              '[data-testid="memory-consolidation-status"]',
            ),
          ).toBeNull();

          // Refresh can sample the reservation before acquisition fails. If
          // the recovery read fails too, that sample is all the panel has.
          const acquisition = Promise.withResolvers<void>();
          rebuild.mockImplementationOnce(async () => {
            await acquisition.promise;
            return refuse('localMemoryRebuild');
          });
          const recoveryRead = jest.fn(() =>
            refuse('localMemoryConsolidationStatus'),
          );
          status
            .mockResolvedValueOnce({
              ...completedStatus,
              running: true,
              rebuilding: true,
            })
            .mockImplementationOnce(recoveryRead);
          await triggerRebuild();
          await clickMenuItem('Refresh');
          const notice = (): HTMLElement | null =>
            document.querySelector(
              '[data-testid="memory-consolidation-status"]',
            );
          expect(notice()?.textContent).toContain('Rebuilding memories');
          await interact(() => acquisition.resolve());
          expect(recoveryRead).toHaveBeenCalledTimes(1);
          expect(notice()?.textContent).toContain(
            "Couldn't finish rebuilding memories",
          );
          const dismiss = notice()?.querySelector<HTMLElement>(
            'button[aria-label="Dismiss"]',
          );
          expect(dismiss).toBeInstanceOf(HTMLElement);
          await click(dismiss);
          expect(notice()?.textContent ?? '').not.toContain(
            "Couldn't finish rebuilding memories",
          );
          expect(refusalTelemetryKeys).toHaveLength(3);
          await interact(() => root.unmount());

          // Activity rail stack mount (hideWhenEmpty + onEmptyChange): an
          // initial list failure leaves Rebuild available. After a confirmed
          // refusal, recovering to an empty list must keep the refusal visible
          // and keep onEmptyChange(false) until dismissed. A fresh mount's
          // first refusal must also report under a distinct telemetry key.
          const railEmptyChange = jest.fn<void, [boolean]>();
          const railList = jest
            .fn()
            .mockImplementationOnce(() => refuse('localMemoryList'))
            .mockResolvedValue([]);
          const railStatus = jest
            .fn()
            .mockImplementationOnce(() =>
              refuse('localMemoryConsolidationStatus'),
            )
            .mockResolvedValueOnce(historicalStatus)
            .mockResolvedValue(recoveredStatus);
          const railRebuild = jest
            .fn()
            .mockImplementationOnce(() => refuse('localMemoryRebuild'));
          root = createRoot(document.body);
          await interact(() =>
            root.render(
              createElement(MemoryPanel, {
                scopes: userScopes,
                hideWhenEmpty: true,
                onEmptyChange: railEmptyChange,
                notify: jest.fn(),
                client: {
                  status: railStatus,
                  rebuild: railRebuild,
                  list: railList,
                  read: jest.fn(),
                  updateFile: jest.fn(),
                  deleteFile: jest.fn(),
                  watch: () => jest.fn(),
                  watchChats: () => jest.fn(),
                  lookupChats: () => Promise.resolve(new Map()),
                  openChat: jest.fn(),
                  openLink: jest.fn(),
                  openSettings: jest.fn(),
                },
              }),
            ),
          );
          expect(railEmptyChange).toHaveBeenLastCalledWith(false);
          expect(
            document.querySelector('[data-testid="memory-list-error"]'),
          ).not.toBeNull();

          await triggerRebuild();
          expect(railRebuild).toHaveBeenCalledTimes(1);
          expect(railList).toHaveBeenCalledTimes(2);
          expect(railStatus).toHaveBeenCalledTimes(2);
          expect(
            document.querySelector(
              '[data-testid="memory-consolidation-status"]',
            )?.textContent,
          ).toContain("Couldn't finish rebuilding memories");
          expect(railEmptyChange).not.toHaveBeenCalledWith(true);
          expect(refusalTelemetryKeys).toHaveLength(4);
          expect(new Set(refusalTelemetryKeys).size).toBe(4);

          // Refreshing again while empty keeps the refusal visible, keeps
          // onEmptyChange false, and keeps the refusal telemetry key stable.
          await clickMenuItem('Refresh');
          expect(railList).toHaveBeenCalledTimes(3);
          expect(railStatus).toHaveBeenCalledTimes(3);
          expect(
            document.querySelector(
              '[data-testid="memory-consolidation-status"]',
            )?.textContent,
          ).toContain("Couldn't finish rebuilding memories");
          expect(railEmptyChange).not.toHaveBeenCalledWith(true);
          expect(refusalTelemetryKeys).toHaveLength(4);

          // Dismissing clears the refusal, hides the panel, and notifies empty.
          await click(
            document.querySelector<HTMLElement>(
              '[data-testid="memory-consolidation-status"] button[aria-label="Dismiss"]',
            ),
          );
          expect(
            document.querySelector(
              '[data-testid="memory-consolidation-status"]',
            ),
          ).toBeNull();
          expect(
            document.querySelector('[data-testid="memory-explorer-user"]'),
          ).toBeNull();
          expect(railEmptyChange).toHaveBeenLastCalledWith(true);
          await interact(() => root.unmount());

          // Activity rail retry path: retrying Rebuild while empty keeps the
          // panel open while in flight, then hides and reports empty once the
          // retry finishes cleanly.
          let resolveRetry:
            | ((value: {
                rebuild: { status: 'completed' };
                status: typeof completedStatus;
              }) => void)
            | null = null;
          const retryEmptyChange = jest.fn<void, [boolean]>();
          const retryList = jest
            .fn()
            .mockImplementationOnce(() => refuse('localMemoryList'))
            .mockResolvedValue([]);
          const retryStatus = jest
            .fn()
            .mockImplementationOnce(() =>
              refuse('localMemoryConsolidationStatus'),
            )
            .mockResolvedValueOnce(historicalStatus)
            .mockResolvedValue(completedStatus);
          const retryRebuild = jest
            .fn()
            .mockImplementationOnce(() => refuse('localMemoryRebuild'))
            .mockImplementationOnce(
              () =>
                new Promise<{
                  rebuild: { status: 'completed' };
                  status: typeof completedStatus;
                }>((resolve) => {
                  resolveRetry = resolve;
                }),
            );
          root = createRoot(document.body);
          await interact(() =>
            root.render(
              createElement(MemoryPanel, {
                scopes: userScopes,
                hideWhenEmpty: true,
                onEmptyChange: retryEmptyChange,
                notify: jest.fn(),
                client: {
                  status: retryStatus,
                  rebuild: retryRebuild,
                  list: retryList,
                  read: jest.fn(),
                  updateFile: jest.fn(),
                  deleteFile: jest.fn(),
                  watch: () => jest.fn(),
                  watchChats: () => jest.fn(),
                  lookupChats: () => Promise.resolve(new Map()),
                  openChat: jest.fn(),
                  openLink: jest.fn(),
                  openSettings: jest.fn(),
                },
              }),
            ),
          );
          await triggerRebuild();
          expect(
            document.querySelector(
              '[data-testid="memory-consolidation-status"]',
            )?.textContent,
          ).toContain("Couldn't finish rebuilding memories");
          expect(retryEmptyChange).not.toHaveBeenCalledWith(true);
          expect(refusalTelemetryKeys).toHaveLength(5);
          expect(new Set(refusalTelemetryKeys).size).toBe(5);

          await triggerRebuild();
          expect(retryRebuild).toHaveBeenCalledTimes(2);
          expect(retryEmptyChange).not.toHaveBeenCalledWith(true);
          expect(
            document.querySelector('[data-testid="memory-explorer-user"]'),
          ).not.toBeNull();

          await interact(() =>
            resolveRetry?.({
              rebuild: { status: 'completed' },
              status: completedStatus,
            }),
          );
          expect(
            document.querySelector(
              '[data-testid="memory-consolidation-status"]',
            ),
          ).toBeNull();
          expect(
            document.querySelector('[data-testid="memory-explorer-user"]'),
          ).toBeNull();
          expect(retryEmptyChange).toHaveBeenLastCalledWith(true);
          nothingInProcess();
        } finally {
          uninstallRecorder();
          await interact(() => root.unmount());
        }
      } finally {
        jest.dontMock('@canopy/ui-shared/components');
        dom.window.close();
        for (const [key, descriptor] of saved) {
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else Reflect.deleteProperty(globalThis, key);
        }
      }
    });

    /**
     * Mounts the real MemoryPanel in JSDOM with only the primitives it
     * renders, and records the consolidation-status telemetry keys.
     */
    async function withMountedPanel(
      run: (panel: {
        readonly act: (run: () => void) => Promise<void>;
        readonly mount: (
          client: Partial<LocalMemoryClient> &
            Pick<LocalMemoryClient, 'status'>,
        ) => Promise<void>;
        readonly click: (element: Element | null | undefined) => Promise<void>;
        readonly clickMenuItem: (label: string) => Promise<void>;
        readonly notice: () => HTMLElement | null;
        readonly consolidateButton: () => HTMLButtonElement | null;
        readonly telemetryKeys: readonly string[];
      }) => Promise<void>,
    ): Promise<void> {
      const { JSDOM } = await import('jsdom');
      const dom = new JSDOM('<main></main>', {
        pretendToBeVisual: true,
        url: 'https://localhost',
      });
      const { document } = dom.window;
      const globals = {
        window: dom.window,
        location: dom.window.location,
        MutationObserver: dom.window.MutationObserver,
        HTMLButtonElement: dom.window.HTMLButtonElement,
        HTMLInputElement: dom.window.HTMLInputElement,
        SVGElement: dom.window.SVGElement,
        DocumentFragment: dom.window.DocumentFragment,
        CustomEvent: dom.window.CustomEvent,
        MouseEvent: dom.window.MouseEvent,
        Event: dom.window.Event,
        document,
        HTMLElement: dom.window.HTMLElement,
        Element: dom.window.Element,
        Node: dom.window.Node,
        getComputedStyle: dom.window.getComputedStyle,
        requestAnimationFrame: dom.window.requestAnimationFrame,
        cancelAnimationFrame: dom.window.cancelAnimationFrame,
        ResizeObserver: class {
          observe(): void {}
          unobserve(): void {}
          disconnect(): void {}
        },
        IS_REACT_ACT_ENVIRONMENT: true,
      };
      Object.assign(dom.window, {
        ResizeObserver: globals.ResizeObserver,
        matchMedia: () => ({
          matches: false,
          addEventListener: jest.fn(),
          removeEventListener: jest.fn(),
        }),
      });
      dom.window.HTMLElement.prototype.scrollIntoView = jest.fn();
      const saved = Object.keys(globals).map(
        (key) =>
          [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
      );
      Object.assign(globalThis, globals);
      try {
        const { act, createElement } = await import('react');
        const { createRoot } = await import('react-dom/client');
        jest.doMock('@canopy/ui-shared/components', () => ({
          ...jest.requireActual<object>('@canopy/ui-shared/primitives/Notice'),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/primitives/ConfirmDialog',
          ),
          ...jest.requireActual<object>('@canopy/ui-shared/primitives/Button'),
          ...jest.requireActual<object>('@canopy/ui-shared/primitives/Menu'),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/primitives/ActionMenuItems',
          ),
          ...jest.requireActual<object>('@canopy/ui-shared/primitives/Picker'),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/primitives/PickerParts',
          ),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/primitives/StatusBlocks',
          ),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/components/ActivityCardItems',
          ),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/components/PageSearchRow',
          ),
          ...jest.requireActual<object>(
            '@canopy/ui-shared/components/DelayedLoadingPlaceholder',
          ),
          Skeleton: (): null => null,
        }));
        const { setSurfacedErrorRecorder } =
          await import('@canopy/ui-shared/lib');
        const { MemoryPanel } =
          await import('@canopy/ui-app/local-memory/MemoryPanel');
        const telemetryKeys: string[] = [];
        const uninstallRecorder = setSurfacedErrorRecorder((input) => {
          if (
            input.identifier?.startsWith('memory-consolidation-status-') &&
            'text' in input &&
            typeof input.text === 'string'
          ) {
            const [prefix, code] = input.text.split('|');
            telemetryKeys.push(`${prefix}|${code}`);
          }
          return undefined;
        });
        const interact = (step: () => void): Promise<void> =>
          act(() => Promise.resolve().then(step));
        const click = async (
          element: Element | null | undefined,
        ): Promise<void> => {
          if (!(element instanceof dom.window.HTMLElement))
            throw new Error('Missing control');
          await interact(() => element.click());
        };
        const root = createRoot(document.body);
        try {
          await run({
            act: interact,
            mount: (client) =>
              interact(() =>
                root.render(
                  createElement(MemoryPanel, {
                    scopes: [
                      {
                        scope: { scope: 'user' as const },
                        label: 'Everywhere',
                        savedFor: 'Every project',
                      },
                    ],
                    notify: jest.fn(),
                    client: {
                      list: () => Promise.resolve([]),
                      read: jest.fn(),
                      updateFile: jest.fn(),
                      deleteFile: jest.fn(),
                      watch: () => jest.fn(),
                      watchChats: () => jest.fn(),
                      lookupChats: () => Promise.resolve(new Map()),
                      openChat: jest.fn(),
                      openLink: jest.fn(),
                      openSettings: jest.fn(),
                      ...client,
                    },
                  }),
                ),
              ),
            click,
            clickMenuItem: async (label) => {
              await click(
                document.querySelector('[data-testid="memory-panel-menu"]'),
              );
              await click(
                Array.from(document.querySelectorAll('[role="menuitem"]')).find(
                  (item) => item.textContent?.includes(label),
                ),
              );
            },
            notice: () =>
              document.querySelector<HTMLElement>(
                '[data-testid="memory-consolidation-status"]',
              ),
            consolidateButton: () =>
              document.querySelector<HTMLButtonElement>(
                '[data-testid="memory-consolidate"]',
              ),
            telemetryKeys,
          });
        } finally {
          uninstallRecorder();
          await interact(() => root.unmount());
        }
      } finally {
        jest.dontMock('@canopy/ui-shared/components');
        dom.window.close();
        for (const [key, descriptor] of saved) {
          if (descriptor) Object.defineProperty(globalThis, key, descriptor);
          else Reflect.deleteProperty(globalThis, key);
        }
      }
    }

    const refuseFor = async (
      channel:
        | 'localMemoryConsolidate'
        | 'localMemoryConsolidationStatus'
        | 'localMemoryRebuild',
    ): Promise<never> =>
      isolated.restoreIpcAppError(new Error(await ipcRejection(channel)));
    const pendingStatus = {
      pendingNotes: 2,
      running: false,
      rebuilding: false,
      lastRunAt: '2026-12-10T10:00:00.000Z',
      lastConsolidatedAt: '2026-12-10T10:00:00.000Z',
      lastResult: 'success' as const,
      lastReason: null,
    };

    it('keeps a refused Consolidate now visible across successful historical status reads until dismissed or retried', async () => {
      await withMountedPanel(async (panel) => {
        const status = jest.fn(() => Promise.resolve({ ...pendingStatus }));
        const consolidate = jest
          .fn()
          .mockImplementationOnce(() => refuseFor('localMemoryConsolidate'))
          .mockImplementationOnce(() => refuseFor('localMemoryConsolidate'))
          .mockResolvedValueOnce({ ...pendingStatus, pendingNotes: 0 });
        mockLatched = true;
        await panel.mount({ status, consolidate });
        expect(status).toHaveBeenCalledTimes(1);
        expect(panel.notice()?.textContent).toContain('2 notes waiting');

        // The refusal is followed by a successful read of the last
        // (historical) run, which must not replace the refusal.
        await panel.click(panel.consolidateButton());
        expect(consolidate).toHaveBeenCalledTimes(1);
        expect(status).toHaveBeenCalledTimes(2);
        expect(panel.notice()?.textContent).toContain(
          "Couldn't consolidate memories",
        );
        expect(panel.notice()?.getAttribute('data-state')).toBe('problem');
        expect(panel.telemetryKeys).toHaveLength(1);

        await panel.clickMenuItem('Refresh');
        expect(status).toHaveBeenCalledTimes(3);
        expect(panel.notice()?.textContent).toContain(
          "Couldn't consolidate memories",
        );
        expect(panel.telemetryKeys).toHaveLength(1);

        await panel.click(
          panel.notice()?.querySelector('button[aria-label="Dismiss"]'),
        );
        expect(panel.notice()?.textContent).not.toContain(
          "Couldn't consolidate memories",
        );
        expect(panel.notice()?.textContent).toContain('2 notes waiting');

        // A second refusal reports under its own key, and a new request
        // clears it.
        await panel.click(panel.consolidateButton());
        expect(consolidate).toHaveBeenCalledTimes(2);
        expect(panel.notice()?.textContent).toContain(
          "Couldn't consolidate memories",
        );
        expect(panel.telemetryKeys).toHaveLength(2);
        expect(panel.telemetryKeys[1]).not.toBe(panel.telemetryKeys[0]);

        await panel.click(panel.consolidateButton());
        expect(consolidate).toHaveBeenCalledTimes(3);
        expect(panel.notice()?.textContent ?? '').not.toContain(
          "Couldn't consolidate memories",
        );
        nothingInProcess();
      });
    });

    it.each([
      ['Consolidate now', 'Consolidating', "Couldn't consolidate memories"],
      ['Rebuild', 'Rebuilding memories', "Couldn't finish rebuilding memories"],
    ] as const)(
      'after a refused %s and a failed recovery read, Dismiss does not bring back the cached running sample until a fresh status arrives',
      async (action, progress, refusal) => {
        await withMountedPanel(async (panel) => {
          const acquisition = Promise.withResolvers<void>();
          const recoveryRead = jest.fn(() =>
            refuseFor('localMemoryConsolidationStatus'),
          );
          const status = jest
            .fn()
            .mockResolvedValueOnce({ ...pendingStatus })
            .mockResolvedValueOnce({
              ...pendingStatus,
              running: true,
              rebuilding: action === 'Rebuild',
            })
            .mockImplementationOnce(recoveryRead)
            .mockResolvedValue({ ...pendingStatus });
          const refused = async (): Promise<never> => {
            await acquisition.promise;
            return refuseFor(
              action === 'Rebuild'
                ? 'localMemoryRebuild'
                : 'localMemoryConsolidate',
            );
          };
          const consolidate = jest.fn(refused);
          const rebuild = jest.fn(refused);
          mockLatched = true;
          await panel.mount({ status, consolidate, rebuild });
          if (action === 'Rebuild') {
            await panel.clickMenuItem('Rebuild memories');
            await panel.click(
              document.querySelector('[data-testid="memory-rebuild-confirm"]'),
            );
          } else {
            await panel.click(panel.consolidateButton());
          }
          // Refresh samples the reservation before acquisition fails.
          await panel.clickMenuItem('Refresh');
          expect(panel.notice()?.textContent).toContain(progress);
          await panel.act(() => acquisition.resolve());
          expect(recoveryRead).toHaveBeenCalledTimes(1);
          expect(panel.notice()?.textContent).toContain(refusal);

          await panel.click(
            panel.notice()?.querySelector('button[aria-label="Dismiss"]'),
          );
          expect(panel.notice()?.textContent ?? '').not.toContain(refusal);
          expect(panel.notice()?.textContent ?? '').not.toContain(progress);
          // The busy guard still holds until a fresh status arrives.
          expect(panel.consolidateButton()?.disabled).toBe(true);

          await panel.clickMenuItem('Refresh');
          expect(panel.notice()?.textContent).toContain('2 notes waiting');
          expect(panel.consolidateButton()?.disabled).toBe(false);
          nothingInProcess();
        });
      },
    );

    it.each([
      ['Consolidate now', 'Consolidating', "Couldn't consolidate memories"],
      ['Rebuild', 'Rebuilding memories', "Couldn't finish rebuilding memories"],
    ] as const)(
      'after a refused %s, a Refresh reply requested before the refusal cannot clear the stale flag: a failed recovery read and Dismiss bring back no progress',
      async (action, progress, refusal) => {
        await withMountedPanel(async (panel) => {
          const acquisition = Promise.withResolvers<void>();
          const inFlight = Promise.withResolvers<typeof pendingStatus>();
          const recoveryRead = jest.fn(() =>
            refuseFor('localMemoryConsolidationStatus'),
          );
          const status = jest
            .fn()
            .mockResolvedValueOnce({ ...pendingStatus })
            .mockImplementationOnce(() => inFlight.promise)
            .mockImplementationOnce(recoveryRead)
            .mockResolvedValue({ ...pendingStatus });
          const refused = async (): Promise<never> => {
            await acquisition.promise;
            return refuseFor(
              action === 'Rebuild'
                ? 'localMemoryRebuild'
                : 'localMemoryConsolidate',
            );
          };
          const consolidate = jest.fn(refused);
          const rebuild = jest.fn(refused);
          mockLatched = true;
          await panel.mount({ status, consolidate, rebuild });
          if (action === 'Rebuild') {
            await panel.clickMenuItem('Rebuild memories');
            await panel.click(
              document.querySelector('[data-testid="memory-rebuild-confirm"]'),
            );
          } else {
            await panel.click(panel.consolidateButton());
          }
          // Refresh asks for status during the reservation; the reply waits.
          await panel.clickMenuItem('Refresh');
          expect(status).toHaveBeenCalledTimes(2);

          // In one step, before React commits and cleans up that read: the
          // action is refused, then the reply sampled during the reservation
          // lands with its effect still current.
          await panel.act(async () => {
            acquisition.resolve();
            await new Promise((resolve) => setTimeout(resolve, 0));
            inFlight.resolve({
              ...pendingStatus,
              running: true,
              rebuilding: action === 'Rebuild',
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
          });
          expect(recoveryRead).toHaveBeenCalledTimes(1);
          expect(panel.notice()?.textContent).toContain(refusal);

          await panel.click(
            panel.notice()?.querySelector('button[aria-label="Dismiss"]'),
          );
          expect(panel.notice()?.textContent ?? '').not.toContain(refusal);
          expect(panel.notice()?.textContent ?? '').not.toContain(progress);
          // The busy guard still holds until a fresh status arrives.
          expect(panel.consolidateButton()?.disabled).toBe(true);

          await panel.clickMenuItem('Refresh');
          expect(panel.notice()?.textContent).toContain('2 notes waiting');
          expect(panel.consolidateButton()?.disabled).toBe(false);
          nothingInProcess();
        });
      },
    );

    describe.each(consolidation)(
      '%s (CAN-9913 7.11au)',
      (channel, _kind, run) => {
        it.each(['darwin', 'linux', 'win32'] as const)(
          'refuses a failed dial on %s and frees the scope for the next run',
          async (platform) => {
            mockOs = platform;
            mockGet.mockRejectedValue(
              isolated.markUnreachable(new Error('offline'), 'start_failed'),
            );
            await expect(windowRefusal(channel)).resolves.toEqual(
              windowUnavailable,
            );
            expect(mockNoteFallback).toHaveBeenCalledWith(
              'memory_consolidation_run',
              'start_failed',
            );
            expect(mockInstruction).not.toHaveBeenCalled();
            nothingInProcess();

            session();
            mockInstruction.mockImplementation(() => {
              expect(isolated.isLocalMemoryConsolidationRunning(scopeDir)).toBe(
                true,
              );
              return Promise.resolve({ consolidation: {}, reason: null });
            });
            await invoke(channel);
            expect(mockInstruction).toHaveBeenCalledTimes(1);
            expect(mockInstruction).toHaveBeenCalledWith(
              channel === 'localMemoryConsolidate'
                ? 'core.memory.consolidation.run'
                : 'core.memory.consolidation.rebuild',
              expect.objectContaining({ target }),
            );
            nothingInProcess();
          },
        );

        it('refuses a client already closed at dispatch without sending', async () => {
          session(AbortSignal.abort());
          await expect(windowRefusal(channel)).resolves.toEqual(
            windowUnavailable,
          );
          expect(mockInstruction).not.toHaveBeenCalled();
          expect(mockNoteFallback).toHaveBeenCalledWith(
            'memory_consolidation_run',
            'connection_lost',
          );
          nothingInProcess();
        });

        it.each(['missing', 'offline', 'refused', 'disconnected'] as const)(
          'checks owner acquisition before dispatch (%s)',
          async (state) => {
            const has = jest.fn(() => state === 'refused');
            const closeClaim = jest.fn(() => Promise.resolve());
            mockOwnerProbe.mockResolvedValueOnce(
              state === 'offline'
                ? { kind: 'absent' }
                : {
                    kind: 'live',
                    value: {
                      signal:
                        state === 'disconnected'
                          ? AbortSignal.abort()
                          : new AbortController().signal,
                      manifest: { has },
                      close: closeClaim,
                    },
                  },
            );
            let ownerError: unknown;
            // Exercise the real attach, including the connection's start_failed
            // tag. Reprobe so each row observes its own daemon.
            settleOwner.mockImplementationOnce(async () => {
              try {
                await ownerSession.getDaemonOwnerSession({ reprobe: true });
              } catch (error) {
                ownerError = error;
                throw error;
              }
            });
            // CAN-9910 M-1: a peer without claimOwner (an older build)
            // refuses too, and still never latches daemon health.
            if (state === 'missing') {
              await expect(invoke(channel)).rejects.toThrow();
              nothingInProcess();
              expect(mockNoteFallback).not.toHaveBeenCalled();
            } else {
              await expect(windowRefusal(channel)).resolves.toEqual(
                windowUnavailable,
              );
              nothingInProcess();
            }
            expect(ownerSession.isDaemonOwnerUnavailable(ownerError)).toBe(
              true,
            );
            if (state !== 'offline') {
              expect(has).toHaveBeenCalledWith(
                'operations',
                'core.runtime.claimOwner',
              );
              expect(closeClaim).toHaveBeenCalledTimes(1);
            }
            expect(mockGet).not.toHaveBeenCalled();
            expect(mockInstruction).not.toHaveBeenCalled();
          },
        );

        it('does not latch shared daemon health when a Remote Control request hits a live peer missing core.runtime.claimOwner', async () => {
          const has = jest.fn(() => false);
          const closeClaim = jest.fn(() => Promise.resolve());
          mockOwnerProbe.mockResolvedValue({
            kind: 'live',
            value: {
              signal: new AbortController().signal,
              manifest: { has },
              close: closeClaim,
            },
          });
          mockNoteFallback.mockImplementation(
            (_consumer: unknown, reason: unknown) => {
              if (reason !== 'connection_lost') mockLatched = true;
            },
          );
          let first = true;
          settleOwner.mockImplementation(async () => {
            const reprobe = first;
            first = false;
            await ownerSession.getDaemonOwnerSession(
              reprobe ? { reprobe: true } : undefined,
            );
          });
          try {
            // CAN-9910 M-1: refused for the bridge and the window alike,
            // never run in process.
            mockIpcBridgeSender.mockReturnValue('device-1');
            await expect(invoke(channel)).rejects.toThrow();
            expect(store[run]).not.toHaveBeenCalled();
            expect(mockNoteFallback).not.toHaveBeenCalled();
            expect(mockLatched).toBe(false);

            mockIpcBridgeSender.mockReturnValue(null);
            await expect(invoke(channel)).rejects.toThrow();
            expect(store[run]).not.toHaveBeenCalled();
            expect(mockNoteFallback).not.toHaveBeenCalled();
            expect(mockGet).not.toHaveBeenCalled();
            expect(mockInstruction).not.toHaveBeenCalled();
          } finally {
            mockNoteFallback.mockReset();
            settleOwner.mockReset();
            settleOwner.mockImplementation(() => Promise.resolve());
            mockOwnerProbe.mockReset();
          }
        });

        it('M-1: refuses when the peer lacks the owner stream, nothing in process', async () => {
          settleOwner.mockRejectedValueOnce(
            new isolated.CanopyClientError({
              kind: 'capability_unavailable',
              message: 'Owner stream not served',
              retry: { kind: 'never' },
            }),
          );
          await expect(invoke(channel)).rejects.toThrow();
          expect(mockGet).not.toHaveBeenCalled();
          expect(mockInstruction).not.toHaveBeenCalled();
          nothingInProcess();
        });

        it('keeps retry directives on stable IPC rejections even when the display text matches', async () => {
          stableCopy = true;
          // The preload's message lookup intentionally drops ambiguous advice.
          // Check each rejection at the IPC boundary before that lookup.
          mockLatched = true;
          const outage = decodeIpcAppError(await ipcRejection(channel));
          expect(outage?.operationFailure).toEqual(windowUnavailable);
          mockLatched = false;
          refuseWith(
            new isolated.CanopyClientError({
              kind: 'unavailable',
              message: 'Lost reply',
              retry: { kind: 'same_idempotency_key' },
            }),
          );
          const fenced = decodeIpcAppError(await ipcRejection(channel));
          expect(fenced?.legacy).toEqual(outage?.legacy);
          expect(fenced?.operationFailure).toMatchObject({
            status: 'unavailable',
            retry: { kind: 'same_idempotency_key' },
          });
          nothingInProcess();
        });

        it('does not replay a lost reply or downgrade a fenced lease', async () => {
          const owner = new AbortController();
          session(owner.signal);
          mockInstruction.mockImplementationOnce(() => {
            owner.abort();
            return Promise.reject(
              new isolated.CanopyClientError({
                kind: 'unavailable',
                message: 'Lost reply',
                retry: { kind: 'never' },
              }),
            );
          });
          await expect(windowRefusal(channel)).resolves.toMatchObject({
            status: 'unavailable',
            retry: { kind: 'never' },
          });
          refuseWith(
            new isolated.CanopyClientError({
              kind: 'not_found',
              message: LEASE_EXPIRED_IN_FLIGHT,
              retry: { kind: 'same_idempotency_key' },
            }),
          );
          await expect(windowRefusal(channel)).resolves.toMatchObject({
            status: 'not_found',
            retry: { kind: 'same_idempotency_key' },
          });
          expect(mockInstruction).toHaveBeenCalledTimes(2);
          nothingInProcess();
        });

        it.each([
          { kind: 'capability_unavailable' },
          { kind: 'not_found', code: 'core.memory.workspace.notFound' },
        ] as const)(
          'M-1 older build: refuses the $kind answer, nothing in process',
          async (failure) => {
            refuseWith(
              new isolated.CanopyClientError({
                ...failure,
                message: 'Not available on this peer',
                retry: { kind: 'same_request' },
              }),
            );
            await expect(invoke(channel)).rejects.toThrow();
            expect(mockInstruction).toHaveBeenCalledTimes(1);
            nothingInProcess();
          },
        );

        it('M-1 outage: refuses a bridge dial failure and an expired lease, nothing in process', async () => {
          mockIpcBridgeSender.mockReturnValue('device-1');
          mockGet.mockRejectedValue(
            isolated.markUnreachable(new Error('offline'), 'start_failed'),
          );
          await expect(invoke(channel)).rejects.toThrow();
          nothingInProcess();
          refuseWith(
            new isolated.CanopyClientError({
              kind: 'not_found',
              message: LEASE_EXPIRED_IN_FLIGHT,
              retry: { kind: 'same_request' },
            }),
          );
          await expect(invoke(channel)).rejects.toThrow();
          nothingInProcess();
        });

        // CAN-9910 PR2: an account replica is the daemon's, fail closed.
        it('sends an account replica to the daemon, never in process', async () => {
          replica = true;
          refuseWith(
            new isolated.CanopyClientError({
              kind: 'capability_unavailable',
              message: 'Not available on this peer',
              retry: { kind: 'same_request' },
            }),
          );
          advertiseReplicaRuns();
          await invoke(channel).catch(() => undefined);
          expect(mockInstruction).toHaveBeenCalledTimes(1);
          nothingInProcess();
        });

        // Review Run 1 (2): a daemon that does not advertise replica runs
        // would serve device-local memory instead; nothing is sent to it.
        it('refuses an account replica on a daemon that does not advertise replica runs; nothing sent, nothing in process', async () => {
          replica = true;
          session();
          mockInstruction.mockResolvedValue({
            consolidation: {},
            reason: null,
          });
          await expect(invoke(channel)).rejects.toThrow();
          expect(mockInstruction).not.toHaveBeenCalled();
          nothingInProcess();
        });
      },
    );
  });
});

describe('CAN-9910 M1b daemon memory tools & scope events route', () => {
  releaseIsolatedRegistriesAfterAll();
  beforeEach(() => {
    mockOs = 'linux';
    mockGet.mockReset();
    mockInstruction.mockReset();
    mockOpenStream.mockReset();
  });

  it('enables memory tools and scope events on darwin, linux, and win32', async () => {
    const { DAEMON_MEMORY_TOOLS_PLATFORMS } =
      await import('../main/lib/daemon-memory-tools-route');
    expect(DAEMON_MEMORY_TOOLS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it('distinguishes daemon stream ended, disconnected, and disposed close reasons', async () => {
    const { openMemoryScopeEventsInDaemon } =
      await import('../main/lib/daemon-memory-tools-route');
    const reasons: string[] = [];
    let capturedOnFrame:
      | ((frame: { kind: 'end'; outcome: 'completed' }) => void)
      | undefined;
    const sessionAbort = new AbortController();
    const closeHandle = jest.fn();
    mockOpenStream.mockImplementation(
      (
        _name: string,
        _params: unknown,
        opts: {
          onFrame: (frame: { kind: 'end'; outcome: 'completed' }) => void;
        },
      ) => {
        capturedOnFrame = opts.onFrame;
        return Promise.resolve({ close: closeHandle });
      },
    );
    mockGet.mockResolvedValue({
      client: {
        signal: sessionAbort.signal,
        manifest: { has: (): boolean => true },
        identity: { daemonEpoch: 'epoch-1' },
        openStream: mockOpenStream,
      },
    });

    const handle = await openMemoryScopeEventsInDaemon(
      { scope: 'user' },
      () => undefined,
      (reason) => reasons.push(reason),
    );
    expect(handle).not.toBeNull();
    expect(handle).not.toBe('refused');
    expect(handle).not.toBe('disposed');
    capturedOnFrame?.({ kind: 'end', outcome: 'completed' });
    expect(reasons).toEqual(['ended']);
    expect(closeHandle).toHaveBeenCalledTimes(1);

    // Transport disconnect emits 'disconnected' when connections were not disposed.
    reasons.length = 0;
    const disconnectAbort = new AbortController();
    mockGet.mockResolvedValue({
      client: {
        signal: disconnectAbort.signal,
        manifest: { has: (): boolean => true },
        identity: { daemonEpoch: 'epoch-1' },
        openStream: mockOpenStream,
      },
    });
    await openMemoryScopeEventsInDaemon(
      { scope: 'user' },
      () => undefined,
      (reason) => reasons.push(reason),
    );
    disconnectAbort.abort();
    expect(reasons).toEqual(['disconnected']);

    // Connection disposal emits 'disposed' rather than triggering fallback.
    reasons.length = 0;
    const disposedAbort = new AbortController();
    mockGet.mockResolvedValue({
      client: {
        signal: disposedAbort.signal,
        manifest: { has: (): boolean => true },
        identity: { daemonEpoch: 'epoch-1' },
        openStream: mockOpenStream,
      },
    });
    await openMemoryScopeEventsInDaemon(
      { scope: 'user' },
      () => undefined,
      (reason) => reasons.push(reason),
    );
    for (const listener of [...mockDisposeListeners]) listener();
    disposedAbort.abort();
    expect(reasons).toEqual(['disposed']);
  });

  it('streams an account replica scope from core-daemon (CAN-9910 PR1)', async () => {
    const { openMemoryScopeEventsInDaemon } =
      await import('../main/lib/daemon-memory-tools-route');
    mockReplicaScopes.add('user');
    try {
      mockOpenStream.mockResolvedValue({ close: jest.fn() });
      mockGet.mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
          identity: { daemonEpoch: 'epoch-1' },
          openStream: mockOpenStream,
        },
      });
      const handle = await openMemoryScopeEventsInDaemon(
        { scope: 'user' },
        () => undefined,
      );
      expect(mockOpenStream).toHaveBeenCalledWith(
        'core.memory.scope.events',
        { target: { scope: 'user' }, cursor: null },
        expect.anything(),
      );
      expect(handle).not.toBeNull();
      if (handle && typeof handle === 'object') handle.close();
    } finally {
      mockReplicaScopes.delete('user');
    }
  });

  it('settles routing before choosing the SaveMemory writer', async () => {
    const { appendMemoryEntryInDaemon } =
      await import('../main/lib/daemon-memory-tools-route');
    const { setLocalMemoryRoutingGate } =
      await import('../main/memory/local/replica-hooks');
    const gate = Promise.withResolvers<void>();
    setLocalMemoryRoutingGate({
      settled: () => gate.promise,
      pending: () => !mockReplicaScopes.has('user'),
      accountId: () => 'account-a',
    });
    const saved = { memory: 'user' as const, fileKey: 'inbox/replica.md' };
    mockGet.mockResolvedValue({
      client: {
        signal: new AbortController().signal,
        manifest: { has: () => true },
        identity: { daemonEpoch: 'epoch-1' },
        instruction: mockInstruction.mockResolvedValue(saved),
      },
    });
    try {
      const result = appendMemoryEntryInDaemon(
        {
          scope: {},
          memory: 'user',
          content: 'save',
          source: { provider: 'claude', chatId: 'a' },
          _meta: { idempotencyKey: 'routing-save' },
        },
        {
          requestId: 'routing-save',
          caller: CALLER,
          signal: new AbortController().signal,
          metadata: {},
        },
        () => Promise.resolve(saved),
      );
      await new Promise((resolve) => setImmediate(resolve));
      mockReplicaScopes.add('user');
      gate.resolve();
      await expect(result).resolves.toEqual(saved);
      expect(mockGet).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
      setLocalMemoryRoutingGate(null);
      mockReplicaScopes.clear();
    }
  });

  it('fails closed on post-dispatch append retry lease refusal instead of falling back', async () => {
    const { appendMemoryEntryInDaemon } =
      await import('../main/lib/daemon-memory-tools-route');
    const firstAbort = new AbortController();
    mockGet.mockResolvedValueOnce({
      client: {
        signal: firstAbort.signal,
        manifest: { has: (): boolean => true },
        identity: { daemonEpoch: 'epoch-1' },
        instruction: mockInstruction,
      },
    });
    mockInstruction.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'unavailable',
        message: 'transport dropped mid-append',
        retry: { kind: 'same_idempotency_key' },
      }),
    );

    const caller = {
      principalId: 'desktop-test',
      clientInstanceId: 'electron-main:memory-tools',
      authorityId: 'local',
      interfaceKind: 'desktop' as const,
      grants: ['core.memory.write' as const],
    };
    const context = {
      requestId: 'req-append-lease-refusal',
      caller,
      signal: new AbortController().signal,
      metadata: { idempotencyKey: 'append-key-lease-refusal' },
    };
    const params = {
      scope: {},
      memory: 'user' as const,
      content: 'remember this',
      source: { provider: 'claude' as const, chatId: 'chat-1' },
      _meta: { idempotencyKey: 'append-key-lease-refusal' },
    };
    const fallback = jest.fn(() =>
      Promise.reject(new Error('must not fall back')),
    );

    await expect(
      appendMemoryEntryInDaemon(params, context, fallback),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    expect(fallback).not.toHaveBeenCalled();

    // Retry with same idempotencyKey sees lease refusal -> fails closed, no fallback.
    mockGet.mockResolvedValueOnce({
      client: {
        signal: new AbortController().signal,
        manifest: { has: (): boolean => true },
        identity: { daemonEpoch: 'epoch-1' },
        instruction: mockInstruction,
      },
    });
    mockInstruction.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'not_found',
        message:
          'This operation requires a live client lease on this connection.',
        retry: { kind: 'never' },
      }),
    );
    await expect(
      appendMemoryEntryInDaemon(params, context, fallback),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    expect(fallback).not.toHaveBeenCalled();
  });

  describe('memory tool reads keep their in-process exclusions', () => {
    const mockQuery = jest.fn();
    const context: CanopyHandlerContext = {
      requestId: 'req-memory-read',
      caller: {
        principalId: 'desktop-test',
        clientInstanceId: 'electron-main:memory-tools',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: ['core.memory.read'],
      },
      signal: new AbortController().signal,
      metadata: {},
    };
    const searchResult: MemorySearchResult = { hits: [] };
    const entryResult: MemoryEntryGetResult = {
      memory: 'user',
      fileKey: 'topics/a.md',
      content: '',
    };
    const inProcess = <T>(value: T): jest.Mock<Promise<T>, []> =>
      jest.fn(() => Promise.resolve(value));

    beforeEach(() => {
      mockReplicaScopes.clear();
      mockQuery.mockReset();
      mockGet.mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: { has: (): boolean => true },
          query: mockQuery,
        },
      });
    });
    afterEach(() => mockReplicaScopes.clear());
    // The module-wide scope-resolver mock is now cached in the shared mock
    // registry, and isolateModules reuses a cached mock before any doMock
    // factory. Drop the cache so later suites' doMock overrides apply.
    afterAll(() => jest.resetModules());

    it('sends a device-local user search to the daemon', async () => {
      const { searchMemoryInDaemon } =
        await import('../main/lib/daemon-memory-tools-route');
      mockQuery.mockResolvedValue(searchResult);
      const fallback = inProcess(searchResult);
      await expect(
        searchMemoryInDaemon({ scope: {}, query: 'q' }, context, fallback),
      ).resolves.toBe(searchResult);
      expect(mockQuery).toHaveBeenCalledWith(
        'core.memory.search',
        { scope: {}, query: 'q' },
        { signal: context.signal },
      );
      expect(fallback).not.toHaveBeenCalled();
    });

    it('keeps a Bot turn search and read in process', async () => {
      const { searchMemoryInDaemon, getMemoryEntryInDaemon } =
        await import('../main/lib/daemon-memory-tools-route');
      const scope = { workspaceId: 'app-advisor', worktreeId: 'wt-1' };
      const search = inProcess(searchResult);
      await searchMemoryInDaemon({ scope, query: 'q' }, context, search);
      const read = inProcess(entryResult);
      await getMemoryEntryInDaemon(
        { scope, memory: 'user', fileKey: 'topics/a.md' },
        context,
        read,
      );
      expect(search).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('keeps a pinned-project read in process', async () => {
      const { getMemoryEntryInDaemon } =
        await import('../main/lib/daemon-memory-tools-route');
      const read = inProcess(entryResult);
      await getMemoryEntryInDaemon(
        {
          scope: {},
          memory: 'workspace',
          projectId: 'pinned-project',
          fileKey: 'topics/a.md',
        },
        context,
        read,
      );
      expect(read).toHaveBeenCalledTimes(1);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('keeps user memory reads on the account replica in process', async () => {
      const { searchMemoryInDaemon, getMemoryEntryInDaemon } =
        await import('../main/lib/daemon-memory-tools-route');
      mockReplicaScopes.add('user');
      const search = inProcess(searchResult);
      await searchMemoryInDaemon({ scope: {}, query: 'q' }, context, search);
      const read = inProcess(entryResult);
      await getMemoryEntryInDaemon(
        { scope: {}, memory: 'user', fileKey: 'topics/a.md' },
        context,
        read,
      );
      expect(search).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('keeps workspace memory reads on the account replica in process', async () => {
      const { searchMemoryInDaemon, getMemoryEntryInDaemon } =
        await import('../main/lib/daemon-memory-tools-route');
      mockReplicaScopes.add('workspace:ws-1');
      const scope = { workspaceId: 'project-1', worktreeId: 'wt-1' };
      const search = inProcess(searchResult);
      await searchMemoryInDaemon({ scope, query: 'q' }, context, search);
      const read = inProcess(entryResult);
      await getMemoryEntryInDaemon(
        { scope, memory: 'workspace', fileKey: 'topics/a.md' },
        context,
        read,
      );
      expect(search).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });
});

describe('chat transcript learning host callback cancellation fences (CAN-9910 M2c)', () => {
  releaseIsolatedRegistriesAfterAll();
  afterEach(() => {
    for (const moduleId of [
      '@canopy/core-runtime/node/agent/session',
      '@canopy/core-runtime/node/memory/transcript-learning/gate',
      '../main/memory/local/transcript-learning-source',
      '../main/memory/local/transcript-learning-recorder',
      '../main/lib/canopy-cloud-account-store',
      '../main/lib/preferences-store',
      '../main/memory/local/helper-model',
      '../main/memory/local/structured-helper',
      '../main/memory/local/scope-resolver',
      '../main/lib/helper-observed-task',
      '../main/pipelines/daemon-pipeline-owner',
      '../main/canopy-runtime/electron-daemon-owner',
      '../main/canopy-runtime/electron-daemon-health',
      '../main/canopy-runtime/electron-daemon-access',
      '../main/memory/local/transcript-learning',
    ]) {
      jest.dontMock(moduleId);
    }
  });

  async function runFactsCancellationScenario(
    trigger: 'disable' | 'account-switch',
  ): Promise<void> {
    let disableListener: (() => void) | null = null;
    let accountListener: (() => void) | null = null;
    let currentAccountId: string | null = 'acct-initial';
    let learningEnabled = true;
    const runHelper = jest.fn();
    const startObserved = jest.fn();

    let resolveModel: ((value: unknown) => void) | null = null;
    const modelPending = new Promise<unknown>((resolve) => {
      resolveModel = resolve;
    });

    await jest.isolateModulesAsync(async () => {
      jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
        ...jest.requireActual<Record<string, unknown>>(
          '@canopy/core-runtime/node/agent/session',
        ),
        getAllActiveSessionInfos: (): unknown[] => [],
        subscribeChatSessionActivity: (): (() => void) => (): void => {},
      }));
      jest.doMock('../main/memory/local/transcript-learning-source', () => ({
        readLearningTranscript: jest.fn(),
      }));
      jest.doMock(
        '@canopy/core-runtime/node/memory/transcript-learning/gate',
        () => ({
          isChatLearningFlagEnabled: (): boolean => true,
          onChatLearningFlagChanged: (): (() => void) => (): void => {},
        }),
      );
      jest.doMock('../main/memory/local/transcript-learning-recorder', () => ({
        chatLearningAccountId: (): string | null => currentAccountId,
        chatLearningEnabled: (): Promise<boolean> =>
          Promise.resolve(learningEnabled),
        onChatLearningDisabled: (fn: () => void): (() => void) => {
          disableListener = fn;
          return (): void => {
            if (disableListener === fn) disableListener = null;
          };
        },
      }));
      jest.doMock('../main/lib/canopy-cloud-account-store', () => ({
        subscribeCanopyCloudAccountChanges: (fn: () => void): (() => void) => {
          accountListener = fn;
          return (): void => {
            if (accountListener === fn) accountListener = null;
          };
        },
      }));
      jest.doMock('../main/lib/preferences-store', () => ({
        readPreferencesFile: (): Promise<{
          localMemoryEnabled: boolean;
          localMemoryLearnFromChats: boolean;
        }> =>
          Promise.resolve({
            localMemoryEnabled: true,
            localMemoryLearnFromChats: true,
          }),
      }));
      jest.doMock('../main/memory/local/helper-model', () => ({
        resolveLocalMemoryRunModel: (): Promise<unknown> => modelPending,
      }));
      jest.doMock('../main/memory/local/structured-helper', () => ({
        runLocalMemoryStructuredHelper: runHelper,
      }));
      jest.doMock('../main/memory/local/scope-resolver', () => ({
        resolveLocalMemoryScope: (): {
          dir: string;
          location: 'device-local';
          accountId: null;
          signedInAccountId: null;
        } => ({
          dir: '/tmp/memory-test',
          location: 'device-local',
          accountId: null,
          signedInAccountId: null,
        }),
      }));
      jest.doMock('../main/lib/helper-observed-task', () => ({
        startObservedHelperTask: startObserved,
        finalizeObservedHelperTask: jest.fn(),
      }));

      const mod = await import('../main/memory/local/transcript-learning');

      const pending = mod.extractChatLearningFactsOnHost(
        {
          scope: { scope: 'user' },
          workOwner: { kind: 'personal' },
          auditContext: {
            projectId: 'app-advisor',
            worktreeId: 'wt-1',
            chatId: 'chat-1',
          },
          prompt: 'Evidence prompt',
        },
        new AbortController().signal,
        'acct-initial',
      );

      // Wait a tick for readPreferencesFile() to resolve and enter
      // resolveLocalMemoryRunModel() while fences are already installed.
      await new Promise((r) => setImmediate(r));
      expect(disableListener).not.toBeNull();
      expect(accountListener).not.toBeNull();

      if (trigger === 'disable') {
        learningEnabled = false;
        disableListener?.();
      } else {
        currentAccountId = 'acct-switched';
        accountListener?.();
      }

      resolveModel?.({
        helperModel: {
          model: 'test-model',
          modelConfig: { id: 'test-model' },
        },
      });

      const outcome = await pending;
      expect(outcome).toEqual({ status: 'cancelled' });
      expect(startObserved).not.toHaveBeenCalled();
      expect(runHelper).not.toHaveBeenCalled();
    });
  }

  it('cancels before helper dispatch when learning is disabled during async model admission', async () => {
    await runFactsCancellationScenario('disable');
  });

  it('cancels before helper dispatch when the cloud account switches during async model admission', async () => {
    await runFactsCancellationScenario('account-switch');
  });

  it('fails late owner callbacks closed after local cancellation and account switch', async () => {
    let scopeHandler:
      | ((
          envelope: { request: Record<string, unknown> },
          signal: AbortSignal,
        ) => Promise<{ result: Record<string, unknown> }>)
      | null = null;
    let triggerGuardAbort: (() => void) | null = null;
    let currentAccountId: string | null = 'acct-a';
    let resolveRpc:
      | ((value: { status: 'learned' | 'skipped'; notes: number }) => void)
      | null = null;
    const rpcPending = new Promise<{
      status: 'learned' | 'skipped';
      notes: number;
    }>((resolve) => {
      resolveRpc = resolve;
    });
    const instruction = jest.fn(() => rpcPending);
    const checkModelOnHost = jest.fn(() => Promise.resolve(true));
    const extractEvidenceOnHost = jest.fn(() =>
      Promise.resolve({ status: 'ok' as const, evidence: [], prompt: '[]' }),
    );
    const extractFactsOnHost = jest.fn(() =>
      Promise.resolve({
        status: 'ok' as const,
        extraction: { facts: [] },
      }),
    );

    await jest.isolateModulesAsync(async () => {
      jest.doMock('../main/pipelines/daemon-pipeline-owner', () => ({
        ensureDaemonPipelineOwnerSettlement: (): Promise<void> =>
          Promise.resolve(),
        setDaemonPipelineOwnerScopeHandler: (
          scope: string,
          handler: typeof scopeHandler,
        ): void => {
          if (scope === 'core:memory') scopeHandler = handler;
        },
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-owner', () => ({
        getDaemonPipelineOwnerClient: (): Promise<{
          signal: AbortSignal;
          manifest: { has: () => boolean };
          instruction: typeof instruction;
        }> =>
          Promise.resolve({
            signal: new AbortController().signal,
            manifest: { has: (): boolean => true },
            instruction,
          }),
        isDaemonOwnerUnavailable: (): boolean => false,
        onDaemonOwnerQuit: jest.fn(),
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          setConsumerEnabled: jest.Mock;
          noteFallback: jest.Mock;
        } => ({
          isLatched: (): boolean => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        }),
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-access', () => ({
        onElectronDaemonConnectionsDisposed: jest.fn(),
      }));
      jest.doMock('../main/memory/local/scope-resolver', () => ({
        resolveLocalMemoryScope: (): {
          dir: string;
          location: 'device-local';
          accountId: null;
          signedInAccountId: string | null;
        } => ({
          dir: '/tmp/memory-late-callback',
          location: 'device-local',
          accountId: null,
          signedInAccountId: currentAccountId,
        }),
      }));
      jest.doMock('../main/memory/local/transcript-learning', () => ({
        isScopeBindingCurrent: (): boolean => true,
        readChatLearningHostState: (): {
          flagEnabled: boolean;
          chatsIdle: boolean;
          accountBound: boolean;
          accountId: string | null;
        } => ({
          flagEnabled: true,
          chatsIdle: true,
          accountBound: true,
          accountId: currentAccountId,
        }),
        watchScopeLearningGuards: (
          _scope: unknown,
          _initial: unknown,
          _accountId: string | null,
          onAbort: () => void,
        ): (() => void) => {
          triggerGuardAbort = onAbort;
          return (): void => {};
        },
        checkChatLearningModelOnHost: checkModelOnHost,
        extractChatLearningEvidenceOnHost: extractEvidenceOnHost,
        extractChatLearningFactsOnHost: extractFactsOnHost,
      }));

      const route = await import('../main/lib/daemon-memory-chats-learn-route');
      const context = {
        requestId: 'req-late-cb',
        caller: {
          principalId: 'system:chat-learning-scheduler',
          clientInstanceId: 'electron-main:chat-learning-scheduler',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop' as const,
          grants: ['core.memory.learn' as const],
        },
        signal: new AbortController().signal,
        metadata: {},
      };
      const inProcess = jest.fn(() =>
        Promise.resolve({ status: 'skipped' as const, notes: 0 }),
      );

      const firstRun = route.learnFromChatsInDaemon(
        { memory: 'user' },
        { scope: 'user' },
        context,
        inProcess,
      );
      await new Promise((r) => setImmediate(r));
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(scopeHandler).not.toBeNull();
      expect(triggerGuardAbort).not.toBeNull();

      // Account switches to acct-b while daemon RPC is still running.
      currentAccountId = 'acct-b';
      triggerGuardAbort?.();
      await expect(firstRun).resolves.toEqual({ status: 'skipped', notes: 0 });

      // Overlapping run skips while cancelled daemon RPC is still settling.
      await expect(
        route.learnFromChatsInDaemon(
          { memory: 'user' },
          { scope: 'user' },
          context,
          inProcess,
        ),
      ).resolves.toEqual({ status: 'skipped', notes: 0 });
      expect(instruction).toHaveBeenCalledTimes(1);

      // Late callbacks arriving before daemon RPC settles must fail closed.
      const handler = scopeHandler;
      if (!handler) throw new Error('missing scope handler');
      const cbSignal = new AbortController().signal;
      await expect(
        handler(
          { request: { action: 'owner.memory.chatsLearn.hostState' } },
          cbSignal,
        ),
      ).resolves.toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'memory.chatsLearn.hostState',
            flagEnabled: false,
            chatsIdle: false,
            accountBound: false,
            accountId: null,
          },
        },
      });
      await expect(
        handler(
          {
            request: {
              action: 'owner.memory.chatsLearn.checkModel',
              workOwner: { kind: 'personal' },
            },
          },
          cbSignal,
        ),
      ).resolves.toEqual({
        result: {
          status: 'owner',
          value: { kind: 'memory.chatsLearn.checkModel', admitted: false },
        },
      });
      await expect(
        handler(
          {
            request: {
              action: 'owner.memory.chatsLearn.extractEvidence',
              projectId: 'app-advisor',
              worktreeId: 'wt-1',
              chatId: 'chat-1',
              allowedUserMessageIds: ['msg-1'],
            },
          },
          cbSignal,
        ),
      ).resolves.toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'memory.chatsLearn.extractEvidence',
            status: 'unavailable',
          },
        },
      });
      await expect(
        handler(
          {
            request: {
              action: 'owner.memory.chatsLearn.extractFacts',
              scope: { memory: 'user' },
              workOwner: { kind: 'personal' },
              auditContext: {
                projectId: 'app-advisor',
                worktreeId: 'wt-1',
                chatId: 'chat-1',
              },
              prompt: '[]',
            },
          },
          cbSignal,
        ),
      ).resolves.toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'memory.chatsLearn.extractFacts',
            status: 'cancelled',
          },
        },
      });

      // Late callback arriving after daemon RPC settles also fails closed.
      resolveRpc?.({ status: 'skipped', notes: 0 });
      await new Promise((r) => setImmediate(r));
      await expect(
        handler(
          {
            request: {
              action: 'owner.memory.chatsLearn.extractFacts',
              scope: { memory: 'user' },
              workOwner: { kind: 'personal' },
              auditContext: {
                projectId: 'app-advisor',
                worktreeId: 'wt-1',
                chatId: 'chat-1',
              },
              prompt: '[]',
            },
          },
          cbSignal,
        ),
      ).resolves.toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'memory.chatsLearn.extractFacts',
            status: 'cancelled',
          },
        },
      });

      expect(checkModelOnHost).not.toHaveBeenCalled();
      expect(extractEvidenceOnHost).not.toHaveBeenCalled();
      expect(extractFactsOnHost).not.toHaveBeenCalled();
    });
  });

  it('settles routing and re-reads the projection before choosing the learning writer', async () => {
    // First enable registered the replica in the daemon; the desktop
    // projection still names the device-local folder until it is re-read.
    let replica = false;
    const instruction = jest.fn(() =>
      Promise.resolve({ status: 'learned' as const, notes: 1 }),
    );
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../main/pipelines/daemon-pipeline-owner', () => ({
        ensureDaemonPipelineOwnerSettlement: (): Promise<void> =>
          Promise.resolve(),
        setDaemonPipelineOwnerScopeHandler: jest.fn(),
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-owner', () => ({
        getDaemonPipelineOwnerClient: (): Promise<object> =>
          Promise.resolve({
            signal: new AbortController().signal,
            manifest: { has: (): boolean => true },
            instruction,
          }),
        isDaemonOwnerUnavailable: (): boolean => false,
        onDaemonOwnerQuit: jest.fn(),
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): object => ({
          isLatched: (): boolean => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        }),
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-access', () => ({
        onElectronDaemonConnectionsDisposed: jest.fn(),
      }));
      jest.doMock('../main/memory/local/scope-resolver', () => ({
        resolveLocalMemoryScope: (): object => ({
          dir: replica ? '/tmp/replica' : '/tmp/device-local',
          location: replica ? 'account-replica' : 'device-local',
          accountId: replica ? 'acct-a' : null,
          signedInAccountId: 'acct-a',
        }),
      }));
      jest.doMock('../main/memory/local/transcript-learning', () => ({
        isScopeBindingCurrent: (): boolean => true,
        readChatLearningHostState: (): object => ({
          flagEnabled: true,
          chatsIdle: true,
          accountBound: true,
          accountId: 'acct-a',
        }),
        watchScopeLearningGuards: (): (() => void) => (): void => {},
        checkChatLearningModelOnHost: jest.fn(),
        extractChatLearningEvidenceOnHost: jest.fn(),
        extractChatLearningFactsOnHost: jest.fn(),
      }));
      const { setLocalMemoryRoutingGate } =
        await import('../main/memory/local/replica-hooks');
      const route = await import('../main/lib/daemon-memory-chats-learn-route');
      const context = {
        requestId: 'req-routing',
        caller: {
          principalId: 'system:chat-learning-scheduler',
          clientInstanceId: 'electron-main:chat-learning-scheduler',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop' as const,
          grants: ['core.memory.learn' as const],
        },
        signal: new AbortController().signal,
        metadata: {},
      };
      const inProcess = jest.fn(() =>
        Promise.resolve({ status: 'learned' as const, notes: 1 }),
      );
      let pending = true;
      const gate = Promise.withResolvers<void>();
      let confirmProjects = false;
      setLocalMemoryRoutingGate({
        accountId: () => 'acct-a',
        settled: () => gate.promise,
        pending: () => pending,
        confirm: (): Promise<void> => {
          if (confirmProjects) replica = true;
          return Promise.resolve();
        },
      });
      try {
        // Routing is being re-read: the writer waits for the answer.
        const held = route.learnFromChatsInDaemon(
          { memory: 'user' },
          { scope: 'user' },
          context,
          inProcess,
        );
        await new Promise((r) => setImmediate(r));
        expect(instruction).not.toHaveBeenCalled();
        replica = true;
        pending = false;
        gate.resolve();
        await expect(held).resolves.toEqual({ status: 'learned', notes: 1 });
        expect(instruction).not.toHaveBeenCalled();
        expect(inProcess).toHaveBeenCalledTimes(1);

        // The invalidation is still in transit: nothing is pending, and only
        // the fresh read before selection shows the replica.
        replica = false;
        confirmProjects = true;
        await expect(
          route.learnFromChatsInDaemon(
            { memory: 'user' },
            { scope: 'user' },
            context,
            inProcess,
          ),
        ).resolves.toEqual({ status: 'learned', notes: 1 });
        expect(instruction).not.toHaveBeenCalled();
        expect(inProcess).toHaveBeenCalledTimes(2);
      } finally {
        gate.resolve();
        setLocalMemoryRoutingGate(null);
      }
    });
  });

  it('runs default desktopMemoryHost.learnFromChats fallback on account-replica and unavailable daemon', async () => {
    let scopeLocation: 'account-replica' | 'device-local' = 'account-replica';
    const mockLearnFromChats = jest.fn(() =>
      Promise.resolve({ status: 'learned' as const, notes: 2 }),
    );
    const getOwnerClient = jest.fn(() =>
      Promise.reject(new Error('owner-unavailable')),
    );

    await jest.isolateModulesAsync(async () => {
      jest.doMock('../main/lib/preferences-store', () => ({
        readPreferencesFile: (): Promise<{ localMemoryEnabled: boolean }> =>
          Promise.resolve({ localMemoryEnabled: true }),
      }));
      jest.doMock('../main/memory/local/scope-resolver', () => ({
        resolveLocalMemoryScope: (): {
          dir: string;
          location: 'account-replica' | 'device-local';
          accountId: string | null;
          signedInAccountId: string | null;
        } => ({
          dir: '/tmp/memory-fallback-test',
          location: scopeLocation,
          accountId: scopeLocation === 'account-replica' ? 'acct-1' : null,
          signedInAccountId: 'acct-1',
        }),
      }));
      jest.doMock('../main/memory/local/transcript-learning', () => ({
        isScopeBindingCurrent: (): boolean => true,
        learnFromChats: mockLearnFromChats,
        readChatLearningHostState: jest.fn(),
        watchScopeLearningGuards: jest.fn(() => (): void => {}),
        checkChatLearningModelOnHost: jest.fn(),
        extractChatLearningEvidenceOnHost: jest.fn(),
        extractChatLearningFactsOnHost: jest.fn(),
      }));
      jest.doMock('../main/pipelines/daemon-pipeline-owner', () => ({
        ensureDaemonPipelineOwnerSettlement: (): Promise<void> =>
          Promise.resolve(),
        setDaemonPipelineOwnerScopeHandler: jest.fn(),
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-owner', () => ({
        getDaemonPipelineOwnerClient: getOwnerClient,
        isDaemonOwnerUnavailable: (): boolean => true,
        onDaemonOwnerQuit: jest.fn(),
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          setConsumerEnabled: jest.Mock;
          noteFallback: jest.Mock;
        } => ({
          isLatched: (): boolean => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        }),
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-access', () => ({
        onElectronDaemonConnectionsDisposed: jest.fn(),
      }));

      const { createCoreMemoryAdapter } =
        await import('../main/canopy-runtime/core-memory-adapter');
      const { CHAT_LEARNING_SCHEDULER_CALLER } =
        await import('../main/memory/local/transcript-learning-caller');

      const adapter = createCoreMemoryAdapter();
      const learnHandler = adapter.instructions?.['core.memory.chats.learn'];
      if (!learnHandler) throw new Error('missing core.memory.chats.learn');

      const context = {
        requestId: 'req-fallback-test',
        caller: CHAT_LEARNING_SCHEDULER_CALLER,
        signal: new AbortController().signal,
        metadata: {},
      };

      // (a) account-replica scope bypasses daemon and runs production fallback.
      await expect(learnHandler({ memory: 'user' }, context)).resolves.toEqual({
        status: 'learned',
        notes: 2,
      });
      expect(mockLearnFromChats).toHaveBeenCalledTimes(1);
      expect(mockLearnFromChats).toHaveBeenLastCalledWith(
        { scope: 'user' },
        context.signal,
      );
      expect(getOwnerClient).not.toHaveBeenCalled();

      // (b) device-local scope with unavailable daemon owner runs production fallback.
      scopeLocation = 'device-local';
      await expect(learnHandler({ memory: 'user' }, context)).resolves.toEqual({
        status: 'learned',
        notes: 2,
      });
      expect(getOwnerClient).toHaveBeenCalledTimes(1);
      expect(mockLearnFromChats).toHaveBeenCalledTimes(2);
    });
  });

  it('aborts and fails callbacks closed when a same-account replica registers during learning', async () => {
    let scopeHandler:
      | ((
          envelope: { request: Record<string, unknown> },
          signal: AbortSignal,
        ) => Promise<{ result: Record<string, unknown> }>)
      | null = null;
    let resolvedScope: {
      dir: string;
      location: 'device-local' | 'account-replica';
      accountId: string | null;
      signedInAccountId: string | null;
    } = {
      dir: '/tmp/memory-device-local',
      location: 'device-local',
      accountId: null,
      signedInAccountId: 'acct-same',
    };
    let resolveSettlement: (() => void) | null = null;
    let settlementGate: Promise<void> = Promise.resolve();
    let resolveRpc:
      | ((value: { status: 'learned' | 'skipped'; notes: number }) => void)
      | null = null;
    const rpcPending = new Promise<{
      status: 'learned' | 'skipped';
      notes: number;
    }>((resolve) => {
      resolveRpc = resolve;
    });
    const instruction = jest.fn(() => rpcPending);
    const extractFactsOnHost = jest.fn(() =>
      Promise.resolve({
        status: 'ok' as const,
        extraction: { facts: [] },
      }),
    );

    await jest.isolateModulesAsync(async () => {
      jest.doMock('../main/pipelines/daemon-pipeline-owner', () => ({
        ensureDaemonPipelineOwnerSettlement: (): Promise<void> =>
          settlementGate,
        setDaemonPipelineOwnerScopeHandler: (
          scope: string,
          handler: typeof scopeHandler,
        ): void => {
          if (scope === 'core:memory') scopeHandler = handler;
        },
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-owner', () => ({
        getDaemonPipelineOwnerClient: (): Promise<{
          signal: AbortSignal;
          manifest: { has: () => boolean };
          instruction: typeof instruction;
        }> =>
          Promise.resolve({
            signal: new AbortController().signal,
            manifest: { has: (): boolean => true },
            instruction,
          }),
        isDaemonOwnerUnavailable: (): boolean => false,
        onDaemonOwnerQuit: jest.fn(),
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          setConsumerEnabled: jest.Mock;
          noteFallback: jest.Mock;
        } => ({
          isLatched: (): boolean => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        }),
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-access', () => ({
        onElectronDaemonConnectionsDisposed: jest.fn(),
      }));
      jest.doMock('../main/memory/local/scope-resolver', () => ({
        resolveLocalMemoryScope: (): typeof resolvedScope => resolvedScope,
      }));
      jest.doMock('../main/memory/local/transcript-learning', () => ({
        isScopeBindingCurrent: (
          _scope: unknown,
          initial: {
            dir: string;
            signedInAccountId: string | null;
            location?: 'device-local' | 'account-replica';
          },
        ): boolean =>
          resolvedScope.dir === initial.dir &&
          resolvedScope.signedInAccountId === initial.signedInAccountId &&
          (initial.location === undefined ||
            resolvedScope.location === initial.location),
        readChatLearningHostState: (): {
          flagEnabled: boolean;
          chatsIdle: boolean;
          accountBound: boolean;
          accountId: string | null;
        } => ({
          flagEnabled: true,
          chatsIdle: true,
          accountBound: true,
          accountId: 'acct-same',
        }),
        watchScopeLearningGuards: (): (() => void) => (): void => {},
        checkChatLearningModelOnHost: jest.fn(() => Promise.resolve(true)),
        extractChatLearningEvidenceOnHost: jest.fn(() =>
          Promise.resolve({
            status: 'ok' as const,
            evidence: [],
            prompt: '[]',
          }),
        ),
        extractChatLearningFactsOnHost: extractFactsOnHost,
      }));

      const route = await import('../main/lib/daemon-memory-chats-learn-route');
      const context = {
        requestId: 'req-replica-transition',
        caller: {
          principalId: 'system:chat-learning-scheduler',
          clientInstanceId: 'electron-main:chat-learning-scheduler',
          authorityId: 'local-desktop',
          interfaceKind: 'desktop' as const,
          grants: ['core.memory.learn' as const],
        },
        signal: new AbortController().signal,
        metadata: {},
      };

      // (a) Same-account replica registers while awaiting daemon owner client -> falls back before dispatch.
      settlementGate = new Promise<void>((resolve) => {
        resolveSettlement = resolve;
      });
      const inProcess = jest.fn(() =>
        Promise.resolve({ status: 'learned' as const, notes: 1 }),
      );
      const beforeDispatch = route.learnFromChatsInDaemon(
        { memory: 'user' },
        { scope: 'user' },
        context,
        inProcess,
      );
      await new Promise((r) => setImmediate(r));
      resolvedScope = {
        dir: '/tmp/memory-replica-acct-same',
        location: 'account-replica',
        accountId: 'acct-same',
        signedInAccountId: 'acct-same',
      };
      resolveSettlement?.();
      await expect(beforeDispatch).resolves.toEqual({
        status: 'learned',
        notes: 1,
      });
      expect(inProcess).toHaveBeenCalledTimes(1);
      expect(instruction).not.toHaveBeenCalled();

      // (b) Same-account replica registers mid-run (no account-change event) ->
      // hostState fails closed, aborts the active run, and blocks subsequent callbacks.
      settlementGate = Promise.resolve();
      resolvedScope = {
        dir: '/tmp/memory-device-local',
        location: 'device-local',
        accountId: null,
        signedInAccountId: 'acct-same',
      };
      const duringRun = route.learnFromChatsInDaemon(
        { memory: 'user' },
        { scope: 'user' },
        context,
        inProcess,
      );
      await new Promise((r) => setImmediate(r));
      expect(instruction).toHaveBeenCalledTimes(1);
      const handler = scopeHandler;
      if (!handler) throw new Error('missing scope handler');

      // Sync registers a replica for the SAME account while extraction is in flight.
      resolvedScope = {
        dir: '/tmp/memory-replica-acct-same',
        location: 'account-replica',
        accountId: 'acct-same',
        signedInAccountId: 'acct-same',
      };
      const cbSignal = new AbortController().signal;
      await expect(
        handler(
          { request: { action: 'owner.memory.chatsLearn.hostState' } },
          cbSignal,
        ),
      ).resolves.toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'memory.chatsLearn.hostState',
            flagEnabled: false,
            chatsIdle: false,
            accountBound: false,
            accountId: null,
          },
        },
      });
      // Route aborted on scope-binding mismatch and returned skipped.
      await expect(duringRun).resolves.toEqual({ status: 'skipped', notes: 0 });

      await expect(
        handler(
          {
            request: {
              action: 'owner.memory.chatsLearn.extractFacts',
              scope: { memory: 'user' },
              workOwner: { kind: 'personal' },
              auditContext: {
                projectId: 'app-advisor',
                worktreeId: 'wt-1',
                chatId: 'chat-1',
              },
              prompt: '[]',
            },
          },
          cbSignal,
        ),
      ).resolves.toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'memory.chatsLearn.extractFacts',
            status: 'cancelled',
          },
        },
      });
      expect(extractFactsOnHost).not.toHaveBeenCalled();

      resolveRpc?.({ status: 'skipped', notes: 0 });
      await new Promise((r) => setImmediate(r));
    });
  });
});

describe('memory file transient rename retries and conditional-write revalidation (CAN-9910)', () => {
  releaseIsolatedRegistriesAfterAll();
  let dataRoot: string;
  let scopeDir: string;
  let runtime: ReturnType<typeof createRuntimeProfileGraph>;

  const errno = (code: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`Simulated ${code}`), { code });

  beforeAll(async () => {
    // Memory-store containment needs main's data-root registration, which an
    // earlier jest.resetModules() clears (main's consolidation task, removed
    // by CAN-9910 O6, used to load it here).
    await import('../main/lib/paths');
  });

  beforeEach(async () => {
    dataRoot = await realpath(await mkdtemp(join(tmpdir(), 'can9910-retry-')));
    scopeDir = join(dataRoot, 'memory');
    await mkdir(scopeDir, { recursive: true });
    runtime = createRuntimeProfileGraph({
      profile: 'core',
      identity: {
        runtimeId: 'test',
        hostId: 'test',
        authorityId: 'local',
      },
      modules: [createDaemonMemoryExplorerModule({ dataRoot })],
      phaseDeadlineMs: 5_000,
      shutdownTimeoutMs: 3_000,
    });
    await runtime.start();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await runtime.shutdown('test');
    await rm(dataRoot, { recursive: true, force: true });
  });

  it('retries transient EPERM/EBUSY in replaceMemoryFileIfUnchanged while rechecking unchanged before each attempt', async () => {
    const filePath = join(scopeDir, 'MEMORY.md');
    await writeFile(filePath, '# Original\n', 'utf8');
    const snapshot = await readMemoryFile(filePath, scopeDir);

    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const realRename = fsPromises.rename;
    const refusals = ['EPERM', 'EBUSY'];
    let renameAttempts = 0;
    const spy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation((oldPath, newPath): Promise<void> => {
        if (String(newPath) !== filePath) return realRename(oldPath, newPath);
        renameAttempts += 1;
        const nextCode = refusals.shift();
        if (nextCode) return Promise.reject(errno(nextCode));
        return realRename(oldPath, newPath);
      });

    try {
      let unchangedChecks = 0;
      const written = await replaceMemoryFileIfUnchanged(
        scopeDir,
        filePath,
        '# Updated\n',
        async () => {
          unchangedChecks += 1;
          return sameMemoryFileContent(
            await readMemoryFile(filePath, scopeDir),
            snapshot,
          );
        },
      );

      expect(written).toBe(true);
      expect(renameAttempts).toBe(3);
      expect(unchangedChecks).toBe(3);
      expect(await readFile(filePath, 'utf8')).toBe('# Updated\n');
      expect(await readdir(scopeDir)).toEqual(['MEMORY.md']);
    } finally {
      spy.mockRestore();
    }
  });

  it('aborts replaceMemoryFileIfUnchanged without overwriting when an external editor saves during retry backoff', async () => {
    const filePath = join(scopeDir, 'MEMORY.md');
    await writeFile(filePath, '# Original\n', 'utf8');
    const snapshot = await readMemoryFile(filePath, scopeDir);

    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const realRename = fsPromises.rename;
    let renameAttempts = 0;
    const spy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(newPath) !== filePath) return realRename(oldPath, newPath);
        renameAttempts += 1;
        if (renameAttempts === 1) {
          // Simulate an external editor saving newer content during backoff.
          await writeFile(filePath, '# External edit\n', 'utf8');
          throw errno('EPERM');
        }
        return realRename(oldPath, newPath);
      });

    try {
      let unchangedChecks = 0;
      const written = await replaceMemoryFileIfUnchanged(
        scopeDir,
        filePath,
        '# Stale sync write\n',
        async () => {
          unchangedChecks += 1;
          return sameMemoryFileContent(
            await readMemoryFile(filePath, scopeDir),
            snapshot,
          );
        },
      );

      expect(written).toBe(false);
      expect(renameAttempts).toBe(1);
      expect(unchangedChecks).toBe(2);
      expect(await readFile(filePath, 'utf8')).toBe('# External edit\n');
      expect(await readdir(scopeDir)).toEqual(['MEMORY.md']);
    } finally {
      spy.mockRestore();
    }
  });

  it('retries Explorer document writes on transient EACCES and rejects with conflict if modified during backoff', async () => {
    const filePath = join(scopeDir, 'MEMORY.md');
    const initial = '# Memory\n';
    await writeFile(filePath, initial, 'utf8');

    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const realRename = fsPromises.rename;

    // 1. Transient EACCES on unchanged target succeeds on retry.
    let retryAttempts = 0;
    const retrySpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation((oldPath, newPath): Promise<void> => {
        if (String(newPath) !== filePath) return realRename(oldPath, newPath);
        retryAttempts += 1;
        if (retryAttempts === 1) return Promise.reject(errno('EACCES'));
        return realRename(oldPath, newPath);
      });

    let afterFirstWriteRevision: string;
    try {
      const updated = (await runtime.dispatcher.instruction(
        'core.memory.document.write',
        {
          target: { scope: 'user' },
          fileKey: 'MEMORY.md',
          revision: sha256(initial),
          title: 'Memory',
          body: 'First saved body.',
          _meta: { idempotencyKey: 'explorer-retry-ok' },
        },
        { caller: CALLER, metadata: { idempotencyKey: 'explorer-retry-ok' } },
      )) as { revision: string };
      afterFirstWriteRevision = updated.revision;
      expect(retryAttempts).toBe(2);
      expect(await readFile(filePath, 'utf8')).toBe(
        '# Memory\n\nFirst saved body.\n',
      );
    } finally {
      retrySpy.mockRestore();
    }

    // 2. External edit during backoff triggers conflict instead of overwriting.
    let conflictAttempts = 0;
    const conflictSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(newPath) !== filePath) return realRename(oldPath, newPath);
        conflictAttempts += 1;
        if (conflictAttempts === 1) {
          await writeFile(
            filePath,
            '# Memory\n\nExternal editor save.\n',
            'utf8',
          );
          throw errno('EBUSY');
        }
        return realRename(oldPath, newPath);
      });

    try {
      await expect(
        runtime.dispatcher.instruction(
          'core.memory.document.write',
          {
            target: { scope: 'user' },
            fileKey: 'MEMORY.md',
            revision: afterFirstWriteRevision,
            title: 'Memory',
            body: 'Stale explorer write.',
            _meta: { idempotencyKey: 'explorer-retry-conflict' },
          },
          {
            caller: CALLER,
            metadata: { idempotencyKey: 'explorer-retry-conflict' },
          },
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'conflict',
          code: 'core.memory.revisionConflict',
        },
      });
      expect(conflictAttempts).toBe(1);
      expect(await readFile(filePath, 'utf8')).toBe(
        '# Memory\n\nExternal editor save.\n',
      );
      expect(
        (await readdir(scopeDir)).filter((name) => name.endsWith('.tmp')),
      ).toEqual([]);
    } finally {
      conflictSpy.mockRestore();
    }
  });

  it('propagates non-transient errors immediately, exhausts persistent transient errors after 6 attempts, and rechecks write admission on retry', async () => {
    const filePath = join(scopeDir, 'MEMORY.md');
    await writeFile(filePath, '# Stable\n', 'utf8');

    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const realRename = fsPromises.rename;

    // 1. Non-transient error does not retry.
    let nonTransientAttempts = 0;
    const nonTransientSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation((oldPath, newPath): Promise<void> => {
        if (String(newPath) !== filePath) return realRename(oldPath, newPath);
        nonTransientAttempts += 1;
        return Promise.reject(errno('EXDEV'));
      });
    try {
      await expect(
        writeMemoryFileAtomically(scopeDir, filePath, '# Should fail\n'),
      ).rejects.toMatchObject({ code: 'EXDEV' });
      expect(nonTransientAttempts).toBe(1);
      expect(await readdir(scopeDir)).toEqual(['MEMORY.md']);
    } finally {
      nonTransientSpy.mockRestore();
    }

    // 2. Persistent EPERM exhausts retries (1 initial + 5 retries = 6 attempts).
    let persistentAttempts = 0;
    const persistentSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation((oldPath, newPath): Promise<void> => {
        if (String(newPath) !== filePath) return realRename(oldPath, newPath);
        persistentAttempts += 1;
        return Promise.reject(errno('EPERM'));
      });
    try {
      await expect(
        writeMemoryFileAtomically(scopeDir, filePath, '# Exhausted\n'),
      ).rejects.toMatchObject({ code: 'EPERM' });
      expect(persistentAttempts).toBe(6);
      expect(await readFile(filePath, 'utf8')).toBe('# Stable\n');
      expect(await readdir(scopeDir)).toEqual(['MEMORY.md']);
    } finally {
      persistentSpy.mockRestore();
    }

    // 3. Write admission revoked during retry backoff aborts before retrying.
    let admitted = true;
    let admissionAttempts = 0;
    const admissionSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation((oldPath, newPath): Promise<void> => {
        if (String(newPath) !== filePath) return realRename(oldPath, newPath);
        admissionAttempts += 1;
        admitted = false;
        return Promise.reject(errno('EBUSY'));
      });
    try {
      await expect(
        runWithMemoryWriteAdmission(
          () => admitted,
          () => writeMemoryFileAtomically(scopeDir, filePath, '# Unadmitted\n'),
        ),
      ).rejects.toBeInstanceOf(LocalMemoryWriteAdmissionError);
      expect(admissionAttempts).toBe(1);
      expect(await readFile(filePath, 'utf8')).toBe('# Stable\n');
      expect(await readdir(scopeDir)).toEqual(['MEMORY.md']);
    } finally {
      admissionSpy.mockRestore();
    }
  });

  it('revalidates unchanged before retrying replaceMemoryFileDurablyIfUnchanged and aborts on external edits during backoff', async () => {
    const filePath = join(scopeDir, 'MEMORY.md');
    await writeFile(filePath, '# Durable v1\n', 'utf8');
    const snapshot = await readMemoryFile(filePath, scopeDir);

    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const realRename = fsPromises.rename;

    // 1. Transient EBUSY succeeds on retry when target stays unchanged.
    let retryAttempts = 0;
    const retrySpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation((oldPath, newPath): Promise<void> => {
        if (String(newPath) !== filePath) return realRename(oldPath, newPath);
        retryAttempts += 1;
        if (retryAttempts === 1) return Promise.reject(errno('EBUSY'));
        return realRename(oldPath, newPath);
      });
    try {
      const written = await replaceMemoryFileDurablyIfUnchanged(
        scopeDir,
        filePath,
        '# Durable v2\n',
        async () =>
          sameMemoryFileContent(
            await readMemoryFile(filePath, scopeDir),
            snapshot,
          ),
      );
      expect(written).toBe(true);
      expect(retryAttempts).toBe(2);
      expect(await readFile(filePath, 'utf8')).toBe('# Durable v2\n');
      expect(await readdir(scopeDir)).toEqual(['MEMORY.md']);
    } finally {
      retrySpy.mockRestore();
    }

    // 2. External edit during backoff aborts without overwriting.
    const v2Snapshot = await readMemoryFile(filePath, scopeDir);
    let abortAttempts = 0;
    const abortSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(newPath) !== filePath) return realRename(oldPath, newPath);
        abortAttempts += 1;
        if (abortAttempts === 1) {
          await writeFile(filePath, '# External durable save\n', 'utf8');
          throw errno('EBUSY');
        }
        return realRename(oldPath, newPath);
      });
    try {
      const written = await replaceMemoryFileDurablyIfUnchanged(
        scopeDir,
        filePath,
        '# Stale durable replacement\n',
        async () =>
          sameMemoryFileContent(
            await readMemoryFile(filePath, scopeDir),
            v2Snapshot,
          ),
      );
      expect(written).toBe(false);
      expect(abortAttempts).toBe(1);
      expect(await readFile(filePath, 'utf8')).toBe(
        '# External durable save\n',
      );
      expect(await readdir(scopeDir)).toEqual(['MEMORY.md']);
    } finally {
      abortSpy.mockRestore();
    }
  });

  it('refuses moveWithoutReplacing with EEXIST and preserves both files if destination appears during rename retry backoff', async () => {
    const inboxDir = join(scopeDir, 'inbox');
    const archivedDir = join(inboxDir, '.consolidated');
    await mkdir(archivedDir, { recursive: true });
    const archivedPath = join(archivedDir, 'note.md');
    const restoredPath = join(inboxDir, 'note.md');
    await writeFile(archivedPath, '# Archived note\n', 'utf8');

    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const realLink = fsPromises.link;
    const realRename = fsPromises.rename;
    const linkSpy = jest
      .spyOn(fsPromises, 'link')
      .mockImplementation((existingPath, newPath): Promise<void> => {
        if (String(existingPath).startsWith(scopeDir)) {
          return Promise.reject(errno('ENOTSUP'));
        }
        return realLink(existingPath, newPath);
      });
    let renameAttempts = 0;
    const renameSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(newPath) !== restoredPath) {
          return realRename(oldPath, newPath);
        }
        renameAttempts += 1;
        if (renameAttempts === 1) {
          // Simulate an external editor recreating the original note during backoff.
          await writeFile(restoredPath, '# Newly created note\n', 'utf8');
          throw errno('EPERM');
        }
        return realRename(oldPath, newPath);
      });

    try {
      await expect(
        moveWithoutReplacing(scopeDir, archivedPath, restoredPath),
      ).rejects.toMatchObject({ code: 'EEXIST' });
      expect(renameAttempts).toBe(1);
      expect(await readFile(restoredPath, 'utf8')).toBe(
        '# Newly created note\n',
      );
      expect(await readFile(archivedPath, 'utf8')).toBe('# Archived note\n');
    } finally {
      linkSpy.mockRestore();
      renameSpy.mockRestore();
    }
  });

  it('keeps backfill incomplete and preserves external edits during identification or duplicate-repair backoff', async () => {
    const inboxDir = join(scopeDir, 'inbox');
    await mkdir(inboxDir, { recursive: true });
    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const realRename = fsPromises.rename;

    // 1. External edit during identification backoff leaves complete: false and preserves edit.
    const rawNotePath = join(inboxDir, 'external-edit-note.md');
    await writeFile(rawNotePath, '# Unidentified note\n', 'utf8');
    let idAttempts = 0;
    const idSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(newPath) !== rawNotePath) {
          return realRename(oldPath, newPath);
        }
        idAttempts += 1;
        if (idAttempts === 1) {
          await writeFile(
            rawNotePath,
            '# Unidentified note\n\nExternal edit during backfill.\n',
            'utf8',
          );
          throw errno('EPERM');
        }
        return realRename(oldPath, newPath);
      });
    try {
      const result = await backfillMemoryScope(scopeDir);
      expect(result.complete).toBe(false);
      expect(idAttempts).toBe(1);
      expect(await readFile(rawNotePath, 'utf8')).toBe(
        '# Unidentified note\n\nExternal edit during backfill.\n',
      );
    } finally {
      idSpy.mockRestore();
    }

    // 2. Duplicate-name repair preserves an external append to source during backoff.
    await rm(rawNotePath, { force: true });
    const createdMs = Date.UTC(2026, 0, 15, 12, 0, 0);
    const noteId = memoryNoteIdAt(createdMs);
    const sourceContent = withMemoryNoteId(
      '# Source note\n\nFull body.\n',
      noteId,
    );
    const legacySourcePath = join(inboxDir, 'legacy note.md');
    const canonicalName = memoryNoteFileName(createdMs, 'legacy note', noteId);
    const canonicalTargetPath = join(inboxDir, canonicalName);
    await writeFile(legacySourcePath, sourceContent, 'utf8');
    // Truncated prefix at canonical target (keeping frontmatter noteId so
    // backfillFolder does not separately identify the target file) triggers
    // `replace-with-source`.
    const truncatedTarget = sourceContent.slice(
      0,
      sourceContent.indexOf('Full body.'),
    );
    await writeFile(canonicalTargetPath, truncatedTarget, 'utf8');

    let repairAttempts = 0;
    const repairSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(newPath) !== canonicalTargetPath) {
          return realRename(oldPath, newPath);
        }
        repairAttempts += 1;
        if (repairAttempts === 1) {
          await writeFile(
            legacySourcePath,
            `${sourceContent}Appended external edit.\n`,
            'utf8',
          );
          throw errno('EPERM');
        }
        return realRename(oldPath, newPath);
      });
    try {
      const result = await backfillMemoryScope(scopeDir);
      expect(result.complete).toBe(false);
      expect(repairAttempts).toBe(1);
      expect(await readFile(legacySourcePath, 'utf8')).toBe(
        `${sourceContent}Appended external edit.\n`,
      );
      expect(await readFile(canonicalTargetPath, 'utf8')).toBe(truncatedTarget);
    } finally {
      repairSpy.mockRestore();
    }
  });

  it('fences delegated outbox writes by replica, active generation and live lock token', async () => {
    const { withMemoryScopeLock, underReplicaLock } =
      await import('@canopy/memory-store/scope-lock');
    const { heldMemoryScopeLockId, assertMemoryScopeLockHeld } =
      await import('@canopy/memory-store/memory-files');
    // The same module instance the lock reads its data root from.
    const { runWithMemoryDataDir: withDataDir } =
      await import('@canopy/memory-store/bot-memory-paths');
    const write = jest.fn((): Promise<void> => Promise.resolve());
    let token = '';
    // The daemon binds its data root per call; bind it the same way here.
    await withDataDir(dataRoot, async () => {
      await mkdir(scopeDir, { recursive: true });
      await withMemoryScopeLock(scopeDir, async () => {
        token = heldMemoryScopeLockId();
        await expect(
          underReplicaLock(scopeDir, 'wrong', () => true, write),
        ).rejects.toThrow();
        await expect(
          underReplicaLock(scopeDir, token, () => false, write),
        ).rejects.toThrow();
        let active = true;
        await underReplicaLock(
          scopeDir,
          token,
          () => active,
          async () => {
            await assertMemoryScopeLockHeld();
            await write();
            active = false;
            await expect(assertMemoryScopeLockHeld()).rejects.toThrow();
          },
        );
      });
      await expect(
        underReplicaLock(scopeDir, token, () => true, write),
      ).rejects.toThrow();
      expect(write).toHaveBeenCalledTimes(1);
    });
  });

  it('propagates transient EBUSY without post-queue retry for synced Explorer note edits and lets settlement reconcile or retry durably', async () => {
    const inboxDir = join(scopeDir, 'inbox');
    await mkdir(inboxDir, { recursive: true });
    const createdMs = Date.UTC(2026, 0, 15, 12, 0, 0);
    const binding = {
      accountId: '11111111-1111-4111-8111-111111111111',
      scopeId: '22222222-2222-4222-8222-222222222222',
      kind: 'user' as const,
      projectId: null,
    };
    const device = {
      deviceId: '33333333-3333-4333-8333-333333333333',
      label: 'Test Device',
    };
    await writeMemorySyncState(
      scopeDir,
      initialMemorySyncState(binding, device.deviceId),
    );
    const registry = new MemoryReplicaRegistry();
    registry.register({
      accountId: binding.accountId,
      scope: { kind: 'user' },
      dir: scopeDir,
      binding,
      device,
      onLocalChange: () => undefined,
      recordUsage: () => undefined,
      runConsolidation: () =>
        Promise.resolve({ status: 'cancelled', reason: 'cancelled' }),
    });
    const hooks = createMemoryReplicaHooks(
      registry,
      () => new Date(createdMs + 1_000),
    );
    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const realRename = fsPromises.rename;

    // 1. External edit during failed synced rename is preserved by settlement (no post-queue retry).
    const noteId1 = memoryNoteIdAt(createdMs);
    const fileKey1 = `inbox/${memoryNoteFileName(createdMs, 'synced-note-1', noteId1)}`;
    const notePath1 = join(scopeDir, fileKey1);
    const original1 = withMemoryNoteId(
      '# Synced note 1\n\nInitial body.\n',
      noteId1,
    );
    const externalSave1 = withMemoryNoteId(
      '# Synced note 1\n\nExternal editor save.\n',
      noteId1,
    );
    await writeFile(notePath1, original1, 'utf8');

    let attempts1 = 0;
    const spy1 = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(newPath) !== notePath1) return realRename(oldPath, newPath);
        attempts1 += 1;
        await writeFile(notePath1, externalSave1, 'utf8');
        throw errno('EBUSY');
      });
    try {
      await expect(
        updateLocalMemoryFile(
          {
            dir: scopeDir,
            accountId: binding.accountId,
            replicaHooks: hooks,
          },
          {
            fileKey: fileKey1,
            revision: sha256(original1),
            title: 'Synced note 1',
            body: 'Queued synced edit.',
          },
          (key, content) => Promise.resolve(parseMemoryDocument(key, content)),
        ),
      ).rejects.toMatchObject({ code: 'EBUSY' });
    } finally {
      spy1.mockRestore();
    }
    expect(attempts1).toBe(1);
    expect(await readFile(notePath1, 'utf8')).toBe(externalSave1);
    await settleMemoryLocalChanges(scopeDir, new Date(createdMs + 2_000));
    expect(await readFile(notePath1, 'utf8')).toBe(externalSave1);
    const stateAfterExternal = await readMemorySyncState(scopeDir);
    expect(stateAfterExternal?.localOnlyNoteIds).toContain(noteId1);

    // 2. Unchanged synced note whose initial rename fails with EBUSY settles cleanly on retry.
    const noteId2 = memoryNoteIdAt(createdMs + 10_000);
    const fileKey2 = `inbox/${memoryNoteFileName(createdMs + 10_000, 'synced-note-2', noteId2)}`;
    const notePath2 = join(scopeDir, fileKey2);
    const original2 = withMemoryNoteId(
      '# Synced note 2\n\nInitial body.\n',
      noteId2,
    );
    await writeFile(notePath2, original2, 'utf8');

    let editAttempts2 = 0;
    const editSpy2 = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation((oldPath, newPath): Promise<void> => {
        if (String(newPath) !== notePath2) return realRename(oldPath, newPath);
        editAttempts2 += 1;
        return Promise.reject(errno('EBUSY'));
      });
    try {
      await expect(
        updateLocalMemoryFile(
          {
            dir: scopeDir,
            accountId: binding.accountId,
            replicaHooks: hooks,
          },
          {
            fileKey: fileKey2,
            revision: sha256(original2),
            title: 'Synced note 2',
            body: 'Settled synced edit.',
          },
          (key, content) => Promise.resolve(parseMemoryDocument(key, content)),
        ),
      ).rejects.toMatchObject({ code: 'EBUSY' });
    } finally {
      editSpy2.mockRestore();
    }
    expect(editAttempts2).toBe(1);

    let settleAttempts2 = 0;
    const settleSpy2 = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation((oldPath, newPath): Promise<void> => {
        if (String(newPath) !== notePath2) return realRename(oldPath, newPath);
        settleAttempts2 += 1;
        if (settleAttempts2 === 1) return Promise.reject(errno('EBUSY'));
        return realRename(oldPath, newPath);
      });
    try {
      await settleMemoryLocalChanges(scopeDir, new Date(createdMs + 12_000));
    } finally {
      settleSpy2.mockRestore();
    }
    expect(settleAttempts2).toBe(2);
    expect(await readFile(notePath2, 'utf8')).toContain('Settled synced edit.');

    // 3. External edit during outbox settlement's own retry backoff aborts without
    //    overwriting, drains `localDeletes`, and keeps `noteId3` in `localOnlyNoteIds`.
    const noteId3 = memoryNoteIdAt(createdMs + 20_000);
    const fileKey3 = `inbox/${memoryNoteFileName(createdMs + 20_000, 'synced-note-3', noteId3)}`;
    const notePath3 = join(scopeDir, fileKey3);
    const original3 = withMemoryNoteId(
      '# Synced note 3\n\nInitial body.\n',
      noteId3,
    );
    const externalSave3 = withMemoryNoteId(
      '# Synced note 3\n\nExternal edit during settlement backoff.\n',
      noteId3,
    );
    await writeFile(notePath3, original3, 'utf8');

    const editSpy3 = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation((oldPath, newPath): Promise<void> => {
        if (String(newPath) !== notePath3) return realRename(oldPath, newPath);
        return Promise.reject(errno('EBUSY'));
      });
    try {
      await expect(
        updateLocalMemoryFile(
          {
            dir: scopeDir,
            accountId: binding.accountId,
            replicaHooks: hooks,
          },
          {
            fileKey: fileKey3,
            revision: sha256(original3),
            title: 'Synced note 3',
            body: 'Queued edit before external save.',
          },
          (key, content) => Promise.resolve(parseMemoryDocument(key, content)),
        ),
      ).rejects.toMatchObject({ code: 'EBUSY' });
    } finally {
      editSpy3.mockRestore();
    }

    let settleAttempts3 = 0;
    const settleSpy3 = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(newPath) !== notePath3) return realRename(oldPath, newPath);
        settleAttempts3 += 1;
        await writeFile(notePath3, externalSave3, 'utf8');
        throw errno('EBUSY');
      });
    try {
      await settleMemoryLocalChanges(scopeDir, new Date(createdMs + 22_000));
    } finally {
      settleSpy3.mockRestore();
    }
    expect(settleAttempts3).toBe(1);
    expect(await readFile(notePath3, 'utf8')).toBe(externalSave3);
    const stateAfterSettleExternal = await readMemorySyncState(scopeDir);
    expect(stateAfterSettleExternal?.localOnlyNoteIds).toContain(noteId3);
    const outboxAfterSettleExternal = await readMemorySyncOutbox(
      scopeDir,
      binding,
    );
    expect(
      (outboxAfterSettleExternal?.localDeletes ?? []).some(
        (entry) => entry.noteId === noteId3,
      ),
    ).toBe(false);
  });

  it.each(['inbox', 'imported'] as const)(
    'aborts %s moveWithoutReplacing before retrying retirement when source is atomically replaced during backoff',
    async (folder) => {
      const sourceDir = join(scopeDir, folder);
      const consolidatedDir = join(sourceDir, '.consolidated');
      await mkdir(consolidatedDir, { recursive: true });
      const sourcePath = join(sourceDir, 'pending.md');
      const destinationPath = join(consolidatedDir, 'pending.md');
      const consumed = '# Pending input\n';
      const externalReplacement =
        '# Pending input\n\nNewer external wording.\n';
      await writeFile(sourcePath, consumed, 'utf8');

      const fsPromises =
        jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
      const realRename = fsPromises.rename;
      const realLink = fsPromises.link;
      let retireAttempts = 0;
      const renameSpy = jest
        .spyOn(fsPromises, 'rename')
        .mockImplementation(async (oldPath, newPath): Promise<void> => {
          if (String(oldPath).includes('.memory-retire-')) {
            throw errno('EACCES');
          }
          if (String(oldPath) !== sourcePath) {
            return realRename(oldPath, newPath);
          }
          retireAttempts += 1;
          if (retireAttempts === 1) {
            // Simulate an external editor atomically replacing `sourcePath` with a
            // brand-new inode during retry backoff.
            const externalTmp = join(sourceDir, '.external-editor.tmp');
            await writeFile(externalTmp, externalReplacement, 'utf8');
            await realRename(externalTmp, sourcePath);
            throw errno('EPERM');
          }
          return realRename(oldPath, newPath);
        });
      const linkSpy = jest
        .spyOn(fsPromises, 'link')
        .mockImplementation((existingPath, newPath): Promise<void> => {
          if (String(existingPath).includes('.memory-retire-')) {
            return Promise.reject(errno('EACCES'));
          }
          return realLink(existingPath, newPath);
        });

      try {
        await expect(
          moveWithoutReplacing(scopeDir, sourcePath, destinationPath, {
            expectedBytes: Buffer.from(consumed, 'utf8'),
          }),
        ).rejects.toMatchObject({ code: 'ECHANGED' });
        // Pre-attempt revalidation catches the replacement BEFORE attempt 2,
        // so the newer file is never renamed into `.memory-retire-*.tmp`.
        expect(retireAttempts).toBe(1);
        expect(await readFile(sourcePath, 'utf8')).toBe(externalReplacement);
        expect(await readdir(consolidatedDir)).toEqual([]);
        expect(
          (await readdir(sourceDir)).filter((name) =>
            name.startsWith('.memory-retire-'),
          ),
        ).toEqual([]);
      } finally {
        renameSpy.mockRestore();
        linkSpy.mockRestore();
      }
    },
  );

  it('reselects a free filename when a concurrent save takes a pulled note target during retry backoff', async () => {
    const binding = {
      accountId: '11111111-1111-4111-8111-111111111111',
      scopeId: '22222222-2222-4222-8222-222222222222',
      kind: 'user' as const,
      projectId: null,
    };
    const localDeviceId = '33333333-3333-4333-8333-333333333333';
    const remoteDeviceId = '44444444-4444-4444-8444-444444444444';
    const createdMs = Date.UTC(2026, 4, 1, 10, 0, 0);
    await writeMemorySyncState(
      scopeDir,
      initialMemorySyncState(binding, localDeviceId),
    );

    const noteId = memoryNoteIdAt(createdMs);
    const pulledFileKey = `inbox/${memoryNoteFileName(createdMs, 'pulled-note', noteId)}`;
    const targetPath = join(scopeDir, pulledFileKey);
    const concurrentSave = '# Concurrent local note\n\nDo not overwrite.\n';
    const pulledBody = '# Pulled note\n\nFrom another device.\n';
    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const realLink = fsPromises.link;
    const realRename = fsPromises.rename;

    let targetRenameAttempts = 0;
    const linkSpy = jest
      .spyOn(fsPromises, 'link')
      .mockImplementation((existingPath, newPath): Promise<void> => {
        if (String(newPath) === targetPath) {
          return Promise.reject(errno('EPERM'));
        }
        return realLink(existingPath, newPath);
      });
    const renameSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(newPath) !== targetPath) {
          return realRename(oldPath, newPath);
        }
        targetRenameAttempts += 1;
        if (targetRenameAttempts === 1) {
          await writeFile(targetPath, concurrentSave, 'utf8');
          throw errno('EPERM');
        }
        return realRename(oldPath, newPath);
      });

    try {
      const result = await applyMemoryReplicaSnapshot(
        scopeDir,
        {
          revision: 1,
          cursor: initialMemoryChangeCursor(binding.scopeId, 1),
          documents: [],
          pendingNotes: [
            {
              noteId,
              kind: 'inbox',
              fileKey: pulledFileKey,
              body: pulledBody,
              contentHash: sha256(pulledBody),
              createdAt: new Date(createdMs).toISOString(),
              modifiedAt: new Date(createdMs).toISOString(),
              device: { deviceId: remoteDeviceId, label: 'Remote Laptop' },
              source: null,
              origin: { projectId: null, organizationId: null },
              state: 'pending',
              receivedAt: new Date(createdMs + 1_000).toISOString(),
              consumedInRevision: null,
              closedAt: null,
            },
          ],
        },
        {
          deviceId: localDeviceId,
          deviceLabel: 'Local Desktop',
          blockedOriginOrganizationIds: new Set(),
          now: () => new Date(createdMs + 2_000),
        },
      );
      expect(result.notesWritten).toBe(1);
    } finally {
      linkSpy.mockRestore();
      renameSpy.mockRestore();
    }

    // Attempt 1 failed with EPERM and attempt 2 aborted on `assertAbsent` ->
    // `EEXIST`, preserving the concurrent save and publishing the pulled note
    // under a reselected suffixed filename.
    expect(targetRenameAttempts).toBe(1);
    expect(await readFile(targetPath, 'utf8')).toBe(concurrentSave);
    const inboxNames = (await readdir(join(scopeDir, 'inbox'))).sort();
    expect(inboxNames).toHaveLength(2);
    const alternateName = inboxNames.find(
      (name) => join(scopeDir, 'inbox', name) !== targetPath,
    );
    expect(alternateName).toBeDefined();
    expect(
      await readFile(join(scopeDir, 'inbox', alternateName ?? ''), 'utf8'),
    ).toContain('From another device.');
  });

  it('preserves a visible copy when unlinking a retired source fails with EPERM during moveWithoutReplacing', async () => {
    const inboxDir = join(scopeDir, 'inbox');
    const consolidatedDir = join(inboxDir, '.consolidated');
    await mkdir(consolidatedDir, { recursive: true });
    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const realUnlink = fsPromises.unlink;
    const realLink = fsPromises.link;
    const realRename = fsPromises.rename;

    // 1. Unlink of `.memory-retire-*.tmp` fails with EPERM -> source is restored and destination is rolled back.
    const source1 = join(inboxDir, 'retire-unlink-restore.md');
    const dest1 = join(consolidatedDir, 'retire-unlink-restore.md');
    await writeFile(source1, '# Note 1\n', 'utf8');
    const retiredSourcePrefix = join(inboxDir, '.memory-retire-');
    let failedFirstUnlink = false;
    const unlinkSpy1 = jest
      .spyOn(fsPromises, 'unlink')
      .mockImplementation((targetPath): Promise<void> => {
        if (
          !failedFirstUnlink &&
          String(targetPath).startsWith(retiredSourcePrefix)
        ) {
          failedFirstUnlink = true;
          return Promise.reject(errno('EPERM'));
        }
        return realUnlink(targetPath);
      });
    try {
      await expect(
        moveWithoutReplacing(scopeDir, source1, dest1),
      ).rejects.toMatchObject({ code: 'EPERM' });
      expect(await readFile(source1, 'utf8')).toBe('# Note 1\n');
      expect(await readdir(consolidatedDir)).toEqual([]);
      expect(
        (await readdir(inboxDir)).filter((name) =>
          name.startsWith('.memory-retire-'),
        ),
      ).toEqual([]);
    } finally {
      unlinkSpy1.mockRestore();
    }

    // 2. Unlink fails with EPERM and restoring via `link` fails with EACCES ->
    //    `restoreRetiredName` falls back to absent-rechecked retrying rename
    //    (recovering from a transient EBUSY) and restores the source cleanly.
    const source3 = join(inboxDir, 'retire-restore-fallback.md');
    const dest3 = join(consolidatedDir, 'retire-restore-fallback.md');
    await writeFile(source3, '# Note 3\n', 'utf8');
    let failedUnlink3 = false;
    let restoreRenameAttempts3 = 0;
    const unlinkSpy3 = jest
      .spyOn(fsPromises, 'unlink')
      .mockImplementation((targetPath): Promise<void> => {
        if (
          !failedUnlink3 &&
          String(targetPath).startsWith(retiredSourcePrefix)
        ) {
          failedUnlink3 = true;
          return Promise.reject(errno('EPERM'));
        }
        return realUnlink(targetPath);
      });
    const linkSpy3 = jest
      .spyOn(fsPromises, 'link')
      .mockImplementation((existingPath, newPath): Promise<void> => {
        if (
          String(existingPath).startsWith(retiredSourcePrefix) &&
          String(newPath) === source3
        ) {
          return Promise.reject(errno('EACCES'));
        }
        return realLink(existingPath, newPath);
      });
    const renameSpy3 = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation((oldPath, newPath): Promise<void> => {
        if (
          String(oldPath).startsWith(retiredSourcePrefix) &&
          String(newPath) === source3
        ) {
          restoreRenameAttempts3 += 1;
          if (restoreRenameAttempts3 === 1) {
            return Promise.reject(errno('EBUSY'));
          }
        }
        return realRename(oldPath, newPath);
      });
    try {
      await expect(
        moveWithoutReplacing(scopeDir, source3, dest3),
      ).rejects.toMatchObject({ code: 'EPERM' });
      expect(restoreRenameAttempts3).toBe(2);
      expect(await readFile(source3, 'utf8')).toBe('# Note 3\n');
      expect(
        (await readdir(consolidatedDir)).includes('retire-restore-fallback.md'),
      ).toBe(false);
      expect(
        (await readdir(inboxDir)).filter((name) =>
          name.startsWith('.memory-retire-'),
        ),
      ).toEqual([]);
    } finally {
      unlinkSpy3.mockRestore();
      linkSpy3.mockRestore();
      renameSpy3.mockRestore();
    }

    // 3. Both unlink and restoring the retired source fail -> destination stays visible instead of being deleted.
    const source2 = join(inboxDir, 'retire-unlink-keep-dest.md');
    const dest2 = join(consolidatedDir, 'retire-unlink-keep-dest.md');
    await writeFile(source2, '# Note 2\n', 'utf8');
    const unlinkSpy2 = jest
      .spyOn(fsPromises, 'unlink')
      .mockImplementation((targetPath): Promise<void> => {
        if (String(targetPath).includes('.memory-retire-')) {
          return Promise.reject(errno('EPERM'));
        }
        return realUnlink(targetPath);
      });
    const linkSpy2 = jest
      .spyOn(fsPromises, 'link')
      .mockImplementation((existingPath, newPath): Promise<void> => {
        if (String(existingPath).includes('.memory-retire-')) {
          return Promise.reject(errno('EPERM'));
        }
        return realLink(existingPath, newPath);
      });
    const renameSpy2 = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation((oldPath, newPath): Promise<void> => {
        if (String(oldPath).includes('.memory-retire-')) {
          return Promise.reject(errno('EPERM'));
        }
        return realRename(oldPath, newPath);
      });
    try {
      await expect(
        moveWithoutReplacing(scopeDir, source2, dest2),
      ).rejects.toMatchObject({ code: 'EPERM' });
      expect(await readFile(dest2, 'utf8')).toBe('# Note 2\n');
    } finally {
      unlinkSpy2.mockRestore();
      linkSpy2.mockRestore();
      renameSpy2.mockRestore();
    }

    // 4. Unlink of `.memory-retire-*.tmp` fails with EPERM while an external
    //    editor recreates `source` with unrelated content -> restoration hits
    //    EEXIST, `holds(source)` is false, so `destination` stays visible with
    //    the moved note and `source` preserves the newly recreated file.
    const source4 = join(inboxDir, 'retire-unlink-recreated-source.md');
    const dest4 = join(consolidatedDir, 'retire-unlink-recreated-source.md');
    const recreatedSource4 = '# Unrelated recreated source\n';
    await writeFile(source4, '# Note 4\n', 'utf8');
    let injectedRecreated4 = false;
    const unlinkSpy4 = jest
      .spyOn(fsPromises, 'unlink')
      .mockImplementation(async (targetPath): Promise<void> => {
        if (
          !injectedRecreated4 &&
          String(targetPath).startsWith(retiredSourcePrefix)
        ) {
          injectedRecreated4 = true;
          await writeFile(source4, recreatedSource4, 'utf8');
          throw errno('EPERM');
        }
        return realUnlink(targetPath);
      });
    try {
      await expect(
        moveWithoutReplacing(scopeDir, source4, dest4),
      ).rejects.toMatchObject({ code: 'EPERM' });
      expect(await readFile(source4, 'utf8')).toBe(recreatedSource4);
      expect(await readFile(dest4, 'utf8')).toBe('# Note 4\n');
    } finally {
      unlinkSpy4.mockRestore();
    }

    // 5. Unlink fails with EPERM and restoration succeeds, then destination
    //    cleanup fails transiently with EPERM while an external editor replaces
    //    `source` during cleanup backoff -> cleanup rechecks `holds(source)`
    //    before attempt 2 and aborts so neither copy is lost.
    const source5 = join(inboxDir, 'retire-cleanup-backoff-source-edit.md');
    const dest5 = join(
      consolidatedDir,
      'retire-cleanup-backoff-source-edit.md',
    );
    const externalSource5 = '# Replaced during cleanup backoff\n';
    await writeFile(source5, '# Note 5\n', 'utf8');
    let failedUnlink5 = false;
    let destCleanupAttempts5 = 0;
    const unlinkSpy5 = jest
      .spyOn(fsPromises, 'unlink')
      .mockImplementation((targetPath): Promise<void> => {
        if (
          !failedUnlink5 &&
          String(targetPath).startsWith(retiredSourcePrefix)
        ) {
          failedUnlink5 = true;
          return Promise.reject(errno('EPERM'));
        }
        return realUnlink(targetPath);
      });
    const renameSpy5 = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(oldPath) === dest5) {
          destCleanupAttempts5 += 1;
          if (destCleanupAttempts5 === 1) {
            const tmpExternal = join(inboxDir, '.external-cleanup.tmp');
            await writeFile(tmpExternal, externalSource5, 'utf8');
            await realRename(tmpExternal, source5);
            throw errno('EPERM');
          }
        }
        return realRename(oldPath, newPath);
      });
    try {
      await expect(
        moveWithoutReplacing(scopeDir, source5, dest5),
      ).rejects.toMatchObject({ code: 'EPERM' });
      expect(destCleanupAttempts5).toBe(1);
      expect(await readFile(source5, 'utf8')).toBe(externalSource5);
      expect(await readFile(dest5, 'utf8')).toBe('# Note 5\n');
    } finally {
      unlinkSpy5.mockRestore();
      renameSpy5.mockRestore();
    }
  });

  it('prevents stageImportedMemory from overwriting a destination created during retry backoff', async () => {
    const { stageImportedMemory, stagedFilenameForSource } =
      await import('@canopy/memory-store/import/staging');
    const sourcePath = '/external/project/CLAUDE.md';
    const originalName = 'CLAUDE.md';
    const content = '# Imported rules\n\nKeep tests deterministic.\n';
    const fileHash = sha256(content);
    const filename = stagedFilenameForSource(
      sourcePath,
      originalName,
      fileHash,
    );
    const targetPath = join(scopeDir, 'imported', filename);
    const concurrentExternal = '# Concurrent external file\n\nPreserve me.\n';

    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const realLink = fsPromises.link;
    const realRename = fsPromises.rename;
    let renameAttempts = 0;
    const linkSpy = jest
      .spyOn(fsPromises, 'link')
      .mockImplementation((existingPath, newPath): Promise<void> => {
        if (String(newPath) === targetPath) {
          return Promise.reject(errno('EPERM'));
        }
        return realLink(existingPath, newPath);
      });
    const renameSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(newPath) !== targetPath) return realRename(oldPath, newPath);
        renameAttempts += 1;
        if (renameAttempts === 1) {
          await writeFile(targetPath, concurrentExternal, 'utf8');
          throw errno('EBUSY');
        }
        return realRename(oldPath, newPath);
      });

    try {
      await expect(
        stageImportedMemory({
          scopeDir,
          sourcePath,
          originalName,
          fileHash,
          content,
          createOnly: true,
        }),
      ).rejects.toMatchObject({ code: 'EEXIST' });
    } finally {
      linkSpy.mockRestore();
      renameSpy.mockRestore();
    }
    expect(renameAttempts).toBe(1);
    expect(await readFile(targetPath, 'utf8')).toBe(concurrentExternal);

    // Non-createOnly staging still refuses to overwrite different bytes,
    // while identical bytes already on disk succeed idempotently.
    await expect(
      stageImportedMemory({
        scopeDir,
        sourcePath,
        originalName,
        fileHash,
        content,
      }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(targetPath, 'utf8')).toBe(concurrentExternal);

    await writeFile(targetPath, content, 'utf8');
    await expect(
      stageImportedMemory({
        scopeDir,
        sourcePath,
        originalName,
        fileHash,
        content,
      }),
    ).resolves.toBe(`imported/${filename}`);

    // Direct `restageImportSource` caller passes `createOnly: true`, so even an
    // identical-content file appearing after the initial stat() check is refused.
    const { restageImportSource } =
      await import('../main/memory/local/import-restage');
    const { replicaAwareLocalMemoryScopeDir } =
      await import('../main/memory/local/scope-resolver');
    const previousResolver = registeredCanopyDataRootResolver();
    registerCanopyDataRootResolver(() => dataRoot);
    const userScopeDir = replicaAwareLocalMemoryScopeDir({ scope: 'user' });
    await mkdir(userScopeDir, { recursive: true });
    const restageSource = join(dataRoot, 'AGENTS.md');
    const restageRaw = '# Codex user memory\n\nRestage create-only check.\n';
    await writeFile(restageSource, restageRaw, 'utf8');
    const restageHash = sha256(restageRaw);
    const restageFilename = stagedFilenameForSource(
      restageSource,
      'AGENTS.md',
      restageHash,
    );
    const restageTarget = join(userScopeDir, 'imported', restageFilename);
    let restageAttempts = 0;
    const restageLinkSpy = jest
      .spyOn(fsPromises, 'link')
      .mockImplementation((existingPath, newPath): Promise<void> => {
        if (String(newPath) === restageTarget) {
          return Promise.reject(errno('EPERM'));
        }
        return realLink(existingPath, newPath);
      });
    const restageRenameSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(newPath) !== restageTarget) {
          return realRename(oldPath, newPath);
        }
        restageAttempts += 1;
        if (restageAttempts === 1) {
          await writeFile(restageTarget, restageRaw, 'utf8');
          throw errno('EBUSY');
        }
        return realRename(oldPath, newPath);
      });
    try {
      await expect(
        restageImportSource({
          scopeDir: userScopeDir,
          target: { scope: 'user' },
          sourcePath: restageSource,
          previous: {
            sourceTool: 'codex',
            fileHash: restageHash,
            importedAt: '2026-05-01T00:00:00.000Z',
            stagedAs: `imported/${restageFilename}`,
            modified: '2026-05-01T00:00:00.000Z',
          },
        }),
      ).rejects.toThrow(`imported/${restageFilename} already exists`);
      expect(restageAttempts).toBe(1);
    } finally {
      restageLinkSpy.mockRestore();
      restageRenameSpy.mockRestore();
      registerCanopyDataRootResolver(previousResolver);
    }
  });

  it('recomputes MEMORY.md in saveChatHistoryProfile after an external edit aborts retry backoff', async () => {
    const { saveChatHistoryProfile } =
      await import('../main/memory/local/chat-history-profile');
    const indexPath = join(scopeDir, 'MEMORY.md');
    const initialIndex = '# Memory\n\n- Existing entry\n';
    const externalIndex =
      '# Memory\n\n- Existing entry\n- External editor entry\n';
    await writeFile(indexPath, initialIndex, 'utf8');

    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const realRename = fsPromises.rename;
    let indexRenameAttempts = 0;
    const renameSpy = jest
      .spyOn(fsPromises, 'rename')
      .mockImplementation(async (oldPath, newPath): Promise<void> => {
        if (String(newPath) !== indexPath) return realRename(oldPath, newPath);
        indexRenameAttempts += 1;
        if (indexRenameAttempts === 1) {
          await writeFile(indexPath, externalIndex, 'utf8');
          throw errno('EPERM');
        }
        return realRename(oldPath, newPath);
      });

    try {
      await saveChatHistoryProfile(scopeDir, {
        profile: {
          topic: '# User profile\n\n- Works on Canopy\n',
          indexLine:
            '- [User profile](topics/chat-history-profile.md) — Works on Canopy',
        },
        state: {
          version: 1,
          inputHash: sha256('titles'),
          refreshedAt: '2026-05-02T12:00:00.000Z',
          result: 'updated',
        },
      });
    } finally {
      renameSpy.mockRestore();
    }

    // Attempt 1 failed with EPERM and aborted on `unchanged` before retrying;
    // the second round re-read `externalIndex` and merged the profile line on top.
    expect(indexRenameAttempts).toBe(2);
    const finalIndex = await readFile(indexPath, 'utf8');
    expect(finalIndex).toContain('- External editor entry');
    expect(finalIndex).toContain('topics/chat-history-profile.md');
  });
});

import * as consolidationModule from '@canopy/memory-store/consolidation/index';
import * as snapshotRestoreModule from '@canopy/memory-store/snapshot-restore';
import { LocalMemorySnapshotNotFoundError } from '@canopy/memory-store/memory-snapshots';
import {
  failedBeforeWrite,
  wrapRestoreError,
} from '../../../core-daemon/src/memory-snapshot-restore-module';
import {
  acquireMemoryScopeLock,
  LocalMemoryScopeLockCancelledError,
  LocalMemoryScopeLockLostError,
  LocalMemoryScopeLockTimeoutError,
} from '@canopy/memory-store/scope-lock';
import type * as RunTracker from '../main/memory/local/consolidation-run-tracker';

describe('one snapshot restore implementation (CAN-9910 M2a)', () => {
  releaseIsolatedRegistriesAfterAll();
  it('the consolidation run and snapshot restore share the same snapshot and verified-write code', () => {
    // Two copies would give two LocalMemoryScopeChangedError classes, and an
    // instanceof in one would miss the other's error.
    expect(consolidationModule.LocalMemoryScopeChangedError).toBe(
      snapshotRestoreModule.LocalMemoryScopeChangedError,
    );
    expect(consolidationModule.runVerifiedLocalMemoryWrite).toBe(
      snapshotRestoreModule.runVerifiedLocalMemoryWrite,
    );
    expect(consolidationModule.readLocalMemoryState).toBe(
      snapshotRestoreModule.readLocalMemoryState,
    );
    expect(consolidationModule.saveLocalMemorySnapshot).toBe(
      snapshotRestoreModule.saveLocalMemorySnapshot,
    );
    expect(consolidationModule.writeLocalMemoryStateExactly).toBe(
      snapshotRestoreModule.writeLocalMemoryStateExactly,
    );
  });
});

describe('snapshot restore error mapping is typed (CAN-9910 M2a)', () => {
  releaseIsolatedRegistriesAfterAll();
  it('maps restore error codes, not messages', () => {
    expect(
      wrapRestoreError(
        new snapshotRestoreModule.LocalMemoryRestoreError('scope-changed'),
      ).payload,
    ).toMatchObject({ kind: 'conflict', code: 'core.memory.revisionConflict' });
    expect(
      wrapRestoreError(
        new snapshotRestoreModule.LocalMemoryRestoreError(
          'rollback-scope-changed',
        ),
      ).payload,
    ).toMatchObject({ kind: 'conflict', code: 'core.memory.revisionConflict' });
    // A restore that cannot verify its own backup is not a conflict a caller
    // resolves by listing again.
    expect(
      wrapRestoreError(
        new snapshotRestoreModule.LocalMemoryRestoreError(
          'snapshot-unverified',
        ),
      ).payload.kind,
    ).toBe('internal');
  });

  it('forgets a keyed restore only when the scope lock was never taken', () => {
    // Waiting for the lock writes nothing, so the same key may run again.
    expect(failedBeforeWrite(new LocalMemoryScopeLockTimeoutError())).toBe(
      true,
    );
    expect(failedBeforeWrite(new LocalMemoryScopeLockCancelledError())).toBe(
      true,
    );
    // A lost lock can follow a partial write, so it stays the key's outcome,
    // although both ask the caller to retry under the same key.
    expect(failedBeforeWrite(new LocalMemoryScopeLockLostError())).toBe(false);
    expect(
      wrapRestoreError(new LocalMemoryScopeLockLostError()).payload.retry.kind,
    ).toBe('same_idempotency_key');
    expect(
      failedBeforeWrite(
        new snapshotRestoreModule.LocalMemoryRestoreError('scope-changed'),
      ),
    ).toBe(false);
  });

  it('maps a missing snapshot by its type, whatever its message says', () => {
    const missing = new LocalMemorySnapshotNotFoundError();
    missing.message = 'Reworded copy.';
    expect(wrapRestoreError(missing).payload).toMatchObject({
      kind: 'not_found',
      code: 'core.memory.entry.notFound',
    });
    // The same words on a plain Error are not a missing snapshot.
    const lookalike = new Error(new LocalMemorySnapshotNotFoundError().message);
    expect(wrapRestoreError(lookalike).payload.kind).toBe('internal');
  });
});

// ---------------------------------------------------------------------------
// CAN-9910 M-Bot: device-local Bot Explorer writes require the live Labs
// gate and an active Bot. Admission is checked again before each commit.
// ---------------------------------------------------------------------------
import { createDaemonMemoryExplorerModuleForDaemon } from '../../../core-daemon/src/memory-explorer';
import { createDaemonMemoryConsolidationRunModule } from '../../../core-daemon/src/memory-consolidation-run';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type * as AtomicFile from '../main/lib/atomic-file';
import type * as DaemonBotsRoute from '../main/lib/daemon-bots-route';
import type * as PipelineOwnerSettlement from '../main/pipelines/daemon-pipeline-owner';
import type * as LocalMemoryIpcModule from '../main/ipc/local-memory';

const M_BOT_ID = 'bot_01j9x5m2k8p3q7r4s6t9v0w1x2' as const;
const M_BOT_NOW = '2026-12-12T00:00:00.000Z';

const M_BOT_PEER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main:memory-explorer',
  authorityId: 'local',
  interfaceKind: 'desktop',
  grants: [...CORE_MEMORY_EXPLORER_CALLER_GRANTS],
};

type BotAdmissionExplorerOptions = Parameters<
  typeof createDaemonMemoryExplorerModule
>[0] & {
  /**
   * Proposed seam (CAN-9910 M-Bot): the live Bots Labs gate, the same option
   * D/memory.ts takes. Absent, Bot writes stay refused.
   */
  readonly isBotsEnabled?: () => boolean | Promise<boolean>;
};

function explorerWithBotAdmission(
  options: BotAdmissionExplorerOptions,
): ReturnType<typeof createDaemonMemoryExplorerModule> {
  return createDaemonMemoryExplorerModule(options);
}

async function writeBotsRegistry(
  root: string,
  botDeletedAt: string | null,
): Promise<void> {
  const record = (
    botId: string,
    kind: 'default' | 'custom',
    deletedAt: string | null,
  ): Record<string, unknown> => ({
    botId,
    kind,
    name: kind === 'default' ? 'Orchestrator' : 'Ops Bot',
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: kind === 'default',
    primaryChatId: null,
    primaryRevision: 0,
    revision: deletedAt === null ? 1 : 2,
    createdAt: M_BOT_NOW,
    updatedAt: M_BOT_NOW,
    deletedAt,
  });
  await writeFile(
    join(root, 'bots.json'),
    JSON.stringify({
      version: 1,
      bots: [
        record('app_advisor', 'default', null),
        record(M_BOT_ID, 'custom', botDeletedAt),
      ],
    }),
    'utf8',
  );
}

/**
 * Admits Bots for the daemon's live Bot memory admission (CAN-9910 M-Bot):
 * Bots Labs on (`labs-experiments/bots-effective.json`) and `bots.json`
 * listing the default Bot plus `customBotIds` as active.
 */
async function admitBots(
  root: string,
  customBotIds: readonly string[],
): Promise<void> {
  await mkdir(join(root, 'labs-experiments'), { recursive: true });
  await writeFile(
    join(root, 'labs-experiments', 'bots-effective.json'),
    JSON.stringify({ version: 1, enabled: true }),
    'utf8',
  );
  if (customBotIds.length === 0) return;
  const record = (botId: string, kind: 'default' | 'custom'): object => ({
    botId,
    kind,
    name: kind === 'default' ? 'Orchestrator' : botId,
    description: null,
    glyph: { kind: 'default' },
    pins: [],
    showInSidebar: true,
    pinnedToTop: kind === 'default',
    primaryChatId: null,
    primaryRevision: 0,
    revision: 1,
    createdAt: M_BOT_NOW,
    updatedAt: M_BOT_NOW,
    deletedAt: null,
  });
  await writeFile(
    join(root, 'bots.json'),
    JSON.stringify({
      version: 1,
      bots: [
        record('app_advisor', 'default'),
        ...customBotIds.map((id) => record(id, 'custom')),
      ],
    }),
    'utf8',
  );
}

async function seedBotMemory(root: string): Promise<string> {
  const dir = join(root, 'bots', M_BOT_ID, 'memory');
  await mkdir(join(dir, 'topics'), { recursive: true });
  await mkdir(join(dir, 'inbox'), { recursive: true });
  await writeFile(join(dir, 'MEMORY.md'), '# Memory\n');
  await writeFile(join(dir, 'topics', 'a-topic.md'), '# A Topic\n\nDetail.\n');
  await writeFile(join(dir, 'inbox', 'a-note.md'), '- Item one\n- Item two\n');
  return dir;
}

async function botTreeSnapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of ['MEMORY.md', 'topics/a-topic.md', 'inbox/a-note.md']) {
    out[name] = await readFile(join(dir, name), 'utf8').catch(
      () => '<missing>',
    );
  }
  return out;
}

async function pathExists(path: string): Promise<boolean> {
  return readdir(path).then(
    () => true,
    () => false,
  );
}

/** 'pending' when `promise` has not settled within `ms`. */
async function settledWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<'settled' | 'pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => 'settled' as const,
        () => 'settled' as const,
      ),
      new Promise<'pending'>((resolveWait) => {
        timer = setTimeout(() => resolveWait('pending'), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

posix(
  'device-local Bot memory admission on the daemon Explorer (CAN-9910 M-Bot)',
  () => {
    releaseIsolatedRegistriesAfterAll();
    let dataRoot: string;
    let botsOn: boolean;
    let liveGate: () => boolean | Promise<boolean>;
    let runtime: ReturnType<typeof createRuntimeProfileGraph>;
    afterAll(() => {
      liveGate = RELEASED;
      runtime = RELEASED;
    });

    beforeEach(async () => {
      dataRoot = await realpath(await mkdtemp(join(tmpdir(), 'can9910-mbot-')));
      botsOn = true;
      liveGate = (): boolean => botsOn;
      runtime = createRuntimeProfileGraph({
        profile: 'core',
        identity: { runtimeId: 'test', hostId: 'test', authorityId: 'local' },
        modules: [
          explorerWithBotAdmission({
            dataRoot,
            isBotsEnabled: () => liveGate(),
          }),
        ],
        phaseDeadlineMs: 5_000,
        shutdownTimeoutMs: 3_000,
      });
      await runtime.start();
    });

    afterEach(async () => {
      await runtime.shutdown('test');
      await rm(dataRoot, { recursive: true, force: true });
    });

    it.each(['document.write', 'item.update', 'item.delete'] as const)(
      'withholds the Bot %s reply after revocation but keeps the committed edit',
      async (operation) => {
        const dir = await seedBotMemory(dataRoot);
        await writeBotsRegistry(dataRoot, null);
        const fileKey = 'topics/a-topic.md';
        const path = join(dir, fileKey);
        const original = '- Item one\n- Item two\n';
        await writeFile(path, original);
        const item = parseMemoryDocument(fileKey, original).items.find(
          (entry) => entry.kind === 'list-item',
        );
        if (!item) throw new Error('No list item in the Bot fixture');
        const metadata = { idempotencyKey: 'mbot-revoked-' + operation };
        const params = {
          target: { scope: 'bot', botId: M_BOT_ID } as const,
          fileKey,
          revision: sha256(original),
          _meta: metadata,
        };
        const context = { caller: M_BOT_PEER, metadata };
        // Revoke only once the real replacement is visible on disk.
        liveGate = async (): Promise<boolean> =>
          (await readFile(path, 'utf8')) === original;
        const reply =
          operation === 'document.write'
            ? runtime.dispatcher.instruction(
                'core.memory.document.write',
                { ...params, body: 'New document.' },
                context,
              )
            : runtime.dispatcher.instruction(
                `core.memory.${operation}`,
                {
                  ...params,
                  itemId: item.id,
                  ...(operation === 'item.update' ? { text: '- Updated' } : {}),
                },
                context,
              );
        await expect(reply).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
        });
        const committed = await readFile(path, 'utf8');
        expect(committed).toBe(
          {
            'document.write': 'New document.\n',
            'item.update': '- Updated\n- Item two\n',
            'item.delete': '\n- Item two\n',
          }[operation],
        );
      },
    );

    it.each(['list', 'read'] as const)(
      'skips legacy Bot backfill when admission lapses while %s waits for the lock',
      async (action) => {
        const dir = await seedBotMemory(dataRoot);
        await writeBotsRegistry(dataRoot, null);
        const target = { scope: 'bot', botId: M_BOT_ID } as const;
        const before = await botTreeSnapshot(dir);
        const lock = await runWithMemoryDataDir(dataRoot, () =>
          acquireMemoryScopeLock(dir),
        );
        const reply =
          action === 'list'
            ? runtime.dispatcher.query(
                'core.memory.document.list',
                { target },
                { caller: M_BOT_PEER },
              )
            : runtime.dispatcher.query(
                'core.memory.document.read',
                { target, fileKey: 'inbox/a-note.md' },
                { caller: M_BOT_PEER },
              );
        try {
          expect(await settledWithin(reply, 400)).toBe('pending');
          botsOn = false;
        } finally {
          await runWithMemoryDataDir(dataRoot, () => lock.release());
        }
        await expect(reply).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
        });
        expect(await botTreeSnapshot(dir)).toEqual(before);
        expect(await readdir(dir)).not.toContain('manifest.json');
      },
    );

    it.each(['before unlink', 'before reply'])(
      'refuses a Bot document delete revoked %s',
      async (boundary) => {
        const dir = await seedBotMemory(dataRoot);
        await writeBotsRegistry(dataRoot, null);
        const fileKey = 'topics/a-topic.md';
        const target = { scope: 'bot', botId: M_BOT_ID } as const;
        await runtime.dispatcher.query(
          'core.memory.document.read',
          { target, fileKey },
          { caller: M_BOT_PEER },
        );
        const before = await botTreeSnapshot(dir);
        const manifest = join(dir, 'manifest.json');
        const original = await readFile(manifest, 'utf8');
        // Observe actual persistence, independent of how often the gate runs.
        liveGate = async (): Promise<boolean> =>
          boundary === 'before unlink'
            ? (await readFile(manifest, 'utf8')) === original
            : (await readdir(join(dir, 'topics'))).includes('a-topic.md');
        const metadata = { idempotencyKey: 'mbot-delete-revoked' };
        await expect(
          runtime.dispatcher.instruction(
            'core.memory.document.delete',
            {
              target,
              fileKey,
              revision: sha256(before[fileKey]),
              _meta: metadata,
            },
            { caller: M_BOT_PEER, metadata },
          ),
        ).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
        });
        expect(await readFile(manifest, 'utf8')).not.toBe(original);
        expect(await botTreeSnapshot(dir)).toEqual(
          boundary === 'before unlink'
            ? before
            : { ...before, [fileKey]: '<missing>' },
        );
      },
    );

    it('writes an admitted local Bot document on the daemon, in the Bot folder only', async () => {
      const botDir = await seedBotMemory(dataRoot);
      await writeBotsRegistry(dataRoot, null);
      const result = await runtime.dispatcher.instruction(
        'core.memory.document.write',
        {
          target: { scope: 'bot', botId: M_BOT_ID },
          fileKey: 'MEMORY.md',
          revision: sha256('# Memory\n'),
          title: 'Memory',
          body: 'Bot fact.',
          _meta: { idempotencyKey: 'mbot-write-1' },
        },
        { caller: M_BOT_PEER, metadata: { idempotencyKey: 'mbot-write-1' } },
      );
      const expected = '# Memory\n\nBot fact.\n';
      expect(result).toMatchObject({
        fileKey: 'MEMORY.md',
        revision: sha256(expected),
      });
      expect(await readFile(join(botDir, 'MEMORY.md'), 'utf8')).toBe(expected);
      // A Bot never falls through to the user target.
      expect(await pathExists(join(dataRoot, 'memory'))).toBe(false);
    });

    it.each([
      ['the registry deleted the Bot', 'deleted'],
      ['Bots Labs is off', 'labs-off'],
      ['the registry is unreadable', 'corrupt'],
    ] as const)(
      'keeps refusing a Bot write when %s, without writing or leaking a path',
      async (_name, refusal) => {
        const botDir = await seedBotMemory(dataRoot);
        await writeBotsRegistry(
          dataRoot,
          refusal === 'deleted' ? M_BOT_NOW : null,
        );
        if (refusal === 'labs-off') botsOn = false;
        if (refusal === 'corrupt')
          await writeFile(join(dataRoot, 'bots.json'), '{not json', 'utf8');
        const before = await botTreeSnapshot(botDir);
        const error: unknown = await runtime.dispatcher
          .instruction(
            'core.memory.document.write',
            {
              target: { scope: 'bot', botId: M_BOT_ID },
              fileKey: 'MEMORY.md',
              revision: sha256('# Memory\n'),
              title: 'Memory',
              body: 'Refused.',
              _meta: { idempotencyKey: `mbot-refused-${refusal}` },
            },
            {
              caller: M_BOT_PEER,
              metadata: { idempotencyKey: `mbot-refused-${refusal}` },
            },
          )
          .then(
            () => new Error('expected a refusal'),
            (caught: unknown) => caught,
          );
        expect(error).toBeInstanceOf(CanopyOperationError);
        expect(String((error as Error).message)).not.toContain(dataRoot);
        expect(await botTreeSnapshot(botDir)).toEqual(before);
      },
    );
  },
);

posix(
  'Bot memory admission through the local-memory IPC and the proven peer (CAN-9910 M-Bot)',
  () => {
    releaseIsolatedRegistriesAfterAll();
    type IpcHandler = (event: unknown, value: unknown) => Promise<unknown>;
    const handlers = new Map<string, IpcHandler>();
    const mainList = jest.fn();
    const mainRead = jest.fn();
    type SyncGate = typeof DaemonBotsRoute.syncEffectiveBotsGateForDaemon;
    let realSyncGate: SyncGate;
    let isCurrent: (generation: string) => boolean;
    // The generations the daemon's run module confirmed (Review Run 1 (3)).
    const gateChecks: string[] = [];
    const runRevisions = new Map([
      ['core.memory.consolidation.run', 2],
      ['core.memory.consolidation.rebuild', 2],
    ]);
    async function acknowledgedGeneration(): Promise<string> {
      const generation = await realSyncGate();
      if (!generation) throw new Error('Missing gate acknowledgement');
      return generation;
    }
    const syncGate = jest.fn<ReturnType<SyncGate>, []>();
    const duringRegistry = jest.fn<Promise<void>, []>();
    const beforeMirror = jest.fn<Promise<void>, []>();
    const duringConfirmation = jest.fn<Promise<void>, []>();
    let labsOn = true;
    type Snapshot = {
      ready: boolean;
      experiments: { id: string; enabled: boolean }[];
    };
    const listeners = new Set<(snapshot: Snapshot) => void>();
    function publish(enabled: boolean): void {
      labsOn = enabled;
      for (const listener of listeners)
        listener({ ready: true, experiments: [{ id: 'bots', enabled }] });
    }
    const registerOwner = jest.fn<
      void,
      Parameters<
        typeof PipelineOwnerSettlement.setDaemonPipelineOwnerScopeHandler
      >
    >();
    const readUsage = jest.fn();
    let listInMain: () => Promise<unknown>;
    const mainWrites = {
      writeDocument: jest.fn(() =>
        Promise.resolve({ fileKey: 'MEMORY.md', revision: 'main-write' }),
      ),
      mutateItem: jest.fn(() =>
        Promise.resolve({ fileKey: 'inbox/a-note.md', revision: 'main-write' }),
      ),
      deleteDocument: jest.fn(() => Promise.resolve()),
    };
    // Main's in-process consolidation, which a Bot must never reach (PR2).
    const mainConsolidation = {
      consolidateNow: jest.fn(() => Promise.resolve({ recorded: false })),
      rebuild: jest.fn(() => Promise.resolve({ status: 'completed' })),
    };
    const mockBroadcast = jest.fn();
    let mainPolicyAdmits = true;
    let registerLocalMemoryHandlers: typeof LocalMemoryIpcModule.registerLocalMemoryHandlers;

    let dataRoot: string;
    let botDir: string;
    let botsOn: boolean;
    let runtime: ReturnType<typeof createRuntimeProfileGraph>;
    let close: () => void;
    const peerInstruction = jest.fn<
      Promise<unknown>,
      [string, Record<string, unknown>]
    >();
    const peerQuery = jest.fn<
      Promise<unknown>,
      [string, Record<string, unknown>]
    >();

    const MOCKED = [
      'electron',
      '../main/ipc/register',
      '../main/memory/local/memory-store',
      '../main/memory/local/policy',
      '../main/memory/local/usage',
      '../main/lib/daemon-bots-route',
      '../main/lib/paths',
      '../main/lib/atomic-file',
      '../main/pipelines/daemon-pipeline-owner',
      '../main/memory/local/change-events',
      '../main/remote-control/host/bridge-window',
      '../main/services/labs-experiments-runtime',
      '../main/bots/gate',
      '../main/canopy-runtime/desktop-runtime',
    ] as const;

    beforeAll(async () => {
      // The shared mock registry may already hold earlier suites' modules;
      // drop it so these doMock factories apply (see the tools block above).
      jest.resetModules();
      await jest.isolateModulesAsync(async () => {
        jest.doMock('electron', () => ({
          BrowserWindow: { fromWebContents: jest.fn(() => null) },
        }));
        jest.doMock('../main/ipc/register', () => ({
          registerIpcHandler: (channel: string, handler: IpcHandler): void => {
            handlers.set(channel, handler);
          },
        }));
        // Use the same admission context as the isolated IPC route for the
        // real legacy note and manifest writes in the fallback case.
        const paths = await import('@canopy/memory-store/bot-memory-paths');
        const explorer = await import('@canopy/memory-store/explorer');
        listInMain = (): Promise<unknown> =>
          paths.runWithMemoryDataDir(dataRoot, () =>
            explorer.listLocalMemoryFiles(botDir),
          );
        jest.doMock('../main/lib/paths', () => ({
          ...jest.requireActual<object>('../main/lib/paths'),
          getDataDir: (): string => dataRoot,
        }));
        jest.doMock('../main/lib/atomic-file', () => {
          const actual = jest.requireActual<typeof AtomicFile>(
            '../main/lib/atomic-file',
          );
          return {
            ...actual,
            writeFileAtomically: async (
              ...args: Parameters<typeof actual.writeFileAtomically>
            ): Promise<void> => {
              await beforeMirror();
              return actual.writeFileAtomically(...args);
            },
          };
        });
        jest.doMock('../main/pipelines/daemon-pipeline-owner', () => ({
          ensureDaemonPipelineOwnerSettlement: (): Promise<void> =>
            Promise.resolve(),
          setDaemonPipelineOwnerScopeHandler: registerOwner,
          onDaemonPipelineOwnerClosed: (): jest.Mock => jest.fn(),
        }));
        jest.doMock('../main/lib/daemon-bots-route', () => {
          const route = jest.requireActual<typeof DaemonBotsRoute>(
            '../main/lib/daemon-bots-route',
          );
          realSyncGate = route.syncEffectiveBotsGateForDaemon;
          isCurrent = route.isCurrentBotsGateGeneration;
          return { ...route, syncEffectiveBotsGateForDaemon: syncGate };
        });
        jest.doMock('../main/memory/local/usage', () => ({
          ...jest.requireActual<object>('../main/memory/local/usage'),
          readUsage,
        }));
        jest.doMock('../main/memory/local/memory-store', () => ({
          localMemoryStore: {
            resolve: (): { dir: string; location: 'device-local' } => ({
              dir: botDir,
              location: 'device-local',
            }),
            listDocuments: mainList,
            readDocument: mainRead,
            writeDocument: mainWrites.writeDocument,
            mutateItem: mainWrites.mutateItem,
            deleteDocument: mainWrites.deleteDocument,
            ...mainConsolidation,
            consolidationStatus: (): Promise<object> => Promise.resolve({}),
          },
        }));
        jest.doMock('../main/memory/local/policy', () => ({
          ...jest.requireActual<object>('../main/memory/local/policy'),
          isBotMemoryAdmitted: (id: string): Promise<boolean> =>
            Promise.resolve(mainPolicyAdmits && id === M_BOT_ID),
          assertBotMemoryAdmitted: async (id: string): Promise<void> => {
            await duringRegistry();
            if (!mainPolicyAdmits || !labsOn || id !== M_BOT_ID)
              throw new Error('Choose a memory workspace.');
          },
          resolveLocalMemoryPolicy: (): Promise<{
            kind: string;
            botId?: string;
          }> =>
            Promise.resolve(
              mainPolicyAdmits
                ? { kind: 'bot', botId: M_BOT_ID }
                : { kind: 'blocked' },
            ),
        }));
        jest.doMock('../main/memory/local/change-events', () => ({
          broadcastLocalMemoryChanged: mockBroadcast,
          dropBotLocalMemoryWatches: jest.fn(),
          unwatchLocalMemoryScope: jest.fn(),
          watchBotLocalMemoryScope: jest.fn(),
          watchLocalMemoryScope: jest.fn(),
        }));
        jest.doMock('../main/remote-control/host/bridge-window', () => ({
          resolveRemoteBridgeSender: (): null => null,
        }));
        jest.doMock('../main/services/labs-experiments-runtime', () => ({
          getLabsExperimentsService: (): {
            onSnapshotChanged(
              listener: (snapshot: Snapshot) => void,
            ): () => void;
          } => ({
            onSnapshotChanged: (
              listener: (snapshot: Snapshot) => void,
            ): (() => void) => {
              listeners.add(listener);
              return (): void => {
                listeners.delete(listener);
              };
            },
          }),
        }));
        jest.doMock('../main/bots/gate', () => ({
          isBotsExperimentEnabled: (): boolean => labsOn,
        }));
        jest.doMock('../main/canopy-runtime/desktop-runtime', () => ({
          getActiveDesktopRuntimeIfAccepting: (): null => null,
        }));
        // Earlier suites doMock the daemon access and health modules with
        // their own fakes; route this suite's session to the proven peer.
        jest.doMock('../main/canopy-runtime/electron-daemon-access', () => ({
          getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
            Promise.resolve({ authorityId: 'local' }),
          getElectronDaemonConnections: (): { get: typeof mockGet } => ({
            get: mockGet,
          }),
          onElectronDaemonConnectionsDisposed: (): (() => void) => () =>
            undefined,
        }));
        jest.doMock('../main/canopy-runtime/electron-daemon-health', () => ({
          getElectronDaemonHealth: (): {
            onStatusChanged: () => () => void;
            isLatched: () => boolean;
            setConsumerEnabled: () => void;
            noteFallback: () => void;
          } => ({
            onStatusChanged: () => jest.fn(),
            isLatched: (): boolean => false,
            setConsumerEnabled: (): void => undefined,
            noteFallback: (): void => undefined,
          }),
        }));
        ({ registerLocalMemoryHandlers } =
          await import('../main/ipc/local-memory'));
      });
    });

    afterAll(() => {
      for (const path of MOCKED) jest.dontMock(path);
      jest.resetModules();
      realSyncGate = RELEASED;
      isCurrent = RELEASED;
      listInMain = RELEASED;
      registerLocalMemoryHandlers = RELEASED;
      runtime = RELEASED;
      close = RELEASED;
    });

    beforeEach(async () => {
      mockOs = 'linux';
      handlers.clear();
      mainList.mockReset().mockResolvedValue([]);
      mainRead.mockReset().mockResolvedValue({ revision: 'main-read' });
      syncGate.mockReset().mockImplementation(realSyncGate);
      duringRegistry.mockReset().mockResolvedValue(undefined);
      beforeMirror.mockReset().mockResolvedValue(undefined);
      duringConfirmation.mockReset().mockResolvedValue(undefined);
      labsOn = true;
      readUsage.mockReset().mockResolvedValue(null);
      mainWrites.writeDocument.mockClear();
      mainWrites.mutateItem.mockClear();
      mainWrites.deleteDocument.mockClear();
      mockBroadcast.mockClear();
      mainPolicyAdmits = true;
      botsOn = true;
      dataRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'can9910-mbot-ipc-')),
      );
      botDir = await seedBotMemory(dataRoot);
      await writeBotsRegistry(dataRoot, null);
      runtime = createRuntimeProfileGraph({
        profile: 'core',
        identity: { runtimeId: 'test', hostId: 'test', authorityId: 'local' },
        modules: [
          explorerWithBotAdmission({
            dataRoot,
            isBotsEnabled: () => botsOn,
            checkBotGateGeneration: async (generation) => {
              await duringConfirmation();
              return isCurrent(generation);
            },
          }),
          // No owner here: a Bot run is skipped on the daemon (PR2). Its
          // commits confirm main's Labs generation, as Explorer writes do.
          createDaemonMemoryConsolidationRunModule({
            dataRoot,
            isBotsEnabled: () => botsOn,
            checkBotGateGeneration: (generation: string) => {
              gateChecks.push(generation);
              return Promise.resolve(isCurrent(generation));
            },
          }),
        ],
        phaseDeadlineMs: 5_000,
        shutdownTimeoutMs: 3_000,
      });
      await runtime.start();
      // Main's daemon session is the proven peer: every call it sends reaches
      // the real daemon Explorer handler as the spawned desktop's caller.
      peerInstruction.mockReset();
      peerInstruction.mockImplementation((name, params) => {
        const key = (params._meta as { idempotencyKey: string }).idempotencyKey;
        return runtime.dispatcher.instruction(name as never, params, {
          caller: M_BOT_PEER,
          metadata: { idempotencyKey: key },
        });
      });
      peerQuery.mockReset();
      peerQuery.mockImplementation((name, params) =>
        runtime.dispatcher.query(name as never, params, {
          caller: M_BOT_PEER,
        }),
      );
      mockGet.mockReset();
      mockGet.mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: {
            has: (): boolean => true,
            schemaRevisions: runRevisions,
          },
          instruction: peerInstruction,
          query: peerQuery,
        },
      });
      gateChecks.length = 0;
      close = registerLocalMemoryHandlers(() => true);
    });

    afterEach(async () => {
      close();
      mockGet.mockReset();
      await runtime.shutdown('test');
      await rm(dataRoot, { recursive: true, force: true });
    });

    function localWindowEvent(): unknown {
      const mainFrame = {
        url: 'app://canopy/index.html',
        detached: false,
        isDestroyed: (): boolean => false,
      };
      return {
        sender: {
          id: 7,
          mainFrame,
          getURL: (): string => mainFrame.url,
          isDestroyed: (): boolean => false,
          once: jest.fn(),
          removeListener: jest.fn(),
        },
        senderFrame: mainFrame,
      };
    }

    function handler(channel: string): IpcHandler {
      const found = handlers.get(channel);
      if (!found) throw new Error(`Missing ${channel} handler`);
      return found;
    }

    function expectNoMainWrite(): void {
      expect(mainWrites.writeDocument).not.toHaveBeenCalled();
      expect(mainWrites.mutateItem).not.toHaveBeenCalled();
      expect(mainWrites.deleteDocument).not.toHaveBeenCalled();
    }

    const listBot = (): Promise<unknown> =>
      handler(IPC_CHANNELS.localMemoryList)(localWindowEvent(), {
        scope: 'bot',
        botId: M_BOT_ID,
      });

    // CAN-9910 PR1: the daemon answers each file's usage (revision 2), so
    // main reads no usage file; it still rechecks the Bot after the daemon's
    // reply, so a revocation while the list is in flight withholds it.
    it('withholds Bot summaries revoked while the daemon lists them', async () => {
      let resume!: () => void;
      const pending = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const listing = new Promise<void>((started) => {
        peerQuery.mockImplementationOnce(async (name, params) => {
          started();
          const answer = await runtime.dispatcher.query(name as never, params, {
            caller: M_BOT_PEER,
          });
          await pending;
          return answer;
        });
      });
      const reply = listBot();
      await Promise.race([listing, reply]);
      expect(peerQuery).toHaveBeenCalledTimes(1);
      mainPolicyAdmits = false;
      resume();
      await expect(reply).rejects.toThrow('Choose a memory workspace.');
      expect(mainList).not.toHaveBeenCalled();
      expect(readUsage).not.toHaveBeenCalled();
    });

    it.each(['list', 'read'])(
      'never replays a lost Bot %s reply in Electron',
      async (operation) => {
        const session = new AbortController();
        const lost = new Error('lost Bot query reply');
        const query = jest.fn(() => {
          session.abort();
          return Promise.reject(lost);
        });
        mockGet.mockResolvedValueOnce({
          client: {
            signal: session.signal,
            manifest: { has: () => true },
            query,
          },
        });
        const reply =
          operation === 'list'
            ? listBot()
            : handler(IPC_CHANNELS.localMemoryRead)(localWindowEvent(), {
                scope: 'bot',
                botId: M_BOT_ID,
                fileKey: 'MEMORY.md',
              });
        await expect(reply).rejects.toBe(lost);
        expect(query).toHaveBeenCalledTimes(1);
        expect(mainList).not.toHaveBeenCalled();
        expect(mainRead).not.toHaveBeenCalled();
      },
    );

    it('guards legacy Bot backfill while a missing-operation fallback waits for the lock', async () => {
      mockGet.mockResolvedValueOnce({
        client: {
          signal: new AbortController().signal,
          manifest: { has: () => false },
          query: peerQuery,
        },
      });
      mainList.mockImplementationOnce(listInMain);
      const before = await botTreeSnapshot(botDir);
      const lock = await runWithMemoryDataDir(dataRoot, () =>
        acquireMemoryScopeLock(botDir),
      );
      const reply = listBot();
      try {
        expect(await settledWithin(reply, 400)).toBe('pending');
        expect(mainList).toHaveBeenCalledTimes(1);
        mainPolicyAdmits = false;
      } finally {
        await runWithMemoryDataDir(dataRoot, () => lock.release());
      }
      const result = await reply.catch((error: unknown) => error);
      expect(peerQuery).not.toHaveBeenCalled();
      expect(await botTreeSnapshot(botDir)).toEqual(before);
      expect(await readdir(botDir)).not.toContain('manifest.json');
      expect(result).toBeInstanceOf(Error);
    });

    it.each(['enabled', 'revoked', 'failed'])(
      'waits for the pending Bot gate update before dispatch (%s)',
      async (outcome) => {
        let finish!: (synced: boolean) => void;
        const pending = new Promise<boolean>((resolve) => {
          finish = resolve;
        });
        const syncing = new Promise<void>((started) => {
          syncGate.mockImplementationOnce(async () => {
            started();
            return (await pending) ? realSyncGate() : false;
          });
        });
        const reply = listBot();
        await Promise.race([syncing, reply]);
        expect(peerQuery).not.toHaveBeenCalled();
        expect(syncGate).toHaveBeenCalledTimes(1);
        mainPolicyAdmits = outcome !== 'revoked';
        finish(outcome !== 'failed');
        if (outcome === 'enabled') {
          await expect(reply).resolves.toContainEqual(
            expect.objectContaining({ fileKey: 'MEMORY.md' }),
          );
          expect(peerQuery).toHaveBeenCalledTimes(1);
        } else {
          await expect(reply).rejects.toThrow('Choose a memory workspace.');
          expect(peerQuery).not.toHaveBeenCalled();
        }
        expect(mainList).not.toHaveBeenCalled();
      },
    );

    it('refuses a superseded mirror while the Bot registry admission waits', async () => {
      const writing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      duringRegistry.mockImplementationOnce(async () => {
        beforeMirror.mockImplementationOnce(() => {
          writing.resolve();
          return release.promise;
        });
        publish(false);
        publish(true);
        await writing.promise;
      });
      try {
        await expect(listBot()).rejects.toThrow('Choose a memory workspace.');
        expect(duringRegistry).toHaveBeenCalledTimes(1);
        expect(peerQuery).not.toHaveBeenCalled();
        expect(mainList).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await realSyncGate();
      }
    });

    it.each(['read', 'edit'])(
      'withholds a Bot %s reply revoked on its way back from the daemon',
      async (operation) => {
        const edit = operation === 'edit';
        const peer = edit ? peerInstruction : peerQuery;
        const send = peer.getMockImplementation();
        if (!send) throw new Error('Missing peer');
        peer.mockImplementationOnce(async (...args) => {
          const result = await send(...args);
          mainPolicyAdmits = false;
          return result;
        });
        const reply = handler(
          edit
            ? IPC_CHANNELS.localMemoryUpdateFile
            : IPC_CHANNELS.localMemoryRead,
        )(localWindowEvent(), {
          scope: 'bot',
          botId: M_BOT_ID,
          fileKey: 'MEMORY.md',
          ...(edit
            ? {
                revision: sha256('# Memory\n'),
                body: 'Committed.',
                title: 'Memory',
              }
            : {}),
        });
        await expect(reply).rejects.toThrow('Choose a memory workspace.');
        expect(peer).toHaveBeenCalledTimes(1);
        expect(mainRead).not.toHaveBeenCalled();
        expectNoMainWrite();
        if (edit)
          expect(await readFile(join(botDir, 'MEMORY.md'), 'utf8')).toContain(
            'Committed.',
          );
      },
    );

    async function useOwnerChannel(): Promise<
      ReturnType<typeof createPipelineOwnerChannel>
    > {
      await runtime.shutdown('test');
      const owner = createPipelineOwnerChannel();
      runtime = createRuntimeProfileGraph({
        profile: 'core',
        identity: { runtimeId: 'test', hostId: 'test', authorityId: 'local' },
        modules: [
          createDaemonMemoryExplorerModuleForDaemon(
            dataRoot,
            undefined,
            undefined,
            owner,
          ),
        ],
        phaseDeadlineMs: 5_000,
        shutdownTimeoutMs: 3_000,
      });
      await runtime.start();
      return owner;
    }

    async function subscribeToAdmission(
      owner: ReturnType<typeof createPipelineOwnerChannel>,
      receive: (item: WorkerPipelineHostRequestsItem) => void,
    ): Promise<() => void> {
      let sequence = 0;
      const stop = await owner.handlers.streams['worker.pipeline.hostRequests'](
        { serves: [{ kind: 'owner.bots.memory.checkAdmission', revision: 1 }] },
        {
          requestId: 'owner',
          caller: M_BOT_PEER,
          signal: new AbortController().signal,
          metadata: {},
        },
        {
          emit(item) {
            receive(WorkerPipelineHostRequestsItemSchema.parse(item));
            return { daemonEpoch: 'test', sequence: ++sequence };
          },
          end: jest.fn(),
        },
      );
      if (!stop) throw new Error('Missing owner stream cleanup');
      return stop;
    }

    it('rejects a positive Bot admission inherited by a replacement subscription', async () => {
      const owner = await useOwnerChannel();
      await listInMain();
      const pending = Promise.withResolvers<string>();
      const first = await subscribeToAdmission(owner, (item) => {
        if (!('withdrawn' in item)) pending.resolve(item.requestId);
      });
      const reply = listBot();
      const id = await pending.promise;
      const replayed = jest.fn();
      const second = await subscribeToAdmission(owner, (item) => {
        if ('withdrawn' in item) return;
        replayed(item.requestId);
        owner.broker.respond(item.executionId, item.requestId, {
          status: 'owner',
          value: { kind: 'bots.memory.checkAdmission', admitted: true },
        });
      });
      try {
        expect(replayed).toHaveBeenCalledWith(id);
        await expect(reply).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable' },
        });
        await expect(listBot()).resolves.toContainEqual(
          expect.objectContaining({ fileKey: 'MEMORY.md' }),
        );
      } finally {
        first();
        second();
      }
    });

    it('denies a Bot admission resend and its held replay after reconnect', async () => {
      const owner = await useOwnerChannel();
      // Backfill first so the only admission in flight is the list reply.
      await listInMain();
      const answers: WorkerPipelineHostResult[] = [];
      const lost = Promise.withResolvers<void>();
      const getClient = jest.fn();
      for (const lose of [true, true, false]) {
        const connection = new AbortController();
        getClient.mockResolvedValueOnce({
          signal: connection.signal,
          openStream: async (
            _name: string,
            _params: unknown,
            sink: {
              onFrame(frame: {
                kind: 'item';
                item: WorkerPipelineHostRequestsItem;
              }): void;
            },
          ): Promise<{ close: () => void }> => {
            const close = await subscribeToAdmission(owner, (item) =>
              sink.onFrame({ kind: 'item', item }),
            );
            return { close };
          },
          instruction: (
            _name: string,
            params: {
              executionId: string;
              requestId: string;
              result: WorkerPipelineHostResult;
            },
          ): Promise<unknown> => {
            answers.push(params.result);
            if (lose) {
              connection.abort();
              if (answers.length === 2) lost.resolve();
              return Promise.reject(new Error('Connection lost'));
            }
            return Promise.resolve(
              owner.broker.respond(
                params.executionId,
                params.requestId,
                params.result,
              ),
            );
          },
        });
      }
      const ownerPath = '../main/canopy-runtime/electron-daemon-owner';
      const executionPath = '../main/pipelines/daemon-pipeline-execution';
      try {
        await jest.isolateModulesAsync(async () => {
          jest.doMock(ownerPath, () => ({
            getDaemonPipelineOwnerClient: getClient,
          }));
          jest.doMock(executionPath, () => ({
            hasOwnerBoundDaemonPipelineRuns: (): boolean => false,
          }));
          const settlement = jest.requireActual<typeof PipelineOwnerSettlement>(
            '../main/pipelines/daemon-pipeline-owner',
          );
          settlement.setDaemonPipelineOwnerScopeHandler(
            'core:bots',
            (request, signal) => {
              const bots = registerOwner.mock.calls.find(
                ([scope]) => scope === 'core:bots',
              )?.[1];
              if (!bots) throw new Error('Missing Bots owner');
              return bots(request, signal);
            },
          );
          try {
            await settlement.ensureDaemonPipelineOwnerSettlement();
            const reply = listBot();
            const refused = expect(reply).rejects.toMatchObject({
              payload: { kind: 'capability_unavailable' },
            });
            await lost.promise;
            await new Promise<void>((resolve) => setImmediate(resolve));
            await settlement.ensureDaemonPipelineOwnerSettlement();
            await refused;
            expect(answers).toEqual(
              [true, false, false].map((admitted) => ({
                status: 'owner',
                value: { kind: 'bots.memory.checkAdmission', admitted },
              })),
            );
          } finally {
            settlement.stopDaemonPipelineOwnerSettlement();
          }
        });
      } finally {
        jest.dontMock(ownerPath);
        jest.dontMock(executionPath);
      }
    });

    it('refuses a locked Bot edit while the disabled Labs mirror is still pending', async () => {
      const owner = await useOwnerChannel();
      const requests = jest.fn();
      const stop = await subscribeToAdmission(owner, (request) => {
        if ('withdrawn' in request) return;
        requests(request);
        const handler = registerOwner.mock.calls.find(
          ([scope]) => scope === request.executionId,
        )?.[1];
        if (!handler) throw new Error('Missing Bots owner');
        void handler(request, new AbortController().signal).then(({ result }) =>
          owner.broker.respond(
            request.executionId,
            request.requestId,
            WorkerPipelineHostResultSchema.parse(result),
          ),
        );
      });
      const before = await botTreeSnapshot(botDir);
      const lock = await runWithMemoryDataDir(dataRoot, () =>
        acquireMemoryScopeLock(botDir),
      );
      const release = Promise.withResolvers<void>();
      const writing = Promise.withResolvers<void>();
      const reply = handler(IPC_CHANNELS.localMemoryUpdateFile)(
        localWindowEvent(),
        {
          scope: 'bot',
          botId: M_BOT_ID,
          fileKey: 'MEMORY.md',
          revision: sha256('# Memory\n'),
          title: 'Memory',
          body: 'Revoked.',
        },
      );
      void reply.catch(() => undefined);
      try {
        try {
          expect(await settledWithin(reply, 400)).toBe('pending');
          expect(peerInstruction).toHaveBeenCalledTimes(1);
          beforeMirror.mockImplementationOnce(() => {
            writing.resolve();
            return release.promise;
          });
          publish(false);
          await writing.promise;
          const path = join(
            dataRoot,
            'labs-experiments',
            'bots-effective.json',
          );
          expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
            enabled: true,
          });
        } finally {
          await runWithMemoryDataDir(dataRoot, () => lock.release());
        }
        await expect(reply).rejects.toMatchObject({
          payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
        });
        expect(requests).toHaveBeenCalledWith(
          expect.objectContaining({
            executionId: 'core:bots',
            request: {
              action: 'owner.bots.memory.checkAdmission',
              generation: peerInstruction.mock.calls[0]?.[1].botGateGeneration,
            },
          }),
        );
        expect(await botTreeSnapshot(botDir)).toEqual(before);
        expectNoMainWrite();
        expect(mockBroadcast).not.toHaveBeenCalled();
      } finally {
        release.resolve();
        await realSyncGate();
      }
      publish(true);
      await expect(listBot()).resolves.toContainEqual(
        expect.objectContaining({ fileKey: 'MEMORY.md' }),
      );
      // A stale generation remains revoked after re-enablement.
      const stale = peerInstruction.mock.calls[0]?.[1].botGateGeneration;
      if (typeof stale !== 'string')
        throw new Error('Missing Bot gate generation');
      await expect(
        runtime.dispatcher.query(
          'core.memory.document.list',
          {
            target: { scope: 'bot', botId: M_BOT_ID },
            botGateGeneration: stale,
          },
          { caller: M_BOT_PEER },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      stop();
      await expect(listBot()).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
      expect(mainList).not.toHaveBeenCalled();
    });

    it('falls back for a missing Bot operation only before send, never for a delivered refusal', async () => {
      const edit = (): Promise<unknown> =>
        handler(IPC_CHANNELS.localMemoryUpdateFile)(localWindowEvent(), {
          scope: 'bot',
          botId: M_BOT_ID,
          fileKey: 'MEMORY.md',
          revision: sha256('# Memory\n'),
          body: 'Bot fact.',
        });
      // An attached desktop lacks peer proof. Its client would refuse locally.
      const refused = jest
        .fn()
        .mockRejectedValue(opError('capability_unavailable'));
      mockGet.mockResolvedValueOnce({
        client: {
          signal: new AbortController().signal,
          manifest: {
            has: (section: string, name: string): boolean =>
              section !== 'operations' || name !== 'core.memory.document.write',
          },
          instruction: refused,
        },
      });
      await expect(edit()).resolves.toMatchObject({ revision: 'main-write' });
      expect(refused).not.toHaveBeenCalled();
      expect(mainWrites.writeDocument).toHaveBeenCalledTimes(1);
      expect(mockBroadcast).toHaveBeenCalledTimes(1);

      // The proven peer advertises the same operation but refuses admission.
      botsOn = false;
      await expect(edit()).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
      });
      expect(peerInstruction).toHaveBeenCalledTimes(1);
      expect(mainWrites.writeDocument).toHaveBeenCalledTimes(1);
      expect(mockBroadcast).toHaveBeenCalledTimes(1);
    });

    // CAN-9910 PR2: a Bot consolidation and rebuild are the daemon's, and a
    // refusal it delivered is final: main never runs one in process.
    it('G10: sends a Bot consolidate and rebuild to the daemon and never reruns a delivered refusal in main (CAN-9910 PR2)', async () => {
      const bot = { scope: 'bot', botId: M_BOT_ID };
      const consolidate = (): Promise<unknown> =>
        handler(IPC_CHANNELS.localMemoryConsolidate)(localWindowEvent(), bot);
      const rebuild = (): Promise<unknown> =>
        handler(IPC_CHANNELS.localMemoryRebuild)(localWindowEvent(), bot);
      await expect(consolidate()).resolves.toMatchObject({
        lastResult: 'skipped',
        rebuilding: false,
      });
      await expect(rebuild()).resolves.toMatchObject({
        rebuild: { status: 'skipped' },
      });
      expect(
        peerInstruction.mock.calls.map(([name, params]) => [
          name,
          params.target,
        ]),
      ).toEqual([
        ['core.memory.consolidation.run', bot],
        ['core.memory.consolidation.rebuild', bot],
      ]);
      // G3: the daemon's Bots gate refuses; main does not run it instead.
      botsOn = false;
      await expect(consolidate()).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
      await expect(rebuild()).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
      expect(peerInstruction).toHaveBeenCalledTimes(4);
      expect(mainConsolidation.consolidateNow).not.toHaveBeenCalled();
      expect(mainConsolidation.rebuild).not.toHaveBeenCalled();
    });

    // Review Run 1 (3): a Bot run and rebuild carry the Labs generation main
    // acknowledged, which the daemon confirms before each commit; a daemon
    // that does not advertise the binding is sent nothing.
    it('G13: binds a Bot consolidate and rebuild to the acknowledged Labs generation, and sends none to a daemon without it (CAN-9910 PR2)', async () => {
      const bot = { scope: 'bot', botId: M_BOT_ID };
      const consolidate = (): Promise<unknown> =>
        handler(IPC_CHANNELS.localMemoryConsolidate)(localWindowEvent(), bot);
      const rebuild = (): Promise<unknown> =>
        handler(IPC_CHANNELS.localMemoryRebuild)(localWindowEvent(), bot);
      await consolidate();
      await rebuild();
      const sent = peerInstruction.mock.calls.map(
        ([, params]) =>
          (params as { botGateGeneration?: unknown }).botGateGeneration,
      );
      expect(sent).toHaveLength(2);
      for (const generation of sent) {
        expect(typeof generation).toBe('string');
        expect(isCurrent(generation as string)).toBe(true);
      }
      expect(gateChecks).toContain(sent[0]);
      runRevisions.clear();
      try {
        await expect(consolidate()).rejects.toThrow();
        await expect(rebuild()).rejects.toThrow();
      } finally {
        runRevisions.set('core.memory.consolidation.run', 2);
        runRevisions.set('core.memory.consolidation.rebuild', 2);
      }
      expect(peerInstruction).toHaveBeenCalledTimes(2);
      expect(mainConsolidation.consolidateNow).not.toHaveBeenCalled();
      expect(mainConsolidation.rebuild).not.toHaveBeenCalled();
    });

    it('sends an admitted local Bot file edit to the daemon once: one durable revision, no main write', async () => {
      const result = await handler(IPC_CHANNELS.localMemoryUpdateFile)(
        localWindowEvent(),
        {
          scope: 'bot',
          botId: M_BOT_ID,
          fileKey: 'MEMORY.md',
          revision: sha256('# Memory\n'),
          title: 'Memory',
          body: 'Bot fact.',
        },
      );
      const expected = '# Memory\n\nBot fact.\n';
      expectNoMainWrite();
      expect(peerInstruction).toHaveBeenCalledTimes(1);
      expect(peerInstruction).toHaveBeenCalledWith(
        'core.memory.document.write',
        expect.objectContaining({
          target: { scope: 'bot', botId: M_BOT_ID },
          fileKey: 'MEMORY.md',
        }),
      );
      expect(result).toMatchObject({ revision: sha256(expected) });
      expect(await readFile(join(botDir, 'MEMORY.md'), 'utf8')).toBe(expected);
      // The daemon serves the same single revision back.
      await expect(
        runtime.dispatcher.query(
          'core.memory.document.read',
          {
            target: { scope: 'bot', botId: M_BOT_ID },
            fileKey: 'MEMORY.md',
            botGateGeneration: await acknowledgedGeneration(),
          },
          { caller: M_BOT_PEER },
        ),
      ).resolves.toMatchObject({ revision: sha256(expected) });
      expect(await pathExists(join(dataRoot, 'memory'))).toBe(false);
      expect(mockBroadcast).toHaveBeenCalledTimes(1);
    });

    type Revocation =
      | 'bot-deleted'
      | 'deleted-during-confirmation'
      | 'labs-off'
      | 'folder-symlinked';
    type BotWrite = 'update-file' | 'delete-item' | 'delete-file';

    const races: Array<[BotWrite, Revocation]> = [];
    for (const write of ['update-file', 'delete-item', 'delete-file'] as const)
      for (const revocation of [
        'bot-deleted',
        'deleted-during-confirmation',
        'labs-off',
        'folder-symlinked',
      ] as const)
        races.push([write, revocation]);

    it.each(races)(
      '%s suspended at the scope lock, then %s: no write, no publication, no leaked path',
      async (write, revocation) => {
        // Read through the daemon first: the first scope-lock pass may add an
        // identity header to inbox notes, which changes their revision.
        const note = (await runtime.dispatcher.query(
          'core.memory.document.read',
          {
            target: { scope: 'bot', botId: M_BOT_ID },
            botGateGeneration: await acknowledgedGeneration(),
            fileKey: 'inbox/a-note.md',
          },
          { caller: M_BOT_PEER },
        )) as { revision: string; items: Array<{ id: string; kind: string }> };
        const item = note.items.find((entry) => entry.kind === 'list-item');
        if (!item) throw new Error('No list item in the Bot fixture');
        const before = await botTreeSnapshot(botDir);
        const outside = join(dataRoot, 'outside-memory');

        const requests: Record<BotWrite, [string, Record<string, unknown>]> = {
          'update-file': [
            IPC_CHANNELS.localMemoryUpdateFile,
            {
              fileKey: 'MEMORY.md',
              revision: sha256('# Memory\n'),
              title: 'Memory',
              body: 'Raced.',
            },
          ],
          'delete-item': [
            IPC_CHANNELS.localMemoryDeleteItem,
            {
              fileKey: 'inbox/a-note.md',
              itemId: item.id,
              revision: note.revision,
            },
          ],
          'delete-file': [
            IPC_CHANNELS.localMemoryDeleteFile,
            {
              fileKey: 'topics/a-topic.md',
              revision: sha256('# A Topic\n\nDetail.\n'),
            },
          ],
        };
        const [channel, fields] = requests[write];
        let registryBusy = false;

        const lock = await acquireMemoryScopeLock(botDir);
        let released = false;
        try {
          const call = handler(channel)(localWindowEvent(), {
            scope: 'bot',
            botId: M_BOT_ID,
            ...fields,
          });
          call.catch(() => undefined);
          // The admitted write must reach the daemon and wait at the lock.
          expect(await settledWithin(call, 400)).toBe('pending');

          if (revocation === 'deleted-during-confirmation') {
            // The final confirmation follows recordMemoryEdit. Deleting any
            // earlier would only exercise the next pre-commit registry read.
            const manifest = join(botDir, 'manifest.json');
            const original = await readFile(manifest, 'utf8');
            duringConfirmation.mockImplementation(async () => {
              if ((await readFile(manifest, 'utf8')) === original) return;
              // A real tombstone must wait. Also force a replacement past
              // that barrier to exercise the in-flight membership check.
              registryBusy = await withBotRegistryFileLock(
                join(dataRoot, 'bots.json'),
                () => Promise.resolve(false),
                { timeoutMs: 0 },
              ).catch(
                (error: unknown) =>
                  error instanceof Error &&
                  error.message === 'Timed out waiting for Bot file lock',
              );
              await writeBotsRegistry(dataRoot, M_BOT_NOW);
              mainPolicyAdmits = false;
            });
          } else if (revocation === 'bot-deleted') {
            await writeBotsRegistry(dataRoot, M_BOT_NOW);
            mainPolicyAdmits = false;
          } else if (revocation === 'labs-off') {
            botsOn = false;
            mainPolicyAdmits = false;
          } else {
            // Swap the Bot folder for a link to a folder outside Bot storage.
            await rename(botDir, outside);
            await symlink(outside, botDir);
          }
          await lock.release().catch(() => undefined);
          released = true;

          const error: unknown = await call.then(
            () => new Error('expected a refusal'),
            (caught: unknown) => caught,
          );
          if (revocation === 'deleted-during-confirmation')
            expect(mainPolicyAdmits).toBe(false);
          expect(error).toBeInstanceOf(Error);
          expect(String((error as Error).message)).not.toContain(dataRoot);
          expect(String((error as Error).message)).not.toContain(
            'expected a refusal',
          );
        } finally {
          if (!released) await lock.release().catch(() => undefined);
        }

        expectNoMainWrite();
        expect(mockBroadcast).not.toHaveBeenCalled();
        const after = await botTreeSnapshot(
          revocation === 'folder-symlinked' ? outside : botDir,
        );
        expect(after).toEqual(before);
        if (revocation === 'deleted-during-confirmation')
          expect(registryBusy).toBe(true);
        expect(await pathExists(join(dataRoot, 'memory'))).toBe(false);
      },
    );

    // A Windows junction swapped in for the Bot folder needs a win32 runner
    // (fs.symlink type 'junction'); this suite is POSIX-only.
    it.todo(
      'delete-item/delete-file/update-file suspended at the scope lock, then the Bot folder becomes a Windows junction: no write, no publication, no leaked path',
    );

    // Bot memory tools (core.memory.search, entry.get, entry.append on a Bot
    // turn) need L3 trusted turn provenance: a current local-person turn the
    // daemon can attest itself, never a client-supplied trust bit. Not
    // startable until L3 lands; see 'keeps a Bot turn search and read in
    // process' above for today's in-process behavior.
    it.todo(
      'routes a Bot turn core.memory.search to the daemon only for a trusted current local-person turn',
    );
    it.todo(
      'refuses a Bot turn core.memory.entry.get before disclosure when a pin is revoked during the read',
    );
    it.todo(
      'routes a Bot turn core.memory.entry.append once under live admission, refusing an untrusted turn origin',
    );
  },
);

// CAN-9913 PR 7.11j (Ruling 17:00 UK Dec 11, option (b)): core.memory.scopes.list
// is reached only by this computer's own windows (the renderer relay's Memory
// scope picker; agents are refused, remote windows never ask). A daemon outage
// now refuses with `unavailable` and never reads the Bot list in process.
describe('CAN-9913 PR 7.11j core.memory.scopes.list fails closed for this computer’s windows', () => {
  releaseIsolatedRegistriesAfterAll();
  const LEASE =
    'This operation requires a live client lease on this connection.';
  const windowContext = (): CanopyHandlerContext => ({
    requestId: 'req-scopes-list-711j',
    caller: {
      principalId: 'local-desktop-renderer:main',
      clientInstanceId: 'renderer-relay:711j',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['core.memory.read'],
    },
    signal: new AbortController().signal,
    metadata: {},
  });
  type Outage = {
    readonly latched?: boolean;
    readonly hostMissing?: boolean;
    readonly dialUnreachable?: boolean;
    readonly unadvertised?: boolean;
    readonly reply?: 'lease' | 'dropped';
  };

  async function runScopesList(outage: Outage): Promise<{
    readonly result: Promise<unknown>;
    readonly inProcessBots: jest.Mock;
    readonly query: jest.Mock;
    readonly dial: jest.Mock;
  }> {
    const inProcessBots = jest.fn(() => Promise.resolve(['bot-in-process']));
    const query = jest.fn();
    const dial = jest.fn();
    let result: Promise<unknown> = Promise.resolve();
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../main/bots/gate', () => ({
        isBotsExperimentEnabled: (): boolean => true,
      }));
      jest.doMock('../main/bots/visibility', () => ({
        readMemoryBotIds: inProcessBots,
        readBotPinnedProjectIds: jest.fn(() => Promise.resolve([])),
      }));
      jest.doMock('../main/lib/preferences-store', () => ({
        readPreferencesFile: (): Promise<{ localMemoryEnabled: boolean }> =>
          Promise.resolve({ localMemoryEnabled: true }),
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): {
          isLatched: () => boolean;
          setConsumerEnabled: jest.Mock;
          noteFallback: jest.Mock;
        } => ({
          isLatched: (): boolean => outage.latched === true,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        }),
      }));
      const { markUnreachable } =
        await import('../main/canopy-runtime/electron-daemon-connection');
      // The route checks errors against this registry's own client class.
      const { CanopyClientError: ClientError } =
        await import('@canopy/core-client');
      const sessionAbort = new AbortController();
      query.mockImplementation(() => {
        if (outage.reply === 'dropped') {
          sessionAbort.abort();
          return Promise.reject(
            new ClientError({
              kind: 'unavailable',
              message: 'transport closed',
              retry: { kind: 'same_request' },
            }),
          );
        }
        if (outage.reply === 'lease')
          return Promise.reject(
            new ClientError({
              kind: 'not_found',
              message: LEASE,
              retry: { kind: 'never' },
            }),
          );
        return Promise.resolve({ botIds: ['bot-daemon'] });
      });
      const dialRefused = new Error('dial refused');
      markUnreachable(dialRefused, 'start_failed');
      dial.mockImplementation(() =>
        outage.dialUnreachable === true
          ? Promise.reject(dialRefused)
          : Promise.resolve({
              client: {
                signal: sessionAbort.signal,
                manifest: { has: (): boolean => outage.unadvertised !== true },
                identity: { daemonEpoch: 'epoch-711j' },
                query,
              },
            }),
      );
      jest.doMock('../main/canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
          outage.hostMissing === true
            ? Promise.reject(new Error('no trusted daemon host'))
            : Promise.resolve({ authorityId: 'local' }),
        getElectronDaemonConnections: (): { get: jest.Mock } => ({
          get: dial,
        }),
        onElectronDaemonConnectionsDisposed: jest.fn(),
      }));
      const { createCoreMemoryAdapter } =
        await import('../main/canopy-runtime/core-memory-adapter');
      const handler =
        createCoreMemoryAdapter().queries?.['core.memory.scopes.list'];
      if (!handler) throw new Error('missing core.memory.scopes.list');
      result = Promise.resolve(handler({}, windowContext()));
      // Settle inside the isolated registry so lazy imports resolve here.
      await result.catch(() => undefined);
    });
    return { result, inProcessBots, query, dial };
  }

  beforeEach(() => {
    mockOs = 'linux';
    jest.resetModules();
  });
  afterAll(() => jest.resetModules());

  it('reads the Bot list from the daemon when it answers', async () => {
    const run = await runScopesList({});
    await expect(run.result).resolves.toEqual({ botIds: ['bot-daemon'] });
    expect(run.query).toHaveBeenCalledTimes(1);
    expect(run.inProcessBots).not.toHaveBeenCalled();
  });

  it.each<[string, Outage, boolean]>([
    ['a latched daemon', { latched: true }, false],
    ['no trusted daemon host', { hostMissing: true }, false],
    ['an unreachable daemon', { dialUnreachable: true }, true],
    ['a daemon that does not serve the read', { unadvertised: true }, true],
    ['a lapsed lease', { reply: 'lease' }, true],
    ['a session dropped under the read', { reply: 'dropped' }, true],
  ])(
    'refuses %s as unavailable with no in-process read',
    async (_name, outage, dialed) => {
      for (const os of ['darwin', 'linux', 'win32'] as const) {
        mockOs = os;
        const run = await runScopesList(outage);
        await expect(run.result).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        expect(run.inProcessBots).not.toHaveBeenCalled();
        expect(run.dial).toHaveBeenCalledTimes(dialed ? 1 : 0);
      }
    },
  );
});

import { createDaemonMemoryMaintenanceReadModule } from '../../../core-daemon/src/memory-maintenance-reads';

// The snapshot list and consolidation status use IPC. Exercise restore
// through the daemon route directly now that its IPC channel is retired.
posix(
  'Bot snapshot restore on the daemon and snapshot and status reads over IPC (CAN-9910)',
  () => {
    releaseIsolatedRegistriesAfterAll();
    type IpcHandler = (event: unknown, value: unknown) => Promise<unknown>;
    const handlers = new Map<string, IpcHandler>();
    const mainConsolidate = jest.fn(() => Promise.resolve({ recorded: false }));
    const mainRebuild = jest.fn(() => Promise.resolve({ status: 'success' }));
    const mainListSnapshots = jest.fn();
    const mainRestore = jest.fn();
    const mainStatus = jest.fn();
    const mockBroadcast = jest.fn();
    let labsOn = true;
    let mainPolicyAdmits = true;
    // Main's admission checks left before it revokes the Bot (null: never).
    let mainAdmitChecksLeft: number | null = null;
    // The daemon manifest's operations (null: every operation).
    let manifestOperations: readonly string[] | null = null;
    let registerLocalMemoryHandlers: typeof LocalMemoryIpcModule.registerLocalMemoryHandlers;
    let isCurrentGeneration: (generation: string) => boolean;
    let restoreOnDaemon: typeof failClosedRestore;
    // The desktop owner's live answer, before main's own generation check.
    const ownerConfirms = jest.fn<Promise<boolean>, [string]>();
    let dataRoot: string;
    let botDir: string;
    let botsOn: boolean;
    let runtime: ReturnType<typeof createRuntimeProfileGraph>;
    let close: () => void;
    const peerInstruction = jest.fn<
      Promise<unknown>,
      [string, Record<string, unknown>]
    >();
    const peerQuery = jest.fn<
      Promise<unknown>,
      [string, Record<string, unknown>]
    >();
    const MOCKED = [
      'electron',
      '../main/ipc/register',
      '../main/memory/local/memory-store',
      '../main/memory/local/policy',
      '../main/lib/paths',
      '../main/pipelines/daemon-pipeline-owner',
      '../main/memory/local/change-events',
      '../main/remote-control/host/bridge-window',
      '../main/services/labs-experiments-runtime',
      '../main/bots/gate',
      '../main/canopy-runtime/desktop-runtime',
    ] as const;

    beforeAll(async () => {
      jest.resetModules();
      await jest.isolateModulesAsync(async () => {
        jest.doMock('electron', () => ({
          BrowserWindow: { fromWebContents: jest.fn(() => null) },
        }));
        jest.doMock('../main/ipc/register', () => ({
          registerIpcHandler: (channel: string, handler: IpcHandler): void => {
            handlers.set(channel, handler);
          },
        }));
        jest.doMock('../main/lib/paths', () => ({
          ...jest.requireActual<object>('../main/lib/paths'),
          getDataDir: (): string => dataRoot,
        }));
        jest.doMock('../main/pipelines/daemon-pipeline-owner', () => ({
          ensureDaemonPipelineOwnerSettlement: (): Promise<void> =>
            Promise.resolve(),
          setDaemonPipelineOwnerScopeHandler: jest.fn(),
          onDaemonPipelineOwnerClosed: (): jest.Mock => jest.fn(),
        }));
        jest.doMock('../main/memory/local/memory-store', () => ({
          localMemoryStore: {
            resolve: (): { dir: string; location: 'device-local' } => ({
              dir: botDir,
              location: 'device-local',
            }),
            consolidateNow: mainConsolidate,
            rebuild: mainRebuild,
            listSnapshots: mainListSnapshots,
            restoreSnapshot: mainRestore,
            consolidationStatus: (
              _scope: unknown,
              route?: (read: () => Promise<object>) => Promise<object>,
            ): Promise<object> =>
              route
                ? route(() => mainStatus() as Promise<object>)
                : (mainStatus() as Promise<object>),
          },
        }));
        jest.doMock('../main/memory/local/policy', () => ({
          ...jest.requireActual<object>('../main/memory/local/policy'),
          isBotMemoryAdmitted: (id: string): Promise<boolean> =>
            Promise.resolve(mainPolicyAdmits && id === M_BOT_ID),
          assertBotMemoryAdmitted: (id: string): Promise<void> => {
            if (mainAdmitChecksLeft !== null && mainAdmitChecksLeft-- <= 0)
              mainPolicyAdmits = false;
            return mainPolicyAdmits && labsOn && id === M_BOT_ID
              ? Promise.resolve()
              : Promise.reject(new Error('Choose a memory workspace.'));
          },
          resolveLocalMemoryPolicy: (): Promise<{
            kind: string;
            botId?: string;
          }> =>
            Promise.resolve(
              mainPolicyAdmits
                ? { kind: 'bot', botId: M_BOT_ID }
                : { kind: 'blocked' },
            ),
        }));
        jest.doMock('../main/memory/local/change-events', () => ({
          broadcastLocalMemoryChanged: mockBroadcast,
          dropBotLocalMemoryWatches: jest.fn(),
          unwatchLocalMemoryScope: jest.fn(),
          watchBotLocalMemoryScope: jest.fn(),
          watchLocalMemoryScope: jest.fn(),
        }));
        jest.doMock('../main/remote-control/host/bridge-window', () => ({
          resolveRemoteBridgeSender: (): null => null,
        }));
        jest.doMock('../main/services/labs-experiments-runtime', () => ({
          getLabsExperimentsService: (): { onSnapshotChanged: jest.Mock } => ({
            onSnapshotChanged: jest.fn(() => jest.fn()),
          }),
        }));
        jest.doMock('../main/bots/gate', () => ({
          isBotsExperimentEnabled: (): boolean => labsOn,
        }));
        jest.doMock('../main/canopy-runtime/desktop-runtime', () => ({
          getActiveDesktopRuntimeIfAccepting: (): null => null,
        }));
        jest.doMock('../main/canopy-runtime/electron-daemon-access', () => ({
          getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
            Promise.resolve({ authorityId: 'local' }),
          getElectronDaemonConnections: (): { get: typeof mockGet } => ({
            get: mockGet,
          }),
          onElectronDaemonConnectionsDisposed: (): (() => void) => () =>
            undefined,
        }));
        jest.doMock('../main/canopy-runtime/electron-daemon-health', () => ({
          getElectronDaemonHealth: (): {
            onStatusChanged: () => () => void;
            isLatched: () => boolean;
            setConsumerEnabled: () => void;
            noteFallback: () => void;
          } => ({
            onStatusChanged: () => jest.fn(),
            isLatched: (): boolean => false,
            setConsumerEnabled: (): void => undefined,
            noteFallback: (): void => undefined,
          }),
        }));
        ({ registerLocalMemoryHandlers } =
          await import('../main/ipc/local-memory'));
        ({ isCurrentBotsGateGeneration: isCurrentGeneration } =
          await import('../main/lib/daemon-bots-route'));
        ({ restoreMemorySnapshotInDaemon: restoreOnDaemon } =
          await import('../main/lib/daemon-memory-explorer-route'));
      });
    });

    afterAll(() => {
      for (const path of MOCKED) jest.dontMock(path);
      jest.resetModules();
      registerLocalMemoryHandlers = RELEASED;
      isCurrentGeneration = RELEASED;
      restoreOnDaemon = RELEASED;
      runtime = RELEASED;
      close = RELEASED;
    });

    beforeEach(async () => {
      mockOs = 'linux';
      handlers.clear();
      labsOn = true;
      mainPolicyAdmits = true;
      mainAdmitChecksLeft = null;
      manifestOperations = null;
      ownerConfirms.mockReset().mockResolvedValue(true);
      botsOn = true;
      mainConsolidate.mockClear();
      mainRebuild.mockClear();
      mainListSnapshots.mockReset().mockResolvedValue([]);
      mainRestore.mockReset();
      mainStatus.mockReset().mockResolvedValue({});
      mockBroadcast.mockClear();
      dataRoot = await realpath(
        await mkdtemp(join(tmpdir(), 'can9910-localmem-bot-')),
      );
      botDir = await seedBotMemory(dataRoot);
      // Prepare the legacy inbox note before taking the restore revision.
      await runWithMemoryDataDir(dataRoot, () =>
        backfillMemoryScopeBeforeRead(botDir),
      );
      await seedSnapshotFixture(botDir, VALID_SNAPSHOT_ID);
      await writeBotsRegistry(dataRoot, null);
      const isBotsEnabled = (): boolean => botsOn;
      runtime = createRuntimeProfileGraph({
        profile: 'core',
        identity: { runtimeId: 'test', hostId: 'test', authorityId: 'local' },
        modules: [
          createDaemonMemoryConsolidationStatusModule({
            dataRoot,
            isBotsEnabled,
          }),
          createDaemonMemoryMaintenanceReadModule({ dataRoot, isBotsEnabled }),
          createDaemonMemorySnapshotRestoreModule(
            dataRoot,
            undefined,
            isBotsEnabled,
            // The owner channel: main confirms its acknowledged generation.
            async (generation) =>
              (await ownerConfirms(generation)) &&
              isCurrentGeneration(generation),
          ),
        ],
        phaseDeadlineMs: 5_000,
        shutdownTimeoutMs: 3_000,
      });
      await runtime.start();
      peerInstruction.mockReset().mockImplementation((name, params) => {
        const key = (params._meta as { idempotencyKey: string }).idempotencyKey;
        return runtime.dispatcher.instruction(name as never, params, {
          caller: M_BOT_PEER,
          metadata: { idempotencyKey: key },
        });
      });
      peerQuery.mockReset().mockImplementation((name, params) =>
        runtime.dispatcher.query(name as never, params, {
          caller: M_BOT_PEER,
        }),
      );
      mockGet.mockReset();
      mockGet.mockResolvedValue({
        client: {
          signal: new AbortController().signal,
          manifest: {
            has: (_kind: string, operation: string): boolean =>
              manifestOperations?.includes(operation) ?? true,
            schemaRevisions: new Map([
              ['core.memory.consolidation.run', 2],
              ['core.memory.consolidation.rebuild', 2],
            ]),
          },
          instruction: peerInstruction,
          query: peerQuery,
        },
      });
      close = registerLocalMemoryHandlers(() => true);
    });

    afterEach(async () => {
      close();
      mockGet.mockReset();
      await runtime.shutdown('test');
      await rm(dataRoot, { recursive: true, force: true });
    });

    function localWindowEvent(): unknown {
      const mainFrame = {
        url: 'app://canopy/index.html',
        detached: false,
        isDestroyed: (): boolean => false,
      };
      return {
        sender: {
          id: 7,
          mainFrame,
          getURL: (): string => mainFrame.url,
          isDestroyed: (): boolean => false,
          once: jest.fn(),
          removeListener: jest.fn(),
        },
        senderFrame: mainFrame,
      };
    }

    function call(channel: string, value: object = {}): Promise<unknown> {
      const found = handlers.get(channel);
      if (!found) throw new Error(`Missing ${channel} handler`);
      return found(localWindowEvent(), {
        scope: 'bot',
        botId: M_BOT_ID,
        ...value,
      });
    }

    const botTarget = { scope: 'bot', botId: M_BOT_ID } as const;

    async function restoreBotSnapshot(): Promise<unknown> {
      const expectedRevision = memoryReplacementRevision(
        await listMemoryReplacementFiles(botDir, dataRoot),
      );
      return restoreOnDaemon(
        botTarget,
        {
          expectedRevision,
          snapshotId: VALID_SNAPSHOT_ID,
          idempotencyKey: 'restore-bot-snapshot',
        },
        () => Promise.reject(new Error('Daemon restore unavailable')),
        true,
      );
    }

    // CAN-9910 PR2: a Bot run is the daemon's; a refusal it delivered (this
    // daemon serves no run module) is final, never rerun in main.
    it('sends Bot consolidation and rebuild to the daemon, never to the local path', async () => {
      await expect(call(IPC_CHANNELS.localMemoryConsolidate)).rejects.toThrow();
      await expect(call(IPC_CHANNELS.localMemoryRebuild)).rejects.toThrow();
      expect(peerInstruction.mock.calls.map(([name]) => name)).toEqual([
        'core.memory.consolidation.run',
        'core.memory.consolidation.rebuild',
      ]);
      expect(mainConsolidate).not.toHaveBeenCalled();
      expect(mainRebuild).not.toHaveBeenCalled();
    });

    it('lists Bot snapshots on the daemon, never in Electron main', async () => {
      await expect(
        call(IPC_CHANNELS.localMemoryListSnapshots),
      ).resolves.toEqual([
        expect.objectContaining({
          id: VALID_SNAPSHOT_ID,
          reason: 'consolidation',
        }),
      ]);
      expect(peerQuery).toHaveBeenCalledWith('core.memory.snapshot.list', {
        target: botTarget,
      });
      expect(mainListSnapshots).not.toHaveBeenCalled();
    });

    it('reads Bot consolidation status on the daemon', async () => {
      await call(IPC_CHANNELS.localMemoryConsolidationStatus);
      expect(peerQuery).toHaveBeenCalledWith(
        'core.memory.consolidation.status.get',
        { target: botTarget },
      );
      expect(mainStatus).not.toHaveBeenCalled();
    });

    it('restores a Bot snapshot on the daemon at the supplied revision', async () => {
      await expect(restoreBotSnapshot()).resolves.toMatchObject({
        status: 'restored',
      });
      expect(peerInstruction).toHaveBeenCalledWith(
        'core.memory.snapshot.restore',
        expect.objectContaining({
          target: botTarget,
          snapshotId: VALID_SNAPSHOT_ID,
        }),
      );
      expect(mainRestore).not.toHaveBeenCalled();
      expect(await readFile(join(botDir, 'MEMORY.md'), 'utf8')).toBe(
        '# Snapshot Memory\n',
      );
    });

    const DAEMON_ROUTES = [
      [
        'list-snapshots',
        IPC_CHANNELS.localMemoryListSnapshots,
        {},
        'core.memory.snapshot.list',
      ],
      [
        'consolidation-status',
        IPC_CHANNELS.localMemoryConsolidationStatus,
        {},
        'core.memory.consolidation.status.get',
      ],
    ] as const;

    it('refuses a Bot restore without sending when the daemon lacks the operation', async () => {
      manifestOperations = [];
      await expect(restoreBotSnapshot()).rejects.toThrow(
        'Daemon restore unavailable',
      );
      expect(peerInstruction).not.toHaveBeenCalled();
      expect(mainRestore).not.toHaveBeenCalled();
    });

    // The refusal the daemon gives a Bot it does not admit now.
    const DAEMON_BOT_REFUSAL = {
      kind: 'capability_unavailable',
      message: 'This Bot memory is not available.',
      retry: { kind: 'never' },
    };

    it('keeps a daemon refusal of a Bot restore final', async () => {
      botsOn = false;
      await expect(restoreBotSnapshot()).rejects.toMatchObject({
        payload: DAEMON_BOT_REFUSAL,
      });
      expect(peerInstruction).toHaveBeenCalledTimes(1);
      expect(mainRestore).not.toHaveBeenCalled();
      expect(await readFile(join(botDir, 'MEMORY.md'), 'utf8')).toBe(
        '# Memory\n',
      );
    });

    it.each(DAEMON_ROUTES)(
      'keeps a daemon refusal of a Bot %s final: nothing runs in Electron main',
      async (_name, channel, value, operation) => {
        botsOn = false;
        const refused = call(channel, value);
        await expect(refused).rejects.toBeInstanceOf(Error);
        // The refusal came from the daemon peer, typed, not from main.
        const peer = peerQuery;
        expect(peer).toHaveBeenCalledTimes(1);
        expect(peer.mock.calls[0]?.[0]).toBe(operation);
        await expect(peer.mock.results[0]?.value).rejects.toMatchObject({
          payload: DAEMON_BOT_REFUSAL,
        });
        await expect(refused).rejects.toMatchObject({
          message: DAEMON_BOT_REFUSAL.message,
          payload: DAEMON_BOT_REFUSAL,
        });
        expect(mainListSnapshots).not.toHaveBeenCalled();
        expect(mainStatus).not.toHaveBeenCalled();
        expect(mainRestore).not.toHaveBeenCalled();
        expect(await readFile(join(botDir, 'MEMORY.md'), 'utf8')).toBe(
          '# Memory\n',
        );
      },
    );

    it('sends nothing for a Bot main no longer admits', async () => {
      mainPolicyAdmits = false;
      await expect(restoreBotSnapshot()).rejects.toThrow(
        'Choose a memory workspace.',
      );
      expect(peerInstruction).not.toHaveBeenCalled();
      expect(mainRestore).not.toHaveBeenCalled();
    });

    async function snapshotIds(): Promise<string[]> {
      return (await readdir(join(botDir, '.snapshots'))).sort();
    }

    // A restore replaces the index and topics.
    async function restoreTargets(): Promise<Record<string, unknown>> {
      const tree = await botTreeSnapshot(botDir);
      return {
        index: tree['MEMORY.md'],
        topic: tree['topics/a-topic.md'],
        topics: (await readdir(join(botDir, 'topics'))).sort(),
      };
    }

    it('binds a Bot restore to the generation the owner confirms', async () => {
      await expect(restoreBotSnapshot()).resolves.toMatchObject({
        status: 'restored',
      });
      const sent = peerInstruction.mock.calls[0]?.[1];
      expect(sent?.botGateGeneration).toEqual(expect.any(String));
      expect(ownerConfirms).toHaveBeenCalledWith(sent?.botGateGeneration);
      // Admission, each forward commit and the reply all asked the owner.
      expect(ownerConfirms.mock.calls.length).toBeGreaterThan(2);
    });

    it('refuses a Bot restore whose owner admission is revoked before the commit: nothing written, no main fallback', async () => {
      // The owner admits the request, then revokes it before the first write.
      ownerConfirms
        .mockReset()
        .mockResolvedValueOnce(true)
        .mockResolvedValue(false);
      const before = await restoreTargets();
      const snapshotsBefore = await snapshotIds();
      const refused = restoreBotSnapshot();
      await expect(refused).rejects.toMatchObject({
        payload: DAEMON_BOT_REFUSAL,
      });
      expect(peerInstruction).toHaveBeenCalledTimes(1);
      expect(peerInstruction.mock.calls[0]?.[0]).toBe(
        'core.memory.snapshot.restore',
      );
      expect(ownerConfirms.mock.calls.length).toBeGreaterThan(1);
      expect(await restoreTargets()).toEqual(before);
      expect(await snapshotIds()).toEqual(snapshotsBefore);
      expect(mainRestore).not.toHaveBeenCalled();
      expect(mockBroadcast).not.toHaveBeenCalled();
    });

    it('keeps the success receipt of a committed Bot restore when the owner revokes it before the reply: a same-key retry gets the receipt', async () => {
      // The owner revokes the request once the scope holds the whole
      // snapshot, so every check before a commit passes and only the checks
      // after the last commit fail.
      let revokeOnceRestored = true;
      const restored = async (): Promise<boolean> =>
        (await readFile(join(botDir, 'MEMORY.md'), 'utf8')) ===
          '# Snapshot Memory\n' &&
        (await readdir(join(botDir, 'topics'))).join() === 'old-topic.md';
      ownerConfirms
        .mockReset()
        .mockImplementation(
          async () => !(revokeOnceRestored && (await restored())),
        );
      const refused = restoreBotSnapshot();
      await expect(refused).rejects.toMatchObject({
        payload: DAEMON_BOT_REFUSAL,
      });
      // The restore committed before the reply was refused.
      expect(await restored()).toBe(true);
      const snapshotsAfterCommit = await snapshotIds();
      expect(peerInstruction).toHaveBeenCalledTimes(1);
      const sent = peerInstruction.mock.calls[0]?.[1];
      if (!sent) throw new Error('Missing restore send');

      // The owner admits the Bot again; the same key replays the committed
      // outcome instead of a refusal cached at reply time.
      revokeOnceRestored = false;
      const receipt = (await peerInstruction(
        'core.memory.snapshot.restore',
        sent,
      )) as {
        status: string;
        reason: string | null;
        previousSnapshotId: string | null;
      };
      expect(receipt.status).toBe('restored');
      expect(receipt.reason).toBeNull();
      // The receipt names the pre-restore snapshot the commit saved.
      expect(snapshotsAfterCommit).toContain(receipt.previousSnapshotId);
      // Replayed, not run again: no second pre-restore snapshot.
      expect(await snapshotIds()).toEqual(snapshotsAfterCommit);
      expect(mainRestore).not.toHaveBeenCalled();
    });

    it.each(DAEMON_ROUTES)(
      'sends nothing when main revokes the Bot before the %s request',
      async (_name, channel, value) => {
        mainAdmitChecksLeft = 0;
        const before = await restoreTargets();
        await expect(call(channel, value)).rejects.toThrow(
          'Choose a memory workspace.',
        );
        expect(peerQuery).not.toHaveBeenCalled();
        expect(peerInstruction).not.toHaveBeenCalled();
        expect(mainListSnapshots).not.toHaveBeenCalled();
        expect(mainStatus).not.toHaveBeenCalled();
        expect(mainRestore).not.toHaveBeenCalled();
        expect(await restoreTargets()).toEqual(before);
      },
    );

    it.each(DAEMON_ROUTES)(
      'withholds a Bot %s reply when main revokes the Bot during the call',
      async (_name, channel, value, operation) => {
        const peer = peerQuery;
        const send = peer.getMockImplementation();
        if (!send) throw new Error('Missing peer');
        peer.mockImplementationOnce(async (...args) => {
          const result = await send(...args);
          mainPolicyAdmits = false;
          return result;
        });
        await expect(call(channel, value)).rejects.toThrow(
          'Choose a memory workspace.',
        );
        expect(peer).toHaveBeenCalledTimes(1);
        expect(peer.mock.calls[0]?.[0]).toBe(operation);
        expect(mainListSnapshots).not.toHaveBeenCalled();
        expect(mainStatus).not.toHaveBeenCalled();
        expect(mainRestore).not.toHaveBeenCalled();
      },
    );

    it.each(DAEMON_ROUTES)(
      'runs a Bot %s in Electron main, admitted, when the daemon lacks the operation',
      async (_name, channel, value, operation) => {
        manifestOperations = DAEMON_ROUTES.map(([, , , op]) => op).filter(
          (op) => op !== operation,
        );
        await expect(call(channel, value)).resolves.toBeDefined();
        expect(peerQuery).not.toHaveBeenCalled();
        expect(peerInstruction).not.toHaveBeenCalled();
        if (operation === 'core.memory.snapshot.list')
          expect(mainListSnapshots).toHaveBeenCalledTimes(1);
        if (operation === 'core.memory.consolidation.status.get')
          expect(mainStatus).toHaveBeenCalledTimes(1);
      },
    );

    it.each(DAEMON_ROUTES)(
      'refuses the in-process Bot %s for a Bot main revokes before it runs',
      async (_name, channel, value) => {
        manifestOperations = [];
        mainAdmitChecksLeft = 0;
        await expect(call(channel, value)).rejects.toThrow(
          'Choose a memory workspace.',
        );
        expect(mainListSnapshots).not.toHaveBeenCalled();
        expect(mainStatus).not.toHaveBeenCalled();
        expect(mainRestore).not.toHaveBeenCalled();
        expect(peerQuery).not.toHaveBeenCalled();
        expect(peerInstruction).not.toHaveBeenCalled();
      },
    );
  },
);

describe('inbox saves waiting for replica routing (CAN-9910 M3)', () => {
  releaseIsolatedRegistriesAfterAll();
  it.each([
    ['another account', 'account-a', 'account-b'],
    ['sign-out', 'account-a', null],
    ['first enable for the same account', 'account-a', 'account-a'],
    ['startup for the same account', null, 'account-a'],
    ['an account switch during startup', null, 'account-b'],
  ] as const)(
    'binds the save to its starting account across %s',
    async (_, initial, next) => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), 'can9910-save-')),
      );
      try {
        const gate = Promise.withResolvers<void>();
        const local = join(root, 'memory');
        let target: InboxNoteTarget = {
          dir: local,
          location: 'device-local',
          signedInAccountId: initial,
        };
        const queueNoteChange = jest.fn(() => Promise.resolve());
        const save = runWithMemoryDataDir(root, () =>
          saveInboxNote(
            () => target,
            {
              text: 'Account A only',
              source: { provider: 'test', chatId: 'a' },
            },
            undefined,
            {
              routingAccountId: () => 'account-a',
              routingSettled: () => gate.promise,
              replicaHooks: () => ({
                noteFields: (dir): Record<string, string> | null =>
                  dir === local ? null : { device: 'desk' },
                queueNoteChange,
                dropNoteChange: jest.fn(),
                noteChanged: jest.fn(),
              }),
            },
          ),
        );
        target = {
          dir: next ? join(root, 'memory-replicas', next, 'user') : local,
          location: next ? 'account-replica' : 'device-local',
          signedInAccountId: next,
        };
        gate.resolve();
        const key = await save;
        if (next === 'account-a') {
          expect(key).toMatch(/^inbox\//);
          expect(queueNoteChange).toHaveBeenCalledWith(
            target.dir,
            expect.objectContaining({ fileKey: key }),
          );
          expect(await readFile(join(target.dir, key), 'utf8')).toContain(
            'Account A only',
          );
        } else {
          expect(key).toBe('');
          expect(queueNoteChange).not.toHaveBeenCalled();
          expect(await readdir(root)).toEqual([]);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

// CAN-9910 M3: Electron main routes a signed-in account's synced scopes from
// core-daemon's replica projection. A write never falls back to device-local
// memory while that routing is unknown, and the desktop scheduler's own run
// admission still ends a synced consolidation the daemon commits.
describe('memory sync replica routing over core-daemon (CAN-9910 M3)', () => {
  releaseIsolatedRegistriesAfterAll();
  const account = '2f4d932f-3786-41b8-8ee8-c7aa241d1926';
  type Locator = {
    signedInAccountId(): string | null;
    replicaDir(id: string, scope: { scope: string }): string | null;
  };
  type Gate = { settled(): Promise<void>; pending(): boolean };
  type Hooks = {
    queueNoteChange(dir: string, change: unknown): Promise<void>;
    runSyncedConsolidation(
      dir: string,
      reason: 'scheduled' | 'manual',
      shouldContinue?: () => boolean | Promise<boolean>,
    ): Promise<{ status: string }>;
  };
  const state = {
    locator: null as Locator | null,
    gate: null as Gate | null,
    hooks: null as Hooks | null,
    invalidate: (): void => undefined,
    bindingListener: null as ((workspaceId: string) => void) | null,
    clients: [] as Array<{
      abort: AbortController;
      instructions: Array<[string, { effect?: { kind: string } }]>;
    }>,
    answer: null as null | (() => Promise<unknown>),
    consolidation: null as null | Promise<unknown>,
    helperReady: null as null | Promise<void>,
  };
  let route: {
    getMemorySyncState(): Promise<unknown>;
    attachMemorySync(): void;
    detachMemorySync(): void;
  };
  const snapshot = {
    state: { availability: 'available', deviceLabel: 'Desk' },
    accountId: account,
    replicas: [
      { scope: { kind: 'user' }, folderProjectId: undefined, retired: null },
    ],
  };
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  };

  beforeAll(() => {
    jest.resetModules();
    jest.isolateModules(() => {
      type Instruction = [string, { effect?: { kind: string } }];
      const noop = (): void => undefined;
      jest.doMock('electron', () => ({
        app: { getVersion: (): string => '1.0.0' },
        BrowserWindow: { getAllWindows: (): never[] => [] },
        powerMonitor: { on: jest.fn(), removeListener: jest.fn() },
      }));
      jest.doMock('../main/lib/paths', () => ({
        getDataDir: (): string => '/data',
      }));
      jest.doMock('../main/lib/install-identity', () => ({
        getInstallId: (): Promise<string> =>
          Promise.resolve('9A6D8C20-CEAA-491E-8AA2-39A69A504704'),
      }));
      jest.doMock('../main/lib/installation-generation', () => ({
        readInstallationGeneration: (): Promise<number> => Promise.resolve(1),
      }));
      jest.doMock('../main/lib/web-contents-send', () => ({
        sendToWebContents: jest.fn(),
      }));
      jest.doMock('../main/lib/workspace-memory-binding-events', () => ({
        onWorkspaceMemoryBindingChanged: (
          listener: (workspaceId: string) => void,
        ): (() => void) => {
          state.bindingListener = listener;
          return noop;
        },
      }));
      jest.doMock('../main/lib/canopy-cloud-account-store', () => ({
        peekCanopyCloudAccount: (): object => ({
          account: { id: account },
          capabilities: ['memory-sync-v1'],
          authMode: 'oauth',
          credentialSource: 'oauth_desktop',
        }),
        subscribeCanopyCloudAccountChanges: (): (() => void) => noop,
      }));
      jest.doMock('../main/memory/local/change-events', () => ({
        broadcastLocalMemoryChanged: jest.fn(),
        retargetLocalMemoryWatches: jest.fn(),
      }));
      jest.doMock('../main/memory/local/consolidation-run-tracker', () => ({
        beginLocalMemoryConsolidationRun: (): boolean => true,
        endLocalMemoryConsolidationRun: noop,
      }));
      jest.doMock('../main/memory/local/scope-resolver', () => ({
        localMemoryScopeDir: (): string => '/data/memory',
        setLocalMemoryReplicaLocator: (locator: Locator | null): void => {
          state.locator = locator;
        },
      }));
      jest.doMock('../main/memory/local/replica-hooks', () => {
        class LocalMemoryReplicaUnavailableError extends Error {}
        class LocalMemoryNoteUnsyncableError extends Error {}
        return {
          LocalMemoryReplicaUnavailableError,
          LocalMemoryNoteUnsyncableError,
          setLocalMemoryReplicaHooks: (hooks: Hooks | null): void => {
            state.hooks = hooks;
          },
          setLocalMemoryRoutingGate: (gate: Gate | null): void => {
            state.gate = gate;
          },
        };
      });
      // The note change is sent under a held scope lock; its token is all
      // the route reads from it.
      jest.doMock('@canopy/memory-store/memory-files', () => ({
        ...jest.requireActual<object>('@canopy/memory-store/memory-files'),
        heldMemoryScopeLockId: (): string => 'lock',
      }));
      jest.doMock('../main/lib/daemon-memory-consolidation-run-route', () => ({
        ensureMemoryHelper: (): Promise<void> =>
          state.helperReady ?? Promise.resolve(),
        inReplicaHelperSlot: (
          _dir: string,
          send: () => Promise<unknown>,
        ): Promise<unknown> => send(),
      }));
      const connect = (): Promise<{ client: object }> => {
        const abort = new AbortController();
        const instructions: Instruction[] = [];
        state.clients.push({ abort, instructions });
        const instruction = async (
          name: string,
          payload: { effect?: { kind: string } },
        ): Promise<unknown> => {
          instructions.push([name, payload]);
          if (payload.effect?.kind === 'consolidate')
            return (await state.consolidation) ?? { status: 'ok' };
          return payload.effect ? { status: 'ok' } : {};
        };
        return Promise.resolve({
          client: {
            signal: abort.signal,
            openStream: (
              _op: string,
              _params: unknown,
              options: { onFrame: (frame: unknown) => void },
            ): Promise<{ close: () => void }> => {
              state.invalidate = (): void =>
                options.onFrame({ kind: 'item', item: { kind: 'changed' } });
              return Promise.resolve({ close: noop });
            },
            query: (): Promise<unknown> =>
              state.answer ? state.answer() : Promise.resolve(snapshot),
            instruction,
          },
        });
      };
      jest.doMock('../main/canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
          Promise.resolve({ authorityId: 'local' }),
        getElectronDaemonConnections: (): { get: typeof connect } => ({
          get: connect,
        }),
      }));
      route = jest.requireActual<typeof route>(
        '../main/lib/daemon-memory-sync-route',
      );
    });
  });
  afterAll(() => {
    for (const path of [
      'electron',
      '../main/lib/paths',
      '../main/lib/install-identity',
      '../main/lib/installation-generation',
      '../main/lib/web-contents-send',
      '../main/lib/workspace-memory-binding-events',
      '../main/lib/canopy-cloud-account-store',
      '../main/memory/local/change-events',
      '../main/memory/local/consolidation-run-tracker',
      '../main/memory/local/replica-hooks',
      '../main/lib/daemon-memory-consolidation-run-route',
      '@canopy/memory-store/memory-files',
    ])
      jest.dontMock(path);
    route = RELEASED;
  });

  beforeEach(() => {
    state.clients = [];
    state.answer = null;
    state.consolidation = null;
    state.helperReady = null;
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
  });

  afterEach(() => {
    route.detachMemorySync();
    jest.useRealTimers();
  });

  async function attached(): Promise<string> {
    route.attachMemorySync();
    jest.advanceTimersByTime(1);
    await flush();
    const dir = state.locator?.replicaDir(account, { scope: 'user' });
    expect(dir).toBe(join('/data', 'memory-replicas', account, 'user'));
    return dir as string;
  }

  it('keeps routing a signed-in account to its replica across a daemon disconnect', async () => {
    const dir = await attached();
    state.clients[0]?.abort.abort();
    await flush();
    // Writes still resolve to the replica, not to device-local memory...
    expect(state.locator?.signedInAccountId()).toBe(account);
    expect(state.locator?.replicaDir(account, { scope: 'user' })).toBe(dir);
    expect(state.gate?.pending()).toBe(false);
    // ...and the next replica effect reconnects and reaches the daemon.
    await state.hooks?.queueNoteChange(dir, { kind: 'put' });
    expect(state.clients).toHaveLength(2);
    expect(state.clients[1]?.instructions.map(([name]) => name)).toEqual([
      'core.memory.sync.replica.change',
    ]);
  });

  it('holds account writes until the daemon first answers where replicas live', async () => {
    let answer: (value: unknown) => void = () => undefined;
    state.answer = (): Promise<unknown> =>
      new Promise((resolve) => {
        answer = resolve;
      });
    route.attachMemorySync();
    jest.advanceTimersByTime(1);
    await flush();
    // Not yet known: the resolver has no replica, so writes must wait.
    expect(state.locator?.signedInAccountId()).toBeNull();
    expect(state.gate?.pending()).toBe(true);
    let settled = false;
    void state.gate?.settled().then(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);
    answer(snapshot);
    await flush();
    expect(settled).toBe(true);
    expect(state.locator?.signedInAccountId()).toBe(account);
  });

  it('keeps signed-in writes waiting after a null account answer', async () => {
    state.answer = (): Promise<unknown> =>
      Promise.resolve({ ...snapshot, accountId: null, replicas: [] });
    route.attachMemorySync();
    await expect(route.getMemorySyncState()).rejects.toBeDefined();
    expect(state.gate?.pending()).toBe(true);
    state.answer = null;
    await route.getMemorySyncState();
    expect(state.gate?.pending()).toBe(false);
    expect(state.locator?.signedInAccountId()).toBe(account);
  });

  it('fails a held write closed when the daemon never answers', async () => {
    state.answer = (): Promise<unknown> => new Promise(() => undefined);
    route.attachMemorySync();
    jest.advanceTimersByTime(1);
    await flush();
    const settled = state.gate?.settled();
    const outcome = settled?.then(
      () => 'resolved',
      (error: Error) => error.constructor.name,
    );
    jest.advanceTimersByTime(15_000);
    await flush();
    await expect(outcome).resolves.toBe('LocalMemoryReplicaUnavailableError');
  });

  it('holds writes immediately on automatic first enable invalidation', async () => {
    state.answer = (): Promise<unknown> =>
      Promise.resolve({ ...snapshot, replicas: [] });
    route.attachMemorySync();
    await route.getMemorySyncState();
    expect(state.gate?.pending()).toBe(false);
    state.invalidate();
    expect(state.gate?.pending()).toBe(true);
    state.answer = null;
    await route.getMemorySyncState();
    expect(state.gate?.pending()).toBe(false);
    expect(state.locator?.replicaDir(account, { scope: 'user' })).toBe(
      join('/data', 'memory-replicas', account, 'user'),
    );
  });

  it('keeps a workspace replica and holds writes while a binding change is re-read', async () => {
    await attached();
    state.bindingListener?.('ws-1');
    expect(state.gate?.pending()).toBe(true);
    expect(state.locator?.signedInAccountId()).toBe(account);
    jest.advanceTimersByTime(300);
    await flush();
    jest.advanceTimersByTime(300);
    await flush();
    expect(state.gate?.pending()).toBe(false);
  });

  it('cancels a synced consolidation when the scheduler stops admitting it', async () => {
    const dir = await attached();
    let finish: (value: unknown) => void = () => undefined;
    state.consolidation = new Promise((resolve) => {
      finish = resolve;
    });
    let admitted = true;
    const run = state.hooks?.runSyncedConsolidation(
      dir,
      'scheduled',
      () => admitted,
    );
    await flush();
    admitted = false;
    jest.advanceTimersByTime(1_000);
    await flush();
    const effects = state.clients[0]?.instructions.map(
      ([, payload]) => payload.effect?.kind,
    );
    expect(effects).toEqual(['consolidate', 'cancel']);
    finish({ status: 'cancelled', reason: 'cancelled' });
    await expect(run).resolves.toMatchObject({ status: 'cancelled' });
    // A run the scheduler no longer admits is never sent.
    await expect(
      state.hooks?.runSyncedConsolidation(dir, 'scheduled', () => false),
    ).resolves.toMatchObject({ status: 'cancelled' });
    expect(state.clients[0]?.instructions).toHaveLength(2);
  });

  it('asks admission again at dispatch when helper setup outlasts the poll', async () => {
    const dir = await attached();
    let ready: () => void = () => undefined;
    state.helperReady = new Promise<void>((resolve) => {
      ready = resolve;
    });
    let admitted = true;
    const run = state.hooks?.runSyncedConsolidation(
      dir,
      'scheduled',
      () => admitted,
    );
    await flush();
    // Admission ends while the helper is still being set up, past a poll.
    admitted = false;
    jest.advanceTimersByTime(3_000);
    await flush();
    // No cancel goes out for a run the daemon has not registered...
    expect(state.clients[0]?.instructions).toEqual([]);
    ready();
    await expect(run).resolves.toMatchObject({ status: 'cancelled' });
    // ...and the run whose admission ended during setup is never sent.
    expect(state.clients[0]?.instructions).toEqual([]);
  });
});

describe('snapshot list for an account replica goes to core-daemon (CAN-9910 PR1)', () => {
  releaseIsolatedRegistriesAfterAll();
  const listInDaemon = jest.fn(() =>
    Promise.resolve({ revision: 'c'.repeat(64), snapshots: [] }),
  );
  let create: typeof CoreMemoryMaintenanceAdapter.createCoreMemoryMaintenanceAdapter;
  beforeAll(() => {
    jest.isolateModules(() => {
      jest.doMock('../main/lib/daemon-memory-maintenance-read-route', () => ({
        listMemorySnapshotsInDaemon: listInDaemon,
        listMemoryImportSourcesInDaemon: jest.fn(),
        importMemoryExternalInDaemon: jest.fn(),
      }));
      jest.doMock('../main/canopy-runtime/daemon-routable-caller', () => ({
        isDaemonRoutableCaller: (): boolean => true,
      }));
      ({ createCoreMemoryMaintenanceAdapter: create } = jest.requireActual<
        typeof CoreMemoryMaintenanceAdapter
      >('../main/canopy-runtime/core-memory-maintenance-adapter'));
    });
  });
  afterAll(() => {
    jest.dontMock('../main/lib/daemon-memory-maintenance-read-route');
    jest.dontMock('../main/canopy-runtime/daemon-routable-caller');
    create = RELEASED;
  });

  it('asks the daemon for a replica scope and never lists it in process', async () => {
    const host = {
      workspaceExists: jest.fn(() => Promise.resolve(true)),
      isDeviceLocal: jest.fn(() => Promise.resolve(false)),
      replaceableFiles: jest.fn(() => Promise.resolve([])),
      listSnapshots: jest.fn(() => Promise.resolve([])),
    };
    const adapter = create(host as never);
    const list = adapter.queries?.['core.memory.snapshot.list'];
    if (!list) throw new Error('snapshot list adapter');
    await expect(
      list(
        { target: { scope: 'user' } } as never,
        {
          caller: { principalId: 'local-desktop-user' },
        } as never,
      ),
    ).resolves.toMatchObject({ revision: 'c'.repeat(64) });
    expect(listInDaemon).toHaveBeenCalledTimes(1);
    const inProcess = (listInDaemon.mock.calls[0] as unknown[])[1];
    if (typeof inProcess !== 'function') throw new Error('No fallback');
    await expect((inProcess as () => Promise<unknown>)()).rejects.toThrow();
    expect(host.listSnapshots).not.toHaveBeenCalled();
    expect(host.replaceableFiles).not.toHaveBeenCalled();
  });
});

// Review Run 1 (4): the real caller classification, not a routable mock. A
// Remote Control bridge's replica snapshot list goes to core-daemon too,
// fail closed; its device-local list stays in process.
describe('Remote Control snapshot list for an account replica goes to core-daemon (CAN-9910 PR1)', () => {
  releaseIsolatedRegistriesAfterAll();
  const listInDaemon = jest.fn(() =>
    Promise.resolve({ revision: 'd'.repeat(64), snapshots: [] }),
  );
  let create: typeof CoreMemoryMaintenanceAdapter.createCoreMemoryMaintenanceAdapter;
  beforeAll(() => {
    jest.isolateModules(() => {
      jest.doMock('../main/lib/daemon-memory-maintenance-read-route', () => ({
        listMemorySnapshotsInDaemon: listInDaemon,
        listMemoryImportSourcesInDaemon: jest.fn(),
        importMemoryExternalInDaemon: jest.fn(),
      }));
      jest.dontMock('../main/canopy-runtime/daemon-routable-caller');
      ({ createCoreMemoryMaintenanceAdapter: create } = jest.requireActual<
        typeof CoreMemoryMaintenanceAdapter
      >('../main/canopy-runtime/core-memory-maintenance-adapter'));
    });
  });
  afterAll(() => {
    jest.dontMock('../main/lib/daemon-memory-maintenance-read-route');
    create = RELEASED;
  });
  const bridge = {
    principalId: 'remote-device:controller-1',
    clientInstanceId: 'remote-bridge:7',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['core.memory.read'],
  };

  it.each([
    [false, 1, 0],
    [true, 0, 1],
  ])(
    'device-local %s: daemon %i, in process %i',
    async (deviceLocal, daemonCalls, inProcessCalls) => {
      listInDaemon.mockClear();
      const host = {
        workspaceExists: jest.fn(() => Promise.resolve(true)),
        isDeviceLocal: jest.fn(() => Promise.resolve(deviceLocal)),
        replaceableFiles: jest.fn(() => Promise.resolve([])),
        listSnapshots: jest.fn(() => Promise.resolve([])),
      };
      const adapter = create(host as never);
      const list = adapter.queries?.['core.memory.snapshot.list'];
      if (!list) throw new Error('snapshot list adapter');
      await list(
        { target: { scope: 'user' } } as never,
        {
          caller: bridge,
        } as never,
      );
      expect(listInDaemon).toHaveBeenCalledTimes(daemonCalls);
      expect(host.listSnapshots).toHaveBeenCalledTimes(inProcessCalls);
      if (!deviceLocal) {
        const fallback = (listInDaemon.mock.calls[0] as unknown[])[1];
        if (typeof fallback !== 'function') throw new Error('No fallback');
        await expect((fallback as () => Promise<unknown>)()).rejects.toThrow();
        expect(host.listSnapshots).not.toHaveBeenCalled();
      }
    },
  );
});

import type * as ElectronDaemonConnectionModule from '../main/canopy-runtime/electron-daemon-connection';
import type * as MemoryToolsRoute from '../main/lib/daemon-memory-tools-route';

describe('memory sync rides memory tools’ one daemon session (CAN-10106)', () => {
  releaseIsolatedRegistriesAfterAll();
  const account = '2f4d932f-3786-41b8-8ee8-c7aa241d1926';
  type Session = {
    abort: AbortController;
    closes: number;
    streams: Array<{ op: string; closes: number }>;
  };
  const state = {
    sessions: [] as Session[],
    attaches: 0,
    stallAttach: false,
  };
  let sync: { attachMemorySync(): void; detachMemorySync(): void };
  let tools: typeof MemoryToolsRoute;
  let dispose: () => Promise<void> = () => Promise.resolve();
  const snapshot = {
    state: { availability: 'available', deviceLabel: 'Desk' },
    accountId: account,
    replicas: [],
  };
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
  };

  beforeAll(() => {
    jest.resetModules();
    jest.isolateModules(() => {
      const noop = (): void => undefined;
      jest.doMock('electron', () => ({
        app: { getVersion: (): string => '1.0.0' },
        BrowserWindow: { getAllWindows: (): never[] => [] },
        powerMonitor: { on: jest.fn(), removeListener: jest.fn() },
      }));
      jest.doMock('../main/lib/paths', () => ({
        getDataDir: (): string => '/data',
      }));
      jest.doMock('../main/lib/install-identity', () => ({
        getInstallId: (): Promise<string> =>
          Promise.resolve('9A6D8C20-CEAA-491E-8AA2-39A69A504704'),
      }));
      jest.doMock('../main/lib/installation-generation', () => ({
        readInstallationGeneration: (): Promise<number> => Promise.resolve(1),
      }));
      jest.doMock('../main/lib/web-contents-send', () => ({
        sendToWebContents: jest.fn(),
      }));
      jest.doMock('../main/lib/workspace-memory-binding-events', () => ({
        onWorkspaceMemoryBindingChanged: (): (() => void) => noop,
      }));
      jest.doMock('../main/lib/canopy-cloud-account-store', () => ({
        peekCanopyCloudAccount: (): object => ({
          account: { id: account },
          capabilities: ['memory-sync-v1'],
          authMode: 'oauth',
          credentialSource: 'oauth_desktop',
        }),
        subscribeCanopyCloudAccountChanges: (): (() => void) => noop,
      }));
      jest.doMock('../main/memory/local/change-events', () => ({
        broadcastLocalMemoryChanged: jest.fn(),
        retargetLocalMemoryWatches: jest.fn(),
      }));
      jest.doMock('../main/memory/local/scope-resolver', () => ({
        localMemoryScopeDir: (): string => '/data/memory',
        setLocalMemoryReplicaLocator: noop,
        resolveLocalMemoryScope: (scope: unknown): object => ({
          scope,
          location: 'device-local',
        }),
      }));
      jest.doMock('../main/memory/local/replica-hooks', () => {
        class LocalMemoryReplicaUnavailableError extends Error {}
        class LocalMemoryNoteUnsyncableError extends Error {}
        return {
          LocalMemoryReplicaUnavailableError,
          LocalMemoryNoteUnsyncableError,
          setLocalMemoryReplicaHooks: noop,
          setLocalMemoryRoutingGate: noop,
          localMemoryRoutingAccount: (): null => null,
          localMemoryRoutingSettled: (): Promise<void> => Promise.resolve(),
        };
      });
      // The real connection service over a fake transport: only the lease
      // handshake is faked, so caller keys, owners and admission are real.
      jest.doMock('@canopy/core-client', () => ({
        ...jest.requireActual<object>('@canopy/core-client'),
        createCanopyClientLease: (options: {
          client: unknown;
          onActive?: () => void;
        }): object => {
          let leaseState = 'idle';
          return {
            get client(): unknown {
              return options.client;
            },
            get state(): string {
              return leaseState;
            },
            lease: {},
            acquire: (): Promise<void> => {
              leaseState = 'active';
              options.onActive?.();
              return Promise.resolve();
            },
            release: (): Promise<void> => {
              leaseState = 'released';
              return Promise.resolve();
            },
            register: (): (() => void) => noop,
          };
        },
      }));
      jest.doMock('../main/canopy-runtime/electron-daemon-access', () => {
        const { createElectronDaemonConnectionService } = jest.requireActual<
          typeof ElectronDaemonConnectionModule
        >('../main/canopy-runtime/electron-daemon-connection');
        const attach = (signal: AbortSignal): Promise<unknown> => {
          state.attaches++;
          if (state.stallAttach)
            // A stalled setup: it settles only when its session gives up.
            return new Promise((_resolve, reject) =>
              signal.addEventListener(
                'abort',
                () => reject(new Error('Stalled setup closed.')),
                { once: true },
              ),
            );
          const abort = new AbortController();
          const session: Session = { abort, closes: 0, streams: [] };
          state.sessions.push(session);
          return Promise.resolve({
            signal: abort.signal,
            identity: {
              authorityId: 'local',
              profile: 'core',
              daemonEpoch: 'epoch-1',
            },
            manifest: { has: (): boolean => true },
            close: (): Promise<void> => {
              session.closes++;
              abort.abort();
              return Promise.resolve();
            },
            query: (op: string): Promise<unknown> =>
              Promise.resolve(
                op.startsWith('core.memory.sync.')
                  ? snapshot
                  : { results: [{ fileKey: 'daemon' }] },
              ),
            instruction: (): Promise<unknown> => Promise.resolve({}),
            openStream: (op: string): Promise<{ close: () => void }> => {
              const stream = { op, closes: 0 };
              session.streams.push(stream);
              return Promise.resolve({
                close: (): void => {
                  stream.closes++;
                },
              });
            },
          });
        };
        const service = createElectronDaemonConnectionService({
          enabled: true,
          authorityId: 'local',
          attach: attach as never,
        });
        dispose = (): Promise<void> => service.dispose();
        return {
          getElectronDaemonFilesContext: (): Promise<{
            authorityId: string;
          }> => Promise.resolve({ authorityId: 'local' }),
          getElectronDaemonConnections: (): typeof service => service,
          onElectronDaemonConnectionsDisposed: (): (() => void) => noop,
        };
      });
      sync = jest.requireActual<typeof sync>(
        '../main/lib/daemon-memory-sync-route',
      );
      tools = jest.requireActual<typeof tools>(
        '../main/lib/daemon-memory-tools-route',
      );
    });
  });
  afterAll(async () => {
    sync.detachMemorySync();
    await dispose();
    for (const path of [
      'electron',
      '../main/lib/paths',
      '../main/lib/install-identity',
      '../main/lib/installation-generation',
      '../main/lib/web-contents-send',
      '../main/lib/workspace-memory-binding-events',
      '../main/lib/canopy-cloud-account-store',
      '../main/memory/local/change-events',
      '../main/memory/local/scope-resolver',
      '../main/memory/local/replica-hooks',
      '@canopy/core-client',
      '../main/canopy-runtime/electron-daemon-access',
    ])
      jest.dontMock(path);
    sync = RELEASED;
    tools = RELEASED;
    dispose = RELEASED;
  });

  function search(): Promise<unknown> {
    return tools.searchMemoryInDaemon(
      { scope: {}, query: 'q' },
      {
        requestId: 'search',
        caller: CALLER,
        signal: new AbortController().signal,
        metadata: {},
      },
      () => Promise.resolve({ results: [{ fileKey: 'in-process' }] } as never),
    );
  }

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
  });
  afterEach(async () => {
    sync.detachMemorySync();
    state.stallAttach = false;
    await flush();
    jest.useRealTimers();
  });

  it('never holds a memory tools call on its live session behind a stalled memory sync setup', async () => {
    await expect(search()).resolves.toEqual({
      results: [{ fileKey: 'daemon' }],
    });
    // From here any new connection setup stalls.
    state.stallAttach = true;
    sync.attachMemorySync();
    jest.advanceTimersByTime(1);
    await flush();
    let answered: unknown;
    void search().then((value) => {
      answered = value;
    });
    await flush();
    expect(answered).toEqual({ results: [{ fileKey: 'daemon' }] });
  });

  it('opens one connection for memory tools and memory sync, and stopping sync closes only its stream', async () => {
    await expect(search()).resolves.toEqual({
      results: [{ fileKey: 'daemon' }],
    });
    const [session] = state.sessions;
    const before = session?.streams.length ?? 0;
    sync.attachMemorySync();
    jest.advanceTimersByTime(1);
    await flush();
    // Exactly one socket: sync's events stream rides tools' session.
    expect(state.attaches).toBe(1);
    expect(state.sessions).toHaveLength(1);
    const opened = session?.streams.slice(before) ?? [];
    expect(opened.map((s) => s.op)).toEqual(['core.memory.sync.events']);
    // Stopping sync closes only its stream; tools keep the session.
    sync.detachMemorySync();
    await flush();
    expect(opened[0]?.closes).toBe(1);
    expect(session?.closes).toBe(0);
    expect(session?.abort.signal.aborted).toBe(false);
    await expect(search()).resolves.toEqual({
      results: [{ fileKey: 'daemon' }],
    });
    expect(state.attaches).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// CAN-9910 O6: background consolidation runs on core-daemon only. Electron
// main keeps no scheduler and no in-process consolidation engine, so with the
// daemon down nothing in main consolidates memory (fails closed).
// ---------------------------------------------------------------------------
describe('main runs no background memory consolidation (CAN-9910 O6)', () => {
  it('G9: main has no consolidation scheduler and never runs the consolidation engine itself', async () => {
    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const localDir = join(__dirname, '..', 'main', 'memory', 'local');
    const files = (await fsPromises.readdir(localDir)).filter((name) =>
      name.endsWith('.ts'),
    );
    expect(files).not.toContain('consolidation-scheduler.ts');
    expect(files).not.toContain('rebuild.ts');
    for (const name of files) {
      const source = await fsPromises.readFile(join(localDir, name), 'utf8');
      expect([name, /\brunMemoryConsolidation\b/.test(source)]).toEqual([
        name,
        false,
      ]);
      expect([name, /runDeviceLocalConsolidation\b/.test(source)]).toEqual([
        name,
        false,
      ]);
    }
    const index = await fsPromises.readFile(
      join(__dirname, '..', 'main', 'index.ts'),
      'utf8',
    );
    expect(index).not.toMatch(/ConsolidationScheduler/);
  });
});

// ---------------------------------------------------------------------------
// CAN-9910: org-memory:feedback-get routes exclusively to core-daemon via
// core.memory.orgFeedback.get on darwin, linux, and win32. Fails closed with
// typed refusals and typed unconfirmed outcomes on lost reply, lapsed lease,
// outcomeUnknown, or post-dispatch cancellation; zero in-process fallback.
// ---------------------------------------------------------------------------
describe('org-memory:feedback-get routed to core-daemon (CAN-9910)', () => {
  releaseIsolatedRegistriesAfterAll();
  const ORG = '11111111-1111-4111-8111-111111111111';
  const SEARCH_ID = '55555555-5555-4555-8555-555555555555';
  const FACT_ID = '66666666-6666-4666-8666-666666666666';

  interface RouteHarness {
    platform: 'darwin' | 'linux' | 'win32' | null;
    latched: boolean;
    accountId: string | null;
    apiKey: string;
    cold: boolean;
    publicStateRead: 'ok' | 'unavailable';
    guest: boolean;
    sessionExpired: boolean;
    admitted: string | undefined;
    admissionDelayMs: number;
    admissionRefused: boolean;
    hasCloudRoute: boolean;
    otherRoot: boolean;
    hostUnavailable: boolean;
    offersOp: boolean;
    adoptGrantsOp: boolean;
    ownerAdoptions: number;
    sessionAbort: AbortController;
    queryImpl: (
      op: string,
      params: unknown,
      options: { signal?: AbortSignal; metadata?: Record<string, unknown> },
    ) => Promise<unknown>;
    callers: unknown[];
    getOwnerSignals: AbortSignal[];
    sent: Array<{
      op: string;
      params: unknown;
      options: { signal?: AbortSignal; metadata?: Record<string, unknown> };
    }>;
    fallbacks: Array<{ consumer: string; reason: string }>;
  }

  function makeHarness(): RouteHarness {
    return {
      platform: 'linux',
      latched: false,
      accountId: 'acct-1',
      apiKey: 'key-1',
      cold: false,
      publicStateRead: 'ok',
      guest: false,
      sessionExpired: false,
      admitted: 'acct-1',
      admissionDelayMs: 0,
      admissionRefused: false,
      hasCloudRoute: true,
      otherRoot: false,
      hostUnavailable: false,
      offersOp: true,
      adoptGrantsOp: true,
      ownerAdoptions: 0,
      sessionAbort: new AbortController(),
      queryImpl: () =>
        Promise.resolve({
          feedback: {
            rating: 'like',
            comment: 'helpful',
            createdAt: '2026-12-18T10:00:00.000Z',
          },
          canSubmit: false,
        }),
      callers: [],
      getOwnerSignals: [],
      sent: [],
      fallbacks: [],
    };
  }

  let h: RouteHarness = makeHarness();
  let invokeIpc: (request: unknown) => Promise<unknown> = RELEASED;
  let callRoute: (
    request: {
      organizationExternalId: string;
      searchId: string;
      factId: string;
    },
    options?: { signal?: AbortSignal },
  ) => Promise<unknown> = RELEASED;
  let ClientError: typeof CanopyClientError = RELEASED;
  let admissionTimeoutMs = 0;
  let cloudRetryBudgetMs = 0;
  const sameRoot = join(tmpdir(), 'org-memory-same-root');

  function applyHarness(next: RouteHarness): void {
    h = next;
  }

  beforeAll(async () => {
    applyHarness(makeHarness());

    const MOCKED = [
      '../main/lib/daemon-mcp-curated-route',
      '../main/canopy-runtime/electron-daemon-access',
      '../main/canopy-runtime/electron-daemon-health',
      '../main/canopy-runtime/electron-daemon-owner',
      '../main/lib/paths',
      '../main/ipc/register',
      '../main/canopy-runtime/electron-daemon-runtime-client',
      '../main/canopy-cloud/session-status',
      '../main/lib/canopy-cloud-account-store',
    ];

    try {
      jest.resetModules();
      await jest.isolateModulesAsync(async () => {
        const actualStore = jest.requireActual<Record<string, unknown>>(
          '../main/lib/canopy-cloud-account-store',
        );
        const actualRuntimeClient = jest.requireActual<Record<string, unknown>>(
          '../main/canopy-runtime/electron-daemon-runtime-client',
        );

        const registered = new Map<
          string,
          (event: unknown, ...args: unknown[]) => Promise<unknown>
        >();

        jest.doMock('../main/lib/daemon-mcp-curated-route', () => ({
          daemonHostPlatform: (): 'darwin' | 'linux' | 'win32' | null =>
            h.platform,
        }));
        jest.doMock('../main/canopy-runtime/electron-daemon-owner', () => ({
          getDaemonOwnerSession: (): Promise<unknown> => {
            h.ownerAdoptions += 1;
            if (h.adoptGrantsOp) h.offersOp = true;
            return Promise.resolve({
              signal: h.sessionAbort.signal,
              close: (): Promise<void> => Promise.resolve(),
            });
          },
        }));
        jest.doMock('../main/canopy-runtime/electron-daemon-access', () => ({
          getElectronDaemonFilesContext: (): Promise<{
            authorityId: string;
            canonicalDataRoot: string;
          }> =>
            h.hostUnavailable
              ? Promise.reject(new Error('host missing'))
              : Promise.resolve({
                  authorityId: 'local',
                  canonicalDataRoot: h.otherRoot
                    ? join(tmpdir(), 'org-memory-foreign-root')
                    : sameRoot,
                }),
          isAdmittedAnotherBuildDaemon: (): boolean => false,
          onElectronDaemonLeaseActive: (): (() => void) => (): void =>
            undefined,
          getElectronDaemonConnections: (): {
            get: (
              caller: unknown,
              ownerSignal: AbortSignal,
            ) => Promise<{
              signal: AbortSignal;
              close: () => Promise<void>;
              client: {
                signal: AbortSignal;
                manifest: { has: (kind: string, name: string) => boolean };
                query: (
                  op: string,
                  params: unknown,
                  options: {
                    signal?: AbortSignal;
                    metadata?: Record<string, unknown>;
                  },
                ) => Promise<unknown>;
              };
            }>;
          } => ({
            get: (caller: unknown, ownerSignal: AbortSignal) => {
              h.callers.push(caller);
              h.getOwnerSignals.push(ownerSignal);
              const offered = h.offersOp;
              return Promise.resolve({
                signal: h.sessionAbort.signal,
                close: (): Promise<void> => Promise.resolve(),
                client: {
                  signal: h.sessionAbort.signal,
                  manifest: {
                    has: (kind: string, name: string): boolean =>
                      offered &&
                      kind === 'operations' &&
                      name === 'core.memory.orgFeedback.get',
                  },
                  query: (
                    op: string,
                    params: unknown,
                    options: {
                      signal?: AbortSignal;
                      metadata?: Record<string, unknown>;
                    },
                  ): Promise<unknown> => {
                    h.sent.push({ op, params, options });
                    return h.queryImpl(op, params, options);
                  },
                },
              });
            },
          }),
          onElectronDaemonConnectionsDisposed: (): (() => void) => (): void =>
            undefined,
        }));
        jest.doMock('../main/canopy-runtime/electron-daemon-health', () => ({
          getElectronDaemonHealth: (): {
            getHold: () => 'none';
            isLatched: () => boolean;
            setConsumerEnabled: () => void;
            noteFallback: (consumer: unknown, reason: unknown) => void;
          } => ({
            getHold: (): 'none' => 'none',
            isLatched: (): boolean => h.latched,
            setConsumerEnabled: (): void => undefined,
            noteFallback: (consumer: unknown, reason: unknown): void => {
              if (typeof consumer === 'string' && typeof reason === 'string') {
                h.fallbacks.push({ consumer, reason });
              }
            },
          }),
        }));
        jest.doMock('../main/lib/paths', () => ({
          getDataDir: (): string => sameRoot,
          isSameDataRoot: (
            daemonRoot: string,
            dataDir: string,
          ): Promise<boolean> => Promise.resolve(daemonRoot === dataDir),
        }));
        jest.doMock('../main/ipc/register', () => ({
          registerIpcHandler: (
            channel: string,
            handler: (event: unknown, ...args: unknown[]) => Promise<unknown>,
          ): void => {
            registered.set(channel, handler);
          },
        }));
        jest.doMock(
          '../main/canopy-runtime/electron-daemon-runtime-client',
          () => ({
            ...actualRuntimeClient,
            getDaemonDomainRoute: (): {
              admissionIdentity: () => Promise<string | undefined>;
              admissionRefused: () => boolean;
            } | null =>
              h.hasCloudRoute
                ? {
                    admissionIdentity: (): Promise<string | undefined> =>
                      h.admissionDelayMs > 0
                        ? new Promise((resolve) => {
                            const admitted = h.admitted;
                            setTimeout(
                              () => resolve(admitted),
                              h.admissionDelayMs,
                            );
                          })
                        : Promise.resolve(h.admitted),
                    admissionRefused: (): boolean => h.admissionRefused,
                  }
                : null,
          }),
        );
        jest.doMock('../main/canopy-cloud/session-status', () => ({
          isCanopyCloudSessionExpired: (): boolean => h.sessionExpired,
        }));
        jest.doMock('../main/lib/canopy-cloud-account-store', () => ({
          ...actualStore,
          peekCanopyCloudAccountId: (): string | null | undefined =>
            h.cold ? undefined : h.accountId,
          peekCanopyCloudAccount: (): {
            account: { id: string };
            apiKey: string;
            authMode: 'guest' | 'oauth';
            credentialSource: 'guest' | 'oauth_desktop';
          } | null =>
            h.cold || h.accountId === null
              ? null
              : {
                  account: { id: h.accountId },
                  apiKey: h.apiKey,
                  authMode: h.guest ? 'guest' : 'oauth',
                  credentialSource: h.guest ? 'guest' : 'oauth_desktop',
                },
          readCanopyCloudAccountWithStatus: (): Promise<
            | {
                status: 'ok';
                entry: {
                  account: { id: string };
                  apiKey: string;
                  authMode: 'guest' | 'oauth';
                  credentialSource: 'guest' | 'oauth_desktop';
                } | null;
              }
            | { status: 'unavailable'; error: Error }
          > =>
            Promise.resolve(
              h.publicStateRead === 'ok'
                ? {
                    status: 'ok',
                    entry:
                      h.accountId === null
                        ? null
                        : {
                            account: { id: h.accountId },
                            apiKey: h.apiKey,
                            authMode: h.guest ? 'guest' : 'oauth',
                            credentialSource: h.guest
                              ? 'guest'
                              : 'oauth_desktop',
                          },
                  }
                : {
                    status: 'unavailable',
                    error: new Error('secure storage unavailable'),
                  },
            ),
        }));

        const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
        const { CanopyClientError: IsolatedClientError } =
          await import('@canopy/core-client');
        const { registerOrgMemoryHandlers } =
          await import('../main/ipc/org-memory');
        const { getOrgMemoryFeedbackInDaemon } =
          await import('../main/lib/daemon-org-memory-feedback-route');
        ({ DAEMON_ACCOUNT_ADMISSION_TIMEOUT_MS: admissionTimeoutMs } =
          await import('../main/canopy-cloud/daemon-account-route'));
        ({ ORG_MEMORY_FEEDBACK_CLOUD_RETRY_BUDGET_MS: cloudRetryBudgetMs } =
          await import('@canopy/protocol/canopy-core'));

        registerOrgMemoryHandlers({
          instruction: jest.fn(),
        } as never);
        const handler = registered.get(IPC_CHANNELS.orgMemoryFeedbackGet);
        if (!handler) throw new Error('org-memory:feedback-get not registered');

        invokeIpc = (request: unknown): Promise<unknown> =>
          handler({}, request);
        callRoute = getOrgMemoryFeedbackInDaemon;
        ClientError = IsolatedClientError;
      });
    } finally {
      for (const path of MOCKED) jest.dontMock(path);
    }
  });

  beforeEach(() => {
    applyHarness(makeHarness());
  });

  afterAll(() => {
    invokeIpc = RELEASED;
    callRoute = RELEASED;
    ClientError = RELEASED;
  });

  it('routes org-memory:feedback-get to core-daemon on darwin, linux, and win32 with pinned account and proven memory-reads session', async () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const next = makeHarness();
      next.platform = platform;
      applyHarness(next);
      await expect(
        invokeIpc({
          organizationExternalId: ORG.toUpperCase(),
          searchId: SEARCH_ID.toUpperCase(),
          factId: FACT_ID.toUpperCase(),
        }),
      ).resolves.toEqual({
        feedback: {
          rating: 'like',
          comment: 'helpful',
          createdAt: '2026-12-18T10:00:00.000Z',
        },
        canSubmit: false,
      });
      expect(h.callers).toEqual([
        expect.objectContaining({
          clientInstanceId: 'electron-main:memory-reads',
          grants: ['core.memory.read'],
        }),
      ]);
      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]?.op).toBe('core.memory.orgFeedback.get');
      expect(h.sent[0]?.params).toEqual({
        organizationExternalId: ORG,
        searchId: SEARCH_ID,
        factId: FACT_ID,
      });
      expect(h.sent[0]?.options.metadata).toMatchObject({
        expectedCloudAccountId: 'acct-1',
      });
    }
  });

  it('reattaches through owner handover when a relaunched desktop initially opens an ordinary session', async () => {
    const next = makeHarness();
    next.offersOp = false;
    next.adoptGrantsOp = true;
    applyHarness(next);
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: SEARCH_ID,
        factId: FACT_ID,
      }),
    ).resolves.toEqual({
      feedback: {
        rating: 'like',
        comment: 'helpful',
        createdAt: '2026-12-18T10:00:00.000Z',
      },
      canSubmit: false,
    });
    expect(next.ownerAdoptions).toBe(1);
    expect(next.sent).toHaveLength(1);
  });

  it('keeps legacy pre-validation and confirmed sign-out/guest compatibility without calling daemon', async () => {
    await expect(
      invokeIpc({
        organizationExternalId: undefined,
        searchId: SEARCH_ID,
        factId: FACT_ID,
      }),
    ).resolves.toEqual({ feedback: null, canSubmit: false });
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: 'not-a-uuid',
        factId: FACT_ID,
      }),
    ).resolves.toEqual({ feedback: null, canSubmit: false });
    // UUID-shaped invalid variant fails strict isUuid at IPC ingress without acquiring daemon.
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: '11111111-1111-4111-7111-111111111111',
        factId: FACT_ID,
      }),
    ).resolves.toEqual({ feedback: null, canSubmit: false });
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: '../traversal',
        factId: FACT_ID,
      }),
    ).rejects.toThrow();
    expect(h.sent).toHaveLength(0);

    // Confirmed signed-out and guest return empty without calling daemon or logging IPC defect,
    // even when daemon health is latched.
    for (const mutate of [
      (target: RouteHarness): void => {
        target.accountId = null;
      },
      (target: RouteHarness): void => {
        target.accountId = null;
        target.latched = true;
      },
      (target: RouteHarness): void => {
        target.guest = true;
        target.latched = true;
      },
    ]) {
      const next = makeHarness();
      mutate(next);
      applyHarness(next);
      await expect(
        invokeIpc({
          organizationExternalId: ORG,
          searchId: SEARCH_ID,
          factId: FACT_ID,
        }),
      ).resolves.toEqual({ feedback: null, canSubmit: false });
      expect(next.callers).toHaveLength(0);
      expect(next.sent).toHaveLength(0);
    }
  });

  it('fails closed before dispatch on outages, foreign root, unreadable cold storage, expired session, or unadmitted daemon', async () => {
    const cases: Array<{
      label: string;
      mutate: (target: RouteHarness) => void;
      expectedKind: string;
    }> = [
      {
        label: 'unknown platform',
        mutate: (target) => {
          target.platform = null;
        },
        expectedKind: 'unavailable',
      },
      {
        label: 'latched daemon health',
        mutate: (target) => {
          target.latched = true;
        },
        expectedKind: 'unavailable',
      },
      {
        label: 'cold cache unreadable',
        mutate: (target) => {
          target.cold = true;
          target.publicStateRead = 'unavailable';
        },
        expectedKind: 'unavailable',
      },
      {
        label: 'host unavailable',
        mutate: (target) => {
          target.hostUnavailable = true;
        },
        expectedKind: 'unavailable',
      },
      {
        label: 'foreign data root',
        mutate: (target) => {
          target.otherRoot = true;
        },
        expectedKind: 'unavailable',
      },
      {
        label: 'operation unoffered even after owner adoption',
        mutate: (target) => {
          target.offersOp = false;
          target.adoptGrantsOp = false;
        },
        expectedKind: 'capability_unavailable',
      },
      {
        label: 'unadmitted account',
        mutate: (target) => {
          target.admitted = undefined;
        },
        expectedKind: 'unavailable',
      },
      {
        label: 'admitted different account',
        mutate: (target) => {
          target.admitted = 'acct-other';
        },
        expectedKind: 'failed_precondition',
      },
      {
        label: 'expired session refused',
        mutate: (target) => {
          target.admitted = undefined;
          target.admissionRefused = true;
          target.sessionExpired = true;
        },
        expectedKind: 'unauthenticated',
      },
    ];

    for (const testCase of cases) {
      const next = makeHarness();
      testCase.mutate(next);
      applyHarness(next);
      await expect(
        invokeIpc({
          organizationExternalId: ORG,
          searchId: SEARCH_ID,
          factId: FACT_ID,
        }),
      ).rejects.toMatchObject({
        payload: { kind: testCase.expectedKind },
      });
      expect(h.sent).toHaveLength(0);
    }
  });

  it('refuses post-dispatch account switch, warm or deferred cold-cache key replacement, and capability_unavailable without falling back', async () => {
    // Account switch while in flight
    const hSwitch = makeHarness();
    hSwitch.queryImpl = (): Promise<unknown> => {
      hSwitch.accountId = 'acct-2';
      return Promise.resolve({ feedback: null, canSubmit: true });
    };
    applyHarness(hSwitch);
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: SEARCH_ID,
        factId: FACT_ID,
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });

    // Same account, replaced API key while in flight
    const hKey = makeHarness();
    hKey.queryImpl = (): Promise<unknown> => {
      hKey.apiKey = 'key-2';
      return Promise.resolve({ feedback: null, canSubmit: true });
    };
    applyHarness(hKey);
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: SEARCH_ID,
        factId: FACT_ID,
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });

    // Deferred cold-cache migration: cache starts cold, same account replaces key in flight
    const hColdReplace = makeHarness();
    hColdReplace.cold = true;
    hColdReplace.queryImpl = (): Promise<unknown> => {
      hColdReplace.cold = false;
      hColdReplace.apiKey = 'key-replaced-while-cold';
      return Promise.resolve({ feedback: null, canSubmit: true });
    };
    applyHarness(hColdReplace);
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: SEARCH_ID,
        factId: FACT_ID,
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });

    // Same account, replaced API key while in flight (even if old key gets 401)
    const hKeyReject = makeHarness();
    hKeyReject.queryImpl = (): Promise<unknown> => {
      hKeyReject.apiKey = 'key-3';
      return Promise.reject(
        new ClientError({
          kind: 'unauthenticated',
          message: 'old key expired',
          retry: { kind: 'never' },
        }),
      );
    };
    applyHarness(hKeyReject);
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: SEARCH_ID,
        factId: FACT_ID,
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', retry: { kind: 'never' } },
    });

    // Daemon without the operation refuses capability_unavailable (never falls back)
    const hCap = makeHarness();
    hCap.queryImpl = (): Promise<unknown> =>
      Promise.reject(
        new ClientError({
          kind: 'capability_unavailable',
          message: 'not offered',
          retry: { kind: 'never' },
        }),
      );
    applyHarness(hCap);
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: SEARCH_ID,
        factId: FACT_ID,
      }),
    ).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable', retry: { kind: 'never' } },
    });
  });

  it('leaves core-daemon its full Cloud retry budget after a slow successful admission, so a valid third attempt still answers', async () => {
    expect(admissionTimeoutMs).toBeGreaterThan(0);
    expect(cloudRetryBudgetMs).toBeGreaterThan(0);
    jest.useFakeTimers();
    try {
      const next = makeHarness();
      // Admission succeeds just inside its own launch budget.
      next.admissionDelayMs = admissionTimeoutMs - 1;
      let dispatchedAt = 0;
      // core-daemon answers just inside its worst-case Cloud window: three
      // timed-out attempts and two maximum Retry-After waits, then success.
      next.queryImpl = (_op, _params, options): Promise<unknown> => {
        dispatchedAt = Date.now();
        return new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => resolve({ feedback: null, canSubmit: true }),
            cloudRetryBudgetMs - 1,
          );
          options.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(options.signal?.reason as Error);
            },
            { once: true },
          );
        });
      };
      applyHarness(next);

      const outcome = expect(
        callRoute({
          organizationExternalId: ORG,
          searchId: SEARCH_ID,
          factId: FACT_ID,
        }),
      ).resolves.toEqual({ feedback: null, canSubmit: true });
      await jest.advanceTimersByTimeAsync(
        admissionTimeoutMs + cloudRetryBudgetMs,
      );
      await outcome;

      expect(next.sent).toHaveLength(1);
      // The deadline core-daemon receives still covers its whole Cloud
      // window measured from dispatch, after admission consumed its share.
      const deadlineAt = Date.parse(
        String(next.sent[0]?.options.metadata?.deadlineAt),
      );
      expect(deadlineAt - dispatchedAt).toBeGreaterThanOrEqual(
        cloudRetryBudgetMs,
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('maps lost reply, lapsed lease, outcomeUnknown, and post-dispatch cancel to the typed unconfirmed outcome without passing callerSignal to connections.get', async () => {
    // 0. Protocol error schema accepts core.runtime.outcomeUnknown on the wire.
    const { CORE_MEMORY_ORG_FEEDBACK_QUERY_DEFINITIONS } =
      await import('@canopy/protocol/canopy-core');
    const errorSchema =
      CORE_MEMORY_ORG_FEEDBACK_QUERY_DEFINITIONS['core.memory.orgFeedback.get']
        .error;
    expect(
      errorSchema.safeParse({
        kind: 'unavailable',
        code: 'core.runtime.outcomeUnknown',
        message: 'deadline elapsed',
        retry: { kind: 'same_request' },
      }).success,
    ).toBe(true);

    // 1. Lost reply: session closes while query is in flight
    const hLost = makeHarness();
    hLost.queryImpl = (): Promise<unknown> => {
      hLost.sessionAbort.abort(new Error('socket closed'));
      return Promise.reject(new Error('socket closed'));
    };
    applyHarness(hLost);
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: SEARCH_ID,
        factId: FACT_ID,
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        details: { reason: 'outcome_unconfirmed' },
        retry: { kind: 'same_request' },
      },
    });
    expect(hLost.fallbacks).toEqual([
      { consumer: 'memory_reads', reason: 'connection_lost' },
    ]);

    // 2. Lapsed lease in flight (code-free not_found from control plane)
    const hLease = makeHarness();
    hLease.queryImpl = (): Promise<unknown> =>
      Promise.reject(
        new ClientError({
          kind: 'not_found',
          message: 'This operation requires a live client lease.',
          retry: { kind: 'never' },
        }),
      );
    applyHarness(hLease);
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: SEARCH_ID,
        factId: FACT_ID,
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        details: { reason: 'outcome_unconfirmed' },
        retry: { kind: 'same_request' },
      },
    });

    // 3. Dispatcher outcomeUnknown after dispatch
    const hUnknown = makeHarness();
    hUnknown.queryImpl = (): Promise<unknown> =>
      Promise.reject(
        new ClientError({
          kind: 'unavailable',
          code: 'core.runtime.outcomeUnknown',
          message: 'deadline elapsed',
          retry: { kind: 'same_request' },
        }),
      );
    applyHarness(hUnknown);
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: SEARCH_ID,
        factId: FACT_ID,
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        details: { reason: 'outcome_unconfirmed' },
        retry: { kind: 'same_request' },
      },
    });

    // 3b. Post-dispatch RPC client deadline_exceeded maps to unconfirmed outcome.
    const hDeadline = makeHarness();
    hDeadline.queryImpl = (): Promise<unknown> =>
      Promise.reject(
        new ClientError({
          kind: 'deadline_exceeded',
          message: 'rpc deadline elapsed',
          retry: { kind: 'same_request' },
        }),
      );
    applyHarness(hDeadline);
    await expect(
      invokeIpc({
        organizationExternalId: ORG,
        searchId: SEARCH_ID,
        factId: FACT_ID,
      }),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        details: { reason: 'outcome_unconfirmed' },
        retry: { kind: 'same_request' },
      },
    });

    // 4. Post-dispatch caller cancellation (and callerSignal never passed to connections.get)
    const hCancel = makeHarness();
    const callerAbort = new AbortController();
    hCancel.queryImpl = (_op, _params, opts): Promise<unknown> =>
      new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
        callerAbort.abort();
      });
    applyHarness(hCancel);
    await expect(
      callRoute(
        {
          organizationExternalId: ORG,
          searchId: SEARCH_ID,
          factId: FACT_ID,
        },
        { signal: callerAbort.signal },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'cancelled',
        details: { reason: 'outcome_unconfirmed' },
        retry: { kind: 'same_request' },
      },
    });
    expect(hCancel.getOwnerSignals).toHaveLength(1);
    expect(hCancel.getOwnerSignals[0]).not.toBe(callerAbort.signal);
    expect(hCancel.getOwnerSignals[0]?.aborted).toBe(false);
  });

  it('removes getOrgMemoryFeedback from Electron main memory-client so no in-process fallback remains', async () => {
    const fsPromises =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    const source = await fsPromises.readFile(
      join(__dirname, '..', 'main', 'memory', 'memory-client.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/\bgetOrgMemoryFeedback\b/);
  });
});
