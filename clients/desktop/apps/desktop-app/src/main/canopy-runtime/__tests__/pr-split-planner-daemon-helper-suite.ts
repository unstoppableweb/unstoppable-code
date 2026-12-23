/**
 * CAN-9912 L6 row 22 (`github:split-pr-plan`): the Split PR planner's model
 * call runs on core-daemon. `pr_split_planning` is in `HELPER_DAEMON_KINDS`,
 * so each planner attempt is one plain-data `worker.agent.helper.request` on
 * main's owner connection, through the real portable helper route, on macOS,
 * Linux and Windows. Main validates the daemon-sourced plan and never launches a helper. An unreachable daemon fails the plan typed, with no fallback.
 *
 * Registered from electron-daemon-runtime-client.test.ts, whose file-level
 * mocks of `@canopy/core-platform` and `../electron-daemon-owner` this suite
 * drives.
 */
import type * as PlannerModule from '../../lib/pr-split-planner';
import type * as ProtocolCanopyCoreModule from '@canopy/protocol/canopy-core';
import type * as PlatformModule from '@canopy/core-platform';
import type * as NodeModule from 'node:module';
import { releaseMocks } from './release-isolated-mocks';

type Platform = 'darwin' | 'linux' | 'win32';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);

const PLAN = {
  finalGoal: 'Split the feature',
  concerns: [{ concern: 'rename', kind: 'refactor' }],
  children: [],
  parallelizable: '',
  landOrder: '',
  buildTestCommand: '',
  unassignedHunks: [],
} as const;

const SNAPSHOT = {
  baseRef: BASE,
  headRef: HEAD,
  files: [],
  totalAdditions: 0,
  totalDeletions: 0,
} as const;

/** Modules only this suite mocks; released after it. */
const MOCKED_MODULES = [
  'node:module',
  '../../ollama/helper-invocation',
  '../../helper-runs/helper-runs',
  '../../helper-runs/structured-helper-ports',
  '../../lib/preferences-store',
  '../../lib/helper-observed-task',
  '../../lib/main-process-logging',
  '../../lib/paths',
  '../../agents/work-owner',
  '../../lib/daemon-split-workflow-route',
  '../../bots/bot-entry-guard',
  '@canopy/desktop-shared/lib/pr-split-plan',
] as const;

