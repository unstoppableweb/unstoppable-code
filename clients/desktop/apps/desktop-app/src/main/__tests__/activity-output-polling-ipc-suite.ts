import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime';
import {
  createCoreActivityOutputPollingModule,
  DaemonActivityOutputPoller,
} from '@canopy/core-runtime/node/activity/output-poller';
import {
  IPC_CHANNELS,
  type ActivityBgProcessOutputEvent,
} from '@canopy/desktop-shared/types';
import { toAppError } from '@canopy/protocol/app-errors';
import type { CoreActivityOutputPollingEventsItem } from '@canopy/protocol/canopy-core';
import * as electronDaemonAccess from '../canopy-runtime/electron-daemon-access';
import { markUnreachable } from '../canopy-runtime/electron-daemon-connection';
import * as electronDaemonHealth from '../canopy-runtime/electron-daemon-health';
import { REMOTE_DEVICE_PRINCIPAL_PREFIX } from '../canopy-runtime/desktop-ipc-caller';
import { registerActivityPanelHandlers } from '../ipc/activity-panel';
import * as ipcRegister from '../ipc/register';
import {
  flushAndStopOutputPollingForSession,
  stopAllOutputPolling,
} from '../lib/bg-output-poller';
import { createDaemonActivityBgTasksClient } from '../lib/daemon-activity-bg-tasks-access';
import {
  DAEMON_ACTIVITY_OUTPUT_POLLING_PLATFORMS,
  resetDaemonActivityOutputPollingForTests,
} from '../lib/daemon-activity-output-polling-route';
import { createDaemonCloneJobsClient } from '../lib/daemon-clone-jobs-access';
import * as windowSend from '../lib/window-send';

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

    it('exercises Path C desktop daemon-access clients for activity bg-tasks and clone-jobs', async () => {
      const query = jest.fn((op: string) => {
        if (op === 'core.activity.liveBgTasks.list') {
          return Promise.resolve({ chats: {} });
        }
        if (op === 'core.activity.taskOutput.read') {
          return Promise.resolve({ status: 'not_found' as const });
        }
        if (op === 'core.cloneJob.list') {
          return Promise.resolve({ jobs: [] });
        }
        throw new Error(`Unexpected query ${op}`);
      });
      const instruction = jest.fn((op: string) => {
        if (op === 'core.activity.bgProcess.stop') {
          return Promise.resolve({ outcome: 'stopped' as const });
        }
        if (op === 'core.cloneJob.background') {
          return Promise.resolve({ backgrounded: true });
        }
        if (op === 'core.cloneJob.cancel') {
          return Promise.resolve({ cancelled: true as const });
        }
        if (op === 'core.cloneJob.dismiss') {
          return Promise.resolve({ dismissed: true });
        }
        throw new Error(`Unexpected instruction ${op}`);
      });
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
              client: { query, instruction, openStream },
            }),
        } as unknown as ReturnType<
          typeof electronDaemonAccess.getElectronDaemonConnections
        >);

      try {
        const bgClient = createDaemonActivityBgTasksClient();
        await expect(
          bgClient.listLiveBgTasks({ projectId: 'p1', worktreeId: 'w1' }),
        ).resolves.toEqual({ chats: {} });
        await expect(
          bgClient.readTaskOutput({
            projectId: 'p1',
            worktreeId: 'w1',
            chatId: 'c1',
            taskId: 't1',
          }),
        ).resolves.toEqual({ status: 'not_found' });
        await expect(
          bgClient.stopBgProcess({
            projectId: 'p1',
            worktreeId: 'w1',
            chatId: 'c1',
            taskId: 't1',
          }),
        ).resolves.toBe('stopped');

        const cloneClient = createDaemonCloneJobsClient();
        await expect(cloneClient.list()).resolves.toEqual([]);
        await expect(cloneClient.background('j1')).resolves.toBe(true);
        await expect(cloneClient.cancel('j1')).resolves.toBeUndefined();
        await expect(cloneClient.dismiss('j1')).resolves.toBe(true);
        const unsub = await cloneClient.subscribe(() => undefined);
        unsub();
      } finally {
        filesSpy.mockRestore();
        connSpy.mockRestore();
      }
    });
  });
}
