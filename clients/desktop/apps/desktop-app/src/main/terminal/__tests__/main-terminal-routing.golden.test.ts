import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { registerDaemonEnvironmentConfigRouteGolden } from '../../canopy-runtime/__tests__/daemon-environment-config-route-suite';
import { registerDaemonScriptActionsRouteGolden } from '../../canopy-runtime/__tests__/daemon-script-actions-route-suite';
import { registerDaemonClaudeTerminalLaunchRouteGolden } from './daemon-claude-terminal-launch-route-suite';
import type { TerminalClient } from '@canopy/app-core';
import type {
  TerminalAttachResponse,
  TerminalOutputEvent,
  TerminalWindowApi,
  TerminalWindowRouteResponse,
} from '@canopy/desktop-shared/types';
import { createWindowTerminalRouter } from '../../../renderer/src/client/window-terminal-router';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import type * as DaemonTerminalRouteModule from '../daemon-terminal-route';
import type * as TerminalServiceModule from '../../services/terminal-service';
import type * as ElectronDaemonConnectionModule from '../../canopy-runtime/electron-daemon-connection';
import type * as JsdomModule from 'jsdom';
import type * as ReactModule from 'react';
import type * as ReactDomClientModule from 'react-dom/client';
import type * as TerminalTabModule from '../../../renderer/src/components/settings/TerminalTab';
import type * as PreloadIpcAppErrorsModule from '../../../preload/ipc-app-errors';
import type * as CoreRuntimeModule from '@canopy/core-runtime';
import type * as AppErrorRejectionModule from '../../ipc/app-error-rejection';
import {
  createPairedTerminalClient,
  routePairedTerminals,
} from '../../../renderer/src/client/paired-terminal-client';
import { createAppError } from '@canopy/protocol/app-errors';
import { setClientAppErrorResolver } from '@canopy/desktop-instrumentation/client';
import { bindTerminalClient } from '@canopy/app-state/terminal';
import { clearPairedComputers } from '../../../renderer/src/lib/paired-teardown';
import {
  startPairedTerminalClose,
  usePairedTerminalCloseRefusals,
} from '../../../renderer/src/stores/chat/paired-computer/terminal-close-refusals';
import {
  clearPairedComputerConnectionState,
  publishPairedComputerConnectionState,
} from '../../../renderer/src/stores/chat/paired-computer/connection-store';
import {
  createTerminalOutputDemand,
  type TerminalOutputDemand,
} from '../output-demand';
import {
  createTerminalWindowAdmission,
  wireTerminalOutputDemand,
  type TerminalWindowAdmission,
  type TerminalWindowAdmissionPort,
  type TerminalWindowContents,
} from '../window-admission';
import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { DEFAULT_PREFERENCES } from '@canopy/core-runtime/node/preferences/domain';
import {
  createCoreTerminalSettingsHandlers,
  TerminalPresetIconMissingError,
  TerminalSettingsOutcomeUnknownError,
  TerminalSettingsUnavailableError,
  type TerminalSettingsReplaceOutcome,
  type TerminalSettingsStore,
  type TerminalSettingsValue,
} from '@canopy/core-runtime/node/terminal';
import type { DomainPreferencesData } from '@canopy/desktop-shared/node/preferences/client-local-preferences';
import type {
  CoreTerminalPreset,
  CoreTerminalSettings,
} from '@canopy/protocol/canopy-core';
import {
  captureTerminalPresetImages,
  createCoreTerminalSettingsAdapter,
  createDesktopTerminalSettingsStore,
  terminalPresetImageArtifactId,
  withStagedTerminalPresetImages,
  type DesktopTerminalSettingsPreferences,
} from '../../canopy-runtime/core-terminal-settings-adapter';
import {
  createDaemonTerminalSettingsRoute,
  DAEMON_TERMINAL_SETTINGS_PLATFORMS,
  type DaemonTerminalSettingsClient,
  type DaemonTerminalSettingsRouteOptions,
} from '../../canopy-runtime/daemon-terminal-settings-route';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';

