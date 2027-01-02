import type { AgentSession } from '@canopy/core-runtime/node/agent/session';
import type * as WatcherDaemon from '../../__tests__/helpers/watcher-daemon';
import type * as Watchers from '../../app-advisor/watchers';
import type * as ArchiveBookkeeping from '../../lib/chat-archive-bookkeeping';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { WorkerPipelineHostRequestSchema } from '@canopy/protocol/canopy-core';

const PROTOCOL = '@canopy/protocol/canopy-core';
const PROTOCOL_CORE = '@canopy/protocol/canopy-core/core';
const grants: 'core.chat.write'[] = ['core.chat.write'];
const context = (commandId: string): CanopyHandlerContext => ({
  requestId: `req-close-${commandId}`,
  caller: {
    principalId: 'local-desktop-user',
    clientInstanceId: 'test',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants,
  },
  metadata: { idempotencyKey: commandId },
  signal: new AbortController().signal,
});

const target = {
  projectId: 'project',
  worktreeId: 'worktree',
  chatId: 'chat',
};
const ports = {
  hasTerminalTurn: (): Promise<boolean> => Promise.resolve(false),
  loadBookkeeping: (): Promise<typeof ArchiveBookkeeping> =>
    import('../../lib/chat-archive-bookkeeping'),
};

const DESKTOP_CHAT_PORTS = [
  '../../lib/chat-storage-host-ports',
  '../../lib/chat-host-ports/workspace',
  '../../lib/chat-host-ports/repository',
  '../../lib/chat-host-ports/diagnostics',
];

function leaveChatPortsToDaemon(): void {
  for (const path of DESKTOP_CHAT_PORTS) jest.doMock(path, () => ({}));
}

function describeOwner(name: string, cases: () => void): void {
  describe(name, () => {
    beforeAll(() => {
      const protocol = jest.requireActual<object>(PROTOCOL);
      const core = jest.requireActual<object>(PROTOCOL_CORE);
      jest.doMock(PROTOCOL, () => protocol);
      jest.doMock(PROTOCOL_CORE, () => core);
    });
    afterAll(() => {
      jest.dontMock(PROTOCOL);
      jest.dontMock(PROTOCOL_CORE);
    });

    afterEach(() => {
      jest.dontMock('../electron-daemon-owner');
      jest.dontMock('../daemon-delegation-control-route');
      jest.dontMock('@canopy/core-runtime/node/agent/session');
      jest.dontMock('../../agent-secrets/lifecycle');
      jest.dontMock('../../chat-search/service');
      jest.dontMock('../../deferred-tools/reload-coordinator');
      jest.dontMock('../../ledger/session-end-sweep-ports');
      jest.dontMock('../../lib/chat-snapshot-reader');
      jest.dontMock('../../lib/chat-archive-bookkeeping');
      jest.dontMock('../../lib/daemon-watcher-store-route');
      jest.dontMock('../../app-advisor/watchers');
      jest.dontMock('../../lib/paths');
      for (const path of DESKTOP_CHAT_PORTS) jest.dontMock(path);
    });

    cases();
  });
}

const REPLAY_PHASES = {
  drop: ['loading', 'joined', 'partial', 'restored', 'refused watcher'],
  restore: [
    'partial restore',
    'partial live restore',
    'selection live restore',
    'queued batch restore',
    'watcher import restore',
    'restore deadline',
  ],
} as const;
type ReplayGroup = keyof typeof REPLAY_PHASES;
type ReplayPhase = (typeof REPLAY_PHASES)[ReplayGroup][number];