export function registerPrSplitPlannerDaemonHelperSuite(): void {
  describe('Split PR planner on worker.agent.helper.request (CAN-9912 L6 row 22)', () => {
    const instruction = jest.fn<
      Promise<unknown>,
      [string, Record<string, unknown>, unknown?]
    >();
    const inMain = jest.fn<Promise<unknown>, [Record<string, unknown>]>();
    const validate = jest.fn<{ issues: unknown[] }, [unknown, unknown]>();
    const finalize = jest.fn();
    const routed = { aiCreditsRouted: false };

    async function load(): Promise<typeof PlannerModule> {
      let loaded: typeof PlannerModule | undefined;
      await jest.isolateModulesAsync(async () => {
        Object.assign(jest.requireMock<object>('../electron-daemon-owner'), {
          ensureDaemonAgentOwnerSettlement: (): Promise<void> =>
            Promise.resolve(),
          getDaemonPipelineOwnerClient: (): Promise<object> =>
            Promise.resolve({ instruction }),
        });
        // The planner loads its prompt module with Node's own require at
        // run time; jest resolves the TypeScript source instead.
        jest.doMock('node:module', () => ({
          ...jest.requireActual<typeof NodeModule>('node:module'),
          createRequire: (): ((path: string) => unknown) => () =>
            jest.requireActual<object>('../../lib/pr-split-planner-prompt'),
        }));
        jest.doMock('../../ollama/helper-invocation', () => ({
          resolveHelperInvocation: jest.fn(() =>
            Promise.resolve({ dispose: (): void => undefined, ...routed }),
          ),
        }));
        jest.doMock('../../helper-runs/helper-runs', () => ({
          runStructuredHelperThroughWorker: inMain,
          runHelperThroughWorker: jest.fn(() => {
            throw new Error('no staged helper launch in main');
          }),
        }));
        jest.doMock('../../helper-runs/structured-helper-ports', () => ({
          helperRouteInvocationOptions: (): object => ({}),
        }));
        jest.doMock('../../lib/preferences-store', () => ({
          readPreferencesFile: jest.fn(() =>
            Promise.resolve({
              splitPrPlannerModel: 'claude-opus',
              splitPrPlannerThinkingLevel: 'high',
            }),
          ),
          readLocalMemoryEnabledPreference: jest.fn(() =>
            Promise.resolve(false),
          ),
        }));
        jest.doMock('../../lib/helper-observed-task', () => ({
          startObservedHelperTask: jest.fn(),
          finalizeObservedHelperTask: finalize,
          markObservedHelperTaskAiCreditsRouted: jest.fn(),
        }));
        jest.doMock('../../lib/main-process-logging', () => ({
          logMainProcessWarn: jest.fn(),
        }));
        jest.doMock('../../lib/paths', () => ({
          getDataDir: (): string => '/data',
        }));
        jest.doMock('../../agents/work-owner', () => ({
          resolveInvocationWorkOwner: jest.fn(() =>
            Promise.resolve({ kind: 'organization', organizationId: 'org-1' }),
          ),
        }));
        jest.doMock('../../lib/daemon-split-workflow-route', () => ({
          prepareSplitInputsInDaemon: jest.fn(() =>
            Promise.resolve({
              status: 'ok',
              patch: '',
              baseSha: BASE,
              originalPr: {
                prNumber: 42,
                prUrl: 'https://github.com/o/r/pull/42',
                headBranch: 'feature/x',
                baseBranch: 'develop',
                headSha: HEAD,
              },
              prTitle: 'Big feature',
              prBody: 'Does many things',
              repoContext: {
                codeowners: null,
                prTemplate: null,
                contributing: null,
                claudeMd: null,
                buildTestHint: null,
              },
            }),
          ),
        }));
        jest.doMock('../../bots/bot-entry-guard', () => ({
          guardBotEntry: jest.fn(() => Promise.resolve()),
        }));
        jest.doMock('@canopy/desktop-shared/lib/pr-split-plan', () => ({
          ...jest.requireActual<object>(
            '@canopy/desktop-shared/lib/pr-split-plan',
          ),
          validateSplitPlan: validate,
        }));
        loaded = await import('../../lib/pr-split-planner');
      });
      // The owner functions and factories above share this scope; drop the
      // graph from it so only the caller holds it (CAN-9907).
      const planner = loaded;
      loaded = undefined;
      if (!planner) throw new Error('planner did not load');
      return planner;
    }

    function setPlatform(platform: Platform): void {
      jest
        .mocked(
          jest.requireMock<typeof PlatformModule>('@canopy/core-platform')
            .hostPlatformOperatingSystem,
        )
        .mockReturnValue(platform);
    }

    beforeEach(() => {
      instruction.mockReset();
      inMain.mockReset();
      validate.mockReset();
      validate.mockReturnValue({ issues: [] });
      finalize.mockReset();
      routed.aiCreditsRouted = false;
    });

    afterAll(() => {
      releaseMocks(MOCKED_MODULES);
      const owner = jest.requireMock<Record<string, unknown>>(
        '../electron-daemon-owner',
      );
      delete owner.ensureDaemonAgentOwnerSettlement;
      owner.getDaemonPipelineOwnerClient = jest.fn();
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'sends the planner to core-daemon as one portable request on %s and validates the plan in main',
      async (platform) => {
        setPlatform(platform);
        const planner = await load();
        instruction.mockResolvedValueOnce({
          kind: 'pr_split_planning',
          candidates: [{ wrong: true }, PLAN],
          usage: { inputTokens: 10, outputTokens: 5 },
        });
        await expect(
          planner.planPrSplit({ projectId: 'p1', worktreeId: 'w1' }),
        ).resolves.toEqual({
          plan: PLAN,
          snapshot: SNAPSHOT,
          originalPr: {
            prNumber: 42,
            prUrl: 'https://github.com/o/r/pull/42',
            baseBranch: 'develop',
            headBranch: 'feature/x',
            headSha: HEAD,
          },
        });
        expect(instruction).toHaveBeenCalledTimes(1);
        const [operation, request] = instruction.mock.calls[0] ?? [];
        expect(operation).toBe('worker.agent.helper.request');
        // The wire schema admits it: no cwd, env, repo path or route crosses.
        const { WorkerAgentHelperRequestParamsSchema } = jest.requireActual<
          typeof ProtocolCanopyCoreModule
        >('@canopy/protocol/canopy-core');
        expect(
          WorkerAgentHelperRequestParamsSchema.safeParse(request).success,
        ).toBe(true);
        expect(request).toMatchObject({
          version: 1,
          kind: 'pr_split_planning',
          label: 'Split PR Planning',
          model: 'claude-opus',
          thinkingLevel: 'high',
          workspaceId: 'p1',
          workOwner: { kind: 'organization', organizationId: 'org-1' },
          maxTurns: 4,
          localMemoryEnabled: false,
          routing: { onDeviceOnly: false },
        });
        expect(JSON.stringify(request)).not.toContain(
          '/nonexistent/canopy-split-repo',
        );
        expect(String(request?.userMessage)).toContain('Big feature');
        expect(validate).toHaveBeenCalledWith(PLAN, SNAPSHOT);
        expect(finalize).toHaveBeenCalledWith(
          expect.stringContaining('helper:pr-split-planning:'),
          'success',
          undefined,
          { inputTokens: 10, outputTokens: 5 },
        );
        expect(inMain).not.toHaveBeenCalled();
      },
    );

    it('retries once with the structural addendum when no answer is a Split Plan, then refuses typed', async () => {
      const planner = await load();
      instruction
        .mockResolvedValueOnce({
          kind: 'pr_split_planning',
          candidates: [{ pr: PLAN }],
          usage: {},
        })
        .mockResolvedValueOnce({
          kind: 'pr_split_planning',
          candidates: [],
          usage: {},
        });
      await expect(
        planner.planPrSplit({ projectId: 'p1', worktreeId: 'w1' }),
      ).rejects.toMatchObject({
        name: 'PrSplitPlanningError',
        code: 'invalid_plan',
      });
      expect(instruction).toHaveBeenCalledTimes(2);
      const [first, second] = instruction.mock.calls.map(
        ([, request]) => request,
      );
      expect(String(second?.userMessage).length).toBeGreaterThan(
        String(first?.userMessage).length,
      );
      expect(String(second?.userMessage)).toContain(String(first?.userMessage));
      expect(inMain).not.toHaveBeenCalled();
    });

    it('says why Split PR cannot plan on a daemon in daemon custody, and sends nothing (CAN-10760)', async () => {
      const planner = await load();
      const { DaemonSelfCustodyHelperError } =
        await import('../daemon-agent-custody');
      Object.assign(jest.requireMock<object>('../electron-daemon-owner'), {
        ensureDaemonAgentOwnerSettlement: (): Promise<never> =>
          Promise.reject(new DaemonSelfCustodyHelperError()),
      });
      await expect(
        planner.planPrSplit({ projectId: 'p1', worktreeId: 'w1' }),
      ).rejects.toThrow('while the background service runs on its own');
      expect(instruction).not.toHaveBeenCalled();
      expect(inMain).not.toHaveBeenCalled();
    });

    it('fails the plan typed when the daemon is unreachable, with nothing run in main', async () => {
      const planner = await load();
      instruction.mockRejectedValueOnce(new Error('socket closed'));
      await expect(
        planner.planPrSplit({ projectId: 'p1', worktreeId: 'w1' }),
      ).rejects.toMatchObject({
        payload: { code: 'worker.agent.helperUnavailable' },
      });
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(inMain).not.toHaveBeenCalled();
      expect(finalize).toHaveBeenCalledWith(
        expect.any(String),
        'failure',
        expect.any(String),
        undefined,
      );
    });

    it('leases the selected billing route for one daemon attempt', async () => {
      routed.aiCreditsRouted = true;
      const planner = await load();
      instruction.mockResolvedValueOnce({ candidates: [PLAN], usage: {} });
      await expect(
        planner.planPrSplit({ projectId: 'p1', worktreeId: 'w1' }),
      ).resolves.toMatchObject({ plan: PLAN });
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(instruction.mock.calls[0]?.[1]).toMatchObject({
        kind: 'pr_split_planning',
      });
      expect(instruction.mock.calls[0]?.[1]).toHaveProperty(
        'routing.proxyTicket',
        expect.any(String),
      );
      expect(inMain).not.toHaveBeenCalled();
    });
  });
}
