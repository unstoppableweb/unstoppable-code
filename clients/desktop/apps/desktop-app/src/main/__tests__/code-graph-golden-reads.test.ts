/**
 * Code-graph build and read goldens (CAN-5064), bound to today's in-process
 * build and read workers (`executeCodeGraphBuild`, `executeCodeGraphRead`).
 *
 * The fixture repository, the read cases and the golden files are
 * host-neutral and live with the engine in
 * `packages/code-graph/src/__tests__/golden/`. This file is
 * only the binding: it turns each neutral case into the current worker
 * request and records the response. A later host (a worker port, a child
 * process) rebinds the same cases and must reproduce the same goldens.
 *
 * Re-record only for an intended behavior change:
 * `RECORD_CODE_GRAPH_GOLDEN=1 pnpm test code-graph-golden`.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { CodeGraphEngine } from '@canopy/code-graph/engine';
import { fingerprintCustomLanguageInputs } from '@canopy/code-graph/languages/custom-config';
import { getBundledCodeGraphDir } from '@canopy/execution-engine/pipelines/config-paths';
import { createFixtureRepository } from '@canopy/code-graph/__tests__/golden/fixture-repository';
import {
  expectCodeGraphGolden,
  goldenPath,
} from '@canopy/code-graph/__tests__/golden/golden-file';
import { createCodeGraphReadService } from '@canopy/code-graph/host/read-service';
import type {
  CodeGraphReadServiceHost,
  CodeGraphServiceRead,
} from '@canopy/code-graph/host/read-service';
import { createGoldenNormalizer } from '@canopy/code-graph/__tests__/golden/normalize';
import {
  GOLDEN_READ_CASES,
  GOLDEN_REPO_ID,
  type GoldenBaseIdentityVariant,
  type GoldenGraph,
  type GoldenGraphRead,
} from '@canopy/code-graph/__tests__/golden/read-cases';
import type { CodeGraphBaseIdentity } from '@canopy/code-graph/base-graph';
import {
  executeCodeGraphBuild,
  type CodeGraphBuildExecutionOptions,
} from '../code-graph/build-worker';
import type {
  CodeGraphWorkerBuildRequest,
  CodeGraphWorkerBuildResponse,
} from '../code-graph/build-runner';
import { executeCodeGraphRead } from '../code-graph/read-worker';
import { createCodeGraphReadServiceWorker } from '@canopy/code-graph/host/read-worker';
import { createCodeGraphSnapshotWorker } from '@canopy/code-graph/host/snapshot-service';
import { createWorkerCodeGraphReadAdapter } from '../canopy-runtime/worker-code-graph-read-adapter';
import { readWorktreeCodeGraph } from '../code-graph/graph-reads';
import { CodeGraphReadFailureError } from '../code-graph/read-runner';
import { installCodeGraphReadDispatcherForTests } from './helpers/code-graph-read-dispatcher';
import type {
  CodeGraphReadCall,
  CodeGraphWorkerReadTask,
} from '../code-graph/read-runner';
import { EventEmitter } from 'node:events';
import type * as ElectronModule from 'electron';
import type { CanopyClientStreamFrame } from '@canopy/core-client';
import type {
  WorkerCodeGraphBuildQueue,
  WorkerCodeGraphBuildQueueEventsItem,
  WorkerCodeGraphEventsItem,
} from '@canopy/protocol/canopy-core';
import {
  createCodeGraphBuildScheduler,
  type CodeGraphBuildHostProcess,
  type CodeGraphBuildScheduler,
  type CodeGraphBuildSchedulerHost,
} from '@canopy/code-graph/host/build-scheduler';
import type * as DaemonBuildStatusModule from '../code-graph/daemon-code-graph-build-status';
import type * as DaemonBuildStatusHostModule from '../code-graph/daemon-code-graph-build-status-host';
import type * as DaemonCodeGraphRouteModule from '../code-graph/daemon-code-graph-route';
import type * as GraphBuildsModule from '../code-graph/graph-builds';
import type * as GraphReadsModule from '../code-graph/graph-reads';
import type { CodeGraphReadDispatcher } from '../code-graph/graph-reads';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { PLAN_EXPLORE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import type * as MergedGenerationQueueModule from '../code-graph/merged-generation-queue';
import type * as BuildRunnerModule from '../code-graph/build-runner';
import type * as CodeGraphRuntimeModule from '@canopy/core-runtime/node/code-graph';
import type * as CoreClientModule from '@canopy/core-client';
import type * as CoreStorageModule from '@canopy/core-runtime/storage';
import type {
  CanopyInstructionOptions,
  CanopyQueryOptions,
} from '@canopy/core-runtime';
import {
  WORKER_CODE_GRAPH_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerCodeGraphBuildCancelParams,
  type WorkerCodeGraphBuildCancelResult,
  type WorkerCodeGraphBuildParams,
  type WorkerCodeGraphBuildQueueGetParams,
  type WorkerCodeGraphBuildQueueUpdateParams,
  type WorkerCodeGraphBuildResult,
  type WorkerCodeGraphQueryParams,
} from '@canopy/protocol/canopy-core';
import type { WorkerCodeGraphDispatcher } from '../canopy-runtime/worker-code-graph-adapter';
import { createDaemonCodeGraphQueueSource } from '../canopy-runtime/daemon-code-graph-queue';
import type {
  DaemonCodeGraphQueueSession,
  DaemonCodeGraphQueueSource,
} from '../canopy-runtime/daemon-code-graph-queue';

jest.setTimeout(120_000);

const VOLATILE_NUMBER_KEYS = new Set([
  'lastBuildAt',
  'completedBuildAt',
  'derivedAt',
  'durationMs',
  'generatedAt',
  'builtAt',
  'recordedAt',
]);

interface Fixture {
  root: string;
  repo: string;
  head: string;
  baseTag: string;
  dbPaths: Record<GoldenGraph, string>;
  baseIdentity: CodeGraphBaseIdentity;
  resourcesDir: string;
}

let fixture: Fixture;
let builds: Record<string, unknown> = {};

function buildRequest(
  dbPath: string,
  overrides: Partial<CodeGraphWorkerBuildRequest> = {},
): CodeGraphWorkerBuildRequest {
  return {
    dbPath,
    worktreeRootPath: fixture.repo,
    resourcesDir: fixture.resourcesDir,
    repositories: [{ repoId: GOLDEN_REPO_ID, rootPath: fixture.repo }],
    options: {},
    ...overrides,
  };
}

async function build(
  request: CodeGraphWorkerBuildRequest,
  execution?: CodeGraphBuildExecutionOptions,
): Promise<CodeGraphWorkerBuildResponse> {
  const response = await executeCodeGraphBuild(request, execution);
  if (!response.ok)
    throw new Error(`Fixture build failed: ${response.message}`);
  return response;
}

function identityFor(variant: GoldenBaseIdentityVariant): {
  identity: CodeGraphBaseIdentity;
  gitHead: string | null;
} {
  const identity = fixture.baseIdentity;
  switch (variant) {
    case 'built':
      return { identity, gitHead: fixture.head };
    case 'other-head':
      return { identity, gitHead: '0'.repeat(40) };
    case 'other-root':
      return {
        identity: {
          ...identity,
          canonicalRepoRoot: path.join(fixture.root, 'x'),
        },
        gitHead: fixture.head,
      };
    case 'other-repo':
      return {
        identity: { ...identity, repoId: 'other' },
        gitHead: fixture.head,
      };
    case 'other-languages':
      return {
        identity: { ...identity, customLanguagesFingerprint: 'other' },
        gitHead: fixture.head,
      };
  }
}

function queryCall(
  read: Extract<GoldenGraphRead, { op: 'query' }>,
): CodeGraphReadCall {
  const repoId = read.scoped === true ? GOLDEN_REPO_ID : undefined;
  const repo = repoId === undefined ? {} : { repoId };
  const target = read.target ?? '';
  const limit = read.limit ?? 10;
  switch (read.method) {
    case 'call-path':
    case 'relationship-path':
      return {
        method: 'relationship-path',
        options: {
          mode: read.method,
          target,
          to: read.to ?? '',
          ...repo,
          ...(read.maxDepth === undefined ? {} : { maxDepth: read.maxDepth }),
          ...(read.maxNodes === undefined ? {} : { maxNodes: read.maxNodes }),
        },
      };
    case 'impact-radius':
      return {
        method: 'impact-radius',
        target,
        options: {
          ...(read.maxDepth === undefined ? {} : { maxDepth: read.maxDepth }),
          ...(read.maxNodes === undefined ? {} : { maxNodes: read.maxNodes }),
        },
      };
    case 'search':
      return { method: 'search', query: read.query ?? '', limit };
    case 'derived-stats':
      return { method: 'derived-stats', ...repo };
    case 'communities':
    case 'flows':
    case 'hubs':
      return { method: read.method, ...repo, limit };
    case 'flows-for-symbol':
      return { method: 'flows-for-symbol', target, ...repo, limit };
    case 'file-summary':
    case 'scripts-for-file':
    case 'ipc-channel':
    case 'symbol-detail':
    case 'community-for-symbol':
    case 'callers':
    case 'callees':
    case 'importers':
    case 'imports':
    case 'children':
    case 'tests-for':
    case 'docs-for':
    case 'rationale-for':
      return { method: read.method, target, ...repo };
  }
}

function readTask(read: GoldenGraphRead): CodeGraphWorkerReadTask {
  switch (read.op) {
    case 'status':
      return { kind: 'calls', calls: [{ method: 'status' }] };
    case 'summary':
      return { kind: 'readonly-summary' };
    case 'fingerprint-metadata':
      return { kind: 'fingerprint-metadata' };
    case 'query':
      return { kind: 'calls', calls: [queryCall(read)] };
    case 'detect-changed':
      return {
        kind: 'detect-changed',
        repoId: GOLDEN_REPO_ID,
        rootPath: fixture.repo,
        baseRef: read.base,
      };
    case 'change-impact':
      return {
        kind: 'change-impact',
        repoId: GOLDEN_REPO_ID,
        rootPath: fixture.repo,
        baseRef: read.base,
        resourcesDir: fixture.resourcesDir,
        ...(read.maxDepth === undefined ? {} : { maxDepth: read.maxDepth }),
      };
    case 'base-identity':
      return { kind: 'base-identity', ...identityFor(read.identity) };
    case 'validate-base':
      return { kind: 'validate-base', ...identityFor(read.identity) };
  }
}

/** The same read as a `worker.codeGraph.query` read; `null` for a base-only read. */
function serviceRead(read: GoldenGraphRead): CodeGraphServiceRead | null {
  switch (read.op) {
    case 'status':
      return { kind: 'calls', calls: [{ method: 'status' }] };
    case 'summary':
      return { kind: 'summary' };
    case 'fingerprint-metadata':
      return { kind: 'build-stamp' };
    case 'query':
      return { kind: 'calls', calls: [queryCall(read)] };
    case 'detect-changed':
      return {
        kind: 'detect-changed',
        repoId: GOLDEN_REPO_ID,
        baseRef: read.base,
      };
    case 'change-impact':
      return {
        kind: 'change-impact',
        repoId: GOLDEN_REPO_ID,
        baseRef: read.base,
        ...(read.maxDepth === undefined ? {} : { maxDepth: read.maxDepth }),
      };
    case 'base-identity':
    case 'validate-base':
      return null;
  }
}