describe('main terminal routing (CAN-7051)', () => {
  it('orders claude-terminal:get-state behind a lost hook reply and retries only the lifecycle fact (CAN-9909)', async () => {
    const scope = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
    const sessionKey = randomUUID();
    const state = {
      sessionKey,
      turnState: 'running',
      sdkSessionId: 'sdk',
      startedAt: 2,
    };
    const instruction = jest
      .fn()
      .mockRejectedValueOnce(new Error('lost reply'))
      .mockResolvedValue({ state });
    const query = jest.fn().mockResolvedValue({ state });
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
        authorityId: 'desktop',
        canonicalDataRoot: 'root',
      }),
      getElectronDaemonConnections: jest.fn().mockReturnValue({
        get: jest.fn().mockResolvedValue({ client: { instruction, query } }),
      }),
    }));
    jest.doMock('../../lib/paths', () => ({
      getDataDir: jest.fn().mockReturnValue('root'),
      isSameDataRoot: jest.fn().mockResolvedValue(true),
    }));
    try {
      await jest.isolateModulesAsync(async () => {
        const { readClaudeTerminalState, transitionClaudeTerminal } =
          await import('../../canopy-runtime/daemon-claude-terminal-route');
        const record = { ...scope, authToken: 'private', runtimeDir: 'local' };
        const event = {
          kind: 'hook' as const,
          name: 'UserPromptSubmit' as const,
          at: 2,
        };
        const { createClaudeTerminalBridge } =
          await import('../../../preload/claude-terminal-bridge');
        const bridge = createClaudeTerminalBridge({
          invoke: (channel, request) => {
            expect(channel).toBe(IPC_CHANNELS.claudeTerminalGetState);
            expect(request).toEqual(scope);
            return readClaudeTerminalState(scope);
          },
          on: jest.fn(),
          removeListener: jest.fn(),
        });
        const hook = transitionClaudeTerminal(record, sessionKey, 2, event);
        const read = bridge.getState(
          scope.projectId,
          scope.worktreeId,
          scope.chatId,
        );
        await expect(hook).rejects.toThrow('lost reply');
        await expect(read).resolves.toEqual(state);
        expect(instruction).toHaveBeenCalledTimes(2);
        for (const attempt of [1, 2]) {
          expect(instruction).toHaveBeenNthCalledWith(
            attempt,
            'core.agent.claudeTerminal.transition',
            { ...scope, sessionKey, sequence: 2, event },
            expect.anything(),
          );
        }
        expect(query).toHaveBeenCalledWith(
          'core.agent.claudeTerminal.getState',
          scope,
          expect.anything(),
        );
        expect(instruction.mock.invocationCallOrder[1]).toBeLessThan(
          query.mock.invocationCallOrder[0],
        );
        const { CanopyClientError: ClientError } =
          await import('@canopy/core-client');
        instruction.mockRejectedValue(
          new ClientError({
            kind: 'failed_precondition',
            code: 'core.agent.claudeTerminal.stale',
            message: 'The terminal session has changed.',
            retry: { kind: 'never' },
          }),
        );
        await expect(
          transitionClaudeTerminal(record, sessionKey, 3, { kind: 'cleanup' }),
        ).resolves.toBeUndefined();
        await expect(
          transitionClaudeTerminal(record, sessionKey, 4, { kind: 'exit' }),
        ).resolves.toBeUndefined();
        await expect(
          transitionClaudeTerminal(record, sessionKey, 5, event),
        ).rejects.toBeInstanceOf(ClientError);
        query.mockRejectedValueOnce(new Error('offline'));
        await expect(readClaudeTerminalState(record)).rejects.toThrow(
          'offline',
        );
      });
    } finally {
      jest.dontMock('../../canopy-runtime/electron-daemon-access');
      jest.dontMock('../../lib/paths');
    }
  });

  it('admits claude-terminal:cleanup and :interrupt on the daemon in hook order, and fails teardown toward release only when the daemon does not answer (CAN-9909)', async () => {
    const scope = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
    const sessionKey = randomUUID();
    const instruction = jest.fn();
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
        authorityId: 'desktop',
        canonicalDataRoot: 'root',
      }),
      getElectronDaemonConnections: jest.fn().mockReturnValue({
        get: jest.fn().mockResolvedValue({
          client: { instruction, query: jest.fn() },
        }),
      }),
    }));
    jest.doMock('../../lib/paths', () => ({
      getDataDir: jest.fn().mockReturnValue('root'),
      isSameDataRoot: jest.fn().mockResolvedValue(true),
    }));
    try {
      await jest.isolateModulesAsync(async () => {
        const {
          admitClaudeTerminalCleanup,
          admitClaudeTerminalInterrupt,
          transitionClaudeTerminal,
        } = await import('../../canopy-runtime/daemon-claude-terminal-route');
        const { CanopyClientError: ClientError } =
          await import('@canopy/core-client');
        const stale = new ClientError({
          kind: 'failed_precondition',
          code: 'core.agent.claudeTerminal.stale',
          message: 'The terminal session has changed.',
          retry: { kind: 'never' },
        });
        let hosted:
          | { sessionKey: string; startedAt?: number; running: boolean }
          | undefined = { sessionKey, startedAt: 2, running: true };
        const event = {
          kind: 'hook' as const,
          name: 'UserPromptSubmit' as const,
          at: 2,
        };

        // A lost hook reply is retried before the admission, which reports
        // the generation hosted when it is sent.
        instruction
          .mockRejectedValueOnce(new Error('lost reply'))
          .mockResolvedValueOnce({ state: { sessionKey } })
          .mockResolvedValueOnce({ decision: 'release' });
        const hook = transitionClaudeTerminal(scope, sessionKey, 2, event);
        const cleanup = admitClaudeTerminalCleanup(
          scope,
          'chat-closed',
          () => hosted,
        );
        await expect(hook).rejects.toThrow('lost reply');
        await expect(cleanup).resolves.toBe('release');
        expect(instruction).toHaveBeenCalledTimes(3);
        for (const attempt of [1, 2])
          expect(instruction).toHaveBeenNthCalledWith(
            attempt,
            'core.agent.claudeTerminal.transition',
            { ...scope, sessionKey, sequence: 2, event },
            expect.anything(),
          );
        expect(instruction).toHaveBeenLastCalledWith(
          'core.agent.claudeTerminal.cleanup',
          {
            ...scope,
            sessionKey,
            reason: 'chat-closed',
          },
          expect.anything(),
        );

        // The daemon's answer stands, including a refusal it did answer.
        instruction.mockReset();
        instruction.mockResolvedValueOnce({ decision: 'dropped' });
        await expect(
          admitClaudeTerminalCleanup(scope, 'manual', () => hosted),
        ).resolves.toBe('dropped');
        instruction.mockRejectedValueOnce(stale);
        await expect(
          admitClaudeTerminalCleanup(scope, 'manual', () => hosted),
        ).rejects.toBe(stale);

        // A daemon that does not answer never keeps the hosted PTY alive,
        // but with nothing hosted there is nothing it may release.
        instruction.mockRejectedValue(new Error('offline'));
        await expect(
          admitClaudeTerminalCleanup(scope, 'manual', () => hosted),
        ).resolves.toBe('release');
        await expect(
          admitClaudeTerminalCleanup(scope, 'app-shutdown', () => hosted),
        ).resolves.toBe('release');
        await expect(
          admitClaudeTerminalCleanup(scope, 'chat-closed', () => undefined),
        ).rejects.toThrow('offline');
        await expect(
          admitClaudeTerminalInterrupt(scope, () => hosted),
        ).rejects.toThrow('offline');

        // An interrupt names the running turn hosted when it is sent; a turn
        // that already ended is dropped without asking.
        instruction.mockReset();
        instruction.mockResolvedValue({ decision: 'interrupt' });
        await expect(
          admitClaudeTerminalInterrupt(scope, () => hosted),
        ).resolves.toBe('interrupt');
        expect(instruction).toHaveBeenCalledWith(
          'core.agent.claudeTerminal.interrupt',
          { ...scope, sessionKey, startedAt: 2 },
          expect.anything(),
        );
        hosted = { sessionKey, startedAt: 2, running: false };
        await expect(
          admitClaudeTerminalInterrupt(scope, () => hosted),
        ).resolves.toBe('dropped');
        expect(instruction).toHaveBeenCalledTimes(1);
      });
    } finally {
      jest.dontMock('../../canopy-runtime/electron-daemon-access');
      jest.dontMock('../../lib/paths');
    }
  });

  it.each([
    ['cleanup', 'release', 1],
    ['cleanup', 'dropped', 0],
    ['cleanup', 'none', 0],
    ['interrupt', 'interrupt', 1],
    ['interrupt', 'dropped', 0],
  ])(
    'the desktop PTY host performs %s only when the daemon answers it (%s) (CAN-9909)',
    async (action, decision, performed) => {
      const sessionKey = randomUUID();
      const state = {
        sessionKey,
        turnState: 'running',
        sdkSessionId: 'sdk',
        startedAt: 1,
      };
      const reported: unknown[] = [];
      const admit = jest.fn(
        (_scope: unknown, ...rest: unknown[]): Promise<string> => {
          const hosted = rest.find(
            (arg): arg is () => unknown => typeof arg === 'function',
          );
          reported.push(hosted?.());
          return Promise.resolve(decision);
        },
      );
      jest.doMock('../../canopy-runtime/daemon-claude-terminal-route', () => ({
        transitionClaudeTerminal: jest.fn(),
        admitClaudeTerminalCleanup: admit,
        admitClaudeTerminalInterrupt: admit,
      }));
      try {
        await jest.isolateModulesAsync(async () => {
          const { DefaultClaudeTerminalSessionService } =
            await import('../../integration/claude-terminal-session-service');
          const service = new DefaultClaudeTerminalSessionService();
          const record = {
            projectId: 'p',
            worktreeId: 'w',
            chatId: 'c',
            sequence: 2,
            state,
          };
          const cleanupRecord = jest.fn().mockResolvedValue(undefined);
          const settle = jest.fn().mockResolvedValue(undefined);
          Object.assign(service, {
            records: new Map([['p\0w\0c', record]]),
            cleanupRecord,
            settleUserInterruptedTurn: settle,
          });
          const request = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
          // The renderer and Remote Control reach the host over the
          // unchanged typed channels.
          const { createClaudeTerminalBridge } =
            await import('../../../preload/claude-terminal-bridge');
          const channels: string[] = [];
          const bridge = createClaudeTerminalBridge({
            invoke: async (channel, payload) => {
              channels.push(channel);
              if (channel === IPC_CHANNELS.claudeTerminalCleanup)
                return service.cleanup({ ...request, reason: 'manual' });
              if (channel === IPC_CHANNELS.claudeTerminalInterrupt)
                return service.interrupt(request);
              throw new Error(`unexpected ${channel} ${String(payload)}`);
            },
            on: jest.fn(),
            removeListener: jest.fn(),
          });
          if (action === 'cleanup') {
            await bridge.cleanup({ ...request, reason: 'manual' });
            expect(channels).toEqual([IPC_CHANNELS.claudeTerminalCleanup]);
            expect(admit).toHaveBeenCalledWith(
              expect.objectContaining({ chatId: 'c' }),
              'manual',
              expect.any(Function),
            );
            expect(cleanupRecord).toHaveBeenCalledTimes(performed);
            if (performed)
              expect(cleanupRecord).toHaveBeenCalledWith(record, 'manual');
          } else {
            await bridge.interrupt(request);
            expect(channels).toEqual([IPC_CHANNELS.claudeTerminalInterrupt]);
            expect(admit).toHaveBeenCalledWith(
              expect.objectContaining({ chatId: 'c' }),
              expect.any(Function),
            );
            expect(settle).toHaveBeenCalledTimes(performed);
          }
          // Only lifecycle facts reach the daemon: never paths or bytes.
          expect(reported).toEqual([
            { sessionKey, startedAt: 1, running: true },
          ]);
        });
      } finally {
        jest.dontMock('../../canopy-runtime/daemon-claude-terminal-route');
      }
    },
  );

  it.each([
    ['Stop', 'lost reply'],
    ['Stop', 'daemon restart'],
    ['interrupt', 'lost reply'],
  ])(
    'settles %s and imports its transcript after a %s (CAN-9909)',
    async (action, failure) => {
      const sessionKey = randomUUID();
      const state = {
        sessionKey,
        turnState: 'running',
        sdkSessionId: 'sdk',
        startedAt: 1,
      };
      const transition = jest.fn();
      if (failure === 'lost reply') {
        transition
          .mockRejectedValueOnce(new Error('lost reply'))
          .mockResolvedValue({ ...state, turnState: 'idle' });
      } else {
        transition.mockRejectedValue(
          new CanopyClientError({
            kind: 'failed_precondition',
            code: 'core.agent.claudeTerminal.stale',
            message: 'The terminal session has changed.',
            retry: { kind: 'never' },
          }),
        );
      }
      const admitInterrupt = jest.fn(
        (
          _scope: unknown,
          hosted: () => { sessionKey: string; startedAt?: number } | undefined,
        ) =>
          Promise.resolve(
            hosted()?.sessionKey === sessionKey ? 'interrupt' : 'dropped',
          ),
      );
      jest.doMock('../../canopy-runtime/daemon-claude-terminal-route', () => ({
        transitionClaudeTerminal: transition,
        admitClaudeTerminalInterrupt: admitInterrupt,
        admitClaudeTerminalTranscriptSync: (
          _scope: unknown,
          key: string,
          sequence: number,
          hosted: () => object | undefined | null,
        ): Promise<{ sessionKey: string }> => {
          expect(sequence).toBe(4);
          const recovery = hosted();
          const lastSyncAt: unknown = expect.any(Number);
          expect(recovery).toMatchObject({
            turnState: 'idle',
            startedAt: 1,
            lastSyncAt,
          });
          return Promise.resolve({ ...recovery, sessionKey: key });
        },
      }));
      try {
        await jest.isolateModulesAsync(async () => {
          const { DefaultClaudeTerminalSessionService } =
            await import('../../integration/claude-terminal-session-service');
          const service = new DefaultClaudeTerminalSessionService();
          const end = jest.fn();
          const record = {
            projectId: 'p',
            worktreeId: 'w',
            chatId: 'c',
            sequence: 2,
            state,
            planTurnLease: { end },
          };
          const sync = jest.fn().mockResolvedValue({
            result: { importedMessages: [], importedEventCount: 0 },
          });
          const emit = jest.fn();
          const closeAudit = jest.fn();
          const trailing = jest.fn();
          const diagnostic = jest.fn();
          const persist = jest.fn().mockResolvedValue(undefined);
          Object.assign(service, {
            records: new Map([['p\0w\0c', record]]),
            closeTurnDiffCapture: jest.fn().mockResolvedValue(undefined),
            syncTranscriptForRecord: sync,
            syncTranscriptForChat: jest
              .fn()
              .mockResolvedValue({ importedEventCount: 1 }),
            persistTabState: persist,
            recordDiagnostic: diagnostic,
            closeAuditTurn: closeAudit,
            scheduleTrailingTranscriptSync: trailing,
          });
          service.setEventSender(emit);
          if (action === 'interrupt') {
            await service.interrupt({
              projectId: 'p',
              worktreeId: 'w',
              chatId: 'c',
            });
            expect(admitInterrupt).toHaveBeenCalledTimes(1);
            expect(transition).toHaveBeenCalledWith(
              record,
              sessionKey,
              3,
              expect.objectContaining({ kind: 'interrupt', startedAt: 1 }),
            );
            expect(sync).toHaveBeenCalledTimes(1);
            expect(closeAudit).toHaveBeenCalledWith(
              record,
              'interrupted',
              'Claude Code turn interrupted by user.',
            );
            expect(end).toHaveBeenCalledTimes(1);
            expect(record.state).toBe(state);
            expect(emit).not.toHaveBeenCalled();
            expect(persist).not.toHaveBeenCalled();
            return;
          }
          await service.markHookState({
            sessionKey,
            hookEventName: 'Stop',
            hookPayload: {},
          });
          expect(sync).toHaveBeenCalledTimes(1);
          expect(sync).toHaveBeenCalledWith(
            record,
            expect.objectContaining({ sessionKey, hookEventName: 'Stop' }),
          );
          expect(transition).toHaveBeenCalledTimes(2);
          expect(trailing).toHaveBeenCalledTimes(1);
          expect(closeAudit).toHaveBeenCalledWith(record, 'success');
          expect(end).toHaveBeenCalledTimes(1);
          expect(diagnostic).toHaveBeenCalledWith(
            record,
            'terminal_turn_idle',
            {
              turnActive: false,
              eventType: 'Stop',
            },
          );
          if (failure === 'daemon restart') {
            expect(emit).not.toHaveBeenCalled();
            expect(record.state).toBe(state);
            // Both the Stop hook and its final sync missed the restarted
            // daemon. Fork must restore their result, not the last reply.
            await expect(
              service.syncTranscriptForWindow({
                projectId: 'p',
                worktreeId: 'w',
                chatId: 'c',
              }),
            ).resolves.toMatchObject({ importedEventCount: 1 });
            expect(record.state.turnState).toBe('idle');
          } else {
            expect(emit).toHaveBeenCalledTimes(1);
            expect(emit).toHaveBeenCalledWith(
              IPC_CHANNELS.claudeTerminalStateChanged,
              {
                ...state,
                turnState: 'idle',
                projectId: 'p',
                worktreeId: 'w',
                chatId: 'c',
              },
            );
            expect(record.state.turnState).toBe('idle');
          }
        });
      } finally {
        jest.dontMock('../../canopy-runtime/daemon-claude-terminal-route');
      }
    },
  );

  it('admits claude-terminal:sync-transcript behind queued hooks, once, and never replays it (CAN-9909)', async () => {
    const scope = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
    const sessionKey = randomUUID();
    const state = {
      sessionKey,
      turnState: 'running',
      sdkSessionId: 'sdk',
      startedAt: 2,
    };
    const instruction = jest
      .fn<Promise<unknown>, [string, Record<string, unknown>, unknown]>()
      .mockRejectedValueOnce(new Error('lost reply'))
      .mockResolvedValue({ state });
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
        authorityId: 'desktop',
        canonicalDataRoot: 'root',
      }),
      getElectronDaemonConnections: jest.fn().mockReturnValue({
        get: jest.fn().mockResolvedValue({ client: { instruction } }),
      }),
    }));
    jest.doMock('../../lib/paths', () => ({
      getDataDir: jest.fn().mockReturnValue('root'),
      isSameDataRoot: jest.fn().mockResolvedValue(true),
    }));
    try {
      await jest.isolateModulesAsync(async () => {
        const { admitClaudeTerminalTranscriptSync, transitionClaudeTerminal } =
          await import('../../canopy-runtime/daemon-claude-terminal-route');
        const record = { ...scope, authToken: 'private', runtimeDir: 'local' };
        const event = {
          kind: 'hook' as const,
          name: 'UserPromptSubmit' as const,
          at: 2,
        };
        const hook = transitionClaudeTerminal(record, sessionKey, 2, event);
        const admitted = admitClaudeTerminalTranscriptSync(
          record,
          sessionKey,
          2,
        );
        await expect(hook).rejects.toThrow('lost reply');
        await expect(admitted).resolves.toEqual(state);
        // The queued hook is retried first; the sync goes once, after it.
        expect(instruction.mock.calls.map(([name]) => name)).toEqual([
          'core.agent.claudeTerminal.transition',
          'core.agent.claudeTerminal.transition',
          'core.agent.claudeTerminal.syncTranscript',
        ]);
        const [, params] = instruction.mock.calls[2] ?? [];
        const { requestId, ...admission } = params ?? {};
        expect(admission).toEqual({ ...scope, sessionKey, sequence: 2 });
        expect(typeof requestId === 'string' ? requestId : '').toMatch(
          /^[0-9a-f-]{36}$/,
        );
        // Only the closed admission fields cross: no host path or token.
        expect(JSON.stringify(params)).not.toMatch(/private|local/);

        const { CanopyClientError: ClientError } =
          await import('@canopy/core-client');
        instruction.mockClear();
        instruction.mockRejectedValueOnce(
          new ClientError({
            kind: 'failed_precondition',
            code: 'core.agent.claudeTerminal.stale',
            message: 'The terminal session has changed.',
            retry: { kind: 'never' },
          }),
        );
        await expect(
          admitClaudeTerminalTranscriptSync(record, sessionKey, 2),
        ).resolves.toBe(false);
        instruction.mockRejectedValueOnce(new Error('offline'));
        await expect(
          admitClaudeTerminalTranscriptSync(record, sessionKey, 2),
        ).rejects.toThrow('offline');
        // A dropped or failed sync is never replayed before a later hook.
        await transitionClaudeTerminal(record, sessionKey, 3, {
          ...event,
          at: 3,
        });
        expect(instruction.mock.calls.map(([name]) => name)).toEqual([
          'core.agent.claudeTerminal.syncTranscript',
          'core.agent.claudeTerminal.syncTranscript',
          'core.agent.claudeTerminal.transition',
        ]);
      });
    } finally {
      jest.dontMock('../../canopy-runtime/electron-daemon-access');
      jest.dontMock('../../lib/paths');
    }
  });

  it.each([
    ['admitted', true, 'idle'],
    ['stale', false, 'idle'],
    ['unreachable', new Error('daemon unavailable'), 'idle'],
    ['not running', undefined, 'idle'],
    ['exited in main', true, 'exited'],
    ['replaced while admitted', true, 'idle'],
    ['relaunched while admitted', true, 'idle'],
  ] as const)(
    'reads the transcript for a window sync only once the daemon admits it: %s (CAN-9909)',
    async (label, admission, turnState) => {
      const sessionKey = randomUUID();
      const admit = jest.fn<
        Promise<unknown>,
        [{ state: object }, string, number, () => unknown]
      >();
      let service: { records: Map<string, unknown> } | undefined;
      if (admission instanceof Error) admit.mockRejectedValue(admission);
      else if (label === 'replaced while admitted')
        admit.mockImplementation(() => {
          service?.records.set('p\0w\0c', { replaced: true });
          return Promise.resolve(true);
        });
      else if (label === 'relaunched while admitted')
        admit.mockImplementation((record: { state: object }) => {
          record.state = { ...record.state, sessionKey: randomUUID() };
          return Promise.resolve(true);
        });
      else admit.mockResolvedValue(admission && { sessionKey, turnState });
      jest.doMock('../../canopy-runtime/daemon-claude-terminal-route', () => ({
        admitClaudeTerminalTranscriptSync: admit,
        transitionClaudeTerminal: jest.fn(),
      }));
      try {
        await jest.isolateModulesAsync(async () => {
          const { DefaultClaudeTerminalSessionService } =
            await import('../../integration/claude-terminal-session-service');
          const instance = new DefaultClaudeTerminalSessionService();
          const record = {
            projectId: 'p',
            worktreeId: 'w',
            chatId: 'c',
            sequence: 4,
            state: {
              sessionKey,
              turnState,
              sdkSessionId: 'sdk',
              startedAt: 1,
              terminalId: 'terminal',
            },
          };
          const request = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
          const synced = {
            ...request,
            importedEventCount: 3,
          };
          const chatSync = jest.fn().mockResolvedValue(synced);
          const records = new Map<string, unknown>(
            label === 'not running' ? [] : [['p\0w\0c', record]],
          );
          service = { records };
          Object.assign(instance, { records, syncTranscriptForChat: chatSync });
          const result = instance.syncTranscriptForWindow(request);
          const reads = admission === true && !label.endsWith('while admitted');
          if (admission instanceof Error) {
            await expect(result).rejects.toThrow('daemon unavailable');
          } else if (reads) {
            await expect(result).resolves.toBe(synced);
          } else {
            await expect(result).resolves.toEqual({
              ...request,
              importedEventCount: 0,
              errors: [
                label === 'not running'
                  ? 'Claude Code terminal session is not running.'
                  : 'Claude Code terminal session has changed.',
              ],
            });
          }
          if (label === 'not running') expect(admit).not.toHaveBeenCalled();
          else {
            expect(admit).toHaveBeenCalledWith(
              record,
              sessionKey,
              4,
              expect.any(Function),
            );
            const sample = admit.mock.calls[0]?.[3];
            if (!sample) throw new Error('Missing recovery sampler');
            expect(sample()).toEqual(
              label.endsWith('while admitted')
                ? null
                : turnState === 'exited'
                  ? undefined
                  : {
                      sdkSessionId: 'sdk',
                      startedAt: 1,
                      terminalId: 'terminal',
                      turnState,
                    },
            );
          }
          expect(chatSync).toHaveBeenCalledTimes(reads ? 1 : 0);
          if (reads)
            expect(admit.mock.invocationCallOrder[0]).toBeLessThan(
              chatSync.mock.invocationCallOrder[0] ?? 0,
            );
        });
      } finally {
        jest.dontMock('../../canopy-runtime/daemon-claude-terminal-route');
      }
    },
  );

  it('resyncs a window transcript sync after core-daemon lost or refused the session (CAN-9909)', async () => {
    const scope = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
    const sessionKey = randomUUID();
    const state = {
      sessionKey,
      turnState: 'running',
      sdkSessionId: 'sdk',
      startedAt: 2,
    };
    const instruction = jest.fn<
      Promise<unknown>,
      [string, Record<string, unknown>, unknown]
    >();
    const query = jest.fn<
      Promise<unknown>,
      [string, Record<string, unknown>, unknown]
    >();
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
        authorityId: 'desktop',
        canonicalDataRoot: 'root',
      }),
      getElectronDaemonConnections: jest.fn().mockReturnValue({
        get: jest.fn().mockResolvedValue({ client: { instruction, query } }),
      }),
    }));
    jest.doMock('../../lib/paths', () => ({
      getDataDir: jest.fn().mockReturnValue('root'),
      isSameDataRoot: jest.fn().mockResolvedValue(true),
    }));
    try {
      await jest.isolateModulesAsync(async () => {
        const { admitClaudeTerminalTranscriptSync, transitionClaudeTerminal } =
          await import('../../canopy-runtime/daemon-claude-terminal-route');
        const { CanopyClientError: ClientError } =
          await import('@canopy/core-client');
        const stale = (): Error =>
          new ClientError({
            kind: 'failed_precondition',
            code: 'core.agent.claudeTerminal.stale',
            message: 'The terminal session has changed.',
            retry: { kind: 'never' },
          });
        const record = { ...scope, authToken: 'private', runtimeDir: 'local' };
        const turn = {
          sdkSessionId: 'sdk',
          startedAt: 2,
          terminalId: 't',
          turnState: 'running' as const,
        };
        const reopen = (): typeof turn => turn;
        // The daemon refuses a queued hook while the sync waits behind it.
        // The sync still goes: the daemon adopts the host's sequence.
        instruction
          .mockRejectedValueOnce(new Error('lost reply'))
          .mockRejectedValueOnce(stale())
          .mockResolvedValueOnce({ state });
        const hook = transitionClaudeTerminal(record, sessionKey, 3, {
          kind: 'hook',
          name: 'PostToolUse',
          at: 3,
        });
        const admitted = admitClaudeTerminalTranscriptSync(
          record,
          sessionKey,
          3,
          reopen,
        );
        await expect(hook).rejects.toThrow('lost reply');
        await expect(admitted).resolves.toEqual(state);
        expect(instruction.mock.calls.map(([name]) => name)).toEqual([
          'core.agent.claudeTerminal.transition',
          'core.agent.claudeTerminal.transition',
          'core.agent.claudeTerminal.syncTranscript',
        ]);
        expect(query).not.toHaveBeenCalled();

        // A restart needs only one instruction. Even a lost reply can't
        // split the open from the spawn or cause a second sync.
        instruction.mockReset();
        instruction.mockRejectedValueOnce(new Error('lost recovery reply'));
        await expect(
          admitClaudeTerminalTranscriptSync(record, sessionKey, 7, reopen),
        ).rejects.toThrow('lost recovery reply');
        const requestId: unknown = expect.any(String);
        const signal: unknown = expect.anything();
        expect(instruction.mock.calls).toEqual([
          [
            'core.agent.claudeTerminal.syncTranscript',
            {
              ...scope,
              sessionKey,
              sequence: 7,
              requestId,
              recovery: turn,
            },
            { signal },
          ],
        ]);
        expect(query).not.toHaveBeenCalled();
        expect(JSON.stringify(instruction.mock.calls)).not.toMatch(
          /private|local/,
        );
        instruction.mockRejectedValueOnce(stale());
        await expect(
          admitClaudeTerminalTranscriptSync(record, sessionKey, 7, reopen),
        ).resolves.toBe(false);
        expect(instruction).toHaveBeenCalledTimes(2);
        expect(query).not.toHaveBeenCalled();
      });
    } finally {
      jest.dontMock('../../canopy-runtime/electron-daemon-access');
      jest.dontMock('../../lib/paths');
    }
  });

  it('recovers a running turn through the registered sync IPC, interrupts it and kills the PTY even after a partial cleanup reply (CAN-9909)', async () => {
    const scope = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
    const sessionKey = randomUUID();
    const turn = {
      sdkSessionId: 'sdk',
      terminalId: 'pty',
      startedAt: 42,
      turnState: 'running',
      readyForInput: true,
    };
    const record = { ...scope, sequence: 7, state: { ...turn, sessionKey } };
    const handlers = new Map<
      string,
      (event: undefined, payload: object) => Promise<unknown>
    >();
    const invoke = (
      channel: string,
      payload: object = scope,
    ): Promise<unknown> => {
      const handle = handlers.get(channel);
      if (!handle) throw new Error('Unregistered channel ' + channel);
      return handle(undefined, payload);
    };
    const kill = jest.fn();
    const instruction = jest.fn<
      Promise<unknown>,
      [string, Record<string, unknown>, unknown]
    >();
    const get = jest.fn().mockResolvedValue({ client: { instruction } });
    jest.doMock('../../ipc/register', () => ({
      registerIpcHandler: (
        channel: string,
        handler: (event: undefined, payload: object) => Promise<unknown>,
      ): void => {
        handlers.set(channel, handler);
      },
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonFilesContext: (): Promise<{
        authorityId: string;
        canonicalDataRoot: string;
      }> =>
        Promise.resolve({
          authorityId: 'desktop',
          canonicalDataRoot: 'root',
        }),
      getElectronDaemonConnections: (): { get: typeof get } => ({ get }),
    }));
    jest.doMock('../../lib/paths', () => ({
      ...jest.requireActual<object>('../../lib/paths'),
      getDataDir: (): string => 'root',
      isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
    }));
    jest.doMock('../worker-terminal', () => ({
      ...jest.requireActual<object>('../worker-terminal'),
      workerTerminal: { setEventSink: jest.fn(), kill },
    }));
    jest.doMock('../../integration/desktop-integration-server', () => ({
      getDesktopIntegrationServer: (): {
        unregisterCanopyWorktreeSessionRoute: jest.Mock;
        unregisterMcpProxyRoutesForSession: jest.Mock;
      } => ({
        unregisterCanopyWorktreeSessionRoute: jest.fn(),
        unregisterMcpProxyRoutesForSession: jest.fn(),
      }),
    }));
    try {
      await jest.isolateModulesAsync(async () => {
        const { registerTerminalHandlers } = await import('../../ipc/terminal');
        const { getClaudeTerminalSessionService } =
          await import('../../integration/claude-terminal-session-service');
        const service = getClaudeTerminalSessionService();
        const settle = jest.fn().mockResolvedValue(undefined);
        const read = jest
          .fn()
          .mockResolvedValue({ ...scope, importedEventCount: 1 });
        Object.assign(service, {
          records: new Map([['p\0w\0c', record]]),
          syncTranscriptForChat: read,
          settleUserInterruptedTurn: settle,
          settlePlanImplementation: jest.fn(),
          removeRuntimeArtifacts: jest.fn(),
          persistTabState: jest.fn(),
        });
        registerTerminalHandlers(() => null);
        const sync = IPC_CHANNELS.claudeTerminalSyncTranscript;
        // The PTY exits while acquiring the session. A stale snapshot
        // must never be offered to the new daemon.
        get.mockImplementationOnce(() => {
          record.state.turnState = 'exited';
          record.sequence++;
          return Promise.resolve({ client: { instruction } });
        });
        await expect(invoke(sync)).resolves.toMatchObject({
          importedEventCount: 0,
        });
        expect(instruction).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        record.state = { ...turn, sessionKey };
        instruction.mockResolvedValueOnce({ state: record.state });
        await expect(invoke(sync)).resolves.toMatchObject({
          importedEventCount: 1,
        });
        const requestId: unknown = expect.any(String);
        expect(instruction.mock.calls[0]).toEqual([
          'core.agent.claudeTerminal.syncTranscript',
          {
            ...scope,
            sessionKey,
            sequence: 8,
            requestId,
            recovery: turn,
          },
          expect.anything(),
        ]);
        instruction.mockResolvedValueOnce({ decision: 'interrupt' });
        await invoke(IPC_CHANNELS.claudeTerminalInterrupt);
        expect(instruction.mock.calls[1]?.[1]).toEqual({
          ...scope,
          sessionKey,
          startedAt: 42,
        });
        expect(settle).toHaveBeenCalledWith(record, 'renderer-escape');

        // The daemon admitted cleanup but hasn't seen cleaning_up yet.
        // Hold local settlement open while another window asks to sync.
        const barrier = Promise.withResolvers<void>();
        const settling = Promise.withResolvers<void>();
        Object.assign(service, {
          settlePlanImplementation: () => {
            settling.resolve();
            return barrier.promise;
          },
        });
        instruction
          .mockResolvedValueOnce({ decision: 'release' })
          .mockResolvedValueOnce({
            state: {
              sessionKey,
              sdkSessionId: 'sdk',
              turnState: 'cleaning_up',
              startedAt: 42,
            },
          })
          .mockResolvedValueOnce({
            state: {
              sessionKey,
              sdkSessionId: 'sdk',
              turnState: 'exited',
              startedAt: 42,
            },
          });
        const cleanup = invoke(IPC_CHANNELS.claudeTerminalCleanup, {
          ...scope,
          reason: 'manual',
        });
        await Promise.race([settling.promise, cleanup]);
        await expect(invoke(sync)).resolves.toMatchObject({
          importedEventCount: 0,
        });
        expect(read).toHaveBeenCalledTimes(1);
        expect(instruction).toHaveBeenCalledTimes(3);
        barrier.resolve();
        await cleanup;
        expect(kill).toHaveBeenCalledWith('pty', expect.anything());
      });
    } finally {
      jest.dontMock('../../ipc/register');
      jest.dontMock('../../canopy-runtime/electron-daemon-access');
      jest.dontMock('../../lib/paths');
      jest.dontMock('../worker-terminal');
      jest.dontMock('../../integration/desktop-integration-server');
    }
  });

  describe('the pre-grant relay', () => {
    // A terminal:window-route grant in flight takes the terminal off main's relay.
    type Call = { operation: string; params: Record<string, unknown> };

    let calls: Call[];
    let admitsWindows: boolean;
    let grantGate: Promise<void> | undefined;

    const contents = (): TerminalWindowContents & EventEmitter => {
      const emitter = new EventEmitter() as TerminalWindowContents &
        EventEmitter;
      Object.assign(emitter, { isDestroyed: () => false });
      return emitter;
    };

    const daemonSession = (): unknown => {
      const controller = new AbortController();
      const client = {
        manifest: {
          has: (): boolean => admitsWindows,
          schemaRevisions: new Map([['worker.terminal.create', 2]]),
        },
        identity: { runtimeId: 'runtime-1', daemonEpoch: 1 },
        signal: controller.signal,
        instruction: async (
          operation: string,
          params: Record<string, unknown>,
        ): Promise<unknown> => {
          calls.push({ operation, params });
          if (operation === 'core.client.window.issue')
            return {
              ticketId: `ticket-${calls.length}`,
              secret: 'secret',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            };
          if (operation === 'core.client.window.grant') {
            await (grantGate ?? Promise.resolve());
            return { grantId: `grant-${calls.length}` };
          }
          return { revoked: true };
        },
      };
      return {
        client,
        signal: controller.signal,
        lease: {
          register: (
            _name: string,
            listener: (lease: { leaseId: string }, connected: unknown) => void,
          ) => listener({ leaseId: 'lease-1' }, client),
        },
      };
    };

    /** Main's admission and demand, wired the way daemon-terminal-route wires them. */
    const compose = (): {
      admission: TerminalWindowAdmission;
      demand: TerminalOutputDemand;
      changes: (string | undefined)[];
      wants: (terminalId: string) => boolean;
    } => {
      const demand = createTerminalOutputDemand({
        classicListening: () => false,
      });
      let id = 0;
      const wiring = wireTerminalOutputDemand(() => admission, demand);
      const admission = createTerminalWindowAdmission({
        session: () => Promise.resolve(daemonSession()),
        latched: () => false,
        endpointOf: () => ({
          kind: 'socket',
          path: '/tmp/canopyd.sock',
          auth: { secret: 's', dataRootHash: '0'.repeat(64) },
        }),
        terminal: (terminalId: string) => ({
          scope: { kind: 'worktree', projectId: 'p', worktreeId: 'w' },
          session: {
            id: terminalId,
            projectId: 'p',
            worktreeId: 'w',
            kind: 'shell',
          },
        }),
        createId: () => `id-${++id}`,
        log: () => undefined,
        granting: wiring.granting,
      } as unknown as TerminalWindowAdmissionPort);
      const changes: (string | undefined)[] = [];
      demand.onChange((terminalId) => changes.push(terminalId));
      const wants = (terminalId: string): boolean =>
        demand.wants(terminalId, wiring.readsDirectly);
      return { admission, demand, changes, wants };
    };

    /** Holds the next window grant until the returned settle runs. */
    const holdGrant = (): ((landed: boolean) => void) => {
      let settle: (landed: boolean) => void = () => undefined;
      grantGate = new Promise<void>((resolve, reject) => {
        settle = (landed): void =>
          landed ? resolve() : reject(new Error('grant refused'));
      });
      return settle;
    };

    const granted = (): boolean =>
      calls.some(({ operation }) => operation === 'core.client.window.grant');

    async function settled(done: () => boolean): Promise<void> {
      for (let turn = 0; turn < 50 && !done(); turn += 1)
        await new Promise((resolve) => setImmediate(resolve));
    }

    beforeEach(() => {
      calls = [];
      admitsWindows = true;
      grantGate = undefined;
    });

    it('leaves window admission inert until a window asks, with main relaying what a window asked for', () => {
      const { demand, wants } = compose();
      const window = contents();
      expect(wants('t-1')).toBe(false);
      demand.noteReplayAsked(window, 't-1');
      expect(wants('t-1')).toBe(true);
      expect(calls).toEqual([]);
    });

    it('keeps main relaying to a sender that is not an admitted window', () => {
      const { demand, wants } = compose();
      const sender = {};
      demand.noteReplayAsked(sender, 't-1');
      expect(wants('t-1')).toBe(true);
    });

    it('keeps main relaying when the daemon admits no windows', async () => {
      admitsWindows = false;
      const { admission, demand, wants } = compose();
      const window = contents();
      await expect(admission.connect(window, 'main')).resolves.toBeNull();
      demand.noteReplayAsked(window, 't-1');
      await expect(admission.route(window, 'main', 't-1')).resolves.toBeNull();
      expect(wants('t-1')).toBe(true);
    });

    it.each([
      ['lands', true],
      ['fails', false],
    ])(
      'stops main reading a terminal while its grant to a window is in flight; a grant that %s settles it',
      async (_settles, lands) => {
        const { admission, demand, changes, wants } = compose();
        const window = contents();
        await expect(admission.connect(window, 'main')).resolves.not.toBeNull();
        demand.noteReplayAsked(window, 't-1');
        expect(wants('t-1')).toBe(true);
        const settle = holdGrant();
        changes.length = 0;
        const routed = admission.route(window, 'main', 't-1');
        await settled(granted);
        // The window will read it from the daemon: main stops for the gap.
        expect(changes).toContain('t-1');
        expect(wants('t-1')).toBe(false);
        settle(lands);
        if (lands)
          await expect(routed).resolves.toMatchObject({ terminalId: 't-1' });
        else await expect(routed).resolves.toBeNull();
        // A failed grant hands it back to main's relay; its replay fills the gap.
        expect(wants('t-1')).toBe(!lands);
      },
    );

    it('gives a granted window its own output only once the grant lands', async () => {
      const { admission } = compose();
      const window = contents();
      await admission.connect(window, 'main');
      const settle = holdGrant();
      const routed = admission.route(window, 'main', 't-1');
      await settled(granted);
      expect(admission.takesOver(window, 't-1')).toBe(true);
      expect(admission.reads(window, 't-1')).toBe(false);
      settle(true);
      await routed;
      expect(admission.reads(window, 't-1')).toBe(true);
    });

    it('keeps main relaying a terminal to a second window while the first takes it over', async () => {
      const { admission, demand, wants } = compose();
      const first = contents();
      const second = contents();
      await admission.connect(first, 'main');
      demand.noteReplayAsked(first, 't-1');
      demand.noteReplayAsked(second, 't-1');
      const settle = holdGrant();
      const routed = admission.route(first, 'main', 't-1');
      await settled(granted);
      expect(wants('t-1')).toBe(true);
      settle(true);
      await routed;
      expect(wants('t-1')).toBe(true);
    });

    it('hands a terminal back to main when its grant is revoked', async () => {
      const { admission, demand, wants } = compose();
      const window = contents();
      await admission.connect(window, 'main');
      demand.noteReplayAsked(window, 't-1');
      await admission.route(window, 'main', 't-1');
      expect(wants('t-1')).toBe(false);
      admission.revokeTerminal('t-1');
      expect(admission.takesOver(window, 't-1')).toBe(false);
      expect(wants('t-1')).toBe(true);
    });

    it("takes main's replay again after a grant that fails, so the gap reaches the window", async () => {
      const session = {
        id: 'term-1',
        projectId: 'proj',
        worktreeId: 'wt',
        shell: '/bin/sh',
        shellBasename: 'sh',
        cwd: '/work',
        createdAt: 0,
      };
      const bytes = (text: string): Uint8Array =>
        new TextEncoder().encode(text);
      const replayOf = (text: string): TerminalAttachResponse => ({
        session,
        replay: bytes(text),
        seq: bytes(text).length,
      });
      // Main's replay before the grant, then after the gap the grant missed.
      const replays = [replayOf('before|'), replayOf('before|gap|')];
      const attach = jest.fn(() =>
        Promise.resolve(replays.shift() ?? replayOf('')),
      );
      const relay = {
        query: jest.fn(),
        command: jest.fn((name: string) =>
          name === 'terminal.attach' ? attach() : Promise.resolve(undefined),
        ),
        subscribe: jest.fn(() => (): void => undefined),
      } as unknown as TerminalClient;
      let answerGrant: (
        granted: TerminalWindowRouteResponse | null,
      ) => void = () => undefined;
      const route = jest.fn(
        () =>
          new Promise<TerminalWindowRouteResponse | null>((resolve) => {
            answerGrant = resolve;
          }),
      );
      const terminalWindow = {
        connect: jest.fn(() => Promise.resolve(true)),
        route,
        release: jest.fn(() => Promise.resolve()),
        attach: jest.fn(),
        write: jest.fn(),
        resize: jest.fn(),
        onClosed: jest.fn(() => (): void => undefined),
        close: jest.fn(() => Promise.resolve()),
      } as unknown as TerminalWindowApi;
      const router = createWindowTerminalRouter({
        relay,
        window: terminalWindow,
        setTimeout: () => undefined,
      });
      const shown: TerminalOutputEvent[] = [];
      router.subscribe('terminal.output', (event) => shown.push(event), {
        terminalId: 'term-1',
      });

      await expect(
        router.command('terminal.attach', { terminalId: 'term-1' }),
      ).resolves.toMatchObject({ seq: 7 });
      await settled(() => route.mock.calls.length > 0);
      answerGrant(null);
      await settled(() => shown.length > 0);

      expect(shown).toEqual([
        {
          projectId: 'proj',
          worktreeId: 'wt',
          terminalId: 'term-1',
          data: bytes('before|gap|'),
          seq: 11,
        },
      ]);
    });

    it('wires main’s terminal output demand only through wireTerminalOutputDemand', () => {
      const source = readFileSync(
        join(__dirname, '..', 'daemon-terminal-route.ts'),
        'utf8',
      );
      expect(source.match(/wireTerminalOutputDemand\(/g)).toHaveLength(1);
      expect(source).not.toMatch(/\.takesOver\(/);
      expect(source).not.toMatch(/terminalOutputDemand\.changed\(/);
      expect(source).toMatch(/granting: outputDemandWiring\.granting,/);
      expect(source).toMatch(/outputDemandWiring\.readsDirectly\)/);
    });
  });

  describe('reload (W4)', () => {
    // A page that reloads or whose renderer goes ends its asks with its
    // window instance, in the same step.
    type Call = { operation: string };
    let calls: Call[];

    const daemonSession = (): unknown => {
      const controller = new AbortController();
      const client = {
        manifest: {
          has: (): boolean => true,
          schemaRevisions: new Map([['worker.terminal.create', 2]]),
        },
        identity: { runtimeId: 'runtime-1', daemonEpoch: 1 },
        signal: controller.signal,
        instruction: (operation: string): Promise<unknown> => {
          calls.push({ operation });
          if (operation === 'core.client.window.issue')
            return Promise.resolve({
              ticketId: `ticket-${calls.length}`,
              secret: 'secret',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            });
          return Promise.resolve({ revoked: true });
        },
      };
      return {
        client,
        signal: controller.signal,
        lease: {
          register: (
            _name: string,
            listener: (lease: { leaseId: string }, connected: unknown) => void,
          ) => listener({ leaseId: 'lease-1' }, client),
        },
      };
    };

    const compose = (): {
      admission: TerminalWindowAdmission;
      demand: TerminalOutputDemand;
      wants: (terminalId: string) => boolean;
    } => {
      const demand = createTerminalOutputDemand({
        classicListening: () => false,
      });
      let id = 0;
      const wiring = wireTerminalOutputDemand(() => admission, demand);
      const admission = createTerminalWindowAdmission({
        session: () => Promise.resolve(daemonSession()),
        latched: () => false,
        endpointOf: () => ({
          kind: 'socket',
          path: '/tmp/canopyd.sock',
          auth: { secret: 's', dataRootHash: '0'.repeat(64) },
        }),
        terminal: (terminalId: string) => ({
          scope: { kind: 'worktree', projectId: 'p', worktreeId: 'w' },
          session: {
            id: terminalId,
            projectId: 'p',
            worktreeId: 'w',
            kind: 'shell',
          },
        }),
        createId: () => `id-${++id}`,
        log: () => undefined,
        granting: wiring.granting,
        windowReset: wiring.windowReset,
      } as unknown as TerminalWindowAdmissionPort);
      const wants = (terminalId: string): boolean =>
        demand.wants(terminalId, wiring.readsDirectly);
      return { admission, demand, wants };
    };

    const window = (): TerminalWindowContents & EventEmitter => {
      const emitter = new EventEmitter() as TerminalWindowContents &
        EventEmitter;
      Object.assign(emitter, { isDestroyed: () => false });
      return emitter;
    };

    beforeEach(() => {
      calls = [];
    });

    it.each(['did-navigate', 'render-process-gone'])(
      'ends a window’s own asks in the step its %s resets it, while another window keeps its relay',
      async (event) => {
        const { admission, demand, wants } = compose();
        const reloading = window();
        const other = window();
        await expect(
          admission.connect(reloading, 'main'),
        ).resolves.not.toBeNull();
        await expect(admission.connect(other, 'main')).resolves.not.toBeNull();
        demand.noteReplayAsked(reloading, 't-shared');
        demand.noteReplayAsked(reloading, 't-own');
        demand.noteReplayAsked(other, 't-shared');
        expect(wants('t-own')).toBe(true);

        reloading.emit(event);

        expect(
          calls.filter(
            ({ operation }) => operation === 'core.client.window.revoke',
          ),
        ).toHaveLength(1);
        expect(wants('t-own')).toBe(false);
        expect(wants('t-shared')).toBe(true);
      },
    );

    it('wires the reset through wireTerminalOutputDemand in main', () => {
      const source = readFileSync(
        join(__dirname, '..', 'daemon-terminal-route.ts'),
        'utf8',
      );
      expect(source).toMatch(/windowReset: outputDemandWiring\.windowReset,/);
    });
  });

  describe('after hand-back (W2)', () => {
    // ANCHOR: a view that mounts again on a window main admitted takes its
    // terminal over on the window's own connection, and main reads nothing
    // for it meanwhile. Main relays it only when the window can't take it.
    const daemonSession = (): unknown => {
      const controller = new AbortController();
      const client = {
        manifest: {
          has: (): boolean => true,
          schemaRevisions: new Map([['worker.terminal.create', 2]]),
        },
        identity: { runtimeId: 'runtime-1', daemonEpoch: 1 },
        signal: controller.signal,
        instruction: (operation: string): Promise<unknown> => {
          if (operation === 'core.client.window.issue')
            return Promise.resolve({
              ticketId: 'ticket',
              secret: 'secret',
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            });
          if (operation === 'core.client.window.grant')
            return Promise.resolve({ grantId: 'grant' });
          return Promise.resolve({ revoked: true });
        },
      };
      return {
        client,
        signal: controller.signal,
        lease: {
          register: (
            _name: string,
            listener: (lease: { leaseId: string }, connected: unknown) => void,
          ) => listener({ leaseId: 'lease-1' }, client),
        },
      };
    };

    async function settled(done: () => boolean): Promise<void> {
      for (let turn = 0; turn < 50 && !done(); turn += 1)
        await new Promise((resolve) => setImmediate(resolve));
    }

    type AttachArgs = { terminalId: string; takeover?: true };
    type Main = {
      admission: TerminalWindowAdmission;
      demand: TerminalOutputDemand;
      attach: (sender: object, args: AttachArgs) => TerminalAttachResponse;
      asked: (terminalId: string) => boolean[];
      wants: (terminalId: string) => boolean;
    };
    type OpenWindow = {
      shown: TerminalOutputEvent[];
      streams: jest.Mock;
      mount: (terminalId: string) => Promise<() => void>;
      holdConnect: () => () => void;
      idle: () => void;
      advance: (ms: number) => void;
    };

    /** Main's admission and demand, and its terminal.attach for a daemon terminal. */
    const composeMain = (honoursTakeover = true): Main => {
      const demand = createTerminalOutputDemand({
        classicListening: () => false,
      });
      let id = 0;
      const wiring = wireTerminalOutputDemand(() => admission, demand);
      const admission: TerminalWindowAdmission = createTerminalWindowAdmission({
        session: () => Promise.resolve(daemonSession()),
        latched: () => false,
        endpointOf: () => ({
          kind: 'socket',
          path: '/tmp/canopyd.sock',
          auth: { secret: 's', dataRootHash: '0'.repeat(64) },
        }),
        terminal: (terminalId: string) => ({
          scope: { kind: 'worktree', projectId: 'p', worktreeId: 'w' },
          session: {
            id: terminalId,
            projectId: 'p',
            worktreeId: 'w',
            kind: 'shell',
          },
        }),
        createId: () => `id-${++id}`,
        log: () => undefined,
        granting: wiring.granting,
        windowReset: wiring.windowReset,
      } as unknown as TerminalWindowAdmissionPort);
      const attaches: { terminalId: string; takeover: boolean }[] = [];
      /** As ipc/terminal.ts's replayDaemonTerminal notes the sender's ask. */
      const attach = (
        sender: object,
        args: AttachArgs,
      ): TerminalAttachResponse => {
        const takeover = args.takeover === true;
        attaches.push({ terminalId: args.terminalId, takeover });
        if (
          !(honoursTakeover && takeover) &&
          !wiring.readsDirectly(sender, args.terminalId)
        )
          demand.noteReplayAsked(sender, args.terminalId);
        return {
          session: {
            id: args.terminalId,
            projectId: 'p',
            worktreeId: 'w',
            shell: '/bin/sh',
            shellBasename: 'sh',
            cwd: '/work',
            createdAt: 0,
          },
          replay: new TextEncoder().encode('hello'),
          seq: 5,
        };
      };
      const asked = (terminalId: string): boolean[] =>
        attaches
          .filter((entry) => entry.terminalId === terminalId)
          .map((entry) => entry.takeover);
      return {
        admission,
        demand,
        attach,
        asked,
        wants: (terminalId: string): boolean =>
          demand.wants(terminalId, wiring.readsDirectly),
      };
    };

    /** A window's real router over main, as its preload reaches main's IPC. */
    const openWindow = (main: Main, connects = true): OpenWindow => {
      const window = new EventEmitter() as TerminalWindowContents &
        EventEmitter;
      Object.assign(window, { isDestroyed: () => false });
      let gate: Promise<void> | undefined;
      let clock = 0;
      const timers: (() => void)[] = [];
      const relay = {
        query: jest.fn(),
        command: jest.fn((name: string, args: AttachArgs) =>
          Promise.resolve(
            name === 'terminal.attach' ? main.attach(window, args) : undefined,
          ),
        ),
        subscribe: jest.fn(() => (): void => undefined),
      } as unknown as TerminalClient;
      const stream = {
        next: (): Promise<never> => new Promise(() => undefined),
        close: (): Promise<void> => Promise.resolve(),
      };
      const streams = jest.fn(() => Promise.resolve({ ok: true, stream }));
      const terminalWindow = {
        connect: async ({ terminalId }: { terminalId: string }) => {
          await (gate ?? Promise.resolve());
          return (
            connects &&
            (await main.admission.connect(window, 'main', terminalId)) !== null
          );
        },
        route: async ({ terminalId }: { terminalId: string }) => {
          const granted = await main.admission.route(
            window,
            'main',
            terminalId,
          );
          main.demand.changed(terminalId);
          return granted;
        },
        release: ({ terminalId }: { terminalId: string }) => {
          main.admission.release(window, 'main', terminalId);
          main.demand.noteReleased(window, terminalId);
          return Promise.resolve();
        },
        attach: streams,
        write: jest.fn(),
        resize: jest.fn(),
        onClosed: jest.fn(() => (): void => undefined),
        close: jest.fn(() => Promise.resolve()),
      } as unknown as TerminalWindowApi;
      const router = createWindowTerminalRouter({
        relay,
        window: terminalWindow,
        now: () => clock,
        setTimeout: (callback: () => void) => {
          timers.push(callback);
        },
      });
      const shown: TerminalOutputEvent[] = [];
      return {
        shown,
        streams,
        /** Mounts a view of the terminal and lets its attach settle. */
        mount: async (terminalId: string): Promise<() => void> => {
          const unmount = router.subscribe(
            'terminal.output',
            (event) => shown.push(event),
            { terminalId },
          );
          await router.command('terminal.attach', { terminalId });
          await settled(() => false);
          return unmount;
        },
        /** Holds the window's next connects until the returned call. */
        holdConnect: (): (() => void) => {
          let open: () => void = () => undefined;
          gate = new Promise<void>((resolve) => {
            open = resolve;
          });
          return () => {
            gate = undefined;
            open();
          };
        },
        /** Runs the timers due, such as the idle close. */
        idle: (): void => {
          for (const callback of timers.splice(0)) callback();
        },
        advance: (ms: number): void => {
          clock += ms;
        },
      };
    };

    it('keeps main reading nothing while a view that mounts again takes its terminal over after the idle close', async () => {
      const main = composeMain();
      const window = openWindow(main);
      const unmount = await window.mount('t-1');
      expect(main.wants('t-1')).toBe(false);
      unmount();
      await settled(() => false);
      expect(main.wants('t-1')).toBe(false);
      window.idle();

      const open = window.holdConnect();
      await window.mount('t-1');
      // Reconnecting for its fresh grant: main still reads nothing for it.
      expect(main.wants('t-1')).toBe(false);
      open();
      await settled(() => window.streams.mock.calls.length === 2);
      expect(window.streams).toHaveBeenCalledTimes(2);
      expect(main.wants('t-1')).toBe(false);
      // Each view takes it over, then reads main's replay after its grant.
      expect(main.asked('t-1')).toEqual([true, false, true, false]);
    });

    it('falls back to main’s relay, with its replay, when the window can’t connect', async () => {
      const main = composeMain();
      const window = openWindow(main, false);
      await window.mount('t-1');
      expect(main.asked('t-1')).toEqual([true, false]);
      expect(main.wants('t-1')).toBe(true);
      expect(window.shown).toEqual([
        expect.objectContaining({ terminalId: 't-1', seq: 5 }),
      ]);
    });

    it('asks main to relay a terminal still in its connect backoff', async () => {
      const main = composeMain();
      const window = openWindow(main, false);
      const unmount = await window.mount('t-1');
      unmount();
      await settled(() => false);
      window.advance(1_000);
      await window.mount('t-1');
      expect(main.asked('t-1')).toEqual([true, false, false]);
      expect(main.wants('t-1')).toBe(true);
    });

    it('asks main to relay a 7th terminal while the window streams its cap', async () => {
      const main = composeMain();
      const window = openWindow(main);
      for (let view = 1; view <= 6; view += 1) await window.mount(`t-${view}`);
      expect(window.streams).toHaveBeenCalledTimes(6);
      await window.mount('t-7');
      expect(main.asked('t-7')).toEqual([false]);
      expect(main.wants('t-7')).toBe(true);
      expect(window.streams).toHaveBeenCalledTimes(6);
    });

    it('keeps main relaying to a second window while the first takes the terminal over, until the second releases it', async () => {
      const main = composeMain();
      const relayed = openWindow(main, false);
      const taking = openWindow(main);
      const unmount = await relayed.mount('t-1');
      await taking.mount('t-1');
      expect(taking.streams).toHaveBeenCalledTimes(1);
      expect(main.wants('t-1')).toBe(true);
      unmount();
      await settled(() => !main.wants('t-1'));
      expect(main.wants('t-1')).toBe(false);
    });

    it('streams the terminal through a main that ignores takeover, relaying only until the grant, as before', async () => {
      const main = composeMain(false);
      const window = openWindow(main);
      const open = window.holdConnect();
      await window.mount('t-1');
      expect(main.asked('t-1')).toEqual([true]);
      expect(main.wants('t-1')).toBe(true);
      open();
      await settled(() => window.streams.mock.calls.length === 1);
      expect(main.wants('t-1')).toBe(false);
    });

    it('relays to an attach without takeover, as before', () => {
      const main = composeMain();
      main.attach({}, { terminalId: 't-1' });
      expect(main.wants('t-1')).toBe(true);
    });

    it('skips main’s relay ask only for the sender that takes the terminal over, after the attach handler’s refusals', () => {
      const source = readFileSync(
        join(__dirname, '..', '..', 'ipc', 'terminal.ts'),
        'utf8',
      );
      expect(source.match(/request\.takeover/g)).toHaveLength(1);
      expect(source).toMatch(
        /if \(!takeover && sender && resolveRemoteBridgeSender\(sender\) === null\)\n\s+terminalOutputDemand\.noteReplayAsked\(sender, terminalId\);/,
      );
      const handler = source.slice(
        source.indexOf('IPC_CHANNELS.terminalAttach,'),
      );
      const flag = handler.indexOf(
        'request.terminalId,\n            request.takeover === true,\n          );',
      );
      expect(
        handler.indexOf("validateId(request.terminalId, 'terminalId');"),
      ).toBeGreaterThanOrEqual(0);
      expect(
        handler.indexOf("validateId(request.terminalId, 'terminalId');"),
      ).toBeLessThan(flag);
      expect(handler.indexOf('assertNotSplitLocked(')).toBeGreaterThanOrEqual(
        0,
      );
      expect(handler.indexOf('assertNotSplitLocked(')).toBeLessThan(flag);
    });
  });
});