export function registerChatCloseReplaySuite(group: ReplayGroup): void {
  const phases: readonly ReplayPhase[] = REPLAY_PHASES[group];
  describeOwner(
    'the desktop side of a chat core-daemon closes, over a stream drop (CAN-10760)',
    () => {
      it.each(phases)(
        'continues only outstanding teardown on broker replay after a stream drop during %s (CAN-10760)',
        async (phase) => {
          await jest.isolateModulesAsync(async () => {
            leaveChatPortsToDaemon();
            jest.doMock('../electron-daemon-owner', () => ({
              getDaemonPipelineOwnerClient: (): Promise<typeof client> =>
                Promise.resolve(client),
            }));
            const dataRoot = await mkdtemp(join(tmpdir(), 'owner-reconnect-'));
            jest.doMock('../../lib/paths', () => ({
              ...jest.requireActual<object>('../../lib/paths'),
              getDataDir: (): string => dataRoot,
            }));
            const route = jest.requireActual<typeof WatcherDaemon>(
              '../../__tests__/helpers/watcher-daemon',
            );
            const read = jest.fn(route.readWatcherStore);
            jest.doMock('../../lib/daemon-watcher-store-route', () => ({
              ...route,
              readWatcherStore: read,
            }));
            const { createPipelineOwnerChannel } =
              await import('@canopy/core-runtime/node/pipeline/execution/owner-channel');
            const { createDaemonChatCloseHooks } =
              await import('../../../../../core-daemon/src/chat-host-close-hooks');
            const { withDaemonChatClose } =
              await import('../../../../../core-daemon/src/__tests__/chat-close-revocations-suite');
            const {
              answerChatCloseOwnerRequest,
              createElectronChatCloseOwnerHost,
            } = await import('../chat-close-owner-responder');
            const channel = createPipelineOwnerChannel();
            type Stream =
              (typeof channel.handlers.streams)['worker.pipeline.hostRequests'];
            type Item = Parameters<Parameters<Stream>[2]['emit']>[0];
            type Result = Parameters<typeof channel.broker.respond>[2];
            const hooks = createDaemonChatCloseHooks({
              owner: channel,
              dataRoot,
              teardownDeadlineMs: 30_000,
            });
            const ids: string[] = [];
            const answers: Result[] = [];
            let disconnect = (): void => {
              throw new Error('Stream did not open');
            };
            const client = {
              signal: new AbortController().signal,
              instruction: (
                _name: string,
                params: {
                  executionId: string;
                  requestId: string;
                  result: Result;
                },
              ): Promise<unknown> => {
                if (ids.includes(params.requestId)) answers.push(params.result);
                return Promise.resolve(
                  channel.broker.respond(
                    params.executionId,
                    params.requestId,
                    params.result,
                  ),
                );
              },
              openStream: async (
                _name: string,
                params: Parameters<Stream>[0],
                listener: {
                  onFrame: (
                    frame: { kind: 'end' } | { kind: 'item'; item: Item },
                  ) => void;
                },
              ): Promise<{ close(): void }> => {
                const stop = await channel.handlers.streams[
                  'worker.pipeline.hostRequests'
                ](params, context('stream'), {
                  emit: (item) => {
                    if (
                      !('withdrawn' in item) &&
                      item.request.action === 'owner.chat.close.teardown' &&
                      item.request.chatId === 'a'
                    )
                      ids.push(item.requestId);
                    listener.onFrame({ kind: 'item', item });
                    return { daemonEpoch: 'stream', sequence: ids.length + 1 };
                  },
                  end: () => listener.onFrame({ kind: 'end' }),
                });
                disconnect = (): void => listener.onFrame({ kind: 'end' });
                return {
                  close: (): void => {
                    if (typeof stop === 'function') stop();
                  },
                };
              },
            };
            const subscriber =
              await import('../../pipelines/daemon-pipeline-owner');
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const batch = phase === 'queued batch restore';
            const deadline = phase === 'restore deadline';
            const refused = phase === 'refused watcher';
            const selection = phase === 'selection live restore';
            const partial = phase.startsWith('partial') || deadline;
            const restoring = phase.includes('restore');
            const live =
              batch ||
              deadline ||
              refused ||
              phase.includes('live') ||
              phase === 'watcher import restore';
            const selected = Promise.withResolvers<void>();
            const preparing = Promise.withResolvers<void>();
            const prepare = hooks.ports.prepareRestore;
            if (!prepare) throw new Error('Missing restore admission');
            const order = jest.fn();
            const archive = {
              ...hooks.ports,
              prepareRestore: (
                ...args: Parameters<typeof prepare>
              ): ReturnType<typeof prepare> => {
                const result = prepare(...args);
                preparing.resolve();
                return result;
              },
              orderRestore: <T>(work: () => Promise<T>): Promise<T> => {
                order();
                return hooks.ports.orderRestore?.(work) ?? work();
              },
            };
            const { CoreDeferredToolReloads } =
              await import('@canopy/core-runtime/node/agent/deferred-tools');
            const { OperationService } =
              await import('@canopy/core-runtime/node/operations');
            const { OperationLedger } =
              await import('@canopy/core-runtime/node/operations/ledger');
            const { createDesktopDeferredToolReloadHost } =
              await import('../../deferred-tools/reload-host');
            const {
              deferredToolsReloadCoordinator: coordinator,
              setDeferredToolReloads,
              getRegisteredResumeHandler,
            } = await import('../../deferred-tools/reload-coordinator');
            const operations = new OperationService({
              openLedger: (): ReturnType<typeof OperationLedger.open> =>
                OperationLedger.open(join(dataRoot, 'ops.sqlite')),
            });
            const reloads = new CoreDeferredToolReloads({
              operations,
              host: createDesktopDeferredToolReloadHost(),
            });
            setDeferredToolReloads(reloads);
            const cancel = jest.spyOn(reloads, 'cancel');
            const watcherModule = await import('../../app-advisor/watchers');
            const watchers = watcherModule.getAppAdvisorWatcherService();
            const captured = new Set(['old-watcher']);
            const added = Promise.withResolvers<void>();
            const removed = Promise.withResolvers<void>();
            const removeWatchers =
              watchers.removeDelegateWatchersForChat.bind(watchers);
            const remove = jest
              .spyOn(watchers, 'removeDelegateWatchersForChat')
              .mockImplementation(async (...args) => {
                await added.promise;
                try {
                  await removeWatchers(...args);
                } finally {
                  removed.resolve();
                }
              });
            const capture = jest.spyOn(watchers, 'captureDelegateWatcherIds');
            const teardown = jest.fn(async () => {
              if (partial) {
                entered.resolve();
                await release.promise;
              }
            });
            const load = jest.fn(ports.loadBookkeeping);
            const host = createElectronChatCloseOwnerHost({
              ...ports,
              loadBookkeeping: load,
              loadWatchers: async () => {
                if (!partial && !selection && !batch && !refused) {
                  entered.resolve();
                  await release.promise;
                }
                return watcherModule;
              },
              getPort: () => ({ teardownChatClosedOnDaemon: teardown }),
            });
            jest.spyOn(host, 'closeBlockReason').mockResolvedValue(null);
            jest.spyOn(host, 'revokeSecrets').mockResolvedValue(undefined);
            jest.spyOn(host, 'handback').mockResolvedValue(true);
            const signals: AbortSignal[] = [];
            const held = new Set<string>();
            subscriber.setDaemonPipelineOwnerScopeHandler(
              'core:chat-close',
              async (item, signal) => {
                if (item.request.action === 'owner.chat.close.teardown') {
                  if (item.request.chatId !== 'a') {
                    held.add(item.request.chatId);
                    if (held.size === 64) entered.resolve();
                    await release.promise;
                    return {
                      result: {
                        status: 'owner',
                        value: { kind: 'chat.close.teardown', settled: true },
                      },
                    };
                  }
                  signals.push(signal);
                }
                return answerChatCloseOwnerRequest(item, host, signal);
              },
            );
            try {
              await subscriber.ensureDaemonPipelineOwnerSettlement();
              await withDaemonChatClose(
                archive,
                dataRoot,
                async ({
                  target,
                  close,
                  closeLargeBatch,
                  restore,
                  read: state,
                  seedTab,
                }) => {
                  const seed = async (...ids: string[]): Promise<void> => {
                    const now = new Date().toISOString();
                    await writeFile(
                      join(dataRoot, 'app-advisor-watchers.json'),
                      JSON.stringify({
                        version: 1,
                        updatedAt: now,
                        watchers: ids.map((id) => ({
                          version: 1,
                          id,
                          status: 'active',
                          label: id,
                          dedupeKey: id,
                          createdAt: now,
                          updatedAt: now,
                          trigger: 'automation_run',
                          target: { kind: 'automation', automationId: id },
                          destination: { ...target, delegationId: id },
                        })),
                      }),
                    );
                  };
                  await seed('old-watcher');
                  expect(
                    await watchers.captureDelegateWatcherIds(target),
                  ).toEqual(captured);
                  read.mockClear();
                  read.mockImplementationOnce(async (...args) => {
                    const snapshot = await route.readWatcherStore(...args);
                    selected.resolve();
                    if (refused) entered.resolve();
                    if (selection) {
                      entered.resolve();
                      await release.promise;
                    }
                    return snapshot;
                  });
                  const startReload = async (
                    toolCallId: string,
                  ): Promise<string> => {
                    const result = await coordinator.request({
                      scope: target,
                      toolCallId,
                      enabledResources: [],
                      additions: {
                        skillRefs: [],
                        pluginRefs: [],
                        mcpServerRefs: [],
                      },
                    });
                    if (!result.accepted) throw new Error(result.reason);
                    return result.requestId;
                  };
                  const oldHandler = jest.fn();
                  const newHandler = jest.fn();
                  coordinator.registerResumeHandler(target, oldHandler);
                  const oldId = await startReload('old');
                  capture.mockClear();
                  const closing = batch ? closeLargeBatch() : close('drop');
                  await Promise.race([entered.promise, closing]);
                  expect(held.size).toBe(batch ? 64 : 0);
                  expect(ids).toHaveLength(batch ? 0 : 1);
                  expect(cancel).toHaveBeenCalledTimes(batch ? 0 : 1);
                  if (!batch)
                    expect(getRegisteredResumeHandler(target)).toBeUndefined();
                  if (selection || partial || refused) {
                    await Promise.race([selected.promise, closing]);
                    expect(read).toHaveBeenCalledTimes(1);
                    expect(capture).toHaveBeenCalledTimes(1);
                  } else expect(capture).not.toHaveBeenCalled();
                  let queued: Promise<void> | undefined;
                  if (selection) {
                    queued = removeWatchers(target, new Set(['unrelated']));
                    await new Promise((resolve) => setImmediate(resolve));
                    expect(read).toHaveBeenCalledTimes(1);
                  }
                  if (!live || deadline)
                    jest.useFakeTimers({
                      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
                    });
                  if (!live) disconnect();
                  expect(channel.ownerSubscribed()).toBe(live);
                  if (!batch) expect(signals[0].aborted).toBe(false);
                  let restored: Promise<unknown> | undefined;
                  if (deadline) {
                    const before = await state();
                    expect(before.archived).toContain('a');
                    const refusal = expect(
                      restore('a', new Date(Date.now() + 1500).toISOString()),
                    ).rejects.toMatchObject({
                      payload: {
                        kind: 'unavailable',
                        message:
                          'This chat is still closing. Try again in a moment.',
                        retry: {
                          kind: 'after_refresh',
                          resource: 'core.chat.snapshot.get',
                        },
                      },
                    });
                    await Promise.race([preparing.promise, refusal]);
                    await jest.advanceTimersByTimeAsync(500);
                    expect(
                      await Promise.race([
                        refusal.then(() => true),
                        new Promise<boolean>((resolve) =>
                          setImmediate(() => resolve(false)),
                        ),
                      ]),
                    ).toBe(true);
                    expect(await state()).toEqual(before);
                    expect(signals[0].aborted).toBe(false);
                    await expect(seedTab('a')).rejects.toMatchObject({
                      payload: { details: { reason: 'chat_still_closing' } },
                    });
                    expect(await state()).toEqual(before);
                    jest.useRealTimers();
                  } else if (restoring) {
                    restored = restore('a');
                    await Promise.race([preparing.promise, restored]);
                    await new Promise((resolve) => setImmediate(resolve));
                    expect(order).not.toHaveBeenCalled();
                    expect((await state()).archived).toContain('a');
                  }
                  if (phase !== 'joined') release.resolve();
                  if (!live) {
                    await new Promise((resolve) => setImmediate(resolve));
                    if (!partial) expect(capture).not.toHaveBeenCalled();
                    await subscriber.ensureDaemonPipelineOwnerSettlement();
                    jest.useRealTimers();
                  }
                  release.resolve();
                  await Promise.race([selected.promise, closing]);
                  expect(capture).toHaveBeenCalledTimes(1);
                  const selectionCall = capture.mock.results[0];
                  if (selectionCall.type !== 'return')
                    throw new Error('Missing watcher selection');
                  await selectionCall.value;
                  if (!selection) expect(read).toHaveBeenCalledTimes(1);
                  expect(cancel).toHaveBeenCalledTimes(1);
                  expect(getRegisteredResumeHandler(target)).toBeUndefined();
                  const scope = {
                    workspaceId: target.projectId,
                    worktreeId: target.worktreeId,
                    chatId: target.chatId,
                  };
                  expect(reloads.recent(scope, 'old')).toMatchObject({
                    requestId: oldId,
                    lifecycle: { outcome: 'cancelled' },
                  });
                  expect(remove).toHaveBeenCalledTimes(1);
                  expect(answers).toEqual([]);
                  expect(order).not.toHaveBeenCalled();
                  if (selection) {
                    await queued;
                    await seed('old-watcher', 'concurrent');
                  }
                  if (refused) {
                    const effects =
                      await import('../../bots/bot-effect-admission');
                    const { DiscoveryError } =
                      await import('../../project-discovery/errors');
                    jest
                      .spyOn(effects, 'runNonBotEffect')
                      .mockRejectedValueOnce(
                        new DiscoveryError(
                          'cursor_context_changed',
                          'Target unavailable',
                        ),
                      );
                  }
                  added.resolve();
                  await expect(
                    Promise.race([
                      removed.promise.then(() => 'removed'),
                      closing.then(() => 'closed'),
                    ]),
                  ).resolves.toBe('removed');
                  if (deadline) restored = restore('a');
                  let newId: string | undefined;
                  if (restored) {
                    await expect(restored).resolves.toMatchObject({
                      outcome: 'applied',
                    });
                    expect(order).toHaveBeenCalledTimes(1);
                    expect(
                      await watchers.captureDelegateWatcherIds(target),
                    ).toEqual(new Set(selection ? ['concurrent'] : []));
                    coordinator.registerResumeHandler(target, newHandler);
                    newId = await startReload('new');
                    expect(newId).not.toBe(oldId);
                    await seed(
                      ...(selection ? ['concurrent'] : []),
                      'new-watcher',
                    );
                  }
                  await expect(closing).resolves.toMatchObject({
                    outcome: 'applied',
                  });
                  const { chatCloseReplay } =
                    await import('../../lib/chat-close-replay');
                  expect(signals).toHaveLength(1);
                  expect(chatCloseReplay(signals[0])).toBeUndefined();
                  expect(ids).toEqual(live ? [ids[0]] : [ids[0], ids[0]]);
                  expect(load).not.toHaveBeenCalled();
                  expect(cancel).toHaveBeenCalledTimes(1);
                  if (restored) {
                    expect(reloads.active(scope)?.requestId).toBe(newId);
                    expect(getRegisteredResumeHandler(target)).toBe(newHandler);
                  }
                  expect(teardown).toHaveBeenCalledTimes(1);
                  expect(remove).toHaveBeenCalledTimes(1);
                  expect(remove).toHaveBeenCalledWith(
                    target,
                    undefined,
                    undefined,
                    captured,
                  );
                  expect(
                    await watchers.captureDelegateWatcherIds(target),
                  ).toEqual(
                    refused
                      ? captured
                      : selection
                        ? new Set(['concurrent', 'new-watcher'])
                        : restored
                          ? new Set(['new-watcher'])
                          : new Set(),
                  );
                  expect(answers).toEqual([
                    {
                      status: 'owner',
                      value: { kind: 'chat.close.teardown', settled: !refused },
                    },
                  ]);
                  if (refused) {
                    await seed('replacement');
                    await removeWatchers(
                      target,
                      undefined,
                      undefined,
                      captured,
                    );
                    expect(
                      await watchers.captureDelegateWatcherIds(target),
                    ).toEqual(new Set(['replacement']));
                  }
                },
              );
            } finally {
              jest.useRealTimers();
              added.resolve();
              release.resolve();
              await hooks.retryPending();
              subscriber.stopDaemonPipelineOwnerSettlement();
              setDeferredToolReloads(null);
              reloads.close();
              operations.close();
              watchers.shutdown();
              hooks.close();
              await rm(dataRoot, { recursive: true, force: true });
            }
          });
        },
        60_000,
      );
    },
  );
}