describe('code-graph build and read goldens', () => {
  let normalize: (value: unknown) => unknown;

  beforeAll(async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'code-graph-golden-reads-'));
    const repo = path.join(root, 'repo');
    const { head, tags } = createFixtureRepository(repo);
    const baseTag = Object.keys(tags)[0] ?? '';
    const resourcesDir = getBundledCodeGraphDir();
    fixture = {
      root,
      repo,
      head,
      baseTag,
      resourcesDir,
      dbPaths: {
        worktree: path.join(root, 'worktree', 'graph.db'),
        base: path.join(root, 'base', 'graph.db'),
        missing: path.join(root, 'missing', 'graph.db'),
        empty: path.join(root, 'empty', 'graph.db'),
      },
      baseIdentity: {
        repoId: GOLDEN_REPO_ID,
        canonicalRepoRoot: repo,
        customLanguagesFingerprint: (
          await fingerprintCustomLanguageInputs(repo)
        ).value,
      },
    };
    normalize = createGoldenNormalizer({
      paths: [
        [repo, '<repo>'],
        [root, '<root>'],
        [resourcesDir, '<resources>'],
      ],
      volatileNumberKeys: VOLATILE_NUMBER_KEYS,
      volatileTreeKeys: new Set(['timings']),
    });

    const first = await build(buildRequest(fixture.dbPaths.worktree));
    const unchanged = await build(buildRequest(fixture.dbPaths.worktree));
    const verified = await build(
      buildRequest(fixture.dbPaths.worktree, {
        options: { verifyContent: true },
      }),
    );
    const base = await build(
      buildRequest(fixture.dbPaths.base, {
        customLanguagesRootPath: repo,
        baseFinalization: {
          identity: fixture.baseIdentity,
          gitHead: fixture.head,
        },
      }),
    );
    const empty = await CodeGraphEngine.open({
      dbPath: fixture.dbPaths.empty,
      repositories: [{ repoId: GOLDEN_REPO_ID, rootPath: repo }],
    });
    empty.close();
    builds = { first, unchanged, verified, base };
  });

  afterAll(() => {
    rmSync(fixture.root, { recursive: true, force: true });
  });

  it('builds the fixture graph exactly as recorded', () => {
    expectCodeGraphGolden('build', normalize(builds));
  });

  it('answers every read exactly as recorded', async () => {
    const results: Record<string, unknown> = {};
    for (const readCase of GOLDEN_READ_CASES) {
      const response = await executeCodeGraphRead({
        dbPath: fixture.dbPaths[readCase.graph],
        task: readTask(readCase.read),
      });
      results[readCase.name] = response;
    }
    expectCodeGraphGolden('reads', normalize(results));
  });

  // CAN-4150: callers read through the worker operation; its answers must be
  // the recorded ones, refusals included.
  it('answers every worktree read through worker.codeGraph.query as recorded', async () => {
    const service = createCodeGraphReadService({
      scheduler: { run: ({ request }) => executeCodeGraphRead(request) },
      dbPath: ({ worktreeId }) => fixture.dbPaths[worktreeId as GoldenGraph],
      hasGraph: ({ worktreeId }) =>
        existsSync(fixture.dbPaths[worktreeId as GoldenGraph]),
      buildState: () => 'idle',
      worktreeRoot: () => fixture.repo,
      repositories: () =>
        Promise.resolve([{ repoId: GOLDEN_REPO_ID, rootPath: fixture.repo }]),
      resourcesDir: () => fixture.resourcesDir,
      now: () => new Date(0),
    });
    const uninstall = installCodeGraphReadDispatcherForTests(
      createWorkerCodeGraphReadAdapter(() =>
        Promise.resolve(createCodeGraphReadServiceWorker(service)),
      ),
    );
    const recorded: unknown = JSON.parse(
      readFileSync(goldenPath('reads'), 'utf8'),
    );
    if (typeof recorded !== 'object' || recorded === null)
      throw new Error('The reads golden is not an object.');
    const results: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    try {
      for (const readCase of GOLDEN_READ_CASES) {
        const read = serviceRead(readCase.read);
        if (read === null || readCase.graph === 'base') continue;
        try {
          const { result } = await readWorktreeCodeGraph(
            { projectId: 'golden', worktreeId: readCase.graph },
            'query',
            read,
          );
          results[readCase.name] = { ok: true, result };
        } catch (error) {
          if (!(error instanceof CodeGraphReadFailureError)) throw error;
          results[readCase.name] = {
            ok: false,
            code: error.readFailure,
            message: 'The retained Code Graph could not be read. Try again.',
          };
        }
        expected[readCase.name] = Reflect.get(recorded, readCase.name);
      }
    } finally {
      uninstall();
    }
    expect(Object.keys(results).length).toBeGreaterThan(20);
    expect(normalize(results)).toEqual(expected);
  });

  // CAN-9905: Electron main's agent graph reads (the agent tools) and the
  // Claude orientation's build-stamp read open the main daemon route, as its
  // status reads do; the renderer summary keeps its own route. Main's read
  // modules load in an isolated registry with the route's selection and the
  // daemon session replaced: the fake daemon answers from the fixture graphs
  // over the real worker read handlers, and main's in-process reads are
  // recorded.
  describe('agent reads on the main daemon route (CAN-9905)', () => {
    type AgentReadExclusion =
      | 'platform'
      | 'latched'
      | 'workspace'
      | 'unavailable'
      | null;

    interface AgentRoute {
      readonly reads: typeof GraphReadsModule;
      readonly daemonQueries: WorkerCodeGraphQueryParams[];
      /** Each query main's own read worker answered. */
      readonly inProcessQueries: unknown[];
      /** Each daemon build state the renderer summary combined. */
      readonly combinedBuildStates: string[];
      /** The `codeGraph.*` route counters. */
      routeCounters(): Record<string, number>;
      /** The read failure class of the isolated registry. */
      readonly ReadFailure: typeof CodeGraphReadFailureError;
    }

    const unreachable = new Error('The daemon could not be reached.');
    const ROUTE_MODULE = '../code-graph/daemon-code-graph-route';
    const STATUS_HOST_MODULE =
      '../code-graph/daemon-code-graph-build-status-host';

    function goldenReadHost(): CodeGraphReadServiceHost {
      return {
        scheduler: { run: ({ request }) => executeCodeGraphRead(request) },
        dbPath: ({ worktreeId }) => fixture.dbPaths[worktreeId as GoldenGraph],
        hasGraph: ({ worktreeId }) =>
          existsSync(fixture.dbPaths[worktreeId as GoldenGraph]),
        buildState: () => 'idle',
        worktreeRoot: () => fixture.repo,
        repositories: () =>
          Promise.resolve([{ repoId: GOLDEN_REPO_ID, rootPath: fixture.repo }]),
        resourcesDir: () => fixture.resourcesDir,
        now: () => new Date(0),
      };
    }

    async function onAgentRoute(
      options: {
        daemon?: 'serve' | 'unreachable';
        exclusion?: (projectId: string) => AgentReadExclusion;
      },
      body: (route: AgentRoute) => Promise<void>,
    ): Promise<void> {
      const daemonQueries: WorkerCodeGraphQueryParams[] = [];
      const inProcessQueries: unknown[] = [];
      const combinedBuildStates: string[] = [];
      const readHost = goldenReadHost();
      const worker = createCodeGraphReadServiceWorker(
        createCodeGraphReadService(readHost),
      );
      let daemon: CodeGraphReadDispatcher | null = null;
      const daemonCaller: CanopyCallerDescriptor = {
        principalId: 'golden-daemon',
        clientInstanceId: 'golden-daemon',
        authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
        interfaceKind: 'desktop',
        grants: [WORKER_CODE_GRAPH_GRANTS.read],
      };
      const served = (): CodeGraphReadDispatcher => {
        if (daemon === null) throw new Error('the fake daemon is not up');
        return daemon;
      };
      try {
        await jest.isolateModulesAsync(async () => {
          jest.doMock(ROUTE_MODULE, () => {
            const actual =
              jest.requireActual<typeof DaemonCodeGraphRouteModule>(
                ROUTE_MODULE,
              );
            return {
              ...actual,
              selectDaemonAgentCodeGraphReadExclusion:
                options.exclusion ?? ((): AgentReadExclusion => null),
              selectDaemonCodeGraph: (): boolean => true,
              noteDaemonCodeGraphBuildExcluded: (): void => undefined,
              noteDaemonCodeGraphBuildSettled: (): void => undefined,
              createCodeGraphDaemonRoute: (): null => null,
              combinedCodeGraphBuildState: (
                main: Parameters<typeof actual.combinedCodeGraphBuildState>[0],
                inDaemon: Parameters<
                  typeof actual.combinedCodeGraphBuildState
                >[1],
              ): ReturnType<typeof actual.combinedCodeGraphBuildState> => {
                combinedBuildStates.push(inDaemon);
                return actual.combinedCodeGraphBuildState(main, inDaemon);
              },
              noteDaemonCodeGraphFallback: (error: unknown): boolean =>
                error === unreachable,
              queryCodeGraphInDaemon: (
                params: WorkerCodeGraphQueryParams,
              ): ReturnType<typeof actual.queryCodeGraphInDaemon> => {
                daemonQueries.push(params);
                if (options.daemon === 'unreachable')
                  return Promise.reject(unreachable);
                return served().query('worker.codeGraph.query', params, {
                  caller: daemonCaller,
                });
              },
              readCodeGraphScopeInDaemon: (
                operation: 'worker.codeGraph.status.get',
                params: { scope: { workspaceId: string; worktreeId: string } },
              ): ReturnType<
                typeof actual.readCodeGraphScopeInDaemon<'worker.codeGraph.status.get'>
              > =>
                options.daemon === 'unreachable'
                  ? Promise.reject(unreachable)
                  : served().query(operation, params, { caller: daemonCaller }),
            };
          });
          // A worktree summary takes the daemon's build state only when the
          // daemon served its read (CAN-9905); record what it was given.
          jest.doMock(STATUS_HOST_MODULE, () => {
            const actual =
              jest.requireActual<typeof DaemonBuildStatusHostModule>(
                STATUS_HOST_MODULE,
              );
            return {
              ...actual,
              worktreeCodeGraphBuildState: (
                ...args: Parameters<typeof actual.worktreeCodeGraphBuildState>
              ): ReturnType<typeof actual.worktreeCodeGraphBuildState> => {
                if (args[2] !== undefined) combinedBuildStates.push(args[2]);
                return actual.worktreeCodeGraphBuildState(...args);
              },
            };
          });
          const { createCanopyDispatcher } =
            await import('@canopy/core-runtime');
          const {
            createWorkerCodeGraphReadHandlers,
            createWorkerCodeGraphSnapshotHandlers,
          } = await import('@canopy/core-runtime/node/code-graph');
          const {
            WORKER_CODE_GRAPH_READ_QUERY_DEFINITIONS,
            WORKER_CODE_GRAPH_WRITE_INSTRUCTION_DEFINITIONS,
          } = await import('@canopy/protocol/canopy-core');
          // Compose reads and snapshot transfers as core-daemon does.
          const readHandlers = createWorkerCodeGraphReadHandlers(worker);
          const snapshotHandlers = createWorkerCodeGraphSnapshotHandlers(
            createCodeGraphSnapshotWorker(readHost),
          );
          daemon = createCanopyDispatcher({
            profile: 'worker',
            definitions: {
              queries: WORKER_CODE_GRAPH_READ_QUERY_DEFINITIONS,
              instructions: WORKER_CODE_GRAPH_WRITE_INSTRUCTION_DEFINITIONS,
              streams: {},
            },
            handlers: {
              queries: {
                ...readHandlers.queries,
                ...snapshotHandlers.queries,
              },
              instructions: snapshotHandlers.instructions,
              streams: {},
            },
          });
          const { createWorkerCodeGraphReadAdapter: inProcessAdapter } =
            await import('../canopy-runtime/worker-code-graph-read-adapter');
          const { installCodeGraphReadDispatcherForTests: install } =
            await import('./helpers/code-graph-read-dispatcher');
          const counters =
            await import('@canopy/desktop-shared/node/work-counters');
          const { CodeGraphReadFailureError: ReadFailure } =
            await import('@canopy/code-graph/host/read-failure');
          const reads = await import('../code-graph/graph-reads');
          const inProcess: typeof worker = {
            ...worker,
            query: (params, signal) => {
              inProcessQueries.push(params);
              return worker.query(params, signal);
            },
          };
          const uninstall = install(
            inProcessAdapter(() => Promise.resolve(inProcess)),
          );
          counters.resetWorkCounters();
          try {
            await body({
              reads,
              daemonQueries,
              inProcessQueries,
              combinedBuildStates,
              routeCounters: () =>
                Object.fromEntries(
                  Object.entries(counters.snapshotWorkCounters().route).filter(
                    ([key]) => key.startsWith('codeGraph.'),
                  ),
                ),
              ReadFailure,
            });
          } finally {
            uninstall();
          }
        });
      } finally {
        jest.dontMock(ROUTE_MODULE);
        jest.dontMock(STATUS_HOST_MODULE);
      }
    }

    // G1: every worktree read an agent tool sends takes the daemon route and
    // answers as recorded, refusals included, and the agent tools send theirs.
    it('serves agent graph reads from the daemon as recorded', async () => {
      const recorded: unknown = JSON.parse(
        readFileSync(goldenPath('reads'), 'utf8'),
      );
      if (typeof recorded !== 'object' || recorded === null)
        throw new Error('The reads golden is not an object.');
      await onAgentRoute({}, async (route) => {
        const results: Record<string, unknown> = {};
        const expected: Record<string, unknown> = {};
        for (const readCase of GOLDEN_READ_CASES) {
          const read = serviceRead(readCase.read);
          if (read === null || readCase.graph === 'base') continue;
          try {
            const { result } = await route.reads.readAgentWorktreeCodeGraph(
              { projectId: 'golden', worktreeId: readCase.graph },
              'query',
              read,
            );
            results[readCase.name] = { ok: true, result };
          } catch (error) {
            if (!(error instanceof route.ReadFailure)) throw error;
            results[readCase.name] = {
              ok: false,
              code: error.readFailure,
              message: 'The retained Code Graph could not be read. Try again.',
            };
          }
          expected[readCase.name] = Reflect.get(recorded, readCase.name);
        }
        const count = Object.keys(results).length;
        expect(count).toBeGreaterThan(20);
        expect(normalize(results)).toEqual(expected);
        expect(route.daemonQueries).toHaveLength(count);
        expect(route.inProcessQueries).toEqual([]);
        const counters = route.routeCounters();
        expect(
          (counters['codeGraph.query.daemon.served'] ?? 0) +
            (counters['codeGraph.query.daemon.refused'] ?? 0),
        ).toBe(count);
        expect(counters['codeGraph.query.daemon.served']).toBeGreaterThan(0);

        // The agent tools' own read takes the route with its granted table.
        route.daemonQueries.length = 0;
        const { searchCodeGraph } =
          await import('../canopy-tools/code-graph-runtime');
        const search = await searchCodeGraph(
          { projectId: 'golden', worktreeId: 'worktree' },
          { query: 'greet' },
        );
        expect(search.status).toBe('ok');
        expect(route.daemonQueries).toEqual([
          expect.objectContaining({
            scope: { workspaceId: 'golden', worktreeId: 'worktree' },
            queryKind: 'search',
          }),
        ]);
        expect(route.inProcessQueries).toEqual([]);
      });
    });

    // G2: the Claude orientation reads the build stamp through the route.
    it('serves the orientation build-stamp read from the daemon', async () => {
      await onAgentRoute({}, async (route) => {
        const orientation =
          await import('../lib/claude-code-graph-orientation');
        const graph = { instance: '1:2', content: '3:4' };
        orientation.setClaudeCodeGraphOrientationReadersForTests({
          resolveRepositoryRoots: () => Promise.resolve([fixture.repo]),
          readGraphIdentity: () => Promise.resolve(graph),
          readHeadIdentity: () => Promise.resolve(fixture.head),
        });
        const scope = {
          projectId: 'golden',
          worktreeId: 'worktree',
          chatId: 'chat',
          cwd: fixture.repo,
          turn: {},
        };
        try {
          await orientation.recordClaudeCodeGraphOrientation(scope);
          // Only a stamped graph orients durably, past the recording turn.
          await expect(
            orientation.isClaudeCodeGraphOrientationCurrent({
              ...scope,
              turn: {},
            }),
          ).resolves.toBe(true);
        } finally {
          orientation.resetClaudeCodeGraphOrientationForTests();
        }
        expect(route.daemonQueries).toEqual([
          {
            scope: { workspaceId: 'golden', worktreeId: 'worktree' },
            queryKind: 'fingerprint-metadata',
            read: { kind: 'build-stamp' },
          },
        ]);
        expect(route.inProcessQueries).toEqual([]);
        expect(route.routeCounters()).toEqual({
          'codeGraph.query.daemon.served': 1,
        });
      });
    });

    // G3: an excluded read and an unreachable daemon read in process; a
    // refusal from a reached daemon is the answer, never retried in process.
    it('keeps excluded and unreachable agent reads in process, and refusals final', async () => {
      const stamp = { kind: 'build-stamp' } as const;
      await onAgentRoute(
        {
          exclusion: (projectId) =>
            projectId === 'placeholder' ? 'workspace' : null,
        },
        async (route) => {
          const { result } = await route.reads.readAgentWorktreeCodeGraph(
            { projectId: 'placeholder', worktreeId: 'worktree' },
            'fingerprint-metadata',
            stamp,
          );
          expect(result.kind).toBe('fingerprint-metadata');
          expect(route.daemonQueries).toEqual([]);
          expect(route.inProcessQueries).toHaveLength(1);
          expect(route.routeCounters()).toEqual({
            'codeGraph.query.in_process.workspace': 1,
          });
        },
      );
      await onAgentRoute({ daemon: 'unreachable' }, async (route) => {
        const { result } = await route.reads.readAgentWorktreeCodeGraph(
          { projectId: 'golden', worktreeId: 'worktree' },
          'fingerprint-metadata',
          stamp,
        );
        expect(result.kind).toBe('fingerprint-metadata');
        expect(route.daemonQueries).toHaveLength(1);
        expect(route.inProcessQueries).toHaveLength(1);
        expect(route.routeCounters()).toEqual({
          'codeGraph.query.daemon.fallback': 1,
        });
      });
      await onAgentRoute({}, async (route) => {
        const refused = route.reads.readAgentWorktreeCodeGraph(
          { projectId: 'golden', worktreeId: 'missing' },
          'fingerprint-metadata',
          stamp,
        );
        await expect(refused).rejects.toBeInstanceOf(route.ReadFailure);
        await expect(refused).rejects.toMatchObject({
          readFailure: 'database-error',
        });
        expect(route.daemonQueries).toHaveLength(1);
        expect(route.inProcessQueries).toEqual([]);
        expect(route.routeCounters()).toEqual({
          'codeGraph.query.daemon.refused': 1,
        });
      });
    });

    // G4: the renderer worktree summary opens its own route; the shared read
    // under it must not open another, or the summary would report in process.
    it('keeps the renderer summary on its own daemon route', async () => {
      const handlers = new Map<
        string,
        (event: unknown, raw: unknown) => Promise<unknown>
      >();
      await onAgentRoute({}, async (route) => {
        jest.doMock('../ipc/register', () => ({
          registerIpcHandler: (
            channel: string,
            handler: (event: unknown, raw: unknown) => Promise<unknown>,
          ): void => {
            handlers.set(channel, handler);
          },
        }));
        jest.doMock('../ipc/workspace-reads', () => ({
          readSidebarItemsForIpc: (): Promise<unknown[]> =>
            Promise.resolve([
              {
                id: 'golden',
                type: 'single-repo',
                name: 'Golden',
                worktrees: [{ uuid: 'worktree' }],
              },
            ]),
        }));
        jest.doMock('../code-graph/merged-generation-queue', () => ({
          getDesktopGenerationQueue: (): {
            subscribe: () => () => void;
          } => ({
            subscribe: (): (() => void) => () => undefined,
          }),
        }));
        try {
          const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
          const { registerCodeGraphHandlers } =
            await import('../ipc/code-graph');
          // Keep the served-route fixture selected with either selector.
          jest
            .spyOn(
              jest.requireMock<typeof DaemonCodeGraphRouteModule>(ROUTE_MODULE),
              'selectDaemonCodeGraphExclusion',
            )
            .mockReturnValue(null);
          registerCodeGraphHandlers({
            dispatcher: {} as WorkerCodeGraphDispatcher,
            resolveCaller: () => ({
              principalId: 'golden-renderer',
              clientInstanceId: 'golden-renderer',
              authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
              interfaceKind: 'desktop',
              grants: [WORKER_CODE_GRAPH_GRANTS.read],
            }),
          });
          const summary = handlers.get(
            IPC_CHANNELS.codeGraphGetWorktreeSummary,
          );
          if (summary === undefined)
            throw new Error('the summary handler was not registered');
          await summary(
            { sender: {} },
            { workspaceId: 'golden', worktreeId: 'worktree' },
          );
        } finally {
          jest.dontMock('../ipc/register');
          jest.dontMock('../ipc/workspace-reads');
          jest.dontMock('../code-graph/merged-generation-queue');
        }
        expect(route.daemonQueries).toEqual([
          expect.objectContaining({ queryKind: 'ui-summary' }),
        ]);
        expect(route.inProcessQueries).toEqual([]);
        // The summary took the daemon's build state: it read as daemon.
        expect(route.combinedBuildStates).toEqual(['idle']);
        expect(route.routeCounters()).toEqual({});
      });
    });

    // G5: keep the real renderer selector, attach, loss detection and dispatcher.
    // Only the session and the Electron surfaces are stand-ins.
    it.each([
      'latched',
      'start_failed',
      'host_unavailable',
      'setup throw',
      'connection_lost',
      'refused',
    ] as const)('routes a window summary during %s', async (failure) => {
      const sender = { isDestroyed: (): boolean => false };
      const bridge = {};
      const connection = new AbortController();
      const setupError = new Error('host setup failed');
      const noteFallback = jest.fn();
      const query = jest.fn(() => {
        if (failure === 'connection_lost') connection.abort();
        return Promise.reject(new Error('query failed'));
      });
      const get = jest.fn(async () => {
        if (failure === 'start_failed' || failure === 'host_unavailable') {
          const { markUnreachable } =
            await import('../canopy-runtime/electron-daemon-connection');
          throw markUnreachable(new Error('attach failed'), failure);
        }
        return {
          client: { signal: connection.signal, query },
          lease: { state: 'inactive' },
        };
      });
      const handlers = new Map<
        string,
        (event: unknown, raw: unknown) => Promise<unknown>
      >();
      const mocks = [
        '../canopy-runtime/desktop-runtime',
        '../canopy-runtime/electron-daemon-health',
        '../canopy-runtime/electron-daemon-access',
        '../remote-control/host/bridge-window',
        '../ipc/register',
        '../ipc/workspace-reads',
        '../code-graph/merged-generation-queue',
      ];
      jest.doMock('../canopy-runtime/desktop-runtime', () => ({
        getActiveDesktopRuntimeIfAccepting: (): null => null,
      }));
      jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: jest.fn().mockReturnValue({
          isLatched: (): boolean => failure === 'latched',
          setConsumerEnabled: jest.fn(),
          noteFallback,
        }),
      }));
      jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
          failure === 'setup throw'
            ? Promise.reject(setupError)
            : Promise.resolve({ authorityId: LOCAL_DESKTOP_AUTHORITY_ID }),
        getElectronDaemonConnections: (): { get: typeof get } => ({ get }),
        onElectronDaemonLeaseActive: jest.fn().mockReturnValue(jest.fn()),
      }));
      jest.doMock('../remote-control/host/bridge-window', () => ({
        resolveRemoteBridgeSender: (contents: unknown): unknown =>
          contents === bridge ? bridge : null,
      }));
      jest.doMock('../ipc/register', () => ({
        registerIpcHandler: handlers.set.bind(handlers),
      }));
      jest.doMock('../ipc/workspace-reads', () => ({
        readSidebarItemsForIpc: jest.fn().mockResolvedValue([
          {
            id: 'golden',
            type: 'single-repo',
            name: 'Golden',
            worktrees: [{ uuid: 'worktree' }],
          },
        ]),
      }));
      jest.doMock('../code-graph/merged-generation-queue', () => ({
        getDesktopGenerationQueue: jest.fn().mockReturnValue({
          subscribe: jest.fn().mockReturnValue(jest.fn()),
        }),
      }));
      try {
        await onAgentRoute({}, async (route) => {
          // Replace the agent fixture's canned daemon answers with the route
          // backed by the session above.
          const actual =
            jest.requireActual<typeof DaemonCodeGraphRouteModule>(ROUTE_MODULE);
          Object.assign(jest.requireMock<object>(ROUTE_MODULE), {
            selectDaemonCodeGraph: actual.selectDaemonCodeGraph,
            queryCodeGraphInDaemon: actual.queryCodeGraphInDaemon,
            noteDaemonCodeGraphFallback: actual.noteDaemonCodeGraphFallback,
          });
          const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
          const { CODE_GRAPH_UNAVAILABLE_MESSAGE } =
            await import('../lib/code-graph-availability');
          const { registerCodeGraphHandlers } =
            await import('../ipc/code-graph');
          registerCodeGraphHandlers(
            {
              dispatcher: { query: jest.fn(), instruction: jest.fn() },
              resolveCaller: () => ({
                principalId: 'golden-renderer',
                clientInstanceId: 'golden-renderer',
                authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
                interfaceKind: 'desktop',
                grants: [WORKER_CODE_GRAPH_GRANTS.read],
              }),
            },
            {
              getMainWindow: jest.fn().mockReturnValue({
                isDestroyed: (): boolean => false,
                webContents: sender,
              }),
              getAppAdvisorWindow: () => null,
            },
          );
          const summary = handlers.get(
            IPC_CHANNELS.codeGraphGetWorktreeSummary,
          );
          if (!summary) throw new Error('no summary handler');
          const request = { workspaceId: 'golden', worktreeId: 'worktree' };
          const answer = await summary({ sender }, request);
          if (failure === 'refused') {
            expect(answer).toMatchObject({
              code: 'internal',
              snapshotState: 'read-error',
            });
            expect(query).toHaveBeenCalledTimes(1);
            expect(route.inProcessQueries).toEqual([]);
            expect(noteFallback).not.toHaveBeenCalled();
            return;
          }
          expect(answer).toEqual({
            ok: false,
            code: 'unavailable',
            message: CODE_GRAPH_UNAVAILABLE_MESSAGE,
          });
          expect(route.inProcessQueries).toEqual([]);
          expect(route.routeCounters()).toEqual({
            'codeGraph.query.daemon.fallback': 1,
          });
          expect(query).toHaveBeenCalledTimes(
            failure === 'connection_lost' ? 1 : 0,
          );
          if (failure === 'latched') {
            await expect(
              summary({ sender: bridge }, request),
            ).resolves.toMatchObject({
              snapshotState: 'readable',
            });
            expect(route.inProcessQueries).toEqual([
              expect.objectContaining({ queryKind: 'ui-summary' }),
            ]);
            expect(get).not.toHaveBeenCalled();
          } else {
            expect(noteFallback).toHaveBeenCalledWith(
              'code_graph',
              failure === 'setup throw' ? 'host_unavailable' : failure,
            );
          }
          if (failure === 'setup throw') {
            expect(get).not.toHaveBeenCalled();
            // The host can reject more than one caller with this same error.
            const { daemonUnreachableReason } =
              await import('../canopy-runtime/electron-daemon-connection');
            expect(daemonUnreachableReason(setupError)).toBeNull();
          }
        });
      } finally {
        for (const name of mocks) jest.dontMock(name);
      }
    });
  });
});