describe("a paired computer's terminal (CAN-7779, CAN-9478)", () => {
  const DEV = 'Mb8kQz3Vh2xN0pRt5LwY7a';
  const q = (id: string): string => `computer-${DEV}:${id}`;

  it('kills a terminal closed here on its computer, even one this window never read', async () => {
    publishPairedComputerConnectionState(DEV, {
      status: 'connected',
      version: { protocolVersion: 31, appVersion: '1.0.0' },
      capabilities: ['terminal'],
    });
    const sent: { channel: string; request: unknown }[] = [];
    const paired = createPairedTerminalClient({
      nextFrame: (run) => run(),
      invoke: (_deviceId, channel, request) => {
        sent.push({ channel, request });
        return Promise.resolve(
          channel === 'terminal:task-list' ? [] : undefined,
        );
      },
    });
    const localCommand = jest.fn(() => Promise.resolve());
    const local: TerminalClient = {
      query: () => Promise.reject(new Error('local')),
      command: localCommand as TerminalClient['command'],
      subscribe: () => (): void => undefined,
    };
    try {
      // Nothing listed or read yet: the close still reaches that computer.
      await routePairedTerminals(local, paired).command('terminal.kill', {
        terminalId: q('t1'),
        scope: { projectId: q('proj'), worktreeId: q('wt') },
      });
      expect(
        sent.filter((call) => call.channel === 'terminal:task-kill'),
      ).toEqual([
        {
          channel: 'terminal:task-kill',
          request: { projectId: 'proj', worktreeId: 'wt', terminalId: 't1' },
        },
      ]);
      expect(localCommand).not.toHaveBeenCalled();
    } finally {
      paired.dispose();
      clearPairedComputerConnectionState();
    }
  });

  // The host also refuses a kill (`input.not_accepted`) on pairing grounds,
  // before it closes the shell: only a list without it proves it gone.
  describe('a refused close (CAN-9478)', () => {
    const SCOPE = { projectId: q('proj'), worktreeId: q('wt') };
    let listed: unknown[];
    let paired: ReturnType<typeof createPairedTerminalClient>;
    let uninstall: () => void;
    const row = {
      id: 't1',
      projectId: 'proj',
      worktreeId: 'wt',
      shellBasename: 'zsh',
      createdAt: 1,
    };
    beforeEach(() => {
      publishPairedComputerConnectionState(DEV, {
        status: 'connected',
        version: { protocolVersion: 31, appVersion: '1.0.0' },
        capabilities: ['terminal'],
      });
      listed = [row];
      // Preload hands the renderer a plain Error; its code is resolved.
      uninstall = setClientAppErrorResolver((value) =>
        value instanceof Error && value.message === 'not accepted'
          ? createAppError('input.not_accepted', {})
          : undefined,
      );
      paired = createPairedTerminalClient({
        nextFrame: (run) => run(),
        invoke: (_deviceId, channel) =>
          channel === 'terminal:task-list'
            ? Promise.resolve(listed)
            : channel === 'terminal:task-kill'
              ? Promise.reject(new Error('not accepted'))
              : new Promise(() => undefined),
      });
    });
    afterEach(() => {
      uninstall();
      paired.dispose();
      clearPairedComputerConnectionState();
    });
    const kill = (): Promise<void> =>
      paired.command('terminal.kill', { terminalId: q('t1'), scope: SCOPE });
    const closePairedTerminal = (
      terminalId: string,
      scope: typeof SCOPE,
    ): Promise<boolean> => startPairedTerminalClose(terminalId).send(scope);

    it('keeps a listed terminal the host refused to close', async () => {
      await paired.query('terminal.list', SCOPE);
      await expect(kill()).rejects.toThrow('not accepted');
      const ids = (await paired.query('terminal.list', SCOPE)).map(
        (session) => session.id,
      );
      expect(ids).toEqual([q('t1')]);
    });

    it('keeps one this window never read when the host refused to close it', async () => {
      await expect(kill()).rejects.toThrow('not accepted');
    });

    it('closes one the host no longer lists', async () => {
      await paired.query('terminal.list', SCOPE);
      listed = [];
      await expect(kill()).resolves.toBeUndefined();
    });

    // A refused close is kept for its pane, which says why, until a close
    // goes through or that computer's pairing is torn down.
    it('keeps a refused close for its pane until a close goes through', async () => {
      const refused = (): boolean =>
        usePairedTerminalCloseRefusals.getState().refused.has(q('t1'));
      const unbind = bindTerminalClient(paired);
      try {
        await paired.query('terminal.list', SCOPE);
        expect(await closePairedTerminal(q('t1'), SCOPE)).toBe(false);
        expect(refused()).toBe(true);
        clearPairedComputers({ deviceIds: new Set([DEV]) });
        expect(refused()).toBe(false);
        expect(await closePairedTerminal(q('t1'), SCOPE)).toBe(false);
        expect(refused()).toBe(true);
        listed = [];
        expect(await closePairedTerminal(q('t1'), SCOPE)).toBe(true);
        expect(refused()).toBe(false);
      } finally {
        unbind();
      }
    });

    // One that settles after that computer's teardown records nothing, so a
    // later pairing never inherits it; another computer's teardown leaves it.
    it('records nothing for a close refused after its pairing was torn down', async () => {
      const refused = (): boolean =>
        usePairedTerminalCloseRefusals.getState().refused.has(q('t1'));
      const unbind = bindTerminalClient(paired);
      try {
        await paired.query('terminal.list', SCOPE);
        const kept = closePairedTerminal(q('t1'), SCOPE);
        clearPairedComputers({ deviceIds: new Set(['another-computer']) });
        expect(await kept).toBe(false);
        expect(refused()).toBe(true);
        const closing = closePairedTerminal(q('t1'), SCOPE);
        clearPairedComputers({ deviceIds: new Set([DEV]) });
        expect(await closing).toBe(false);
        expect(refused()).toBe(false);
        // A close started before a wait, torn down before it's sent.
        const waiting = startPairedTerminalClose(q('t1'));
        clearPairedComputers({ deviceIds: new Set([DEV]) });
        expect(await waiting.send(SCOPE)).toBe(false);
        expect(refused()).toBe(false);
      } finally {
        unbind();
      }
    });
  });
});

