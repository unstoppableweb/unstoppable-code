import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import type * as NodeFsPromises from 'node:fs/promises';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import {
  CHAT_CLOSE_LEGACY_REVOCATIONS_FILE,
  CHAT_CLOSE_PENDING_REVOCATIONS_FILE,
} from '@canopy/core-runtime/node/chat/archive-effects';
import { createPendingSecretRevocations } from '@canopy/core-runtime/node/chat/pending-secret-revocations';
import { stripPendingBind } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import { setChatScopeSealedStorageForTesting } from '@canopy/core-runtime/node/chat/storage/chat-scope-file-codec';
import { createWorkflowRecordSealer } from '@canopy/core-runtime/node/workflow/sealed-records';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { type WorkerPipelineOwnerResult } from '@canopy/protocol/canopy-core';
import { createPipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline/execution/owner-channel';
import {
  createDaemonChatCloseHooks,
  type DaemonChatCloseHooks,
} from '../chat-host-close-hooks';
import { type DaemonChatArchivePorts } from '../chat-host-archive';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  composeDaemonChatHost,
  DAEMON_CHAT_HOST_SEAMS,
  type DaemonChatHost,
  type DaemonChatHostSeams,
} from '../chat-host';
import { DAEMON_CHAT_LIFECYCLE_MODULE } from '../chat-host-lifecycle';
import { runWorkflowScopeHostWork } from '../chat-host-workflow-scopes';

const posix = process.platform === 'win32' ? describe.skip : describe;

const WORKSPACE_ID = 'ws-s28-lifecycle';
const WORKTREE_UUID = '00000000-0000-4000-8000-000000002801';
const WORKTREE_KEY = 'wt-s28-main';
const SCOPE = { projectId: WORKSPACE_ID, worktreeId: WORKTREE_UUID } as const;
const NOW = Date.parse('2026-12-11T16:00:00.000Z');

type Handler = (
  params: unknown,
  context: CanopyHandlerContext,
) => Promise<unknown>;
type Repository = NonNullable<ReturnType<DaemonChatHost['repository']>>;

function ledgerDaemonRows(): readonly StorageOwnershipRow[] {
  return STORAGE_OWNERSHIP.map((row): StorageOwnershipRow =>
    row.id === 'operation_ledger'
      ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
      : row,
  );
}

function allDaemonRows(): readonly StorageOwnershipRow[] {
  const ledger = ledgerDaemonRows();
  const agentIds = new Set<string>(AGENT_HOST_NAMESPACES);
  const existing = new Set<string>(ledger.map((row) => row.id));
  return [
    ...ledger.map((row): StorageOwnershipRow =>
      agentIds.has(row.id)
        ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
        : row,
    ),
    ...AGENT_HOST_NAMESPACES.filter((id) => !existing.has(id)).map(
      (id): StorageOwnershipRow => ({
        id,
        transitionOwner: 'daemon',
        currentWriters: ['daemon'],
        schemaVersion: 1,
        backupPolicy: 'required_before_flip',
      }),
    ),
  ];
}

async function seedWorkspace(root: string): Promise<void> {
  const wsDir = join(root, 'workspaces', WORKSPACE_ID);
  await mkdir(wsDir, { recursive: true });
  await writeFile(
    join(wsDir, 'workspace.json'),
    JSON.stringify({ version: 1, id: WORKSPACE_ID, type: 'single-repo' }),
    'utf8',
  );
  await writeFile(
    join(wsDir, 'worktrees.json'),
    JSON.stringify({
      version: 2,
      worktrees: [
        {
          uuid: WORKTREE_UUID,
          storageKey: WORKTREE_KEY,
          displayName: WORKTREE_KEY,
          branchName: 'main',
          createdAt: '2026-12-11T00:00:00.000Z',
        },
      ],
    }),
    'utf8',
  );
}

function peerContext(commandId: string): CanopyHandlerContext {
  return {
    requestId: `req-s28-${commandId}`,
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 's28-test-peer',
      authorityId: 'daemon',
      interfaceKind: 'desktop',
      grants: ['core.chat.write'],
    },
    metadata: { idempotencyKey: commandId },
    signal: new AbortController().signal,
  };
}

