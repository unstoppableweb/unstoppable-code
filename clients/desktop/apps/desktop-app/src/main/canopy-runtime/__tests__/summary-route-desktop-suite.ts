/**
 * CAN-9910 migration golden: Electron main's summary write route
 * (`daemon-summary-route.ts`) routes `core.summary.regenerate` and
 * `worktree-summary:refresh` (`core.worktree.summary.refresh`) to core-daemon
 * on macOS, Linux, and Windows, fails closed on outages without in-process
 * fallback after send, enforces CAN-8903 `beforeAdmit` immediately before send,
 * tracks `isDaemonSummaryGenerating`, and keeps both operations excluded from
 * the renderer relay allowlist.
 */
import type * as CoreClientModule from '@canopy/core-client';
import type * as CoreErrorsModule from '@canopy/core-runtime/runtime/errors';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  CoreSummaryOperationRef,
  CoreSummaryRegenerateParams,
  WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import type * as PlatformModule from '@canopy/core-platform';
import type * as HealthModule from '../electron-daemon-health';
import type * as PipelineOwnerModule from '../../pipelines/daemon-pipeline-owner';
import type * as DaemonSummaryRouteModule from '../daemon-summary-route';
import { INTERFACE_RELAY_ALLOWLIST } from '../renderer-relay/interface-allowlist.generated';
import {
  isAdminMethod,
  relayAllows,
} from '../renderer-relay/surface-allowlist';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';

const makeContext = (caller: CanopyCallerDescriptor): CanopyHandlerContext => ({
  caller,
  signal: new AbortController().signal,
  requestId: 'req-summary-1',
  metadata: {},
});

const WINDOW_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:42',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.summary.write'],
};

const RELAY_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-renderer:main',
  clientInstanceId: 'renderer-relay:main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.summary.write'],
};

const DAEMON_OP_REF: CoreSummaryOperationRef = {
  operationId: 'op-daemon-1',
  kind: 'core.summary.regenerate',
  status: 'running',
};

const IN_PROCESS_OP_REF: CoreSummaryOperationRef = {
  operationId: 'op-local-1',
  kind: 'core.summary.regenerate',
  status: 'running',
};