describe('CAN-9073: windows show the daemon code graph build status', () => {
  // CAN-9073: Electron main's windows combine main's own code graph build
  // status with the daemon's `worker.codeGraph.events`. A worktree shows as
  // building while either host builds it and idle only when both are idle.
  // The source and main's host load in an isolated module registry with
  // main's window send, build runner and daemon access replaced, so the build
  // and read goldens above are untouched.
  type DaemonStatusFrame = CanopyClientStreamFrame<
    WorkerCodeGraphEventsItem,
    unknown
  >;

  interface DaemonStatusConnection {
    emit(frame: DaemonStatusFrame): void;
    /** Drops the connection, as a closed socket does. */
    drop(): void;
    readonly opened: string[];
  }

  /** What main's scheduler holds for a worktree; drains and hidden repairs are not source builds. */
  type MainBuild = 'queued' | 'running' | 'drain' | 'hidden-repair';

  /** A daemon session whose lease can reconnect onto a new connection. */
  interface ReconnectingDaemonSession {
    readonly connections: DaemonStatusConnection[];
    /** Drops the connection and leaves the lease reconnecting. */
    dropAndReconnect(): void;
    /** The lease adopts a new connection and acquires on it; returns that connection. */
    adopted(): DaemonStatusConnection;
    /** The acquire answered: the lease is active on the adopted connection. */
    activate(): void;
  }

  interface WindowStatusHarness {
    readonly mainBuilds: Map<string, MainBuild>;
    readonly mainObservers: Set<(key: string, status: string) => void>;
    readonly leaseActiveListeners: Set<() => void>;
    observeDaemon(options?: {
      refuse?: boolean;
      leaseState?: string;
    }): Promise<DaemonStatusConnection>;
    observeReconnectingDaemon(): Promise<ReconnectingDaemonSession>;
    /** Asks the source to follow its sessions again, as on any reach. */
    reattach(): void;
    /** A daemon session's lease is active again, as after a re-acquire. */
    leaseActive(): void;
    /**
     * Drives the source over main's real scheduler: the host reads its state
     * and observers, and its single listener is main's broadcast to windows.
     */
    useRealScheduler(scheduler: CodeGraphBuildScheduler): void;
    status(
      daemon: DaemonStatusConnection,
      worktreeId: string,
      value: 'building' | 'idle',
    ): void;
    /**
     * Main's own build finishing: its scheduler drops the build, its
     * broadcast sends idle to every window, then its observers see the idle.
     */
    mainGoesIdle(worktreeId: string): void;
    /** What every window was sent, one list per window. */
    sentToWindows(): unknown[][];
  }

  async function flushStatusTicks(): Promise<void> {
    for (let i = 0; i < 5; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /** Main's window sends, builds, status observers and lease-active listeners, as the stubs see them. */
  const windowStatusMain = {
    sends: [] as Array<{ window: unknown; channel: string; payload: unknown }>,
    builds: new Map<string, MainBuild>(),
    observers: new Set<(key: string, status: string) => void>(),
    leaseActiveListeners: new Set<() => void>(),
    /** Main's real build scheduler, when a row drives one instead of the stubs. */
    scheduler: null as CodeGraphBuildScheduler | null,
  };

  let windowStatusModules: {
    electron: typeof ElectronModule;
    channel: string;
    sourceModule: typeof DaemonBuildStatusModule;
    host: typeof DaemonBuildStatusHostModule.desktopDaemonCodeGraphBuildStatusHost;
  } | null = null;

  /**
   * Loads the source and main's host once, in an isolated registry with main's
   * window send, build runner and daemon access stubbed, then drops the stubs
   * so no other test sees them.
   */
  async function loadWindowStatusModules(): Promise<void> {
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../lib/window-send', () => ({
          sendToWindow: (
            window: unknown,
            channel: string,
            payload: unknown,
          ): void => {
            windowStatusMain.sends.push({ window, channel, payload });
          },
        }));
        jest.doMock('../code-graph/build-runner', () => ({
          // As main's scheduler: any build is pending, but only a queued or
          // running source build is the worktree's source build state.
          isCodeGraphBuildPending: (key: string): boolean =>
            windowStatusMain.builds.has(key),
          getCodeGraphSourceBuildState: (key: string): string => {
            const { scheduler } = windowStatusMain;
            if (scheduler !== null) return scheduler.sourceBuildState(key);
            const build = windowStatusMain.builds.get(key);
            return build === 'queued' || build === 'running' ? build : 'idle';
          },
          observeCodeGraphBuildStatus: (
            observer: (key: string, status: string) => void,
          ): (() => void) => {
            const { scheduler } = windowStatusMain;
            if (scheduler !== null)
              return scheduler.observeBuildStatus(observer);
            windowStatusMain.observers.add(observer);
            return () => {
              windowStatusMain.observers.delete(observer);
            };
          },
        }));
        jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
          onElectronDaemonLeaseActive: (listener: () => void): (() => void) => {
            windowStatusMain.leaseActiveListeners.add(listener);
            return () => {
              windowStatusMain.leaseActiveListeners.delete(listener);
            };
          },
        }));
        const electron: typeof ElectronModule = await import('electron');
        const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
        const sourceModule: typeof DaemonBuildStatusModule =
          await import('../code-graph/daemon-code-graph-build-status');
        const hostModule: typeof DaemonBuildStatusHostModule =
          await import('../code-graph/daemon-code-graph-build-status-host');
        windowStatusModules = {
          electron,
          channel: IPC_CHANNELS.codeGraphBuildStatusChanged,
          sourceModule,
          host: hostModule.desktopDaemonCodeGraphBuildStatusHost,
        };
      });
    } finally {
      jest.dontMock('../lib/window-send');
      jest.dontMock('../code-graph/build-runner');
      jest.dontMock('../canopy-runtime/electron-daemon-access');
    }
  }

  /** A connection the source can open the stream on, and the test's handle on it. */
  function daemonStatusConnection(options: { refuse?: boolean } = {}): {
    client: DaemonBuildStatusModule.DaemonCodeGraphBuildStatusSession['client'];
    connection: DaemonStatusConnection;
  } {
    const aborter = new AbortController();
    let listener: ((frame: DaemonStatusFrame) => void) | null = null;
    const pending: DaemonStatusFrame[] = [];
    const opened: string[] = [];
    return {
      client: {
        signal: aborter.signal,
        openStream: (name) => {
          opened.push(name);
          if (options.refuse === true)
            return Promise.reject(new Error('Unknown stream'));
          return Promise.resolve({
            requestId: 'stream',
            openResult: {
              subscriptionId: 'subscription',
              acceptedCursor: null,
            },
            frames: {
              [Symbol.asyncIterator]: (): AsyncIterator<DaemonStatusFrame> => ({
                next: () => Promise.resolve({ done: true, value: undefined }),
              }),
            },
            onFrame: (
              next: (frame: DaemonStatusFrame) => void,
            ): (() => void) => {
              listener = next;
              for (const frame of pending.splice(0)) next(frame);
              return () => {
                listener = null;
              };
            },
            close: (): void => undefined,
          });
        },
      },
      connection: {
        emit: (frame): void => {
          if (listener) listener(frame);
          else pending.push(frame);
        },
        drop: (): void => aborter.abort(),
        opened,
      },
    };
  }

  async function withWindowStatusSource(
    run: (harness: WindowStatusHarness) => Promise<void>,
  ): Promise<void> {
    if (windowStatusModules === null)
      throw new Error('The window status source is not loaded.');
    const { electron, channel, sourceModule, host } = windowStatusModules;
    const {
      sends,
      builds: mainBuilds,
      observers: mainObservers,
      leaseActiveListeners,
    } = windowStatusMain;
    sends.length = 0;
    mainBuilds.clear();
    mainObservers.clear();
    leaseActiveListeners.clear();
    const windows = [
      new electron.BrowserWindow(),
      new electron.BrowserWindow(),
    ];
    const allWindows = jest
      .spyOn(electron.BrowserWindow, 'getAllWindows')
      .mockImplementation(() => windows);
    const source = sourceModule.createDaemonCodeGraphBuildStatusSource(host);
    let sequence = 0;
    const cursor = (): { daemonEpoch: string; sequence: number } => ({
      daemonEpoch: 'epoch',
      sequence: (sequence += 1),
    });
    try {
      await run({
        mainBuilds,
        mainObservers,
        leaseActiveListeners,
        observeDaemon: async (options = {}) => {
          const { client, connection } = daemonStatusConnection(options);
          source.observe({
            lease: { state: options.leaseState ?? 'active' },
            client,
          });
          await flushStatusTicks();
          return connection;
        },
        observeReconnectingDaemon: async () => {
          let current = daemonStatusConnection();
          const lease = { state: 'active' };
          const connections = [current.connection];
          source.observe({
            lease,
            get client() {
              return current.client;
            },
          });
          await flushStatusTicks();
          return {
            connections,
            dropAndReconnect: (): void => {
              lease.state = 'reconnecting';
              current.connection.drop();
            },
            adopted: (): DaemonStatusConnection => {
              current = daemonStatusConnection();
              connections.push(current.connection);
              lease.state = 'acquiring';
              return current.connection;
            },
            activate: (): void => {
              lease.state = 'active';
              for (const listener of Array.from(leaseActiveListeners))
                listener();
            },
          };
        },
        reattach: (): void => source.reattach(),
        leaseActive: (): void => {
          for (const listener of Array.from(leaseActiveListeners)) listener();
        },
        useRealScheduler: (scheduler): void => {
          windowStatusMain.scheduler = scheduler;
          scheduler.setBuildStatusListener((key, status) => {
            const worktreeId = key.slice(key.indexOf('/') + 1);
            for (const window of windows) {
              sends.push({
                window,
                channel,
                payload: { projectId: 'project', worktreeId, status },
              });
            }
          });
        },
        status: (daemon, worktreeId, value) => {
          daemon.emit({
            kind: 'item',
            cursor: cursor(),
            item: { workspaceId: 'project', worktreeId, status: value },
          });
        },
        mainGoesIdle: (worktreeId) => {
          const key = `project/${worktreeId}`;
          mainBuilds.delete(key);
          for (const window of windows) {
            sends.push({
              window,
              channel,
              payload: { projectId: 'project', worktreeId, status: 'idle' },
            });
          }
          for (const observer of Array.from(mainObservers))
            observer(key, 'idle');
        },
        sentToWindows: () =>
          windows.map((window) =>
            sends
              .filter(
                (send) => send.window === window && send.channel === channel,
              )
              .map((send) => send.payload),
          ),
      });
    } finally {
      source.close();
      windowStatusMain.scheduler = null;
      allWindows.mockRestore();
    }
    // Closing the source stops following daemon leases.
    expect(leaseActiveListeners.size).toBe(0);
  }

  function statusOf(
    worktreeId: string,
    status: 'building' | 'idle',
  ): { projectId: string; worktreeId: string; status: string } {
    return { projectId: 'project', worktreeId, status };
  }

  describe('CAN-9073: daemon code graph build status in windows', () => {
    beforeAll(loadWindowStatusModules);

    it("shows the daemon's build to every window, building then idle", () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon();
        expect(daemon.opened).toEqual(['worker.codeGraph.events']);
        h.status(daemon, 'w1', 'building');
        h.status(daemon, 'w1', 'idle');
        const expected = [statusOf('w1', 'building'), statusOf('w1', 'idle')];
        expect(h.sentToWindows()).toEqual([expected, expected]);
      }));

    it("never sends a daemon idle while main's own source build of the worktree runs", () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon();
        h.mainBuilds.set('project/w1', 'running');
        h.status(daemon, 'w1', 'building');
        h.status(daemon, 'w1', 'idle');
        expect(h.sentToWindows()[0]).toEqual([statusOf('w1', 'building')]);
      }));

    it("shows building again when main's own build goes idle while the daemon still builds", () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon();
        h.mainBuilds.set('project/w1', 'running');
        h.status(daemon, 'w1', 'building');
        h.mainGoesIdle('w1');
        const windowsSaw = h.sentToWindows();
        expect(windowsSaw[0]).toEqual(windowsSaw[1]);
        expect(windowsSaw[0]?.at(-1)).toEqual(statusOf('w1', 'building'));
      }));

    it("re-sends building on main's idle only for worktrees the daemon builds", () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon();
        h.status(daemon, 'w1', 'building');
        h.mainGoesIdle('w2');
        expect(h.sentToWindows()[0]).toEqual([
          statusOf('w1', 'building'),
          statusOf('w2', 'idle'),
        ]);
        h.mainGoesIdle('w1');
        expect(h.sentToWindows()[0]).toEqual([
          statusOf('w1', 'building'),
          statusOf('w2', 'idle'),
          statusOf('w1', 'idle'),
          statusOf('w1', 'building'),
        ]);
      }));

    it('observes main only while the daemon reports a build', () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon();
        expect(h.mainObservers.size).toBe(0);
        h.status(daemon, 'w1', 'building');
        expect(h.mainObservers.size).toBe(1);
        h.status(daemon, 'w1', 'idle');
        expect(h.mainObservers.size).toBe(0);
        h.mainGoesIdle('w1');
        expect(h.sentToWindows()[0]?.at(-1)).toEqual(statusOf('w1', 'idle'));
      }));

    it('sets what the daemon left building to idle when its stream ends, unless main builds it', () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon();
        h.status(daemon, 'w1', 'building');
        h.status(daemon, 'w2', 'building');
        h.mainBuilds.set('project/w2', 'running');
        daemon.emit({
          kind: 'end',
          cursor: { daemonEpoch: 'epoch', sequence: 99 },
          outcome: 'completed',
          error: null,
        });
        await flushStatusTicks();
        expect(h.sentToWindows()[0]).toEqual([
          statusOf('w1', 'building'),
          statusOf('w2', 'building'),
          statusOf('w1', 'idle'),
        ]);
        expect(h.mainObservers.size).toBe(0);
      }));

    it('sets the daemon half idle when its connection drops', () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon();
        h.status(daemon, 'w1', 'building');
        daemon.drop();
        await flushStatusTicks();
        expect(h.sentToWindows()[0]).toEqual([
          statusOf('w1', 'building'),
          statusOf('w1', 'idle'),
        ]);
      }));

    it('asks a refusing daemon once per connection and leaves main alone', () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon({ refuse: true });
        await flushStatusTicks();
        expect(daemon.opened).toEqual(['worker.codeGraph.events']);
        expect(h.sentToWindows()).toEqual([[], []]);
      }));

    it('opens an ended stream again on the same connection once a lease is next active', () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon();
        h.status(daemon, 'w1', 'building');
        // The daemon ends a lease's streams when the lease ends; the client
        // re-acquires on the same connection.
        daemon.emit({
          kind: 'end',
          cursor: { daemonEpoch: 'epoch', sequence: 99 },
          outcome: 'completed',
          error: null,
        });
        await flushStatusTicks();
        h.reattach();
        await flushStatusTicks();
        expect(daemon.opened).toEqual(['worker.codeGraph.events']);
        h.leaseActive();
        await flushStatusTicks();
        expect(daemon.opened).toEqual([
          'worker.codeGraph.events',
          'worker.codeGraph.events',
        ]);
        h.status(daemon, 'w2', 'building');
        expect(h.sentToWindows()[0]).toEqual([
          statusOf('w1', 'building'),
          statusOf('w1', 'idle'),
          statusOf('w2', 'building'),
        ]);
      }));

    it('keeps a refused stream refused on that connection after a lease is next active', () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon({ refuse: true });
        await flushStatusTicks();
        h.leaseActive();
        await flushStatusTicks();
        expect(daemon.opened).toEqual(['worker.codeGraph.events']);
        expect(h.sentToWindows()).toEqual([[], []]);
      }));

    it('opens nothing on a session whose lease is not active', () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon({ leaseState: 'acquiring' });
        expect(daemon.opened).toEqual([]);
        expect(h.sentToWindows()).toEqual([[], []]);
      }));

    it.each([
      ['a derived-data drain', 'drain'],
      ['a hidden repair', 'hidden-repair'],
    ] as const)(
      "sends the daemon's idle while main runs %s, which sends no idle of its own",
      (_label, build) =>
        withWindowStatusSource(async (h) => {
          const daemon = await h.observeDaemon();
          h.mainBuilds.set('project/w1', build);
          h.status(daemon, 'w1', 'building');
          h.status(daemon, 'w1', 'idle');
          expect(h.sentToWindows()[0]).toEqual([
            statusOf('w1', 'building'),
            statusOf('w1', 'idle'),
          ]);
        }),
    );

    it("sends the daemon's idle at once while main's source build is only queued", () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon();
        h.mainBuilds.set('project/w1', 'queued');
        h.status(daemon, 'w1', 'building');
        h.status(daemon, 'w1', 'idle');
        expect(h.sentToWindows()[0]).toEqual([
          statusOf('w1', 'building'),
          statusOf('w1', 'idle'),
        ]);
      }));

    it('leaves windows idle when a queued source request is cancelled before it runs', () =>
      withWindowStatusSource(async (h) => {
        const daemon = await h.observeDaemon();
        h.status(daemon, 'w1', 'building');
        h.mainBuilds.set('project/w1', 'queued');
        h.status(daemon, 'w1', 'idle');
        // Cancelled while waiting: main's scheduler drops it and sends nothing.
        h.mainBuilds.delete('project/w1');
        expect(h.sentToWindows()[0]?.at(-1)).toEqual(statusOf('w1', 'idle'));
      }));

    it("ends idle over main's real scheduler when a source request waiting on a drain is cancelled", () =>
      withWindowStatusSource(async (h) => {
        const { scheduler, launched } = createObservedScheduler();
        h.useRealScheduler(scheduler);
        const key = 'project/w1';
        const daemon = await h.observeDaemon();
        h.status(daemon, 'w1', 'building');
        // Main builds the worktree, publishes, and keeps its worker draining
        // derived analysis: building, then idle, on main's broadcast.
        const published = scheduler.runBuild(key, buildRequestFor(key), {
          priority: 'agent',
        });
        await flushStatusTicks();
        const drain = launched.at(-1);
        if (drain === undefined) throw new Error('No build host.');
        drain.holdExit = true;
        drain.emit('message', {
          ok: true,
          derivedPending: true,
          result: BUILD_RESULT,
        });
        await published;
        await flushStatusTicks();
        // A second source build supersedes the drain and waits for its worker
        // to exit, with no build record of its own yet.
        const waiting = scheduler.runBuild(key, buildRequestFor(key), {
          priority: 'agent',
        });
        const outcome = waiting.then(
          () => 'built',
          () => 'rejected',
        );
        await flushStatusTicks();
        expect(scheduler.sourceBuildState(key)).toBe('queued');
        h.status(daemon, 'w1', 'idle');
        const cancelled = scheduler.cancel(key);
        drain.exit(0);
        await cancelled;
        expect(await outcome).toBe('rejected');
        await flushStatusTicks();
        expect(scheduler.sourceBuildState(key)).toBe('idle');
        expect(h.sentToWindows()[0]?.at(-1)).toEqual(statusOf('w1', 'idle'));
      }));

    it('follows the daemon again on the new connection once its lease is active after a reconnect', () =>
      withWindowStatusSource(async (h) => {
        const session = await h.observeReconnectingDaemon();
        const [first] = session.connections;
        if (first === undefined) throw new Error('No first connection.');
        expect(first.opened).toEqual(['worker.codeGraph.events']);
        h.status(first, 'w1', 'building');
        session.dropAndReconnect();
        await flushStatusTicks();
        // The reach lands while the lease still reconnects on the old client.
        h.reattach();
        await flushStatusTicks();
        const next = session.adopted();
        // Adopted but still acquiring: nothing opens yet.
        h.reattach();
        await flushStatusTicks();
        expect(next.opened).toEqual([]);
        session.activate();
        await flushStatusTicks();
        expect(next.opened).toEqual(['worker.codeGraph.events']);
        h.status(next, 'w2', 'building');
        expect(h.sentToWindows()[0]).toEqual([
          statusOf('w1', 'building'),
          statusOf('w1', 'idle'),
          statusOf('w2', 'building'),
        ]);
      }));

    it('installs one source for Electron main, and closing before any install does nothing', () => {
      if (windowStatusModules === null)
        throw new Error('The window status source is not loaded.');
      const { sourceModule, host } = windowStatusModules;
      windowStatusMain.leaseActiveListeners.clear();
      expect(() =>
        sourceModule.closeDaemonCodeGraphBuildStatus(),
      ).not.toThrow();
      const source = sourceModule.installDaemonCodeGraphBuildStatusHost(host);
      expect(sourceModule.installDaemonCodeGraphBuildStatusHost(host)).toBe(
        source,
      );
      expect(windowStatusMain.leaseActiveListeners.size).toBe(1);
      sourceModule.closeDaemonCodeGraphBuildStatus();
      expect(windowStatusMain.leaseActiveListeners.size).toBe(0);
    });
  });

  /**
   * A build host that answers when the test says, and exits once killed, or
   * only when the test says if it holds its exit.
   */
  class FakeBuildHostProcess extends EventEmitter {
    public pid: number | undefined = undefined;
    public readonly requests: unknown[] = [];
    public holdExit = false;
    private exited = false;

    public constructor() {
      super();
      void Promise.resolve().then(() => {
        this.pid = 7_001;
        this.emit('spawn');
      });
    }

    public postMessage(message: unknown): void {
      this.requests.push(message);
    }

    public kill(): boolean {
      if (this.exited) return false;
      if (!this.holdExit) void Promise.resolve().then(() => this.exit(0));
      return true;
    }

    public exit(code: number): void {
      if (this.exited) return;
      this.exited = true;
      this.emit('exit', code);
    }
  }

  const BUILD_RESULT = {
    filesScanned: 1,
    filesParsed: 1,
    filesUnchanged: 0,
    filesSkipped: 0,
    filesRemoved: 0,
    parseFailures: 0,
    symbolCount: 1,
    edgeCount: 0,
    durationMs: 1,
    derived: [],
    customLanguages: null,
  };

  function buildRequestFor(key: string): CodeGraphWorkerBuildRequest {
    return {
      dbPath: `/golden/${key}/graph.db`,
      worktreeRootPath: `/golden/${key}`,
      resourcesDir: '/golden/resources',
      repositories: [{ repoId: 'golden', rootPath: `/golden/${key}` }],
      options: {},
    };
  }

  function createObservedScheduler(): {
    scheduler: CodeGraphBuildScheduler;
    launched: FakeBuildHostProcess[];
    build: (key: string) => Promise<void>;
  } {
    const launched: FakeBuildHostProcess[] = [];
    const host: CodeGraphBuildSchedulerHost = {
      launchBuildHost: (): CodeGraphBuildHostProcess => {
        const child = new FakeBuildHostProcess();
        launched.push(child);
        return child;
      },
      trackBuildHost: () => undefined,
      applyProcessPriority: () => undefined,
      leaveBackgroundPolicy: () => undefined,
      isWorkspaceAvailable: () => true,
      generationTimeoutMs: () => 60_000,
      concurrencyCap: () => 1,
      worktreeDbPath: (workspaceId, worktreeId) =>
        `/golden/${workspaceId}/${worktreeId}/graph.db`,
      withWorktreeClosed: (_workspaceId, _worktreeId, operation) => operation(),
      resolveSummaryRepairPlace: () =>
        Promise.reject(new Error('No summary repair in this golden.')),
      readSummaryProjection: () =>
        Promise.reject(new Error('No summary projection in this golden.')),
    };
    const scheduler = createCodeGraphBuildScheduler(host);
    scheduler.testHooks.setBackgroundBuildInterTaskDelayMs(0);
    return {
      scheduler,
      launched,
      build: async (key) => {
        const settled = scheduler.runBuild(key, buildRequestFor(key), {
          priority: 'agent',
        });
        await flushStatusTicks();
        const child = launched.at(-1);
        if (child === undefined) throw new Error(`No build host for ${key}.`);
        child.emit('message', { ok: true, result: BUILD_RESULT });
        await settled;
        await flushStatusTicks();
      },
    };
  }

  describe('CAN-9073: code graph build status observers', () => {
    it('shows each build status to an observer right after the single listener', async () => {
      const { scheduler, build } = createObservedScheduler();
      const calls: string[] = [];
      scheduler.setBuildStatusListener((key, status) => {
        calls.push(`listener ${key} ${status}`);
      });
      const stop = scheduler.observeBuildStatus((key, status) => {
        calls.push(`observer ${key} ${status}`);
      });
      await build('a');
      stop();
      expect(calls).toEqual([
        'listener a building',
        'observer a building',
        'listener a idle',
        'observer a idle',
      ]);
    });

    it('replaces only the host listener while observers are registered, and keeps the observers', async () => {
      const { scheduler, build } = createObservedScheduler();
      const calls: string[] = [];
      scheduler.setBuildStatusListener((key, status) => {
        calls.push(`first ${key} ${status}`);
      });
      const stop = scheduler.observeBuildStatus((key, status) => {
        calls.push(`observer ${key} ${status}`);
      });
      scheduler.setBuildStatusListener((key, status) => {
        calls.push(`second ${key} ${status}`);
      });
      await build('a');
      scheduler.setBuildStatusListener(null);
      await build('b');
      stop();
      expect(calls).toEqual([
        'second a building',
        'observer a building',
        'second a idle',
        'observer a idle',
        'observer b building',
        'observer b idle',
      ]);
    });

    it('gives the slot back to the host listener itself once the last observer is removed', async () => {
      const { scheduler, build } = createObservedScheduler();
      const callers: Array<{ status: string; throughObservers: boolean }> = [];
      scheduler.setBuildStatusListener((_key, status) => {
        callers.push({
          status,
          // Called through the observers' slot, the host listener runs as
          // hostStatusListener; restored to the slot, it runs as statusListener.
          throughObservers: (new Error().stack ?? '').includes(
            'hostStatusListener',
          ),
        });
      });
      const stackLimit = Error.stackTraceLimit;
      Error.stackTraceLimit = 100;
      try {
        const stop = scheduler.observeBuildStatus(() => undefined);
        await build('a');
        stop();
        await build('b');
      } finally {
        Error.stackTraceLimit = stackLimit;
      }
      expect(callers).toEqual([
        { status: 'building', throughObservers: true },
        { status: 'idle', throughObservers: true },
        { status: 'building', throughObservers: false },
        { status: 'idle', throughObservers: false },
      ]);
    });

    it('lets neither a throwing listener nor a throwing observer stop the others or the build', async () => {
      const { scheduler, build } = createObservedScheduler();
      const calls: string[] = [];
      scheduler.setBuildStatusListener((key, status) => {
        calls.push(`listener ${key} ${status}`);
        throw new Error('a failing listener');
      });
      const stopFailing = scheduler.observeBuildStatus(() => {
        throw new Error('a failing observer');
      });
      const stop = scheduler.observeBuildStatus((key, status) => {
        calls.push(`observer ${key} ${status}`);
      });
      await build('a');
      stopFailing();
      stop();
      expect(calls).toEqual([
        'listener a building',
        'observer a building',
        'listener a idle',
        'observer a idle',
      ]);
    });
  });
});

