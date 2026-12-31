/**
 * CAN-9912 L6: desktop daemon-access client for `core.pullRequest.splitWorkflow.*`.
 * Exercises all six operations on macOS, Linux and Windows (`win32: true`) as
 * the launching desktop's proven peer (`electron-main:pr-split-workflow`) with
 * wire `_meta.deadlineAt` propagation, caller-owned `acquisitionId` minting,
 * lost-response reconciliation and acknowledged abandonment release, and zero
 * in-process fallback when latched, unreachable or pointed at another root.
 */
import type * as Route from '../../lib/daemon-split-workflow-route';

type Platform = 'darwin' | 'linux' | 'win32';

const DATA = '/data/canopy';

interface CallOptionsSnapshot {
  readonly signal?: AbortSignal;
  readonly metadata?: { readonly deadlineAt?: string };
}

interface Call {
  readonly kind: 'query' | 'instruction';
  readonly name: string;
  readonly params: Record<string, unknown>;
  readonly options?: CallOptionsSnapshot;
}

interface HarnessOptions {
  readonly platform?: Platform;
  readonly latched?: boolean;
  readonly daemonDataRoot?: string;
  readonly unreachable?: boolean;
  readonly queryAnswer?: unknown;
  readonly onQuery?: (
    name: string,
    params: Record<string, unknown>,
    options: CallOptionsSnapshot | undefined,
  ) => Promise<unknown>;
  readonly instructionAnswers?: Readonly<Record<string, unknown>>;
  readonly onInstruction?: (
    name: string,
    params: Record<string, unknown>,
    options: CallOptionsSnapshot | undefined,
  ) => Promise<unknown>;
}

async function harness(options: HarnessOptions = {}): Promise<{
  readonly route: typeof Route;
  readonly calls: Call[];
  readonly callers: unknown[];
}> {
  const calls: Call[] = [];
  const callers: unknown[] = [];
  const client = {
    query: (
      name: string,
      params: Record<string, unknown>,
      callOptions?: CallOptionsSnapshot,
    ): Promise<unknown> => {
      calls.push({ kind: 'query', name, params, options: callOptions });
      if (options.onQuery) {
        return options.onQuery(name, params, callOptions);
      }
      return Promise.resolve(
        options.queryAnswer ?? { locked: [], activeExecutions: [] },
      );
    },
    instruction: (
      name: string,
      params: Record<string, unknown>,
      callOptions?: CallOptionsSnapshot,
    ): Promise<unknown> => {
      calls.push({ kind: 'instruction', name, params, options: callOptions });
      if (options.onInstruction) {
        return options.onInstruction(name, params, callOptions);
      }
      return Promise.resolve(
        options.instructionAnswers?.[name] ?? { ok: true },
      );
    },
  };

  let loaded: typeof Route | undefined;
  await jest.isolateModulesAsync(async () => {
    const actualPlatform: Record<string, unknown> = jest.requireActual(
      '@canopy/core-platform',
    );
    jest.doMock(
      '@canopy/core-platform',
      (): Record<string, unknown> => ({
        ...actualPlatform,
        hostPlatformOperatingSystem: (): Platform =>
          options.platform ?? 'linux',
      }),
    );
    jest.doMock(
      '../electron-daemon-access',
      (): Record<string, unknown> => ({
        getElectronDaemonFilesContext: () =>
          Promise.resolve({
            authorityId: 'authority-1',
            canonicalDataRoot: options.daemonDataRoot ?? DATA,
          }),
        getElectronDaemonConnections: () => ({
          get: (caller: unknown) => {
            callers.push(caller);
            return options.unreachable
              ? Promise.reject(new Error('core-daemon is unreachable.'))
              : Promise.resolve({ client });
          },
        }),
      }),
    );
    jest.doMock(
      '../electron-daemon-health',
      (): Record<string, unknown> => ({
        getElectronDaemonHealth: () => ({
          isLatched: () => options.latched === true,
        }),
      }),
    );
    jest.doMock(
      '../../lib/paths',
      (): Record<string, unknown> => ({
        getDataDir: (): string => DATA,
        isSameDataRoot: (a: string, b: string): Promise<boolean> =>
          Promise.resolve(a === b),
      }),
    );
    loaded = await import('../../lib/daemon-split-workflow-route');
  });
  if (!loaded) throw new Error('daemon-split-workflow-route did not load');
  return { route: loaded, calls, callers };
}