/*
 * CAN-9905:
 * - S1a: the TerminalSettingsStore contract and
 *   createCoreTerminalSettingsHandlers — get, update (CAS), conflict,
 *   image map assembly, caller-supplied presetImages merge, abort, and
 *   idempotency. Covers the shared handler layer used by both the daemon
 *   and the in-process host.
 * - S1b: createDesktopTerminalSettingsStore — in-process read, ALS image
 *   capture, update with preset images, conflict, and abort. The adapter
 *   exposes the same revision/disabledProfileIds/presets contract as the
 *   daemon path; presetImages travel via AsyncLocalStorage captures instead
 *   of the result field.
 */

const LIGHT_URL = 'data:image/png;base64,light';
const DARK_URL = 'data:image/png;base64,dark';
const LIGHT_ID = terminalPresetImageArtifactId(LIGHT_URL);
const DARK_ID = terminalPresetImageArtifactId(DARK_URL);

function makeContext(idempotencyKey?: string): CanopyHandlerContext {
  return {
    requestId: randomUUID(),
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: 'settings-qualification',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: ['core.config.read', 'core.config.write'],
    },
    metadata: idempotencyKey ? { idempotencyKey } : {},
    signal: new AbortController().signal,
  };
}

function makeStore(
  initial?: Partial<CoreTerminalSettings>,
): TerminalSettingsStore & {
  writes: number;
} {
  let state: CoreTerminalSettings = {
    revision: 0,
    disabledProfileIds: [],
    presets: [],
    ...initial,
  };
  let writes = 0;
  return {
    get writes() {
      return writes;
    },
    read(): Promise<CoreTerminalSettings> {
      return Promise.resolve({ ...state, presets: [...state.presets] });
    },
    replace(
      expectedRevision: number,
      next: TerminalSettingsValue,
      signal?: AbortSignal,
      presetImages?: ReadonlyMap<string, string>,
    ): Promise<TerminalSettingsReplaceOutcome> {
      if (signal?.aborted) signal.throwIfAborted();
      if (state.revision !== expectedRevision) {
        return Promise.resolve({
          outcome: 'conflict',
          settings: { ...state, presets: [...state.presets] },
        });
      }
      const images = new Map<string, string>(
        Object.entries(state.presetImages ?? {}),
      );
      if (presetImages) {
        for (const [id, url] of presetImages) images.set(id, url);
      }
      for (const preset of next.presets) {
        if (preset.icon?.kind === 'image') {
          const { lightArtifactId, darkArtifactId } = preset.icon;
          for (const id of [lightArtifactId, darkArtifactId]) {
            if (id !== null && !images.has(id))
              throw new TerminalPresetIconMissingError(preset.presetId);
          }
        }
      }
      const newPresetImages: Record<string, string> = {};
      for (const preset of next.presets) {
        if (preset.icon?.kind === 'image') {
          const { lightArtifactId, darkArtifactId } = preset.icon;
          for (const id of [lightArtifactId, darkArtifactId]) {
            if (id !== null) {
              const url = images.get(id);
              if (url) newPresetImages[id] = url;
            }
          }
        }
      }
      writes += 1;
      state = {
        revision: state.revision + 1,
        disabledProfileIds: [...next.disabledProfileIds],
        presets: [...next.presets],
        presetImages: newPresetImages,
      };
      return Promise.resolve({
        outcome: 'replaced',
        settings: { ...state, presets: [...state.presets] },
      });
    },
  };
}

describe('createCoreTerminalSettingsHandlers (CAN-9905 S1a)', () => {
  it('G1 get returns revision=0, empty lists and no presetImages on a fresh store', async () => {
    const store = makeStore();
    const handlers = createCoreTerminalSettingsHandlers(store);
    const result = await handlers.queries['core.terminal.settings.get'](
      { scope: {} },
      makeContext(),
    );
    expect(result.revision).toBe(0);
    expect(result.disabledProfileIds).toEqual([]);
    expect(result.presets).toEqual([]);
  });

  it('G2 get refuses a non-empty scope', async () => {
    const handlers = createCoreTerminalSettingsHandlers(makeStore());
    await expect(
      handlers.queries['core.terminal.settings.get'](
        { scope: { workspaceId: 'w' } },
        makeContext(),
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'capability_unavailable' },
    });
  });

  it('G3 get wraps TerminalSettingsUnavailableError as settingsUnavailable', async () => {
    const store: TerminalSettingsStore = {
      read: () => Promise.reject(new TerminalSettingsUnavailableError()),
      replace: () => Promise.reject(new Error('not called')),
    };
    await expect(
      createCoreTerminalSettingsHandlers(store).queries[
        'core.terminal.settings.get'
      ]({ scope: {} }, makeContext()),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.terminal.settingsUnavailable',
      },
    });
  });

  it('U1 update replaces both lists and increments the revision on match', async () => {
    const store = makeStore();
    const handlers = createCoreTerminalSettingsHandlers(store);
    const key = randomUUID();
    const result = await handlers.instructions['core.terminal.settings.update'](
      {
        scope: {},
        expectedRevision: 0,
        disabledProfileIds: ['bash'],
        presets: [
          {
            presetId: 'p1',
            name: 'My preset',
            profileId: 'default',
            command: 'npm test',
            enabled: true,
            icon: null,
          },
        ],
        _meta: { idempotencyKey: key },
      },
      makeContext(key),
    );
    expect(result.revision).toBe(1);
    expect(result.disabledProfileIds).toEqual(['bash']);
    expect(result.presets).toHaveLength(1);
    expect(result.presets[0]?.name).toBe('My preset');
    expect(store.writes).toBe(1);
  });

  it('U2 update returns settingsConflict on revision mismatch', async () => {
    const handlers = createCoreTerminalSettingsHandlers(makeStore());
    const key = randomUUID();
    await expect(
      handlers.instructions['core.terminal.settings.update'](
        {
          scope: {},
          expectedRevision: 99,
          disabledProfileIds: [],
          presets: [],
          _meta: { idempotencyKey: key },
        },
        makeContext(key),
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'conflict', code: 'core.terminal.settingsConflict' },
    });
  });

  it('U3 update with an image preset merges caller-supplied presetImages', async () => {
    const store = makeStore();
    const handlers = createCoreTerminalSettingsHandlers(store);
    const key = randomUUID();
    const result = await handlers.instructions['core.terminal.settings.update'](
      {
        scope: {},
        expectedRevision: 0,
        disabledProfileIds: [],
        presets: [
          {
            presetId: 'img',
            name: 'Image preset',
            profileId: 'default',
            command: 'run',
            enabled: true,
            icon: {
              kind: 'image',
              lightArtifactId: LIGHT_ID,
              darkArtifactId: DARK_ID,
            },
          },
        ],
        presetImages: { [LIGHT_ID]: LIGHT_URL, [DARK_ID]: DARK_URL },
        _meta: { idempotencyKey: key },
      },
      makeContext(key),
    );
    expect(result.revision).toBe(1);
    expect(result.presets[0]?.icon?.kind).toBe('image');
    expect(result.presetImages).toMatchObject({
      [LIGHT_ID]: LIGHT_URL,
      [DARK_ID]: DARK_URL,
    });
  });

  it('U4 a re-sent update with the same idempotency key returns the same result', async () => {
    const store = makeStore();
    const handlers = createCoreTerminalSettingsHandlers(store);
    const key = randomUUID();
    const params = {
      scope: {},
      expectedRevision: 0,
      disabledProfileIds: [],
      presets: [
        {
          presetId: 'p2',
          name: 'Idempotent',
          profileId: 'default' as const,
          command: 'build',
          enabled: true,
          icon: null,
        },
      ],
      _meta: { idempotencyKey: key },
    };
    const ctx = makeContext(key);
    const first = await handlers.instructions['core.terminal.settings.update'](
      params,
      ctx,
    );
    const second = await handlers.instructions['core.terminal.settings.update'](
      params,
      ctx,
    );
    expect(second).toEqual(first);
    expect(store.writes).toBe(1);
  });

  it('U4b replaying an image-bearing update resolves presetImages via store.read and rejects modified presetImages', async () => {
    const store = makeStore();
    const readSpy = jest.spyOn(store, 'read');
    const handlers = createCoreTerminalSettingsHandlers(store);
    const key = randomUUID();
    const params = {
      scope: {},
      expectedRevision: 0,
      disabledProfileIds: [],
      presets: [
        {
          presetId: 'img-replay',
          name: 'Image replay',
          profileId: 'default' as const,
          command: 'run',
          enabled: true,
          icon: {
            kind: 'image' as const,
            lightArtifactId: LIGHT_ID,
            darkArtifactId: null,
          },
        },
      ],
      presetImages: { [LIGHT_ID]: LIGHT_URL },
      _meta: { idempotencyKey: key },
    };
    const ctx = makeContext(key);
    const first = await handlers.instructions['core.terminal.settings.update'](
      params,
      ctx,
    );
    expect(readSpy).not.toHaveBeenCalled();
    const second = await handlers.instructions['core.terminal.settings.update'](
      params,
      ctx,
    );
    expect(second).toEqual(first);
    expect(store.writes).toBe(1);
    expect(readSpy).toHaveBeenCalledTimes(1);

    await expect(
      handlers.instructions['core.terminal.settings.update'](
        {
          ...params,
          presetImages: { [LIGHT_ID]: LIGHT_URL, [DARK_ID]: DARK_URL },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
  });

  it('U4c concurrent callers sharing an idempotencyKey both receive fresh presetImages without extra store.read', async () => {
    const baseStore = makeStore();
    let releaseReplace!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseReplace = resolve;
    });
    const readSpy = jest.spyOn(baseStore, 'read');
    const gatedStore: TerminalSettingsStore = {
      read: () => baseStore.read(),
      replace: async (expected, next, signal, presetImages) => {
        await gate;
        return baseStore.replace(expected, next, signal, presetImages);
      },
    };
    const handlers = createCoreTerminalSettingsHandlers(gatedStore);
    const key = randomUUID();
    const params = {
      scope: {},
      expectedRevision: 0,
      disabledProfileIds: [],
      presets: [
        {
          presetId: 'concurrent-img',
          name: 'Concurrent Img',
          profileId: 'default' as const,
          command: 'echo hi',
          enabled: true,
          icon: {
            kind: 'image' as const,
            lightArtifactId: LIGHT_ID,
            darkArtifactId: null,
          },
        },
      ],
      presetImages: { [LIGHT_ID]: LIGHT_URL },
      _meta: { idempotencyKey: key },
    };
    const p1 = handlers.instructions['core.terminal.settings.update'](
      params,
      makeContext(key),
    );
    const p2 = handlers.instructions['core.terminal.settings.update'](
      params,
      makeContext(key),
    );
    releaseReplace();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.presetImages).toEqual({ [LIGHT_ID]: LIGHT_URL });
    expect(r2).toEqual(r1);
    expect(baseStore.writes).toBe(1);
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('U4d distinct callers concurrently using the same idempotencyKey do not cross-contaminate inFlightImages', async () => {
    let callCount = 0;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const customStore: TerminalSettingsStore = {
      read: () =>
        Promise.resolve({ revision: 0, disabledProfileIds: [], presets: [] }),
      replace: async (_expected, next, _signal, presetImages) => {
        const index = ++callCount;
        await (index === 1 ? firstGate : secondGate);
        const images = presetImages
          ? Object.fromEntries(presetImages.entries())
          : {};
        return {
          outcome: 'replaced',
          settings: {
            revision: index,
            disabledProfileIds: [...next.disabledProfileIds],
            presets: [...next.presets],
            presetImages: images,
          },
        };
      },
    };
    const handlers = createCoreTerminalSettingsHandlers(customStore);
    const sharedKey = randomUUID();
    const ctx1 = {
      ...makeContext(sharedKey),
      caller: {
        ...makeContext(sharedKey).caller,
        clientInstanceId: 'electron-web-contents:1',
      },
    };
    const ctx2 = {
      ...makeContext(sharedKey),
      caller: {
        ...makeContext(sharedKey).caller,
        clientInstanceId: 'electron-web-contents:2',
      },
    };
    const p1 = handlers.instructions['core.terminal.settings.update'](
      {
        scope: {},
        expectedRevision: 0,
        disabledProfileIds: [],
        presets: [
          {
            presetId: 'p-light',
            name: 'Light',
            profileId: 'default',
            command: 'echo light',
            enabled: true,
            icon: {
              kind: 'image',
              lightArtifactId: LIGHT_ID,
              darkArtifactId: null,
            },
          },
        ],
        presetImages: { [LIGHT_ID]: LIGHT_URL },
        _meta: { idempotencyKey: sharedKey },
      },
      ctx1,
    );
    const p2 = handlers.instructions['core.terminal.settings.update'](
      {
        scope: {},
        expectedRevision: 0,
        disabledProfileIds: [],
        presets: [
          {
            presetId: 'p-dark',
            name: 'Dark',
            profileId: 'default',
            command: 'echo dark',
            enabled: true,
            icon: {
              kind: 'image',
              lightArtifactId: null,
              darkArtifactId: DARK_ID,
            },
          },
        ],
        presetImages: { [DARK_ID]: DARK_URL },
        _meta: { idempotencyKey: sharedKey },
      },
      ctx2,
    );
    releaseSecond();
    const r2 = await p2;
    releaseFirst();
    const r1 = await p1;
    expect(r1.presetImages).toEqual({ [LIGHT_ID]: LIGHT_URL });
    expect(r2.presetImages).toEqual({ [DARK_ID]: DARK_URL });
  });

  it('U5 update refuses a re-sent key with different params as conflict', async () => {
    const handlers = createCoreTerminalSettingsHandlers(makeStore());
    const key = randomUUID();
    const ctx = makeContext(key);
    await handlers.instructions['core.terminal.settings.update'](
      {
        scope: {},
        expectedRevision: 0,
        disabledProfileIds: [],
        presets: [],
        _meta: { idempotencyKey: key },
      },
      ctx,
    );
    await expect(
      handlers.instructions['core.terminal.settings.update'](
        {
          scope: {},
          expectedRevision: 0,
          disabledProfileIds: ['zsh'],
          presets: [],
          _meta: { idempotencyKey: key },
        },
        ctx,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
  });

  it('U6 update refuses a preset with a blank name or command', async () => {
    const handlers = createCoreTerminalSettingsHandlers(makeStore());
    for (const [name, command] of [
      ['', 'run'],
      ['Name', ''],
    ]) {
      const key = randomUUID();
      await expect(
        handlers.instructions['core.terminal.settings.update'](
          {
            scope: {},
            expectedRevision: 0,
            disabledProfileIds: [],
            presets: [
              {
                presetId: 'bad',
                name,
                profileId: 'default',
                command,
                enabled: true,
                icon: null,
              },
            ],
            _meta: { idempotencyKey: key },
          },
          makeContext(key),
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'invalid_argument',
          code: 'core.terminal.settingsInvalid',
        },
      });
    }
  });

  it('U7 update refuses duplicate presetIds', async () => {
    const handlers = createCoreTerminalSettingsHandlers(makeStore());
    const key = randomUUID();
    await expect(
      handlers.instructions['core.terminal.settings.update'](
        {
          scope: {},
          expectedRevision: 0,
          disabledProfileIds: [],
          presets: [
            {
              presetId: 'dup',
              name: 'A',
              profileId: 'default',
              command: 'a',
              enabled: true,
              icon: null,
            },
            {
              presetId: 'dup',
              name: 'B',
              profileId: 'default',
              command: 'b',
              enabled: true,
              icon: null,
            },
          ],
          _meta: { idempotencyKey: key },
        },
        makeContext(key),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.terminal.presetDuplicate',
      },
    });
  });

  it('U8 update with a missing image id raises presetIconMissing', async () => {
    const handlers = createCoreTerminalSettingsHandlers(makeStore());
    const key = randomUUID();
    await expect(
      handlers.instructions['core.terminal.settings.update'](
        {
          scope: {},
          expectedRevision: 0,
          disabledProfileIds: [],
          presets: [
            {
              presetId: 'noimg',
              name: 'Missing',
              profileId: 'default',
              command: 'run',
              enabled: true,
              icon: {
                kind: 'image',
                lightArtifactId: LIGHT_ID,
                darkArtifactId: null,
              },
            },
          ],
          _meta: { idempotencyKey: key },
        },
        makeContext(key),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.terminal.presetIconMissing',
      },
    });
  });
});