export function registerChatCloseOwnerSuite(): void {
  describeOwner(
    'the desktop side of a chat core-daemon closes (CAN-10760)',
    () => {
      it.each(['check', 'fence'] as const)(
        'starts no delegation fence after withdrawal during a %s (CAN-10760)',
        async (phase) => {
          const {
            answerChatCloseOwnerRequest,
            createElectronChatCloseOwnerHost,
          } = await import('../chat-close-owner-responder');
          const host = createElectronChatCloseOwnerHost(ports);
          const controller = new AbortController();
          const checks = jest
            .spyOn(host, 'closeBlockReason')
            .mockImplementation(() => {
              if (phase === 'check') controller.abort();
              return Promise.resolve(null);
            });
          const fence = jest
            .spyOn(host, 'closeDelegations')
            .mockImplementation(() => {
              controller.abort();
              return Promise.resolve();
            });
          await expect(
            answerChatCloseOwnerRequest(
              {
                request: {
                  action: 'owner.chat.close.prepare',
                  projectId: target.projectId,
                  worktreeId: target.worktreeId,
                  chatIds: ['a', 'b'],
                  keepSession: false,
                },
              },
              host,
              controller.signal,
            ),
          ).rejects.toThrow();
          expect(checks).toHaveBeenCalledTimes(phase === 'check' ? 1 : 2);
          expect(fence).toHaveBeenCalledTimes(phase === 'check' ? 0 : 1);
        },
      );

      it.each(['restarted', 'restored', 'withdrawn'] as const)(
        'finishes a paused teardown that no replay will resume, over what it had selected (%s daemon or chat, CAN-10760)',
        async (phase) => {
          await jest.isolateModulesAsync(async () => {
            const first = { name: 'first' };
            const reopened = { name: 'reopened' };
            let current: object | undefined = first;
            const ended: unknown[] = [];
            jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
              ...jest.requireActual<object>(
                '@canopy/core-runtime/node/agent/session',
              ),
              hasAgentSessionRuntime: (): boolean => true,
              getSession: (): object | undefined => current,
              markSessionTeardownCause: jest.fn(),
              destroySession: (): Promise<void> => {
                ended.push(current);
                current = undefined;
                return Promise.resolve();
              },
            }));
            const stopping = Promise.withResolvers<void>();
            const stopped = Promise.withResolvers<void>();
            jest.doMock('../../lib/chat-turn-cancel', () => ({
              cancelChatTurn: (): Promise<void> => {
                stopping.resolve();
                return stopped.promise;
              },
            }));
            const captured = new Set(['old-watcher']);
            const capture = jest.fn(() => Promise.resolve(captured));
            const remove = jest.fn(() => Promise.resolve());
            jest.doMock('../../app-advisor/watchers', () => ({
              getAppAdvisorWatcherService: (): object => ({
                captureDelegateWatcherIds: capture,
                removeDelegateWatchersForChat: remove,
              }),
            }));
            const { createPipelineOwnerChannel } =
              await import('@canopy/core-runtime/node/pipeline/execution/owner-channel');
            type Channel = ReturnType<typeof createPipelineOwnerChannel>;
            type Stream =
              Channel['handlers']['streams']['worker.pipeline.hostRequests'];
            type Item = Parameters<Parameters<Stream>[2]['emit']>[0];
            interface Listener {
              onFrame(
                frame: { kind: 'end' } | { kind: 'item'; item: Item },
              ): void;
            }
            const daemon = (
              daemonEpoch: string,
            ): {
              channel: Channel;
              client: object;
              answers: unknown[];
              drop(): void;
            } => {
              const channel = createPipelineOwnerChannel();
              const answers: unknown[] = [];
              let listener: Listener | undefined;
              return {
                channel,
                answers,
                drop: () => listener?.onFrame({ kind: 'end' }),
                client: {
                  identity: { runtimeId: 'daemon', daemonEpoch },
                  signal: new AbortController().signal,
                  instruction: (
                    _name: string,
                    params: unknown,
                  ): Promise<unknown> => {
                    answers.push(params);
                    return Promise.resolve({});
                  },
                  openStream: async (
                    _name: string,
                    params: Parameters<Stream>[0],
                    opened: Listener,
                  ): Promise<{ close(): void }> => {
                    listener = opened;
                    const stop = await channel.handlers.streams[
                      'worker.pipeline.hostRequests'
                    ](params, context('stream'), {
                      emit: (item) => {
                        opened.onFrame({ kind: 'item', item });
                        return { daemonEpoch, sequence: 1 };
                      },
                      end: () => opened.onFrame({ kind: 'end' }),
                    });
                    return {
                      close: (): void => {
                        if (typeof stop === 'function') stop();
                      },
                    };
                  },
                },
              };
            };
            const before = daemon('before');
            const after = phase === 'withdrawn' ? before : daemon('after');
            let client = before.client;
            jest.doMock('../electron-daemon-owner', () => ({
              getDaemonPipelineOwnerClient: (): Promise<object> =>
                Promise.resolve(client),
            }));
            const { ChatStateService } =
              await import('../../services/chat-state-service');
            const service = new ChatStateService({});
            const {
              answerChatCloseOwnerRequest,
              createElectronChatCloseOwnerHost,
            } = await import('../chat-close-owner-responder');
            const { chatCloseReplay } =
              await import('../../lib/chat-close-replay');
            const host = createElectronChatCloseOwnerHost({
              ...ports,
              getPort: () => service,
            });
            const subscriber =
              await import('../../pipelines/daemon-pipeline-owner');
            let signal: AbortSignal | undefined;
            subscriber.setDaemonPipelineOwnerScopeHandler(
              'core:chat-close',
              (item, raised) => {
                signal = raised;
                return answerChatCloseOwnerRequest(item, host, raised);
              },
            );
            const request = new AbortController();
            try {
              await subscriber.ensureDaemonPipelineOwnerSettlement();
              before.channel.broker
                .raiseOwner(
                  {
                    requestId: 'dropped-close',
                    executionId: 'core:chat-close',
                    jobId: '_run',
                    stepId: '_run',
                    childExecutionId: null,
                    attempt: 0,
                    iteration: 0,
                    owner: null,
                    deadlineAt: new Date(Date.now() + 30_000).toISOString(),
                    request: {
                      action: 'owner.chat.close.teardown',
                      ...target,
                      keepSession: false,
                      archived: true,
                    },
                  },
                  request.signal,
                )
                .catch(() => undefined);
              await stopping.promise;
              before.drop();
              stopped.resolve();
              await new Promise((resolve) => setImmediate(resolve));
              expect(ended).toEqual([]);
              if (phase === 'withdrawn') request.abort();
              if (phase === 'restored') current = reopened;
              client = after.client;
              await subscriber.ensureDaemonPipelineOwnerSettlement();
              const limit = Date.now() + 5_000;
              while (signal && chatCloseReplay(signal) && Date.now() < limit)
                await new Promise((resolve) => setTimeout(resolve, 5));
              expect(ended).toEqual(phase === 'restored' ? [] : [first]);
              expect(current).toBe(phase === 'restored' ? reopened : undefined);
              expect(signal?.aborted).toBe(false);
              expect(capture).toHaveBeenCalledTimes(1);
              expect(remove.mock.calls).toEqual([
                [target, undefined, undefined, captured],
              ]);
              expect(after.answers).toEqual([]);
            } finally {
              stopped.resolve();
              request.abort();
              subscriber.stopDaemonPipelineOwnerSettlement();
              service.disposeTurnHandoff();
              jest.dontMock('../../lib/chat-turn-cancel');
            }
          });
        },
        60_000,
      );

      it('retires no watcher for a paused teardown that had selected none before its daemon went (CAN-10760)', async () => {
        const { createElectronChatCloseOwnerHost } =
          await import('../chat-close-owner-responder');
        const { ChatCloseReplay } = await import('../../lib/chat-close-replay');
        const loading = Promise.withResolvers<typeof Watchers>();
        const capture = jest.fn();
        const teardown = jest.fn();
        const host = createElectronChatCloseOwnerHost({
          ...ports,
          loadWatchers: () => loading.promise,
          getPort: () => ({ teardownChatClosedOnDaemon: teardown }),
        });
        const controller = new AbortController();
        const replay = new ChatCloseReplay(
          controller,
          new Date(Date.now() + 30_000).toISOString(),
        );
        const result = host.teardown(
          target,
          { archived: true, keepSession: false },
          controller.signal,
        );
        replay.pause();
        loading.resolve({
          getAppAdvisorWatcherService: () => ({
            captureDelegateWatcherIds: capture,
          }),
        } as unknown as typeof Watchers);
        await new Promise((resolve) => setImmediate(resolve));
        replay.orphaned();
        await result;
        expect(capture).not.toHaveBeenCalled();
        expect(teardown).not.toHaveBeenCalled();
        replay.dispose();
      });

      it('lets a paused teardown go on past its deadline for a while, and ends one that is not paused (CAN-10760)', async () => {
        const { ChatCloseReplay, CHAT_CLOSE_ORPHAN_LIMIT_MS } =
          await import('../../lib/chat-close-replay');
        jest.useFakeTimers();
        try {
          const deadlineAt = new Date(Date.now() + 1_000).toISOString();
          const [paused, going] = [
            new AbortController(),
            new AbortController(),
          ];
          const orphan = new ChatCloseReplay(paused, deadlineAt);
          new ChatCloseReplay(going, deadlineAt);
          orphan.pause();
          jest.advanceTimersByTime(1_000);
          expect(going.signal.aborted).toBe(true);
          expect(paused.signal.aborted).toBe(false);
          expect(orphan.isOrphan).toBe(true);
          expect(orphan.paused).toBeUndefined();
          orphan.pause();
          expect(orphan.paused).toBeUndefined();
          jest.advanceTimersByTime(CHAT_CLOSE_ORPHAN_LIMIT_MS);
          expect(paused.signal.aborted).toBe(true);
        } finally {
          jest.useRealTimers();
        }
      });

      it('cancels synchronously and retires frozen IDs when bookkeeping rejects (CAN-10760)', async () => {
        await jest.isolateModulesAsync(async () => {
          const remove = jest.fn();
          const ids = new Set(['old']);
          const selected = Promise.withResolvers<ReadonlySet<string>>();
          jest.doMock('../../app-advisor/watchers', () => ({
            getAppAdvisorWatcherService: (): object => ({
              captureDelegateWatcherIds: (): Promise<ReadonlySet<string>> =>
                selected.promise,
              removeDelegateWatchersForChat: remove,
            }),
          }));
          const { deferredToolsReloadCoordinator } =
            await import('../../deferred-tools/reload-coordinator');
          const cancel = jest.fn();
          jest
            .spyOn(deferredToolsReloadCoordinator, 'captureCancellation')
            .mockReturnValue(cancel);
          const { createElectronChatCloseOwnerHost } =
            await import('../chat-close-owner-responder');
          const host = createElectronChatCloseOwnerHost({
            ...ports,
            loadBookkeeping: () => Promise.reject(new Error('load failed')),
            getPort: () => ({ teardownChatClosedOnDaemon: jest.fn() }),
          });
          const controller = new AbortController();
          const result = host.teardown(
            target,
            { archived: true, keepSession: false },
            controller.signal,
          );
          expect(cancel).toHaveBeenCalledTimes(1);
          await new Promise((resolve) => setImmediate(resolve));
          controller.abort();
          selected.resolve(ids);
          await result;
          expect(remove).toHaveBeenCalledWith(
            target,
            undefined,
            undefined,
            ids,
          );
          expect(cancel).toHaveBeenCalledTimes(1);
        });
      }, 60_000);

      it.each(['rejects', 'stalls'] as const)(
        'tears down a real session before watcher selection finishes when bookkeeping %s (CAN-10760)',
        async (mode) => {
          await jest.isolateModulesAsync(async () => {
            const selected = Promise.withResolvers<ReadonlySet<string>>();
            const loading = Promise.withResolvers<typeof ArchiveBookkeeping>();
            const cleanup = jest.fn(() => Promise.resolve());
            const capture = jest.fn(() => selected.promise);
            const remove = jest.fn(() => Promise.resolve());
            const loadBookkeeping = jest.fn(() =>
              mode === 'rejects'
                ? Promise.reject(new Error('bookkeeping unavailable'))
                : loading.promise,
            );
            jest.doMock('../../app-advisor/watchers', () => ({
              getAppAdvisorWatcherService: (): object => ({
                captureDelegateWatcherIds: capture,
                removeDelegateWatchersForChat: remove,
              }),
            }));
            const { ChatStateService } =
              await import('../../services/chat-state-service');
            const service = new ChatStateService({ cleanupSession: cleanup });
            const {
              answerChatCloseOwnerRequest,
              createElectronChatCloseOwnerHost,
            } = await import('../chat-close-owner-responder');
            const host = createElectronChatCloseOwnerHost({
              ...ports,
              loadBookkeeping,
              getPort: () => service,
            });
            const answered = jest.fn();
            const answer = answerChatCloseOwnerRequest(
              {
                request: {
                  action: 'owner.chat.close.teardown',
                  ...target,
                  keepSession: false,
                  archived: true,
                },
              },
              host,
              new AbortController().signal,
            ).then(answered);
            try {
              await new Promise((resolve) => setImmediate(resolve));
              expect(capture).toHaveBeenCalledTimes(1);
              expect(cleanup).toHaveBeenCalledTimes(1);
              expect(cleanup.mock.invocationCallOrder[0]).toBeGreaterThan(
                capture.mock.invocationCallOrder[0],
              );
              expect(loadBookkeeping).not.toHaveBeenCalled();
              expect(answered).not.toHaveBeenCalled();
              selected.resolve(new Set(['old']));
              await answer;
              expect(remove).toHaveBeenCalledWith(
                target,
                undefined,
                undefined,
                new Set(['old']),
              );
              expect(answered).toHaveBeenCalledWith(
                expect.objectContaining({
                  result: {
                    status: 'owner',
                    value: { kind: 'chat.close.teardown', settled: true },
                  },
                }),
              );
            } finally {
              selected.resolve(new Set());
              loading.resolve(ports.loadBookkeeping());
              await answer;
              service.disposeTurnHandoff();
            }
          });
        },
        60_000,
      );

      it('reports an unsettled teardown when both real service cleanup attempts reject (CAN-10760)', async () => {
        await jest.isolateModulesAsync(async () => {
          const remove = jest.fn(() => Promise.resolve());
          jest.doMock('../../app-advisor/watchers', () => ({
            getAppAdvisorWatcherService: (): object => ({
              captureDelegateWatcherIds: () =>
                Promise.resolve(new Set(['old'])),
              removeDelegateWatchersForChat: remove,
            }),
          }));
          const { ChatStateService } =
            await import('../../services/chat-state-service');
          const {
            answerChatCloseOwnerRequest,
            createElectronChatCloseOwnerHost,
          } = await import('../chat-close-owner-responder');
          const cleanupSession = jest.fn(() =>
            Promise.reject(new Error('session still busy')),
          );
          const service = new ChatStateService({
            cleanupSession,
            schedule: (callback): ReturnType<typeof setTimeout> =>
              setTimeout(callback, 0),
          });
          const host = createElectronChatCloseOwnerHost({
            ...ports,
            getPort: () => service,
          });
          try {
            const answer = await answerChatCloseOwnerRequest(
              {
                request: {
                  action: 'owner.chat.close.teardown',
                  ...target,
                  keepSession: false,
                  archived: true,
                },
              },
              host,
              new AbortController().signal,
            );
            expect(cleanupSession).toHaveBeenCalledTimes(2);
            expect(remove).toHaveBeenCalledWith(
              target,
              undefined,
              undefined,
              new Set(['old']),
            );
            expect(answer.result).toMatchObject({
              value: { kind: 'chat.close.teardown', settled: false },
            });
          } finally {
            service.disposeTurnHandoff();
          }
        });
      }, 60_000);

      it.each([
        'changed session',
        'failed capture',
        'failed import',
        'failed reservation',
      ] as const)(
        'reports watcher retirement separately from a %s (CAN-10760)',
        async (phase) => {
          await jest.isolateModulesAsync(async () => {
            let session = {};
            const capture = jest.fn(() => {
              if (phase === 'failed reservation')
                throw new Error('Queue unavailable');
              if (phase === 'failed capture')
                return Promise.reject(new Error('store unavailable'));
              session = {};
              return Promise.resolve(new Set(['old']));
            });
            const remove = jest.fn();
            jest.doMock('../../app-advisor/watchers', () => ({
              getAppAdvisorWatcherService: (): object => ({
                captureDelegateWatcherIds: capture,
                removeDelegateWatchersForChat: remove,
              }),
            }));
            jest.doMock('@canopy/core-runtime/node/agent/session', () => ({
              ...jest.requireActual<object>(
                '@canopy/core-runtime/node/agent/session',
              ),
              hasAgentSessionRuntime: (): boolean => true,
              getSession: (): object => session,
              markSessionTeardownCause: jest.fn(),
            }));
            const {
              answerChatCloseOwnerRequest,
              createElectronChatCloseOwnerHost,
            } = await import('../chat-close-owner-responder');
            const { deferredToolsReloadCoordinator } =
              await import('../../deferred-tools/reload-coordinator');
            const cancel = jest.fn();
            jest
              .spyOn(deferredToolsReloadCoordinator, 'captureCancellation')
              .mockReturnValue(cancel);
            const teardown = jest.fn();
            const host = createElectronChatCloseOwnerHost({
              ...ports,
              ...(phase === 'failed import' && {
                loadWatchers: (): Promise<never> =>
                  Promise.reject(new Error('module unavailable')),
              }),
              getPort: () => ({ teardownChatClosedOnDaemon: teardown }),
            });
            const answer = await answerChatCloseOwnerRequest(
              {
                request: {
                  action: 'owner.chat.close.teardown',
                  ...target,
                  archived: true,
                  keepSession: false,
                },
              },
              host,
              new AbortController().signal,
            );
            expect(capture).toHaveBeenCalledTimes(
              phase === 'failed import' ? 0 : 1,
            );
            expect(answer.result).toMatchObject({
              value: { settled: phase === 'changed session' },
            });
            expect(cancel).toHaveBeenCalledTimes(1);
            if (phase === 'changed session') {
              expect(teardown).not.toHaveBeenCalled();
              expect(remove).toHaveBeenCalledWith(
                target,
                undefined,
                undefined,
                new Set(['old']),
              );
            } else {
              expect(remove).not.toHaveBeenCalled();
              expect(teardown).toHaveBeenCalledTimes(1);
            }
          });
        },
        60_000,
      );

      it('expires an unreachable close answer at its original deadline (CAN-10760)', async () => {
        await jest.isolateModulesAsync(async () => {
          const { markUnreachable } =
            await import('../electron-daemon-connection');
          const send = jest
            .fn()
            .mockRejectedValue(
              markUnreachable(new Error('offline'), 'connection_lost'),
            );
          const request = {
            requestId: 'held-close',
            executionId: 'core:chat-close',
            jobId: '_run',
            stepId: '_run',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(Date.now() + 1000).toISOString(),
            request: {
              action: 'owner.chat.close.teardown',
              ...target,
              keepSession: false,
              archived: true,
            },
          } as const;
          let emit: (deadlineAt?: string) => void = () => {
            throw new Error('No subscription');
          };
          const client = {
            signal: new AbortController().signal,
            instruction: send,
            openStream: (
              _name: string,
              _params: unknown,
              listener: {
                onFrame(frame: { kind: 'item'; item: typeof request }): void;
              },
            ): Promise<{ close(): void }> => {
              emit = (deadlineAt = request.deadlineAt): void =>
                listener.onFrame({
                  kind: 'item',
                  item: { ...request, deadlineAt },
                });
              return Promise.resolve({ close: jest.fn() });
            },
          };
          jest.doMock('../electron-daemon-owner', () => ({
            getDaemonPipelineOwnerClient: (): Promise<typeof client> =>
              Promise.resolve(client),
          }));
          const subscriber =
            await import('../../pipelines/daemon-pipeline-owner');
          const signals: AbortSignal[] = [];
          const hung = Promise.withResolvers<void>();
          subscriber.setDaemonPipelineOwnerScopeHandler(
            'core:chat-close',
            (_item, signal) => {
              signals.push(signal);
              return (
                signals.length === 2 ? hung.promise : Promise.resolve()
              ).then(
                () =>
                  ({
                    result: {
                      status: 'owner',
                      value: { kind: 'chat.close.teardown', settled: true },
                    },
                  }) as const,
              );
            },
          );
          try {
            await subscriber.ensureDaemonPipelineOwnerSettlement();
            jest.useFakeTimers({ now: Date.parse(request.deadlineAt) - 1000 });
            emit();
            await jest.advanceTimersByTimeAsync(0);
            expect(send).toHaveBeenCalledTimes(2);
            expect(signals[0].aborted).toBe(false);
            await jest.advanceTimersByTimeAsync(1001);
            expect(signals[0].aborted).toBe(true);
            emit();
            await jest.advanceTimersByTimeAsync(0);
            expect(send).toHaveBeenCalledTimes(2);
            expect(signals).toHaveLength(1);
            emit(new Date(Date.now() + 1000).toISOString());
            await jest.advanceTimersByTimeAsync(0);
            expect(signals).toHaveLength(2);
            await jest.advanceTimersByTimeAsync(1001);
            expect(signals[1].aborted).toBe(true);
            send.mockResolvedValue(undefined);
            emit(new Date(Date.now() + 1000).toISOString());
            await jest.advanceTimersByTimeAsync(0);
            expect(signals).toHaveLength(3);
            hung.resolve();
            await jest.advanceTimersByTimeAsync(0);
            expect(send).toHaveBeenCalledTimes(3);
          } finally {
            hung.resolve();
            jest.useRealTimers();
            subscriber.stopDaemonPipelineOwnerSettlement();
          }
        });
      }, 60_000);

      it.each([
        [{ status: 'allowed' }, { status: 'unknown', code: 'answer_resent' }],
        [
          { status: 'refused', code: 'not_found', message: 'It is gone.' },
          { status: 'refused', code: 'not_found', message: 'It is gone.' },
        ],
      ] as const)(
        'sends the answer %j about the sender of a queued message again as %j',
        async (answer, resent) => {
          await jest.isolateModulesAsync(async () => {
            const { markUnreachable } =
              await import('../electron-daemon-connection');
            const send = jest
              .fn()
              .mockRejectedValueOnce(
                markUnreachable(new Error('offline'), 'connection_lost'),
              )
              .mockResolvedValue(undefined);
            let emit: (item: object) => void = () => {
              throw new Error('No subscription');
            };
            const client = {
              signal: new AbortController().signal,
              instruction: send,
              openStream: (
                _name: string,
                _params: unknown,
                listener: { onFrame(frame: object): void },
              ): Promise<{ close(): void }> => {
                emit = (item): void => listener.onFrame({ kind: 'item', item });
                return Promise.resolve({ close: jest.fn() });
              },
            };
            jest.doMock('../electron-daemon-owner', () => ({
              getDaemonPipelineOwnerClient: (): Promise<typeof client> =>
                Promise.resolve(client),
            }));
            const subscriber =
              await import('../../pipelines/daemon-pipeline-owner');
            const said = (value: object): object => ({
              result: {
                status: 'owner',
                value: { kind: 'chat.agentSend.check', answer: value },
              },
            });
            subscriber.setDaemonPipelineOwnerScopeHandler(
              'core:chat-agent-send',
              () =>
                Promise.resolve({
                  result: {
                    status: 'owner',
                    value: { kind: 'chat.agentSend.check', answer },
                  },
                }),
            );
            try {
              await subscriber.ensureDaemonPipelineOwnerSettlement();
              const sender = {
                kind: 'project',
                projectType: 'code',
                projectId: 'sender-project',
                taskId: 'sender-task',
                chatId: 'sender-chat',
              };
              const held = WorkerPipelineHostRequestSchema.parse({
                requestId: 'held-check',
                executionId: 'core:chat-agent-send',
                jobId: '_run',
                stepId: '_run',
                childExecutionId: null,
                attempt: 0,
                iteration: 0,
                owner: null,
                deadlineAt: new Date(Date.now() + 5_000).toISOString(),
                request: {
                  action: 'owner.chat.agentSend.check',
                  ...target,
                  messageId: 'm-1',
                  agentSend: {
                    agentSent: {
                      sender,
                      chatTitle: 'Sender chat',
                      projectLabel: 'Sender project',
                    },
                    provenance: {
                      version: 1,
                      capturedAt: '2026-12-22T09:00:00.000Z',
                      acceptedInputId: 'm-1',
                      botModeOrigins: [],
                      sender,
                      owner: { kind: 'personal' },
                    },
                    hiddenContext: {
                      kind: 'agent-sender-context',
                      text: 'From the sender',
                    },
                  },
                },
              });
              emit(held);
              for (
                let tries = 0;
                send.mock.calls.length < 2 && tries < 100;
                tries += 1
              )
                await new Promise((resolve) => setTimeout(resolve, 10));
              expect(
                send.mock.calls.map(([, params]: unknown[]) => params),
              ).toMatchObject([said(answer), said(resent)]);
            } finally {
              subscriber.stopDaemonPipelineOwnerSettlement();
            }
          });
        },
        60_000,
      );

      it('drops a withdrawn owner teardown stalled before the first destructive lookup', async () => {
        const {
          answerChatCloseOwnerRequest,
          createElectronChatCloseOwnerHost,
        } = await import('../chat-close-owner-responder');
        const controller = new AbortController();
        const loading = Promise.withResolvers<typeof Watchers>();
        const cancel = jest.fn();
        const remove = jest.fn();
        const teardown = jest.fn();
        const host = createElectronChatCloseOwnerHost({
          ...ports,
          loadWatchers: () => loading.promise,
          loadBookkeeping: cancel,
          getPort: () => ({ teardownChatClosedOnDaemon: teardown }),
        });
        const result = answerChatCloseOwnerRequest(
          {
            request: {
              action: 'owner.chat.close.teardown',
              ...target,
              keepSession: false,
              archived: true,
            },
          },
          host,
          controller.signal,
        );
        controller.abort();
        const capture = jest.fn();
        jest.doMock('../../app-advisor/watchers', () => ({
          getAppAdvisorWatcherService: (): object => ({
            captureDelegateWatcherIds: capture,
            removeDelegateWatchersForChat: remove,
          }),
        }));
        loading.resolve(import('../../app-advisor/watchers'));
        await expect(result).resolves.toMatchObject({
          result: {
            status: 'owner',
            value: { kind: 'chat.close.teardown', settled: false },
          },
        });
        expect(cancel).not.toHaveBeenCalled();
        expect(teardown).not.toHaveBeenCalled();
        expect(capture).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
      });

      it.each(['offline', 'batch', 'desktop', 'direct', 'teardown'] as const)(
        'revokes only pre-close vault values after restore during %s cleanup (CAN-10760)',
        async (order) => {
          jest.resetModules();
          leaveChatPortsToDaemon();
          const {
            answerChatCloseOwnerRequest,
            createElectronChatCloseOwnerHost,
          } = await import('../chat-close-owner-responder');
          const { ChatSecretStore, setChatSecretStoreForTests } =
            await import('../../agent-secrets/chat-secret-store');
          const { createPipelineOwnerChannel } =
            await import('@canopy/core-runtime/node/pipeline/execution/owner-channel');
          const { createDaemonChatCloseHooks } =
            await import('../../../../../core-daemon/src/chat-host-close-hooks');
          const { withDaemonChatClose } =
            await import('../../../../../core-daemon/src/__tests__/chat-close-revocations-suite');
          const dataRoot = await mkdtemp(join(tmpdir(), 'close-vault-'));
          let clock = Date.now();
          const vault = new ChatSecretStore({
            dataRoot: (): string => dataRoot,
            now: (): number => clock,
            filePath: (): string => join(dataRoot, 'chat-secrets.json'),
            auditFilePath: (): string => join(dataRoot, 'audit.jsonl'),
            encryption: {
              available: (): boolean => false,
              encrypt: (): Buffer => Buffer.alloc(0),
              decrypt: (): string => '',
            },
          });
          setChatSecretStoreForTests(vault);
          const owner = createPipelineOwnerChannel();
          const desktop = order !== 'offline' && order !== 'batch';
          let connected = order !== 'offline';
          const host = createElectronChatCloseOwnerHost(ports);
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          const revoked: string[] = [];
          const boundaries: { cutoff?: number; closeId?: string }[] = [];
          let preparedAt = 0;
          const revoke = host.revokeSecrets.bind(host);
          jest
            .spyOn(host, 'revokeSecrets')
            .mockImplementation(async (target, cutoff, closeId) => {
              revoked.push(target.chatId);
              boundaries.push({ cutoff, closeId });
              if (
                (order === 'desktop' || order === 'batch') &&
                target.chatId === 'a'
              ) {
                entered.resolve();
                await release.promise;
              }
              await revoke(target, cutoff, closeId);
            });
          jest
            .spyOn(host, 'closeBlockReason')
            .mockImplementation(async (projectId, worktreeId, chatId) => {
              if (chatId === 'b') {
                clock += 60_000;
                await vault.put(
                  { projectId, worktreeId, chatId },
                  { DURING_PREPARE: 'before' },
                );
                await new Promise((resolve) => setTimeout(resolve, 5));
                preparedAt = Date.now();
              }
              return null;
            });
          jest.spyOn(host, 'closeDelegations').mockResolvedValue(undefined);
          const tearingDown = jest
            .spyOn(host, 'teardown')
            .mockImplementation(async (target) => {
              if (order !== 'teardown') return;
              if (target.chatId === 'a') entered.resolve();
              await release.promise;
            });
          jest.spyOn(host, 'handback').mockResolvedValue(true);
          jest
            .spyOn(owner, 'ownerSubscribed')
            .mockImplementation(() => connected);
          jest.spyOn(owner.broker, 'servesOwner').mockReturnValue(true);
          jest
            .spyOn(owner.broker, 'raiseOwner')
            .mockImplementation((envelope, signal) =>
              answerChatCloseOwnerRequest(envelope, host, signal),
            );
          const hooks = createDaemonChatCloseHooks({
            owner,
            dataRoot,
            local: desktop
              ? undefined
              : {
                  blockReasons: (): Promise<Map<string, never>> =>
                    Promise.resolve(new Map<string, never>()),
                  turnHeld: (): boolean => false,
                  hasLiveWorker: (): boolean => false,
                  stopWorkers: (): Promise<void> => Promise.resolve(),
                  stopDelegates: (): Promise<void> => Promise.resolve(),
                  recordArchived: (): Promise<boolean> => Promise.resolve(true),
                },
          });
          try {
            await withDaemonChatClose(
              hooks.ports,
              dataRoot,
              async ({ target, close, closeBatch, restore }) => {
                const scope = {
                  ...target,
                  chatId: order === 'offline' ? 'a' : 'b',
                };
                await vault.put(scope, {
                  OLD_KEY: 'before',
                  REUSED_KEY: 'before',
                });
                const closing =
                  order === 'offline' ? close('offline') : closeBatch(desktop);
                if (order === 'direct' || order === 'teardown') {
                  if (order === 'teardown') {
                    await Promise.race([entered.promise, closing]);
                    const b = tearingDown.mock.calls.find(
                      ([target]) => target.chatId === 'b',
                    );
                    expect(b?.[2]?.aborted).toBe(false);
                    const restoring = restore('b');
                    release.resolve();
                    await expect(restoring).resolves.toMatchObject({
                      outcome: 'applied',
                    });
                    expect(b?.[2]?.aborted).toBe(false);
                  }
                  await expect(closing).resolves.toMatchObject({
                    outcome: 'applied',
                  });
                  expect(revoked).toEqual(['a', 'b']);
                  expect(boundaries[1].cutoff).toBeGreaterThanOrEqual(
                    preparedAt,
                  );
                  expect(boundaries[1].closeId).toEqual(expect.any(String));
                  await expect(
                    readFile(
                      join(dataRoot, 'chat-close', 'pending-close-ids.json'),
                    ),
                  ).rejects.toMatchObject({ code: 'ENOENT' });
                  if (order === 'direct')
                    await expect(restore('b')).resolves.toMatchObject({
                      outcome: 'applied',
                    });
                  expect(await vault.listNames(scope)).toEqual([]);
                  return;
                }
                if (order !== 'offline') {
                  const first = await Promise.race([
                    entered.promise.then(() => 'entered'),
                    closing,
                  ]);
                  expect(first).toBe('entered');
                  expect(revoked).toEqual(['a']);
                } else
                  await expect(closing).resolves.toMatchObject({
                    outcome: 'applied',
                  });
                await expect(restore(scope.chatId)).resolves.toMatchObject({
                  outcome: 'applied',
                });
                expect(await vault.listNames(scope)).toEqual([]);
                clock -= 120_000;
                const refused = await vault.put(scope, {
                  REUSED_KEY: 'refused',
                });
                await refused();
                expect(await vault.listNames(scope)).toEqual([]);
                const undo = await vault.put(scope, {
                  NEW_KEY: 'after',
                  REUSED_KEY: 'after',
                });
                connected = true;
                release.resolve();
                await expect(closing).resolves.toMatchObject({
                  outcome: 'applied',
                });
                if (order === 'offline') await hooks.retryPending();
                expect(revoked).toEqual(
                  order === 'offline' ? ['a'] : ['a', 'b'],
                );
                expect(boundaries[0].cutoff).toBeGreaterThanOrEqual(preparedAt);
                expect(boundaries[0].closeId).toEqual(expect.any(String));
                if (order !== 'offline')
                  expect(boundaries[1]).toEqual(boundaries[0]);
                expect(await vault.listNames(scope)).toEqual([
                  'NEW_KEY',
                  'REUSED_KEY',
                ]);
                await undo();
                expect(await vault.listNames(scope)).toEqual([]);
              },
            );
          } finally {
            release.resolve();
            hooks.close();
            setChatSecretStoreForTests(null);
            await rm(dataRoot, { recursive: true, force: true });
          }
        },
        60_000,
      );

      it('keeps a daemon cleanup retry withdrawable until it settles (CAN-10760)', async () => {
        await jest.isolateModulesAsync(async () => {
          const { ChatStateService } =
            await import('../../services/chat-state-service');
          const controller = new AbortController();
          const cleanupSession = jest
            .fn<Promise<void>, []>()
            .mockRejectedValueOnce(new Error('provider still busy'))
            .mockResolvedValue(undefined);
          const service = new ChatStateService({
            cleanupSession,
            schedule: (callback): ReturnType<typeof setTimeout> =>
              setTimeout(() => {
                controller.abort();
                callback();
              }, 0),
          });
          try {
            await service.teardownChatClosedOnDaemon(
              target,
              false,
              controller.signal,
            );
            expect(controller.signal.aborted).toBe(true);
            expect(cleanupSession).toHaveBeenCalledTimes(1);
          } finally {
            service.disposeTurnHandoff();
          }
        });
      }, 60_000);

      it.each([
        ['ends', 'held', true],
        ['once withdrawn, leaves alone', 'withdrawn', true],
        ['once no daemon holds its ID, leaves alone', 'orphaned', true],
        [
          'once no daemon holds its ID, ends the one it had without',
          'orphaned',
          false,
        ],
      ])(
        'for a chat core-daemon closed, %s a session that started while its delegation scope closed (CAN-10760)',
        async (_what, state, restarts) => {
          await jest.isolateModulesAsync(async () => {
            const { ChatStateService } =
              await import('../../services/chat-state-service');
            const { ChatCloseReplay } =
              await import('../../lib/chat-close-replay');
            const sessions =
              await import('@canopy/core-runtime/node/agent/session');
            const turnCancel = await import('../../lib/chat-turn-cancel');
            const controller = new AbortController();
            const replay = new ChatCloseReplay(
              controller,
              new Date(Date.now() + 30_000).toISOString(),
            );
            const first: Partial<AgentSession> = {};
            const late: Partial<AgentSession> = {};
            let current = first;
            const ended: Partial<AgentSession>[] = [];
            jest
              .spyOn(sessions, 'hasAgentSessionRuntime')
              .mockReturnValue(true);
            jest
              .spyOn(sessions, 'getSession')
              .mockImplementation(() => current as AgentSession);
            const destroy = jest
              .spyOn(sessions, 'destroySession')
              .mockImplementation(() => {
                ended.push(current);
                return Promise.resolve();
              });
            jest
              .spyOn(turnCancel, 'cancelChatTurn')
              .mockResolvedValue(undefined);
            const closeScope = jest.fn((): Promise<void> => {
              if (restarts) current = late;
              if (state === 'withdrawn') controller.abort();
              if (state === 'orphaned') replay.orphaned();
              return Promise.resolve();
            });
            sessions.installDelegationLifecycle({
              shutdown: (): Promise<void> => Promise.resolve(),
              isDeliveryActive: () => false,
              claimDelivery: () => false,
              releaseDelivery: (): void => undefined,
              retireDelivery: (): void => undefined,
              needsScopeClose: () => true,
              closeScope,
            });
            const service = new ChatStateService({});
            try {
              await service.teardownChatClosedOnDaemon(
                target,
                false,
                controller.signal,
              );
              expect(closeScope).toHaveBeenCalledTimes(1);
              const left = restarts && state !== 'held';
              expect(ended).toHaveLength(left ? 0 : 1);
              if (!left) expect(ended[0]).toBe(restarts ? late : first);
              if (!left)
                expect(destroy.mock.calls).toEqual([
                  [
                    target.projectId,
                    target.worktreeId,
                    target.chatId,
                    {
                      retainDelegations: true,
                      ...(state === 'held' && { closesChat: true }),
                    },
                  ],
                ]);
            } finally {
              replay.dispose();
              service.disposeTurnHandoff();
            }
          });
        },
        60_000,
      );
    },
  );
}