export function registerSummaryRouteDesktopSuite(): void {
  describe('desktop summary write route on core-daemon (CAN-9910)', () => {
    let platform: 'darwin' | 'linux' | 'win32' = 'darwin';
    let latched = false;
    let advertisedOps = new Set<string>([
      'core.summary.regenerate',
      'core.worktree.summary.refresh',
      'core.worktree.summary.schedule',
      'core.worktree.summary.cancel',
    ]);
    let sessionController = new AbortController();
    let instructionMock: jest.Mock;
    let ensureSettlementMock: jest.Mock;
    let ownerClosedListeners: Set<() => void> = new Set();
    let capturedOwnerHandler:
      | Parameters<
          typeof PipelineOwnerModule.setDaemonPipelineOwnerScopeHandler
        >[1]
      | null = null;
    let generateSummaryMock: jest.Mock;
    let route: typeof DaemonSummaryRouteModule;
    let CanopyClientErrorCtor: typeof CoreClientModule.CanopyClientError;
    let CanopyOperationErrorCtor: typeof CoreErrorsModule.CanopyOperationError;

    beforeEach(async () => {
      platform = 'darwin';
      latched = false;
      advertisedOps = new Set([
        'core.summary.regenerate',
        'core.worktree.summary.refresh',
        'core.worktree.summary.schedule',
        'core.worktree.summary.cancel',
      ]);
      sessionController = new AbortController();
      instructionMock = jest.fn().mockResolvedValue(DAEMON_OP_REF);
      ensureSettlementMock = jest.fn().mockResolvedValue(undefined);
      ownerClosedListeners = new Set();
      capturedOwnerHandler = null;
      generateSummaryMock = jest.fn().mockResolvedValue({
        result: 'written',
        sourceRevision: 'turns:5',
      });

      jest.resetModules();
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<typeof PlatformModule>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): typeof platform => platform,
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): Pick<
          ReturnType<typeof HealthModule.getElectronDaemonHealth>,
          'isLatched' | 'setConsumerEnabled' | 'noteFallback'
        > => ({
          isLatched: () => latched,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        }),
      }));
      jest.doMock('../electron-daemon-access', () => ({
        peekElectronDaemonHost: jest.fn(() => ({
          owner: { hasSpawned: (): boolean => true },
        })),
        getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
          authorityId: 'daemon-authority-1',
        }),
        getElectronDaemonConnections: (): {
          get: jest.Mock;
        } => ({
          get: jest.fn().mockResolvedValue({
            client: {
              signal: sessionController.signal,
              manifest: {
                has: (_kind: string, op: string) => advertisedOps.has(op),
              },
              instruction: instructionMock,
            },
          }),
        }),
      }));
      jest.doMock('../../pipelines/daemon-pipeline-owner', () => ({
        ensureDaemonPipelineOwnerSettlement: ensureSettlementMock,
        onDaemonPipelineOwnerClosed: jest.fn((listener: () => void) => {
          ownerClosedListeners.add(listener);
          return (): void => {
            ownerClosedListeners.delete(listener);
          };
        }),
        setDaemonPipelineOwnerScopeHandler: jest.fn(
          (
            scope: string,
            handler: Parameters<
              typeof PipelineOwnerModule.setDaemonPipelineOwnerScopeHandler
            >[1],
          ) => {
            if (scope === 'core:summary') capturedOwnerHandler = handler;
          },
        ),
      }));
      jest.doMock('../../lib/worktree-summary-scheduler', () => ({
        generateDesktopWorktreeSummary: generateSummaryMock,
      }));

      route = await import('../daemon-summary-route');
      ({ CanopyClientError: CanopyClientErrorCtor } =
        await import('@canopy/core-client'));
      ({ CanopyOperationError: CanopyOperationErrorCtor } =
        await import('@canopy/core-runtime/runtime/errors'));
    });

    afterEach(() => {
      route?.resetDaemonSummaryRouteForTests();
      jest.dontMock('@canopy/core-platform');
      jest.dontMock('../electron-daemon-health');
      jest.dontMock('../electron-daemon-access');
      jest.dontMock('../../pipelines/daemon-pipeline-owner');
      jest.dontMock('../../lib/worktree-summary-scheduler');
    });

    it('enables win32, darwin, and linux and keeps summary writes off the renderer relay', () => {
      expect(route.DAEMON_SUMMARY_WRITE_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      for (const mode of Object.keys(INTERFACE_RELAY_ALLOWLIST) as Array<
        keyof typeof INTERFACE_RELAY_ALLOWLIST
      >) {
        expect(INTERFACE_RELAY_ALLOWLIST[mode].instruction).not.toContain(
          'core.summary.regenerate',
        );
        expect(INTERFACE_RELAY_ALLOWLIST[mode].instruction).not.toContain(
          'core.worktree.summary.refresh',
        );
      }
      expect(isAdminMethod('core.summary.regenerate')).toBe(true);
      expect(isAdminMethod('core.worktree.summary.refresh')).toBe(true);
      expect(
        relayAllows('main', 'instruction', 'core.summary.regenerate'),
      ).toBe(false);
      expect(
        relayAllows('main', 'instruction', 'core.worktree.summary.refresh'),
      ).toBe(false);
      expect(
        relayAllows('main', 'instruction', 'core.worktree.summary.schedule'),
      ).toBe(false);
      expect(
        relayAllows('main', 'instruction', 'core.worktree.summary.cancel'),
      ).toBe(false);
      expect(isAdminMethod('core.worktree.summary.schedule')).toBe(true);
      expect(isAdminMethod('core.worktree.summary.cancel')).toBe(true);
    });

    it('routes core.summary.regenerate to core-daemon on darwin, linux, and win32 with authority rewrite', async () => {
      const inProcess = jest.fn().mockResolvedValue(IN_PROCESS_OP_REF);
      const wrapped = route.withDaemonSummaryRegenerate({
        instructions: { 'core.summary.regenerate': inProcess },
      });
      const handler = wrapped.instructions?.['core.summary.regenerate'];
      if (!handler) throw new Error('missing wrapped handler');

      for (const os of ['darwin', 'linux', 'win32'] as const) {
        platform = os;
        instructionMock.mockClear();
        const params: CoreSummaryRegenerateParams = {
          scope: {
            workspaceId: 'proj-1',
            worktreeId: 'wt-1',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          },
          expectedSourceRevision: 'turns:3',
          _meta: { idempotencyKey: `key-${os}` },
        };
        const context = makeContext(WINDOW_CALLER);
        const result = await handler(params, context);
        expect(result).toEqual(DAEMON_OP_REF);
        expect(instructionMock).toHaveBeenCalledWith(
          'core.summary.regenerate',
          {
            ...params,
            scope: {
              workspaceId: 'proj-1',
              worktreeId: 'wt-1',
              authorityId: 'daemon-authority-1',
            },
          },
          { signal: context.signal },
        );
      }
      expect(inProcess).not.toHaveBeenCalled();
    });

    it('fails closed on latched daemon or mid-send disconnect without falling back in process', async () => {
      const inProcess = jest.fn().mockResolvedValue(IN_PROCESS_OP_REF);
      const wrapped = route.withDaemonSummaryRegenerate({
        instructions: { 'core.summary.regenerate': inProcess },
      });
      const handler = wrapped.instructions?.['core.summary.regenerate'];
      if (!handler) throw new Error('missing wrapped handler');
      const params: CoreSummaryRegenerateParams = {
        scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
        expectedSourceRevision: 'turns:3',
        _meta: { idempotencyKey: 'key-outage' },
      };

      // Latched -> unavailable, zero calls.
      latched = true;
      await expect(
        handler(params, makeContext(WINDOW_CALLER)),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(instructionMock).not.toHaveBeenCalled();
      expect(inProcess).not.toHaveBeenCalled();

      // Disconnect after send -> unavailable, never falls back in process.
      latched = false;
      instructionMock.mockImplementationOnce(() => {
        sessionController.abort();
        return Promise.reject(new Error('socket closed'));
      });
      await expect(
        handler(params, makeContext(WINDOW_CALLER)),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(inProcess).not.toHaveBeenCalled();

      // Typed conflict refusal propagates without fallback.
      sessionController = new AbortController();
      instructionMock.mockRejectedValueOnce(
        new CanopyClientErrorCtor({
          kind: 'conflict',
          code: 'core.summary.revisionConflict',
          message: 'stale',
          retry: { kind: 'after_refresh', resource: 'core.summary.get' },
        }),
      );
      await expect(
        handler(params, makeContext(WINDOW_CALLER)),
      ).rejects.toBeInstanceOf(CanopyOperationErrorCtor);
      expect(inProcess).not.toHaveBeenCalled();
    });

    it('falls back in process only pre-send for unadvertised ops, reserved workspaces, or non-window callers', async () => {
      const inProcess = jest.fn().mockResolvedValue(IN_PROCESS_OP_REF);
      const wrapped = route.withDaemonSummaryRegenerate({
        instructions: { 'core.summary.regenerate': inProcess },
      });
      const handler = wrapped.instructions?.['core.summary.regenerate'];
      if (!handler) throw new Error('missing wrapped handler');

      // Non-window caller (relay) stays in-process.
      await expect(
        handler(
          {
            scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
            expectedSourceRevision: 'turns:1',
            _meta: { idempotencyKey: 'relay-key' },
          },
          makeContext(RELAY_CALLER),
        ),
      ).resolves.toEqual(IN_PROCESS_OP_REF);

      // Reserved workspace stays in-process.
      await expect(
        handler(
          {
            scope: { workspaceId: 'app-advisor', worktreeId: 'home' },
            expectedSourceRevision: 'turns:1',
            _meta: { idempotencyKey: 'reserved-key' },
          },
          makeContext(WINDOW_CALLER),
        ),
      ).resolves.toEqual(IN_PROCESS_OP_REF);

      // Older daemon that does not advertise core.summary.regenerate falls back pre-send.
      advertisedOps.clear();
      await expect(
        handler(
          {
            scope: { workspaceId: 'proj-1', worktreeId: 'wt-1' },
            expectedSourceRevision: 'turns:1',
            _meta: { idempotencyKey: 'unadvertised-key' },
          },
          makeContext(WINDOW_CALLER),
        ),
      ).resolves.toEqual(IN_PROCESS_OP_REF);
      expect(instructionMock).not.toHaveBeenCalled();
      expect(inProcess).toHaveBeenCalledTimes(3);
    });

    it('routes refreshWorktreeSummaryInDaemon and enforces CAN-8903 beforeAdmit immediately before send', async () => {
      const inProcess = jest.fn().mockResolvedValue(undefined);
      let paired = true;
      const beforeAdmit = jest.fn(() => {
        if (!paired) throw new Error('pairing revoked');
      });

      // Happy path: routes to core.worktree.summary.refresh on daemon.
      await route.refreshWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        beforeAdmit,
        inProcess,
      );
      expect(instructionMock).toHaveBeenCalledTimes(1);
      const [refreshOp, refreshParams] = instructionMock.mock.calls[0] as [
        string,
        {
          workspaceId: string;
          worktreeId: string;
          authorizationCheckId?: string;
          _meta: { idempotencyKey: string };
        },
      ];
      expect(refreshOp).toBe('core.worktree.summary.refresh');
      expect(refreshParams.workspaceId).toBe('proj-1');
      expect(refreshParams.worktreeId).toBe('wt-1');
      expect(typeof refreshParams.authorizationCheckId).toBe('string');
      expect(typeof refreshParams._meta.idempotencyKey).toBe('string');
      expect(refreshParams._meta.idempotencyKey.length).toBeGreaterThan(0);
      expect(beforeAdmit).toHaveBeenCalledTimes(2);
      expect(inProcess).not.toHaveBeenCalled();

      // Pairing revoked while waiting on owner settlement -> refuses before send!
      instructionMock.mockClear();
      beforeAdmit.mockClear();
      ensureSettlementMock.mockImplementationOnce((): Promise<void> => {
        paired = false;
        return Promise.resolve();
      });
      await expect(
        route.refreshWorktreeSummaryInDaemon(
          'proj-1',
          'wt-1',
          beforeAdmit,
          inProcess,
        ),
      ).rejects.toThrow('pairing revoked');
      expect(instructionMock).not.toHaveBeenCalled();
      expect(inProcess).not.toHaveBeenCalled();

      // Uncertain post-send disconnect retains idempotency key for retry; success clears it.
      paired = true;
      instructionMock.mockClear();
      instructionMock.mockImplementationOnce(() => {
        sessionController.abort();
        return Promise.reject(new Error('socket dropped'));
      });
      await expect(
        route.refreshWorktreeSummaryInDaemon(
          'proj-1',
          'wt-1',
          undefined,
          inProcess,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      const firstKey = (
        instructionMock.mock.calls[0] as [
          string,
          { _meta: { idempotencyKey: string } },
        ]
      )[1]._meta.idempotencyKey;

      sessionController = new AbortController();
      await route.refreshWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        undefined,
        inProcess,
      );
      const retryKey = (
        instructionMock.mock.calls[1] as [
          string,
          { _meta: { idempotencyKey: string } },
        ]
      )[1]._meta.idempotencyKey;
      expect(retryKey).toBe(firstKey);

      // Next refresh after confirmed success mints a fresh key.
      await route.refreshWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        undefined,
        inProcess,
      );
      const thirdKey = (
        instructionMock.mock.calls[2] as [
          string,
          { _meta: { idempotencyKey: string } },
        ]
      )[1]._meta.idempotencyKey;
      expect(thirdKey).not.toBe(firstKey);

      // Desktop shutdown racing with owner settlement stops pre-send via isAccepting().
      let accepting = true;
      instructionMock.mockClear();
      ensureSettlementMock.mockImplementationOnce((): Promise<void> => {
        accepting = false;
        return Promise.resolve();
      });
      await expect(
        route.refreshWorktreeSummaryInDaemon(
          'proj-1',
          'wt-1',
          undefined,
          inProcess,
          () => accepting,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      expect(instructionMock).not.toHaveBeenCalled();

      // Real overlapping refreshes: two concurrent refreshes both fail with
      // unknown outcomes (code-free internal and unmarked unavailable/never).
      // Both per-request keys must be retained in FIFO order (neither lost),
      // and a concurrent succeeding refresh must never clobber an uncertain key.
      instructionMock.mockClear();
      let rejectOverlap1!: (error: unknown) => void;
      let rejectOverlap2!: (error: unknown) => void;
      let overlap1Sent!: () => void;
      let overlap2Sent!: () => void;
      const overlap1Ready = new Promise<void>((resolve) => {
        overlap1Sent = resolve;
      });
      const overlap2Ready = new Promise<void>((resolve) => {
        overlap2Sent = resolve;
      });
      instructionMock
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectOverlap1 = reject;
              overlap1Sent();
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectOverlap2 = reject;
              overlap2Sent();
            }),
        );
      const overlapCall1 = route.refreshWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        undefined,
        inProcess,
      );
      await overlap1Ready;
      const overlapCall2 = route.refreshWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        undefined,
        inProcess,
      );
      await overlap2Ready;
      const overlapKey1 = (
        instructionMock.mock.calls[0] as [
          string,
          { _meta: { idempotencyKey: string } },
        ]
      )[1]._meta.idempotencyKey;
      const overlapKey2 = (
        instructionMock.mock.calls[1] as [
          string,
          { _meta: { idempotencyKey: string } },
        ]
      )[1]._meta.idempotencyKey;
      expect(overlapKey2).not.toBe(overlapKey1);

      // Both fail with unknown outcome while overlapping.
      rejectOverlap1(
        new CanopyClientErrorCtor({
          kind: 'internal',
          message: 'unexpected failure after send',
          retry: { kind: 'never' },
        }),
      );
      rejectOverlap2(
        new CanopyClientErrorCtor({
          kind: 'unavailable',
          message: 'daemon closing',
          retry: { kind: 'never' },
        }),
      );
      await expect(overlapCall1).rejects.toMatchObject({
        payload: { kind: 'internal' },
      });
      await expect(overlapCall2).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });

      // Next two retries replay overlapKey1 then overlapKey2; third mints fresh.
      await route.refreshWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        undefined,
        inProcess,
      );
      await route.refreshWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        undefined,
        inProcess,
      );
      await route.refreshWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        undefined,
        inProcess,
      );
      const replay1 = (
        instructionMock.mock.calls[2] as [
          string,
          { _meta: { idempotencyKey: string } },
        ]
      )[1]._meta.idempotencyKey;
      const replay2 = (
        instructionMock.mock.calls[3] as [
          string,
          { _meta: { idempotencyKey: string } },
        ]
      )[1]._meta.idempotencyKey;
      const freshAfterOverlap = (
        instructionMock.mock.calls[4] as [
          string,
          { _meta: { idempotencyKey: string } },
        ]
      )[1]._meta.idempotencyKey;
      expect(replay1).toBe(overlapKey1);
      expect(replay2).toBe(overlapKey2);
      expect(freshAfterOverlap).not.toBe(overlapKey1);
      expect(freshAfterOverlap).not.toBe(overlapKey2);

      // Overlapping mixed outcome: refresh A fails unknown while refresh B
      // succeeds concurrently -> refresh B must not erase refresh A's key.
      instructionMock.mockClear();
      let rejectMixedA!: (error: unknown) => void;
      let resolveMixedB!: (value: unknown) => void;
      let mixedASent!: () => void;
      let mixedBSent!: () => void;
      const mixedAReady = new Promise<void>((resolve) => {
        mixedASent = resolve;
      });
      const mixedBReady = new Promise<void>((resolve) => {
        mixedBSent = resolve;
      });
      instructionMock
        .mockImplementationOnce(
          () =>
            new Promise((_resolve, reject) => {
              rejectMixedA = reject;
              mixedASent();
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveMixedB = resolve;
              mixedBSent();
            }),
        );
      const mixedCallA = route.refreshWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        undefined,
        inProcess,
      );
      await mixedAReady;
      const mixedCallB = route.refreshWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        undefined,
        inProcess,
      );
      await mixedBReady;
      const mixedKeyA = (
        instructionMock.mock.calls[0] as [
          string,
          { _meta: { idempotencyKey: string } },
        ]
      )[1]._meta.idempotencyKey;

      rejectMixedA(
        new CanopyClientErrorCtor({
          kind: 'internal',
          message: 'mixed unknown outcome',
          retry: { kind: 'never' },
        }),
      );
      resolveMixedB(DAEMON_OP_REF);
      await expect(mixedCallA).rejects.toMatchObject({
        payload: { kind: 'internal' },
      });
      await expect(mixedCallB).resolves.toBeUndefined();

      await route.refreshWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        undefined,
        inProcess,
      );
      const mixedReplayKey = (
        instructionMock.mock.calls[2] as [
          string,
          { _meta: { idempotencyKey: string } },
        ]
      )[1]._meta.idempotencyKey;
      expect(mixedReplayKey).toBe(mixedKeyA);
    });

    it('routes scheduleWorktreeSummaryInDaemon and cancelWorktreeSummaryInDaemon and checks owner.summary.checkAdmission', async () => {
      const inProcess = jest.fn().mockResolvedValue(undefined);
      instructionMock.mockResolvedValue({ scheduled: true });
      await route.scheduleWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        'ledger',
        inProcess,
        () => true,
      );
      expect(instructionMock).toHaveBeenCalledWith(
        'core.worktree.summary.schedule',
        { workspaceId: 'proj-1', worktreeId: 'wt-1', cadence: 'ledger' },
      );
      expect(inProcess).not.toHaveBeenCalled();

      // Cleanup cancel sends core.worktree.summary.cancel.
      instructionMock.mockClear();
      instructionMock.mockResolvedValue({ cancelled: true });
      await route.cancelWorktreeSummaryInDaemon('proj-1', 'wt-1');
      expect(instructionMock).toHaveBeenCalledWith(
        'core.worktree.summary.cancel',
        { workspaceId: 'proj-1', worktreeId: 'wt-1' },
      );

      // owner.summary.checkAdmission reflects live pairing guard and cleans up after call.
      route.registerDaemonSummaryOwnerHandler();
      if (!capturedOwnerHandler)
        throw new Error('owner handler not registered');
      let paired = true;
      let capturedCheckId = '';
      instructionMock.mockImplementationOnce(
        async (_op: string, params: { authorizationCheckId?: string }) => {
          capturedCheckId = params.authorizationCheckId ?? '';
          const checkEnv: WorkerPipelineHostRequest = {
            requestId: 'chk-1',
            executionId: 'core:summary',
            jobId: '_summary',
            stepId: '_summary_admit',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(Date.now() + 15_000).toISOString(),
            request: {
              action: 'owner.summary.checkAdmission',
              authorizationCheckId: capturedCheckId,
            },
          };
          const ok = await capturedOwnerHandler?.(
            checkEnv,
            new AbortController().signal,
          );
          expect(ok).toEqual({
            result: {
              status: 'owner',
              value: { kind: 'summary.checkAdmission', authorized: true },
            },
          });
          paired = false;
          const revoked = await capturedOwnerHandler?.(
            checkEnv,
            new AbortController().signal,
          );
          expect(revoked).toEqual({
            result: {
              status: 'owner',
              value: { kind: 'summary.checkAdmission', authorized: false },
            },
          });
          return DAEMON_OP_REF;
        },
      );
      await route.refreshWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        () => {
          if (!paired) throw new Error('revoked');
        },
        inProcess,
      );
      // After refresh finishes, checkId is deregistered.
      const stale = await capturedOwnerHandler(
        {
          requestId: 'chk-2',
          executionId: 'core:summary',
          jobId: '_summary',
          stepId: '_summary_admit',
          childExecutionId: null,
          attempt: 0,
          iteration: 0,
          owner: null,
          deadlineAt: new Date(Date.now() + 15_000).toISOString(),
          request: {
            action: 'owner.summary.checkAdmission',
            authorizationCheckId: capturedCheckId,
          },
        },
        new AbortController().signal,
      );
      expect(stale).toEqual({
        result: {
          status: 'owner',
          value: { kind: 'summary.checkAdmission', authorized: false },
        },
      });
    });

    it('tracks isDaemonSummaryGenerating during owner.summary.generate, rejects invalid scopes, and redacts errors', async () => {
      route.registerDaemonSummaryOwnerHandler();
      if (!capturedOwnerHandler)
        throw new Error('owner handler not registered');

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      generateSummaryMock.mockImplementationOnce(async () => {
        await gate;
        return { result: 'written', sourceRevision: 'turns:9' };
      });

      const makeEnvelope = (
        workspaceId: string,
        worktreeId: string,
      ): WorkerPipelineHostRequest => ({
        requestId: 'req-1',
        executionId: 'core:summary',
        jobId: '_summary',
        stepId: '_summary',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        request: {
          action: 'owner.summary.generate',
          workspaceId,
          worktreeId,
          mode: 'full',
        },
      });

      const running = capturedOwnerHandler(
        makeEnvelope('proj-1', 'wt-1'),
        new AbortController().signal,
      );
      await Promise.resolve();
      expect(route.isDaemonSummaryGenerating('proj-1', 'wt-1')).toBe(true);
      release();
      const answer = await running;
      expect(route.isDaemonSummaryGenerating('proj-1', 'wt-1')).toBe(false);
      expect(answer).toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'summary.generate',
            result: 'written',
            sourceRevision: 'turns:9',
          },
        },
      });

      // Invalid/reserved scope rejected without invoking generator.
      generateSummaryMock.mockClear();
      const rejected = await capturedOwnerHandler(
        makeEnvelope('app-advisor', 'home'),
        new AbortController().signal,
      );
      expect(rejected.result.status).toBe('failure');
      expect(generateSummaryMock).not.toHaveBeenCalled();

      // Pre-aborted signal returns cancelled without invoking generator.
      const aborted = new AbortController();
      aborted.abort();
      const cancelled = await capturedOwnerHandler(
        makeEnvelope('proj-1', 'wt-1'),
        aborted.signal,
      );
      expect(cancelled).toEqual({
        result: {
          status: 'owner',
          value: { kind: 'summary.generate', result: 'cancelled' },
        },
      });
      expect(generateSummaryMock).not.toHaveBeenCalled();

      // Thrown error is redacted.
      generateSummaryMock.mockRejectedValueOnce(
        new Error('ENOENT: /Users/secret/path'),
      );
      const failed = await capturedOwnerHandler(
        makeEnvelope('proj-1', 'wt-1'),
        new AbortController().signal,
      );
      expect(failed.result.status).toBe('failure');
      if (failed.result.status === 'failure') {
        expect(failed.result.message).toBe('Summary generation failed.');
        expect(failed.result.message).not.toContain('/Users/secret');
      }

      // Expired deadlineAt returns cancelled immediately without invoking generator.
      generateSummaryMock.mockClear();
      const expired = await capturedOwnerHandler(
        {
          ...makeEnvelope('proj-1', 'wt-1'),
          deadlineAt: new Date(Date.now() - 1_000).toISOString(),
        },
        new AbortController().signal,
      );
      expect(expired).toEqual({
        result: {
          status: 'owner',
          value: { kind: 'summary.generate', result: 'cancelled' },
        },
      });
      expect(generateSummaryMock).not.toHaveBeenCalled();

      // Owner stream disconnect aborts the helper signal even without a broker withdrawal.
      let helperSignal: AbortSignal | undefined;
      let helperStartedResolve!: () => void;
      const helperStarted = new Promise<void>((resolve) => {
        helperStartedResolve = resolve;
      });
      let finishHelper!: () => void;
      generateSummaryMock.mockImplementationOnce(
        async (
          _p: string,
          _w: string,
          _m: string,
          sig: AbortSignal,
        ): Promise<{ result: 'cancelled' }> => {
          helperSignal = sig;
          helperStartedResolve();
          await new Promise<void>((resolve) => {
            finishHelper = resolve;
          });
          return { result: 'cancelled' };
        },
      );
      const inflight = capturedOwnerHandler(
        makeEnvelope('proj-1', 'wt-1'),
        new AbortController().signal,
      );
      await helperStarted;
      expect(helperSignal?.aborted).toBe(false);
      for (const listener of ownerClosedListeners) listener();
      expect(helperSignal?.aborted).toBe(true);
      finishHelper();
      await inflight;

      // Cleanup fence drops concurrent scheduleWorktreeSummaryInDaemon pre-send, and
      // cancelWorktreeSummaryInDaemon awaits active owner.summary.generate unwind before resolving.
      let cleanupHelperStartedResolve!: () => void;
      const cleanupHelperStarted = new Promise<void>((resolve) => {
        cleanupHelperStartedResolve = resolve;
      });
      let finishCleanupHelper!: () => void;
      generateSummaryMock.mockImplementationOnce(
        async (): Promise<{ result: 'cancelled' }> => {
          cleanupHelperStartedResolve();
          await new Promise<void>((resolve) => {
            finishCleanupHelper = resolve;
          });
          return { result: 'cancelled' };
        },
      );
      const activeGen = capturedOwnerHandler(
        makeEnvelope('proj-1', 'wt-1'),
        new AbortController().signal,
      );
      await cleanupHelperStarted;

      const releaseFence = route.fenceWorktreeSummaryScope('proj-1', 'wt-1');
      instructionMock.mockClear();
      const inProcessSchedule = jest.fn().mockResolvedValue(undefined);
      await route.scheduleWorktreeSummaryInDaemon(
        'proj-1',
        'wt-1',
        'ledger',
        inProcessSchedule,
        () => true,
      );
      expect(instructionMock).not.toHaveBeenCalled();
      expect(inProcessSchedule).not.toHaveBeenCalled();

      let cancelSettled = false;
      instructionMock.mockResolvedValueOnce({ cancelled: true });
      const cancelPromise = route
        .cancelWorktreeSummaryInDaemon('proj-1', 'wt-1')
        .then(() => {
          cancelSettled = true;
        });
      await new Promise((r) => setTimeout(r, 20));
      expect(cancelSettled).toBe(false);
      finishCleanupHelper();
      await activeGen;
      await cancelPromise;
      expect(cancelSettled).toBe(true);
      releaseFence();
    });

    it('drops a queued background-helper summary immediately on cleanup cancel without waiting for a long task ahead of it', async () => {
      const { BackgroundHelperQueue } =
        await import('@canopy/desktop-shared/lib/background-helper-queue');
      const { BACKGROUND_HELPER_PRIORITIES } =
        await import('@canopy/core-runtime/node/agent/helpers');

      route.registerDaemonSummaryOwnerHandler();
      if (!capturedOwnerHandler)
        throw new Error('owner handler not registered');

      const queue = new BackgroundHelperQueue({
        initialMs: 0,
        interTaskMs: 0,
      });

      // Start a long-running unrelated background helper ahead in the serial queue.
      let blockerStartedResolve!: () => void;
      const blockerStarted = new Promise<void>((resolve) => {
        blockerStartedResolve = resolve;
      });
      let releaseBlocker!: () => void;
      let blockerFinished = false;
      const blockerPromise = queue.enqueue({
        priority: BACKGROUND_HELPER_PRIORITIES.worktreeSummary,
        task: async (): Promise<string> => {
          blockerStartedResolve();
          await new Promise<void>((resolve) => {
            releaseBlocker = resolve;
          });
          blockerFinished = true;
          return 'blocker-done';
        },
      });
      await blockerStarted;

      // Enqueue the worktree summary behind the long blocker task, mirroring
      // generateDesktopWorktreeSummary's BackgroundHelperQueue call.
      let summaryQueuedResolve!: () => void;
      const summaryQueued = new Promise<void>((resolve) => {
        summaryQueuedResolve = resolve;
      });
      let summaryTaskRan = false;
      generateSummaryMock.mockImplementationOnce(
        async (
          _p: string,
          _w: string,
          _m: string,
          sig: AbortSignal,
        ): Promise<{
          result: 'cancelled' | 'written';
          sourceRevision?: string;
        }> => {
          const queued = queue.enqueue({
            priority: BACKGROUND_HELPER_PRIORITIES.worktreeSummary,
            signal: sig,
            task: (): Promise<{
              result: 'written';
              sourceRevision: string;
            }> => {
              summaryTaskRan = true;
              return Promise.resolve({
                result: 'written',
                sourceRevision: 'turns:12',
              });
            },
          });
          summaryQueuedResolve();
          try {
            return await queued;
          } catch {
            if (sig.aborted) return { result: 'cancelled' };
            throw new Error('unexpected queue error');
          }
        },
      );

      const ownerGenPromise = capturedOwnerHandler(
        {
          requestId: 'req-queued-1',
          executionId: 'core:summary',
          jobId: '_summary',
          stepId: '_summary',
          childExecutionId: null,
          attempt: 0,
          iteration: 0,
          owner: null,
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          request: {
            action: 'owner.summary.generate',
            workspaceId: 'proj-q',
            worktreeId: 'wt-q',
            mode: 'full',
          },
        },
        new AbortController().signal,
      );
      await summaryQueued;

      // Worktree deletion cancels the summary while blocker is STILL running:
      // cleanup must return promptly without waiting for blockerPromise!
      instructionMock.mockResolvedValueOnce({ cancelled: true });
      const cancelResult = await Promise.race([
        route
          .cancelWorktreeSummaryInDaemon('proj-q', 'wt-q')
          .then(() => 'cancelled-promptly'),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve('timed-out'), 500),
        ),
      ]);
      expect(cancelResult).toBe('cancelled-promptly');
      expect(blockerFinished).toBe(false);
      expect(summaryTaskRan).toBe(false);

      const ownerAnswer = await ownerGenPromise;
      expect(ownerAnswer).toEqual({
        result: {
          status: 'owner',
          value: { kind: 'summary.generate', result: 'cancelled' },
        },
      });

      // Releasing the blocker afterwards leaves the queue healthy for later tasks.
      releaseBlocker();
      expect(await blockerPromise).toBe('blocker-done');
      const followUp = await queue.enqueue({
        priority: BACKGROUND_HELPER_PRIORITIES.worktreeSummary,
        task: () => Promise.resolve('follow-up-ok'),
      });
      expect(followUp).toBe('follow-up-ok');
      expect(summaryTaskRan).toBe(false);
      queue.shutdown();
    });
  });
}
