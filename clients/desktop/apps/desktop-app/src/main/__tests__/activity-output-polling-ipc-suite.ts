import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  type CanopyHandlerContext,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
} from '@canopy/core-runtime';
import {
  createCoreActivityOutputPollingModule,
  DaemonActivityOutputPoller,
} from '@canopy/core-runtime/node/activity/output-poller';
import { createCoreActivityBgTasksHostBridge } from '@canopy/core-runtime/node/activity/bg-tasks-host-bridge';
import {
  createCoreCloneJobModule,
  DaemonCloneJobRegistry,
} from '@canopy/core-runtime/node/clone-jobs/registry';
import {
  IPC_CHANNELS,
  type ActivityBgProcessOutputEvent,
  type CloneJobSnapshot,
} from '@canopy/desktop-shared/types';
import { toAppError } from '@canopy/protocol/app-errors';
import type {
  CoreActivityBgTasksHostRequestPayload,
  CoreActivityBgTasksHostRequestsItem,
  CoreActivityBgTasksHostResponsePayload,
  CoreActivityOutputPollingEventsItem,
  CoreCloneJobEventsItem,
} from '@canopy/protocol/canopy-core';
import * as electronDaemonAccess from '../canopy-runtime/electron-daemon-access';
import { markUnreachable } from '../canopy-runtime/electron-daemon-connection';
import * as electronDaemonHealth from '../canopy-runtime/electron-daemon-health';
import { REMOTE_DEVICE_PRINCIPAL_PREFIX } from '../canopy-runtime/desktop-ipc-caller';
import { registerActivityPanelHandlers } from '../ipc/activity-panel';
import { registerCloneJobHandlers } from '../ipc/clone-jobs';
import * as ipcRegister from '../ipc/register';
import {
  flushAndStopOutputPollingForSession,
  stopAllOutputPolling,
} from '../lib/bg-output-poller';
import {
  createDaemonActivityBgTasksRoute,
  DAEMON_ACTIVITY_BG_TASKS_PLATFORMS,
  listLiveBgTasksInDaemon,
  resetDaemonActivityBgTasksForTests,
  stopBgProcessInDaemon,
} from '../lib/daemon-activity-bg-tasks-route';
import {
  DAEMON_ACTIVITY_OUTPUT_POLLING_PLATFORMS,
  resetDaemonActivityOutputPollingForTests,
} from '../lib/daemon-activity-output-polling-route';
import {
  DAEMON_CLONE_JOBS_PLATFORMS,
  resetDaemonCloneJobsForTests,
} from '../lib/daemon-clone-jobs-route';
import * as sessionEndedTasks from '../lib/session-ended-background-tasks';
import * as windowSend from '../lib/window-send';
import { getCloneJobs, shutdownCloneJobs } from '../services/clone-jobs-host';

type RegisteredIpcHandler = (event: unknown, ...args: unknown[]) => unknown;

const waitUntil = async (
  done: () => boolean,
  timeoutMs = 5_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for IPC output polling condition');
};