function update(
  commandId: string,
  action: Record<string, unknown>,
  scope: { projectId: string; worktreeId: string } = SCOPE,
): Record<string, unknown> {
  return {
    ...scope,
    commandId,
    action,
    _meta: { idempotencyKey: commandId },
  };
}

async function withLifecycle(
  dataRoot: string,
  ownership: readonly StorageOwnershipRow[],
  run: (host: {
    archive: (params: unknown, commandId: string) => Promise<unknown>;
    call: (params: unknown, commandId: string) => Promise<unknown>;
    callWith: (
      params: unknown,
      context: CanopyHandlerContext,
    ) => Promise<unknown>;
    create: (params: unknown, commandId: string) => Promise<unknown>;
    repository: () => Repository | undefined;
    host: DaemonChatHost;
    close: (action: Record<string, unknown>, id: string) => Promise<unknown>;
  }) => Promise<void>,
  seamsOverride?: Partial<DaemonChatHostSeams>,
): Promise<void> {
  const { installDaemonWorktreeRowSource } =
    await import('../worktree-row-source');
  const { createDaemonOperationService } =
    await import('@canopy/core-runtime/node/operations/daemon');
  const releaseRows = installDaemonWorktreeRowSource(dataRoot);
  const ops = createDaemonOperationService({
    dataRoot,
    ownership: ledgerDaemonRows(),
  });
  const host = composeDaemonChatHost(
    {
      canonicalDataRoot: dataRoot,
      ownership,
      operations: ops,
      toolsNamespace: 'canopy',
    },
    {
      ...DAEMON_CHAT_HOST_SEAMS,
      repositoryOptions: { now: () => NOW },
      ...seamsOverride,
    },
  );
  const module = host.modules?.find(
    ({ name }) => name === DAEMON_CHAT_LIFECYCLE_MODULE,
  );
  if (!module) throw new Error('Expected the lifecycle module');
  const handlers = module.handlers.instructions as Record<string, Handler>;
  const handler = (name: string): Handler => {
    const found = handlers[name];
    if (!found) throw new Error(`No handler for ${name}`);
    return found;
  };
  const signal = new AbortController().signal;
  try {
    await host.service.start?.(signal);
    await run({
      archive: (params, commandId) =>
        handler('core.chat.archive')(params, peerContext(commandId)),
      call: (params, commandId) =>
        handler('core.chat.update')(params, peerContext(commandId)),
      callWith: (params, context) =>
        handler('core.chat.update')(params, context),
      create: (params, commandId) =>
        handler('core.chat.create')(params, peerContext(commandId)),
      close: (action, id) =>
        handler(
          action.type === 'chat.archive_tab'
            ? 'core.chat.archive'
            : 'core.chat.delete',
        )(update(id, action), peerContext(id)),
      repository: () => host.repository(),
      host,
    });
  } finally {
    await host.service.stop?.[5]?.(signal);
    ops.close();
    releaseRows();
  }
}

async function tabOf(
  repository: Repository | undefined,
  id: string,
): Promise<Record<string, unknown> | undefined> {
  if (!repository) throw new Error('Expected composed repository');
  const state = await repository.getState(SCOPE);
  return state.tabsFile.tabs.find((tab) => tab.id === id) as
    | Record<string, unknown>
    | undefined;
}