describe('CAN-9459: the generation queue handlers have no rollout gate', () => {
  // The Code Graph rollout flag is retired (CAN-9459). Before, the queue read
  // and the pushed snapshot answered an empty queue and a reorder refused
  // "Code Graph controls are unavailable." whenever the flag evaluated off.
  // Now `code-graph:get-generation-queue` reads `worker.codeGraph.buildQueue.get`
  // and `code-graph:reorder-generation-queue` sends
  // `worker.codeGraph.buildQueue.update`, always; request validation stays.
  type QueueHandler = (event: unknown, ...args: unknown[]) => unknown;

  const CALLER = {
    principalId: 'principal-1',
    clientInstanceId: 'client-1',
    authorityId: 'authority-1',
    interfaceKind: 'desktop',
    grants: [],
  } satisfies CanopyCallerDescriptor;

  const QUEUE: WorkerCodeGraphBuildQueue = {
    revision: 7,
    items: [
      {
        queueItemId: 'item-running',
        graphScope: 'worktree',
        workspaceIds: ['workspace-1'],
        worktreeId: 'worktree-1',
        repositoryId: null,
        workspaceLabel: 'Workspace',
        label: 'Worktree one',
        trigger: 'agent',
        priority: 'agent',
        state: 'running',
        reorderable: false,
        enqueuedAt: '2026-12-07T00:00:00.000Z',
        startedAt: '2026-12-07T00:00:01.000Z',
        timing: { queueWaitMs: 1000, runningMs: 500 },
      },
      {
        queueItemId: 'item-queued',
        graphScope: 'workspace_base',
        workspaceIds: ['workspace-1'],
        worktreeId: null,
        repositoryId: 'repository-1',
        workspaceLabel: null,
        label: null,
        trigger: 'first-build',
        priority: 'first-build',
        state: 'queued',
        reorderable: true,
        enqueuedAt: '2026-12-07T00:00:02.000Z',
        startedAt: null,
        timing: { queueWaitMs: 200, runningMs: null },
      },
    ],
  };

  /** The worker's queue reads and reorders, recorded; nothing else is served. */
  class QueueDispatcher implements WorkerCodeGraphDispatcher {
    readonly calls: Array<{
      name: string;
      params: unknown;
      grants: readonly string[] | undefined;
    }> = [];

    query(
      name: 'worker.codeGraph.buildQueue.get',
      params: WorkerCodeGraphBuildQueueGetParams,
      options: CanopyQueryOptions,
    ): Promise<WorkerCodeGraphBuildQueue> {
      this.calls.push({ name, params, grants: options.caller.grants });
      return Promise.resolve(QUEUE);
    }

    instruction(
      name: 'worker.codeGraph.buildQueue.update',
      params: WorkerCodeGraphBuildQueueUpdateParams,
      options: CanopyInstructionOptions,
    ): Promise<WorkerCodeGraphBuildQueue>;
    instruction(
      name: 'worker.codeGraph.build.cancel',
      params: WorkerCodeGraphBuildCancelParams,
      options: CanopyInstructionOptions,
    ): Promise<WorkerCodeGraphBuildCancelResult>;
    instruction(
      name: 'worker.codeGraph.build',
      params: WorkerCodeGraphBuildParams,
      options: CanopyInstructionOptions,
    ): Promise<WorkerCodeGraphBuildResult>;
    instruction(
      name: string,
      params: unknown,
      options: CanopyInstructionOptions,
    ): Promise<
      | WorkerCodeGraphBuildQueue
      | WorkerCodeGraphBuildCancelResult
      | WorkerCodeGraphBuildResult
    > {
      this.calls.push({ name, params, grants: options.caller.grants });
      if (name !== 'worker.codeGraph.buildQueue.update')
        return Promise.reject(new Error(`unexpected ${name}`));
      return Promise.resolve({ ...QUEUE, revision: 8 });
    }
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reads, reorders and pushes the queue as the worker answers it', async () => {
    const handlers = new Map<string, QueueHandler>();
    const sends: Array<{ channel: string; payload: unknown }> = [];
    let pushQueue: ((queue: WorkerCodeGraphBuildQueue) => void) | null = null;
    const dispatcher = new QueueDispatcher();
    const { calls } = dispatcher;

    let channels: { get: string; reorder: string; changed: string } | null =
      null;
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../ipc/register', () => ({
          registerIpcHandler: (
            channel: string,
            handler: QueueHandler,
          ): void => {
            handlers.set(channel, handler);
          },
        }));
        jest.doMock('../code-graph/merged-generation-queue', () => ({
          getDesktopGenerationQueue: (): {
            subscribe: (
              listener: (queue: WorkerCodeGraphBuildQueue) => void,
            ) => () => void;
          } => ({
            subscribe: (
              listener: (queue: WorkerCodeGraphBuildQueue) => void,
            ): (() => void) => {
              pushQueue = listener;
              return () => {
                pushQueue = null;
              };
            },
          }),
        }));
        jest.doMock('../lib/window-send', () => ({
          sendToWindow: (
            _window: unknown,
            channel: string,
            payload: unknown,
          ): void => {
            sends.push({ channel, payload });
          },
        }));
        const electron: typeof ElectronModule = await import('electron');
        jest
          .spyOn(electron.BrowserWindow, 'getAllWindows')
          .mockReturnValue([new electron.BrowserWindow()]);
        const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
        const { registerCodeGraphHandlers } = await import('../ipc/code-graph');
        registerCodeGraphHandlers({ dispatcher, resolveCaller: () => CALLER });
        channels = {
          get: IPC_CHANNELS.codeGraphGetGenerationQueue,
          reorder: IPC_CHANNELS.codeGraphReorderGenerationQueue,
          changed: IPC_CHANNELS.codeGraphGenerationQueueChanged,
        };
      });
    } finally {
      jest.dontMock('../ipc/register');
      jest.dontMock('../code-graph/merged-generation-queue');
      jest.dontMock('../lib/window-send');
    }
    if (channels === null) throw new Error('code graph handlers did not load');
    const { get, reorder, changed } = channels;
    const read = handlers.get(get);
    const move = handlers.get(reorder);
    if (!read || !move) throw new Error('queue handlers were not registered');

    const snapshot = {
      revision: 7,
      entries: [
        {
          id: 'item-running',
          scope: 'worktree',
          workspaceIds: ['workspace-1'],
          workspaceLabel: 'Workspace',
          worktreeId: 'worktree-1',
          label: 'Worktree one',
          trigger: 'agent',
          queuedAt: Date.parse('2026-12-07T00:00:00.000Z'),
          startedAt: Date.parse('2026-12-07T00:00:01.000Z'),
          status: 'running',
          reorderable: false,
        },
        {
          id: 'item-queued',
          scope: 'workspace-shadow',
          workspaceIds: ['workspace-1'],
          repositoryId: 'repository-1',
          trigger: 'first-build',
          queuedAt: Date.parse('2026-12-07T00:00:02.000Z'),
          startedAt: null,
          status: 'queued',
          reorderable: true,
        },
      ],
    };
    await expect(read({})).resolves.toEqual(snapshot);
    await expect(
      move({}, { revision: 7, orderedQueuedEntryIds: ['item-queued'] }),
    ).resolves.toEqual({ ...snapshot, revision: 8 });
    // A malformed reorder is still refused before the worker is asked.
    await expect(move({}, { revision: 'seven' })).resolves.toEqual({
      ok: false,
      code: 'invalid-request',
      message: 'The queue reorder request is invalid.',
    });
    expect(calls).toEqual([
      {
        name: 'worker.codeGraph.buildQueue.get',
        params: {},
        grants: [WORKER_CODE_GRAPH_GRANTS.read],
      },
      {
        name: 'worker.codeGraph.buildQueue.update',
        params: { expectedRevision: 7, orderedQueueItemIds: ['item-queued'] },
        grants: [WORKER_CODE_GRAPH_GRANTS.write],
      },
    ]);

    // The pushed snapshot carries the whole queue too.
    if (pushQueue === null) throw new Error('queue broadcast not installed');
    const push: (queue: WorkerCodeGraphBuildQueue) => void = pushQueue;
    push(QUEUE);
    expect(sends).toEqual([{ channel: changed, payload: snapshot }]);
  });
});