function emptyPrefs(): DomainPreferencesData {
  return {
    ...DEFAULT_PREFERENCES,
    terminalSettingsRevision: 0,
    disabledTerminalShellProfileIds: [],
    terminalPresets: [],
  };
}

function makePrefs(
  overrides: Partial<DomainPreferencesData> = {},
): DomainPreferencesData {
  return { ...emptyPrefs(), ...overrides };
}

function memoryPreferences(
  initial: DomainPreferencesData = emptyPrefs(),
): DesktopTerminalSettingsPreferences {
  let stored = { ...initial };
  return {
    readAuthority: () =>
      Promise.resolve({
        preferences: { ...stored },
        authority: 'ok' as const,
      }),
    update: (updater) => {
      const previous = { ...stored };
      const patch = updater({ ...stored });
      if (patch !== null) {
        const next = { ...stored, ...patch };
        if (
          'terminalPresets' in patch ||
          'disabledTerminalShellProfileIds' in patch
        ) {
          next.terminalSettingsRevision =
            (stored.terminalSettingsRevision ?? 0) + 1;
        }
        stored = next;
      }
      return Promise.resolve({ previous, next: { ...stored } });
    },
  };
}

describe('createDesktopTerminalSettingsStore (CAN-9905 S1b)', () => {
  it('R1 read returns revision=0, empty lists on a fresh store', async () => {
    const store = createDesktopTerminalSettingsStore(memoryPreferences());
    const result = await store.read();
    expect(result.revision).toBe(0);
    expect(result.disabledProfileIds).toEqual([]);
    expect(result.presets).toEqual([]);
    expect(result).not.toHaveProperty('presetImages');
  });

  it('R2 read captures image IDs in an ALS context', async () => {
    const prefs = makePrefs({
      terminalPresets: [
        {
          id: 'img',
          name: 'Image preset',
          terminalProfileId: 'default',
          command: 'run',
          enabled: true,
          icon: {
            kind: 'image',
            lightDataUrl: LIGHT_URL,
            darkDataUrl: DARK_URL,
          },
        },
      ],
    });
    const store = createDesktopTerminalSettingsStore(memoryPreferences(prefs));
    const { result, images } = await captureTerminalPresetImages(() =>
      store.read(),
    );
    expect(result.presets[0]?.icon?.kind).toBe('image');
    expect(images.get(LIGHT_ID)).toBe(LIGHT_URL);
    expect(images.get(DARK_ID)).toBe(DARK_URL);
  });

  it('W1 replace increments the revision and returns the updated settings', async () => {
    const store = createDesktopTerminalSettingsStore(memoryPreferences());
    const result = await store.replace(0, {
      disabledProfileIds: ['bash'],
      presets: [
        {
          presetId: 'p1',
          name: 'Build',
          profileId: 'default',
          command: 'npm run build',
          enabled: true,
          icon: null,
        },
      ],
    });
    expect(result.outcome).toBe('replaced');
    expect(result.settings.revision).toBe(1);
    expect(result.settings.disabledProfileIds).toEqual(['bash']);
    expect(result.settings.presets[0]?.name).toBe('Build');
  });

  it('W2 replace returns conflict on revision mismatch', async () => {
    const store = createDesktopTerminalSettingsStore(memoryPreferences());
    const result = await store.replace(99, {
      disabledProfileIds: [],
      presets: [],
    });
    expect(result.outcome).toBe('conflict');
  });

  it('W3 replace resolves a new image from withStagedTerminalPresetImages', async () => {
    const store = createDesktopTerminalSettingsStore(memoryPreferences());
    const result = await withStagedTerminalPresetImages(
      [LIGHT_URL, DARK_URL],
      () =>
        store.replace(0, {
          disabledProfileIds: [],
          presets: [
            {
              presetId: 'img2',
              name: 'Staged',
              profileId: 'default',
              command: 'stage',
              enabled: true,
              icon: {
                kind: 'image',
                lightArtifactId: LIGHT_ID,
                darkArtifactId: DARK_ID,
              },
            },
          ],
        }),
    );
    expect(result.outcome).toBe('replaced');
    expect(result.settings.revision).toBe(1);
  });

  it('W4 replace with an already-stored image does not need a staged context', async () => {
    const prefs = makePrefs({
      terminalPresets: [
        {
          id: 'stored',
          name: 'Existing',
          terminalProfileId: 'default',
          command: 'existing',
          enabled: true,
          icon: { kind: 'image', lightDataUrl: LIGHT_URL },
        },
      ],
    });
    const store = createDesktopTerminalSettingsStore(memoryPreferences(prefs));
    const result = await store.replace(0, {
      disabledProfileIds: [],
      presets: [
        {
          presetId: 'stored',
          name: 'Kept',
          profileId: 'default',
          command: 'existing',
          enabled: true,
          icon: {
            kind: 'image',
            lightArtifactId: LIGHT_ID,
            darkArtifactId: null,
          },
        },
      ],
    });
    expect(result.outcome).toBe('replaced');
  });

  it('W5 aborted replace does not persist changes', async () => {
    // The store still calls preferences.update() but the updater returns null
    // when the signal is aborted, so no data is written.
    let writtenPresets: unknown = 'not-set';
    const prefs: DesktopTerminalSettingsPreferences = {
      readAuthority: () =>
        Promise.resolve({ preferences: emptyPrefs(), authority: 'ok' }),
      update: (updater) => {
        const base = emptyPrefs();
        const patch = updater(base);
        if (patch !== null && 'terminalPresets' in patch) {
          writtenPresets = patch.terminalPresets;
        }
        return Promise.resolve({
          previous: base,
          next: { ...base, ...(patch ?? {}) },
        });
      },
    };
    const store = createDesktopTerminalSettingsStore(prefs);
    const controller = new AbortController();
    controller.abort();
    await expect(
      store.replace(
        0,
        { disabledProfileIds: [], presets: [] },
        controller.signal,
      ),
    ).rejects.toThrow();
    expect(writtenPresets).toBe('not-set');
  });

  it('P1 terminalPresetImageArtifactId is stable and content-addressed', () => {
    const id1 = terminalPresetImageArtifactId(LIGHT_URL);
    const id2 = terminalPresetImageArtifactId(LIGHT_URL);
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^terminal-preset-image:sha256:[0-9a-f]{64}$/);
    expect(terminalPresetImageArtifactId(DARK_URL)).not.toBe(id1);
  });

  it('W6 maps CanopyOutcomeUnknownError from preferences.update to TerminalSettingsOutcomeUnknownError', async () => {
    const prefs: DesktopTerminalSettingsPreferences = {
      readAuthority: () =>
        Promise.resolve({ preferences: emptyPrefs(), authority: 'ok' }),
      update: () => Promise.reject(new CanopyOutcomeUnknownError()),
    };
    const store = createDesktopTerminalSettingsStore(prefs);
    await expect(
      store.replace(0, { disabledProfileIds: [], presets: [] }),
    ).rejects.toBeInstanceOf(TerminalSettingsOutcomeUnknownError);
  });

  it('W7 replace accepts caller-supplied presetImages without ALS staging and rejects invalid entries', async () => {
    const prefs = memoryPreferences();
    const store = createDesktopTerminalSettingsStore(prefs);
    const preset: CoreTerminalPreset = {
      presetId: 'direct-img',
      name: 'Direct Image',
      profileId: 'default',
      command: 'echo direct',
      enabled: true,
      icon: {
        kind: 'image',
        lightArtifactId: LIGHT_ID,
        darkArtifactId: null,
      },
    };
    const ok = await store.replace(
      0,
      { disabledProfileIds: [], presets: [preset] },
      undefined,
      new Map([[LIGHT_ID, LIGHT_URL]]),
    );
    expect(ok.outcome).toBe('replaced');
    expect(ok.settings.revision).toBe(1);
    const saved = await prefs.readAuthority();
    expect(saved.preferences.terminalPresets[0]?.icon).toEqual({
      kind: 'image',
      lightDataUrl: LIGHT_URL,
    });

    await expect(
      store.replace(
        1,
        { disabledProfileIds: [], presets: [preset] },
        undefined,
        new Map([[LIGHT_ID, 'javascript:alert(1)']]),
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'invalid_argument',
        code: 'core.terminal.settingsInvalid',
      },
    });
  });
});

describe('createDaemonTerminalSettingsRoute (CAN-9905)', () => {
  const DAEMON_SETTINGS: CoreTerminalSettings = {
    revision: 3,
    disabledProfileIds: ['bash'],
    presets: [],
    presetImages: {},
  };
  const IN_PROCESS_SETTINGS: CoreTerminalSettings = {
    revision: 1,
    disabledProfileIds: [],
    presets: [],
  };

  interface RouteHarness {
    route: ReturnType<typeof createDaemonTerminalSettingsRoute>;
    client: DaemonTerminalSettingsClient;
    controller: AbortController;
    session: jest.Mock<Promise<DaemonTerminalSettingsClient>, []>;
    query: jest.Mock<
      ReturnType<DaemonTerminalSettingsClient['query']>,
      Parameters<DaemonTerminalSettingsClient['query']>
    >;
    instruction: jest.Mock<
      ReturnType<DaemonTerminalSettingsClient['instruction']>,
      Parameters<DaemonTerminalSettingsClient['instruction']>
    >;
    onFallback: jest.Mock;
  }

  function makeRouteHarness(
    overrides: Partial<DaemonTerminalSettingsRouteOptions> & {
      offeredOps?: ReadonlySet<string>;
      queryImpl?: DaemonTerminalSettingsClient['query'];
      instructionImpl?: DaemonTerminalSettingsClient['instruction'];
    } = {},
  ): RouteHarness {
    const controller = new AbortController();
    const offeredOps =
      overrides.offeredOps ??
      new Set(['core.terminal.settings.get', 'core.terminal.settings.update']);
    const defaultReply = (): Promise<CoreTerminalSettings> =>
      Promise.resolve(DAEMON_SETTINGS);
    const query = jest.fn<
      ReturnType<DaemonTerminalSettingsClient['query']>,
      Parameters<DaemonTerminalSettingsClient['query']>
    >(overrides.queryImpl ?? defaultReply);
    const instruction = jest.fn<
      ReturnType<DaemonTerminalSettingsClient['instruction']>,
      Parameters<DaemonTerminalSettingsClient['instruction']>
    >(overrides.instructionImpl ?? defaultReply);
    const client: DaemonTerminalSettingsClient = {
      query,
      instruction,
      manifest: {
        has: (kind, name) => kind === 'operations' && offeredOps.has(name),
      },
      signal: controller.signal,
    };
    const session = jest.fn(() => Promise.resolve(client));
    const onFallback = jest.fn();
    const route = createDaemonTerminalSettingsRoute({
      platform: 'darwin',
      reachable: () => true,
      session,
      unreachableReason: () => null,
      onFallback,
      ...overrides,
    });
    return {
      route,
      client,
      controller,
      session,
      query,
      instruction,
      onFallback,
    };
  }

  function makeRouteContext(
    idempotencyKey?: string,
    callerOverrides: Partial<CanopyHandlerContext['caller']> = {},
  ): CanopyHandlerContext {
    return {
      requestId: randomUUID(),
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:1',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: ['core.config.read', 'core.config.write'],
        ...callerOverrides,
      },
      metadata: idempotencyKey ? { idempotencyKey } : {},
      signal: new AbortController().signal,
    };
  }

  it('selects macOS, Linux, and Windows by default', () => {
    expect(DAEMON_TERMINAL_SETTINGS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'routes get and update to the daemon on %s, forwarding signal and full _meta',
    async (platform) => {
      const { route, query, instruction, onFallback } = makeRouteHarness({
        platform,
      });
      const inProcessGet = jest.fn(() => Promise.resolve(IN_PROCESS_SETTINGS));
      const inProcessUpdate = jest.fn(() =>
        Promise.resolve(IN_PROCESS_SETTINGS),
      );
      const getCtx = makeRouteContext();
      const key = randomUUID();
      const deadlineAt = '2026-12-31T00:00:00.000Z';
      const updateCtx = makeRouteContext(key);

      await expect(route.get({}, getCtx, inProcessGet)).resolves.toEqual(
        DAEMON_SETTINGS,
      );
      expect(query).toHaveBeenCalledWith(
        'core.terminal.settings.get',
        {},
        { signal: getCtx.signal },
      );
      expect(inProcessGet).not.toHaveBeenCalled();

      const updateParams = {
        scope: {},
        expectedRevision: 3,
        disabledProfileIds: ['zsh' as const],
        presets: [],
        _meta: { idempotencyKey: key, deadlineAt },
      };
      await expect(
        route.update(updateParams, updateCtx, inProcessUpdate),
      ).resolves.toEqual(DAEMON_SETTINGS);
      expect(instruction).toHaveBeenCalledWith(
        'core.terminal.settings.update',
        updateParams,
        {
          signal: updateCtx.signal,
          metadata: { idempotencyKey: key, deadlineAt },
        },
      );
      expect(inProcessUpdate).not.toHaveBeenCalled();
      expect(onFallback).not.toHaveBeenCalled();
    },
  );

  // CAN-9913 L7 S5 (Ruling 15:41 Q3 + R1): every caller main admits takes
  // the one daemon route; main forwards non-window callers on its own session.
  const NON_WINDOW_CALLERS: readonly [
    string,
    Partial<CanopyHandlerContext['caller']>,
  ][] = [
    [
      'main renderer relay',
      {
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:main-1',
      },
    ],
    [
      'Remote Control bridge',
      {
        principalId: 'remote-device:controller-1',
        clientInstanceId: 'remote-bridge:4',
      },
    ],
    [
      'agent action',
      { clientInstanceId: 'agent-action:advisor', interfaceKind: 'mcp' },
    ],
    [
      'foreign authority',
      {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:1',
        authorityId: 'foreign-authority',
      },
    ],
    [
      'wire agent',
      {
        principalId: 'agent:worker-1',
        clientInstanceId: 'agent:worker-1',
        interfaceKind: 'cli',
      },
    ],
    ['main feature', { clientInstanceId: 'desktop-main:terminal-service' }],
  ];

  it.each(NON_WINDOW_CALLERS)(
    'sends a %s read and save to the daemon, never in process',
    async (_label, callerOverrides) => {
      const { route, session, query, instruction, onFallback } =
        makeRouteHarness({ platform: 'darwin' });
      const local = jest.fn(() => Promise.resolve(IN_PROCESS_SETTINGS));
      const params = saveParams();
      await expect(
        route.get({}, makeRouteContext(undefined, callerOverrides), local),
      ).resolves.toEqual(DAEMON_SETTINGS);
      await expect(
        route.update(
          params,
          makeRouteContext(params._meta.idempotencyKey, callerOverrides),
          local,
        ),
      ).resolves.toEqual(DAEMON_SETTINGS);
      expect(session).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledTimes(1);
      expect(instruction).toHaveBeenCalledWith(
        'core.terminal.settings.update',
        params,
        expect.objectContaining({ metadata: params._meta }),
      );
      expect(local).not.toHaveBeenCalled();
      expect(onFallback).not.toHaveBeenCalled();
    },
  );

  it('createCoreTerminalSettingsAdapter uses an injected store directly without daemon routing', async () => {
    const store = makeStore({ revision: 7, disabledProfileIds: ['zsh'] });
    const adapter = createCoreTerminalSettingsAdapter(store);
    const result = await adapter.queries['core.terminal.settings.get'](
      { scope: {} },
      makeRouteContext(),
    );
    expect(result.revision).toBe(7);
    expect(result.disabledProfileIds).toEqual(['zsh']);
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'attached, not spawned -> falls back pre-send for both update and get without latching health on %s',
    async (platform) => {
      // A desktop that attached to a daemon it did not spawn has no peer proof:
      // the daemon grants core.config.read (advertising get) but not
      // core.config.write (omitting update from the manifest). Both update and
      // get stay in process so reads never diverge from PreferenceOutboxPort.
      const { route, query, instruction, onFallback } = makeRouteHarness({
        platform,
        offeredOps: new Set(['core.terminal.settings.get']),
      });
      const inProcessGet = jest.fn(() => Promise.resolve(IN_PROCESS_SETTINGS));
      const inProcessUpdate = jest.fn(() =>
        Promise.resolve(IN_PROCESS_SETTINGS),
      );
      const key = randomUUID();

      await expect(
        route.update(
          {
            scope: {},
            expectedRevision: 0,
            disabledProfileIds: [],
            presets: [],
            _meta: { idempotencyKey: key },
          },
          makeRouteContext(key),
          inProcessUpdate,
        ),
      ).resolves.toEqual(IN_PROCESS_SETTINGS);
      expect(instruction).not.toHaveBeenCalled();
      expect(inProcessUpdate).toHaveBeenCalledTimes(1);
      expect(onFallback).not.toHaveBeenCalled();

      // get also stays in process whenever update is unoffered.
      await expect(
        route.get({}, makeRouteContext(), inProcessGet),
      ).resolves.toEqual(IN_PROCESS_SETTINGS);
      expect(query).not.toHaveBeenCalled();
      expect(inProcessGet).toHaveBeenCalledTimes(1);
      expect(onFallback).not.toHaveBeenCalled();
    },
  );

  it('falls back pre-send for get when the attached daemon does not advertise get', async () => {
    const { route, query, onFallback } = makeRouteHarness({
      platform: 'win32',
      offeredOps: new Set(),
    });
    const inProcessGet = jest.fn(() => Promise.resolve(IN_PROCESS_SETTINGS));
    await expect(
      route.get({}, makeRouteContext(), inProcessGet),
    ).resolves.toEqual(IN_PROCESS_SETTINGS);
    expect(query).not.toHaveBeenCalled();
    expect(inProcessGet).toHaveBeenCalledTimes(1);
    expect(onFallback).not.toHaveBeenCalled();
  });

  function saveParams(): Parameters<
    DaemonTerminalSettingsClient['instruction']
  >[1] {
    return {
      scope: {},
      expectedRevision: 3,
      disabledProfileIds: [],
      presets: [],
      _meta: { idempotencyKey: randomUUID() },
    };
  }

  describe.each(['darwin', 'linux', 'win32'] as const)('on %s', (platform) => {
    const offline = new Error('private connection failure');
    it.each([
      'latched',
      'host_unavailable',
      'connect_timeout',
      'connection_lost',
    ] as const)(
      'refuses window reads and saves during %s and recovers',
      async (reason) => {
        let latched = reason === 'latched';
        const { route, session, query, instruction, onFallback } =
          makeRouteHarness({
            platform,
            reachable: () => !latched,
            unreachableReason: (error) =>
              error === offline && reason !== 'latched' ? reason : null,
          });
        if (!latched)
          session.mockRejectedValueOnce(offline).mockRejectedValueOnce(offline);
        const local = jest.fn(() => Promise.resolve(IN_PROCESS_SETTINGS));
        const params = saveParams();
        const get = (): ReturnType<typeof route.get> =>
          route.get({}, makeRouteContext(), local);
        const update = (): ReturnType<typeof route.update> =>
          route.update(
            params,
            makeRouteContext(params._meta.idempotencyKey),
            local,
          );

        const results = await Promise.allSettled([get(), update()]);
        expect(results.map((result) => result.status)).toEqual([
          'rejected',
          'rejected',
        ]);
        for (const [index, result] of results.entries()) {
          if (result.status !== 'rejected') continue;
          const error: unknown = result.reason;
          expect(error).toBeInstanceOf(CanopyOperationError);
          expect(error).toMatchObject({
            payload: {
              kind: 'unavailable',
              retry: {
                kind: index === 0 ? 'same_request' : 'same_idempotency_key',
              },
            },
            runtimeCause: undefined,
          });
          expect(error).not.toHaveProperty('payload.code');
        }
        expect(session).toHaveBeenCalledTimes(latched ? 0 : 2);
        expect(onFallback.mock.calls).toEqual(
          latched ? [] : [[reason], [reason]],
        );
        expect(query).not.toHaveBeenCalled();
        expect(instruction).not.toHaveBeenCalled();
        expect(local).not.toHaveBeenCalled();

        latched = false;
        await expect(get()).resolves.toEqual(DAEMON_SETTINGS);
        await expect(update()).resolves.toEqual(DAEMON_SETTINGS);
        expect(instruction).toHaveBeenCalledWith(
          'core.terminal.settings.update',
          params,
          expect.objectContaining({ metadata: params._meta }),
        );
        expect(local).not.toHaveBeenCalled();
      },
    );
  });

  it('propagates unmarked acquisition failures without reporting an outage', async () => {
    const { route, session, onFallback } = makeRouteHarness();
    const failure = new Error('unexpected setup failure');
    session.mockRejectedValue(failure);
    const local = jest.fn(() => Promise.resolve(IN_PROCESS_SETTINGS));
    const params = saveParams();
    await expect(route.get({}, makeRouteContext(), local)).rejects.toBe(
      failure,
    );
    await expect(
      route.update(
        params,
        makeRouteContext(params._meta.idempotencyKey),
        local,
      ),
    ).rejects.toBe(failure);
    expect(local).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
  });

  it('keeps an unknown host in process for both operations, with no daemon contact', async () => {
    const { route, session, onFallback } = makeRouteHarness({
      platform: null,
    });
    const local = jest.fn(() => Promise.resolve(IN_PROCESS_SETTINGS));
    const params = saveParams();
    await expect(route.get({}, makeRouteContext(), local)).resolves.toEqual(
      IN_PROCESS_SETTINGS,
    );
    await expect(
      route.update(
        params,
        makeRouteContext(params._meta.idempotencyKey),
        local,
      ),
    ).resolves.toEqual(IN_PROCESS_SETTINGS);
    expect(session).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
    expect(local).toHaveBeenCalledTimes(2);
  });

  // CAN-9913 L7 S5: an outage refuses every caller typed, relay included.
  it.each(NON_WINDOW_CALLERS)(
    'refuses a %s read and save typed unavailable on an outage, with nothing in process',
    async (_label, callerOverrides) => {
      for (const latched of [true, false]) {
        const { route, session, onFallback } = makeRouteHarness({
          platform: 'linux',
          reachable: () => !latched,
          unreachableReason: () => 'host_unavailable',
        });
        session.mockRejectedValue(new Error('offline'));
        const local = jest.fn(() => Promise.resolve(IN_PROCESS_SETTINGS));
        const params = saveParams();
        await expect(
          route.get({}, makeRouteContext(undefined, callerOverrides), local),
        ).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
        await expect(
          route.update(
            params,
            makeRouteContext(params._meta.idempotencyKey, callerOverrides),
            local,
          ),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            retry: { kind: 'same_idempotency_key' },
          },
        });
        const attempts = latched ? 0 : 2;
        expect(session).toHaveBeenCalledTimes(attempts);
        expect(onFallback).toHaveBeenCalledTimes(attempts);
        expect(local).not.toHaveBeenCalled();
      }
    },
  );

  it('checks preference ownership and held changes before the latch, then transports eligible refusals through IPC', async () => {
    const access = await import('../../canopy-runtime/electron-daemon-access');
    const health = await import('../../canopy-runtime/electron-daemon-health');
    const { daemonTerminalSettings } =
      await import('../../canopy-runtime/daemon-terminal-settings-route');
    const { createCanopyDispatcher } = await import('@canopy/core-runtime');
    const {
      CORE_TERMINAL_SETTINGS_QUERIES,
      CORE_TERMINAL_SETTINGS_INSTRUCTIONS,
    } = await import('@canopy/protocol/canopy-core');
    const { toIpcRejection } = await import('../../ipc/app-error-rejection');
    const record = health.createElectronDaemonHealth({
      warn: jest.fn(),
      info: jest.fn(),
    });
    jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue(record);
    const handoff = jest
      .spyOn(access, 'isElectronW5HandoffPending')
      .mockReturnValue(false);
    const setup = jest
      .spyOn(access, 'getElectronDaemonFilesContext')
      .mockRejectedValue(new Error('private setup failure'));
    const latch = jest.spyOn(record, 'isLatched').mockReturnValue(true);
    const local = jest.fn(() => Promise.resolve(IN_PROCESS_SETTINGS));
    const handlers = daemonTerminalSettings(
      {
        queries: { 'core.terminal.settings.get': local },
        instructions: { 'core.terminal.settings.update': local },
      },
      { platform: 'linux' },
    );
    const dispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      definitions: {
        queries: CORE_TERMINAL_SETTINGS_QUERIES,
        instructions: CORE_TERMINAL_SETTINGS_INSTRUCTIONS,
        streams: {},
      },
      handlers: { ...handlers, streams: {} },
    });
    const get = (): Promise<CoreTerminalSettings> =>
      dispatcher.query('core.terminal.settings.get', {}, makeRouteContext());
    const update = (): Promise<CoreTerminalSettings> => {
      const params = saveParams();
      return dispatcher.instruction(
        'core.terminal.settings.update',
        params,
        makeRouteContext(params._meta.idempotencyKey),
      );
    };
    try {
      for (const state of ['disabled', 'handoff', 'held']) {
        record.setConsumerEnabled('preferences', state !== 'disabled');
        handoff.mockReturnValue(state === 'handoff');
        record.noteSettingsHeld(state === 'held');
        await expect(get()).resolves.toEqual(IN_PROCESS_SETTINGS);
        await expect(update()).resolves.toEqual(IN_PROCESS_SETTINGS);
      }
      expect(local).toHaveBeenCalledTimes(6);
      expect(setup).not.toHaveBeenCalled();
      expect(latch).not.toHaveBeenCalled();

      record.noteSettingsHeld(false);
      for (const latched of [true, false]) {
        latch.mockReturnValue(latched);
        for (const [call, channel, kind] of [
          [get, IPC_CHANNELS.terminalGetSettings, 'same_request'],
          [update, IPC_CHANNELS.terminalUpdateSettings, 'same_idempotency_key'],
        ] as const) {
          const error = await call().catch((cause: unknown) => cause);
          expect(error).toBeInstanceOf(CanopyOperationError);
          const rejection = toIpcRejection(channel, error);
          const decoded = decodeIpcAppError(
            formatIpcLegacyError(
              channel,
              `${rejection.name}: ${rejection.message}`,
            ),
          );
          expect(decoded?.operationFailure).toEqual({
            status: 'unavailable',
            retry: { kind },
          });
        }
        expect(setup).toHaveBeenCalledTimes(latched ? 0 : 2);
        expect(local).toHaveBeenCalledTimes(6);
      }
    } finally {
      jest.restoreAllMocks();
      record.stop();
    }
  });

  it('does not fall back after send, maps CanopyClientError to CanopyOperationError, and notes connection_lost when aborted', async () => {
    const clientError = new CanopyClientError({
      kind: 'unavailable',
      message: 'connection dropped',
      retry: { kind: 'same_idempotency_key' },
    });
    const { route, controller, onFallback } = makeRouteHarness({
      platform: 'win32',
      instructionImpl: () => {
        controller.abort();
        return Promise.reject(clientError);
      },
    });
    const inProcess = jest.fn(() => Promise.resolve(IN_PROCESS_SETTINGS));
    const key = randomUUID();
    await expect(
      route.update(
        {
          scope: {},
          expectedRevision: 0,
          disabledProfileIds: [],
          presets: [],
          _meta: { idempotencyKey: key },
        },
        makeRouteContext(key),
        inProcess,
      ),
    ).rejects.toThrow(CanopyOperationError);
    expect(inProcess).not.toHaveBeenCalled();
    expect(onFallback).toHaveBeenCalledWith('connection_lost');
  });
});