export function registerActivityOutputPollingIpcSuite(): void {
  describe('activity:start-output-polling and activity:stop-output-polling on core-daemon (CAN-9912)', () => {
    it('selects darwin, linux, and win32 for daemon activity output polling', () => {
      expect(DAEMON_ACTIVITY_OUTPUT_POLLING_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('routes local polling to core-daemon, streams CAN-9024/CAN-10386 output batches, refuses remote callers, and keeps CLAUDE_CODE_TMPDIR local', async () => {
      const handlers = new Map<string, RegisteredIpcHandler>();
      const regSpy = jest
        .spyOn(ipcRegister, 'registerIpcHandler')
        .mockImplementation((channel, fn) => {
          handlers.set(channel, fn as RegisteredIpcHandler);
        });
      const pushSpy = jest
        .spyOn(windowSend, 'sendToAllWindows')
        .mockImplementation(() => undefined);

      const poller = new DaemonActivityOutputPoller({
        os: hostOperatingSystem(),
        pollIntervalMs: 30,
      });
      const module = createCoreActivityOutputPollingModule({ poller });
      const instructionCalls: Array<{ op: string; params: unknown }> = [];
      const streamListeners = new Set<
        (frame: {
          kind: 'item';
          item: CoreActivityOutputPollingEventsItem;
        }) => void
      >();
      const unsubscribePoller = poller.subscribe((event) => {
        for (const listener of streamListeners) {
          listener({ kind: 'item', item: event });
        }
      });

      const peerContext = {
        signal: new AbortController().signal,
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:activity-output-polling',
          authorityId: 'auth-test',
          interfaceKind: 'desktop' as const,
          dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
          grants: ['core.activity.read', 'core.activity.write'],
        },
      };

      const mockClient = {
        signal: new AbortController().signal,
        manifest: {
          has: (_section: string, name: string): boolean =>
            name === 'core.activity.outputPolling.start' ||
            name === 'core.activity.outputPolling.stop' ||
            name === 'core.activity.outputPolling.events',
        },
        instruction: jest.fn((op: string, params: unknown) => {
          instructionCalls.push({ op, params });
          const handler = module.handlers.instructions[op];
          if (!handler) throw new Error(`Missing handler ${op}`);
          return Promise.resolve(
            handler(params as never, peerContext as never),
          );
        }),
        openStream: jest.fn(() =>
          Promise.resolve({
            onFrame: (
              cb: (frame: {
                kind: 'item';
                item: CoreActivityOutputPollingEventsItem;
              }) => void,
            ) => {
              streamListeners.add(cb);
              return (): void => {
                streamListeners.delete(cb);
              };
            },
            close: () => {
              streamListeners.clear();
            },
          }),
        ),
      };

      const filesSpy = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          canonicalDataRoot: tmpdir(),
        });
      const connSpy = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: () => Promise.resolve({ client: mockClient }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >);
      const healthSpy = jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >);

      const remoteEvent = { remote: true };
      registerActivityPanelHandlers(() => null, {
        dispatcher: {} as never,
        resolveCaller: (event) => ({
          principalId: Object.is(event, remoteEvent)
            ? `${REMOTE_DEVICE_PRINCIPAL_PREFIX}dev-1`
            : 'local-desktop-user',
          clientInstanceId: 'test',
          authorityId: 'auth-test',
          interfaceKind: 'desktop',
          grants: [],
        }),
      });

      const start = handlers.get(IPC_CHANNELS.activityStartOutputPolling);
      const stop = handlers.get(IPC_CHANNELS.activityStopOutputPolling);
      if (!start || !stop) throw new Error('Polling handlers not registered');

      const folder = realpathSync(mkdtempSync(join(tmpdir(), 'can9912-ipc-')));
      const outputFile = join(folder, 'task.output');
      const ids = {
        projectId: 'project',
        worktreeId: 'worktree',
        chatId: 'chat',
        taskId: 'poll-1',
      };

      const pushedEvents = (): ActivityBgProcessOutputEvent[] =>
        pushSpy.mock.calls
          .filter(
            ([channel]) => channel === IPC_CHANNELS.activityBgProcessOutput,
          )
          .map(([, event]) => event as ActivityBgProcessOutputEvent);

      try {
        // Remote caller is refused before touching the daemon.
        await expect(
          Promise.resolve()
            .then(() => start(remoteEvent, { ...ids, outputFile }))
            .catch((error: unknown) => toAppError(error)),
        ).resolves.toMatchObject({ code: 'input.not_accepted' });
        expect(instructionCalls).toHaveLength(0);

        // Local caller routes to daemon and streams CAN-9024 batches.
        writeFileSync(outputFile, 'one\ntwo\n');
        await start({}, { ...ids, outputFile });
        await waitUntil(() =>
          pushedEvents()
            .flatMap((e) => e.lines)
            .includes('two'),
        );

        writeFileSync(outputFile, 'one\ntwo\n\nthree\r\nfou');
        await waitUntil(() =>
          pushedEvents()
            .flatMap((e) => e.lines)
            .includes('three'),
        );

        writeFileSync(outputFile, 'one\ntwo\n\nthree\r\nfour\nfive\n');
        await waitUntil(() =>
          pushedEvents()
            .flatMap((e) => e.lines)
            .includes('five'),
        );

        for (const ev of pushedEvents()) {
          expect(ev.lines).not.toEqual([...ev.lines.slice(0, -1), '']);
        }
        expect(pushedEvents().flatMap((e) => e.lines)).toEqual([
          'one',
          'two',
          '',
          'three',
          'four',
          'five',
        ]);
        expect(instructionCalls[0]).toMatchObject({
          op: 'core.activity.outputPolling.start',
          params: { ...ids, outputFile },
        });

        // Stop routes to core.activity.outputPolling.stop.
        await stop({}, ids);
        expect(instructionCalls.at(-1)).toMatchObject({
          op: 'core.activity.outputPolling.stop',
          params: ids,
        });

        // Relative path (CAN-10386): sends checked absolute path + displayOutputFile.
        const prevCwd = process.cwd();
        const relIds = { ...ids, taskId: 'poll-rel' };
        try {
          process.chdir(folder);
          await start({}, { ...relIds, outputFile: 'task.output' });
          await waitUntil(() =>
            pushedEvents().some((e) => e.taskId === 'poll-rel'),
          );
          const relEvent = pushedEvents().find((e) => e.taskId === 'poll-rel');
          expect(relEvent?.outputFile).toBe('task.output');
          expect(
            instructionCalls.find(
              (c) =>
                c.op === 'core.activity.outputPolling.start' &&
                (c.params as { taskId?: string }).taskId === 'poll-rel',
            )?.params,
          ).toMatchObject({
            outputFile,
            displayOutputFile: 'task.output',
          });
        } finally {
          process.chdir(prevCwd);
        }

        // Session teardown flushes daemon pollers.
        await flushAndStopOutputPollingForSession('project/worktree/chat');
        expect(
          instructionCalls.some(
            (c) =>
              c.op === 'core.activity.outputPolling.stop' &&
              (c.params as { flush?: boolean }).flush === true,
          ),
        ).toBe(true);

        // CLAUDE_CODE_TMPDIR path stays in-process (never sent to daemon).
        if (process.getuid !== undefined) {
          const prevClaude = process.env.CLAUDE_CODE_TMPDIR;
          const claudeBase = realpathSync(
            mkdtempSync(join(tmpdir(), 'can9912-claude-')),
          );
          const claudeDir = join(claudeBase, `claude-${process.getuid()}`);
          mkdirSync(claudeDir, { mode: 0o700 });
          const claudeFile = join(claudeDir, 'claude-task.output');
          writeFileSync(claudeFile, 'from-claude-root\n');
          const callsBefore = instructionCalls.length;
          try {
            process.env.CLAUDE_CODE_TMPDIR = claudeBase;
            await start(
              {},
              { ...ids, taskId: 'poll-claude', outputFile: claudeFile },
            );
            await waitUntil(() =>
              pushedEvents().some((e) => e.taskId === 'poll-claude'),
            );
            expect(instructionCalls.length).toBe(callsBefore);
            expect(
              pushedEvents()
                .filter((e) => e.taskId === 'poll-claude')
                .flatMap((e) => e.lines),
            ).toContain('from-claude-root');
          } finally {
            stopAllOutputPolling();
            if (prevClaude === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
            else process.env.CLAUDE_CODE_TMPDIR = prevClaude;
            rmSync(claudeBase, { recursive: true, force: true });
          }
        }
      } finally {
        unsubscribePoller();
        poller.stopAll();
        stopAllOutputPolling();
        resetDaemonActivityOutputPollingForTests();
        filesSpy.mockRestore();
        connSpy.mockRestore();
        healthSpy.mockRestore();
        pushSpy.mockRestore();
        regSpy.mockRestore();
        rmSync(folder, { recursive: true, force: true });
      }
    });

    it('records noteFallback and falls back to confined in-process polling when daemon is unreachable', async () => {
      const handlers = new Map<string, RegisteredIpcHandler>();
      const regSpy = jest
        .spyOn(ipcRegister, 'registerIpcHandler')
        .mockImplementation((channel, fn) => {
          handlers.set(channel, fn as RegisteredIpcHandler);
        });
      const pushSpy = jest
        .spyOn(windowSend, 'sendToAllWindows')
        .mockImplementation(() => undefined);
      const noteFallback = jest.fn();
      const filesSpy = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockRejectedValue(
          markUnreachable(new Error('daemon down'), 'connect_timeout'),
        );
      const healthSpy = jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: jest.fn(),
          noteFallback,
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >);

      registerActivityPanelHandlers(() => null, {
        dispatcher: {} as never,
        resolveCaller: () => ({
          principalId: 'local-desktop-user',
          clientInstanceId: 'test',
          authorityId: 'auth-test',
          interfaceKind: 'desktop',
          grants: [],
        }),
      });

      const start = handlers.get(IPC_CHANNELS.activityStartOutputPolling);
      const stop = handlers.get(IPC_CHANNELS.activityStopOutputPolling);
      if (!start || !stop) throw new Error('Polling handlers not registered');

      const folder = realpathSync(mkdtempSync(join(tmpdir(), 'can9912-fb-')));
      const outputFile = join(folder, 'fb.output');
      writeFileSync(outputFile, 'fallback-line\n');
      const ids = {
        projectId: 'project',
        worktreeId: 'worktree',
        chatId: 'chat',
        taskId: 'poll-fb',
      };

      try {
        await start({}, { ...ids, outputFile });
        await waitUntil(() =>
          pushSpy.mock.calls.some(
            ([channel, ev]) =>
              channel === IPC_CHANNELS.activityBgProcessOutput &&
              (ev as ActivityBgProcessOutputEvent).lines.includes(
                'fallback-line',
              ),
          ),
        );
        expect(noteFallback).toHaveBeenCalledWith(
          'worktree_activity',
          'connect_timeout',
        );
        await stop({}, ids);
      } finally {
        stopAllOutputPolling();
        resetDaemonActivityOutputPollingForTests();
        filesSpy.mockRestore();
        healthSpy.mockRestore();
        pushSpy.mockRestore();
        regSpy.mockRestore();
        rmSync(folder, { recursive: true, force: true });
      }
    });

    it('selects darwin, linux, and win32 for the daemon live background-task host', () => {
      expect(DAEMON_ACTIVITY_BG_TASKS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('answers the daemon live background-task host bridge from the agent session host (CAN-9912)', async () => {
      const bridge = createCoreActivityBgTasksHostBridge({ timeoutMs: 2_000 });
      const asked: CoreActivityBgTasksHostRequestPayload[] = [];
      const handleHostRequest = (
        payload: CoreActivityBgTasksHostRequestPayload,
      ): Promise<CoreActivityBgTasksHostResponsePayload> => {
        asked.push(payload);
        switch (payload.action) {
          case 'liveTasks.snapshot':
            return Promise.resolve({
              action: 'liveTasks.snapshot',
              chats: {
                c1: {
                  sessionActive: true,
                  liveTasks: [{ taskId: 't1', status: 'running' }],
                },
              },
            });
          case 'taskOutput.resolve':
            return Promise.resolve({
              action: 'taskOutput.resolve',
              recorded: { outputFile: '/tmp/t1.output', live: true },
            });
          case 'task.stop':
            return Promise.resolve({
              action: 'task.stop',
              outcome: 'already-finished',
            });
        }
      };
      const clientId = 'electron-main:activity-bg-tasks';
      const abort = new AbortController();
      const streamOps: string[] = [];
      type HostFrameListener = (frame: {
        kind: 'item';
        item: CoreActivityBgTasksHostRequestsItem;
      }) => void;
      interface FakeHostStream {
        onFrame: (next: HostFrameListener | undefined) => () => void;
        close: () => void;
      }
      const fakeClient = {
        signal: abort.signal,
        manifest: { has: (): boolean => true },
        openStream: (op: string): Promise<FakeHostStream> => {
          streamOps.push(op);
          let listener: HostFrameListener | undefined;
          const unsubscribe = bridge.subscribe(clientId, (item) => {
            listener?.({ kind: 'item', item });
          });
          return Promise.resolve({
            onFrame: (next: HostFrameListener | undefined): (() => void) => {
              listener = next;
              return (): void => {
                listener = undefined;
              };
            },
            close: unsubscribe,
          });
        },
        instruction: (
          op: string,
          params: {
            requestId: string;
            outcome: Parameters<typeof bridge.respond>[2];
          },
        ): Promise<ReturnType<typeof bridge.respond>> => {
          expect(op).toBe('core.activity.bgTasks.hostRequest.respond');
          return Promise.resolve(
            bridge.respond(clientId, params.requestId, params.outcome),
          );
        },
      };
      const route = createDaemonActivityBgTasksRoute({
        connect: () => Promise.resolve(fakeClient as never),
        handleHostRequest,
      });
      try {
        await route.connected();
        expect(streamOps).toEqual(['core.activity.bgTasks.hostRequests']);
        expect(bridge.hasSubscriber()).toBe(true);

        await expect(
          bridge.port.getLiveBackgroundTaskSnapshot('p1', 'w1'),
        ).resolves.toEqual({
          c1: {
            sessionActive: true,
            liveTasks: [{ taskId: 't1', status: 'running' }],
          },
        });
        await expect(
          bridge.port.getRecordedTaskOutput('p1', 'w1', 'c1', 't1'),
        ).resolves.toEqual({ outputFile: '/tmp/t1.output', live: true });
        await expect(
          bridge.port.stopTaskForSession('p1', 'w1', 'c1', 't1'),
        ).resolves.toBe('already-finished');
        expect(asked.map((payload) => payload.action)).toEqual([
          'liveTasks.snapshot',
          'taskOutput.resolve',
          'task.stop',
        ]);

        // A second connected() reuses the open bridge.
        await route.connected();
        expect(streamOps).toHaveLength(1);

        // Closing the route detaches the host: the daemon refuses as
        // capability_unavailable, which main answers in process.
        route.close();
        expect(bridge.hasSubscriber()).toBe(false);
        await expect(
          bridge.port.stopTaskForSession('p1', 'w1', 'c1', 't1'),
        ).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            code: 'core.activity.agentHostUnavailable',
          },
        });
      } finally {
        route.close();
        bridge.dispose();
        abort.abort();
      }
    });

    it('sends activity:list-live-bg-tasks, activity:read-task-output and activity:stop-bg-process to the daemon live background-task host (CAN-9912)', async () => {
      const handlers = new Map<string, RegisteredIpcHandler>();
      const regSpy = jest
        .spyOn(ipcRegister, 'registerIpcHandler')
        .mockImplementation((channel, fn) => {
          handlers.set(channel, fn as RegisteredIpcHandler);
        });
      const notifySpy = jest
        .spyOn(sessionEndedTasks, 'emitSessionEndedBackgroundTaskNotification')
        .mockImplementation(() => undefined);
      const calls: Array<{ op: string; params: unknown }> = [];
      const query = jest.fn((op: string, params: unknown) => {
        calls.push({ op, params });
        if (op === 'core.activity.liveBgTasks.list')
          return Promise.resolve({
            chats: {
              chat: {
                sessionActive: true,
                liveTasks: [{ taskId: 'bg-1', status: 'running' }],
              },
            },
          });
        if (op === 'core.activity.taskOutput.read')
          return Promise.resolve({
            status: 'ok',
            lines: ['done'],
            nextOffset: 5,
            reset: false,
            truncated: false,
            done: true,
          });
        throw new Error(`Unexpected query ${op}`);
      });
      const instruction = jest.fn((op: string, params: unknown) => {
        calls.push({ op, params });
        if (op === 'core.activity.bgProcess.stop')
          return Promise.resolve({ outcome: 'session-ended' as const });
        throw new Error(`Unexpected instruction ${op}`);
      });
      const openStream = jest.fn((op: string) => {
        calls.push({ op, params: null });
        return Promise.resolve({
          onFrame: (): (() => void) => (): void => undefined,
          close: (): void => undefined,
        });
      });
      const filesSpy = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          canonicalDataRoot: tmpdir(),
        });
      const connSpy = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: () =>
            Promise.resolve({
              client: {
                signal: new AbortController().signal,
                manifest: { has: (): boolean => true },
                query,
                instruction,
                openStream,
              },
            }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >);
      const healthSpy = jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >);
      resetDaemonActivityBgTasksForTests();
      registerActivityPanelHandlers(() => null, {
        dispatcher: {} as never,
        resolveCaller: () => ({
          principalId: 'local-desktop-user',
          clientInstanceId: 'test',
          authorityId: 'auth-test',
          interfaceKind: 'desktop',
          grants: [],
        }),
      });
      const call = (channel: string, request: unknown): Promise<unknown> => {
        const handler = handlers.get(channel);
        if (!handler) throw new Error(`${channel} not registered`);
        return Promise.resolve(handler({ sender: { id: 1 } }, request));
      };
      const ids = {
        projectId: 'project',
        worktreeId: 'worktree',
        chatId: 'chat',
        taskId: 'bg-1',
      };
      try {
        // activity:list-live-bg-tasks -> core.activity.liveBgTasks.list
        await expect(
          call('activity:list-live-bg-tasks', {
            projectId: 'project',
            worktreeId: 'worktree',
          }),
        ).resolves.toEqual({
          chats: {
            chat: {
              sessionActive: true,
              liveTasks: [{ taskId: 'bg-1', status: 'running' }],
            },
          },
        });
        // activity:read-task-output -> core.activity.taskOutput.read
        await expect(
          call('activity:read-task-output', { ...ids, fromOffset: 0 }),
        ).resolves.toMatchObject({ status: 'ok', lines: ['done'], done: true });
        // activity:stop-bg-process -> core.activity.bgProcess.stop; a dead
        // session still gets main's synthetic terminal notification.
        await expect(call('activity:stop-bg-process', ids)).resolves.toBe(
          'session-ended',
        );
        expect(notifySpy).toHaveBeenCalledWith(
          { projectId: 'project', worktreeId: 'worktree', chatId: 'chat' },
          { taskId: 'bg-1' },
        );
        expect(calls).toEqual([
          { op: 'core.activity.bgTasks.hostRequests', params: null },
          {
            op: 'core.activity.liveBgTasks.list',
            params: { projectId: 'project', worktreeId: 'worktree' },
          },
          {
            op: 'core.activity.taskOutput.read',
            params: { ...ids, fromOffset: 0 },
          },
          { op: 'core.activity.bgProcess.stop', params: ids },
        ]);
      } finally {
        resetDaemonActivityBgTasksForTests();
        regSpy.mockRestore();
        notifySpy.mockRestore();
        filesSpy.mockRestore();
        connSpy.mockRestore();
        healthSpy.mockRestore();
      }
    });

    it('routes the live background-task controls to core-daemon and falls back in process when the daemon hosts no bridge', async () => {
      const query = jest.fn((op: string) => {
        if (op === 'core.activity.liveBgTasks.list')
          return Promise.resolve({
            chats: { c1: { sessionActive: false, liveTasks: [] } },
          });
        throw new Error(`Unexpected query ${op}`);
      });
      const instruction = jest.fn((op: string) => {
        if (op === 'core.activity.bgProcess.stop')
          return Promise.resolve({ outcome: 'session-ended' as const });
        throw new Error(`Unexpected instruction ${op}`);
      });
      let hostsBridge = true;
      const openStream = jest.fn(() =>
        Promise.resolve({
          onFrame: (): (() => void) => (): void => undefined,
          close: (): void => undefined,
        }),
      );
      const filesSpy = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          canonicalDataRoot: tmpdir(),
        });
      const connSpy = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: () =>
            Promise.resolve({
              client: {
                signal: new AbortController().signal,
                manifest: {
                  has: (kind: string): boolean =>
                    kind !== 'streams' || hostsBridge,
                },
                query,
                instruction,
                openStream,
              },
            }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >);
      const healthSpy = jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >);
      resetDaemonActivityBgTasksForTests();
      try {
        const inProcessList = jest.fn(() => ({ chats: {} }));
        await expect(
          listLiveBgTasksInDaemon(
            { projectId: 'p1', worktreeId: 'w1' },
            inProcessList,
          ),
        ).resolves.toEqual({
          chats: { c1: { sessionActive: false, liveTasks: [] } },
        });
        expect(inProcessList).not.toHaveBeenCalled();
        expect(openStream).toHaveBeenCalledWith(
          'core.activity.bgTasks.hostRequests',
          { cursor: null },
        );
        const inProcessStop = jest.fn(() =>
          Promise.resolve('stopped' as const),
        );
        await expect(
          stopBgProcessInDaemon(
            { projectId: 'p1', worktreeId: 'w1', chatId: 'c1', taskId: 't1' },
            inProcessStop,
          ),
        ).resolves.toBe('session-ended');
        expect(inProcessStop).not.toHaveBeenCalled();

        // An older daemon without the host bridge: main answers in process.
        resetDaemonActivityBgTasksForTests();
        hostsBridge = false;
        await expect(
          stopBgProcessInDaemon(
            { projectId: 'p1', worktreeId: 'w1', chatId: 'c1', taskId: 't1' },
            inProcessStop,
          ),
        ).resolves.toBe('stopped');
        expect(inProcessStop).toHaveBeenCalledTimes(1);
      } finally {
        resetDaemonActivityBgTasksForTests();
        filesSpy.mockRestore();
        connSpy.mockRestore();
        healthSpy.mockRestore();
      }
    });
  });

  describe('clone-jobs:{list,background,cancel,dismiss,changed} on core-daemon (CAN-9912)', () => {
    function makeContext(
      clientInstanceId: string,
      leaseId?: string,
    ): CanopyHandlerContext {
      return {
        requestId: 'clone-job-request',
        metadata: {},
        signal: new AbortController().signal,
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId,
          authorityId: 'auth-test',
          interfaceKind: 'desktop',
          dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
          grants: ['core.cloneJob.read', 'core.cloneJob.write'],
        },
        ...(leaseId ? { lease: { leaseId } } : {}),
      };
    }

    it('selects darwin, linux, and win32 for daemon clone-jobs routing', () => {
      expect(DAEMON_CLONE_JOBS_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('routes clone-jobs IPC and host run lifecycle through core-daemon, streams clone-jobs:changed, and settles cancel and shutdown', async () => {
      const handlers = new Map<string, RegisteredIpcHandler>();
      const regSpy = jest
        .spyOn(ipcRegister, 'registerIpcHandler')
        .mockImplementation((channel, fn) => {
          handlers.set(channel, fn as RegisteredIpcHandler);
        });
      const pushSpy = jest
        .spyOn(windowSend, 'sendToAllWindows')
        .mockImplementation(() => undefined);

      const registry = new DaemonCloneJobRegistry({ progressThrottleMs: 0 });
      const module = createCoreCloneJobModule({ registry });
      const calls: Array<{
        kind: 'query' | 'instruction';
        op: string;
        params: unknown;
      }> = [];
      const streamListeners = new Set<
        (frame: { kind: 'item'; item: CoreCloneJobEventsItem }) => void
      >();
      const unsubscribeRegistry = registry.subscribe((jobs) => {
        for (const listener of Array.from(streamListeners)) {
          listener({ kind: 'item', item: { jobs } });
        }
      });

      const peerContext = makeContext('electron-main:clone-jobs');

      const offeredOps = new Set([
        'core.cloneJob.list',
        'core.cloneJob.background',
        'core.cloneJob.cancel',
        'core.cloneJob.dismiss',
        'core.cloneJob.report',
      ]);
      const mockClient = {
        signal: new AbortController().signal,
        manifest: {
          has: (section: string, name: string): boolean =>
            section === 'streams'
              ? name === 'core.cloneJob.events'
              : offeredOps.has(name),
        },
        query: jest.fn((op: string, params: unknown) => {
          calls.push({ kind: 'query', op, params });
          const handler = module.handlers.queries[op];
          if (!handler) throw new Error(`Missing query handler ${op}`);
          return Promise.resolve(handler(params, peerContext));
        }),
        instruction: jest.fn((op: string, params: unknown) => {
          calls.push({ kind: 'instruction', op, params });
          const handler = module.handlers.instructions[op];
          if (!handler) throw new Error(`Missing instruction handler ${op}`);
          return Promise.resolve(handler(params, peerContext));
        }),
        openStream: jest.fn(() =>
          Promise.resolve({
            onFrame: (
              cb: (frame: {
                kind: 'item';
                item: CoreCloneJobEventsItem;
              }) => void,
            ) => {
              streamListeners.add(cb);
              return (): void => {
                streamListeners.delete(cb);
              };
            },
            close: () => {
              streamListeners.clear();
            },
          }),
        ),
      };

      const filesSpy = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          canonicalDataRoot: tmpdir(),
        });
      const connSpy = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: () => Promise.resolve({ client: mockClient }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >);
      const healthSpy = jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >);

      registerCloneJobHandlers();
      const list = handlers.get(IPC_CHANNELS.cloneJobsList);
      const background = handlers.get(IPC_CHANNELS.cloneJobsBackground);
      const cancel = handlers.get(IPC_CHANNELS.cloneJobsCancel);
      const dismiss = handlers.get(IPC_CHANNELS.cloneJobsDismiss);
      if (!list || !background || !cancel || !dismiss) {
        throw new Error('Clone job handlers not registered');
      }

      const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'can9912-cj-')));
      const pushedLists = (): CloneJobSnapshot[][] =>
        pushSpy.mock.calls
          .filter(([channel]) => channel === IPC_CHANNELS.cloneJobsChanged)
          .map(([, jobs]) => jobs as CloneJobSnapshot[]);

      try {
        // 1. Backgrounded job keeps terminal outcome until dismissed.
        let finishBg: (res: { id: string; name: string }) => void = () =>
          undefined;
        const bgRun = getCloneJobs().run(
          {
            id: 'ipc-job-bg',
            remoteUrl: 'https://tok:secret@example.com/org/alpha.git',
            preserveDestinationOnFailure: true,
          },
          (ctx) => {
            ctx.setDestination(join(tempRoot, 'alpha'));
            ctx.progress({
              phase: 'receiving',
              percent: 50,
              processed: 5,
              total: 10,
              received: '1.0 MiB',
              throughput: '2.0 MiB/s',
            });
            return new Promise<{ id: string; name: string }>((resolve) => {
              finishBg = (res): void => {
                ctx.finishing();
                resolve(res);
              };
            });
          },
        );
        await waitUntil(() =>
          pushedLists().some((jobs) =>
            jobs.some(
              (j) => j.id === 'ipc-job-bg' && j.destinationPath !== null,
            ),
          ),
        );
        const listed = (await list({})) as CloneJobSnapshot[];
        expect(listed).toEqual([
          expect.objectContaining({
            id: 'ipc-job-bg',
            repoName: 'alpha',
            remoteUrl: 'https://example.com/org/alpha.git',
            destinationPath: join(tempRoot, 'alpha'),
            status: 'running',
          }),
        ]);
        await expect(background({}, 'ipc-job-bg')).resolves.toBe(true);
        finishBg({ id: 'ws-alpha', name: 'alpha' });
        await expect(bgRun).resolves.toEqual({ id: 'ws-alpha', name: 'alpha' });
        expect(await list({})).toEqual([
          expect.objectContaining({
            id: 'ipc-job-bg',
            status: 'succeeded',
            background: true,
            workspaceId: 'ws-alpha',
          }),
        ]);
        await dismiss({}, 'ipc-job-bg');
        expect(await list({})).toEqual([]);

        // 2. Cancel via IPC aborts the host clone, removes partial checkout, and releases reservation.
        const cancelDir = join(tempRoot, 'beta-partial');
        mkdirSync(cancelDir);
        let released = false;
        let cancelStarted = false;
        const cancelRun = getCloneJobs().run(
          {
            id: 'ipc-job-cancel',
            remoteUrl: 'https://example.com/org/beta.git',
            preserveDestinationOnFailure: true,
          },
          (ctx) => {
            ctx.setDestination(cancelDir, () => {
              released = true;
              return Promise.resolve();
            });
            cancelStarted = true;
            return new Promise<{ id: string; name: string }>((_, reject) => {
              ctx.signal.addEventListener('abort', () =>
                reject(new Error('aborted')),
              );
            });
          },
        );
        await waitUntil(() => cancelStarted);
        await cancel({}, 'ipc-job-cancel');
        await expect(cancelRun).rejects.toMatchObject({
          name: 'CloneCancelledError',
          message: 'Clone cancelled',
        });
        expect(existsSync(cancelDir)).toBe(false);
        expect(released).toBe(true);
        expect(await list({})).toEqual([]);

        // 3. Shutdown preserves checkout when preserveDestinationOnFailure is true and drops backgrounded job.
        const quitDir = join(tempRoot, 'gamma-quit');
        mkdirSync(quitDir);
        let quitStarted = false;
        const quitRun = getCloneJobs().run(
          {
            id: 'ipc-job-quit',
            remoteUrl: 'https://example.com/org/gamma.git',
            preserveDestinationOnFailure: true,
          },
          (ctx) => {
            ctx.setDestination(quitDir);
            quitStarted = true;
            return new Promise<{ id: string; name: string }>((_, reject) => {
              ctx.signal.addEventListener('abort', () =>
                reject(new Error('aborted')),
              );
            });
          },
        );
        await waitUntil(() => quitStarted);
        await background({}, 'ipc-job-quit');
        await shutdownCloneJobs();
        await expect(quitRun).rejects.toMatchObject({
          name: 'CloneCancelledError',
        });
        expect(existsSync(quitDir)).toBe(true);
        expect(registry.list()).toEqual([]);

        expect(
          calls.find(
            (c) =>
              c.op === 'core.cloneJob.report' &&
              (c.params as { event?: string; jobId?: string }).event ===
                'start' &&
              (c.params as { jobId?: string }).jobId === 'ipc-job-bg',
          )?.params,
        ).toEqual({
          event: 'start',
          jobId: 'ipc-job-bg',
          remoteUrl: 'https://example.com/org/alpha.git',
        });

        expect(calls.map((c) => c.op)).toEqual(
          expect.arrayContaining([
            'core.cloneJob.report',
            'core.cloneJob.list',
            'core.cloneJob.background',
            'core.cloneJob.dismiss',
            'core.cloneJob.cancel',
          ]),
        );
      } finally {
        unsubscribeRegistry();
        await resetDaemonCloneJobsForTests();
        filesSpy.mockRestore();
        connSpy.mockRestore();
        healthSpy.mockRestore();
        pushSpy.mockRestore();
        regSpy.mockRestore();
        rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it('records noteFallback and falls back to in-process registry when daemon is unreachable', async () => {
      const handlers = new Map<string, RegisteredIpcHandler>();
      const regSpy = jest
        .spyOn(ipcRegister, 'registerIpcHandler')
        .mockImplementation((channel, fn) => {
          handlers.set(channel, fn as RegisteredIpcHandler);
        });
      const pushSpy = jest
        .spyOn(windowSend, 'sendToAllWindows')
        .mockImplementation(() => undefined);
      const noteFallback = jest.fn();
      const filesSpy = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockRejectedValue(
          markUnreachable(new Error('daemon down'), 'connect_timeout'),
        );
      const healthSpy = jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: jest.fn(),
          noteFallback,
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >);

      registerCloneJobHandlers();
      const list = handlers.get(IPC_CHANNELS.cloneJobsList);
      const background = handlers.get(IPC_CHANNELS.cloneJobsBackground);
      const dismiss = handlers.get(IPC_CHANNELS.cloneJobsDismiss);
      if (!list || !background || !dismiss) {
        throw new Error('Clone job handlers not registered');
      }

      try {
        let finishFb: (res: { id: string; name: string }) => void = () =>
          undefined;
        let started = false;
        const run = getCloneJobs().run(
          {
            id: 'fb-job-1',
            remoteUrl: 'https://example.com/org/fallback.git',
          },
          () => {
            started = true;
            return new Promise<{ id: string; name: string }>((resolve) => {
              finishFb = resolve;
            });
          },
        );
        await waitUntil(() => started);
        expect(noteFallback).toHaveBeenCalledWith(
          'local_repositories',
          'connect_timeout',
        );
        await expect(background({}, 'fb-job-1')).resolves.toBe(true);
        finishFb({ id: 'ws-fb', name: 'fallback' });
        await run;
        expect(await list({})).toEqual([
          expect.objectContaining({
            id: 'fb-job-1',
            status: 'succeeded',
            workspaceId: 'ws-fb',
          }),
        ]);
        await dismiss({}, 'fb-job-1');
        expect(await list({})).toEqual([]);
      } finally {
        await resetDaemonCloneJobsForTests();
        filesSpy.mockRestore();
        healthSpy.mockRestore();
        pushSpy.mockRestore();
        regSpy.mockRestore();
      }
    });

    it('ignores a racing cancel after local finishing() before the report drains and preserves the published checkout', async () => {
      const handlers = new Map<string, RegisteredIpcHandler>();
      const regSpy = jest
        .spyOn(ipcRegister, 'registerIpcHandler')
        .mockImplementation((channel, fn) => {
          handlers.set(channel, fn as RegisteredIpcHandler);
        });
      const pushSpy = jest
        .spyOn(windowSend, 'sendToAllWindows')
        .mockImplementation(() => undefined);

      const registry = new DaemonCloneJobRegistry({ progressThrottleMs: 0 });
      const module = createCoreCloneJobModule({ registry });
      const streamListeners = new Set<
        (frame: { kind: 'item'; item: CoreCloneJobEventsItem }) => void
      >();
      const unsubscribeRegistry = registry.subscribe((jobs) => {
        for (const listener of Array.from(streamListeners)) {
          listener({ kind: 'item', item: { jobs } });
        }
      });

      const peerContext = makeContext('electron-main:clone-jobs');

      let releaseFinishingReport: () => void = () => undefined;
      let finishingReportQueued = false;
      const finishingReportGate = new Promise<void>((resolve) => {
        releaseFinishingReport = resolve;
      });

      const offeredOps = new Set([
        'core.cloneJob.list',
        'core.cloneJob.background',
        'core.cloneJob.cancel',
        'core.cloneJob.dismiss',
        'core.cloneJob.report',
      ]);
      const mockClient = {
        signal: new AbortController().signal,
        manifest: {
          has: (section: string, name: string): boolean =>
            section === 'streams'
              ? name === 'core.cloneJob.events'
              : offeredOps.has(name),
        },
        query: jest.fn((op: string, params: unknown) => {
          const handler = module.handlers.queries[op];
          if (!handler) throw new Error(`Missing query handler ${op}`);
          return Promise.resolve(handler(params, peerContext));
        }),
        instruction: jest.fn(async (op: string, params: unknown) => {
          if (
            op === 'core.cloneJob.report' &&
            typeof params === 'object' &&
            params !== null &&
            'event' in params &&
            params.event === 'finishing'
          ) {
            finishingReportQueued = true;
            await finishingReportGate;
          }
          const handler = module.handlers.instructions[op];
          if (!handler) throw new Error(`Missing instruction handler ${op}`);
          return handler(params, peerContext);
        }),
        openStream: jest.fn(() =>
          Promise.resolve({
            onFrame: (
              cb: (frame: {
                kind: 'item';
                item: CoreCloneJobEventsItem;
              }) => void,
            ) => {
              streamListeners.add(cb);
              return (): void => {
                streamListeners.delete(cb);
              };
            },
            close: () => {
              streamListeners.clear();
            },
          }),
        ),
      };

      const filesSpy = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
        .mockResolvedValue({
          authorityId: 'auth-test',
          canonicalDataRoot: tmpdir(),
        });
      const connSpy = jest
        .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({
          get: () => Promise.resolve({ client: mockClient }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >);
      const healthSpy = jest
        .spyOn(electronDaemonHealth, 'getElectronDaemonHealth')
        .mockReturnValue({
          isLatched: () => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        } as unknown as ReturnType<
          typeof electronDaemonHealth.getElectronDaemonHealth
        >);

      registerCloneJobHandlers();
      const list = handlers.get(IPC_CHANNELS.cloneJobsList);
      const background = handlers.get(IPC_CHANNELS.cloneJobsBackground);
      const dismiss = handlers.get(IPC_CHANNELS.cloneJobsDismiss);
      if (!list || !background || !dismiss) {
        throw new Error('Clone job handlers not registered');
      }

      const tempRoot = realpathSync(
        mkdtempSync(join(tmpdir(), 'can9912-cj-race-')),
      );
      const destDir = join(tempRoot, 'published-repo');
      mkdirSync(destDir);

      try {
        let enterFinishing: () => void = () => undefined;
        let finishWork: (res: { id: string; name: string }) => void = () =>
          undefined;
        let started = false;
        let signalAborted = false;

        const runPromise = getCloneJobs().run(
          {
            id: 'ipc-job-finishing-race',
            remoteUrl: 'https://example.com/org/published-repo.git',
          },
          (ctx) => {
            ctx.setDestination(destDir);
            ctx.signal.addEventListener('abort', () => {
              signalAborted = true;
            });
            started = true;
            return new Promise<{ id: string; name: string }>((resolve) => {
              enterFinishing = (): void => {
                ctx.finishing();
              };
              finishWork = resolve;
            });
          },
        );

        await waitUntil(() => started);
        await expect(background({}, 'ipc-job-finishing-race')).resolves.toBe(
          true,
        );

        // Local host crosses the point of no return into finishing, queueing
        // the `finishing` report (held on finishingReportGate before daemon).
        enterFinishing();
        await waitUntil(() => finishingReportQueued);

        // A racing cancel hits the daemon BEFORE the finishing report drains,
        // moving the daemon entry to `cancelling` and broadcasting to the host.
        const cancelHandler =
          module.handlers.instructions['core.cloneJob.cancel'];
        if (!cancelHandler) throw new Error('Missing cancel handler');
        const racingCancelPromise = Promise.resolve(
          cancelHandler({ jobId: 'ipc-job-finishing-race' }, peerContext),
        );

        await waitUntil(() =>
          registry
            .list()
            .some(
              (j) =>
                j.id === 'ipc-job-finishing-race' && j.status === 'cancelling',
            ),
        );

        // Host ignored the cancelling broadcast after local finishing().
        expect(signalAborted).toBe(false);

        // Now let the finishing report drain and complete workspace publication.
        releaseFinishingReport();
        await expect(racingCancelPromise).resolves.toEqual({ cancelled: true });

        finishWork({ id: 'ws-published', name: 'published-repo' });
        await expect(runPromise).resolves.toEqual({
          id: 'ws-published',
          name: 'published-repo',
        });

        expect(signalAborted).toBe(false);
        expect(existsSync(destDir)).toBe(true);
        expect(await list({})).toEqual([
          expect.objectContaining({
            id: 'ipc-job-finishing-race',
            status: 'succeeded',
            background: true,
            workspaceId: 'ws-published',
          }),
        ]);
        await dismiss({}, 'ipc-job-finishing-race');
        expect(await list({})).toEqual([]);
      } finally {
        unsubscribeRegistry();
        await resetDaemonCloneJobsForTests();
        filesSpy.mockRestore();
        connSpy.mockRestore();
        healthSpy.mockRestore();
        pushSpy.mockRestore();
        regSpy.mockRestore();
        rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it('marks host-tracked jobs failed and dismissable on owner disconnect or reconnect and bounds cancel on unresponsive orphans', async () => {
      const registry = new DaemonCloneJobRegistry({
        progressThrottleMs: 0,
        hostCancelTimeoutMs: 50,
      });
      const module = createCoreCloneJobModule({ registry });
      const reportHandler =
        module.handlers.instructions['core.cloneJob.report'];
      const cancelHandler =
        module.handlers.instructions['core.cloneJob.cancel'];
      const dismissHandler =
        module.handlers.instructions['core.cloneJob.dismiss'];
      const listHandler = module.handlers.queries['core.cloneJob.list'];
      const eventsHandler = module.handlers.streams['core.cloneJob.events'];
      if (
        !reportHandler ||
        !cancelHandler ||
        !dismissHandler ||
        !listHandler ||
        !eventsHandler
      ) {
        throw new Error('Missing core.cloneJob module handlers');
      }

      // 1. Owner disconnects (events stream closes) -> running job becomes failed + dismissable.
      const ctxA = makeContext('peer-a', 'lease-a1');
      const closeStreamA = await eventsHandler({ cursor: null }, ctxA, {
        emit: () => ({ daemonEpoch: 'e', sequence: 1 }),
        emitAt: () => null,
        end: () => undefined,
        endAt: () => undefined,
      });
      await reportHandler(
        {
          event: 'start',
          jobId: 'orphan-disconnect',
          remoteUrl: 'https://example.com/org/orphan-a.git',
        },
        ctxA,
      );
      closeStreamA?.();
      expect(registry.list()).toEqual([
        expect.objectContaining({
          id: 'orphan-disconnect',
          status: 'failed',
          background: true,
          cancellable: false,
        }),
      ]);
      expect(
        await dismissHandler({ jobId: 'orphan-disconnect' }, ctxA),
      ).toEqual({ dismissed: true });
      expect(registry.list()).toEqual([]);

      // 2. Same clientInstanceId reconnects under a new lease -> prior lease job becomes failed + dismissable.
      const ctxB1 = makeContext('peer-b', 'lease-b1');
      const ctxB2 = makeContext('peer-b', 'lease-b2');
      await reportHandler(
        {
          event: 'start',
          jobId: 'orphan-reconnect',
          remoteUrl: 'https://example.com/org/orphan-b.git',
        },
        ctxB1,
      );
      const afterReconnect = await listHandler({}, ctxB2);
      expect(afterReconnect).toEqual({
        jobs: [
          expect.objectContaining({
            id: 'orphan-reconnect',
            status: 'failed',
            background: true,
            cancellable: false,
          }),
        ],
      });
      expect(
        await dismissHandler({ jobId: 'orphan-reconnect' }, ctxB2),
      ).toEqual({ dismissed: true });

      // 3. Cancel on an unresponsive orphan resolves within hostCancelTimeoutMs and marks it failed + dismissable.
      const ctxC = makeContext('peer-c', 'lease-c1');
      const ctxD = makeContext('peer-d', 'lease-d1');
      await reportHandler(
        {
          event: 'start',
          jobId: 'orphan-timeout',
          remoteUrl: 'https://example.com/org/orphan-c.git',
        },
        ctxC,
      );
      await expect(
        cancelHandler({ jobId: 'orphan-timeout' }, ctxD),
      ).resolves.toEqual({ cancelled: true });
      expect(registry.list()).toEqual([
        expect.objectContaining({
          id: 'orphan-timeout',
          status: 'failed',
          background: true,
          cancellable: false,
        }),
      ]);
      expect(await dismissHandler({ jobId: 'orphan-timeout' }, ctxD)).toEqual({
        dismissed: true,
      });

      await registry.shutdown();
    });
  });
}