describe('CAN-9905: core-daemon serves the generation queue', () => {
  // S3: `worker.codeGraph.buildQueue.get` is a daemon query on Electron
  // main's code-graph session, and reorder and cancel go to the daemon
  // directly. Electron main appends only its own placeholder builds
  // (plan-explore and code-review, Ruling 08:25 Q5). With no daemon the queue
  // fails closed (Q3); the revision is main's own counter, so a restarted
  // daemon whose revisions start again never takes a stale reorder (Q8); and
  // a queue over 1,000 items is cut to 1,000, keeping the cut tail on reorder
  // (Q9).
  type MergedModule = typeof MergedGenerationQueueModule;
  type QueueWorkerModule = typeof CodeGraphRuntimeModule;
  type ClientModule = typeof CoreClientModule;
  const BUILD_RUNNER_MODULE = '../code-graph/build-runner';

  interface Loaded {
    merged: MergedModule;
    worker: QueueWorkerModule;
    client: ClientModule;
  }

  async function load(): Promise<Loaded> {
    let loaded: Loaded | null = null;
    try {
      await jest.isolateModulesAsync(async () => {
        // Electron main's scheduler is the in-memory local half below.
        jest.doMock(BUILD_RUNNER_MODULE, () => ({
          getCodeGraphBuildQueueStatus: (): {
            revision: number;
            entries: never[];
          } => ({ revision: 0, entries: [] }),
          reorderCodeGraphGenerationQueue: (): { revision: number } => ({
            revision: 0,
          }),
          cancelCodeGraphQueueItem: (): Promise<null> => Promise.resolve(null),
          setCodeGraphGenerationQueueListener: (): void => undefined,
        }));
        loaded = {
          merged: await import('../code-graph/merged-generation-queue'),
          worker: await import('@canopy/core-runtime/node/code-graph'),
          client: await import('@canopy/core-client'),
        };
      });
    } finally {
      jest.dontMock(BUILD_RUNNER_MODULE);
    }
    if (loaded === null) throw new Error('the generation queue did not load');
    return loaded;
  }

  const item = (
    queueItemId: string,
    state: 'queued' | 'running',
    workspaceId = 'workspace-1',
  ): WorkerCodeGraphBuildQueue['items'][number] => ({
    queueItemId,
    graphScope: 'worktree',
    workspaceIds: [workspaceId],
    worktreeId: 'worktree-1',
    repositoryId: null,
    workspaceLabel: null,
    label: null,
    trigger: 'manual',
    priority: 'worktree',
    state,
    reorderable: state === 'queued',
    enqueuedAt: '2026-12-14T00:00:00.000Z',
    startedAt: state === 'running' ? '2026-12-14T00:00:01.000Z' : null,
    timing: { queueWaitMs: 1000, runningMs: state === 'running' ? 7 : null },
  });

  const queuedIds = (queue: WorkerCodeGraphBuildQueue): string[] =>
    queue.items
      .filter((entry) => entry.state === 'queued')
      .map((entry) => entry.queueItemId);

  // Keep the production platform gates, dispatcher adapters and both stream
  // observers together. Only the leased connection stands in for core-daemon.
  describe('CAN-9912 desktop code graph session', () => {
    let platform: 'darwin' | 'linux' | 'win32';
    const scope = { workspaceId: 'workspace-1', worktreeId: 'worktree-1' };
    const target = {
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
    };
    const query = jest.fn();
    const instruction = jest.fn();
    const noop = (): void => undefined;
    const subscribe = (): (() => void) => noop;
    const openStream = jest
      .fn()
      .mockResolvedValue({ onFrame: subscribe, close: noop });
    let connection: AbortController;
    const get = jest.fn();
    const noLocalWorker = jest.fn((): never => {
      throw new Error('Unexpected in-process graph work');
    });
    const idempotencyKey: unknown = expect.stringMatching(/.+/);
    const keyed = { metadata: { idempotencyKey } };
    let reads: typeof GraphReadsModule;
    let builds: typeof GraphBuildsModule;
    let route: typeof DaemonCodeGraphRouteModule;
    let queue: MergedGenerationQueueModule.MergedGenerationQueue;
    let dispose: () => void;

    beforeAll(async () => {
      const mocks = [
        '@canopy/core-platform',
        '../canopy-runtime/desktop-runtime',
        '../canopy-runtime/daemon-route-telemetry',
        BUILD_RUNNER_MODULE,
        '../lib/code-graph-availability',
        '../canopy-runtime/electron-daemon-health',
        '../canopy-runtime/electron-daemon-access',
      ];
      try {
        await jest.isolateModulesAsync(async () => {
          // The test dispatchers replace the full desktop runtime and main's
          // scheduler has no placeholder builds to merge into the queue.
          jest.doMock('../canopy-runtime/desktop-runtime', () => ({
            getActiveDesktopRuntimeIfAccepting: (): null => null,
          }));
          jest.doMock('../canopy-runtime/daemon-route-telemetry', () => ({
            recordDaemonRoute: noop,
          }));
          jest.doMock(BUILD_RUNNER_MODULE, () => ({
            getCodeGraphBuildQueueStatus: (): {
              revision: number;
              entries: never[];
            } => ({ revision: 0, entries: [] }),
            setCodeGraphGenerationQueueListener: noop,
          }));
          jest.doMock('@canopy/core-platform', () => ({
            ...jest.requireActual<object>('@canopy/core-platform'),
            hostPlatformOperatingSystem: (): typeof platform => platform,
          }));
          jest.doMock('../lib/code-graph-availability', () => ({
            isCodeGraphAvailableForWorkspace: (): boolean => true,
          }));
          jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
            getElectronDaemonHealth: jest.fn().mockReturnValue({
              isLatched: (): boolean => false,
              setConsumerEnabled: noop,
            }),
          }));
          jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
            getElectronDaemonFilesContext: jest.fn().mockResolvedValue({
              authorityId: 'graph-owner',
            }),
            getElectronDaemonConnections: (): { get: typeof get } => ({ get }),
            onElectronDaemonLeaseActive: subscribe,
          }));
          await import('../canopy-runtime/daemon-code-graph-reads-cutover');
          route = await import('../code-graph/daemon-code-graph-route');
          reads = await import('../code-graph/graph-reads');
          builds = await import('../code-graph/graph-builds');
          const { installCodeGraphReadDispatcherForTests } =
            await import('./helpers/code-graph-read-dispatcher');
          const { createWorkerCodeGraphReadAdapter } =
            await import('../canopy-runtime/worker-code-graph-read-adapter');
          const uninstall = installCodeGraphReadDispatcherForTests(
            createWorkerCodeGraphReadAdapter(noLocalWorker),
          );
          const { createCanopyDispatcher } =
            await import('@canopy/core-runtime');
          const {
            WORKER_CODE_GRAPH_QUERY_DEFINITIONS,
            WORKER_CODE_GRAPH_INSTRUCTION_DEFINITIONS,
          } = await import('@canopy/protocol/canopy-core');
          const { createWorkerCodeGraphAdapter } =
            await import('../canopy-runtime/worker-code-graph-adapter');
          const { getDesktopGenerationQueue } =
            await import('../code-graph/merged-generation-queue');
          queue = getDesktopGenerationQueue();
          const adapter = createWorkerCodeGraphAdapter(noLocalWorker, () =>
            Promise.resolve(queue),
          );
          builds.setCodeGraphBuildDispatcherForTests(
            createCanopyDispatcher({
              profile: 'worker',
              definitions: {
                queries: WORKER_CODE_GRAPH_QUERY_DEFINITIONS,
                instructions: WORKER_CODE_GRAPH_INSTRUCTION_DEFINITIONS,
                streams: {},
              },
              handlers: {
                queries: adapter.queries,
                instructions: adapter.instructions,
                streams: {},
              },
            }),
          );
          const { getDaemonCodeGraphQueue } =
            await import('../canopy-runtime/daemon-code-graph-queue');
          const { closeDaemonCodeGraphBuildStatus } =
            await import('../code-graph/daemon-code-graph-build-status');
          dispose = (): void => {
            uninstall();
            builds.setCodeGraphBuildDispatcherForTests(null);
            getDaemonCodeGraphQueue().close();
            closeDaemonCodeGraphBuildStatus();
          };
        });
      } finally {
        for (const name of mocks) jest.dontMock(name);
      }
    });
    afterAll(() => dispose?.());
    describe.each(['darwin', 'linux', 'win32'] as const)('on %s', (os) => {
      beforeEach(() => {
        platform = os;
        expect(route.DAEMON_CODE_GRAPH_PLATFORMS[os]).toBe(true);
        connection = new AbortController();
        get.mockReset().mockResolvedValue({
          lease: { state: 'active' },
          client: {
            signal: connection.signal,
            query,
            instruction,
            openStream,
          },
        });
        openStream.mockClear();
        query.mockReset();
        instruction.mockReset();
        noLocalWorker.mockClear();
      });
      afterEach(() => {
        connection.abort();
        expect(noLocalWorker).not.toHaveBeenCalled();
        expect(get).toHaveBeenCalledWith(
          expect.objectContaining({
            interfaceKind: 'desktop',
            clientInstanceId: 'electron-main:code-graph',
            authorityId: 'graph-owner',
            grants: [
              WORKER_CODE_GRAPH_GRANTS.read,
              WORKER_CODE_GRAPH_GRANTS.write,
            ],
          }),
          expect.anything(),
        );
      });

      it('sends worker.codeGraph.status.get for the selected worktree', async () => {
        const state = { presence: 'present', buildState: 'running' };
        query.mockResolvedValue(state);
        await expect(
          reads.readWorktreeCodeGraphStatus(target),
        ).resolves.toEqual(state);
        expect(query.mock.calls).toEqual([
          ['worker.codeGraph.status.get', { scope }],
        ]);
      });

      it('sends worker.codeGraph.languages.validate for steering checks', async () => {
        const answer = { config: 'absent', languages: [], diagnostics: [] };
        query.mockResolvedValue(answer);
        await expect(
          reads.validateWorktreeCodeGraphLanguages(target),
        ).resolves.toEqual(answer);
        expect(query.mock.calls).toEqual([
          ['worker.codeGraph.languages.validate', { scope }],
        ]);
      });

      it('sends worker.codeGraph.query with the agent read intact', async () => {
        const read = { kind: 'calls', calls: [{ method: 'status' }] } as const;
        const answer = {
          presence: 'present',
          buildState: 'idle',
          result: { kind: 'calls', value: [42] },
        };
        query.mockResolvedValue(answer);
        await expect(
          reads.readAgentWorktreeCodeGraph(target, 'query', read),
        ).resolves.toEqual(answer);
        expect(query.mock.calls).toEqual([
          ['worker.codeGraph.query', { scope, queryKind: 'query', read }],
        ]);
      });

      it('sends a verified worker.codeGraph.build for the agent', async () => {
        const answer: WorkerCodeGraphBuildResult = {
          kind: 'worktree',
          filesScanned: 1,
          filesParsed: 1,
          filesUnchanged: 0,
          filesSkipped: 0,
          filesRemoved: 0,
          parseFailures: 0,
          symbolCount: 2,
          edgeCount: 1,
          durationMs: 5,
          lastBuildAt: null,
          derivedPending: false,
          customLanguageDiagnostics: null,
          derivedWarnings: null,
        };
        instruction.mockResolvedValue(answer);
        await expect(
          builds.buildWorktreeCodeGraphForAgent(target),
        ).resolves.toEqual(answer);
        expect(instruction.mock.calls).toEqual([
          [
            'worker.codeGraph.build',
            {
              graphScope: {
                kind: 'worktree',
                ...scope,
                mode: 'verified',
                requestedBy: 'agent',
              },
            },
            keyed,
          ],
        ]);
      });

      it('drains worker.codeGraph.builds.cancel even without a remembered build', async () => {
        const cold = { ...scope, worktreeId: 'after-restart' };
        instruction.mockResolvedValue({ canceled: 1 });
        await route.drainDaemonCodeGraphWorktree(
          cold.workspaceId,
          cold.worktreeId,
        );
        expect(instruction.mock.calls).toEqual([
          ['worker.codeGraph.builds.cancel', cold, keyed],
        ]);
      });

      const first = item('first', 'queued');
      const second = item('second', 'queued');
      const initial = { revision: 17, items: [first, second] };
      it('reads worker.codeGraph.buildQueue.get before the first stream frame', async () => {
        query.mockResolvedValue(initial);
        expect(queuedIds(await queue.queue())).toEqual(['first', 'second']);
        expect(query.mock.calls).toEqual([
          ['worker.codeGraph.buildQueue.get', {}],
        ]);
      });

      it('sends worker.codeGraph.buildQueue.update with the daemon revision', async () => {
        query.mockResolvedValue(initial);
        instruction.mockResolvedValue({ revision: 18, items: [second, first] });
        const { revision } = await queue.queue();
        const orderedQueueItemIds = ['second', 'first'];
        expect(
          queuedIds(await queue.reorder(revision, orderedQueueItemIds)),
        ).toEqual(orderedQueueItemIds);
        expect(instruction.mock.calls).toEqual([
          [
            'worker.codeGraph.buildQueue.update',
            { expectedRevision: 17, orderedQueueItemIds },
            keyed,
          ],
        ]);
      });

      it('sends worker.codeGraph.build.cancel for one queue item', async () => {
        const answer = { queueItemId: 'first', canceledState: 'queued' };
        instruction.mockResolvedValue(answer);
        await expect(queue.cancel('first')).resolves.toEqual(answer);
        expect(instruction.mock.calls).toEqual([
          ['worker.codeGraph.build.cancel', { queueItemId: 'first' }, keyed],
        ]);
      });

      it.each([
        'worker.codeGraph.events',
        'worker.codeGraph.buildQueue.events',
      ])(
        'opens %s once on the same live session as the queue read',
        async (operation) => {
          query.mockResolvedValue(initial);
          await queue.queue();
          expect(openStream).toHaveBeenCalledWith(operation, { cursor: null });
          expect(openStream).toHaveBeenCalledTimes(2);
          expect(get).toHaveBeenCalledTimes(1);
        },
      );
    });
  });

  /** A daemon connection serving its own queue, recording each call. */
  function daemon(
    loaded: Loaded,
    initial: WorkerCodeGraphBuildQueue,
  ): {
    readonly client: Parameters<
      MergedModule['createMergedGenerationQueue']
    >[0]['connect'] extends () => Promise<infer Client>
      ? Client
      : never;
    readonly state: { queue: WorkerCodeGraphBuildQueue };
    readonly calls: Array<{ name: string; params: unknown }>;
  } {
    const { CanopyClientError } = loaded.client;
    const refusal = (
      error: ReturnType<QueueWorkerModule['codeGraphQueueChangedError']>,
    ): Promise<never> => Promise.reject(new CanopyClientError(error.payload));
    const state = { queue: initial };
    const calls: Array<{ name: string; params: unknown }> = [];
    const client = {
      signal: new AbortController().signal,
      openStream: (): Promise<never> =>
        Promise.reject(new Error('Unknown stream')),
      query: (
        name: string,
        params: unknown,
      ): Promise<WorkerCodeGraphBuildQueue> => {
        calls.push({ name, params });
        return Promise.resolve(state.queue);
      },
      instruction: (
        name: string,
        params: unknown,
      ): Promise<
        WorkerCodeGraphBuildQueue | WorkerCodeGraphBuildCancelResult
      > => {
        calls.push({ name, params });
        if (name === 'worker.codeGraph.buildQueue.update') {
          const update = params as WorkerCodeGraphBuildQueueUpdateParams;
          if (update.expectedRevision !== state.queue.revision)
            return refusal(loaded.worker.codeGraphQueueChangedError());
          const byId = new Map(
            state.queue.items.map((entry) => [entry.queueItemId, entry]),
          );
          state.queue = {
            revision: state.queue.revision + 1,
            items: [
              ...state.queue.items.filter((entry) => entry.state !== 'queued'),
              ...update.orderedQueueItemIds.flatMap((id) => {
                const entry = byId.get(id);
                return entry === undefined ? [] : [entry];
              }),
            ],
          };
          return Promise.resolve(state.queue);
        }
        const { queueItemId } = params as WorkerCodeGraphBuildCancelParams;
        const held = state.queue.items.find(
          (entry) => entry.queueItemId === queueItemId,
        );
        if (held === undefined)
          return refusal(loaded.worker.codeGraphQueueItemNotFoundError());
        return Promise.resolve({ queueItemId, canceledState: held.state });
      },
    } as never;
    return { client, state, calls };
  }

  /** Electron main's own scheduler half, holding only placeholder builds. */
  function local(initial: WorkerCodeGraphBuildQueue): {
    readonly half: Parameters<
      MergedModule['createMergedGenerationQueue']
    >[0]['local'];
    readonly calls: string[];
  } {
    let queue = initial;
    const calls: string[] = [];
    return {
      calls,
      half: {
        queue: () => queue,
        reorder: (expectedRevision, ordered) => {
          calls.push(`reorder ${expectedRevision} ${ordered.join(',')}`);
          queue = { ...queue, revision: queue.revision + 1 };
          return { ok: true, queue };
        },
        cancel: (queueItemId) => {
          calls.push(`cancel ${queueItemId}`);
          const held = queue.items.find(
            (entry) => entry.queueItemId === queueItemId,
          );
          return Promise.resolve(
            held === undefined
              ? null
              : { queueItemId, canceledState: held.state },
          );
        },
      },
    };
  }

  const PLACEHOLDER = PLAN_EXPLORE_CHAT_PROJECT_ID;

  it("get, reorder and cancel answer the daemon's queue, with main's placeholder builds appended", async () => {
    const loaded = await load();
    const main = local({
      revision: 3,
      items: [
        item('main-running', 'running', PLACEHOLDER),
        item('main-queued', 'queued', PLACEHOLDER),
        // Only placeholder builds stay in main; anything else is not shown.
        item('main-stray', 'queued'),
      ],
    });
    const core = daemon(loaded, {
      revision: 5,
      items: [
        item('daemon-running', 'running'),
        item('daemon-1', 'queued'),
        item('daemon-2', 'queued'),
      ],
    });
    const merged = loaded.merged.createMergedGenerationQueue({
      local: main.half,
      daemon: createDaemonCodeGraphQueueSource(),
      connect: () => Promise.resolve(core.client),
    });

    const queue = await merged.queue();
    // The daemon's items exactly as it answered them, then main's.
    expect(queue.items).toEqual([
      item('daemon-running', 'running'),
      item('main-running', 'running', PLACEHOLDER),
      item('daemon-1', 'queued'),
      item('daemon-2', 'queued'),
      item('main-queued', 'queued', PLACEHOLDER),
    ]);
    expect(core.calls).toEqual([
      { name: 'worker.codeGraph.buildQueue.get', params: {} },
    ]);

    // The desktop dispatcher's query is the daemon's answer.
    const { createWorkerCodeGraphAdapter } =
      await import('../canopy-runtime/worker-code-graph-adapter');
    const adapter = createWorkerCodeGraphAdapter(
      () => Promise.reject(new Error('main builds nothing here')),
      () => Promise.resolve(merged),
    );
    await expect(
      adapter.queries['worker.codeGraph.buildQueue.get']({}, {} as never),
    ).resolves.toEqual(queue);

    core.calls.length = 0;
    const reordered = await merged.reorder(queue.revision, [
      'main-queued',
      'daemon-2',
      'daemon-1',
    ]);
    expect(core.calls).toEqual([
      { name: 'worker.codeGraph.buildQueue.get', params: {} },
      {
        name: 'worker.codeGraph.buildQueue.update',
        params: {
          expectedRevision: 5,
          orderedQueueItemIds: ['daemon-2', 'daemon-1'],
        },
      },
    ]);
    // Main's own order did not change, so main's scheduler is not asked.
    expect(main.calls).toEqual([]);
    expect(queuedIds(reordered)).toEqual([
      'daemon-2',
      'daemon-1',
      'main-queued',
    ]);

    core.calls.length = 0;
    await expect(merged.cancel('daemon-1')).resolves.toEqual({
      queueItemId: 'daemon-1',
      canceledState: 'queued',
    });
    await expect(merged.cancel('main-queued')).resolves.toEqual({
      queueItemId: 'main-queued',
      canceledState: 'queued',
    });
    expect(core.calls).toEqual([
      {
        name: 'worker.codeGraph.build.cancel',
        params: { queueItemId: 'daemon-1' },
      },
    ]);
    expect(main.calls).toEqual(['cancel main-queued']);
    await expect(merged.cancel('nobody')).rejects.toMatchObject({
      payload: { code: 'worker.codeGraph.queueItemNotFound' },
    });
  });

  it('daemon unreachable: get answers queueUnavailable, reorder queueChanged, cancel queueUnavailable', async () => {
    const loaded = await load();
    const main = local({
      revision: 1,
      items: [item('main-queued', 'queued', PLACEHOLDER)],
    });
    const merged = loaded.merged.createMergedGenerationQueue({
      local: main.half,
      daemon: createDaemonCodeGraphQueueSource(),
      connect: () =>
        Promise.reject(new Error('Desktop daemon is unreachable.')),
    });
    // Main's placeholder builds alone are never shown as the whole queue.
    await expect(merged.queue()).rejects.toMatchObject({
      payload: { code: 'worker.codeGraph.queueUnavailable' },
    });
    await expect(merged.reorder(1, ['main-queued'])).rejects.toMatchObject({
      payload: { code: 'worker.codeGraph.queueChanged' },
    });
    await expect(merged.cancel('daemon-1')).rejects.toMatchObject({
      payload: { code: 'worker.codeGraph.queueUnavailable' },
    });
    // Main's own placeholder build still cancels where it runs.
    await expect(merged.cancel('main-queued')).resolves.toEqual({
      queueItemId: 'main-queued',
      canceledState: 'queued',
    });
    expect(main.calls).toEqual(['cancel main-queued']);
  });

  it('a queue over 1,000 items projects 1,000 and a reorder keeps the cut tail', async () => {
    const loaded = await load();
    const { WorkerCodeGraphBuildQueueSchema } =
      await import('@canopy/protocol/canopy-core');
    const entry = (
      id: string,
      status: 'queued' | 'running',
    ): CodeGraphRuntimeModule.CodeGraphSchedulerQueueEntry => ({
      id,
      scope: 'worktree',
      workspaceIds: ['workspace-1'],
      worktreeId: id,
      trigger: 'manual',
      queuedAt: 0,
      startedAt: status === 'running' ? 1 : null,
      status,
      reorderable: status === 'queued',
      priority: 'worktree',
    });
    const queued = Array.from({ length: 1_004 }, (_, index) =>
      entry(`queued-${index}`, 'queued'),
    );
    const reorders: string[][] = [];
    const worker = loaded.worker.createCodeGraphBuildQueueWorker(
      {
        build: () => Promise.reject(new Error('not used')),
        queueStatus: () => ({
          revision: 9,
          entries: [entry('running', 'running'), ...queued],
        }),
        reorderQueue: (request) => {
          reorders.push(request.orderedQueuedEntryIds);
          return { revision: 10 };
        },
        cancelQueueItem: () => Promise.resolve(null),
        cancelWorktree: () => Promise.resolve(0),
      },
      () => 2,
    );
    const queue = worker.queue();
    expect(queue.items).toHaveLength(1_000);
    expect(WorkerCodeGraphBuildQueueSchema.safeParse(queue).success).toBe(true);
    const visible = queuedIds(queue);
    expect(visible).toHaveLength(999);
    expect(worker.reorder(9, [...visible].reverse()).ok).toBe(true);
    expect(reorders).toEqual([
      [
        ...[...visible].reverse(),
        'queued-999',
        'queued-1000',
        'queued-1001',
        'queued-1002',
        'queued-1003',
      ],
    ]);

    // The merged view cuts at 1,000 too, and keeps main's cut tail in place.
    const main = local({
      revision: 1,
      items: [item('main-queued', 'queued', PLACEHOLDER)],
    });
    const core = daemon(loaded, {
      revision: 9,
      items: [
        item('daemon-running', 'running'),
        ...Array.from({ length: 999 }, (_, index) =>
          item(`daemon-${index}`, 'queued'),
        ),
      ],
    });
    const merged = loaded.merged.createMergedGenerationQueue({
      local: main.half,
      daemon: createDaemonCodeGraphQueueSource(),
      connect: () => Promise.resolve(core.client),
    });
    const view = await merged.queue();
    expect(view.items).toHaveLength(1_000);
    expect(
      view.items.some((entry) => entry.queueItemId === 'main-queued'),
    ).toBe(false);
    await merged.reorder(view.revision, [...queuedIds(view)].reverse());
    expect(main.calls).toEqual([]);
  });

  it("main's runner admits only worktree graph writes, and refuses them once core-daemon owns the store", async () => {
    // CAN-6985: workspace base graphs build in core-daemon only, so no key
    // of main's scheduler is exempt from the worktree_code_graph admission.
    const decisions: string[] = [];
    let runner: typeof BuildRunnerModule | null = null;
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('@canopy/core-runtime/storage', () => ({
          ...jest.requireActual<typeof CoreStorageModule>(
            '@canopy/core-runtime/storage',
          ),
          evaluateStorageWrite: (
            namespace: string,
            writer: string,
          ): { allowed: false; reason: string } => {
            decisions.push(`${namespace} ${writer}`);
            return { allowed: false, reason: 'core-daemon owns it' };
          },
        }));
        runner = await import('../code-graph/build-runner');
      });
    } finally {
      jest.dontMock('@canopy/core-runtime/storage');
    }
    if (runner === null) throw new Error('the build runner did not load');
    const { runCodeGraphWorkerBuild, requestCodeGraphSummaryRepair } =
      runner as typeof BuildRunnerModule;
    for (const key of [`${PLACEHOLDER}/worktree-1`, 'base:/repo'])
      await expect(
        runCodeGraphWorkerBuild(key, {} as never),
      ).rejects.toMatchObject({ reason: 'unavailable' });
    await expect(
      requestCodeGraphSummaryRepair({ key: 'base:/repo' } as never),
    ).resolves.toMatchObject({ ok: false, reason: 'unavailable' });
    expect(decisions).toEqual(
      Array.from({ length: 3 }, () => 'worktree_code_graph utility_process'),
    );
  });

  it('a restarted daemon never accepts a reorder at a pre-restart revision', async () => {
    const loaded = await load();
    const main = local({ revision: 0, items: [] });
    const before = daemon(loaded, {
      revision: 4,
      items: [item('before-1', 'queued'), item('before-2', 'queued')],
    });
    // The restarted daemon's revisions started again and reached the same one.
    const after = daemon(loaded, {
      revision: 4,
      items: [item('after-1', 'queued'), item('after-2', 'queued')],
    });
    let current = before;
    const merged = loaded.merged.createMergedGenerationQueue({
      local: main.half,
      daemon: createDaemonCodeGraphQueueSource(),
      connect: () => Promise.resolve(current.client),
    });
    const seen = await merged.queue();
    current = after;
    await expect(
      merged.reorder(seen.revision, ['before-2', 'before-1']),
    ).rejects.toMatchObject({
      payload: { code: 'worker.codeGraph.queueChanged' },
    });
    expect(
      after.calls.filter(
        (call) => call.name === 'worker.codeGraph.buildQueue.update',
      ),
    ).toEqual([]);
    const fresh = await merged.queue();
    expect(fresh.revision).toBeGreaterThan(seen.revision);
  });
});