// CAN-9913 PR 7.11f (Ruling 17:00 option b, Ruling 19:10 local-window split):
// a local window's renderer terminal fails closed when the daemon is latched
// or unreachable, instead of opening in process. Remote Control senders,
// managed launches, relative directories and capacity keep their in-process
// placement.
describe('renderer terminals fail closed for local windows (CAN-9913 PR 7.11f)', () => {
  const health = {
    latched: false,
    noteFallback: jest.fn(),
    isLatched: (): boolean => health.latched,
    setConsumerEnabled: jest.fn(),
  };
  const routes: string[] = [];

  /** The production route module, on a fresh registry with a fake health record. */
  async function loadRoute(): Promise<{
    route: typeof DaemonTerminalRouteModule;
    markUnreachable: (error: unknown, reason: 'connection_lost') => unknown;
    toIpcRejection: (channel: string, thrown: unknown) => Error;
  }> {
    jest.resetModules();
    jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): typeof health => health,
    }));
    jest.doMock('../../canopy-runtime/daemon-route-telemetry', () => ({
      recordDaemonRoute: (domain: string, outcome: string): void => {
        routes.push(`${domain}:${outcome}`);
      },
    }));
    const route = await import('../daemon-terminal-route');
    const connection =
      await import('../../canopy-runtime/electron-daemon-connection');
    const rejection = await import('../../ipc/app-error-rejection');
    return {
      route,
      markUnreachable: (error, reason) =>
        connection.markUnreachable(error, reason),
      toIpcRejection: (channel, thrown) =>
        rejection.toIpcRejection(channel, thrown),
    };
  }

  const localWindow = { localWindow: true } as const;
  const shell = { projectId: 'p1', worktreeId: 'w1' } as const;

  beforeEach(() => {
    health.latched = false;
    health.noteFallback.mockReset();
    routes.length = 0;
  });

  afterEach(() => {
    jest.dontMock('../../canopy-runtime/electron-daemon-health');
    jest.dontMock('../../canopy-runtime/daemon-route-telemetry');
    jest.resetModules();
  });

  function expectRefused(error: unknown, reason: string): void {
    expect(error).toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'worker.terminal.daemonUnavailable',
        retry: { kind: 'same_request' },
        details: { reason, effects: 'none' },
      },
    });
  }

  it('refuses a local window terminal on a latched daemon instead of opening it in process', async () => {
    const { route } = await loadRoute();
    health.latched = true;
    let refusal: unknown;
    try {
      await route.selectDaemonTerminalTarget(shell, localWindow);
    } catch (error) {
      refusal = error;
    }
    expectRefused(refusal, 'latched');
    expect(routes).toEqual(['terminals:latched']);
  });

  it.each([
    ['a Remote Control sender', shell, { localWindow: false }],
    ['a caller without a route', shell, undefined],
    ['a managed command', { ...shell, managedCommand: {} }, localWindow],
    ['a relative directory', { ...shell, relativeCwd: 'pkg' }, localWindow],
  ] as const)(
    'keeps %s in process on a latched daemon',
    async (_label, request, context) => {
      const { route } = await loadRoute();
      health.latched = true;
      await expect(
        route.selectDaemonTerminalTarget(request, context),
      ).resolves.toBeNull();
      expect(routes).not.toContain('terminals:latched');
    },
  );

  it('keeps a managed Claude terminal in process on a latched daemon', async () => {
    const { route } = await loadRoute();
    health.latched = true;
    await expect(
      route.selectDaemonManagedTerminalTarget({
        ...shell,
        cwd: '/nowhere',
        managedKind: 'claude-code',
        fromRemoteBridge: false,
      }),
    ).resolves.toBeNull();
    expect(routes).toEqual(['terminals:latched']);
  });

  it('keeps capacity in process, and the latch decision on every platform', async () => {
    const { route } = await loadRoute();
    const request = { projectId: 'p1', worktreeId: 'w1' };
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      expect(route.DAEMON_TERMINAL_PLATFORMS[platform]).toBe(true);
      expect(
        route.daemonTerminalRouteExclusion({
          platform,
          context: localWindow,
          request,
          daemonLatched: false,
          daemonTerminals: route.DAEMON_TERMINAL_LIMIT,
        }),
      ).toBe('capacity');
      expect(
        route.daemonTerminalRouteExclusion({
          platform,
          context: localWindow,
          request,
          daemonLatched: true,
          daemonTerminals: 0,
        }),
      ).toBe('latched');
    }
  });

  it('refuses a local window terminal whose daemon call finds the daemon unreachable', async () => {
    const { route, markUnreachable } = await loadRoute();
    const lost = markUnreachable(new Error('ECONNREFUSED'), 'connection_lost');
    let refusal: unknown;
    try {
      route.noteDaemonTerminalFallback(lost, localWindow);
    } catch (error) {
      refusal = error;
    }
    expectRefused(refusal, 'connection_lost');
    expect(health.noteFallback).toHaveBeenCalledWith(
      'terminals',
      'connection_lost',
    );
  });

  it.each([
    ['a Remote Control sender', { localWindow: false }],
    ['a managed launch (no route)', undefined],
  ] as const)(
    'still opens %s in process when the daemon is unreachable',
    async (_label, context) => {
      const { route, markUnreachable } = await loadRoute();
      const lost = markUnreachable(
        new Error('ECONNREFUSED'),
        'connection_lost',
      );
      expect(route.noteDaemonTerminalFallback(lost, context)).toBe(true);
    },
  );

  it('shows the renderer background_service_unavailable for a refused terminal:spawn and terminal:restore, never app.unexpected', async () => {
    const { route, toIpcRejection } = await loadRoute();
    // terminal:spawn places a window's shell with worker.terminal.create and
    // terminal:restore with worker.terminal.restore; both refuse the same way.
    for (const channel of [
      IPC_CHANNELS.terminalSpawn,
      IPC_CHANNELS.terminalRestore,
    ]) {
      const rejection = toIpcRejection(
        channel,
        route.daemonTerminalUnavailable('latched'),
      );
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          channel,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
      expect(decoded?.appError).toMatchObject({
        code: 'external.background_service_unavailable',
      });
      expect(decoded?.operationFailure).toEqual({
        status: 'unavailable',
        code: 'worker.terminal.daemonUnavailable',
        retry: { kind: 'same_request' },
        effects: 'none',
      });
    }
  });
});

// CAN-9913 PR 7.11f review round 1: the refusal is wired through the terminal
// service itself (spawnTerminalForRenderer / restoreTerminalForRenderer), not
// only the route helpers. The service runs with its production route module;
// only the daemon's transport (create, recreate, restore negotiation), the
// in-process engine and the worktree records are stubbed.
describe('the terminal service refuses a local window terminal (CAN-9913 PR 7.11f)', () => {
  const health = {
    latched: false,
    noteFallback: jest.fn(),
    isLatched: (): boolean => health.latched,
    setConsumerEnabled: jest.fn(),
  };
  const routes: string[] = [];
  const terminalId = '6f9619ff-8b86-4d11-b42d-00c04fc964ff';
  const shell = {
    projectId: 'p1',
    worktreeId: 'w1',
    cols: 80,
    rows: 24,
  } as const;
  const localWindow = { localWindow: true } as const;
  const persisted = {
    session: {
      id: terminalId,
      projectId: 'p1',
      worktreeId: 'w1',
      cwd: process.cwd(),
      kind: 'shell',
    },
    signal: 'app-quit',
    revision: 1,
  };

  interface Loaded {
    service: typeof TerminalServiceModule;
    route: typeof DaemonTerminalRouteModule;
    /** What the service's route module answers, over the production one. */
    routing: Record<string, unknown>;
    /** A connection error main marked unreachable (connection_lost). */
    lost: () => Error;
    inProcess: { create: jest.Mock; restore: jest.Mock };
    store: {
      prepareDaemonRestore: jest.Mock;
      prefetchPersistedEntry: jest.Mock;
    };
  }

  async function loadService(): Promise<Loaded> {
    jest.resetModules();
    const inProcess = {
      create: jest.fn(() => ({ id: 'in-process', kind: 'shell' })),
      restore: jest.fn(() => ({ id: terminalId, kind: 'shell' })),
    };
    const store = {
      getTerminalMetadata: jest.fn(() => persisted),
      prepareDaemonRestore: jest.fn(() => Promise.resolve(true)),
      prefetchPersistedEntry: jest.fn(() =>
        Promise.resolve((): void => undefined),
      ),
      getPersistedTerminalEntry: jest.fn(() => undefined),
    };
    const routing: Record<string, unknown> = {};
    jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): typeof health => health,
    }));
    jest.doMock('../../canopy-runtime/daemon-route-telemetry', () => ({
      recordDaemonRoute: (domain: string, outcome: string): void => {
        routes.push(`${domain}:${outcome}`);
      },
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-runtime-client', () => ({
      ...jest.requireActual<object>(
        '../../canopy-runtime/electron-daemon-runtime-client',
      ),
      getDaemonDomainRoute: (): unknown => routing,
    }));
    jest.doMock('../worker-terminal', () => ({
      ...jest.requireActual<object>('../worker-terminal'),
      workerTerminal: {
        prewarmShell: (): Promise<void> => Promise.resolve(),
        create: inProcess.create,
        restore: inProcess.restore,
        get: (): undefined => undefined,
        daemonTerminals: undefined,
      },
      desktopTerminalShells: {
        profile: (): object => ({}),
        persisted: (): object => ({}),
      },
      desktopTerminalEnvironmentFor: (): object => ({}),
    }));
    jest.doMock('../persistence', () => ({
      terminalPersistenceStore: store,
    }));
    jest.doMock('../../lib/worktree-git-setup', () => ({
      waitForWorktreeGitSetup: (): Promise<string> => Promise.resolve('ready'),
    }));
    jest.doMock('../../lib/resolve-worktree', () => ({
      ...jest.requireActual<object>('../../lib/resolve-worktree'),
      resolveWorktreeCwd: (): string => process.cwd(),
    }));
    jest.doMock('../../bots/bot-entry-guard', () => ({
      guardBotEntry: (): Promise<void> => Promise.resolve(),
      isCustomBotProject: (): boolean => false,
    }));
    jest.doMock('../../lib/workspace-target-exclusion', () => ({
      withWorkspaceTargetRuntimeStartReservation: (
        _projectId: string,
        _worktreeId: string,
        start: () => unknown,
      ): unknown => start(),
    }));
    const route = await import('../daemon-terminal-route');
    const connection =
      await import('../../canopy-runtime/electron-daemon-connection');
    Object.assign(routing, route);
    const service = await import('../../services/terminal-service');
    return {
      service,
      route,
      routing,
      lost: (): Error => {
        const error = new Error('ECONNREFUSED');
        connection.markUnreachable(error, 'connection_lost');
        return error;
      },
      inProcess,
      store,
    };
  }

  /** A daemon placement whose every daemon call finds the daemon unreachable. */
  function unreachableDaemon(loaded: Loaded): {
    negotiateDaemonRestore: jest.Mock;
  } {
    const negotiateDaemonRestore = jest.fn(() =>
      Promise.resolve({ signal: null, records: true }),
    );
    Object.assign(loaded.routing, {
      selectDaemonTerminalTarget: (): Promise<unknown> =>
        Promise.resolve({
          scope: { workspaceId: 'p1', worktreeId: 'w1' },
          cwdRootId: 'root-1',
          rootPath: process.cwd(),
        }),
      getDaemonTerminals: () => ({
        create: (): Promise<never> => Promise.reject(loaded.lost()),
      }),
      negotiateDaemonRestore,
      recreateDaemonTerminal: (): Promise<never> =>
        Promise.reject(loaded.lost()),
    });
    return { negotiateDaemonRestore };
  }

  function expectRefused(error: unknown, reason: string): void {
    expect(error).toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'worker.terminal.daemonUnavailable',
        retry: { kind: 'same_request' },
        details: { reason, effects: 'none' },
      },
    });
  }

  async function refusal(run: () => Promise<unknown>): Promise<unknown> {
    try {
      await run();
    } catch (error) {
      return error;
    }
    throw new Error('expected the terminal to be refused');
  }

  beforeEach(() => {
    health.latched = false;
    health.noteFallback.mockReset();
    routes.length = 0;
  });

  afterEach(() => {
    for (const path of [
      '../../canopy-runtime/electron-daemon-health',
      '../../canopy-runtime/daemon-route-telemetry',
      '../../canopy-runtime/electron-daemon-runtime-client',
      '../worker-terminal',
      '../persistence',
      '../../lib/worktree-git-setup',
      '../../lib/resolve-worktree',
      '../../bots/bot-entry-guard',
      '../../lib/workspace-target-exclusion',
    ])
      jest.dontMock(path);
    jest.resetModules();
  });

  it('refuses a local window spawn on a latched daemon and opens nothing in process', async () => {
    const loaded = await loadService();
    health.latched = true;
    expectRefused(
      await refusal(() =>
        loaded.service.spawnTerminalForRenderer({ ...shell }, localWindow),
      ),
      'latched',
    );
    expect(loaded.inProcess.create).not.toHaveBeenCalled();
  });

  it('refuses a local window spawn whose daemon create finds the daemon unreachable', async () => {
    const loaded = await loadService();
    unreachableDaemon(loaded);
    expectRefused(
      await refusal(() =>
        loaded.service.spawnTerminalForRenderer({ ...shell }, localWindow),
      ),
      'connection_lost',
    );
    expect(loaded.inProcess.create).not.toHaveBeenCalled();
    expect(health.noteFallback).toHaveBeenCalledWith(
      'terminals',
      'connection_lost',
    );
  });

  it('refuses a local window restore on a latched daemon before negotiating or preparing it', async () => {
    const loaded = await loadService();
    const { negotiateDaemonRestore } = unreachableDaemon(loaded);
    // The production latch check, not the stubbed placement.
    loaded.routing.selectDaemonTerminalTarget =
      loaded.route.selectDaemonTerminalTarget;
    health.latched = true;
    expectRefused(
      await refusal(() =>
        loaded.service.restoreTerminalForRenderer(
          { terminalId, cols: 80, rows: 24 },
          undefined,
          localWindow,
        ),
      ),
      'latched',
    );
    expect(negotiateDaemonRestore).not.toHaveBeenCalled();
    expect(loaded.store.prepareDaemonRestore).not.toHaveBeenCalled();
    expect(loaded.store.prefetchPersistedEntry).not.toHaveBeenCalled();
    expect(loaded.inProcess.restore).not.toHaveBeenCalled();
  });

  it('refuses a local window restore whose daemon recreate finds the daemon unreachable', async () => {
    const loaded = await loadService();
    unreachableDaemon(loaded);
    expectRefused(
      await refusal(() =>
        loaded.service.restoreTerminalForRenderer(
          { terminalId, cols: 80, rows: 24 },
          undefined,
          localWindow,
        ),
      ),
      'connection_lost',
    );
    expect(loaded.inProcess.restore).not.toHaveBeenCalled();
  });

  it('still opens a Remote Control sender in process on an unreachable daemon', async () => {
    const loaded = await loadService();
    unreachableDaemon(loaded);
    await expect(
      loaded.service.spawnTerminalForRenderer(
        { ...shell },
        { localWindow: false },
      ),
    ).resolves.toMatchObject({ id: 'in-process' });
    expect(routes).toContain('terminals:caller');
  });
});