export async function withDaemonChatClose(
  archive: DaemonChatArchivePorts,
  dataRoot: string,
  run: (fixture: {
    target: { projectId: string; worktreeId: string; chatId: string };
    read: () => Promise<{
      revision: number;
      tabs: string[];
      archived: string[];
    }>;
    close: (id: string) => Promise<unknown>;
    closeBatch: (discardFirst?: boolean) => Promise<unknown>;
    closeLargeBatch: () => Promise<unknown>;
    seedTab: (id: string) => Promise<unknown>;
    restore: (id: string, deadlineAt?: string) => Promise<unknown>;
  }) => Promise<void>,
): Promise<void> {
  await seedWorkspace(dataRoot);
  await withLifecycle(
    dataRoot,
    allDaemonRows(),
    async ({ create, close, archive: command, repository }) => {
      const repo = repository();
      if (!repo) throw new Error('Expected composed repository');
      await create(
        update('create-a', { type: 'chat.create_tab', tabId: 'a' }),
        'create-a',
      );
      await run({
        target: { ...SCOPE, chatId: 'a' },
        read: async () => {
          const state = await repo.getState(SCOPE);
          return {
            revision: await repo.getRevision(SCOPE),
            tabs: state.tabsFile.tabs.map(({ id }) => id),
            archived: state.archivesFile.archived.map(({ tab }) => tab.id),
          };
        },
        close: (id) => close({ type: 'chat.archive_tab', tabId: 'a' }, id),
        closeBatch: async (discardFirst = false) => {
          await create(
            update('create-b', { type: 'chat.create_tab', tabId: 'b' }),
            'create-b',
          );
          return close(
            {
              type: 'chat.close_tabs',
              targets: [
                {
                  tabId: 'a',
                  mode: discardFirst ? 'discard_empty' : 'archive',
                },
                { tabId: 'b', mode: 'archive' },
              ],
            },
            'batch',
          );
        },
        seedTab: (id) =>
          repo.transact(
            SCOPE,
            [
              {
                type: 'tab.created',
                tab: {
                  id,
                  title: id,
                  createdAt: new Date(NOW).toISOString(),
                  messages: [],
                },
              },
            ],
            { source: 'renderer-command', mutationId: 'seed-' + id },
          ),
        closeLargeBatch: async () => {
          const ids = Array.from({ length: 64 }, (_, i) => 'other-' + i);
          await repo.transact(
            SCOPE,
            ids.map((id) => ({
              type: 'tab.created' as const,
              tab: {
                id,
                title: id,
                createdAt: new Date(NOW).toISOString(),
                messages: [],
              },
            })),
            { source: 'renderer-command', mutationId: 'seed-batch' },
          );
          return close(
            {
              type: 'chat.close_tabs',
              targets: [...ids, 'a'].map((tabId) => ({
                tabId,
                mode: 'archive',
              })),
            },
            'large',
          );
        },
        restore: (id, deadlineAt) =>
          command(
            {
              ...update('restore-' + id, {
                type: 'chat.restore_archive',
                archiveEntryId: id,
              }),
              _meta: {
                idempotencyKey: 'restore-' + id,
                ...(deadlineAt && { deadlineAt }),
              },
            },
            'restore-' + id,
          ),
      });
    },
    { archive },
  );
}