export function registerDaemonSplitWorkflowRouteSuite(): void {
  describe('github:split-* workflow & lock daemon route client (CAN-9912 L6)', () => {
    afterEach(() => {
      jest.dontMock('@canopy/core-platform');
      jest.dontMock('../electron-daemon-access');
      jest.dontMock('../electron-daemon-health');
      jest.dontMock('../../lib/paths');
    });

    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      it(`on ${platform} prepares Split PR inputs with only the trusted target IDs`, async () => {
        const refusal = {
          status: 'refused',
          code: 'no_open_pr',
          message: 'No PR',
        };
        const { route, calls, callers } = await harness({
          platform,
          instructionAnswers: {
            'core.pullRequest.splitWorkflow.planInputs': refusal,
          },
        });
        await expect(
          route.prepareSplitInputsInDaemon({
            projectId: 'p1',
            worktreeId: 'w1',
          }),
        ).resolves.toEqual(refusal);
        expect(calls).toMatchObject([
          {
            kind: 'instruction',
            name: 'core.pullRequest.splitWorkflow.planInputs',
            params: { projectId: 'p1', worktreeId: 'w1' },
          },
        ]);
        expect(callers).toMatchObject([
          { grants: ['core.pullRequest.splitWorkflow.write'] },
        ]);
      });

      it(`on ${platform} routes all six splitWorkflow operations as the proven desktop peer with wire deadlineAt and minted acquisitionId`, async () => {
        const beforeMs = Date.now();
        const { route, calls, callers } = await harness({
          platform,
          queryAnswer: {
            locked: [
              {
                workspaceId: 'p1',
                worktreeId: 'w1',
                executing: true,
                runId: 'run-1',
                acquisitionId: 'acq-start-1',
                executionAcquisitionId: 'acq-approve-1',
              },
            ],
            activeExecutions: [
              {
                workspaceId: 'p1',
                worktreeId: 'w1',
                runId: 'run-1',
                status: 'running',
                acquisitionId: 'acq-approve-1',
              },
            ],
          },
          instructionAnswers: {
            'core.pullRequest.splitWorkflow.start': {
              mode: 'plan',
              locked: true,
              phase: 'preparing',
              executing: false,
              runId: null,
              statusMessage: 'Analyzing the PR diff',
            },
            'core.pullRequest.splitWorkflow.approve': {
              runId: 'run-1',
              phase: 'running',
              executing: true,
              statusMessage: 'Preparing the split',
            },
            'core.pullRequest.splitWorkflow.cancel': {
              cancelled: true,
              runId: 'run-1',
            },
            'core.pullRequest.splitWorkflow.exit': {
              exited: true,
              releasedLock: true,
              cancelledExecution: false,
              settledExecution: true,
            },
            'core.pullRequest.splitWorkflow.discard': {
              branches: ['feature/x-split'],
              prNumbers: [43],
            },
          },
        });

        expect(route.DAEMON_SPLIT_WORKFLOW_PLATFORMS[platform]).toBe(true);
        expect(route.selectDaemonSplitWorkflow(platform)).toBe(true);

        await expect(route.readSplitLockStateFromDaemon()).resolves.toEqual({
          locked: [
            {
              workspaceId: 'p1',
              worktreeId: 'w1',
              executing: true,
              runId: 'run-1',
              acquisitionId: 'acq-start-1',
              executionAcquisitionId: 'acq-approve-1',
            },
          ],
          activeExecutions: [
            {
              workspaceId: 'p1',
              worktreeId: 'w1',
              runId: 'run-1',
              status: 'running',
              acquisitionId: 'acq-approve-1',
            },
          ],
        });
        await expect(
          route.startSplitWorkflowInDaemon({
            projectId: 'p1',
            worktreeId: 'w1',
            mode: 'plan',
          }),
        ).resolves.toMatchObject({ locked: true, mode: 'plan' });
        await expect(
          route.approveSplitWorkflowInDaemon({
            projectId: 'p1',
            worktreeId: 'w1',
            operation: 'approving a split',
          }),
        ).resolves.toMatchObject({ runId: 'run-1', executing: true });
        await expect(
          route.cancelSplitPrInDaemon({ projectId: 'p1', worktreeId: 'w1' }),
        ).resolves.toEqual({ cancelled: true, runId: 'run-1' });
        await expect(
          route.exitSplitWorkflowInDaemon({
            projectId: 'p1',
            worktreeId: 'w1',
            runId: 'run-1',
            settled: true,
          }),
        ).resolves.toEqual({
          exited: true,
          releasedLock: true,
          cancelledExecution: false,
          settledExecution: true,
        });
        await expect(
          route.discardSplitPrInDaemon({ projectId: 'p1', worktreeId: 'w1' }),
        ).resolves.toEqual({ branches: ['feature/x-split'], prNumbers: [43] });
        const afterMs = Date.now();

        const startAcqId = calls[1]?.params.acquisitionId;
        const approveAcqId = calls[2]?.params.acquisitionId;
        expect(typeof startAcqId).toBe('string');
        expect(typeof approveAcqId).toBe('string');
        expect(
          calls.map(({ kind, name, params }) => ({ kind, name, params })),
        ).toEqual([
          {
            kind: 'query',
            name: 'core.pullRequest.splitWorkflow.lockState.get',
            params: {},
          },
          {
            kind: 'instruction',
            name: 'core.pullRequest.splitWorkflow.start',
            params: {
              projectId: 'p1',
              worktreeId: 'w1',
              mode: 'plan',
              acquisitionId: startAcqId,
            },
          },
          {
            kind: 'instruction',
            name: 'core.pullRequest.splitWorkflow.approve',
            params: {
              projectId: 'p1',
              worktreeId: 'w1',
              operation: 'approving a split',
              acquisitionId: approveAcqId,
            },
          },
          {
            kind: 'instruction',
            name: 'core.pullRequest.splitWorkflow.cancel',
            params: { projectId: 'p1', worktreeId: 'w1' },
          },
          {
            kind: 'instruction',
            name: 'core.pullRequest.splitWorkflow.exit',
            params: {
              projectId: 'p1',
              worktreeId: 'w1',
              runId: 'run-1',
              settled: true,
            },
          },
          {
            kind: 'instruction',
            name: 'core.pullRequest.splitWorkflow.discard',
            params: { projectId: 'p1', worktreeId: 'w1' },
          },
        ]);

        // Every call propagates a bounded wire `_meta.deadlineAt`.
        for (const call of calls) {
          const deadlineAt = call.options?.metadata?.deadlineAt;
          expect(typeof deadlineAt).toBe('string');
          const parsed = Date.parse(deadlineAt ?? '');
          expect(Number.isFinite(parsed)).toBe(true);
          expect(parsed).toBeGreaterThanOrEqual(
            beforeMs + route.DAEMON_SPLIT_WORKFLOW_CALL_TIMEOUT_MS - 50,
          );
          expect(parsed).toBeLessThanOrEqual(
            afterMs + route.DAEMON_SPLIT_WORKFLOW_CALL_TIMEOUT_MS + 50,
          );
        }

        expect(callers[0]).toEqual({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:pr-split-workflow',
          authorityId: 'authority-1',
          interfaceKind: 'desktop',
          grants: ['core.pullRequest.splitWorkflow.read'],
        });
        expect(callers[1]).toEqual({
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:pr-split-workflow',
          authorityId: 'authority-1',
          interfaceKind: 'desktop',
          grants: ['core.pullRequest.splitWorkflow.write'],
        });
      });
    }

    it('sends acknowledged abandonment release by minted acquisitionId when start or approve loses its reply after commit', async () => {
      // Simulate a real server state where start(resume) and approve BOTH commit
      // immediately before the response is delayed past the client timeout.
      let serverLock: {
        workspaceId: string;
        worktreeId: string;
        executing: boolean;
        runId: string | null;
        acquisitionId: string | null;
        executionAcquisitionId: string | null;
      } | null = null;
      let seq = 0;
      let delayNextReply = false;

      const { route, calls } = await harness({
        onQuery: () =>
          Promise.resolve({
            locked: serverLock ? [serverLock] : [],
            activeExecutions:
              serverLock && serverLock.executing && serverLock.runId
                ? [
                    {
                      workspaceId: serverLock.workspaceId,
                      worktreeId: serverLock.worktreeId,
                      runId: serverLock.runId,
                      status: 'running',
                      acquisitionId: serverLock.executionAcquisitionId,
                    },
                  ]
                : [],
          }),
        onInstruction: (name, params, callOptions) => {
          if (name === 'core.pullRequest.splitWorkflow.start') {
            const acq = String(params.acquisitionId);
            const mode = (params.mode as string | undefined) ?? 'plan';
            const executing = mode === 'resume';
            const runId = executing ? `run-${++seq}` : null;
            serverLock = {
              workspaceId: String(params.projectId),
              worktreeId: String(params.worktreeId),
              executing,
              runId,
              acquisitionId: acq,
              executionAcquisitionId: executing ? acq : null,
            };
            const answer = {
              mode,
              locked: true,
              phase: executing ? 'running' : 'preparing',
              executing,
              runId,
              statusMessage: 'Preparing the split',
            };
            if (delayNextReply) {
              delayNextReply = false;
              return new Promise((resolve) => {
                const t = setTimeout(() => resolve(answer), 200);
                t.unref?.();
                callOptions?.signal?.addEventListener(
                  'abort',
                  () => clearTimeout(t),
                  { once: true },
                );
              });
            }
            return Promise.resolve(answer);
          }
          if (name === 'core.pullRequest.splitWorkflow.approve') {
            const acq = String(params.acquisitionId);
            const runId = `run-${++seq}`;
            if (serverLock) {
              serverLock = {
                ...serverLock,
                executing: true,
                runId,
                executionAcquisitionId: acq,
              };
            }
            const answer = {
              runId,
              phase: 'running',
              executing: true,
              statusMessage: 'Preparing the split',
            };
            if (delayNextReply) {
              delayNextReply = false;
              return new Promise((resolve) => {
                const t = setTimeout(() => resolve(answer), 200);
                t.unref?.();
                callOptions?.signal?.addEventListener(
                  'abort',
                  () => clearTimeout(t),
                  { once: true },
                );
              });
            }
            return Promise.resolve(answer);
          }
          if (name === 'core.pullRequest.splitWorkflow.exit') {
            const acq = params.acquisitionId as string | undefined;
            const settled = params.settled === true;
            if (
              settled &&
              serverLock &&
              (serverLock.acquisitionId === acq ||
                serverLock.executionAcquisitionId === acq)
            ) {
              const wasExec = serverLock.executing;
              serverLock = null;
              return Promise.resolve({
                exited: true,
                releasedLock: true,
                cancelledExecution: false,
                settledExecution: wasExec,
              });
            }
            return Promise.resolve({
              exited: true,
              releasedLock: false,
              cancelledExecution: false,
              settledExecution: false,
            });
          }
          return Promise.resolve({ ok: true });
        },
      });

      // 1. Delayed response after commit on start(mode: 'resume') with route-minted acquisitionId:
      //    route automatically sends acknowledged exit({ acquisitionId, settled: true }) freeing the lock!
      delayNextReply = true;
      const startErr = await route
        .startSplitWorkflowInDaemon(
          { projectId: 'p1', worktreeId: 'w1', mode: 'resume' },
          { timeoutMs: 40 },
        )
        .catch((error: unknown) => error);
      expect(startErr).toBeInstanceOf(route.DaemonSplitWorkflowAbandonedError);
      const startAbandoned =
        startErr as Route.DaemonSplitWorkflowAbandonedError;
      expect(startAbandoned.message).toContain(
        'did not answer the split workflow start in time',
      );
      expect(startAbandoned.releasedAcquisition).toBe(true);
      const startMintedId = startAbandoned.acquisitionId;
      expect(calls[0]?.params.acquisitionId).toBe(startMintedId);
      expect(calls[1]).toMatchObject({
        kind: 'instruction',
        name: 'core.pullRequest.splitWorkflow.exit',
        params: {
          projectId: 'p1',
          worktreeId: 'w1',
          acquisitionId: startMintedId,
          settled: true,
        },
      });
      expect(serverLock).toBeNull();

      // 2. Start(plan), then delayed response after commit on approve with route-minted acquisitionId:
      //    route automatically sends acknowledged exit({ acquisitionId, settled: true }) freeing the lock!
      await expect(
        route.startSplitWorkflowInDaemon({
          projectId: 'p1',
          worktreeId: 'w1',
          mode: 'plan',
        }),
      ).resolves.toMatchObject({ locked: true, mode: 'plan' });
      expect(serverLock).not.toBeNull();

      delayNextReply = true;
      const approveErr = await route
        .approveSplitWorkflowInDaemon(
          { projectId: 'p1', worktreeId: 'w1' },
          { timeoutMs: 40 },
        )
        .catch((error: unknown) => error);
      expect(approveErr).toBeInstanceOf(
        route.DaemonSplitWorkflowAbandonedError,
      );
      const approveAbandoned =
        approveErr as Route.DaemonSplitWorkflowAbandonedError;
      expect(approveAbandoned.message).toContain(
        'did not answer the split workflow approval in time',
      );
      expect(approveAbandoned.releasedAcquisition).toBe(true);
      const approveMintedId = approveAbandoned.acquisitionId;
      expect(calls[calls.length - 1]).toMatchObject({
        kind: 'instruction',
        name: 'core.pullRequest.splitWorkflow.exit',
        params: {
          projectId: 'p1',
          worktreeId: 'w1',
          acquisitionId: approveMintedId,
          settled: true,
        },
      });
      expect(serverLock).toBeNull();

      // 3. Caller-supplied acquisitionId on delayed approve: does NOT auto-release;
      //    caller reconciles via lockState.get (recovering runId), then releases cleanly.
      await route.startSplitWorkflowInDaemon({
        projectId: 'p1',
        worktreeId: 'w1',
        mode: 'plan',
        acquisitionId: 'caller-plan-1',
      });
      delayNextReply = true;
      const callerApproveErr = await route
        .approveSplitWorkflowInDaemon(
          {
            projectId: 'p1',
            worktreeId: 'w1',
            acquisitionId: 'caller-approve-1',
          },
          { timeoutMs: 40 },
        )
        .catch((error: unknown) => error);
      expect(callerApproveErr).toBeInstanceOf(
        route.DaemonSplitWorkflowAbandonedError,
      );
      expect(callerApproveErr).toMatchObject({
        acquisitionId: 'caller-approve-1',
        releasedAcquisition: false,
      });

      const reconciled = await route.reconcileSplitWorkflowAcquisitionInDaemon({
        projectId: 'p1',
        worktreeId: 'w1',
        acquisitionId: 'caller-approve-1',
      });
      expect(reconciled.runId).toBe('run-3');
      expect(reconciled.execution).toMatchObject({
        runId: 'run-3',
        acquisitionId: 'caller-approve-1',
      });

      await expect(
        route.releaseAbandonedSplitWorkflowAcquisitionInDaemon({
          projectId: 'p1',
          worktreeId: 'w1',
          acquisitionId: 'caller-approve-1',
        }),
      ).resolves.toEqual({
        exited: true,
        releasedLock: true,
        cancelledExecution: false,
        settledExecution: true,
      });
      expect(serverLock).toBeNull();
    });

    it('does not send abandonment exit on definite server refusal and preserves cleanupError when abandonment exit fails', async () => {
      // 1. Definite server refusal (conflict) -> zero exit calls.
      const refusal = await harness({
        onInstruction: () =>
          Promise.reject(
            Object.assign(new Error('already locked'), {
              payload: {
                kind: 'conflict',
                code: 'core.pullRequest.splitWorkflow.alreadyLocked',
              },
            }),
          ),
      });
      await expect(
        refusal.route.startSplitWorkflowInDaemon({
          projectId: 'p1',
          worktreeId: 'w1',
        }),
      ).rejects.toThrow('already locked');
      expect(refusal.calls).toHaveLength(1);

      // 2. Timeout where cleanup exit fails -> surfaces cleanupError & releasedAcquisition: false.
      const failingCleanup = await harness({
        onInstruction: (name, _params, callOptions) => {
          if (name === 'core.pullRequest.splitWorkflow.exit') {
            return Promise.reject(new Error('daemon unavailable for cleanup'));
          }
          return new Promise((_resolve, reject) => {
            callOptions?.signal?.addEventListener(
              'abort',
              () => reject(new Error('aborted')),
              { once: true },
            );
          });
        },
      });
      const err = await failingCleanup.route
        .startSplitWorkflowInDaemon(
          { projectId: 'p1', worktreeId: 'w1' },
          { timeoutMs: 30 },
        )
        .catch((error: unknown) => error);
      expect(err).toBeInstanceOf(
        failingCleanup.route.DaemonSplitWorkflowAbandonedError,
      );
      const failedCleanupErr = err as Route.DaemonSplitWorkflowAbandonedError;
      expect(failedCleanupErr.releasedAcquisition).toBe(false);
      expect(typeof failedCleanupErr.acquisitionId).toBe('string');
      expect(failedCleanupErr.cleanupError).toBeInstanceOf(Error);
    });

    it('rejects with no daemon call when the daemon is latched unhealthy', async () => {
      const { route, calls, callers } = await harness({ latched: true });
      await expect(route.readSplitLockStateFromDaemon()).rejects.toThrow(
        'not routed to core-daemon',
      );
      await expect(
        route.discardSplitPrInDaemon({ projectId: 'p1', worktreeId: 'w1' }),
      ).rejects.toThrow('not routed to core-daemon');
      expect(calls).toEqual([]);
      expect(callers).toEqual([]);
    });

    it('rejects with no fallback when the daemon is unreachable', async () => {
      const { route, calls } = await harness({ unreachable: true });
      await expect(
        route.startSplitWorkflowInDaemon({ projectId: 'p1', worktreeId: 'w1' }),
      ).rejects.toThrow('unreachable');
      expect(calls).toEqual([]);
    });

    it('refuses a daemon serving a different data root before connecting', async () => {
      const { route, calls, callers } = await harness({
        daemonDataRoot: '/other/root',
      });
      await expect(
        route.exitSplitWorkflowInDaemon({ projectId: 'p1', worktreeId: 'w1' }),
      ).rejects.toThrow('another data root');
      expect(callers).toEqual([]);
      expect(calls).toEqual([]);
    });

    it('unions daemon lock state with host-local split locks taken without daemon start and prefers daemon executing where present', async () => {
      const { route } = await harness({
        queryAnswer: {
          locked: [
            {
              workspaceId: 'p1',
              worktreeId: 'w1',
              executing: true,
              runId: 'run-1',
              acquisitionId: 'acq-1',
              executionAcquisitionId: 'acq-exec-1',
            },
            {
              workspaceId: 'p2',
              worktreeId: 'w2',
              executing: false,
              runId: null,
              acquisitionId: 'acq-2',
              executionAcquisitionId: null,
            },
          ],
          activeExecutions: [],
        },
      });

      const snapshot = await route.readSplitLockStateSnapshot({
        getLocalLocks: () => [
          // Overlap where daemon says executing=true and local says false -> daemon wins.
          { workspaceId: 'p1', worktreeId: 'w1' },
          // Overlap where daemon says executing=false and local says true -> daemon wins.
          { workspaceId: 'p2', worktreeId: 'w2' },
          // Local-only lock (e.g. temporary-workspace split / boot reconciliation).
          { workspaceId: 'p3', worktreeId: 'w3' },
          // Local-only lock with in-flight execute.
          { workspaceId: 'p4', worktreeId: 'w4' },
        ],
        hasInFlightExecute: (workspaceId, worktreeId) =>
          (workspaceId === 'p2' && worktreeId === 'w2') ||
          (workspaceId === 'p4' && worktreeId === 'w4'),
      });

      expect(snapshot).toEqual({
        locked: [
          { workspaceId: 'p1', worktreeId: 'w1', executing: true },
          { workspaceId: 'p2', worktreeId: 'w2', executing: false },
          { workspaceId: 'p3', worktreeId: 'w3', executing: false },
          { workspaceId: 'p4', worktreeId: 'w4', executing: true },
        ],
      });
    });

    it('returns the host-local split lock snapshot when the daemon read fails (latched, unreachable, or timed out)', async () => {
      const localLocks = [
        { workspaceId: 'p-temp', worktreeId: 'w-temp' },
        { workspaceId: 'p-exec', worktreeId: 'w-exec' },
      ];
      const hasInFlightExecute = (
        workspaceId: string,
        worktreeId: string,
      ): boolean => workspaceId === 'p-exec' && worktreeId === 'w-exec';
      const expected = {
        locked: [
          { workspaceId: 'p-temp', worktreeId: 'w-temp', executing: false },
          { workspaceId: 'p-exec', worktreeId: 'w-exec', executing: true },
        ],
      };

      const latched = await harness({ latched: true });
      await expect(
        latched.route.readSplitLockStateSnapshot({
          getLocalLocks: () => localLocks,
          hasInFlightExecute,
        }),
      ).resolves.toEqual(expected);

      const unreachable = await harness({ unreachable: true });
      await expect(
        unreachable.route.readSplitLockStateSnapshot({
          getLocalLocks: () => localLocks,
          hasInFlightExecute,
        }),
      ).resolves.toEqual(expected);

      const timedOut = await harness({
        onQuery: (_name, _params, callOptions) =>
          new Promise((_resolve, reject) => {
            callOptions?.signal?.addEventListener(
              'abort',
              () => reject(new Error('aborted')),
              { once: true },
            );
          }),
      });
      await expect(
        timedOut.route.readSplitLockStateSnapshot(
          {
            getLocalLocks: () => localLocks,
            hasInFlightExecute,
          },
          { timeoutMs: 30 },
        ),
      ).resolves.toEqual(expected);
    });
  });
}
