/**
 * CAN-9199 (Slice S28) migration golden suite: the daemon chat host's
 * `core.chat.update` settings patch (served fields), approval mode commit
 * and terminal plan delivery refusal, over a composed host with a real
 * repository on a temporary data root, and the typed refusals that keep
 * `chat.set_model`, `chat.create_file_tab` and main-only patch fields in
 * Electron main. Registered through daemon.test.ts. CAN-9909 B1 adds the
 * host's delegation transcript port accessor over the same composed host.
 */
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { DelegationChildRow } from '@canopy/agent-transcript';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  WorkerPipelineOwnerRequestSchema,
} from '@canopy/protocol/canopy-core';
import { createPipelineOwnerChannel } from '@canopy/core-runtime/node/pipeline/execution/owner-channel';
import { createDaemonChatCloseHooks } from '../chat-host-close-hooks';
import type { DaemonChatArchivePorts } from '../chat-host-archive';
import { IN_PROCESS_ROWS } from './agent-host-ownership-fixtures';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  composeDaemonChatHost,
  DAEMON_CHAT_HOST_SEAMS,
  type DaemonChatHost,
  type DaemonChatHostSeams,
} from '../chat-host';
import {
  createDaemonChatModelChangeHooks,
  type DaemonChatModelChangeHooks,
} from '../chat-host-model-change-hooks';
import {
  DAEMON_CHAT_LIFECYCLE_MODULE,
  DAEMON_CHAT_UNSERVED_ACTION_REQUIRES,
  DAEMON_CHAT_UPDATE_SERVED_ACTIONS,
} from '../chat-host-lifecycle';
import {
  createDaemonDelegationTranscriptChatState,
  createDaemonDelegationTranscriptPort,
  DAEMON_DELEGATION_TRANSCRIPT_HOST_STOPPED,
} from '../chat-host-delegation-transcript-port';
import {
  DAEMON_CHAT_PATCH_SERVED_FIELDS,
  REASON_APPROVAL_MODE_PATCH,
  REASON_AUTO_ARCHIVE_OWNER_PATCH,
  REASON_ROLE_PATCH,
} from '../chat-host-lifecycle-updates';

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
  return STORAGE_OWNERSHIP.map(
    (row): StorageOwnershipRow =>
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
    ...ledger.map(
      (row): StorageOwnershipRow =>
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

async function listTree(root: string): Promise<string[]> {
  const entries = await readdir(root, {
    recursive: true,
    withFileTypes: true,
  }).catch(() => []);
  return entries
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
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

async function seedChat(repository: Repository | undefined): Promise<void> {
  if (!repository) throw new Error('Expected composed repository');
  await repository.transact(
    SCOPE,
    [
      {
        type: 'tab.created',
        tab: {
          id: 'chat-a',
          title: 'chat-a',
          createdAt: '2026-12-11T00:00:00.000Z',
          messages: [],
          providerType: 'claude',
          interfaceMode: 'claude-code',
          trackedPlanId: 'plan-1',
          trackedPlanImplementation: {
            planId: 'plan-1',
            revisionNumber: 1,
            userMessageId: 'msg-plan',
            startedAt: '2026-12-11T15:59:00.000Z',
          },
        },
      },
      {
        type: 'runtime.patched',
        chatId: 'chat-a',
        runtime: {
          status: 'starting',
          queuedMessageIds: [],
          activeTurn: {
            userMessageId: 'msg-plan',
            startedAt: Date.parse('2026-12-11T15:59:00.000Z'),
          },
        },
      },
      { type: 'tab.active_changed', activeTabId: 'chat-a' },
    ],
    { source: 'renderer-command', mutationId: 's28-seed' },
  );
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

const B1_TARGET = {
  kind: 'delegation',
  chatId: 'chat-a',
  delegationId: 'child',
  runGeneration: 1,
} as const;
const B1_STOPPED = {
  ok: false,
  error: {
    code: 'storage_failure',
    message: DAEMON_DELEGATION_TRANSCRIPT_HOST_STOPPED,
    retryable: true,
  },
} as const;

// CAN-9909 B1: the host withholds new format-4 promotion (S11b), so seed an
// already promoted store with chat-a, as a prior desktop writer leaves it.
async function seedPromotedChat(dataRoot: string): Promise<void> {
  const { ChatStateV2Repository } =
    await import('@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository');
  const { installDaemonChatHostPorts } = await import('../chat-host-ports');
  const { installDaemonWorktreeRowSource } =
    await import('../worktree-row-source');
  const releaseRows = installDaemonWorktreeRowSource(dataRoot);
  const releasePorts = installDaemonChatHostPorts({
    dataRoot,
    toolsNamespace: 'canopy',
  });
  const seeder = new ChatStateV2Repository({
    writerPrincipal: 'daemon',
    ownershipRows: allDaemonRows(),
    enableFormat4: true,
  });
  try {
    await seeder.transact(
      SCOPE,
      [
        {
          type: 'tab.created',
          tab: {
            id: 'chat-a',
            title: 'chat-a',
            createdAt: '2026-12-11T00:00:00.000Z',
            messages: [],
          },
        },
      ],
      { source: 'renderer-command', mutationId: 'b1-seed' },
    );
  } finally {
    await seeder.drainAll();
    releasePorts();
    releaseRows();
  }
}

/** Exercise a desktop owner against the same daemon repository as S28. */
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
  }) => Promise<void>,
): Promise<void> {
  await seedWorkspace(dataRoot);
  await withLifecycle(
    dataRoot,
    allDaemonRows(),
    async ({ create, close, repository }) => {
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
      });
    },
    { archive },
  );
}