describe('CAN-9281: the daemon generation queue follows its lease', () => {
  // CAN-9281: the daemon's half of Electron main's merged generation queue
  // opens its stream again once a lease is next active, whether the lease
  // reconnected onto another connection or the daemon ended the stream on the
  // same one. A refused stream stays refused, and nothing opens after close.
  type QueueFrame = CanopyClientStreamFrame<
    WorkerCodeGraphBuildQueueEventsItem,
    unknown
  >;
  type QueueClient = DaemonCodeGraphQueueSession['client'];

  /** A connection the source can open the queue stream on. */
  interface QueueConnection {
    readonly client: QueueClient;
    /** How many times the source opened the stream on this connection. */
    opened(): number;
    /** The streams the source opened on this connection, in order. */
    streams(): string[];
    queue(revision: number): void;
    /** The daemon ends the stream, as it does when the lease ends. */
    end(): void;
    /** Drops the connection, as a closed socket does. */
    drop(): void;
  }

  /** A daemon session whose lease can drop and reconnect onto another connection. */
  interface LeaseSession {
    readonly session: DaemonCodeGraphQueueSession;
    /** Drops the connection and leaves the lease reconnecting. */
    dropAndReconnect(): void;
    /** The lease adopts another connection and acquires on it. */
    adopt(next: QueueConnection): void;
    /** The acquire answered: the lease is active on the adopted connection. */
    activate(): void;
  }

  const sources: DaemonCodeGraphQueueSource[] = [];

  afterEach(() => {
    for (const source of sources.splice(0)) source.close();
  });

  function newSource(): DaemonCodeGraphQueueSource {
    const source = createDaemonCodeGraphQueueSource();
    sources.push(source);
    return source;
  }

  async function flushQueueTicks(): Promise<void> {
    for (let i = 0; i < 5; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  const queueAt = (revision: number): WorkerCodeGraphBuildQueue => ({
    revision,
    items: [],
  });

  function queueConnection(
    options: { refuse?: boolean; log?: string[] } = {},
  ): QueueConnection {
    const aborter = new AbortController();
    let listener: ((frame: QueueFrame) => void) | null = null;
    const streams: string[] = [];
    let sequence = 0;
    const cursor = (): { daemonEpoch: string; sequence: number } => ({
      daemonEpoch: 'epoch',
      sequence: (sequence += 1),
    });
    return {
      client: {
        signal: aborter.signal,
        openStream: (name) => {
          streams.push(name);
          if (options.refuse === true)
            return Promise.reject(new Error('Unknown stream'));
          return Promise.resolve({
            requestId: 'stream',
            openResult: {
              subscriptionId: 'subscription',
              acceptedCursor: null,
            },
            frames: {
              [Symbol.asyncIterator]: (): AsyncIterator<QueueFrame> => ({
                next: () => Promise.resolve({ done: true, value: undefined }),
              }),
            },
            onFrame: (next: (frame: QueueFrame) => void): (() => void) => {
              listener = next;
              return () => {
                listener = null;
              };
            },
            close: (): void => {
              options.log?.push('stream closed');
            },
          });
        },
        instruction: (): Promise<never> =>
          Promise.reject(new Error('Not used here.')),
      },
      opened: () => streams.length,
      streams: () => [...streams],
      queue: (revision): void => {
        listener?.({
          kind: 'item',
          cursor: cursor(),
          item: { queue: queueAt(revision) },
        });
      },
      end: (): void => {
        listener?.({
          kind: 'end',
          cursor: cursor(),
          outcome: 'completed',
          error: null,
        });
      },
      drop: (): void => aborter.abort(),
    };
  }

  function leaseSession(first: QueueConnection): LeaseSession {
    let current = first;
    const lease = { state: 'active' };
    return {
      session: {
        lease,
        get client() {
          return current.client;
        },
      },
      dropAndReconnect: (): void => {
        lease.state = 'reconnecting';
        current.drop();
      },
      adopt: (next): void => {
        current = next;
        lease.state = 'acquiring';
      },
      activate: (): void => {
        lease.state = 'active';
      },
    };
  }

  /** Lease-active listeners, as Electron main's daemon access keeps them. */
  function leaseActivations(log?: string[]): {
    readonly listeners: Set<() => void>;
    subscriptions(): number;
    readonly subscribe: (listener: () => void) => () => void;
    /** A lease is active again: every current listener runs. */
    fire(): void;
  } {
    const listeners = new Set<() => void>();
    let subscriptions = 0;
    return {
      listeners,
      subscriptions: () => subscriptions,
      subscribe: (listener) => {
        subscriptions += 1;
        listeners.add(listener);
        return () => {
          log?.push('unfollow');
          listeners.delete(listener);
        };
      },
      fire: (): void => {
        for (const listener of Array.from(listeners)) listener();
      },
    };
  }

  it('opens on the adopted connection only once its lease is active, in reconnect order', async () => {
    const source = newSource();
    const first = queueConnection();
    const lease = leaseSession(first);
    source.observe(lease.session);
    await flushQueueTicks();
    first.queue(4);
    expect(source.current()).toEqual(queueAt(4));

    // A reach while the lease reconnects, then while it acquires on the
    // adopted connection: neither opens anything.
    lease.dropAndReconnect();
    source.observe(lease.session);
    await flushQueueTicks();
    expect(source.current()).toBeNull();
    const second = queueConnection();
    lease.adopt(second);
    source.observe(lease.session);
    await flushQueueTicks();
    expect(second.opened()).toBe(0);

    lease.activate();
    source.reattach();
    await flushQueueTicks();
    expect(first.opened()).toBe(1);
    expect(second.streams()).toEqual(['worker.codeGraph.buildQueue.events']);
    expect(source.client()).toBe(second.client);
    // A restarted daemon's revisions start again.
    second.queue(1);
    expect(source.current()).toEqual(queueAt(1));
  });

  it('opens an ended stream again on the same connection once a lease is next active', async () => {
    const source = newSource();
    const daemon = queueConnection();
    const lease = leaseSession(daemon);
    source.observe(lease.session);
    await flushQueueTicks();
    daemon.queue(2);
    daemon.end();
    await flushQueueTicks();
    expect(source.current()).toBeNull();
    source.observe(lease.session);
    await flushQueueTicks();
    expect(daemon.opened()).toBe(1);

    source.reattach();
    await flushQueueTicks();
    expect(daemon.opened()).toBe(2);
    expect(source.client()).toBe(daemon.client);
    daemon.queue(3);
    expect(source.current()).toEqual(queueAt(3));
  });

  it('keeps a refused stream refused on that connection after a lease is next active', async () => {
    const source = newSource();
    const daemon = queueConnection({ refuse: true });
    source.observe(leaseSession(daemon).session);
    await flushQueueTicks();
    source.reattach();
    await flushQueueTicks();
    expect(daemon.opened()).toBe(1);
    expect(source.client()).toBeNull();
    expect(source.current()).toBeNull();
  });

  it('opens nothing once closed', async () => {
    const source = newSource();
    const daemon = queueConnection();
    const lease = leaseSession(daemon);
    source.observe(lease.session);
    await flushQueueTicks();
    daemon.queue(1);
    source.close();
    const other = queueConnection();
    source.reattach();
    source.observe(lease.session);
    source.observe(leaseSession(other).session);
    await flushQueueTicks();
    expect(daemon.opened()).toBe(1);
    expect(other.opened()).toBe(0);
    expect(source.client()).toBeNull();
    expect(source.current()).toBeNull();
  });

  it('follows lease activations once, and an activation opens the stream again', async () => {
    const source = newSource();
    const leases = leaseActivations();
    source.followLeases(leases.subscribe);
    source.followLeases(leases.subscribe);
    expect(leases.subscriptions()).toBe(1);
    expect(leases.listeners.size).toBe(1);

    // The daemon ends the stream as the lease ends, then the connection drops
    // and the lease reconnects onto another one.
    const first = queueConnection();
    const lease = leaseSession(first);
    source.observe(lease.session);
    await flushQueueTicks();
    first.end();
    lease.dropAndReconnect();
    const second = queueConnection();
    lease.adopt(second);
    await flushQueueTicks();
    expect(second.opened()).toBe(0);

    lease.activate();
    leases.fire();
    await flushQueueTicks();
    expect(second.opened()).toBe(1);
    expect(source.client()).toBe(second.client);
  });

  it('stops following lease activations before it closes, so a later activation opens nothing', async () => {
    const source = newSource();
    const log: string[] = [];
    const leases = leaseActivations(log);
    const daemon = queueConnection({ log });
    source.followLeases(leases.subscribe);
    source.observe(leaseSession(daemon).session);
    await flushQueueTicks();

    source.close();
    expect(log).toContain('stream closed');
    expect(log.indexOf('unfollow')).toBeLessThan(log.indexOf('stream closed'));
    expect(leases.listeners.size).toBe(0);
    leases.fire();
    await flushQueueTicks();
    expect(daemon.opened()).toBe(1);
  });
});

// CAN-9905 (Ruling 11:29): workspace base summaries are read by the daemon
// alone (CAN-5621). The renderer summary opens the route and overlays main's
// own base build state; with no daemon to answer it is explicitly unavailable.
describe('workspace base summaries on the daemon route (CAN-9905)', () => {
  const ROUTE_MODULE = '../code-graph/daemon-code-graph-route';
  const BUILD_RUNNER_MODULE = '../code-graph/build-runner';
  const BUILD_KEY = 'base:golden-base';
  const unreachable = new Error('The daemon could not be reached.');
  type WorkerCodeGraphQueryResult = Awaited<
    ReturnType<typeof DaemonCodeGraphRouteModule.queryCodeGraphInDaemon>
  >;
  const daemonAnswer: WorkerCodeGraphQueryResult = {
    presence: 'absent',
    buildState: 'idle',
    result: {
      kind: 'workspace-base-summary',
      value: {
        repositories: [
          {
            repoId: GOLDEN_REPO_ID,
            state: 'read',
            buildKey: BUILD_KEY,
            buildState: 'idle',
            published: false,
            behindCheckout: false,
            summary: { state: 'missing' },
          },
        ],
      },
    },
  };

  interface BaseSummaryRead {
    readonly summary: unknown;
    readonly daemonQueries: WorkerCodeGraphQueryParams[];
    readonly inProcessQueries: unknown[];
    readonly combinedBuildStates: string[];
    readonly routeCounters: Record<string, number>;
  }

  async function readBaseSummary(
    daemon: 'serve' | 'unreachable',
    workspaceId = 'golden',
  ): Promise<BaseSummaryRead> {
    const handlers = new Map<
      string,
      (event: unknown, raw: unknown) => Promise<unknown>
    >();
    const daemonQueries: WorkerCodeGraphQueryParams[] = [];
    const inProcessQueries: unknown[] = [];
    const combinedBuildStates: string[] = [];
    let summary: unknown;
    let routeCounters: Record<string, number> = {};
    // Main's read service, which serves no workspace base.
    const worker = createCodeGraphReadServiceWorker(
      createCodeGraphReadService({
        scheduler: {
          run: () => Promise.reject(new Error('no graph read runs here')),
        },
        dbPath: () => '',
        hasGraph: () => false,
        buildState: () => 'idle',
        worktreeRoot: () => '',
        repositories: () => Promise.resolve([]),
        resourcesDir: () => '',
        now: () => new Date(0),
      }),
    );
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock(ROUTE_MODULE, () => {
          const actual =
            jest.requireActual<typeof DaemonCodeGraphRouteModule>(ROUTE_MODULE);
          return {
            ...actual,
            createCodeGraphDaemonRoute: (): null => null,
            noteDaemonCodeGraphBuildSettled: (): void => undefined,
            noteDaemonCodeGraphFallback: (error: unknown): boolean =>
              error === unreachable,
            combinedCodeGraphBuildState: (
              main: Parameters<typeof actual.combinedCodeGraphBuildState>[0],
              inDaemon: Parameters<
                typeof actual.combinedCodeGraphBuildState
              >[1],
            ): ReturnType<typeof actual.combinedCodeGraphBuildState> => {
              combinedBuildStates.push(`${main}/${inDaemon}`);
              return actual.combinedCodeGraphBuildState(main, inDaemon);
            },
            queryCodeGraphInDaemon: (
              params: WorkerCodeGraphQueryParams,
            ): Promise<WorkerCodeGraphQueryResult> => {
              daemonQueries.push(params);
              return daemon === 'unreachable'
                ? Promise.reject(unreachable)
                : Promise.resolve(daemonAnswer);
            },
          };
        });
        // Main queued this base's build; the daemon that read it is idle.
        jest.doMock(BUILD_RUNNER_MODULE, () => ({
          ...jest.requireActual<Record<string, unknown>>(BUILD_RUNNER_MODULE),
          getCodeGraphSourceBuildState: (key: string): string =>
            key === BUILD_KEY ? 'queued' : 'idle',
        }));
        jest.doMock('../ipc/register', () => ({
          registerIpcHandler: (
            channel: string,
            handler: (event: unknown, raw: unknown) => Promise<unknown>,
          ): void => {
            handlers.set(channel, handler);
          },
        }));
        jest.doMock('../ipc/workspace-reads', () => ({
          readSidebarItemsForIpc: (): Promise<unknown[]> =>
            Promise.resolve([
              {
                id: 'golden',
                type: 'single-repo',
                name: 'Golden',
                repoPath: '/golden',
                worktrees: [],
              },
              { id: 'cowork', type: 'cowork', name: 'Cowork', worktrees: [] },
            ]),
        }));
        jest.doMock('../code-graph/merged-generation-queue', () => ({
          getDesktopGenerationQueue: (): {
            subscribe: () => () => void;
          } => ({
            subscribe: (): (() => void) => () => undefined,
          }),
        }));
        const { createWorkerCodeGraphReadAdapter: inProcessAdapter } =
          await import('../canopy-runtime/worker-code-graph-read-adapter');
        const { installCodeGraphReadDispatcherForTests: install } =
          await import('./helpers/code-graph-read-dispatcher');
        const counters =
          await import('@canopy/desktop-shared/node/work-counters');
        const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
        const { registerCodeGraphHandlers } = await import('../ipc/code-graph');
        const uninstall = install(
          inProcessAdapter(() =>
            Promise.resolve({
              ...worker,
              query: (params, signal) => {
                inProcessQueries.push(params);
                return worker.query(params, signal);
              },
            }),
          ),
        );
        counters.resetWorkCounters();
        try {
          registerCodeGraphHandlers({
            dispatcher: {} as WorkerCodeGraphDispatcher,
            resolveCaller: () => ({
              principalId: 'golden-renderer',
              clientInstanceId: 'golden-renderer',
              authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
              interfaceKind: 'desktop',
              grants: [WORKER_CODE_GRAPH_GRANTS.read],
            }),
          });
          const read = handlers.get(IPC_CHANNELS.codeGraphGetWorkspaceSummary);
          if (read === undefined)
            throw new Error('the workspace summary handler was not registered');
          summary = await read({ sender: {} }, { workspaceId });
          routeCounters = Object.fromEntries(
            Object.entries(counters.snapshotWorkCounters().route).filter(
              ([key]) => key.startsWith('codeGraph.'),
            ),
          );
        } finally {
          uninstall();
        }
      });
    } finally {
      for (const name of [
        ROUTE_MODULE,
        BUILD_RUNNER_MODULE,
        '../ipc/register',
        '../ipc/workspace-reads',
        '../code-graph/merged-generation-queue',
      ])
        jest.dontMock(name);
    }
    return {
      summary,
      daemonQueries,
      inProcessQueries,
      combinedBuildStates,
      routeCounters,
    };
  }

  // G-B2: the summary reaches the daemon, and main's queued base build
  // overlays the daemon's idle.
  it('reads the summary from the daemon with main build state overlaid', async () => {
    const read = await readBaseSummary('serve');
    expect(read.daemonQueries).toEqual([
      {
        scope: { kind: 'workspace_base', workspaceId: 'golden' },
        queryKind: 'ui-summary',
        read: { kind: 'summary' },
      },
    ]);
    expect(read.inProcessQueries).toEqual([]);
    expect(read.combinedBuildStates).toEqual(['queued/idle']);
    expect(read.summary).toMatchObject({
      scope: 'workspace-shadow',
      snapshotState: 'missing',
      buildState: 'queued',
    });
    expect(read.routeCounters).toEqual({ 'codeGraph.query.daemon.served': 1 });
  });

  // CAN-4738: main's base store registers the repo-shadow pin hooks; until
  // it loads, a pin is denied.
  it('registers the repo-shadow pin hooks when the base store loads', async () => {
    const shadowDir = mkdtempSync(path.join(tmpdir(), 'code-graph-pin-'));
    const input = {
      shadowDir,
      identity: {
        repoId: GOLDEN_REPO_ID,
        canonicalRepoRoot: shadowDir,
        customLanguagesFingerprint: '0'.repeat(64),
      },
    };
    try {
      await jest.isolateModulesAsync(async () => {
        const seeds = await import('@canopy/code-graph/host/base-seed');
        await expect(
          seeds.readAcceptedCodeGraphBaseForPin(input),
        ).resolves.toEqual({ state: 'unavailable' });
        await expect(
          seeds.drainCodeGraphBaseSeedsForPin(shadowDir),
        ).rejects.toThrow();
        await import('../lib/code-graph-base-store');
        await expect(
          seeds.readAcceptedCodeGraphBaseForPin(input),
        ).resolves.toEqual({ state: 'unprepared' });
        await expect(
          seeds.drainCodeGraphBaseSeedsForPin(shadowDir),
        ).resolves.toBeUndefined();
      });
    } finally {
      rmSync(shadowDir, { recursive: true, force: true });
    }
  });

  // CAN-9905 S1b: a cowork project has no bases. Its summary is refused as
  // not found before any daemon or in-process read, as on develop.
  it('refuses a cowork summary as not found without reading any base', async () => {
    const read = await readBaseSummary('serve', 'cowork');
    expect(read.daemonQueries).toEqual([]);
    expect(read.inProcessQueries).toEqual([]);
    expect(read.summary).toEqual({
      ok: false,
      code: 'invalid-request',
      message: 'Project not found.',
    });
    expect(read.routeCounters).toEqual({});
  });

  // G-B2: main serves no workspace base, so an unreachable daemon is an
  // explicit unavailable state, never an empty list.
  it('answers unavailable when the daemon cannot be reached', async () => {
    const read = await readBaseSummary('unreachable');
    expect(read.daemonQueries).toHaveLength(1);
    expect(read.inProcessQueries).toHaveLength(1);
    expect(read.summary).toEqual({
      ok: false,
      code: 'unavailable',
      message:
        "Project Code Graph summaries can't be read right now. Try again.",
    });
    expect(read.routeCounters).toEqual({
      'codeGraph.query.daemon.fallback': 1,
    });
  });
});

