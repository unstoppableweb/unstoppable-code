import type * as NodeFsPromises from 'node:fs/promises';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { CanopyHandlerContext, RuntimeModule } from '@canopy/core-runtime';
import { withHistoryWorkspaceQueue } from '@canopy/core-runtime/node/chat/history-writes';
import { ChatStateV2Backend } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-backend';
import { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import type * as CoreStorage from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_HISTORY_RECORD_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';
import { createDaemonChatHistoryRecordsModule } from '../../../../../../core-daemon/src/chat-host-history-records';
import { createDaemonChatHistoryWritesModule } from '../../../../../../core-daemon/src/chat-host-history-writes';
import { createDaemonChatStandaloneModule } from '../../../../../../core-daemon/src/chat-host-standalone';

const WORKSPACE = 'ws-legacy';
const CHAT = 'chat-1';
const MIGRATE = 'core.chat.history.migrate';
const PAGE = 'core.chat.history.records.page';
const OLD = '{"legacy":true}';
const NEWER = '{"newer":"yes"}';
const FAILED = { payload: { code: 'core.chat.history.writeFailed' } };

const desktop: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main:chat-history',
  interfaceKind: 'desktop',
  authorityId: 'local-desktop',
  grants: ['core.chat.read', 'core.chat.write'],
  dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
};
const untrusted: CanopyCallerDescriptor = { ...desktop };
delete untrusted.dispatchTagPrincipal;

function call(
  module: RuntimeModule,
  kind: 'queries' | 'instructions',
  name: string,
  params: unknown,
  caller = desktop,
): Promise<unknown> {
  const found = module.handlers[kind][name];
  if (!found) throw new Error(`Missing handler ${name}`);
  const context = {
    requestId: 'chat-history-legacy',
    caller,
    metadata: { idempotencyKey: `key-${Math.random()}` },
    signal: new AbortController().signal,
  } as Partial<CanopyHandlerContext> as CanopyHandlerContext;
  return Promise.resolve(Reflect.apply(found, undefined, [params, context]));
}