// CAN-9913 PR 7.11f review round 1: main cannot set up its daemon host (the
// outage its health records as unreachable host_unavailable). A local window's
// shell is refused; a managed Claude terminal keeps its in-process fallback.
describe('a daemon host setup failure refuses a local window terminal (CAN-9913 PR 7.11f)', () => {
  const health = {
    latched: false,
    noteFallback: jest.fn(),
    isLatched: (): boolean => health.latched,
    setConsumerEnabled: jest.fn(),
  };
  const routes: string[] = [];

  async function loadRoute(): Promise<typeof DaemonTerminalRouteModule> {
    jest.resetModules();
    jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): typeof health => health,
    }));
    jest.doMock('../../canopy-runtime/daemon-route-telemetry', () => ({
      recordDaemonRoute: (domain: string, outcome: string): void => {
        routes.push(`${domain}:${outcome}`);
      },
    }));
    jest.doMock('../../canopy-runtime/daemon-scope-resolver', () => ({
      getDaemonScopeResolver: (): Promise<never> =>
        Promise.reject(new Error('data root not prepared')),
    }));
    jest.doMock('../../lib/resolve-worktree', () => ({
      ...jest.requireActual<object>('../../lib/resolve-worktree'),
      resolveWorktreeTargetIds: (
        projectId: string,
        worktreeId: string,
      ): { projectId: string; worktreeId: string } => ({
        projectId,
        worktreeId,
      }),
      resolveWorktreeCwd: (): string => process.cwd(),
    }));
    return import('../daemon-terminal-route');
  }

  beforeEach(() => {
    health.latched = false;
    health.noteFallback.mockReset();
    routes.length = 0;
  });

  afterEach(() => {
    for (const path of [
      '../../canopy-runtime/electron-daemon-health',
      '../../canopy-runtime/daemon-route-telemetry',
      '../../canopy-runtime/daemon-scope-resolver',
      '../../lib/resolve-worktree',
    ])
      jest.dontMock(path);
    jest.resetModules();
  });

  it('refuses a local window shell as unavailable (host_unavailable)', async () => {
    const route = await loadRoute();
    await expect(
      route.selectDaemonTerminalTarget(
        { projectId: 'p1', worktreeId: 'w1' },
        { localWindow: true },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'worker.terminal.daemonUnavailable',
        retry: { kind: 'same_request' },
        details: { reason: 'host_unavailable', effects: 'none' },
      },
    });
    expect(health.noteFallback).toHaveBeenCalledWith(
      'terminals',
      'host_unavailable',
    );
    expect(routes).toEqual(['terminals:unreachable']);
  });

  it('keeps a managed Claude terminal in process', async () => {
    const route = await loadRoute();
    await expect(
      route.selectDaemonManagedTerminalTarget({
        projectId: 'p1',
        worktreeId: 'w1',
        cwd: process.cwd(),
        managedKind: 'claude-code',
        fromRemoteBridge: false,
      }),
    ).resolves.toBeNull();
    expect(health.noteFallback).not.toHaveBeenCalled();
  });
});

// CAN-9913 PR 7.11f review round 1: the renderer keeps the typed refusal. The
// rejection the renderer decodes for terminal:spawn / terminal:restore reaches
// the terminal surface's banner as external.background_service_unavailable
// (catalog copy, recorded under that code; desktop adds Restart app), never as
// a plain "Couldn't start the terminal." string recorded as app.unexpected.
describe('the terminal surface shows a refused terminal as the background service (CAN-9913 PR 7.11f)', () => {
  async function rendererRejection(channel: string): Promise<unknown> {
    jest.resetModules();
    const route = await import('../daemon-terminal-route');
    const { toIpcRejection } = await import('../../ipc/app-error-rejection');
    const { restoreIpcRejection } =
      await import('@canopy/protocol/app-errors/ipc-rejection');
    const rejection = toIpcRejection(
      channel,
      route.daemonTerminalUnavailable('latched'),
    );
    // What Electron's invoke hands the preload, which restores the carrier.
    const invoked = new Error(
      formatIpcLegacyError(channel, `${rejection.name}: ${rejection.message}`),
    );
    try {
      restoreIpcRejection(invoked);
    } catch (restored) {
      return restored;
    }
    throw new Error('expected a restored rejection');
  }

  afterEach(() => {
    jest.resetModules();
  });

  it('keeps external.background_service_unavailable for a refused spawn, restart and lazy restore', async () => {
    const { terminalFailureDisplay } =
      await import('@canopy/ui-app/terminal-core');
    for (const channel of [
      IPC_CHANNELS.terminalSpawn,
      IPC_CHANNELS.terminalRestore,
    ]) {
      const error = await rendererRejection(channel);
      // Start / Restart: never the plain fallback string.
      expect(
        terminalFailureDisplay(error, "Couldn't start the terminal."),
      ).toMatchObject({ code: 'external.background_service_unavailable' });
      // A lazy restore: shown, not dropped behind the read-only bar.
      expect(terminalFailureDisplay(error, null)).toMatchObject({
        code: 'external.background_service_unavailable',
      });
    }
    // Any other failure keeps the surface's own text, or stays unshown.
    expect(
      terminalFailureDisplay(new Error('boom'), "Couldn't start the terminal."),
    ).toBe("Couldn't start the terminal.");
    expect(terminalFailureDisplay(new Error('boom'), null)).toBeNull();
  });

  it('renders the background service copy in the banner, with Restart app on desktop', async () => {
    // Decoded first: it resets the registry, and React must be one copy.
    const rejected = await rendererRejection(IPC_CHANNELS.terminalSpawn);
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { ErrorBanner } = await import('@canopy/ui-shared/components');
    const { terminalFailureDisplay } =
      await import('@canopy/ui-app/terminal-core');
    const error = terminalFailureDisplay(
      rejected,
      "Couldn't start the terminal.",
    );
    const shared = renderToStaticMarkup(
      createElement(ErrorBanner, {
        error,
        errorSource: 'terminal-panel-surface',
        className: '',
      }),
    );
    expect(shared).toContain('stuck in the background');
    expect(shared).not.toContain('start the terminal');
    const { DesktopErrorBanner } =
      await import('../../../renderer/src/components/shared/DesktopErrorBanner');
    const desktop = renderToStaticMarkup(
      createElement(DesktopErrorBanner, {
        error,
        errorSource: 'terminal-panel-surface',
        className: '',
      }),
    );
    expect(desktop).toContain('data-testid="background-service-restart"');
  });
});

// CAN-10135: a managed Claude terminal whose create main sent on a live
// session, and whose session then lost its connection before the reply, never
// also starts in process: a stalled daemon that resumes runs the buffered
// create, which would leave two Claude CLIs on one chat. The service and its
// production daemon transport run; only the daemon connection (a fake that
// models the fence: one shared lifetime reason for every call on the session),
// the in-process engine and the worktree records are stubbed.
describe('a terminal start sent before the daemon connection was lost (CAN-10135)', () => {
  const health = {
    latched: false,
    noteFallback: jest.fn(),
    noteSettingsHeld: jest.fn(),
    isLatched: (): boolean => health.latched,
    setConsumerEnabled: jest.fn(),
  };
  const bundledClaude = '/opt/canopy/claude';
  const request = {
    projectId: 'p1',
    worktreeId: 'w1',
    cols: 80,
    rows: 24,
    cwd: process.cwd(),
    managedCommand: {
      executable: bundledClaude,
      args: [],
      title: 'Claude',
      kind: 'claude-code' as const,
      chatId: 'chat-1',
      sessionKey: 'key-1',
    },
  };

  /** The daemon after it resumed, on a new session (CAN-10139). */
  interface ResumedSession {
    /** Calls in the order the daemon read them. */
    received: string[];
    /** Resolves once the first create is ready to be refused. */
    firstCreate: Promise<void>;
    /** Refuses the create the daemon read `index`-th, as a reached daemon. */
    refuseCreate: (index: number) => void;
  }

  /** How the resumed daemon serves the dispatch-tag seal (CAN-10140). */
  interface ResumedDaemon {
    /** Serves `worker.operation.receipt.seal` and `.get`. */
    seals?: boolean;
    /** A seal first reports an applied create `running`, then `get` settles it. */
    running?: boolean;
    /** The seal fails as a lost connection would. */
    sealFails?: boolean;
    /** The daemon restarted since the lost create was sent. */
    restarted?: boolean;
  }

  /** A daemon session that stalls: calls wait until it is retired or resumes. */
  function stallingDaemon(): {
    client: object;
    current: () => object;
    received: string[];
    applied: string[];
    retire: (reason: Error) => void;
    resume: () => void;
    reconnect: (resumed?: ResumedDaemon) => ResumedSession;
  } {
    const lifetime = new AbortController();
    const received: string[] = [];
    /** The dispatch tag each received call carried, by position. */
    const tags: Array<string | undefined> = [];
    const applied: string[] = [];
    /** Tags the resumed daemon sealed: their creates never run (CAN-10140). */
    const sealed = new Set<string>();
    const pending: Array<(reason: Error) => void> = [];
    let retired: Error | undefined;
    const client = {
      signal: lifetime.signal,
      identity: { daemonEpoch: 'epoch-1' },
      manifest: {
        has: (): boolean => false,
        schemaRevisions: new Map<string, number>(),
      },
      // The fence refuses any call on a retired session before it is sent,
      // with the session's one lifetime reason.
      query: (): Promise<never> =>
        Promise.reject(
          retired ?? new Error('unexpected query on a live stall'),
        ),
      instruction: (
        operation: string,
        params?: { _meta?: { dispatchId?: string } },
      ): Promise<never> => {
        if (retired) return Promise.reject(retired);
        received.push(operation);
        tags.push(params?._meta?.dispatchId);
        return new Promise<never>((_resolve, reject) => {
          pending.push(reject);
        });
      },
    };
    let current: object = client;
    return {
      client,
      current: () => current,
      received,
      applied,
      // A new session on the resumed daemon: each create it applied from the
      // lost session runs as an unmirrored managed terminal, `late-<n>`.
      reconnect: (resumed: ResumedDaemon = {}): ResumedSession => {
        const running = applied
          .filter((operation) => operation === 'worker.terminal.create')
          .map((_operation, index) => `late-${index + 1}`);
        // The terminal each applied create started, by its tag.
        const started = new Map<string, string>();
        received.forEach((operation, index) => {
          const tag = tags[index];
          if (
            operation === 'worker.terminal.create' &&
            tag &&
            applied[index] === operation
          )
            started.set(tag, `late-${started.size + 1}`);
        });
        const resumedReceived: string[] = [];
        const firstCreate = Promise.withResolvers<void>();
        const creates: Array<(reason: Error) => void> = [];
        const receipt = (tag: string, first: boolean): object => {
          const terminalId = started.get(tag);
          if (terminalId === undefined) {
            sealed.add(tag);
            return { daemonEpoch: 'epoch-1', receipt: { state: 'absent' } };
          }
          return {
            daemonEpoch: 'epoch-1',
            receipt:
              first && resumed.running
                ? { state: 'running' }
                : {
                    state: 'settled',
                    outcome: { status: 'completed', result: { terminalId } },
                  },
          };
        };
        current = {
          signal: new AbortController().signal,
          identity: client.identity,
          manifest: {
            has: (_kind: string, name: string): boolean =>
              resumed.seals === true &&
              name === 'worker.operation.receipt.seal',
            schemaRevisions: new Map<string, number>(),
          },
          query: (
            operation: string,
            params: { dispatchId?: string },
          ): Promise<object> => {
            resumedReceived.push(operation);
            if (operation === 'worker.operation.receipt.get')
              return Promise.resolve(receipt(params.dispatchId ?? '', false));
            return Promise.resolve({
              items: running.map((terminalId) => ({
                terminalId,
                kind: 'managed',
                scope: { workspaceId: 'p1', worktreeId: 'w1' },
              })),
              nextCursor: null,
              revision: 1,
            });
          },
          instruction: (
            operation: string,
            params: {
              terminalId?: string;
              dispatchId?: string;
              expectedEpoch?: string;
            },
          ): Promise<object> => {
            if (operation === 'worker.operation.receipt.seal') {
              resumedReceived.push(`seal ${params.expectedEpoch ?? ''}`);
              if (resumed.restarted)
                return Promise.reject(
                  new CanopyClientError({
                    kind: 'failed_precondition',
                    code: 'worker.operation.receipt.epochChanged',
                    message: 'restarted',
                    retry: { kind: 'never' },
                  }),
                );
              if (resumed.sealFails)
                return Promise.reject(
                  new CanopyClientError({
                    kind: 'unavailable',
                    message: 'lost',
                    retry: { kind: 'never' },
                  }),
                );
              return Promise.resolve(receipt(params.dispatchId ?? '', true));
            }
            if (operation === 'worker.terminal.kill') {
              resumedReceived.push(`kill ${params.terminalId ?? ''}`);
              running.splice(running.indexOf(params.terminalId ?? ''), 1);
              return Promise.resolve({});
            }
            resumedReceived.push(operation);
            if (operation !== 'worker.terminal.create')
              return Promise.reject(
                new Error(`Unexpected instruction: ${operation}`),
              );
            return new Promise<never>((_resolve, reject) => {
              creates.push(reject);
              firstCreate.resolve();
            });
          },
        };
        return {
          received: resumedReceived,
          firstCreate: firstCreate.promise,
          refuseCreate: (index): void => {
            creates[index]?.(
              new CanopyClientError({
                kind: 'failed_precondition',
                message: 'refused',
                retry: { kind: 'never' },
              }),
            );
          },
        };
      },
      retire: (reason): void => {
        retired = reason;
        lifetime.abort(reason);
        for (const reject of pending.splice(0)) reject(reason);
      },
      // The daemon resumes and runs what it had already read, except a
      // create whose tag was sealed first, which the worker refuses.
      resume: (): void => {
        received.forEach((operation, index) => {
          const tag = tags[index];
          applied.push(
            operation === 'worker.terminal.create' && tag && sealed.has(tag)
              ? 'refused'
              : operation,
          );
        });
      },
    };
  }

  async function load(
    daemon: ReturnType<typeof stallingDaemon>,
    placement: { managedTarget: boolean } = { managedTarget: true },
  ): Promise<{
    service: typeof TerminalServiceModule;
    connection: typeof ElectronDaemonConnectionModule;
    toIpcRejection: (channel: string, thrown: unknown) => Error;
    inProcess: jest.Mock;
  }> {
    jest.resetModules();
    const inProcess = jest.fn(() => ({
      id: 'in-process',
      kind: 'claude-code',
    }));
    const routing: Record<string, unknown> = {};
    jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): typeof health => health,
    }));
    jest.doMock('../../canopy-runtime/daemon-route-telemetry', () => ({
      recordDaemonRoute: (): void => undefined,
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-runtime-client', () => ({
      ...jest.requireActual<object>(
        '../../canopy-runtime/electron-daemon-runtime-client',
      ),
      getDaemonDomainRoute: (): unknown => routing,
    }));
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      ...jest.requireActual<object>(
        '../../canopy-runtime/electron-daemon-access',
      ),
      getElectronDaemonFilesContext: (): Promise<object> =>
        Promise.resolve({ authorityId: 'authority-1' }),
      getElectronDaemonConnections: (): object => ({
        get: (): Promise<object> =>
          Promise.resolve({
            client: daemon.current(),
            signal: new AbortController().signal,
          }),
      }),
    }));
    jest.doMock('../worker-terminal', () => ({
      ...jest.requireActual<object>('../worker-terminal'),
      workerTerminal: {
        prewarmShell: (): Promise<void> => Promise.resolve(),
        create: inProcess,
        get: (): undefined => undefined,
        daemonTerminals: undefined,
        useDaemonTerminals: (): void => undefined,
        emit: (): void => undefined,
      },
      desktopTerminalShells: {
        profile: (): object => ({}),
        persisted: (): object => ({}),
      },
      desktopTerminalEnvironmentFor: (): object => ({}),
      desktopManagedTerminalEnvironmentFor: (): object => ({}),
    }));
    jest.doMock('../../lib/worktree-git-setup', () => ({
      waitForWorktreeGitSetup: (): Promise<string> => Promise.resolve('ready'),
    }));
    jest.doMock('../../lib/resolve-worktree', () => ({
      ...jest.requireActual<object>('../../lib/resolve-worktree'),
      resolveWorktreeCwd: (): string => process.cwd(),
    }));
    jest.doMock('../../pipelines/config-paths', () => ({
      ...jest.requireActual<object>('../../pipelines/config-paths'),
      getBundledClaudeBinaryPath: (): string => bundledClaude,
    }));
    jest.doMock('../../bots/bot-entry-guard', () => ({
      guardBotEntry: (): Promise<void> => Promise.resolve(),
      isCustomBotProject: (): boolean => false,
    }));
    jest.doMock('../../lib/workspace-target-exclusion', () => ({
      ...jest.requireActual<object>('../../lib/workspace-target-exclusion'),
      withWorkspaceTargetRuntimeStartReservation: (
        _projectId: string,
        _worktreeId: string,
        start: () => unknown,
      ): unknown => start(),
    }));
    const route = await import('../daemon-terminal-route');
    const target = {
      scope: { workspaceId: 'p1', worktreeId: 'w1' },
      cwdRootId: 'root-1',
      rootPath: process.cwd(),
    };
    Object.assign(routing, route, {
      selectDaemonTerminalTarget: (): Promise<object> =>
        Promise.resolve(target),
      selectDaemonManagedTerminalTarget: (): Promise<object | null> =>
        Promise.resolve(placement.managedTarget ? target : null),
      sweepOrphanedDaemonManagedTerminals: (): Promise<void> =>
        Promise.resolve(),
    });
    const service = await import('../../services/terminal-service');
    const connection =
      await import('../../canopy-runtime/electron-daemon-connection');
    const rejection = await import('../../ipc/app-error-rejection');
    return {
      service,
      connection,
      toIpcRejection: (channel, thrown) =>
        rejection.toIpcRejection(channel, thrown),
      inProcess,
    };
  }

  async function sent(
    daemon: ReturnType<typeof stallingDaemon>,
  ): Promise<void> {
    // Wait in real time, not a count of event-loop turns: a local window shell
    // sends its create only after a real stat of its cwd, which settles on
    // libuv's threadpool and can outlast any fixed number of turns on a loaded
    // runner (CAN-10235).
    const deadline = performance.now() + 2_000;
    while (daemon.received.length === 0 && performance.now() < deadline)
      await new Promise<void>((resolve) => setImmediate(resolve));
    expect(daemon.received).toEqual(['worker.terminal.create']);
  }

  function expectUnknownOutcome(error: unknown): void {
    expect(error).toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'worker.terminal.daemonOutcomeUnknown',
        retry: { kind: 'never' },
        details: { reason: 'connection_lost', effects: 'unknown' },
      },
    });
  }

  beforeEach(() => {
    health.latched = false;
    health.noteFallback.mockReset();
  });

  afterEach(() => {
    for (const path of [
      '../../canopy-runtime/electron-daemon-health',
      '../../canopy-runtime/daemon-route-telemetry',
      '../../canopy-runtime/electron-daemon-runtime-client',
      '../../canopy-runtime/electron-daemon-access',
      '../worker-terminal',
      '../../lib/worktree-git-setup',
      '../../lib/resolve-worktree',
      '../../pipelines/config-paths',
      '../../bots/bot-entry-guard',
      '../../lib/workspace-target-exclusion',
    ])
      jest.dontMock(path);
    jest.resetModules();
  });

  it.each([
    [
      'the stall retired its lease (connection_lost)',
      (connection: typeof ElectronDaemonConnectionModule): Error =>
        connection.markUnreachable(
          new Error("The background service didn't renew this lease."),
          'connection_lost',
        ),
    ],
    [
      'the stall retired it under a recovery hold',
      (connection: typeof ElectronDaemonConnectionModule): Error =>
        connection.electronDaemonRefusal(),
    ],
    [
      'its socket closed',
      (): Error =>
        new CanopyClientError({
          kind: 'unavailable',
          message: 'connection dropped',
          retry: { kind: 'same_idempotency_key' },
        }),
    ],
  ] as const)(
    'reports an unknown outcome and starts nothing in process when %s, so a resumed daemon leaves one Claude CLI',
    async (_label, reasonOf) => {
      const daemon = stallingDaemon();
      const loaded = await load(daemon);
      const spawning = loaded.service
        .spawnPlacedManagedTerminal({ ...request })
        .then(
          () => {
            throw new Error('expected the managed terminal to be refused');
          },
          (error: unknown) => error,
        );
      await sent(daemon);
      daemon.retire(reasonOf(loaded.connection));
      const error = await spawning;
      daemon.resume();
      expectUnknownOutcome(error);
      expect(loaded.inProcess).not.toHaveBeenCalled();
      expect(daemon.applied.length + loaded.inProcess.mock.calls.length).toBe(
        1,
      );
      expect(health.noteFallback).toHaveBeenCalledWith(
        'terminals',
        'connection_lost',
      );
      // The renderer shows the background service state, with its restart.
      const rejection = loaded.toIpcRejection(
        IPC_CHANNELS.terminalSpawn,
        error,
      );
      const decoded = decodeIpcAppError(
        formatIpcLegacyError(
          IPC_CHANNELS.terminalSpawn,
          `${rejection.name}: ${rejection.message}`,
        ),
      );
      expect(decoded?.appError).toMatchObject({
        code: 'external.background_service_unavailable',
      });
      expect(decoded?.operationFailure).toEqual({
        status: 'unavailable',
        code: 'worker.terminal.daemonOutcomeUnknown',
        retry: { kind: 'never' },
        effects: 'unknown',
      });
    },
  );

  it('still starts a create refused before it was sent in process, on the same retired session', async () => {
    const daemon = stallingDaemon();
    const loaded = await load(daemon);
    const first = loaded.service
      .spawnPlacedManagedTerminal({ ...request })
      .catch((error: unknown) => error);
    await sent(daemon);
    daemon.retire(
      loaded.connection.markUnreachable(
        new Error("The background service didn't renew this lease."),
        'connection_lost',
      ),
    );
    expectUnknownOutcome(await first);
    // Another chat's create reaches the fence after the retirement: it
    // receives the same shared reason without sending, so its pre-send
    // fallback stays. (The same chat's retry sweeps first: CAN-10139 below.)
    await expect(
      loaded.service.spawnPlacedManagedTerminal({
        ...request,
        managedCommand: { ...request.managedCommand, chatId: 'chat-2' },
      }),
    ).resolves.toMatchObject({ id: 'in-process' });
    expect(daemon.received).toEqual(['worker.terminal.create']);
    expect(loaded.inProcess).toHaveBeenCalledTimes(1);
  });

  it('refuses a local window shell sent before the connection was lost as an unknown outcome, never effects none', async () => {
    const daemon = stallingDaemon();
    const loaded = await load(daemon);
    const spawning = loaded.service
      .spawnTerminalForRenderer(
        { projectId: 'p1', worktreeId: 'w1', cols: 80, rows: 24 },
        { localWindow: true },
      )
      .catch((error: unknown) => error);
    await sent(daemon);
    daemon.retire(
      loaded.connection.markUnreachable(
        new Error("The background service didn't renew this lease."),
        'connection_lost',
      ),
    );
    expectUnknownOutcome(await spawning);
    expect(loaded.inProcess).not.toHaveBeenCalled();
  });

  // CAN-10139: a retry of the same chat in the same app session first kills
  // what the lost create left in the daemon, so one Claude CLI remains.
  async function loseFirstStart(
    daemon: ReturnType<typeof stallingDaemon>,
    loaded: Awaited<ReturnType<typeof load>>,
  ): Promise<void> {
    const first = loaded.service
      .spawnPlacedManagedTerminal({ ...request })
      .catch((error: unknown) => error);
    await sent(daemon);
    daemon.retire(
      loaded.connection.markUnreachable(
        new Error("The background service didn't renew this lease."),
        'connection_lost',
      ),
    );
    expectUnknownOutcome(await first);
  }

  async function settled(promise: Promise<unknown>): Promise<boolean> {
    let done = false;
    void promise.then(
      () => (done = true),
      () => (done = true),
    );
    for (let turn = 0; turn < 50; turn++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    return done;
  }

  function expectCleanupRefusal(error: unknown): void {
    expect(error).toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'worker.terminal.daemonOutcomeUnknown',
        retry: { kind: 'never' },
        details: { reason: 'cleanup_failed', effects: 'unknown' },
      },
    });
  }

  it('kills the Claude CLI a resumed daemon without the seal started from the lost create before the same chat retries (CAN-10139)', async () => {
    const daemon = stallingDaemon();
    const loaded = await load(daemon);
    await loseFirstStart(daemon, loaded);
    daemon.resume();
    const resumed = daemon.reconnect();
    const retry = loaded.service
      .spawnPlacedManagedTerminal({ ...request })
      .catch((error: unknown) => error);
    await settled(retry);
    expect(resumed.received).toEqual([
      'worker.terminal.list',
      'kill late-1',
      'worker.terminal.create',
    ]);
    expect(loaded.inProcess).not.toHaveBeenCalled();
    resumed.refuseCreate(0);
    await retry;
    // Cleared: the next start of the chat does not sweep again.
    const next = loaded.service
      .spawnPlacedManagedTerminal({ ...request })
      .catch((error: unknown) => error);
    await settled(next);
    expect(resumed.received.slice(3)).toEqual(['worker.terminal.create']);
    resumed.refuseCreate(1);
    await next;
  });

  // CAN-10140: the cleanup first seals the lost create's dispatch tag, so
  // the daemon refuses it even when it reads it only after the sweep's list.
  it('seals the lost create before listing, so a create the daemon reads only after the list never starts (CAN-10140)', async () => {
    const daemon = stallingDaemon();
    const loaded = await load(daemon);
    await loseFirstStart(daemon, loaded);
    // The daemon has not read the lost create yet.
    const resumed = daemon.reconnect({ seals: true });
    const retry = loaded.service
      .spawnPlacedManagedTerminal({ ...request })
      .catch((error: unknown) => error);
    await settled(retry);
    expect(resumed.received).toEqual([
      'seal epoch-1',
      'worker.terminal.list',
      'worker.terminal.create',
    ]);
    // Only now does it read the lost create, whose tag is sealed.
    daemon.resume();
    expect(daemon.applied).toEqual(['refused']);
    expect(loaded.inProcess).not.toHaveBeenCalled();
    resumed.refuseCreate(0);
    await retry;
  });

  it('waits for a lost create the daemon is still running, then kills its terminal before the retry (CAN-10140)', async () => {
    const daemon = stallingDaemon();
    const loaded = await load(daemon);
    await loseFirstStart(daemon, loaded);
    daemon.resume();
    const resumed = daemon.reconnect({ seals: true, running: true });
    const retry = loaded.service
      .spawnPlacedManagedTerminal({ ...request })
      .catch((error: unknown) => error);
    try {
      // An early refusal or local fallback must also reach the order assertion.
      await Promise.race([resumed.firstCreate, retry]);
    } finally {
      resumed.refuseCreate(0);
      await retry;
    }
    expect(resumed.received).toEqual([
      'seal epoch-1',
      'worker.operation.receipt.get',
      'kill late-1',
      'worker.terminal.list',
      'worker.terminal.create',
    ]);
    expect(loaded.inProcess).not.toHaveBeenCalled();
  });

  it('leaves a lost create to the sweep when the daemon restarted since it was sent (CAN-10140)', async () => {
    const daemon = stallingDaemon();
    const loaded = await load(daemon);
    await loseFirstStart(daemon, loaded);
    const resumed = daemon.reconnect({ seals: true, restarted: true });
    const retry = loaded.service
      .spawnPlacedManagedTerminal({ ...request })
      .catch((error: unknown) => error);
    await settled(retry);
    expect(resumed.received).toEqual([
      'seal epoch-1',
      'worker.terminal.list',
      'worker.terminal.create',
    ]);
    expect(loaded.inProcess).not.toHaveBeenCalled();
    resumed.refuseCreate(0);
    await retry;
  });

  it('refuses the retry when the seal fails, and seals again on the next retry (CAN-10140)', async () => {
    const daemon = stallingDaemon();
    const loaded = await load(daemon);
    await loseFirstStart(daemon, loaded);
    const failing = daemon.reconnect({ seals: true, sealFails: true });
    expectCleanupRefusal(
      await loaded.service
        .spawnPlacedManagedTerminal({ ...request })
        .catch((error: unknown) => error),
    );
    expect(failing.received).toEqual(['seal epoch-1']);
    const resumed = daemon.reconnect({ seals: true });
    const retry = loaded.service
      .spawnPlacedManagedTerminal({ ...request })
      .catch((error: unknown) => error);
    await settled(retry);
    expect(resumed.received).toEqual([
      'seal epoch-1',
      'worker.terminal.list',
      'worker.terminal.create',
    ]);
    expect(loaded.inProcess).not.toHaveBeenCalled();
    resumed.refuseCreate(0);
    await retry;
  });

  it.each([
    ['its target is the daemon', true],
    ['it would open in process', false],
  ] as const)(
    'refuses the same chat retry, opening nothing, when the cleanup cannot reach the daemon and %s (CAN-10139)',
    async (_label, managedTarget) => {
      const daemon = stallingDaemon();
      const placement = { managedTarget: true };
      const loaded = await load(daemon, placement);
      await loseFirstStart(daemon, loaded);
      // The daemon is still retired; the retry's placement may decline it.
      placement.managedTarget = managedTarget;
      const retry = await loaded.service
        .spawnPlacedManagedTerminal({ ...request })
        .catch((error: unknown) => error);
      expectCleanupRefusal(retry);
      expect(loaded.inProcess).not.toHaveBeenCalled();
      expect(daemon.received).toEqual(['worker.terminal.create']);
      expect(health.noteFallback).toHaveBeenLastCalledWith(
        'terminals',
        'connection_lost',
      );
    },
  );

  it("lists only once another chat's create in flight has settled, so the cleanup never sees it unmirrored (CAN-10139)", async () => {
    const daemon = stallingDaemon();
    const loaded = await load(daemon);
    await loseFirstStart(daemon, loaded);
    const resumed = daemon.reconnect();
    const other = loaded.service
      .spawnPlacedManagedTerminal({
        ...request,
        managedCommand: { ...request.managedCommand, chatId: 'chat-2' },
      })
      .catch((error: unknown) => error);
    await settled(other);
    const retry = loaded.service
      .spawnPlacedManagedTerminal({ ...request })
      .catch((error: unknown) => error);
    expect(await settled(retry)).toBe(false);
    expect(resumed.received).toEqual(['worker.terminal.create']);
    resumed.refuseCreate(0);
    await other;
    await settled(retry);
    expect(resumed.received).toEqual([
      'worker.terminal.create',
      'worker.terminal.list',
      'worker.terminal.create',
    ]);
    resumed.refuseCreate(1);
    await retry;
    expect(loaded.inProcess).not.toHaveBeenCalled();
  });
});