// CAN-9905 S1a: Electron main's base maintenance cadence (CAN-5619), pinned
// before the base builds move to core-daemon.
describe('CAN-9905: workspace base maintenance cadence', () => {
  const items = [
    {
      id: 'alpha',
      type: 'single-repo',
      name: 'Alpha',
      repoPath: '/alpha',
      worktrees: [],
    },
    {
      id: 'beta',
      type: 'multi-repo',
      name: 'Beta',
      sourceRepoPath: '/beta',
      repos: [{ id: 'api', name: 'api', repoPath: '/api' }],
      worktrees: [],
    },
    { id: 'gamma', type: 'cowork', name: 'Gamma', worktrees: [] },
  ];

  afterEach(() => {
    jest.useRealTimers();
    jest.dontMock('../lib/code-graph-availability');
  });

  it('cycles 10 s after start or a change, 15 min after a cycle, at once on reconcile, never after shutdown', async () => {
    jest.useFakeTimers();
    const runs: string[] = [];
    const cancels: string[] = [];
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../lib/code-graph-availability', () => ({
        isCodeGraphAvailableForWorkspace: (): boolean => true,
      }));
      const cadence = await import('../code-graph/base-maintenance-runs');
      type Runtime = Parameters<
        typeof cadence.setBaseMaintenanceRuntimeForTests
      >[0];
      cadence.setBaseMaintenanceRuntimeForTests({
        instruction: (): Promise<never> =>
          Promise.reject(new Error('no build runs here')),
        initiatedWork: {
          submit: (input: {
            scope: { workspaceId: string };
          }): Promise<{ disposition: 'skipped' }> => {
            runs.push(input.scope.workspaceId);
            return Promise.resolve({ disposition: 'skipped' });
          },
          cancelWhere: (
            _: unknown,
            cancel: { reason: string },
          ): Promise<number> => {
            cancels.push(cancel.reason);
            return Promise.resolve(0);
          },
        },
      } as unknown as Runtime);
      const sidebar = items as unknown as Parameters<
        typeof cadence.syncCodeGraphBaseRepositories
      >[0];
      try {
        // A sync before start schedules nothing; cowork has no bases.
        cadence.syncCodeGraphBaseRepositories(sidebar);
        await jest.advanceTimersByTimeAsync(60_000);
        expect(runs).toEqual([]);
        cadence.startCodeGraphBaseMaintenance();
        await jest.advanceTimersByTimeAsync(9_999);
        expect(runs).toEqual([]);
        await jest.advanceTimersByTimeAsync(1);
        expect(runs).toEqual(['alpha', 'beta']);
        // An unchanged sync keeps the cadence: 15 min, then 10 s.
        cadence.syncCodeGraphBaseRepositories(sidebar);
        await jest.advanceTimersByTimeAsync(15 * 60_000 + 9_999);
        expect(runs).toHaveLength(2);
        await jest.advanceTimersByTimeAsync(1);
        expect(runs).toHaveLength(4);
        // A changed repository reschedules 10 s out.
        const [first, ...rest] = sidebar;
        cadence.syncCodeGraphBaseRepositories([
          { ...first, repoPath: '/alpha-moved' } as typeof first,
          ...rest,
        ]);
        await jest.advanceTimersByTimeAsync(10_000);
        expect(runs).toHaveLength(6);
        // Availability changed: a cycle now.
        await cadence.reconcileCodeGraphBaseMaintenance();
        await jest.advanceTimersByTimeAsync(0);
        expect(runs).toHaveLength(8);
        await cadence.shutdownCodeGraphBaseMaintenance();
        expect(cancels).toEqual(['The app is shutting down.']);
        await jest.advanceTimersByTimeAsync(60 * 60_000);
        expect(runs).toHaveLength(8);
      } finally {
        cadence.setBaseMaintenanceRuntimeForTests(null);
      }
    });
  });
});

// CAN-9905 S1: every workspace base build (a refresh, maintenance or a
// summary repair) goes to core-daemon; main builds none, even as a fallback.
describe('CAN-9905: workspace base graphs build in core-daemon only', () => {
  const ROUTE_MODULE = '../code-graph/daemon-code-graph-route';
  const unreachable = new Error('The daemon could not be reached.');
  const scope = { kind: 'workspace_base', workspaceId: 'golden' } as const;
  const answer: WorkerCodeGraphBuildResult = {
    kind: 'workspace_base',
    repositories: [{ repositoryId: GOLDEN_REPO_ID, outcome: 'built' }],
  };

  type BaseExclusion = ReturnType<
    typeof DaemonCodeGraphRouteModule.selectDaemonCodeGraphForMainExclusion
  >;

  async function buildBase(
    daemon: 'serve' | 'unreachable',
    options: {
      /** Main's local route state for the base build: `null` sends it. */
      exclusion?: BaseExclusion;
      /** The requests sent, in order, as scope and idempotency key. */
      requests?: readonly {
        graphScope: WorkerCodeGraphBuildParams['graphScope'];
        key: string;
      }[];
    } = {},
  ): Promise<{
    sent: unknown[];
    inProcessLoads: number;
    outcome: unknown;
    outcomes: unknown[];
  }> {
    const sent: unknown[] = [];
    let inProcessLoads = 0;
    const outcomes: unknown[] = [];
    const requests = options.requests ?? [
      { graphScope: scope, key: 'golden-base-build' },
    ];
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock(ROUTE_MODULE, () => ({
          ...jest.requireActual<typeof DaemonCodeGraphRouteModule>(
            ROUTE_MODULE,
          ),
          createCodeGraphDaemonRoute: (): null => null,
          noteDaemonCodeGraphBuildSettled: (): void => undefined,
          noteDaemonCodeGraphFallback: (error: unknown): boolean =>
            error === unreachable,
          selectDaemonCodeGraphForMainExclusion: (): BaseExclusion =>
            options.exclusion ?? null,
          buildCodeGraphInDaemon: (
            graphScope: unknown,
          ): Promise<WorkerCodeGraphBuildResult> => {
            sent.push(graphScope);
            return daemon === 'serve'
              ? Promise.resolve(answer)
              : Promise.reject(unreachable);
          },
        }));
        const { createWorkerCodeGraphAdapter } =
          await import('../canopy-runtime/worker-code-graph-adapter');
        const adapter = createWorkerCodeGraphAdapter(
          () => {
            inProcessLoads += 1;
            return Promise.reject(new Error('main builds no base graph'));
          },
          () => Promise.reject(new Error('no queue is read here')),
        );
        for (const { graphScope, key } of requests)
          outcomes.push(
            await Promise.resolve(
              adapter.instructions['worker.codeGraph.build'](
                { graphScope },
                {
                  requestId: 'golden-base-build',
                  caller: {
                    principalId: 'golden-renderer',
                    clientInstanceId: 'golden-renderer',
                    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
                    interfaceKind: 'desktop',
                    grants: [WORKER_CODE_GRAPH_GRANTS.write],
                  },
                  metadata: { idempotencyKey: key },
                  signal: new AbortController().signal,
                },
              ),
            ).catch((error: unknown) => error),
          );
      });
    } finally {
      jest.dontMock(ROUTE_MODULE);
    }
    return { sent, inProcessLoads, outcome: outcomes[0], outcomes };
  }

  // R1-6
  it('code-graph:build-workspace answers from the daemon and main starts no base host', async () => {
    const built = await buildBase('serve');
    expect(built.sent).toEqual([scope]);
    expect(built.outcome).toEqual(answer);
    expect(built.inProcessLoads).toBe(0);
  });

  // R1-7
  it('daemon unreachable: build-workspace answers unavailable, no in-process base build', async () => {
    const built = await buildBase('unreachable');
    expect(built.sent).toEqual([scope]);
    expect(built.outcome).toMatchObject({
      payload: { code: 'worker.codeGraph.unavailable' },
    });
    expect(built.inProcessLoads).toBe(0);
  });

  it.each(['latched', 'platform'] as const)(
    'daemon %s: build-workspace answers unavailable without contacting the daemon',
    async (exclusion) => {
      const built = await buildBase('serve', { exclusion });
      expect(built.sent).toEqual([]);
      expect(built.outcome).toMatchObject({
        payload: { code: 'worker.codeGraph.unavailable' },
      });
      expect(built.inProcessLoads).toBe(0);
    },
  );

  it('a resent base build joins its key, and other parameters under the key are refused', async () => {
    const other = { kind: 'workspace_base', workspaceId: 'other' } as const;
    const built = await buildBase('serve', {
      requests: [
        { graphScope: scope, key: 'maintenance-run-1' },
        { graphScope: scope, key: 'maintenance-run-1' },
        { graphScope: other, key: 'maintenance-run-1' },
        { graphScope: scope, key: 'maintenance-run-2' },
      ],
    });
    expect(built.sent).toEqual([scope, scope]);
    expect(built.outcomes[0]).toEqual(answer);
    expect(built.outcomes[1]).toEqual(answer);
    expect(built.outcomes[2]).toMatchObject({
      payload: { code: 'worker.codeGraph.idempotencyKeyReused' },
    });
    expect(built.outcomes[3]).toEqual(answer);
  });
});