export function registerChatHistoryLegacySuite(): void {
  describe('legacy chat history on core-daemon (CAN-9908)', () => {
    const rows = jest.requireActual<typeof CoreStorage>(
      '@canopy/core-runtime/storage',
    ).STORAGE_OWNERSHIP;
    const realFs =
      jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
    let dataRoot = '';
    const chatDir = (): string =>
      join(dataRoot, 'workspaces', WORKSPACE, 'chat-history', CHAT);
    const source = (): string =>
      join(dataRoot, 'standalone-chat', 'default', 'history', CHAT);
    const from = (name = 'conversation.json'): string => join(source(), name);
    const to = (name = 'conversation.json'): string => join(chatDir(), name);
    const write = (
      name: string,
      params: object,
      caller?: CanopyCallerDescriptor,
    ): Promise<unknown> =>
      call(
        createDaemonChatHistoryWritesModule({
          dataRoot,
          admitScopeWrite: (_scope, run) => run(),
          ownershipRows: rows,
        }),
        'instructions',
        name,
        { workspaceId: WORKSPACE, ...params },
        caller,
      );
    const migrate = (): Promise<unknown> =>
      write(MIGRATE, { legacyId: 'default', chatId: CHAT });

    beforeEach(async () => {
      dataRoot = await realpath(await mkdtemp(join(tmpdir(), 'c9908-h-')));
      await mkdir(source(), { recursive: true });
      await writeFile(from(), OLD);
    });
    afterEach(async () => {
      jest.restoreAllMocks();
      await rm(dataRoot, { recursive: true, force: true });
    });

    test('a chat an older version stored is read with its plugins, without a field that cannot be read, and its file is not written', async () => {
      const meta = {
        id: CHAT,
        description: 'An April chat',
        createdAt: '2026-04-01T00:00:00.000Z',
        archived: true,
      };
      const refs = {
        skillRefs: [{ sourceId: 'builtin:app', skillName: 'review' }],
        pluginRefs: [{ marketplaceId: 'market', pluginName: 'plugin' }],
      };
      const stored = JSON.stringify({
        version: 1,
        ...meta,
        messageCount: -1,
        pluginSelections: { ...refs, bundleIds: ['kit-1', 'kit-2'] },
      });
      await mkdir(chatDir(), { recursive: true });
      await writeFile(to('meta.json'), stored);
      const page = CORE_CHAT_HISTORY_RECORD_QUERY_DEFINITIONS[
        PAGE
      ].result.parse(
        await call(
          createDaemonChatHistoryRecordsModule(dataRoot),
          'queries',
          PAGE,
          {
            scope: {
              workspaceId: WORKSPACE,
              worktreeId: COWORK_HOME_WORKTREE_ID,
            },
            view: 'metadata',
          },
        ),
      );
      const pluginSelections = { ...refs, collectionIds: ['kit-1', 'kit-2'] };
      expect(page.records).toEqual([
        { chatId: CHAT, metadata: { version: 1, ...meta, pluginSelections } },
      ]);
      expect(await readFile(to('meta.json'), 'utf8')).toBe(stored);
    });

    test('retention keeps an expired archive until a resume has read it', async () => {
      const prompt = {
        id: 'home-prompt',
        role: 'user',
        timestamp: Date.parse('2024-12-31T00:00:00.000Z'),
        blocks: [{ type: 'text', text: 'Continue from home' }],
      };
      await mkdir(chatDir(), { recursive: true });
      await writeFile(
        join(chatDir(), 'conversation.json'),
        JSON.stringify({
          version: 1,
          projectId: WORKSPACE,
          chatId: CHAT,
          archivedAt: '2025-01-01T00:00:00.000Z',
          tab: {
            id: CHAT,
            title: 'Expired',
            createdAt: '2024-12-31T00:00:00.000Z',
            messages: [prompt],
          },
        }),
      );
      await writeFile(
        join(dataRoot, 'workspaces', WORKSPACE, 'workspace.json'),
        JSON.stringify({
          version: 1,
          type: 'cowork',
          cowork: { archiveRetentionDays: 7 },
        }),
      );
      const repository = new ChatStateV2Repository({
        writerPrincipal: 'daemon',
        ownershipRows: rows,
      });
      const standalone = createDaemonChatStandaloneModule({
        dataRoot,
        getRepository: () => repository,
        admitScopeWrite: (_scope, run) => run(),
        ownershipRows: rows,
        now: () => Date.parse('2026-12-20T00:00:00.000Z'),
      });

      let init: Promise<unknown> | undefined;
      let keptMeanwhile: boolean | undefined;
      const load = Reflect.get(ChatStateV2Backend.prototype, 'state');
      const reading = jest
        .spyOn(ChatStateV2Backend.prototype, 'state')
        .mockImplementationOnce(async function (
          this: ChatStateV2Backend,
          ...args: Parameters<typeof load>
        ) {
          const queueFree = await Promise.race([
            withHistoryWorkspaceQueue(dataRoot, WORKSPACE, () =>
              Promise.resolve(true),
            ),
            new Promise<boolean>((resolve) =>
              setTimeout(() => resolve(false), 0),
            ),
          ]);
          init = call(standalone, 'instructions', 'core.chat.standalone.init', {
            projectId: WORKSPACE,
          });
          const pruned = init.catch(() => undefined);
          if (queueFree) await pruned;
          keptMeanwhile = await realFs.lstat(chatDir()).then(
            () => true,
            () => false,
          );
          return load.apply(this, args);
        });
      try {
        await expect(
          call(standalone, 'instructions', 'core.chat.history.archive.resume', {
            projectId: WORKSPACE,
            chatId: CHAT,
            mode: 'resume',
          }),
        ).resolves.toMatchObject({
          tab: { title: 'Expired', messages: [prompt] },
        });
        expect(keptMeanwhile).toBe(true);
        await expect(init).resolves.toMatchObject({ prunedLegacyCount: 1 });
        await expect(realFs.lstat(chatDir())).rejects.toMatchObject({
          code: 'ENOENT',
        });
      } finally {
        reading.mockRestore();
        await repository.drainAll();
      }
    });

    test.each([
      ['core.chat.history.scaffold', {}],
      ['core.chat.history.prune', {}],
      [MIGRATE, { legacyId: 'default', chatId: CHAT }],
    ])(
      '%s refuses a caller that is not the launching desktop',
      async (name, params) => {
        await expect(write(name, params, untrusted)).rejects.toMatchObject({
          payload: { kind: 'permission_denied' },
        });
        expect(await readdir(dataRoot)).toEqual(['standalone-chat']);
      },
    );

    (process.platform === 'win32' ? test.skip : test)(
      'migration refuses a source file swapped for a link after its check',
      async () => {
        const secret = join(dataRoot, 'secret.txt');
        await writeFile(secret, 'outside the history');
        const lstat = realFs.lstat.bind(realFs);
        let swapped = false;
        jest
          .spyOn(realFs, 'lstat')
          .mockImplementation(async (...args: Parameters<typeof lstat>) => {
            const seen = await lstat(...args);
            if (
              !swapped &&
              String(args[0]) === from() &&
              seen.isFile() &&
              (await readdir(chatDir()).catch(() => null))
            ) {
              swapped = true;
              await rm(from());
              await symlink(secret, from());
            }
            return seen;
          });
        await expect(migrate()).rejects.toMatchObject(FAILED);
        expect(swapped).toBe(true);
        expect(await readdir(chatDir())).toEqual([]);
      },
    );

    describe('a migration beside an older app that still writes', () => {
      const aroundPublish = (
        act: () => Promise<void>,
        when: 'before' | 'after' = 'after',
      ): void => {
        const link = realFs.link.bind(realFs);
        jest
          .spyOn(realFs, 'link')
          .mockImplementationOnce(async (...args: Parameters<typeof link>) => {
            if (when === 'before') await act();
            await link(...args);
            if (when === 'after') await act();
          });
      };

      test('copies a file that was added after its folder was listed on the next run', async () => {
        aroundPublish(() => writeFile(from('late.json'), NEWER));
        await expect(migrate()).rejects.toMatchObject(FAILED);
        await expect(migrate()).resolves.toEqual({ complete: true });
        expect(await readFile(to(), 'utf8')).toBe(OLD);
        expect(await readFile(to('late.json'), 'utf8')).toBe(NEWER);
      });

      test('keeps both versions when a file is changed after it was copied', async () => {
        const changed = '{"newer":"once more"}';
        aroundPublish(() => writeFile(from(), changed));
        await expect(migrate()).rejects.toMatchObject(FAILED);
        await expect(migrate()).resolves.toEqual({ complete: false });
        expect(await readFile(from(), 'utf8')).toBe(changed);
        expect(await readFile(to(), 'utf8')).toBe(OLD);
      });

      test('never replaces an archive file that appears during the copy', async () => {
        aroundPublish(() => writeFile(to(), 'someone else'), 'before');
        await expect(migrate()).resolves.toEqual({ complete: false });
        expect(await readFile(to(), 'utf8')).toBe('someone else');
        expect(await readdir(chatDir())).toEqual(['conversation.json']);
        expect(await readFile(from(), 'utf8')).toBe(OLD);
      });
    });

    test('migration flushes every copy and folder before it reports completion, and fails when a flush fails', async () => {
      const history = `workspaces/${WORKSPACE}/chat-history`;
      const flushed: string[] = [];
      let failing: string | undefined = history;
      const open = realFs.open.bind(realFs);
      jest
        .spyOn(realFs, 'open')
        .mockImplementation(async (...args: Parameters<typeof open>) => {
          const handle = await open(...args);
          const name = relative(dataRoot, String(args[0]))
            .replaceAll('\\', '/')
            .replace(/\.[0-9a-f-]{36}\.tmp$/, '.tmp');
          const sync = handle.sync.bind(handle);
          jest.spyOn(handle, 'sync').mockImplementation(async () => {
            if (name === failing) throw new Error('EIO: flush');
            await sync();
            flushed.push(name);
          });
          return handle;
        });
      await expect(migrate()).rejects.toMatchObject(FAILED);
      failing = undefined;
      flushed.length = 0;
      await rm(join(dataRoot, 'workspaces'), { recursive: true });
      await expect(migrate()).resolves.toEqual({ complete: true });
      expect(flushed).toEqual([
        `${history}/${CHAT}/conversation.json.tmp`,
        `${history}/${CHAT}`,
        history,
        `workspaces/${WORKSPACE}`,
        'workspaces',
        '',
      ]);
    });
  });
}