export function registerChatHostLifecycleRouteSuite(): void {
  posix('CAN-9199 S28: daemon chat create and update completion', () => {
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

    it.each(['close-last', 'close-all'])(
      'CAN-9908 commits the resolved replacement in the %s revision',
      async (kind) => {
        const prepareClose = jest.fn().mockResolvedValue(new Map());
        await withLifecycle(
          dataRoot,
          allDaemonRows(),
          async ({ create, close, repository }) => {
            const repo = repository();
            if (!repo) throw new Error('Expected composed repository');
            const ids = kind === 'close-last' ? ['a'] : ['a', 'b'];
            for (const tabId of ids) {
              const id = 'create-' + tabId;
              await create(update(id, { type: 'chat.create_tab', tabId }), id);
            }
            const before = await repo.getRevision(SCOPE);
            const settings = {
              title: 'Resolved',
              providerType: 'codex',
              model: 'gpt-5',
              modelConfig: { thinkingLevel: 'high' },
              planMode: true,
              proposalMode: 'required',
              interfaceMode: 'canopy',
              selectedRepoId: 'repo',
              approvalMode: 'ask',
              deferredToolsAllowed: false,
              pluginSelections: {
                collectionIds: ['tools'],
                skillRefs: [
                  {
                    sourceId: 'team',
                    skillName: 'build',
                    owner: { type: 'organization', organizationId: 'org' },
                  },
                ],
                pluginRefs: [],
                mcpServerRefs: [],
              },
              ...(kind === 'close-last'
                ? {
                    aiCreditsRouting: {
                      active: true,
                      scope: 'persistent',
                      activatedAt: NOW,
                    },
                  }
                : { subscriptionBillingOverride: true }),
            };
            const replacementTab = {
              type: 'chat.create_tab',
              tabId: 'next',
              ...settings,
            };
            const action = {
              ...(kind === 'close-last'
                ? { type: 'chat.close_tab', tabId: 'a', mode: 'archive' }
                : {
                    type: 'chat.close_tabs',
                    targets: ids.map((tabId) => ({
                      tabId,
                      mode: tabId === 'a' ? 'archive' : 'discard_empty',
                    })),
                  }),
              replacementTabId: 'next',
              replacementTab,
            };
            await expect(close(action, kind)).resolves.toMatchObject({
              outcome: 'applied',
              revision: before + 1,
            });
            await expect(close(action, kind)).resolves.toMatchObject({
              outcome: 'already_applied',
              revision: before + 1,
            });
            expect(prepareClose).toHaveBeenCalledTimes(1);
            expect(prepareClose).toHaveBeenCalledWith(SCOPE, ids, false);
            const state = await repo.getState(SCOPE, { chatIds: ['next'] });
            expect(state.tabsFile).toMatchObject({
              activeTabId: 'next',
              tabs: [{ id: 'next', messages: [], ...settings }],
            });
            expect(
              state.archivesFile.archived.map(({ tab }) => tab.id),
            ).toEqual(['a']);
            expect(await repo.getRevision(SCOPE)).toBe(before + 1);
          },
          {
            archive: {
              prepareClose,
              revokeClosedChatSecrets: () => Promise.resolve(),
            },
          },
        );
      },
    );

    it('CAN-9908 refuses invalid replacements before prepare and aborts a manual archive on delegation cleanup failure', async () => {
      const owner = createPipelineOwnerChannel();
      jest.spyOn(owner, 'ownerSubscribed').mockReturnValue(true);
      jest.spyOn(owner.broker, 'servesOwner').mockReturnValue(true);
      const raise = jest
        .spyOn(owner.broker, 'raiseOwner')
        .mockRejectedValue(new Error('scope still active'));
      const hooks = createDaemonChatCloseHooks({ owner, dataRoot });
      try {
        await withLifecycle(
          dataRoot,
          allDaemonRows(),
          async ({ create, close, repository }) => {
            const repo = repository();
            if (!repo) throw new Error('Expected composed repository');
            await create(
              update('create-a', { type: 'chat.create_tab', tabId: 'a' }),
              'create-a',
            );
            const before = await repo.getRevision(SCOPE);
            const base = {
              type: 'chat.close_tab',
              tabId: 'a',
              mode: 'archive',
              replacementTabId: 'next',
            };
            for (const [index, extra] of [
              { tabId: 'mismatch' },
              { seedTab: { messages: [] } },
              { seedFileRef: { fileRootId: 'root', relativePath: 'file' } },
              { approvalMode: 'invalid' },
              { pluginSelections: { bad: true } },
              { modelConfig: { thinkingLevel: 'bad' } },
              { aiCreditsRouting: { active: true } },
            ].entries()) {
              await expect(
                close(
                  {
                    ...base,
                    replacementTab: {
                      type: 'chat.create_tab',
                      tabId: 'next',
                      ...extra,
                    },
                  },
                  'invalid-' + String(index),
                ),
              ).rejects.toMatchObject({
                payload: {
                  kind:
                    'approvalMode' in extra || 'modelConfig' in extra
                      ? 'invalid_argument'
                      : 'capability_unavailable',
                },
              });
            }
            expect(raise).not.toHaveBeenCalled();
            for (const keepSession of [false, true]) {
              await expect(
                close(
                  { type: 'chat.archive_tab', tabId: 'a', keepSession },
                  'archive-' + String(keepSession),
                ),
              ).rejects.toMatchObject({
                payload: { details: { reason: 'close_hooks_unavailable' } },
              });
              expect(raise.mock.calls.at(-1)?.[0].request).toMatchObject({
                action: 'owner.chat.close.prepare',
                chatIds: ['a'],
                keepSession,
              });
            }
            expect(raise).toHaveBeenCalledTimes(2);
            expect(await repo.getRevision(SCOPE)).toBe(before);
            expect((await repo.getState(SCOPE)).archivesFile.archived).toEqual(
              [],
            );
          },
          { archive: hooks.ports },
        );
      } finally {
        hooks.close();
      }
    });

    it('CAN-9908 retries only the unsettled worktree for equal chat IDs across subscriptions', async () => {
      const owner = createPipelineOwnerChannel();
      const hooks = createDaemonChatCloseHooks({ owner, dataRoot });
      const a = { ...SCOPE, chatId: 'same' };
      const b = { ...a, worktreeId: 'other' };
      const seen: string[] = [];
      const kind = 'owner.chat.close.revokeSecrets';
      const subscribe = async (): Promise<void> => {
        const stop = await owner.handlers.streams[
          'worker.pipeline.hostRequests'
        ](
          {
            serves: [
              { kind, revision: WORKER_PIPELINE_OWNER_SERVED_REVISIONS[kind] },
            ],
          },
          peerContext('revocations'),
          {
            emit: (item) => {
              if ('withdrawn' in item) return null;
              const request = WorkerPipelineOwnerRequestSchema.parse(
                item.request,
              );
              if (request.action !== kind)
                throw new Error('Expected revocation');
              seen.push(request.worktreeId);
              const revoked = seen.length !== 2;
              queueMicrotask(() =>
                owner.broker.respond(item.executionId, item.requestId, {
                  status: 'owner',
                  value: { kind: 'chat.close.revokeSecrets', revoked },
                }),
              );
              return { daemonEpoch: 'close', sequence: seen.length };
            },
            end: () => undefined,
          },
        );
        try {
          await hooks.retryPending();
        } finally {
          if (typeof stop === 'function') stop();
        }
      };
      try {
        await expect(hooks.ports.revokeClosedChatSecrets?.(a)).rejects.toThrow(
          'secret_revocation_pending',
        );
        await expect(hooks.ports.revokeClosedChatSecrets?.(b)).rejects.toThrow(
          'secret_revocation_pending',
        );
        hooks.bindChatOpen(() => Promise.resolve(false));
        await subscribe();
        expect(seen).toEqual([a.worktreeId, b.worktreeId]);
        await subscribe();
        await subscribe();
        expect(seen).toEqual([a.worktreeId, b.worktreeId, b.worktreeId]);
      } finally {
        hooks.close();
      }
    });

    it('pins the served actions, the served patch fields and what each refused action needs', () => {
      expect(DAEMON_CHAT_UPDATE_SERVED_ACTIONS).toEqual([
        'chat.activate_tab',
        'chat.dismiss_attention',
        'chat.mark_all_archives_read',
        'chat.mark_archive_read',
        'chat.mark_read',
        'chat.mark_unread',
        'chat.patch_tab_settings',
        'chat.reject_plan_implementation_delivery',
        'chat.reorder_tabs',
        'chat.set_approval_mode',
        // CAN-9199 B2-B: over the live session port.
        'chat.set_model',
      ]);
      expect(DAEMON_CHAT_PATCH_SERVED_FIELDS).toEqual([
        'attentionDismissedAt',
        'codexFastModeEnabled',
        'customTitle',
        'deferredToolsAllowed',
        'description',
        'fileDiffContext',
        'fileViewMode',
        'interfaceMode',
        'modelConfig',
        'pinned',
        'planMode',
        // CAN-9199 B2-B: over the live session port.
        'pluginSelections',
        'proposalMode',
        'selectedRepoId',
        'thinkingLevel',
        'title',
        'unread',
      ]);
      // CAN-9199 B2-B serves the last two (live sessions, file roots).
      expect(DAEMON_CHAT_UNSERVED_ACTION_REQUIRES).toEqual({});
    });

    it('refuses the new actions on ownership under explicit in-process rows, before any I/O', async () => {
      const before = await listTree(dataRoot);
      await withLifecycle(dataRoot, IN_PROCESS_ROWS, async ({ call }) => {
        for (const [id, action] of [
          [
            'patch',
            {
              type: 'chat.patch_tab_settings',
              tabId: 'chat-a',
              patch: { pinned: true },
            },
          ],
          [
            'approval',
            {
              type: 'chat.set_approval_mode',
              tabId: 'chat-a',
              approvalMode: 'ask',
            },
          ],
          [
            'reject',
            {
              type: 'chat.reject_plan_implementation_delivery',
              chatId: 'chat-a',
              userMessageId: 'msg-plan',
            },
          ],
        ] as const)
          await expect(
            call(update(`s28-own-${id}`, action), `s28-own-${id}`),
          ).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              details: { reason: 'ownership', namespace: 'chat_storage_v2' },
            },
          });
      });
      expect(await listTree(dataRoot)).toEqual(before);
    });

    it('commits a served settings patch as the desktop does, and replays one outcome per command', async () => {
      await withLifecycle(
        dataRoot,
        allDaemonRows(),
        async ({ call, repository }) => {
          await seedChat(repository());
          const patch = update('s28-patch', {
            type: 'chat.patch_tab_settings',
            tabId: 'chat-a',
            patch: {
              customTitle: 'Renamed',
              pinned: true,
              planMode: true,
              modelConfig: {
                thinkingLevel: 'high',
                speed: 'fast',
                fastMode: true,
              },
            },
          });
          await expect(call(patch, 's28-patch')).resolves.toMatchObject({
            commandId: 's28-patch',
            outcome: 'applied',
            entityId: 'chat-a',
          });
          expect(await tabOf(repository(), 'chat-a')).toMatchObject({
            customTitle: 'Renamed',
            automaticTitleState: 'closed',
            pinned: true,
            planMode: true,
            modelConfig: {
              thinkingLevel: 'high',
              speed: 'fast',
              fastMode: true,
            },
          });
          const revision = await repository()?.getRevision(SCOPE);
          await expect(call(patch, 's28-patch')).resolves.toMatchObject({
            outcome: 'already_applied',
          });
          expect(await repository()?.getRevision(SCOPE)).toBe(revision);
          await expect(
            call(
              update('s28-patch-missing', {
                type: 'chat.patch_tab_settings',
                tabId: 'chat-missing',
                patch: { pinned: false },
              }),
              's28-patch-missing',
            ),
          ).resolves.toMatchObject({ outcome: 'not_found' });
        },
      );
    });

    it('CAN-9912 L6: creates a PR status bar chat with its one source banner, and refuses any other seeded transcript writing nothing', async () => {
      await withLifecycle(
        dataRoot,
        allDaemonRows(),
        async ({ create, repository }) => {
          const banner = {
            id: 'msg-ci-banner',
            role: 'system',
            blocks: [
              {
                type: 'builtin_gh_chat_info',
                kind: 'ci_check_fix',
                repoName: 'canopy',
                branchName: 'feature/x',
                timestamp: 1_700_000_000_000,
              },
            ],
            timestamp: 1_700_000_000_000,
          };
          const createWith = (
            commandId: string,
            tabId: string,
            messages: unknown[],
          ): Record<string, unknown> =>
            update(commandId, {
              type: 'chat.create_tab',
              tabId,
              seedTab: { id: tabId, title: 'Fix failing CI checks', messages },
              title: 'Fix failing CI checks',
              providerType: 'claude',
              model: 'claude-sonnet-4-5',
              modelConfig: { thinkingLevel: 'high' },
              approvalMode: 'auto',
              pluginSelections: {
                collectionIds: [],
                skillRefs: [],
                pluginRefs: [
                  { marketplaceId: 'canopy-builtin', pluginName: 'builtin-gh' },
                ],
              },
            });
          await expect(
            create(
              createWith('l6-gh-banner', 'chat-ci', [banner]),
              'l6-gh-banner',
            ),
          ).resolves.toMatchObject({ outcome: 'applied', entityId: 'chat-ci' });
          const state = await repository()?.getState(SCOPE, {
            chatIds: ['chat-ci'],
          });
          expect(
            state?.tabsFile.tabs.find((tab) => tab.id === 'chat-ci'),
          ).toMatchObject({
            title: 'Fix failing CI checks',
            messages: [banner],
            model: 'claude-sonnet-4-5',
            approvalMode: 'auto',
          });
          expect(state?.tabsFile.activeTabId).toBe('chat-ci');

          const revision = await repository()?.getRevision(SCOPE);
          const user = {
            id: 'msg-user',
            role: 'user',
            blocks: [{ type: 'text', text: 'hello' }],
            timestamp: 1,
          };
          for (const [id, messages] of [
            ['two', [banner, banner]],
            ['user', [user]],
            ['banner-and-prompt', [banner, user]],
            [
              'extra-field',
              [
                {
                  ...banner,
                  blocks: [{ ...banner.blocks[0], sdkSessionId: 'x' }],
                },
              ],
            ],
          ] as const)
            await expect(
              create(
                createWith(`l6-gh-${id}`, `chat-${id}`, [...messages]),
                `l6-gh-${id}`,
              ),
            ).rejects.toMatchObject({
              payload: {
                kind: 'capability_unavailable',
                details: { unsupported: ['action.seedTab.messages'] },
              },
            });
          expect(await repository()?.getRevision(SCOPE)).toBe(revision);
        },
      );
    });

    it('keeps main-owned metadata, main-only fields and bad settings out, writing nothing', async () => {
      await withLifecycle(
        dataRoot,
        allDaemonRows(),
        async ({ call, create, repository }) => {
          await seedChat(repository());
          const revision = await repository()?.getRevision(SCOPE);
          // A trusted caller past the wire schema gets the desktop's answers.
          for (const [key, reason] of [
            ['approvalMode', REASON_APPROVAL_MODE_PATCH],
            ['role', REASON_ROLE_PATCH],
            ['autoArchiveTurnId', REASON_AUTO_ARCHIVE_OWNER_PATCH],
          ] as const)
            await expect(
              call(
                update(`s28-guard-${key}`, {
                  type: 'chat.patch_tab_settings',
                  tabId: 'chat-a',
                  patch: { [key]: 'x' },
                }),
                `s28-guard-${key}`,
              ),
            ).resolves.toMatchObject({ outcome: 'rejected', reason });
          await expect(
            call(
              update('s28-unserved', {
                type: 'chat.patch_tab_settings',
                tabId: 'chat-a',
                patch: {
                  pinned: true,
                  autoArchive: true,
                  pluginSelections: {},
                },
                fileRef: { fileRootId: 'repo-1', relativePath: 'a.md' },
                expectedPendingPlanExitRequestId: 'req-1',
              }),
              's28-unserved',
            ),
          ).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              details: {
                reason: 'unserved',
                unsupported: [
                  'action.patch.autoArchive',
                  'action.fileRef',
                  'action.expectedPendingPlanExitRequestId',
                ],
              },
            },
          });
          await expect(
            call(
              update('s28-bad-thinking', {
                type: 'chat.patch_tab_settings',
                tabId: 'chat-a',
                patch: { modelConfig: { speed: 'fast', fastMode: false } },
              }),
              's28-bad-thinking',
            ),
          ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
          // As the desktop's validation: an invalid file diff context and an
          // empty title refuse.
          for (const [id, patch] of [
            ['s28-bad-diff', { fileDiffContext: { path: '', source: 'turn' } }],
            [
              's28-bad-diff-source',
              { fileDiffContext: { path: 'a.ts', source: 'nope' } },
            ],
            ['s28-empty-title', { title: '' }],
          ] as const)
            await expect(
              call(
                update(id, {
                  type: 'chat.patch_tab_settings',
                  tabId: 'chat-a',
                  patch,
                }),
                id,
              ),
            ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
          // The reserved viewer scope's settings, archive reads and new
          // chats are refused here, in any letter case.
          const viewer = {
            projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
            worktreeId: WORKTREE_UUID,
          };
          for (const [id, action, scope] of [
            [
              's28-viewer',
              {
                type: 'chat.set_approval_mode',
                tabId: 'chat-a',
                approvalMode: 'ask',
              },
              viewer,
            ],
            [
              's28-viewer-archive-read',
              {
                type: 'chat.mark_archive_read',
                archiveEntryId: 'chat-a',
                unread: false,
              },
              viewer,
            ],
            [
              's28-viewer-all-read',
              { type: 'chat.mark_all_archives_read' },
              viewer,
            ],
            [
              's28-viewer-patch',
              {
                type: 'chat.patch_tab_settings',
                tabId: 'chat-a',
                patch: { pinned: true },
              },
              viewer,
            ],
            [
              's28-viewer-upper',
              {
                type: 'chat.patch_tab_settings',
                tabId: 'chat-a',
                patch: { pinned: true },
              },
              {
                ...viewer,
                projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID.toUpperCase(),
              },
            ],
          ] as const)
            await expect(
              call(update(id, action, scope), id),
            ).rejects.toMatchObject({
              payload: { details: { reason: 'surface_unserved' } },
            });
          await expect(
            create(
              update(
                's28-viewer-create',
                { type: 'chat.create_tab', tabId: 'chat-v' },
                viewer,
              ),
              's28-viewer-create',
            ),
          ).rejects.toMatchObject({
            payload: { details: { reason: 'surface_unserved' } },
          });
          expect(await repository()?.getRevision(SCOPE)).toBe(revision);
          expect(await tabOf(repository(), 'chat-a')).not.toHaveProperty(
            'pinned',
          );
        },
      );
    });

    it('commits the approval mode, and settles only the starting terminal plan attempt', async () => {
      await withLifecycle(
        dataRoot,
        allDaemonRows(),
        async ({ call, repository }) => {
          await seedChat(repository());
          await expect(
            call(
              update('s28-approval', {
                type: 'chat.set_approval_mode',
                tabId: 'chat-a',
                approvalMode: 'full-access',
              }),
              's28-approval',
            ),
          ).resolves.toMatchObject({ outcome: 'applied', entityId: 'chat-a' });
          expect(await tabOf(repository(), 'chat-a')).toMatchObject({
            approvalMode: 'full-access',
          });
          await expect(
            call(
              update('s28-approval-missing', {
                type: 'chat.set_approval_mode',
                tabId: 'chat-missing',
                approvalMode: 'ask',
              }),
              's28-approval-missing',
            ),
          ).resolves.toMatchObject({ outcome: 'not_found' });

          // Another attempt's id matches nothing and writes nothing.
          const before = await repository()?.getRevision(SCOPE);
          await expect(
            call(
              update('s28-reject-other', {
                type: 'chat.reject_plan_implementation_delivery',
                chatId: 'chat-a',
                userMessageId: 'msg-other',
              }),
              's28-reject-other',
            ),
          ).resolves.toMatchObject({ outcome: 'already_applied' });
          expect(await repository()?.getRevision(SCOPE)).toBe(before);

          await expect(
            call(
              update('s28-reject', {
                type: 'chat.reject_plan_implementation_delivery',
                chatId: 'chat-a',
                userMessageId: 'msg-plan',
              }),
              's28-reject',
            ),
          ).resolves.toMatchObject({ outcome: 'applied' });
          const state = await repository()?.getState(SCOPE);
          expect(state?.runtimeByChatId['chat-a']).toMatchObject({
            status: 'failed',
            activeTurn: { userMessageId: 'msg-plan' },
            lastActivityAt: NOW,
          });
          expect(await tabOf(repository(), 'chat-a')).toMatchObject({
            turnEnds: { 'msg-plan': { outcome: 'failed', endedAt: NOW } },
            trackedPlanImplementation: { outcome: 'failed' },
          });
          // Once settled, a later rejection of the same attempt changes nothing.
          const settled = await repository()?.getRevision(SCOPE);
          await expect(
            call(
              update('s28-reject-again', {
                type: 'chat.reject_plan_implementation_delivery',
                chatId: 'chat-a',
                userMessageId: 'msg-plan',
              }),
              's28-reject-again',
            ),
          ).resolves.toMatchObject({ outcome: 'already_applied' });
          expect(await repository()?.getRevision(SCOPE)).toBe(settled);
        },
      );
    });

    it('takes an empty description and a valid file diff context, and caps a new chat id at 128 bytes', async () => {
      await withLifecycle(
        dataRoot,
        allDaemonRows(),
        async ({ call, create, repository }) => {
          await seedChat(repository());
          await expect(
            call(
              update('s28-empty-description', {
                type: 'chat.patch_tab_settings',
                tabId: 'chat-a',
                patch: { description: '' },
              }),
              's28-empty-description',
            ),
          ).resolves.toMatchObject({ outcome: 'applied' });
          expect(await tabOf(repository(), 'chat-a')).toMatchObject({
            description: '',
          });
          // A valid diff context passes validation; the repository then
          // answers as it does for the desktop (a chat tab is no file tab).
          await expect(
            call(
              update('s28-diff', {
                type: 'chat.patch_tab_settings',
                tabId: 'chat-a',
                patch: {
                  fileDiffContext: { path: 'src/a.ts', source: 'uncommitted' },
                },
              }),
              's28-diff',
            ),
          ).resolves.toMatchObject({ commandId: 's28-diff' });
          await expect(
            create(
              update('s28-cap-ok', {
                type: 'chat.create_tab',
                tabId: 'a'.repeat(128),
              }),
              's28-cap-ok',
            ),
          ).resolves.toMatchObject({ outcome: 'applied' });
          const revision = await repository()?.getRevision(SCOPE);
          await expect(
            create(
              update('s28-cap-long', {
                type: 'chat.create_tab',
                tabId: `${'a'.repeat(127)}é`,
              }),
              's28-cap-long',
            ),
          ).rejects.toMatchObject({
            payload: {
              kind: 'invalid_argument',
              details: {
                reason: 'id-too-long',
                field: 'tabId',
                length: 129,
                max: 128,
              },
            },
          });
          expect(await repository()?.getRevision(SCOPE)).toBe(revision);
        },
      );
    });

    it('CAN-9909 B1: a started host port writes child streams into its repository and refuses typed once it stops', async () => {
      await seedPromotedChat(dataRoot);
      await withLifecycle(dataRoot, allDaemonRows(), async ({ host }) => {
        const port = host.delegationTranscriptPort(SCOPE);
        if (!port) throw new Error('Expected a delegation transcript port');
        // A refusal shows its error in the diff.
        const opened = await port.open({ target: B1_TARGET });
        expect(opened.ok ? opened.value : opened.error).toMatchObject({
          target: B1_TARGET,
          status: 'open',
          streamRevision: 0,
        });
        const row: DelegationChildRow = {
          id: 'row-1',
          role: 'assistant',
          timestamp: 123,
          parentBlockId: 'child-card',
          delegationSequence: 0,
          delegationSegment: 'segment-1',
          blocks: [{ type: 'text', text: 'hello' }],
          itemRevision: 0,
          final: false,
        };
        expect(
          await port.appendChanges({
            target: B1_TARGET,
            mutationKey: 'b1-first',
            changes: [{ row }],
          }),
        ).toMatchObject({
          ok: true,
          value: { streamRevision: 1, replayed: false },
        });
        expect(
          await port.page({ target: B1_TARGET, streamRevision: 1 }),
        ).toMatchObject({ ok: true, value: { rows: [row] } });
        // The rows are the host repository's, not a copy the port keeps.
        expect(
          await host.repository()?.getChildStreamState(SCOPE, B1_TARGET),
        ).toMatchObject({ streamRevision: 1 });

        await host.service.stop?.[5]?.(new AbortController().signal);
        expect(host.delegationTranscriptPort(SCOPE)).toBeUndefined();
        const before = await listTree(dataRoot);
        expect(await port.open({ target: B1_TARGET })).toEqual(B1_STOPPED);
        expect(
          await port.appendChanges({
            target: B1_TARGET,
            mutationKey: 'b1-after-stop',
            changes: [{ row: { ...row, id: 'row-2' } }],
          }),
        ).toEqual(B1_STOPPED);
        expect(await listTree(dataRoot)).toEqual(before);
      });
    });

    it('CAN-9909 B1: gives no port under the compiled rows, where Electron main writes chats', async () => {
      await withLifecycle(dataRoot, STORAGE_OWNERSHIP, ({ host }) => {
        expect(host.repository()).toBeDefined();
        expect(host.delegationTranscriptPort(SCOPE)).toBeUndefined();
        // The compiled rows grant the daemon neither chat namespace; lacking
        // either one alone withholds the port.
        const portWithout = (
          namespace: string,
        ): ReturnType<typeof createDaemonDelegationTranscriptPort> =>
          createDaemonDelegationTranscriptPort(
            {
              getRepository: () => host.repository(),
              ownership: allDaemonRows().filter((row) => row.id !== namespace),
            },
            SCOPE,
          );
        expect(portWithout('none')).toBeDefined();
        expect(portWithout('chat_storage_v2')).toBeUndefined();
        expect(portWithout('chat_storage_manifests')).toBeUndefined();
        return Promise.resolve();
      });
    });

    it('CAN-9908 serves archive mark-read, mark-all-read and restore over the real repository without close hooks', async () => {
      await withLifecycle(
        dataRoot,
        allDaemonRows(),
        async ({ archive, call, repository }) => {
          const repo = repository();
          if (!repo) throw new Error('Expected composed repository');
          await seedChat(repo);
          const archivedAt = new Date(NOW).toISOString();
          await repo.transact(
            SCOPE,
            [
              {
                type: 'archive.upserted',
                entry: {
                  tab: {
                    id: 'arch-1',
                    title: 'Archived one',
                    createdAt: archivedAt,
                    messages: [],
                    providerType: 'claude',
                  },
                  archivedAt,
                  turnCount: 1,
                  unread: true,
                },
              },
              {
                type: 'archive.upserted',
                entry: {
                  tab: {
                    id: 'arch-2',
                    title: 'Archived two',
                    createdAt: archivedAt,
                    messages: [],
                    providerType: 'claude',
                  },
                  archivedAt,
                  turnCount: 2,
                  unread: true,
                },
              },
            ],
            { source: 'renderer-command', mutationId: 'can9908-seed-archives' },
          );

          // Single-entry mark-archive-read clears only the targeted entry and replays idempotently.
          await expect(
            call(
              update('can9908-mark-one', {
                type: 'chat.mark_archive_read',
                archiveEntryId: 'arch-1',
                unread: false,
              }),
              'can9908-mark-one',
            ),
          ).resolves.toMatchObject({ outcome: 'applied' });
          await expect(
            call(
              update('can9908-mark-one', {
                type: 'chat.mark_archive_read',
                archiveEntryId: 'arch-1',
                unread: false,
              }),
              'can9908-mark-one',
            ),
          ).resolves.toMatchObject({ outcome: 'already_applied' });
          const afterOne = await repo.getState(SCOPE);
          expect(
            afterOne.archivesFile.archived.map((entry) => [
              entry.tab.id,
              Boolean(entry.unread),
            ]),
          ).toEqual([
            ['arch-2', true],
            ['arch-1', false],
          ]);

          // Mark-all-archives-read clears remaining unread entries and becomes a no-op once all are read.
          await expect(
            call(
              update('can9908-mark-all', {
                type: 'chat.mark_all_archives_read',
              }),
              'can9908-mark-all',
            ),
          ).resolves.toMatchObject({ outcome: 'applied' });
          await expect(
            call(
              update('can9908-mark-all-again', {
                type: 'chat.mark_all_archives_read',
              }),
              'can9908-mark-all-again',
            ),
          ).resolves.toMatchObject({ outcome: 'already_applied' });
          const afterAll = await repo.getState(SCOPE);
          expect(
            afterAll.archivesFile.archived.every((entry) => !entry.unread),
          ).toBe(true);

          // Restore-archive commits without requiring close hooks or secret revocation.
          await expect(
            archive(
              update('can9908-restore', {
                type: 'chat.restore_archive',
                archiveEntryId: 'arch-1',
              }),
              'can9908-restore',
            ),
          ).resolves.toMatchObject({ outcome: 'applied', entityId: 'arch-1' });
          await expect(
            archive(
              update('can9908-restore', {
                type: 'chat.restore_archive',
                archiveEntryId: 'arch-1',
              }),
              'can9908-restore',
            ),
          ).resolves.toMatchObject({
            outcome: 'already_applied',
            entityId: 'arch-1',
          });
          const afterRestore = await repo.getState(SCOPE);
          expect(afterRestore.tabsFile.activeTabId).toBe('arch-1');
          expect(afterRestore.tabsFile.tabs.map((t) => t.id)).toContain(
            'arch-1',
          );
          expect(
            afterRestore.archivesFile.archived.map((e) => e.tab.id),
          ).toEqual(['arch-2']);
        },
      );
    });

    it('CAN-9909 B1: refuses each of its 21 chat-state calls typed, as a rejection, with no repository', async () => {
      const chatState = createDaemonDelegationTranscriptChatState(
        () => undefined,
      );
      const methods: readonly unknown[] = Object.values(chatState);
      expect(methods).toHaveLength(21);
      for (const method of methods) {
        if (typeof method !== 'function') throw new Error('Expected a method');
        // A synchronous throw fails here rather than matching `rejects`.
        const settled: unknown = Reflect.apply(method, chatState, []);
        await expect(settled).rejects.toMatchObject({
          name: 'DelegationRegistryOperationError',
          failure: B1_STOPPED.error,
        });
      }
    });

    it('CAN-9908: commits chat.set_model via owner hooks with refusal before save, parking, retained Codex speed, exactly-once apply, and stale replays', async () => {
      let allowPublish = true;
      const prepareCalls: Array<Record<string, unknown>> = [];
      const applyCalls: Array<Record<string, unknown>> = [];
      const modelChangeHooks: DaemonChatModelChangeHooks = {
        available: () => true,
        prepare: (request) => {
          prepareCalls.push(request);
          if (!allowPublish) {
            return Promise.resolve({
              kind: 'chat.modelChange.prepare',
              allowed: false,
              reason: 'The chat change was not saved.',
              hasActiveTurn: false,
              supportsHarnessChoice: false,
              isNativeOpenCodeCurrent: false,
              isNativeOpenCodeNext: false,
            });
          }
          const targetHarness =
            request.executionHarness ??
            (request.providerType === 'codex' ? 'codex' : 'claude');
          return Promise.resolve({
            kind: 'chat.modelChange.prepare',
            allowed: true,
            hasActiveTurn: false,
            currentHarness: request.currentHarness ?? 'codex',
            targetHarness,
            savedTargetHarness: targetHarness,
            supportsHarnessChoice: true,
            isNativeOpenCodeCurrent: false,
            isNativeOpenCodeNext: false,
          });
        },
        apply: (request) => {
          applyCalls.push(request);
          return Promise.resolve(true);
        },
      };

      await withLifecycle(
        dataRoot,
        allDaemonRows(),
        async ({ call, create, repository }) => {
          await create(
            {
              ...SCOPE,
              commandId: 'mc-create',
              action: {
                type: 'chat.create_tab',
                tabId: 'chat-mc-1',
                title: 'Model Change Chat',
                providerType: 'codex',
                model: 'gpt-5.3-codex',
                modelConfig: { thinkingLevel: 'high', speed: 'fast' },
              },
              _meta: { idempotencyKey: 'mc-create' },
            },
            'mc-create',
          );
          const repo = repository();
          if (!repo) throw new Error('Expected a chat repository');
          // Seed a started tab with a Codex session so switching parks it.
          await repo.transactWith(
            SCOPE,
            (current) => {
              const tab = current.tabsFile.tabs.find(
                (entry) => entry.id === 'chat-mc-1',
              );
              if (!tab) return [];
              return [
                {
                  type: 'tab.created',
                  tab: {
                    ...tab,
                    sdkSessionId: 'codex-thread-1',
                    messages: [
                      {
                        id: 'user-1',
                        role: 'user',
                        timestamp: NOW,
                        blocks: [{ type: 'text', text: 'hi' }],
                      },
                    ],
                    transcript: {
                      format: 'complete-message-jsonl-v1' as const,
                      messageCount: 1,
                      committedMessageCount: 1,
                      committedByteLength: 0,
                      hasActiveSidecar: false,
                      userMessageCount: 1,
                      transcriptRevision: 1,
                    },
                  },
                },
              ];
            },
            { source: 'renderer-command', mutationId: 'mc-seed-started' },
          );

          // 1. Revocation at publication refuses before save with zero apply.
          allowPublish = false;
          const revoked = await call(
            update('mc-revoked', {
              type: 'chat.set_model',
              tabId: 'chat-mc-1',
              model: 'claude-sonnet-4-6',
              providerType: 'claude',
              executionHarness: 'claude',
              publishGuardId: 'guard-revoked',
            }),
            'mc-revoked',
          );
          expect(revoked).toMatchObject({ outcome: 'rejected' });
          expect(applyCalls).toHaveLength(0);

          // 2. Unconfirmed remote provider switch on started chat refuses before save.
          allowPublish = true;
          const unconfirmed = await call(
            update('mc-unconfirmed', {
              type: 'chat.set_model',
              tabId: 'chat-mc-1',
              model: 'claude-sonnet-4-6',
              providerType: 'claude',
              expectedProviderType: 'codex',
              requireProviderSwitchConfirmation: true,
            }),
            'mc-unconfirmed',
          );
          expect(unconfirmed).toMatchObject({
            outcome: 'rejected',
            reason:
              'Moving this chat to another provider needs your confirmation.',
          });
          expect(applyCalls).toHaveLength(0);

          // 3. Confirmed provider switch commits, parks Codex session, retains
          //    Codex speed, appends notice, and runs post-save apply ONCE.
          const switchAction = {
            type: 'chat.set_model',
            tabId: 'chat-mc-1',
            model: 'claude-sonnet-4-6',
            providerType: 'claude',
            executionHarness: 'claude',
            expectedProviderType: 'codex',
            settings: {
              thinkingLevel: 'medium',
              modelConfig: { thinkingLevel: 'medium' },
              codexFastModeEnabled: false,
              interfaceMode: 'canopy',
            },
            notice: {
              id: 'notice-switch-1',
              timestamp: NOW,
              text: 'Switched to Claude.',
            },
          };
          const applied = await call(
            update('mc-switch-1', switchAction),
            'mc-switch-1',
          );
          expect(applied).toMatchObject({
            outcome: 'applied',
            entityId: 'chat-mc-1',
          });
          expect(applyCalls).toHaveLength(1);
          expect(applyCalls[0]).toMatchObject({
            chatId: 'chat-mc-1',
            model: 'claude-sonnet-4-6',
            providerType: 'claude',
          });

          const afterSwitch = (
            await repo.getState(SCOPE, { chatIds: ['chat-mc-1'] })
          ).tabsFile.tabs.find((entry) => entry.id === 'chat-mc-1');
          expect(afterSwitch?.model).toBe('claude-sonnet-4-6');
          expect(afterSwitch?.providerType).toBe('claude');
          expect(afterSwitch?.executionHarness).toBe('claude');
          expect(afterSwitch?.retainedCodexSpeed).toBe('fast');
          expect(afterSwitch?.providerSessions?.codex?.sdkSessionId).toBe(
            'codex-thread-1',
          );
          expect(afterSwitch?.thinkingLevel).toBe('medium');
          expect(
            afterSwitch?.messages.some((msg) => msg.id === 'notice-switch-1'),
          ).toBe(true);

          // 4. Stale replay with same commandId answers already_applied and
          //    does NOT re-run prepare or apply.
          const prepareBeforeReplay = prepareCalls.length;
          const replay = await call(
            update('mc-switch-1', switchAction),
            'mc-switch-1',
          );
          expect(replay).toMatchObject({ outcome: 'already_applied' });
          expect(prepareCalls).toHaveLength(prepareBeforeReplay);
          expect(applyCalls).toHaveLength(1);
        },
        { modelChangeHooks },
      );
    });

    it('CAN-9908: keeps an explicitly chosen harness, its session and saved persistent effort on a same-model pick, guards a model-clearing pick, and refuses an unknown effort', async () => {
      const applyCalls: Array<Record<string, unknown>> = [];
      const modelChangeHooks: DaemonChatModelChangeHooks = {
        available: () => true,
        // Main's answer: a same-model pick keeps an explicitly chosen harness,
        // else the model's assignment (Claude here).
        prepare: (request) => {
          const kept =
            request.currentHarnessExplicitlyChosen === true &&
            request.currentModel === request.model
              ? request.currentHarness
              : undefined;
          const targetHarness = request.executionHarness ?? kept ?? 'claude';
          return Promise.resolve({
            kind: 'chat.modelChange.prepare',
            allowed: true,
            hasActiveTurn: false,
            ...(request.currentHarness !== undefined
              ? { currentHarness: request.currentHarness }
              : {}),
            targetHarness,
            savedTargetHarness: targetHarness,
            supportsHarnessChoice: true,
            isNativeOpenCodeCurrent: false,
            isNativeOpenCodeNext: false,
          });
        },
        apply: (request) => {
          applyCalls.push(request);
          return Promise.resolve(true);
        },
      };
      await withLifecycle(
        dataRoot,
        allDaemonRows(),
        async ({ call, create, repository }) => {
          await create(
            {
              ...SCOPE,
              commandId: 'mc4-create',
              action: {
                type: 'chat.create_tab',
                tabId: 'chat-mc-4',
                title: 'Explicit Harness',
                providerType: 'claude',
                model: 'claude-sonnet-4-6',
              },
              _meta: { idempotencyKey: 'mc4-create' },
            },
            'mc4-create',
          );
          const repo = repository();
          if (!repo) throw new Error('Expected a chat repository');
          await repo.transactWith(
            SCOPE,
            (current) => {
              const tab = current.tabsFile.tabs.find(
                (entry) => entry.id === 'chat-mc-4',
              );
              if (!tab) return [];
              return [
                {
                  type: 'tab.created',
                  tab: {
                    ...tab,
                    executionHarness: 'cursor',
                    executionHarnessExplicitlyChosen: true,
                    thinkingLevel: 'persistent',
                    sdkSessionId: 'cursor-session-1',
                    messages: [
                      {
                        id: 'user-1',
                        role: 'user',
                        timestamp: NOW,
                        blocks: [{ type: 'text', text: 'hi' }],
                      },
                    ],
                    transcript: {
                      format: 'complete-message-jsonl-v1' as const,
                      messageCount: 1,
                      committedMessageCount: 1,
                      committedByteLength: 0,
                      hasActiveSidecar: false,
                      userMessageCount: 1,
                      transcriptRevision: 1,
                    },
                  },
                },
              ];
            },
            { source: 'renderer-command', mutationId: 'mc4-seed-started' },
          );

          // 1. A same-model pick keeps the explicit harness and its session,
          //    and names no new effort, so the saved persistent effort stays.
          expect(
            await call(
              update('mc4-same-model', {
                type: 'chat.set_model',
                tabId: 'chat-mc-4',
                model: 'claude-sonnet-4-6',
                providerType: 'claude',
              }),
              'mc4-same-model',
            ),
          ).toMatchObject({ outcome: 'applied' });
          const kept = (
            await repo.getState(SCOPE, { chatIds: ['chat-mc-4'] })
          ).tabsFile.tabs.find((entry) => entry.id === 'chat-mc-4');
          expect(kept?.executionHarness).toBe('cursor');
          expect(kept?.sdkSessionId).toBe('cursor-session-1');
          expect(kept?.providerSwitchSeedPending).toBeUndefined();
          expect(kept?.thinkingLevel).toBe('persistent');
          expect(applyCalls).toHaveLength(1);
          const before = await repo.getState(SCOPE, {
            chatIds: ['chat-mc-4'],
          });

          // 2. Clearing the model still runs the remote guards.
          expect(
            await call(
              update('mc4-null-moved', {
                type: 'chat.set_model',
                tabId: 'chat-mc-4',
                model: null,
                providerType: 'codex',
                expectedProviderType: 'codex',
              }),
              'mc4-null-moved',
            ),
          ).toMatchObject({
            outcome: 'rejected',
            reason:
              'This chat moved to another provider meanwhile. Choose the model again.',
          });
          expect(
            await call(
              update('mc4-null-unconfirmed', {
                type: 'chat.set_model',
                tabId: 'chat-mc-4',
                model: null,
                providerType: 'codex',
                requireProviderSwitchConfirmation: true,
              }),
              'mc4-null-unconfirmed',
            ),
          ).toMatchObject({
            outcome: 'rejected',
            reason:
              'Moving this chat to another provider needs your confirmation.',
          });

          // 3. An unknown effort level is refused, not coerced.
          await expect(
            call(
              update('mc4-bad-effort', {
                type: 'chat.set_model',
                tabId: 'chat-mc-4',
                model: 'claude-sonnet-4-6',
                providerType: 'claude',
                settings: {
                  thinkingLevel: 'extreme',
                  modelConfig: {},
                  codexFastModeEnabled: false,
                  interfaceMode: 'canopy',
                },
              }),
              'mc4-bad-effort',
            ),
          ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
          const after = await repo.getState(SCOPE, {
            chatIds: ['chat-mc-4'],
          });
          expect(after.tabsFile.tabs).toEqual(before.tabsFile.tabs);
          expect(applyCalls).toHaveLength(1);
        },
        { modelChangeHooks },
      );
    });

    it('CAN-9908: refuses persistent effort and a harness change behind a queued message, and fails closed with no desktop owner', async () => {
      const applyCalls: Array<Record<string, unknown>> = [];
      const modelChangeHooks: DaemonChatModelChangeHooks = {
        available: () => true,
        prepare: (request) =>
          Promise.resolve({
            kind: 'chat.modelChange.prepare',
            allowed: true,
            hasActiveTurn: false,
            currentHarness: 'codex',
            targetHarness: request.executionHarness ?? 'codex',
            savedTargetHarness: request.executionHarness ?? 'codex',
            supportsHarnessChoice: true,
            isNativeOpenCodeCurrent: false,
            isNativeOpenCodeNext: false,
          }),
        apply: (request) => {
          applyCalls.push(request);
          return Promise.resolve(true);
        },
      };
      const persistentAction = {
        type: 'chat.set_model',
        tabId: 'chat-mc-2',
        model: 'gpt-5.3-codex',
        providerType: 'codex',
        settings: {
          thinkingLevel: 'persistent',
          modelConfig: { thinkingLevel: 'persistent' },
          codexFastModeEnabled: false,
          interfaceMode: 'canopy',
        },
      };
      await withLifecycle(
        dataRoot,
        allDaemonRows(),
        async ({ call, create, repository }) => {
          await create(
            {
              ...SCOPE,
              commandId: 'mc2-create',
              action: {
                type: 'chat.create_tab',
                tabId: 'chat-mc-2',
                title: 'Queued Chat',
                providerType: 'codex',
                model: 'gpt-5.3-codex',
              },
              _meta: { idempotencyKey: 'mc2-create' },
            },
            'mc2-create',
          );
          const repo = repository();
          if (!repo) throw new Error('Expected a chat repository');
          const before = await repo.getState(SCOPE, {
            chatIds: ['chat-mc-2'],
          });

          // 1. Persistent effort needs main's Codex proof: refused, unsaved.
          expect(
            await call(
              update('mc2-persistent', persistentAction),
              'mc2-persistent',
            ),
          ).toMatchObject({
            outcome: 'rejected',
            reason:
              "Couldn't confirm Persistent for this model and account. Choose another effort level.",
          });

          // 2. A queued message starts the chat: a harness change refuses.
          await repo.transactWith(
            SCOPE,
            (current) => {
              const runtime = current.runtimeByChatId['chat-mc-2'] ?? {
                status: 'idle' as const,
                queuedMessageIds: [],
              };
              return [
                {
                  type: 'runtime.patched',
                  chatId: 'chat-mc-2',
                  runtime: { ...runtime, queuedMessageIds: ['queued-1'] },
                },
              ];
            },
            { source: 'renderer-command', mutationId: 'mc2-queue' },
          );
          expect(
            await call(
              update('mc2-harness', {
                type: 'chat.set_model',
                tabId: 'chat-mc-2',
                model: 'gpt-5.3-codex',
                providerType: 'codex',
                executionHarness: 'claude',
              }),
              'mc2-harness',
            ),
          ).toMatchObject({
            outcome: 'rejected',
            reason: 'Start a new chat to change its harness.',
          });
          expect(applyCalls).toHaveLength(0);
          const after = await repo.getState(SCOPE, {
            chatIds: ['chat-mc-2'],
          });
          expect(after.tabsFile.tabs).toEqual(before.tabsFile.tabs);
        },
        { modelChangeHooks },
      );

      // 3. No subscribed desktop owner: the hooks refuse before any save.
      await withLifecycle(
        dataRoot,
        allDaemonRows(),
        async ({ call, create }) => {
          await create(
            {
              ...SCOPE,
              commandId: 'mc3-create',
              action: {
                type: 'chat.create_tab',
                tabId: 'chat-mc-3',
                title: 'No Owner',
                providerType: 'codex',
                model: 'gpt-5.3-codex',
              },
              _meta: { idempotencyKey: 'mc3-create' },
            },
            'mc3-create',
          );
          await expect(
            call(
              update('mc3-guarded', {
                type: 'chat.set_model',
                tabId: 'chat-mc-3',
                model: 'gpt-5.2',
                providerType: 'codex',
                publishGuardId: 'guard-1',
              }),
              'mc3-guarded',
            ),
          ).rejects.toMatchObject({
            payload: {
              kind: 'capability_unavailable',
              details: { reason: 'model_change_hooks_unavailable' },
            },
          });
        },
        {
          modelChangeHooks: createDaemonChatModelChangeHooks({
            owner: undefined,
          }),
        },
      );
    });
  });
}