describe('CAN-9905: core-daemon alone serves code-graph snapshot export and import', () => {
  // Electron main kept an in-process copy of both, reachable only through the
  // renderer relay. The desktop dispatcher now registers neither, so a call
  // is refused as an unknown operation before any read-host task starts. The
  // daemon's code-graph-conformance test keeps the served behavior.
  const EXPORT = 'worker.codeGraph.snapshot.export';
  const IMPORT = 'worker.codeGraph.snapshot.import';
  interface NamedDispatcher {
    query(
      name: string,
      params: unknown,
      options: CanopyQueryOptions,
    ): Promise<unknown>;
    instruction(
      name: string,
      params: unknown,
      options: CanopyInstructionOptions,
    ): Promise<unknown>;
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'desktop-code-graph-reads',
    clientInstanceId: 'desktop-main',
    authorityId: 'golden',
    interfaceKind: 'desktop',
    grants: [WORKER_CODE_GRAPH_GRANTS.read, WORKER_CODE_GRAPH_GRANTS.write],
  };

  it('refuses both as unknown on the desktop dispatcher and starts no read-host task', async () => {
    const { createCanopyDispatcher } = await import('@canopy/core-runtime');
    const protocol = await import('@canopy/protocol/canopy-core');
    const { DESKTOP_QUERY_DEFINITIONS } =
      await import('../canopy-runtime/desktop-query-definitions');
    const { DESKTOP_INSTRUCTION_DEFINITIONS } =
      await import('../canopy-runtime/desktop-instruction-definitions');
    const load = jest.fn(() =>
      Promise.reject(new Error('The read host started.')),
    );
    const adapter = createWorkerCodeGraphReadAdapter(load);
    // The desktop dispatcher's worker.codeGraph read and write definitions.
    const served = (desktop: object, domain: object): object =>
      Object.fromEntries(
        Object.entries(desktop).filter(([name]) => name in domain),
      );
    const dispatcher = (
      createCanopyDispatcher as unknown as (options: object) => NamedDispatcher
    )({
      profile: 'core+worker',
      definitions: {
        queries: served(
          DESKTOP_QUERY_DEFINITIONS,
          protocol.WORKER_CODE_GRAPH_READ_QUERY_DEFINITIONS,
        ),
        instructions: served(
          DESKTOP_INSTRUCTION_DEFINITIONS,
          protocol.WORKER_CODE_GRAPH_WRITE_INSTRUCTION_DEFINITIONS,
        ),
        streams: {},
      },
      handlers: {
        queries: adapter.queries,
        instructions: adapter.instructions,
        streams: {},
      },
    });
    const scope = { workspaceId: 'golden', worktreeId: 'head' };

    await expect(
      dispatcher.query(EXPORT, { scope }, { caller }),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    await expect(
      dispatcher.instruction(
        IMPORT,
        { scope, snapshot: {} },
        { caller, metadata: { idempotencyKey: 'golden-import' } },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    expect(load).not.toHaveBeenCalled();
    expect(Object.keys(DESKTOP_QUERY_DEFINITIONS)).not.toContain(EXPORT);
    expect(Object.keys(DESKTOP_INSTRUCTION_DEFINITIONS)).not.toContain(IMPORT);
  });
});

describe('Desktop code graph read composition', () => {
  it('loads without the daemon snapshot codec and exposes no snapshot operations', async () => {
    const loadCodec = jest.fn(() => ({}));
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('@canopy/code-graph/snapshot/envelope', loadCodec);
        const { desktopCodeGraphReadWorker } =
          await import('../code-graph/read-service-host');
        expect(loadCodec).not.toHaveBeenCalled();
        expect('exportSnapshot' in desktopCodeGraphReadWorker).toBe(false);
        expect('importSnapshot' in desktopCodeGraphReadWorker).toBe(false);
      });
    } finally {
      jest.dontMock('@canopy/code-graph/snapshot/envelope');
    }
    const { createWorkerCodeGraphReadHandlers } =
      await import('@canopy/core-runtime/node/code-graph');
    const neverCalled = jest.fn(() => {
      throw new Error('Unexpected read worker call.');
    });
    const readHandlers = createWorkerCodeGraphReadHandlers({
      status: neverCalled,
      query: neverCalled,
      validateLanguages: neverCalled,
    });
    expect('instructions' in readHandlers).toBe(false);
    expect(Object.keys(readHandlers.queries)).not.toContain(
      'worker.codeGraph.snapshot.export',
    );
    const adapter = createWorkerCodeGraphReadAdapter(() =>
      Promise.reject(new Error('The read host started.')),
    );
    expect(Object.keys(adapter.queries)).not.toContain(
      'worker.codeGraph.snapshot.export',
    );
    expect(Object.keys(adapter.instructions)).toEqual([]);
  });
});

describe('CAN-9905: every worktree graph build runs in core-daemon', () => {
  const ROUTE_MODULE = '../code-graph/daemon-code-graph-route';
  const BUILD_RUNNER_MODULE = '../code-graph/build-runner';
  const PLACEHOLDER = 'plan-explore-chat';
  const unreachable = new Error('The daemon could not be reached.');
  type WorktreeScope = Extract<
    WorkerCodeGraphBuildParams['graphScope'],
    { kind: 'worktree' }
  >;
  const BUILT: WorkerCodeGraphBuildResult = {
    kind: 'worktree',
    filesParsed: 0,
    filesUnchanged: 0,
    filesSkipped: 0,
    filesRemoved: 0,
    parseFailures: 0,
    symbolCount: 0,
    edgeCount: 0,
    durationMs: 0,
    lastBuildAt: null,
    derivedPending: false,
    customLanguageDiagnostics: null,
    derivedWarnings: null,
  } as WorkerCodeGraphBuildResult;

  interface Run {
    /** Every `worker.codeGraph.build` scope the daemon received. */
    readonly daemon: WorktreeScope[];
    /** Work Electron main's own graph hosts were asked for. */
    readonly main: string[];
    readonly answer: unknown;
  }

  /** The daemon's answer to a seed or a repair, as the slice's protocol defines it. */
  function daemonAnswer(scope: WorktreeScope): unknown {
    if (scope.mode === 'seed')
      return {
        kind: 'worktree_seed',
        status: 'seeded',
        source: 'workspace-shadow',
      };
    if (scope.background?.trigger === 'summary-repair')
      return { kind: 'worktree_repair', active: true };
    return BUILT;
  }

  async function run(
    daemon: 'serve' | 'unreachable',
    act: (
      handlers: Map<string, (event: unknown, raw: unknown) => Promise<unknown>>,
    ) => Promise<unknown>,
    // Why the retained summary is pending: its projection needs a repair,
    // or no build has committed (the summary a build answers with here).
    pending: 'projection-missing' | 'build-incomplete' = 'build-incomplete',
  ): Promise<Run> {
    const handlers = new Map<
      string,
      (event: unknown, raw: unknown) => Promise<unknown>
    >();
    const daemonScopes: WorktreeScope[] = [];
    const main: string[] = [];
    let answer: unknown;
    const mocked = [
      ROUTE_MODULE,
      BUILD_RUNNER_MODULE,
      '../code-graph/graph-reads',
      '../lib/code-graph-availability',
      '../lib/e2e-gate',
      '../ipc/register',
      '../ipc/workspace-reads',
      '../code-graph/merged-generation-queue',
    ];
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock(ROUTE_MODULE, () => ({
          ...jest.requireActual<typeof DaemonCodeGraphRouteModule>(
            ROUTE_MODULE,
          ),
          createCodeGraphDaemonRoute: (): null => null,
          noteDaemonCodeGraphFallback: (error: unknown): boolean =>
            error === unreachable,
          buildCodeGraphInDaemon: (scope: WorktreeScope): Promise<unknown> => {
            daemonScopes.push(scope);
            return daemon === 'unreachable'
              ? Promise.reject(unreachable)
              : Promise.resolve(daemonAnswer(scope));
          },
        }));
        jest.doMock(BUILD_RUNNER_MODULE, () => ({
          ...jest.requireActual<Record<string, unknown>>(BUILD_RUNNER_MODULE),
          getCodeGraphSourceBuildState: (): string => 'idle',
          isCodeGraphSummaryRepairActive: (): boolean => true,
          requestCodeGraphSummaryRepair: (): Promise<unknown> => {
            main.push('summary-repair');
            return Promise.resolve({ ok: true });
          },
          runCodeGraphWorkerEagerSeed: (): Promise<unknown> => {
            main.push('eager-seed');
            return Promise.resolve({
              ok: true,
              status: 'seeded',
              source: 'workspace-shadow',
              durationMs: 0,
            });
          },
        }));
        jest.doMock('../code-graph/graph-reads', () => ({
          ...jest.requireActual<Record<string, unknown>>(
            '../code-graph/graph-reads',
          ),
          readWorktreeCodeGraph: (): Promise<unknown> =>
            Promise.resolve({
              presence: 'present',
              buildState: 'idle',
              result: {
                kind: 'readonly-summary',
                value: {
                  state: 'pending',
                  reason: pending,
                  observed: {
                    schemaVersion: null,
                    extractorVersion: null,
                    projectionRevision: null,
                    lastBuildAt: 1,
                    completedBuildAt: 1,
                    derivedAt: null,
                  },
                  diagnostics: null,
                },
              },
            }),
        }));
        jest.doMock('../lib/code-graph-availability', () => ({
          ...jest.requireActual<Record<string, unknown>>(
            '../lib/code-graph-availability',
          ),
          isCodeGraphAvailableForWorkspace: (): boolean => true,
        }));
        jest.doMock('../lib/e2e-gate', () => ({
          ...jest.requireActual<Record<string, unknown>>('../lib/e2e-gate'),
          isE2eBuild: (): boolean => false,
        }));
        jest.doMock('../ipc/register', () => ({
          registerIpcHandler: (
            channel: string,
            handler: (event: unknown, raw: unknown) => Promise<unknown>,
          ): void => {
            handlers.set(channel, handler);
          },
        }));
        jest.doMock('../ipc/workspace-reads', () => ({
          readSidebarItemsForIpc: (): Promise<unknown[]> =>
            Promise.resolve(
              ['golden', PLACEHOLDER].map((id) => ({
                id,
                type: 'single-repo',
                name: id,
                repoPath: '/golden',
                worktrees: [{ uuid: 'task' }],
              })),
            ),
        }));
        jest.doMock('../code-graph/merged-generation-queue', () => ({
          getDesktopGenerationQueue: (): {
            subscribe: () => () => void;
          } => ({
            subscribe: (): (() => void) => () => undefined,
          }),
        }));
        const { createWorkerCodeGraphAdapter } =
          await import('../canopy-runtime/worker-code-graph-adapter');
        const { registerCodeGraphHandlers } = await import('../ipc/code-graph');
        // Electron main's own build hosts, recorded.
        const adapter = createWorkerCodeGraphAdapter(() =>
          Promise.resolve({
            build: (): Promise<WorkerCodeGraphBuildResult> => {
              main.push('build');
              return Promise.resolve(BUILT);
            },
            queueStatus: () => ({ revision: 0, entries: [] }),
            reorderQueue: () => ({ ok: true, revision: 0 }),
            cancelQueueItem: () => Promise.resolve(null),
            cancelWorktree: () => Promise.resolve(0),
          } as never),
        );
        const dispatcher = {
          instruction: (
            name: string,
            params: unknown,
            options: CanopyInstructionOptions,
          ): Promise<unknown> =>
            Promise.resolve(
              (
                adapter.instructions as Record<
                  string,
                  (params: unknown, context: unknown) => unknown
                >
              )[name](params, {
                requestId: 'golden',
                caller: options.caller,
                metadata: options.metadata ?? {},
                signal: new AbortController().signal,
              }),
            ),
        } as unknown as WorkerCodeGraphDispatcher;
        registerCodeGraphHandlers({
          dispatcher,
          resolveCaller: () => ({
            principalId: 'golden-renderer',
            clientInstanceId: 'golden-renderer',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            interfaceKind: 'desktop',
            grants: [WORKER_CODE_GRAPH_GRANTS.write],
          }),
        });
        answer = await act(handlers);
      });
    } finally {
      for (const name of mocked) jest.dontMock(name);
    }
    return { daemon: daemonScopes, main, answer };
  }

  const anyMessage: unknown = expect.any(String);

  /** A request from a sender that is not one of this app's windows, as the remote-control bridge and Portal are. */
  const BRIDGE_EVENT = { sender: {} };

  async function buildWorktree(
    daemon: 'serve' | 'unreachable',
    workspaceId = 'golden',
  ): Promise<Run> {
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    return run(daemon, (handlers) => {
      const build = handlers.get(IPC_CHANNELS.codeGraphBuildWorktree);
      if (build === undefined) throw new Error('no build handler');
      return build(BRIDGE_EVENT, { workspaceId, worktreeId: 'task' });
    });
  }

  // R2-1: the pending summary's repair is asked of the daemon, never main.
  it('repairs a pending worktree summary on the daemon', async () => {
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    const read = await run(
      'serve',
      (handlers) => {
        const summary = handlers.get(IPC_CHANNELS.codeGraphGetWorktreeSummary);
        if (summary === undefined) throw new Error('no summary handler');
        return summary(BRIDGE_EVENT, {
          workspaceId: 'golden',
          worktreeId: 'task',
        });
      },
      'projection-missing',
    );
    expect(read.main).toEqual([]);
    expect(read.daemon).toEqual([
      {
        kind: 'worktree',
        workspaceId: 'golden',
        worktreeId: 'task',
        mode: 'incremental',
        background: { trigger: 'summary-repair' },
      },
    ]);
    expect(read.answer).toMatchObject({ snapshotState: 'summary-pending' });
  });

  // R2-2 (Q3): fail closed, with no in-process build.
  it('answers unavailable when the daemon cannot be reached, and main builds nothing', async () => {
    const built = await buildWorktree('unreachable');
    expect(built.main).toEqual([]);
    expect(built.daemon).toHaveLength(1);
    expect(built.answer).toEqual({
      ok: false,
      code: 'unavailable',
      message: anyMessage,
    });
  });

  // R2-3 (Q4): the remote-control bridge and Portal build like own windows.
  it('sends a remote-control bridge build to the daemon', async () => {
    const built = await buildWorktree('serve');
    expect(built.main).toEqual([]);
    expect(built.daemon).toEqual([
      {
        kind: 'worktree',
        workspaceId: 'golden',
        worktreeId: 'task',
        mode: 'verified',
      },
    ]);
  });

  // R2-4 (Q5 NO): placeholder workspaces keep Electron main's build until
  // the agent host can resolve them in the daemon.
  it('keeps a plan-explore placeholder workspace build in process', async () => {
    const built = await buildWorktree('serve', PLACEHOLDER);
    expect(built.daemon).toEqual([]);
    expect(built.main).toEqual(['build']);
  });

  // R2-5 (Q6): eager seed on an archived restore installs the seed through
  // the daemon, with the same answer.
  it('eager-seeds a restored worktree through the daemon', async () => {
    const seeded = await run('serve', async () => {
      const { eagerSeedNewWorktreeCodeGraph } =
        await import('../lib/code-graph-eager-seed');
      return eagerSeedNewWorktreeCodeGraph({
        workspaceId: 'golden',
        worktreeId: 'task',
        baseWorktreeId: 'base',
      });
    });
    expect(seeded.main).toEqual([]);
    expect(seeded.daemon).toEqual([
      {
        kind: 'worktree',
        workspaceId: 'golden',
        worktreeId: 'task',
        mode: 'seed',
        seedFrom: 'base',
      },
    ]);
    expect(seeded.answer).toEqual({
      status: 'seeded',
      source: 'workspace-shadow',
    });
    const failed = await run('unreachable', async () => {
      const { eagerSeedNewWorktreeCodeGraph } =
        await import('../lib/code-graph-eager-seed');
      return eagerSeedNewWorktreeCodeGraph({
        workspaceId: 'golden',
        worktreeId: 'task',
      });
    });
    expect(failed.main).toEqual([]);
    expect(failed.answer).toEqual({
      status: 'failed',
      message: anyMessage,
    });
  });
});