// CAN-9913 PR 7.11bb review fix: refused terminal settings saves must not
// leave unconfirmed edits in TerminalTab's local state where a later unrelated
// save would submit them after daemon recovery.
describe('TerminalTab keeps refused settings edits out of later saves (CAN-9913 PR 7.11bb)', () => {
  const PROFILES = [
    {
      id: 'zsh',
      label: 'Zsh',
      command: '/bin/zsh',
      args: [],
      isDefault: true,
    },
    {
      id: 'bash',
      label: 'Bash',
      command: '/bin/bash',
      args: [],
      isDefault: false,
    },
  ];

  const INITIAL_PRESET = {
    id: 'preset-dev',
    name: 'Dev server',
    terminalProfileId: 'zsh',
    command: 'pnpm dev',
    enabled: true,
  };

  interface UpdateSettingsRequest {
    expectedRevision: number;
    disabledTerminalShellProfileIds: string[];
    terminalPresets: Array<typeof INITIAL_PRESET>;
    idempotencyKey: string;
  }

  let loaded: {
    JSDOM: typeof JsdomModule.JSDOM;
    act: typeof ReactModule.act;
    createElement: typeof ReactModule.createElement;
    createRoot: typeof ReactDomClientModule.createRoot;
    TerminalTab: typeof TerminalTabModule.TerminalTab;
    preload: typeof PreloadIpcAppErrorsModule;
    canopyUnavailableError: typeof CoreRuntimeModule.canopyUnavailableError;
    toIpcRejection: typeof AppErrorRejectionModule.toIpcRejection;
  };

  beforeAll(async () => {
    jest.resetModules();
    jest.doMock(
      '../../../renderer/src/components/settings/EnvironmentsTab',
      () => ({
        useEnvironmentsSettings: (): { openEnvironment: null } => ({
          openEnvironment: null,
        }),
        EnvironmentDetailDialog: (): null => null,
        EnvironmentsDialogs: (): null => null,
        EnvironmentsRows: (): null => null,
        EnvironmentsSaveBar: (): null => null,
        EnvironmentsStorageNotice: (): null => null,
      }),
    );
    const [
      { JSDOM },
      { act, createElement },
      { createRoot },
      { TerminalTab },
      preload,
      { canopyUnavailableError },
      { toIpcRejection },
    ] = await Promise.all([
      import('jsdom'),
      import('react'),
      import('react-dom/client'),
      import('../../../renderer/src/components/settings/TerminalTab'),
      import('../../../preload/ipc-app-errors'),
      import('@canopy/core-runtime'),
      import('../../ipc/app-error-rejection'),
    ]);
    loaded = {
      JSDOM,
      act,
      createElement,
      createRoot,
      TerminalTab,
      preload,
      canopyUnavailableError,
      toIpcRejection,
    };
  }, 30_000);

  afterAll(() => {
    jest.dontMock('../../../renderer/src/components/settings/EnvironmentsTab');
    jest.resetModules();
  });

  async function mountTerminalTab(
    updateSettings: jest.Mock<Promise<unknown>, [UpdateSettingsRequest]>,
  ): Promise<{
    container: HTMLElement;
    flush: () => Promise<void>;
    click: (element: Element) => Promise<void>;
    unmount: () => void;
  }> {
    const dom = new loaded.JSDOM(
      '<!doctype html><html><body><main></main></body></html>',
      { url: 'https://localhost' },
    );
    const globals = globalThis as Record<string, unknown>;
    const keys = [
      'window',
      'document',
      'navigator',
      'HTMLElement',
      'HTMLButtonElement',
      'HTMLInputElement',
      'Node',
      'Element',
      'Event',
      'MouseEvent',
      'MutationObserver',
      'IS_REACT_ACT_ENVIRONMENT',
    ] as const;
    const saved = keys.map((key) => [key, globals[key]] as const);

    Object.assign(dom.window, {
      appErrors: {
        resolveOperationFailure: loaded.preload.resolveIpcOperationFailure,
      },
      api: {
        terminal: {
          listProfiles: jest.fn(() => Promise.resolve(PROFILES)),
          getSettings: jest.fn(() =>
            Promise.resolve({
              revision: 3,
              disabledTerminalShellProfileIds: [],
              terminalPresets: [{ ...INITIAL_PRESET }],
            }),
          ),
          updateSettings,
        },
        remoteControl: { getContext: () => ({ mode: 'local' }) },
        backgroundService: {
          onStatusChanged: () => (): void => undefined,
        },
      },
    });

    globals.window = dom.window;
    globals.document = dom.window.document;
    globals.navigator = dom.window.navigator;
    globals.HTMLElement = dom.window.HTMLElement;
    globals.HTMLButtonElement = dom.window.HTMLButtonElement;
    globals.HTMLInputElement = dom.window.HTMLInputElement;
    globals.Node = dom.window.Node;
    globals.Element = dom.window.Element;
    globals.Event = dom.window.Event;
    globals.MouseEvent = dom.window.MouseEvent;
    globals.MutationObserver = dom.window.MutationObserver;
    globals.IS_REACT_ACT_ENVIRONMENT = true;

    const cleanupGlobals = (): void => {
      for (const [key, value] of saved) {
        if (value === undefined) delete globals[key];
        else globals[key] = value;
      }
      dom.window.close();
    };

    try {
      const container = dom.window.document.querySelector('main');
      if (!container) throw new Error('expected test container');
      const root = loaded.createRoot(container);

      const flush = async (): Promise<void> => {
        await loaded.act(async () => {
          for (let i = 0; i < 10; i += 1) await Promise.resolve();
        });
      };

      loaded.act(() => {
        root.render(loaded.createElement(loaded.TerminalTab));
      });
      await flush();

      return {
        container,
        flush,
        click: async (element: Element): Promise<void> => {
          loaded.act(() => {
            element.dispatchEvent(
              new dom.window.MouseEvent('click', {
                bubbles: true,
                cancelable: true,
              }),
            );
          });
          await flush();
        },
        unmount: (): void => {
          try {
            loaded.act(() => {
              root.unmount();
            });
          } finally {
            cleanupGlobals();
          }
        },
      };
    } catch (error) {
      cleanupGlobals();
      throw error;
    }
  }

  function unavailableSaveRejection(): Error {
    const rejection = loaded.toIpcRejection(
      IPC_CHANNELS.terminalUpdateSettings,
      loaded.canopyUnavailableError(undefined, {
        kind: 'same_idempotency_key',
      }),
    );
    try {
      loaded.preload.restoreIpcAppError(
        new Error(
          formatIpcLegacyError(
            IPC_CHANNELS.terminalUpdateSettings,
            `${rejection.name}: ${rejection.message}`,
          ),
        ),
      );
    } catch (restored) {
      if (restored instanceof Error) return restored;
      throw new Error('expected restored Error');
    }
    throw new Error('expected restoreIpcAppError to throw');
  }

  it('does not leak a refused preset removal into a subsequent shell toggle save', async () => {
    const refused = unavailableSaveRejection();
    const updateSettings = jest.fn<Promise<unknown>, [UpdateSettingsRequest]>();
    updateSettings
      .mockRejectedValueOnce(refused)
      .mockImplementationOnce((req) =>
        Promise.resolve({
          ok: true,
          settings: {
            revision: req.expectedRevision + 1,
            disabledTerminalShellProfileIds:
              req.disabledTerminalShellProfileIds,
            terminalPresets: req.terminalPresets,
          },
        }),
      );

    const mounted = await mountTerminalTab(updateSettings);
    try {
      const removeButton = mounted.container.querySelector(
        'button[aria-label="Remove Dev server"]',
      );
      if (!removeButton) throw new Error('expected preset remove button');
      await mounted.click(removeButton);

      expect(updateSettings).toHaveBeenCalledTimes(1);
      expect(updateSettings.mock.calls[0]?.[0]).toMatchObject({
        expectedRevision: 3,
        disabledTerminalShellProfileIds: [],
        terminalPresets: [],
      });
      // Preset stays visible and the refusal banner renders in the presets section.
      expect(
        mounted.container.querySelector(
          '[data-testid="terminal-preset-preset-dev"]',
        ),
      ).not.toBeNull();
      expect(
        mounted.container.querySelector(
          '[data-testid="terminal-settings-presets"] [role="alert"]',
        ),
      ).not.toBeNull();

      // After recovery, toggling an unrelated shell must not carry the refused deletion.
      const bashToggle = mounted.container.querySelector(
        '[data-testid="terminal-shell-toggle-bash"]',
      );
      if (!bashToggle) throw new Error('expected bash shell toggle');
      await mounted.click(bashToggle);

      expect(updateSettings).toHaveBeenCalledTimes(2);
      expect(updateSettings.mock.calls[1]?.[0]).toMatchObject({
        expectedRevision: 3,
        disabledTerminalShellProfileIds: ['bash'],
        terminalPresets: [INITIAL_PRESET],
      });
      expect(
        mounted.container.querySelector(
          '[data-testid="terminal-preset-preset-dev"]',
        ),
      ).not.toBeNull();
      expect(bashToggle.getAttribute('aria-checked')).toBe('false');
    } finally {
      mounted.unmount();
    }
  });

  it('does not leak a refused preset toggle or shell toggle into a subsequent unrelated save', async () => {
    const refused = unavailableSaveRejection();
    const updateSettings = jest.fn<Promise<unknown>, [UpdateSettingsRequest]>();
    updateSettings
      // 1. Refused preset toggle (daemon unavailable)
      .mockRejectedValueOnce(refused)
      // 2. Subsequent shell toggle succeeds -> must keep preset enabled: true
      .mockImplementationOnce((req) =>
        Promise.resolve({
          ok: true,
          settings: {
            revision: req.expectedRevision + 1,
            disabledTerminalShellProfileIds:
              req.disabledTerminalShellProfileIds,
            terminalPresets: req.terminalPresets,
          },
        }),
      )
      // 3. Refused shell toggle (non-conflict failure)
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'validation', message: 'Invalid shell configuration' },
      })
      // 4. Subsequent preset toggle succeeds -> must keep bash disabled
      .mockImplementationOnce((req) =>
        Promise.resolve({
          ok: true,
          settings: {
            revision: req.expectedRevision + 1,
            disabledTerminalShellProfileIds:
              req.disabledTerminalShellProfileIds,
            terminalPresets: req.terminalPresets,
          },
        }),
      );

    const mounted = await mountTerminalTab(updateSettings);
    try {
      const presetToggle = mounted.container.querySelector(
        '[data-testid="terminal-preset-toggle-preset-dev"]',
      );
      const bashToggle = mounted.container.querySelector(
        '[data-testid="terminal-shell-toggle-bash"]',
      );
      if (!presetToggle || !bashToggle) {
        throw new Error('expected preset and bash toggles');
      }
      expect(presetToggle.getAttribute('aria-checked')).toBe('true');
      expect(bashToggle.getAttribute('aria-checked')).toBe('true');

      await mounted.click(presetToggle);
      expect(presetToggle.getAttribute('aria-checked')).toBe('true');

      await mounted.click(bashToggle);
      expect(updateSettings.mock.calls[1]?.[0]).toMatchObject({
        expectedRevision: 3,
        disabledTerminalShellProfileIds: ['bash'],
        terminalPresets: [{ ...INITIAL_PRESET, enabled: true }],
      });
      expect(bashToggle.getAttribute('aria-checked')).toBe('false');

      // Re-enabling bash fails with a non-conflict response -> stays disabled.
      await mounted.click(bashToggle);
      expect(bashToggle.getAttribute('aria-checked')).toBe('false');

      // Unrelated preset toggle must not carry the refused shell re-enable.
      await mounted.click(presetToggle);
      expect(updateSettings.mock.calls[3]?.[0]).toMatchObject({
        expectedRevision: 4,
        disabledTerminalShellProfileIds: ['bash'],
        terminalPresets: [{ ...INITIAL_PRESET, enabled: false }],
      });
      expect(presetToggle.getAttribute('aria-checked')).toBe('false');
      expect(bashToggle.getAttribute('aria-checked')).toBe('false');
    } finally {
      mounted.unmount();
    }
  });
});

registerDaemonEnvironmentConfigRouteGolden();
registerDaemonScriptActionsRouteGolden();
registerDaemonClaudeTerminalLaunchRouteGolden();