export function registerChatCloseRevocationsSuite(): void {
  posix(
    'secrets of a closed chat are revoked across failures (CAN-10760)',
    () => {
      let dataRoot: string;

      beforeEach(async () => {
        dataRoot = await realpath(
          await mkdtemp(join(tmpdir(), 'canopy-s28-lifecycle-')),
        );
        await seedWorkspace(dataRoot);
      });

      afterEach(async () => {
        await rm(dataRoot, { recursive: true, force: true });
      });

      it('refuses staged reuse during desktop teardown and admits it after cleanup (CAN-10760)', async () => {
        const hooks = createDaemonChatCloseHooks({
          dataRoot,
          owner: undefined,
        });
        const destroy = Promise.withResolvers<void>();
        try {
          await withLifecycle(
            dataRoot,
            allDaemonRows(),
            async ({ create, repository }) => {
              const repo = repository();
              if (!repo) throw new Error('Expected composed repository');
              await create(
                update('create-a', { type: 'chat.create_tab', tabId: 'a' }),
                'create-a',
              );
              const staging = join(dataRoot, 'staging');
              const { tabsFile, archivesFile } =
                await repo.captureScopeToStaging(SCOPE, staging, WORKTREE_UUID);
              const metadata = {
                tabsFile: {
                  ...tabsFile,
                  tabs: tabsFile.tabs.map(stripPendingBind),
                },
                archivesFile: {
                  ...archivesFile,
                  archived: archivesFile.archived.map((entry) => ({
                    ...entry,
                    tab: stripPendingBind(entry.tab),
                  })),
                },
              };
              await create(
                update('create-b', { type: 'chat.create_tab', tabId: 'b' }),
                'create-b',
              );
              await repo.transact(
                SCOPE,
                [
                  { type: 'tab.removed', tabId: 'a' },
                  { type: 'tab.active_changed', activeTabId: 'b' },
                ],
                { source: 'renderer-command', mutationId: 'remove' },
              );
              const before = await repo.getRevision(SCOPE);
              const closing = hooks.ports
                .beginClose?.(undefined, () => destroy.promise)
                .teardownClosedChat(
                  { ...SCOPE, chatId: 'a' },
                  { archived: false, keepSession: false },
                );
              const restore = (): Promise<void> =>
                repo.importStagedScope(
                  SCOPE,
                  staging,
                  WORKTREE_UUID,
                  metadata,
                  {
                    merge: true,
                    mutationId: 'import-a',
                  },
                );
              await expect(restore()).rejects.toMatchObject({
                payload: { details: { reason: 'chat_still_closing' } },
              });
              expect(await repo.getRevision(SCOPE)).toBe(before);
              destroy.resolve();
              await closing;
              await restore();
              expect(await tabOf(repo, 'a')).toBeDefined();
            },
            { archive: hooks.ports },
          );
        } finally {
          destroy.resolve();
          hooks.close();
        }
      });

      function servedCloseHooks(
        onTeardown: () => Promise<void>,
        silent = false,
      ): {
        hooks: DaemonChatCloseHooks;
        revoked: string[];
        revokes: unknown[];
        journal: () => Promise<unknown>;
      } {
        const owner = createPipelineOwnerChannel();
        jest.spyOn(owner, 'ownerSubscribed').mockReturnValue(true);
        jest.spyOn(owner.broker, 'servesOwner').mockReturnValue(true);
        const revoked: string[] = [];
        const revokes: unknown[] = [];
        jest
          .spyOn(owner.broker, 'raiseOwner')
          .mockImplementation(async ({ request }) => {
            const answered = (
              value: WorkerPipelineOwnerResult,
            ): Awaited<ReturnType<typeof owner.broker.raiseOwner>> => ({
              result: { status: 'owner', value },
            });
            switch (request.action) {
              case 'owner.chat.close.prepare':
                return answered({ kind: 'chat.close.prepare', blocked: [] });
              case 'owner.chat.close.teardown':
                await onTeardown();
                return answered({ kind: 'chat.close.teardown', settled: true });
              case 'owner.chat.close.revokeSecrets':
                revoked.push(request.chatId);
                revokes.push(request);
                if (silent) throw new Error('The host request was withdrawn.');
                return answered({
                  kind: 'chat.close.revokeSecrets',
                  revoked: true,
                });
              default:
                return answered({
                  kind: 'chat.close.handback',
                  recorded: true,
                });
            }
          });
        return {
          hooks: createDaemonChatCloseHooks({ owner, dataRoot }),
          revoked,
          revokes,
          journal: async () => {
            const text = await readFile(
              join(dataRoot, CHAT_CLOSE_PENDING_REVOCATIONS_FILE),
              'utf8',
            ).catch(() => 'null');
            return JSON.parse(text) as unknown;
          },
        };
      }

      it.each([
        [
          'code review',
          CODE_REVIEW_CHAT_PROJECT_ID,
          ['app-workspaces', CODE_REVIEW_CHAT_PROJECT_ID, 'chats'],
        ],
        ['plan explore', PLAN_EXPLORE_CHAT_PROJECT_ID, ['plan-explore-chats']],
      ])(
        'CAN-9911 records the revocation of a deleted %s chat before its teardown, and of an empty one',
        async (_kind, projectId, registry) => {
          const scope = { projectId, worktreeId: 'target-1' };
          const folder = join(dataRoot, ...registry);
          await mkdir(folder, { recursive: true });
          await writeFile(
            join(folder, 'registry.json'),
            JSON.stringify({
              version: 1,
              targets: { [scope.worktreeId]: SCOPE },
            }),
            'utf8',
          );
          await mkdir(
            join(
              dataRoot,
              'chat-storage-v2',
              `plan-explore-chats-${scope.worktreeId}`,
            ),
            { recursive: true },
          );
          const during: unknown[] = [];
          const { hooks, revoked, journal } = servedCloseHooks(async () => {
            during.push(await journal());
          });
          try {
            await withLifecycle(
              dataRoot,
              allDaemonRows(),
              async ({ host, repository }) => {
                await repository()?.transact(
                  scope,
                  [
                    {
                      type: 'tab.created',
                      tab: {
                        id: 'used',
                        title: 'used',
                        createdAt: '2026-12-11T00:00:00.000Z',
                        messages: [
                          {
                            id: 'asked',
                            role: 'user',
                            timestamp: NOW,
                            blocks: [{ type: 'text', text: 'Look at this' }],
                          },
                        ],
                      },
                    },
                    {
                      type: 'tab.created',
                      tab: {
                        id: 'empty',
                        title: 'empty',
                        createdAt: '2026-12-11T00:00:00.000Z',
                        messages: [],
                      },
                    },
                  ],
                  { source: 'renderer-command', mutationId: 'seed-used' },
                );
                const remove = host.modules?.find(
                  ({ name }) => name === DAEMON_CHAT_LIFECYCLE_MODULE,
                )?.handlers.instructions as Record<string, Handler> | undefined;
                await expect(
                  remove?.['core.chat.delete']?.(
                    update(
                      'delete-empty',
                      {
                        type: 'chat.close_tab',
                        tabId: 'empty',
                        mode: 'discard_empty',
                      },
                      scope,
                    ),
                    peerContext('delete-empty'),
                  ),
                ).resolves.toMatchObject({ outcome: 'applied' });
                const recorded = (chatId: string): unknown => ({
                  version: 1,
                  pending: [
                    expect.objectContaining({ ...scope, chatId }) as unknown,
                  ],
                });
                expect(during).toEqual([recorded('empty')]);
                expect(revoked).toEqual(['empty']);
                expect(await journal()).toBeNull();
                during.length = 0;
                await expect(
                  remove?.['core.chat.delete']?.(
                    update(
                      'delete-used',
                      {
                        type: 'chat.close_tab',
                        tabId: 'used',
                        mode: 'discard',
                      },
                      scope,
                    ),
                    peerContext('delete-used'),
                  ),
                ).resolves.toMatchObject({ outcome: 'applied' });
                expect(during).toEqual([recorded('used')]);
                expect(revoked).toEqual(['empty', 'used']);
                expect(await journal()).toBeNull();
              },
              { archive: hooks.ports },
            );
          } finally {
            hooks.close();
          }
        },
      );

      it('CAN-9911 records the revocation of a workflow assistant chat and asks an app that never answers only once per close', async () => {
        const scope = {
          projectId: PIPELINE_EDITOR_PROJECT_ID,
          worktreeId: 'wf-00000000-0000-4000-8000-000000002802',
        };
        const sealer = createWorkflowRecordSealer({
          transcript: randomBytes(32),
          attachment: randomBytes(32),
          metadata: randomBytes(32),
        });
        setChatScopeSealedStorageForTesting({
          seal: (purpose, aad, plaintext) =>
            Promise.resolve(sealer.seal(purpose, aad, plaintext)),
          open: (purpose, aad, envelope) =>
            Promise.resolve(sealer.open(purpose, aad, envelope)),
        });
        const { hooks, revokes, journal } = servedCloseHooks(
          () => Promise.resolve(),
          true,
        );
        const passes: number[] = [];
        const archive: DaemonChatArchivePorts = {
          ...hooks.ports,
          revokeCommitted: async (...args) => {
            const before = revokes.length;
            await hooks.ports.revokeCommitted?.(...args);
            passes.push(revokes.length - before);
          },
        };
        try {
          await withLifecycle(
            dataRoot,
            allDaemonRows(),
            async ({ host, repository }) => {
              await runWorkflowScopeHostWork([scope], () =>
                repository()?.transact(
                  scope,
                  [
                    {
                      type: 'tab.created',
                      tab: {
                        id: 'empty',
                        title: 'empty',
                        createdAt: '2026-12-11T00:00:00.000Z',
                        messages: [],
                      },
                    },
                  ],
                  { source: 'renderer-command', mutationId: 'seed-empty' },
                ),
              );
              const remove = host.modules?.find(
                ({ name }) => name === DAEMON_CHAT_LIFECYCLE_MODULE,
              )?.handlers.instructions as Record<string, Handler> | undefined;
              const peer = peerContext('delete-empty');
              await expect(
                remove?.['core.chat.delete']?.(
                  update(
                    'delete-empty',
                    {
                      type: 'chat.close_tab',
                      tabId: 'empty',
                      mode: 'discard_empty',
                    },
                    scope,
                  ),
                  {
                    ...peer,
                    caller: {
                      ...peer.caller,
                      grants: ['core.chat.write', 'core.chat.host'],
                    },
                  },
                ),
              ).resolves.toMatchObject({ outcome: 'applied' });
              expect(passes).toEqual([1, 0]);
              expect(await journal()).toMatchObject({
                pending: [{ ...scope, chatId: 'empty', committed: true }],
              });
            },
            { archive },
          );
        } finally {
          hooks.close();
          setChatScopeSealedStorageForTesting(null);
        }
      });

      it('CAN-9907 a chat reopened during its teardown waits for it and loses only the secrets of its earlier life', async () => {
        let restored: Promise<unknown> = Promise.resolve();
        let reopen = (): Promise<unknown> => Promise.resolve();
        const { hooks, revokes, journal } = servedCloseHooks(() => {
          restored = reopen();
          return Promise.resolve();
        });
        try {
          await withLifecycle(
            dataRoot,
            allDaemonRows(),
            async ({ create, close, archive, repository }) => {
              for (const tabId of ['a', 'b'])
                await create(
                  update(`create-${tabId}`, { type: 'chat.create_tab', tabId }),
                  `create-${tabId}`,
                );
              reopen = (): Promise<unknown> =>
                archive(
                  update('restore-a', {
                    type: 'chat.restore_archive',
                    archiveEntryId: 'a',
                  }),
                  'restore-a',
                );
              await expect(
                close({ type: 'chat.archive_tab', tabId: 'a' }, 'archive-a'),
              ).resolves.toMatchObject({ outcome: 'applied' });
              await expect(restored).resolves.toMatchObject({
                outcome: 'applied',
              });
              const state = await repository()?.getState(SCOPE);
              expect(state?.tabsFile.tabs.map(({ id }) => id)).toContain('a');
              await hooks.retryPending();
              expect(revokes).toEqual([
                {
                  action: 'owner.chat.close.revokeSecrets',
                  ...SCOPE,
                  chatId: 'a',
                  closeId: expect.any(String) as string,
                  cutoffMs: expect.any(Number) as number,
                },
              ]);
              expect(await journal()).toBeNull();
            },
            { archive: hooks.ports },
          );
        } finally {
          hooks.close();
        }
      });

      it('CAN-9907 keeps every pending revocation: flushed around its rename, never capped once committed, and a damaged list left for repair', async () => {
        const file = join(dataRoot, CHAT_CLOSE_PENDING_REVOCATIONS_FILE);
        const target = (chatId: string): typeof SCOPE & { chatId: string } => ({
          ...SCOPE,
          chatId,
        });
        const hooks = createDaemonChatCloseHooks({
          owner: undefined,
          dataRoot,
        });
        const pend = (chatId: string): Promise<unknown> =>
          expect(
            hooks.ports.revokeClosedChatSecrets?.(target(chatId)),
          ).rejects.toThrow('secret_revocation_pending');
        const pendingIds = async (): Promise<string[]> => {
          const { pending } = JSON.parse(await readFile(file, 'utf8')) as {
            pending: { chatId: string }[];
          };
          return pending.map(({ chatId }) => chatId);
        };
        try {
          const many = Array.from({ length: 10_000 }, (_, i) => `many-${i}`);
          await mkdir(dirname(file), { recursive: true });
          await writeFile(
            file,
            JSON.stringify({ version: 1, pending: many.map(target) }),
          );
          await pend('one-more');
          expect(await pendingIds()).toEqual([...many, 'one-more']);

          const realFs =
            jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
          const unread = await readFile(file, 'utf8');
          const reading = jest
            .spyOn(realFs, 'readFile')
            .mockRejectedValueOnce(
              Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY' }),
            );
          await expect(
            hooks.ports.revokeClosedChatSecrets?.(target('unreadable')),
          ).rejects.toMatchObject({ code: 'EBUSY' });
          reading.mockRestore();
          expect(await readFile(file, 'utf8')).toBe(unread);

          for (const text of [
            JSON.stringify({ version: 1, pending: [target('kept'), { x: 1 }] }),
            '{"version":1,"pending":[{"projec',
          ]) {
            await writeFile(file, text);
            await expect(
              hooks.ports.revokeClosedChatSecrets?.(target('new')),
            ).rejects.toThrow('Damaged chat close journal');
            expect(await readFile(file, 'utf8')).toBe(text);
          }
          expect(await readdir(dirname(file))).toEqual([basename(file)]);
        } finally {
          hooks.close();
        }
      });

      it('CAN-9907 the pending revocations file: folders are flushed around the rename, a damaged row is carried along, and nothing changes once closed', async () => {
        const file = join(dataRoot, CHAT_CLOSE_PENDING_REVOCATIONS_FILE);
        const legacy = join(dataRoot, CHAT_CLOSE_LEGACY_REVOCATIONS_FILE);
        const folder = dirname(file);
        const current = basename(file);
        const root = `flush ${basename(dataRoot)}`;
        const names = (): string[] => readdirSync(folder).sort();
        let events: [string, string[]][] = [];
        let onFlush = (): void => undefined;
        const open = (): ReturnType<typeof createPendingSecretRevocations> =>
          createPendingSecretRevocations({
            dataRoot,
            os: process.platform,
            flushDirectory: (directory) => {
              events.push([`flush ${basename(directory)}`, names()]);
              onFlush();
              return Promise.resolve();
            },
          });
        const { read, write, close } = open();
        const first = { ...SCOPE, chatId: 'first' };
        const second = { ...SCOPE, chatId: 'second' };

        expect((await read()).pending).toEqual([]);
        await write([first]);
        expect(events).toEqual([
          [root, []],
          ['flush chat-close', [current]],
        ]);
        await write([first, second]);
        expect(await readFile(file, 'utf8')).toBe(
          `${JSON.stringify({ version: 1, pending: [first, second] })}\n`,
        );

        const damaged = { ...first, chatId: '' };
        await writeFile(
          legacy,
          JSON.stringify({ version: 1, pending: [damaged, second] }),
        );
        events = [];
        expect(await read()).toMatchObject({
          pending: [first, second],
          damaged: [damaged],
        });
        expect(events).toEqual([
          [root, [current, basename(legacy)].sort()],
          ['flush chat-close', [current, basename(legacy)].sort()],
          ['flush chat-close', [current]],
        ]);
        const kept = await readFile(file, 'utf8');
        expect(kept).toBe(
          `${JSON.stringify({ version: 1, pending: [first, second, damaged] })}\n`,
        );

        onFlush = close;
        await expect(write([first])).rejects.toThrow('are closed');
        await expect(write([])).rejects.toThrow('are closed');
        await writeFile(
          legacy,
          JSON.stringify({ version: 1, pending: [first] }),
        );
        expect((await read()).pending).toEqual([first, second]);
        expect(names()).toEqual([current, basename(legacy)].sort());
        expect(await readFile(file, 'utf8')).toBe(kept);
        onFlush = (): void => undefined;

        await rm(legacy);
        await rm(file);
        await mkdir(file);
        const next = open();
        await expect(next.write([first])).rejects.toThrow();
        await expect(next.read()).rejects.toMatchObject({ code: 'EISDIR' });
        expect(names()).toEqual([current]);
      });

      it('CAN-9907 the pending revocations file: its contents are synced before they take the list’s name', async () => {
        const file = join(dataRoot, CHAT_CLOSE_PENDING_REVOCATIONS_FILE);
        const realFs =
          jest.requireActual<typeof NodeFsPromises>('node:fs/promises');
        const save = realFs.writeFile;
        const saves: { synced: boolean; names: string[] }[] = [];
        const writing = jest
          .spyOn(realFs, 'writeFile')
          .mockImplementation(async (path, data, options) => {
            await save(path, data, options);
            saves.push({
              synced:
                typeof options === 'object' &&
                options !== null &&
                'flush' in options &&
                options.flush === true,
              names: readdirSync(dirname(file)),
            });
          });
        try {
          const { write } = createPendingSecretRevocations({
            dataRoot,
            os: process.platform,
            flushDirectory: () => Promise.resolve(),
          });
          await write([{ ...SCOPE, chatId: 'first' }]);
        } finally {
          writing.mockRestore();
        }
        expect(saves).toEqual([
          {
            synced: true,
            names: [expect.stringMatching(/\.tmp$/) as string],
          },
        ]);
        expect(readdirSync(dirname(file))).toEqual([basename(file)]);
      });
    },
  );
}
