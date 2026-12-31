// CAN-4167 PR 3b golden: core.plan.diagram.generate on the real desktop
// dispatcher, over the core plan diagram scheduler and tracked plan
// persistence on a temporary data root. The three diagram generators,
// helper-task bookkeeping and window sends are replaced, so each case sees
// who asked for a generation and whether it may fall back to AI Credits for
// lack of a native login.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IPC_CHANNELS,
  PLAN_DIAGRAM_SCHEMA_VERSION,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type PlanDiagramArtifact,
  type TrackedPlanData,
} from '@canopy/desktop-shared/types';
import {
  CanopyOperationError,
  createRuntimeProfileGraph,
} from '@canopy/core-runtime';
import type {
  CanopyCallerDescriptor,
  PlanFileCheckParams,
} from '@canopy/protocol/canopy-core';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type * as ChatTabsReader from '../lib/chat-tabs-reader';
import type * as Host from '../canopy-runtime/plan-diagram-host';
import type * as PlanPersistence from '../lib/plan-persistence';
import type * as Preferences from '../lib/preferences-store';
import { RENDERER_RELAY_GRANTS } from '../ipc/canopy-core-relay';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { createInterimInMemoryBindingProvider } from '../canopy-runtime/renderer-relay/interim-in-memory-binding';
import {
  createRendererRelay,
  type RendererRelayEvent,
} from '../canopy-runtime/renderer-relay/relay';
import type * as InProcessPlanWrites from './helpers/in-process-plan-writes';

// No daemon process here: tracked-plans writes run the daemon's own writer in
// process (CAN-9910).
// Each daemon plan operation main reaches, in order (CAN-9910).
const daemonOps: string[] = [];
jest.mock('../lib/daemon-plan-write-route', () => {
  const route = jest
    .requireActual<
      typeof InProcessPlanWrites
    >('./helpers/in-process-plan-writes')
    .inProcessPlanWriteRoute();
  return {
    ...route,
    updatePlanOnDaemon: (
      params: Parameters<typeof route.updatePlanOnDaemon>[0],
    ): ReturnType<typeof route.updatePlanOnDaemon> => {
      daemonOps.push('core.plan.update');
      return route.updatePlanOnDaemon(params);
    },
  };
});

jest.setTimeout(60_000);

type Handler = (event: unknown, request: unknown) => unknown;
const handlers = new Map<string, Handler>();
// No daemon in this test: tracked plan reads run in process.
let fileRuntime: ReturnType<typeof createRuntimeProfileGraph>;
let fileDecision: { started: Gate; resume: Gate } | undefined;
jest.mock('../lib/daemon-plan-read-route', () => ({
  checkPlanFileOnDaemon: async (
    params: PlanFileCheckParams,
  ): Promise<unknown> => {
    daemonOps.push('core.plan.file.check');
    const answer = await fileRuntime.dispatcher.query(
      'core.plan.file.check',
      params,
      { caller: as('local-desktop-user', ['core.plan.read']) },
    );
    if (fileDecision && params.phase === 'refresh') {
      fileDecision.started.release();
      await fileDecision.resume.promise;
    }
    return answer;
  },
  // The visible plan's leased stream on the plan file runtime.
  watchPlanFileOnDaemon: (
    params: {
      scope: { projectId: string; worktreeId: string };
      planId: string;
    },
    check: () => void,
  ): (() => void) => {
    daemonOps.push('core.plan.file.visibility');
    let stopped = false;
    let close = (): void => {
      stopped = true;
    };
    void fileRuntime.dispatcher
      .openStream('core.plan.file.visibility', params, {
        caller: as('local-desktop-user', ['core.plan.read']),
        onFrame: (frame) => {
          if (frame.kind === 'item') check();
        },
      })
      .then((stream) => {
        if (stopped) stream.close();
        else close = (): void => stream.close();
      });
    return (): void => close();
  },
  listPlansInDaemon: (
    scope: unknown,
    inProcess: () => Promise<unknown>,
  ): Promise<unknown> => inProcess(),
  getPlanInDaemon: (
    scope: unknown,
    planId: unknown,
    inProcess: () => Promise<unknown>,
  ): Promise<unknown> => inProcess(),
}));

// A plan implementation turn's tab is set per case (CAN-9449); otherwise real.
const tabsOverride: { tabs: unknown[] | null; fail?: boolean } = {
  tabs: null,
};
jest.mock('../lib/chat-tabs-reader', () => {
  const actual = jest.requireActual<typeof ChatTabsReader>(
    '../lib/chat-tabs-reader',
  );
  return {
    ...actual,
    readChatTabsFile: (
      ...args: Parameters<typeof actual.readChatTabsFile>
    ): ReturnType<typeof actual.readChatTabsFile> =>
      tabsOverride.fail
        ? Promise.reject(new Error('chat state unreadable'))
        : tabsOverride.tabs
          ? Promise.resolve({
              tabs: tabsOverride.tabs,
            } as unknown as Awaited<ReturnType<typeof actual.readChatTabsFile>>)
          : actual.readChatTabsFile(...args),
  };
});

jest.mock('../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));
jest.mock('../lib/window-send', () => ({
  sendToWindow: (): void => undefined,
  sendToAllWindows: (): void => undefined,
}));
interface Gate {
  release: () => void;
  promise: Promise<void>;
}
const gate = (): Gate => {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, promise };
};
let hold: Gate | null = null;
const calls: Array<{ kind: string; userInitiated: boolean }> = [];
const graph = {
  schemaVersion: PLAN_DIAGRAM_SCHEMA_VERSION,
  nodes: [],
  edges: [],
};
const logic = {
  schemaVersion: PLAN_DIAGRAM_SCHEMA_VERSION,
  current: { nodes: [], edges: [] },
  planned: { nodes: [], edges: [] },
  changes: [],
};
const generated =
  (kind: string, value: unknown) =>
  async (options: { userInitiated?: boolean }): Promise<unknown> => {
    calls.push({ kind, userInitiated: options.userInitiated === true });
    if (hold) await hold.promise;
    return { value, usage: undefined };
  };
jest.mock('../lib/plan-diagram-generator', () => ({
  generateSequenceDiagram: generated('sequence', graph),
  generateLogicDiffDiagram: generated('logicDiff', logic),
  generateDataModelDiffDiagram: generated('dataModelDiff', {
    applicable: false,
  }),
}));
const finishedTasks: string[] = [];
jest.mock('../lib/helper-observed-task', () => ({
  startObservedHelperTask: (): void => undefined,
  finalizeObservedHelperTask: (taskKey: string): void => {
    finishedTasks.push(taskKey);
  },
}));
jest.mock('../lib/helper-transcript-observer', () => ({
  createHelperTranscriptObserver: (): unknown => ({}),
}));
// The diagram model a case configures; null keeps the stored preference.
let diagramModel: string | null = null;
// Holds the preference read, and with it the request's model lookup.
let lookupHold: Gate | null = null;
jest.mock('../lib/preferences-store', () => {
  const actual: typeof Preferences = jest.requireActual(
    '../lib/preferences-store',
  );
  return {
    ...actual,
    readPreferencesFile: async (): ReturnType<
      typeof Preferences.readPreferencesFile
    > => {
      if (lookupHold) await lookupHold.promise;
      const preferences = await actual.readPreferencesFile();
      return diagramModel === null
        ? preferences
        : { ...preferences, planDiagramModel: diagramModel };
    },
  };
});

const WORKSPACE_ID = 'golden-diagram-core';
const WORKTREE_ID = 'golden-wt';
const scope = { projectId: WORKSPACE_ID, worktreeId: WORKTREE_ID };

let root: string;
let dataDir: string;
let dispatcher: DesktopCanopyDispatcher;
let host: typeof Host;
let persistence: typeof PlanPersistence;
let plan: TrackedPlanData;
const originalDataDir = process.env.CANOPY_DATA_DIR;

function as(
  principalId: string,
  grants: CanopyCallerDescriptor['grants'] = ['core.plan.write'],
): CanopyCallerDescriptor {
  return {
    principalId,
    clientInstanceId: 'diagram-core-golden',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants,
  };
}

// The caller the IPC handlers resolve: the window user, or a paired controller.
let ipcCaller: CanopyCallerDescriptor = as('local-desktop-user', []);

function generateDiagramsChannel(request: unknown): Promise<unknown> {
  const handler = handlers.get(IPC_CHANNELS.trackedPlansGenerateDiagrams);
  if (!handler) throw new Error('no tracked-plans:generate-diagrams handler');
  return Promise.resolve(handler({ sender: { id: 1 } }, request));
}

let keyCount = 0;
function generate(
  caller: CanopyCallerDescriptor,
  params: Record<string, unknown> = {},
  idempotencyKey = `diagram-key-${(keyCount += 1)}`,
): Promise<unknown> {
  return dispatcher.instruction(
    'core.plan.diagram.generate',
    { scope, planId: plan.id, ...params },
    { caller, metadata: { idempotencyKey } },
  );
}

async function refusal(call: Promise<unknown>): Promise<unknown> {
  try {
    await call;
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    const { kind, code, details } = error.payload;
    return { kind, code, details };
  }
  throw new Error('expected a refusal');
}

const realSetTimeout = globalThis.setTimeout;
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    realSetTimeout(resolve, ms);
  });
async function waitFor(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1_500 && !done(); i += 1) await sleep(10);
  if (!done()) throw new Error(`Timed out waiting for ${what}`);
  await sleep(100);
}
const finished = (count: number) => (): boolean =>
  finishedTasks.length >= count;

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plan-diagram-core-')));
  dataDir = join(root, 'data');
  process.env.CANOPY_DATA_DIR = dataDir;
  mkdirSync(
    join(dataDir, 'workspaces', WORKSPACE_ID, 'worktrees', WORKTREE_ID),
    { recursive: true },
  );
  writeFileSync(
    join(dataDir, 'workspaces', WORKSPACE_ID, 'workspace.json'),
    JSON.stringify({
      version: 1,
      type: 'single-repo',
      repoPath: join(root, 'repo'),
      repos: [],
    }),
  );
  const { initClaudeModels } = await import('@canopy/desktop-shared/types');
  initClaudeModels([{ id: 'haiku', label: 'Haiku' }]);
  const registry = await import('../lib/workspace-registry');
  registry.registerWorkspaceTypes(new Map([[WORKSPACE_ID, 'single-repo']]));
  const { createDesktopRuntime } =
    await import('../canopy-runtime/desktop-runtime');
  const { createCorePlanReadModule } =
    await import('@canopy/core-runtime/node/plans/daemon-plan-reads');
  fileRuntime = createRuntimeProfileGraph({
    profile: 'core+worker',
    identity: {
      runtimeId: 'plan-files',
      hostId: 'test',
      authorityId: 'local-desktop',
    },
    modules: [createCorePlanReadModule({ dataRoot: dataDir })],
    phaseDeadlineMs: 5000,
    shutdownTimeoutMs: 2000,
  });
  await fileRuntime.start();
  dispatcher = createDesktopRuntime({ shutdownTimeoutMs: 25 });
  host = await import('../canopy-runtime/plan-diagram-host');
  const { registerPlansHandlers } = await import('../ipc/plans');
  registerPlansHandlers(
    () => null,
    dispatcher,
    () => ipcCaller,
  );
  persistence = await import('../lib/plan-persistence');
  plan = await persistence.createTrackedPlan({
    ...scope,
    source: 'claude',
    content: '# Diagram core golden\n\nCall the API, then render.',
  });
});

afterAll(async () => {
  await fileRuntime.shutdown('test');
  await dispatcher.shutdown();
  // Plan writes record usage through the real observability service; settle
  // its flush timer before this file's data root goes (CAN-6501 pattern).
  await (await import('../observability'))
    .peekObservabilityService()
    ?.dispose();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  calls.length = 0;
  finishedTasks.length = 0;
  hold = null;
  diagramModel = null;
  lookupHold = null;
});

describe('core.plan.diagram.generate on the desktop dispatcher (CAN-4167 PR 3b)', () => {
  it("lets a person's request use the no-native-login AI Credits fallback: the window user and a paired controller", async () => {
    const results: Record<string, unknown> = {};
    for (const principalId of ['local-desktop-user', 'remote-device:phone-1']) {
      calls.length = 0;
      finishedTasks.length = 0;
      results[principalId] = await generate(as(principalId));
      await waitFor(finished(2), `${principalId}'s generation`);
      expect(calls).toEqual([
        { kind: 'sequence', userInitiated: true },
        { kind: 'logicDiff', userInitiated: true },
      ]);
    }
    expect(results).toEqual({
      'local-desktop-user': { status: 'started', revision: 1 },
      'remote-device:phone-1': { status: 'started', revision: 1 },
    });
  });

  it('the tracked-plans:generate-diagrams channel dispatches it as the window user or a paired controller', async () => {
    const answers: unknown[] = [];
    for (const principalId of [
      'local-desktop-user',
      'remote-device:laptop-1',
    ]) {
      calls.length = 0;
      finishedTasks.length = 0;
      ipcCaller = as(principalId, []);
      answers.push(
        await generateDiagramsChannel({ ...scope, planId: plan.id }),
      );
      await waitFor(finished(2), `the generation ${principalId} asked for`);
      expect(calls).toEqual([
        { kind: 'sequence', userInitiated: true },
        { kind: 'logicDiff', userInitiated: true },
      ]);
    }
    ipcCaller = as('local-desktop-user', []);
    calls.length = 0;
    answers.push(
      await generateDiagramsChannel({ ...scope, planId: 'no-such-plan' }),
    );
    await sleep(200);
    expect({ answers, calls }).toEqual({
      answers: [undefined, undefined, undefined],
      calls: [],
    });
  });

  it('refuses the channel for a shared-container recipient scope before it dispatches', async () => {
    const { READ_ONLY_SCOPE_ERROR } = await import('../lib/read-only-scope');
    ipcCaller = as('local-desktop-user', []);
    const instruction = jest.spyOn(dispatcher, 'instruction');
    try {
      await expect(
        generateDiagramsChannel({
          projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
          worktreeId: WORKTREE_ID,
          planId: plan.id,
        }),
      ).rejects.toThrow(READ_ONLY_SCOPE_ERROR);
      expect(instruction).not.toHaveBeenCalled();
    } finally {
      instruction.mockRestore();
    }
    await sleep(200);
    expect(calls).toEqual([]);
  });

  // SWAN 02:18: params never decide spending, so `initiationSource: 'user'`
  // from a non-person caller buys nothing. Red if attendedness is read from
  // initiationSource instead of the caller's principal.
  it("requests a background caller's generation with userInitiated false, turning off the no-native-login AI Credits fallback, whatever initiationSource says", async () => {
    for (const principalId of [
      'desktop-agent-plan-mode',
      'desktop-pipeline-plans',
      'local-desktop-renderer:main',
    ]) {
      calls.length = 0;
      finishedTasks.length = 0;
      await expect(
        generate(as(principalId), { initiationSource: 'user' }),
      ).resolves.toEqual({ status: 'started', revision: 1 });
      await waitFor(finished(2), `${principalId}'s generation`);
      expect({ principalId, calls }).toEqual({
        principalId,
        calls: [
          { kind: 'sequence', userInitiated: false },
          { kind: 'logicDiff', userInitiated: false },
        ],
      });
    }
  });

  it('debounces a content change into one background generation', async () => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
    });
    try {
      host.schedulePlanDiagramGeneration(plan, () => null);
      host.schedulePlanDiagramGeneration(plan, () => null);
      await jest.advanceTimersByTimeAsync(2_499);
      expect(calls).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
    } finally {
      jest.useRealTimers();
    }
    await waitFor(finished(2), 'the debounced generation');
    expect(calls).toEqual([
      { kind: 'sequence', userInitiated: false },
      { kind: 'logicDiff', userInitiated: false },
    ]);
  });

  // SWAN 05:08: only requestPlanDiagramGeneration may be attended. The extra
  // argument goes through Reflect.apply because the signature has no options:
  // red if the content path ever takes one that runs at once or attended.
  it('never runs a content change at once or as a person, whatever a caller passes', async () => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
    });
    try {
      Reflect.apply(host.schedulePlanDiagramGeneration, undefined, [
        plan,
        (): null => null,
        { immediate: true, attended: true },
      ]);
      await jest.advanceTimersByTimeAsync(2_499);
      expect(calls).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
    } finally {
      jest.useRealTimers();
    }
    await waitFor(finished(2), 'the debounced generation');
    expect(calls).toEqual([
      { kind: 'sequence', userInitiated: false },
      { kind: 'logicDiff', userInitiated: false },
    ]);
  });

  it('answers a replayed request from its first outcome and starts nothing', async () => {
    const first = await generate(as('local-desktop-user'), {}, 'replayed-key');
    await waitFor(finished(2), 'the first generation');
    const again = await generate(as('local-desktop-user'), {}, 'replayed-key');
    await sleep(200);
    expect({ first, again, calls: calls.length }).toEqual({
      first: { status: 'started', revision: 1 },
      again: { status: 'started', revision: 1 },
      calls: 2,
    });
  });

  it("queues one rerun during a run, which keeps the queued caller's attendedness", async () => {
    hold = gate();
    const background = await generate(as('desktop-agent-plan-mode'));
    await sleep(100);
    const person = await generate(as('local-desktop-user'));
    const later = await generate(as('desktop-agent-plan-mode'));
    await sleep(100);
    hold.release();
    hold = null;
    await waitFor(finished(4), 'the run and its one rerun');
    expect({ background, person, later, calls }).toEqual({
      background: { status: 'started', revision: 1 },
      person: { status: 'queued', revision: 1 },
      later: { status: 'queued', revision: 1 },
      calls: [
        { kind: 'sequence', userInitiated: false },
        { kind: 'logicDiff', userInitiated: false },
        { kind: 'sequence', userInitiated: true },
        { kind: 'logicDiff', userInitiated: true },
      ],
    });
  });

  it('refuses what the contract refuses, before anything runs', async () => {
    diagramModel = 'no-such-diagram-model';
    const unavailable = await refusal(generate(as('local-desktop-user')));
    diagramModel = null;
    expect({
      missing: await generate(as('local-desktop-user'), {
        planId: 'no-such-plan',
      }),
      staleRevision: await refusal(
        generate(as('local-desktop-user'), { expectedRevision: 7 }),
      ),
      kindsSubset: await refusal(
        generate(as('local-desktop-user'), { kinds: ['sequence'] }),
      ),
      readOnlyScope: await refusal(
        dispatcher.instruction(
          'core.plan.diagram.generate',
          {
            scope: {
              projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
              worktreeId: WORKTREE_ID,
            },
            planId: plan.id,
          },
          {
            caller: as('local-desktop-user'),
            metadata: { idempotencyKey: 'read-only-scope' },
          },
        ),
      ),
      withoutWriteGrant: await refusal(
        generate(as('local-desktop-user', ['core.plan.read'])),
      ),
      unavailable,
    }).toEqual({
      missing: { status: 'missing' },
      staleRevision: {
        kind: 'conflict',
        code: 'core.plan.revisionConflict',
        details: { reason: 'REVISION_CONFLICT', currentRevision: 1 },
      },
      kindsSubset: {
        kind: 'invalid_argument',
        code: undefined,
        details: undefined,
      },
      readOnlyScope: {
        kind: 'permission_denied',
        code: 'core.plan.readOnlyScope',
        details: undefined,
      },
      withoutWriteGrant: {
        kind: 'permission_denied',
        code: undefined,
        details: undefined,
      },
      unavailable: {
        kind: 'failed_precondition',
        code: 'core.plan.diagramModelUnavailable',
        details: { reason: 'DIAGRAM_MODEL_UNAVAILABLE' },
      },
    });
    await sleep(200);
    expect(calls).toEqual([]);
  });

  it('keeps the stored-revision rules on diagram writes through the plan engine', async () => {
    const updated = await persistence.updateTrackedPlan({
      ...scope,
      planId: plan.id,
      content: '# Diagram core golden\n\nAdd a column with ALTER TABLE users.',
    });
    plan = updated ?? plan;
    const at = (
      revision: number,
      status: 'ready' | 'error',
    ): PlanDiagramArtifact<null> => ({
      data: null,
      derivedFromRevision: revision,
      status,
      generatedAt: '2026-11-20T00:00:00.000Z',
    });
    const stale = await persistence.setPlanDiagramArtifact(
      WORKSPACE_ID,
      WORKTREE_ID,
      plan.id,
      'sequence',
      at(1, 'ready'),
    );
    await persistence.setPlanDiagramArtifact(
      WORKSPACE_ID,
      WORKTREE_ID,
      plan.id,
      'dataModelDiff',
      at(2, 'ready'),
    );
    const older = await persistence.setPlanDiagramArtifact(
      WORKSPACE_ID,
      WORKTREE_ID,
      plan.id,
      'dataModelDiff',
      at(1, 'ready'),
    );
    const kept = await persistence.removePlanDiagramArtifact(
      WORKSPACE_ID,
      WORKTREE_ID,
      plan.id,
      1,
    );
    expect({
      sequence: stale?.diagrams?.sequence?.status,
      dataModelAfterOlder: older?.diagrams?.dataModelDiff?.derivedFromRevision,
      dataModelAfterStaleRemoval: kept?.diagrams?.dataModelDiff?.status,
    }).toEqual({
      sequence: 'stale',
      dataModelAfterOlder: 2,
      dataModelAfterStaleRemoval: 'ready',
    });
  });

  it('tells the share sync and the search index about a diagram write, never the content listeners', async () => {
    const heard = { diagram: 0, write: 0, content: 0 };
    const onDiagram = (): void => {
      heard.diagram += 1;
    };
    const onWrite = (): void => {
      heard.write += 1;
    };
    const onContent = (): void => {
      heard.content += 1;
    };
    persistence.addPlanDiagramArtifactChangeListener(onDiagram);
    persistence.addTrackedPlansWriteListener(onWrite);
    persistence.addPlanContentChangeListener(onContent);
    try {
      await persistence.setPlanDiagramArtifact(
        WORKSPACE_ID,
        WORKTREE_ID,
        plan.id,
        'logicDiff',
        {
          data: logic,
          derivedFromRevision: plan.latestRevisionNumber,
          status: 'ready',
        },
      );
    } finally {
      persistence.removePlanDiagramArtifactChangeListener(onDiagram);
      persistence.removeTrackedPlansWriteListener(onWrite);
      persistence.removePlanContentChangeListener(onContent);
    }
    expect(heard).toEqual({ diagram: 1, write: 1, content: 0 });
  });

  // SWAN 03:03: the store never checks a diagram's error or generatedAt, so a
  // reader gets either a string or nothing, never another value to render.
  it('never hands a reader a diagram error or generatedAt that is not a string', async () => {
    const { resolveTrackedPlansFilePath } =
      await import('../lib/resolve-worktree');
    const file = resolveTrackedPlansFilePath(WORKSPACE_ID, WORKTREE_ID);
    const stored: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (
      typeof stored !== 'object' ||
      stored === null ||
      !('plans' in stored) ||
      !Array.isArray(stored.plans)
    )
      throw new Error('expected a plans file');
    const plans: unknown[] = stored.plans;
    const rewritten = plans.map((entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      'id' in entry &&
      entry.id === plan.id
        ? {
            ...entry,
            diagrams: {
              sequence: {
                data: null,
                derivedFromRevision: 2,
                status: 'error',
                error: { message: '<b>Generation failed</b>' },
                generatedAt: 1763600000000,
              },
            },
          }
        : entry,
    );
    writeFileSync(
      file,
      JSON.stringify({ version: 1, plans: rewritten }, null, 2),
    );
    const read = await persistence.getTrackedPlan(
      WORKSPACE_ID,
      WORKTREE_ID,
      plan.id,
    );
    const viaCore = await dispatcher.query(
      'core.plan.get',
      { scope, planId: plan.id },
      { caller: as('local-desktop-user', ['core.plan.read']) },
    );
    const expected = {
      sequence: { data: null, derivedFromRevision: 2, status: 'error' },
    };
    expect({
      read: read?.diagrams,
      viaCore: viaCore.plan?.diagrams,
    }).toEqual({ read: expected, viaCore: expected });
  });

  // The trigger stays on every plan content change, not only on core.plan
  // writes: an external edit of the plan file reaches the plans store through
  // plan-file-sync, beside the dispatcher.
  it('schedules a background generation after an external edit of the plan file', async () => {
    const { PlanFileSyncService } = await import('../lib/plan-file-sync');
    const sync = new PlanFileSyncService();
    const ref = { ...scope, planId: plan.id };
    const materialized = await sync.materializePlanFile(ref, { flush: false });
    if (!materialized) throw new Error('expected the plan file');
    const stopFollowing = host.followPlanContentChanges(() => null);
    try {
      writeFileSync(
        materialized.filePath,
        '# Diagram core golden\n\nCall the API, then render, then cache.',
      );
      await sync.materializePlanFile(ref, { flush: true });
      await waitFor(finished(2), 'the generation the file edit scheduled');
    } finally {
      stopFollowing();
    }
    const edited = await persistence.getTrackedPlan(
      WORKSPACE_ID,
      WORKTREE_ID,
      plan.id,
    );
    plan = edited ?? plan;
    expect({
      revision: edited?.latestRevisionNumber,
      calls,
    }).toEqual({
      revision: materialized.latestRevisionNumber + 1,
      calls: [
        { kind: 'sequence', userInitiated: false },
        { kind: 'logicDiff', userInitiated: false },
      ],
    });
  });

  // Develop listed core.plan.diagram.generate for the renderer relay but
  // never served it; the relay stays shut, so the callers that can start a
  // generation are develop's: the window user over the IPC channel, a paired
  // controller through its tunnel, and plan content changes.
  it.each(['main', 'app-advisor'] as const)(
    'refuses the %s renderer relay surface, starting nothing',
    async (surface) => {
      const frame = {
        url: 'canopy://app',
        detached: false,
        isDestroyed: (): boolean => false,
      };
      const event: RendererRelayEvent = {
        sender: {
          id: 7,
          mainFrame: frame,
          getURL: (): string => frame.url,
          isDestroyed: (): boolean => false,
          on: () => undefined,
          removeListener: () => undefined,
        },
        senderFrame: frame,
      };
      const relay = createRendererRelay({
        bindingProvider: createInterimInMemoryBindingProvider(dispatcher),
        resolveSurface: () => ({
          surface,
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-web-contents:7',
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            interfaceKind: 'desktop',
            grants: [...RENDERER_RELAY_GRANTS],
          },
        }),
      });
      try {
        const reply = await relay.invoke(event, {
          kind: 'request',
          method: 'core.plan.diagram.generate',
          params: {
            scope,
            planId: plan.id,
            _meta: { idempotencyKey: `relay-diagram-${surface}` },
          },
        });
        expect(reply).toMatchObject({ ok: false });
      } finally {
        relay.dispose();
      }
      await sleep(200);
      expect(calls).toEqual([]);
    },
  );

  // The result's revision is the one the request was accepted at; a queued
  // run reads the plan when it starts, and each diagram says what it came from.
  it('generates a queued run from the plan as stored when it starts, and each diagram records that revision', async () => {
    const current = await persistence.getTrackedPlan(
      WORKSPACE_ID,
      WORKTREE_ID,
      plan.id,
    );
    if (!current) throw new Error('expected the plan');
    const accepted = current.latestRevisionNumber;
    hold = gate();
    const running = await generate(as('local-desktop-user'));
    await sleep(100);
    const queued = await generate(as('local-desktop-user'));
    const edited = await persistence.updateTrackedPlan({
      ...scope,
      planId: plan.id,
      content: '# Diagram core golden\n\nCall the API twice, then render.',
    });
    plan = edited ?? plan;
    hold.release();
    hold = null;
    await waitFor(finished(4), 'the run and its queued rerun');
    const after = await persistence.getTrackedPlan(
      WORKSPACE_ID,
      WORKTREE_ID,
      plan.id,
    );
    const source = (kind: 'sequence' | 'logicDiff'): unknown => ({
      from: after?.diagrams?.[kind]?.derivedFromRevision,
      status: after?.diagrams?.[kind]?.status,
    });
    expect({
      running,
      queued,
      editedRevision: edited?.latestRevisionNumber,
      sequence: source('sequence'),
      logicDiff: source('logicDiff'),
    }).toEqual({
      running: { status: 'started', revision: accepted },
      queued: { status: 'queued', revision: accepted },
      editedRevision: accepted + 1,
      sequence: { from: accepted + 1, status: 'ready' },
      logicDiff: { from: accepted + 1, status: 'ready' },
    });
  });

  it('schedules nothing for a request cancelled, or past its deadline, while its lookups are pending', async () => {
    lookupHold = gate();
    const controller = new AbortController();
    const cancelled = refusal(
      dispatcher.instruction(
        'core.plan.diagram.generate',
        { scope, planId: plan.id },
        {
          caller: as('local-desktop-user'),
          metadata: { idempotencyKey: `diagram-key-${(keyCount += 1)}` },
          signal: controller.signal,
        },
      ),
    );
    const late = refusal(
      dispatcher.instruction(
        'core.plan.diagram.generate',
        { scope, planId: plan.id },
        {
          caller: as('local-desktop-user'),
          metadata: {
            idempotencyKey: `diagram-key-${(keyCount += 1)}`,
            deadlineAt: new Date(Date.now() + 150).toISOString(),
          },
        },
      ),
    );
    await sleep(50);
    controller.abort();
    const answered = { cancelled: await cancelled, late: await late };
    lookupHold.release();
    lookupHold = null;
    await sleep(500);
    expect({ answered, calls, finished: finishedTasks }).toMatchObject({
      answered: {
        cancelled: { kind: 'cancelled' },
        late: { kind: 'deadline_exceeded' },
      },
      calls: [],
      finished: [],
    });
  });
});

// A paired computer's plan link builds its instruction on this computer, which
// materializes plan.md (CAN-9417). The build checks the pairing again right
// before each write, after any wait on the plan's lock (CAN-9406).
describe('plan file materialization stops writing once its caller may not (CAN-9406)', () => {
  it('discards an idle decision overtaken by a turn and rechecks after the last live lease', async () => {
    const { PlanFileSyncService } = await import('../lib/plan-file-sync');
    const sync = new PlanFileSyncService();
    const own = await persistence.createTrackedPlan({
      ...scope,
      source: 'imported',
      content: '# Original',
    });
    const ref = { ...scope, planId: own.id };
    const first = await sync.materializePlanFile(ref, { flush: false });
    if (!first) throw new Error('expected the plan file');
    const read = (): ReturnType<typeof persistence.getTrackedPlan> =>
      persistence.getTrackedPlan(WORKSPACE_ID, WORKTREE_ID, own.id);
    writeFileSync(first.filePath, '# Before enqueue');
    const pending = { started: gate(), resume: gate() };
    fileDecision = pending;
    const flush = sync.materializePlanFile(ref, { flush: true });
    await pending.started.promise;
    const initial = sync.beginTurn('chat', scope);
    const replacement = sync.beginTurn('chat', scope);
    const terminal = sync.beginTurn('terminal', scope);
    try {
      writeFileSync(first.filePath, '# Partial');
      initial.end();
      pending.resume.release();
      fileDecision = undefined;
      await flush;
      expect((await read())?.latestRevisionNumber).toBe(1);
      terminal.end();
      await sync.materializePlanFile(ref, { flush: true });
      expect((await read())?.latestRevisionNumber).toBe(1);
      writeFileSync(first.filePath, '# Finished');
    } finally {
      fileDecision = undefined;
      pending.resume.release();
      terminal.end();
      replacement.end();
    }
    for (let i = 0; i < 100 && (await read())?.latestRevisionNumber === 1; i++)
      await sleep(30);
    expect(await read()).toMatchObject({
      content: '# Finished',
      latestRevisionNumber: 2,
    });
    sync.forgetScope(scope);
  });

  it('tracked-plans:file-visibility opens core.plan.file.visibility, whose check runs core.plan.file.check and saves the edit through core.plan.update', async () => {
    expect(IPC_CHANNELS.trackedPlansFileVisibility).toBe(
      'tracked-plans:file-visibility',
    );
    const { registerPlanFileVisibilityHandlers } =
      await import('../ipc/plan-file-visibility');
    const { getPlanFileSyncService } = await import('../lib/plan-file-sync');
    registerPlanFileVisibilityHandlers();
    const visibility = handlers.get('tracked-plans:file-visibility');
    if (!visibility) throw new Error('expected the visibility handler');
    const own = await persistence.createTrackedPlan({
      ...scope,
      source: 'imported',
      content: '# Visible',
    });
    const ref = { ...scope, planId: own.id };
    const sync = getPlanFileSyncService();
    const file = await sync.materializePlanFile(ref, { flush: false });
    if (!file) throw new Error('expected the plan file');
    writeFileSync(file.filePath, '# Edited while visible');
    daemonOps.length = 0;
    const sender = {
      id: 7,
      once: (): unknown => sender,
      on: (): unknown => sender,
    };
    const request = {
      projectId: WORKSPACE_ID,
      worktreeId: WORKTREE_ID,
      planId: own.id,
      consumerId: 'document',
      visible: true,
    };
    const read = (): ReturnType<typeof persistence.getTrackedPlan> =>
      persistence.getTrackedPlan(WORKSPACE_ID, WORKTREE_ID, own.id);
    await visibility({ sender }, request);
    try {
      for (
        let i = 0;
        i < 200 && (await read())?.latestRevisionNumber === 1;
        i++
      )
        await sleep(30);
    } finally {
      await visibility({ sender }, { ...request, visible: false });
    }
    expect(await read()).toMatchObject({
      content: '# Edited while visible',
      latestRevisionNumber: 2,
    });
    expect(daemonOps[0]).toBe('core.plan.file.visibility');
    expect(daemonOps.indexOf('core.plan.file.check')).toBeGreaterThan(0);
    expect(daemonOps.at(-1)).toBe('core.plan.update');
    sync.forgetScope(scope);
  });

  it('neither saves an edited plan file nor rewrites a stale one when the guard has closed', async () => {
    const { PlanFileSyncService } = await import('../lib/plan-file-sync');
    const own = await persistence.createTrackedPlan({
      ...scope,
      source: 'codex',
      content: '# Guarded plan\n\nStep one.',
    });
    const sync = new PlanFileSyncService();
    const ref = { ...scope, planId: own.id };
    const first = await sync.materializePlanFile(ref, { flush: false });
    if (!first) throw new Error('expected the plan file');
    const revision = async (): Promise<number | undefined> =>
      (await persistence.getTrackedPlan(WORKSPACE_ID, WORKTREE_ID, own.id))
        ?.latestRevisionNumber;
    const closed = (): boolean => false;

    // An edit the plan store doesn't have yet is not saved as a revision.
    writeFileSync(first.filePath, '# Guarded plan\n\nStep one, edited.');
    await expect(
      sync.materializePlanFile(ref, { flush: true, canWrite: closed }),
    ).resolves.toBeNull();
    expect(await revision()).toBe(first.latestRevisionNumber);

    // A stale copy of a newer revision is not rewritten.
    writeFileSync(first.filePath, '# Guarded plan\n\nStep one.');
    await sync.materializePlanFile(ref, { flush: false });
    await persistence.updateTrackedPlan({
      ...scope,
      planId: own.id,
      content: '# Guarded plan\n\nStep two.',
    });
    await expect(
      sync.materializePlanFile(ref, { flush: true, canWrite: closed }),
    ).resolves.toBeNull();
    expect(readFileSync(first.filePath, 'utf8')).toBe(
      '# Guarded plan\n\nStep one.',
    );
  });
});

// Another computer's plan link builds its instruction from the plan as saved
// (CAN-9417): a remote build must not save this computer's plan.md edits as a
// revision, the edits stay in the file, and the agent isn't pointed at them.
describe("a remote plan link's build leaves an edited plan file as it is (CAN-9417)", () => {
  it('neither saves nor discards the edit, and points the agent at no unsaved plan', async () => {
    const { getPlanFileSyncService } = await import('../lib/plan-file-sync');
    const { buildRemotePlanLinkInstruction } =
      await import('../lib/plan-system-instructions');
    const own = await persistence.createTrackedPlan({
      ...scope,
      source: 'codex',
      content: '# Linked plan\n\nStep one.',
    });
    const ref = { ...scope, planId: own.id };
    const first = await getPlanFileSyncService().materializePlanFile(ref, {
      flush: false,
    });
    if (!first) throw new Error('expected the plan file');
    const edited = '# Linked plan\n\nStep one, edited in the editor.';
    writeFileSync(first.filePath, edited);

    const instruction = await buildRemotePlanLinkInstruction({
      ...ref,
      canWrite: () => true,
    });

    // plan.md isn't the saved revision an approval runs, so no instruction.
    expect(instruction).toBeNull();
    expect(readFileSync(first.filePath, 'utf8')).toBe(edited);
    expect(
      (await persistence.getTrackedPlan(WORKSPACE_ID, WORKTREE_ID, own.id))
        ?.latestRevisionNumber,
    ).toBe(first.latestRevisionNumber);
  });
});

// The bytes an approval admits and an implementation turn points at are the
// approved revision's, for every plan source (CAN-9449).
describe('a plan implementation runs only the approved bytes (CAN-9449)', () => {
  const approvedPlan = async (
    content: string,
  ): Promise<{ id: string; filePath: string; revisionNumber: number }> => {
    const { getPlanFileSyncService } = await import('../lib/plan-file-sync');
    const own = await persistence.createTrackedPlan({
      ...scope,
      source: 'claude',
      content,
    });
    const approved = await persistence.updateTrackedPlan({
      ...scope,
      planId: own.id,
      reviewStatus: 'approved',
    });
    const materialized = await getPlanFileSyncService().materializePlanFile(
      { ...scope, planId: own.id },
      { flush: false },
    );
    if (!approved || !materialized) throw new Error('expected the plan file');
    return {
      id: own.id,
      filePath: materialized.filePath,
      revisionNumber: approved.latestRevisionNumber,
    };
  };
  const admit = (
    planId: string,
    revisionNumber: number,
  ): Promise<{ accepted: boolean }> =>
    persistence.withTrackedPlanRevision(
      { ...scope, planId, revisionNumber, reviewStatus: 'approved' },
      () => Promise.resolve(true),
    );
  // The turn's instruction for the plan: from the active plan captured with
  // the send, or the pointer staged when the chat linked the plan (the
  // canonical approval send captures no active plan).
  type Via = 'active plan' | 'staged pointer';
  const implementationTurn = async (
    planId: string,
    revisionNumber: number,
    via: Via = 'active plan',
    canWrite: () => boolean = () => true,
  ): Promise<{ id: string; text: string } | null> => {
    const { resolveTurnPlanInstructions } =
      await import('../lib/active-plan-instruction');
    tabsOverride.tabs = [
      {
        id: 'impl-chat',
        trackedPlanImplementation: {
          planId,
          revisionNumber,
          userMessageId: 'impl-message',
          startedAt: new Date().toISOString(),
        },
      },
    ];
    try {
      const instructions = await resolveTurnPlanInstructions({
        ...scope,
        chatId: 'impl-chat',
        userMessageId: 'impl-message',
        activePlan:
          via === 'active plan'
            ? { planId, viewedRevisionNumber: revisionNumber }
            : undefined,
        pendingSystemInstructions:
          via === 'staged pointer'
            ? [{ id: `plan-file-location:${planId}`, text: 'staged pointer' }]
            : undefined,
        canWrite,
      });
      return (
        instructions?.find((entry) => entry.id.endsWith(`:${planId}`)) ?? null
      );
    } finally {
      tabsOverride.tabs = null;
    }
  };

  it('refuses a local plan approval while plan.md holds an unsaved edit', async () => {
    const own = await approvedPlan('# Local plan\n\nStep one.');
    writeFileSync(own.filePath, '# Local plan\n\nStep one, edited.');
    await expect(admit(own.id, own.revisionNumber)).resolves.toEqual({
      accepted: false,
    });
  });

  it('admits a plan edited in the plan editor, whose plan.md is stale or missing', async () => {
    const own = await approvedPlan('# Editor plan\n\nStep one.');
    // The plan editor saves a revision without writing plan.md.
    const edited = await persistence.updateTrackedPlan({
      ...scope,
      planId: own.id,
      content: '# Editor plan\n\nStep two.',
      reviewStatus: 'approved',
    });
    if (!edited) throw new Error('expected the edited plan');
    expect(readFileSync(own.filePath, 'utf8')).toBe(
      '# Editor plan\n\nStep one.',
    );
    await expect(admit(own.id, edited.latestRevisionNumber)).resolves.toEqual({
      accepted: true,
      result: true,
    });
    rmSync(own.filePath);
    await expect(admit(own.id, edited.latestRevisionNumber)).resolves.toEqual({
      accepted: true,
      result: true,
    });
  });

  it.each<Via>(['active plan', 'staged pointer'])(
    'points the implementation turn at no plan when plan.md was edited after approval, and saves no revision (%s)',
    async (via) => {
      const own = await approvedPlan('# Dispatch plan\n\nStep one.');
      const edit = '# Dispatch plan\n\nStep one, edited after approval.';
      writeFileSync(own.filePath, edit);
      await expect(
        implementationTurn(own.id, own.revisionNumber, via),
      ).resolves.toBe(null);
      expect(readFileSync(own.filePath, 'utf8')).toBe(edit);
      expect(
        (await persistence.getTrackedPlan(WORKSPACE_ID, WORKTREE_ID, own.id))
          ?.latestRevisionNumber,
      ).toBe(own.revisionNumber);
    },
  );

  it('stages no plan link instruction while plan.md holds an edit parked by a running turn', async () => {
    const { getPlanFileSyncService } = await import('../lib/plan-file-sync');
    const { buildPlanFileSystemInstruction } =
      await import('../lib/plan-system-instructions');
    const own = await approvedPlan('# Linked local plan\n\nStep one.');
    const edit = '# Linked local plan\n\nStep one, parked.';
    const lease = getPlanFileSyncService().beginTurn('golden-turn', scope);
    try {
      writeFileSync(own.filePath, edit);
      await expect(
        buildPlanFileSystemInstruction({ ...scope, planId: own.id }),
      ).resolves.toBeNull();
      expect(readFileSync(own.filePath, 'utf8')).toBe(edit);
    } finally {
      lease.end();
    }
  });

  it.each<Via>(['active plan', 'staged pointer'])(
    'points an unedited implementation turn at the approved revision, and at none once the plan moved on (%s)',
    async (via) => {
      const own = await approvedPlan('# Clean plan\n\nStep one.');
      const instruction = await implementationTurn(
        own.id,
        own.revisionNumber,
        via,
      );
      expect(instruction?.text).toContain(
        via === 'active plan'
          ? `now at revision ${String(own.revisionNumber)}`
          : 'staged pointer',
      );
      if (via === 'active plan')
        expect(instruction?.text).toContain(own.filePath);
      await persistence.updateTrackedPlan({
        ...scope,
        planId: own.id,
        content: '# Clean plan\n\nStep two.',
      });
      await expect(
        implementationTurn(own.id, own.revisionNumber, via),
      ).resolves.toBe(null);
      // The newer revision isn't written over the approved bytes.
      expect(readFileSync(own.filePath, 'utf8')).toBe(
        '# Clean plan\n\nStep one.',
      );
    },
  );

  it.each<Via>(['active plan', 'staged pointer'])(
    'refreshes a stale plan.md to the approved revision only while the send may write (%s)',
    async (via) => {
      const own = await approvedPlan('# Editor approval\n\nStep one.');
      // Edited in the plan editor, then approved: plan.md is a revision behind.
      const edited = await persistence.updateTrackedPlan({
        ...scope,
        planId: own.id,
        content: '# Editor approval\n\nStep two.',
        reviewStatus: 'approved',
      });
      if (!edited) throw new Error('expected the edited plan');
      const revoked = (): boolean => false;
      await expect(
        implementationTurn(own.id, edited.latestRevisionNumber, via, revoked),
      ).resolves.toBe(null);
      expect(readFileSync(own.filePath, 'utf8')).toBe(
        '# Editor approval\n\nStep one.',
      );
      await expect(
        implementationTurn(own.id, edited.latestRevisionNumber, via),
      ).resolves.not.toBe(null);
      expect(readFileSync(own.filePath, 'utf8')).toBe(
        '# Editor approval\n\nStep two.',
      );
    },
  );

  it('gives a turn no plan pointer when its chat state cannot be read', async () => {
    const { resolveTurnPlanInstructions } =
      await import('../lib/active-plan-instruction');
    const own = await approvedPlan('# Unreadable chat\n\nStep one.');
    writeFileSync(own.filePath, '# Unreadable chat\n\nStep one, edited.');
    const other = { id: 'other-instruction', text: 'Kept.' };
    tabsOverride.fail = true;
    try {
      await expect(
        resolveTurnPlanInstructions({
          ...scope,
          chatId: 'impl-chat',
          userMessageId: 'impl-message',
          activePlan: { planId: own.id },
          pendingSystemInstructions: [
            { id: `plan-file-location:${own.id}`, text: 'staged pointer' },
            other,
          ],
          canWrite: () => true,
        }),
      ).resolves.toEqual([other]);
    } finally {
      tabsOverride.fail = false;
    }
    // Nothing was saved from the edit either.
    expect(
      (await persistence.getTrackedPlan(WORKSPACE_ID, WORKTREE_ID, own.id))
        ?.latestRevisionNumber,
    ).toBe(own.revisionNumber);
  });
});

describe('core.plan.diagram.generate daemon route (CAN-9910)', () => {
  it('routes local desktop window requests on darwin, linux and win32, fails closed on outages, falls back only on capability_unavailable, and serves core:plan owner requests', async () => {
    const { CanopyClientError } = await import('@canopy/core-client');
    const platform = await import('@canopy/core-platform');
    const daemonAccess =
      await import('../canopy-runtime/electron-daemon-access');
    const daemonHealth =
      await import('../canopy-runtime/electron-daemon-health');
    const pipelineOwner = await import('../pipelines/daemon-pipeline-owner');
    const route = await import('../lib/daemon-plan-diagram-route');

    expect(route.DAEMON_PLAN_DIAGRAM_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });

    const windowCaller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-web-contents:7',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'desktop',
      grants: ['core.plan.write'],
    };
    const remoteCaller: CanopyCallerDescriptor = {
      ...windowCaller,
      principalId: 'remote-device:phone-1',
    };
    const agentCaller: CanopyCallerDescriptor = {
      ...windowCaller,
      principalId: 'agent:turn-1',
    };

    for (const os of ['darwin', 'linux', 'win32'] as const) {
      expect(route.selectDaemonPlanDiagramGenerate(windowCaller, os)).toBe(
        true,
      );
      expect(route.selectDaemonPlanDiagramGenerate(remoteCaller, os)).toBe(
        false,
      );
      expect(route.selectDaemonPlanDiagramGenerate(agentCaller, os)).toBe(
        false,
      );
    }

    const osSpy = jest.spyOn(platform, 'hostPlatformOperatingSystem');
    const filesSpy = jest.spyOn(daemonAccess, 'getElectronDaemonFilesContext');
    const connsSpy = jest.spyOn(daemonAccess, 'getElectronDaemonConnections');
    const settlementSpy = jest.spyOn(
      pipelineOwner,
      'ensureDaemonPipelineOwnerSettlement',
    );
    const scopeHandlerSpy = jest.spyOn(
      pipelineOwner,
      'setDaemonPipelineOwnerScopeHandler',
    );

    const health = daemonHealth.getElectronDaemonHealth();
    const latchedSpy = jest.spyOn(health, 'isLatched');
    const noteFallbackSpy = jest
      .spyOn(health, 'noteFallback')
      .mockImplementation(() => undefined);

    const makeContext = (
      caller: CanopyCallerDescriptor,
      idempotencyKey = 'k-1',
      signal = new AbortController().signal,
    ): {
      requestId: string;
      caller: CanopyCallerDescriptor;
      metadata: { idempotencyKey: string };
      signal: AbortSignal;
    } => ({
      requestId: `req-${idempotencyKey}`,
      caller,
      metadata: { idempotencyKey },
      signal,
    });

    try {
      for (const os of ['darwin', 'linux', 'win32'] as const) {
        route.resetDaemonPlanDiagramRouteForTests();
        osSpy.mockReturnValue(os);
        latchedSpy.mockReturnValue(false);
        filesSpy.mockResolvedValue({
          authorityId: 'daemon-auth',
          canonicalDataRoot: dataDir,
          socketPath: '/tmp/canopy-daemon.sock',
          transport: 'unix',
        } as Awaited<
          ReturnType<typeof daemonAccess.getElectronDaemonFilesContext>
        >);
        settlementSpy.mockResolvedValue(undefined);
        const instruction = jest
          .fn()
          .mockResolvedValue({ status: 'started', revision: 1 });
        const sessionController = new AbortController();
        connsSpy.mockReturnValue({
          get: jest.fn().mockResolvedValue({
            client: {
              manifest: {
                has: (kind: string, op: string) =>
                  kind === 'operations' && op === 'core.plan.diagram.generate',
              },
              signal: sessionController.signal,
              instruction,
            },
          }),
        } as unknown as ReturnType<
          typeof daemonAccess.getElectronDaemonConnections
        >);

        const inProcess = jest
          .fn()
          .mockResolvedValue({ status: 'queued', revision: 1 });
        const result = await route.generatePlanDiagramsInDaemon(
          { scope, planId: plan.id },
          makeContext(windowCaller, `win-${os}`),
          inProcess,
        );
        expect(result).toEqual({ status: 'started', revision: 1 });
        expect(inProcess).not.toHaveBeenCalled();
        expect(settlementSpy).toHaveBeenCalled();
        expect(instruction).toHaveBeenCalledWith(
          'core.plan.diagram.generate',
          { scope, planId: plan.id },
          expect.objectContaining({
            metadata: {
              idempotencyKey: route.forwardedPlanDiagramKey(
                windowCaller,
                `win-${os}`,
              ),
            },
          }),
        );
      }

      // Non-window callers stay on in-process handler.
      const nonWindowFallback = jest
        .fn()
        .mockResolvedValue({ status: 'started', revision: 1 });
      await expect(
        route.generatePlanDiagramsInDaemon(
          { scope, planId: plan.id },
          makeContext(agentCaller, 'agent-k'),
          nonWindowFallback,
        ),
      ).resolves.toEqual({ status: 'started', revision: 1 });
      expect(nonWindowFallback).toHaveBeenCalledTimes(1);

      // Latched daemon fails closed with unavailable, never runs inProcess.
      osSpy.mockReturnValue('darwin');
      latchedSpy.mockReturnValue(true);
      const latchedFallback = jest.fn();
      await expect(
        route.generatePlanDiagramsInDaemon(
          { scope, planId: plan.id },
          makeContext(windowCaller, 'latched-k'),
          latchedFallback,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(latchedFallback).not.toHaveBeenCalled();

      // Unadvertised operation -> exact capability_unavailable falls back in process.
      latchedSpy.mockReturnValue(false);
      connsSpy.mockReturnValue({
        get: jest.fn().mockResolvedValue({
          client: {
            manifest: { has: () => false },
            signal: new AbortController().signal,
            instruction: jest.fn(),
          },
        }),
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
      const capFallback = jest
        .fn()
        .mockResolvedValue({ status: 'started', revision: 1 });
      await expect(
        route.generatePlanDiagramsInDaemon(
          { scope, planId: plan.id },
          makeContext(windowCaller, 'cap-k'),
          capFallback,
        ),
      ).resolves.toEqual({ status: 'started', revision: 1 });
      expect(capFallback).toHaveBeenCalledTimes(1);

      // Typed daemon error projection (DIAGRAM_MODEL_UNAVAILABLE).
      connsSpy.mockReturnValue({
        get: jest.fn().mockResolvedValue({
          client: {
            manifest: { has: () => true },
            signal: new AbortController().signal,
            instruction: jest.fn().mockRejectedValue(
              new CanopyClientError({
                kind: 'failed_precondition',
                code: 'core.plan.diagramModelUnavailable',
                message:
                  'No execution harness is available for diagram model "bad".',
                details: { reason: 'DIAGRAM_MODEL_UNAVAILABLE' },
                retry: { kind: 'never' },
              }),
            ),
          },
        }),
      } as unknown as ReturnType<
        typeof daemonAccess.getElectronDaemonConnections
      >);
      await expect(
        route.generatePlanDiagramsInDaemon(
          { scope, planId: plan.id },
          makeContext(windowCaller, 'model-k'),
          jest.fn(),
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'core.plan.diagramModelUnavailable',
        },
      });

      // core:plan owner handler exercises started, missing, DIAGRAM_MODEL_UNAVAILABLE, and abort.
      type ScopeHandler = NonNullable<
        Parameters<typeof pipelineOwner.setDaemonPipelineOwnerScopeHandler>[1]
      >;
      const captured: { fn: ScopeHandler | null } = { fn: null };
      scopeHandlerSpy.mockImplementation((ownerScope, fn) => {
        if (ownerScope === 'core:plan') captured.fn = fn;
      });
      const ownerGetPlan = jest.fn<Promise<TrackedPlanData | null>, []>();
      const ownerModelUnavailable = jest.fn<Promise<string | null>, []>();
      const ownerRequest = jest.fn<Promise<'started' | 'queued'>, []>();
      route.servePlanDiagramOwnerRequests({
        getPlan: ownerGetPlan,
        modelUnavailable: ownerModelUnavailable,
        request: ownerRequest,
      });
      if (!captured.fn) throw new Error('expected core:plan owner handler');
      const invokeOwner: ScopeHandler = captured.fn;

      ownerModelUnavailable.mockResolvedValueOnce(null);
      ownerGetPlan.mockResolvedValueOnce(plan);
      ownerRequest.mockResolvedValueOnce('started');
      await expect(
        invokeOwner(
          {
            requestId: 'r-1',
            executionId: 'core:plan',
            jobId: '_diagram',
            stepId: '_diagram',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(Date.now() + 10_000).toISOString(),
            request: {
              action: 'owner.plan.diagram.generate',
              scope,
              planId: plan.id,
              expectedRevision: plan.latestRevisionNumber,
              attended: true,
            },
          },
          new AbortController().signal,
        ),
      ).resolves.toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'plan.diagram.generate',
            outcome: 'result',
            status: 'started',
            revision: plan.latestRevisionNumber,
          },
        },
      });

      ownerModelUnavailable.mockResolvedValueOnce(
        'No execution harness is available for diagram model "bad".',
      );
      await expect(
        invokeOwner(
          {
            requestId: 'r-2',
            executionId: 'core:plan',
            jobId: '_diagram',
            stepId: '_diagram',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(Date.now() + 10_000).toISOString(),
            request: {
              action: 'owner.plan.diagram.generate',
              scope,
              planId: plan.id,
              expectedRevision: plan.latestRevisionNumber,
              attended: false,
            },
          },
          new AbortController().signal,
        ),
      ).resolves.toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'plan.diagram.generate',
            outcome: 'refused',
            reason: 'DIAGRAM_MODEL_UNAVAILABLE',
            message:
              'No execution harness is available for diagram model "bad".',
          },
        },
      });

      ownerModelUnavailable.mockResolvedValueOnce(null);
      ownerGetPlan.mockResolvedValueOnce(null);
      await expect(
        invokeOwner(
          {
            requestId: 'r-3',
            executionId: 'core:plan',
            jobId: '_diagram',
            stepId: '_diagram',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(Date.now() + 10_000).toISOString(),
            request: {
              action: 'owner.plan.diagram.generate',
              scope,
              planId: 'missing-plan',
              expectedRevision: 1,
              attended: true,
            },
          },
          new AbortController().signal,
        ),
      ).resolves.toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'plan.diagram.generate',
            outcome: 'result',
            status: 'missing',
          },
        },
      });

      const aborted = new AbortController();
      aborted.abort();
      await expect(
        invokeOwner(
          {
            requestId: 'r-4',
            executionId: 'core:plan',
            jobId: '_diagram',
            stepId: '_diagram',
            childExecutionId: null,
            attempt: 0,
            iteration: 0,
            owner: null,
            deadlineAt: new Date(Date.now() + 10_000).toISOString(),
            request: {
              action: 'owner.plan.diagram.generate',
              scope,
              planId: plan.id,
              expectedRevision: 1,
              attended: true,
            },
          },
          aborted.signal,
        ),
      ).resolves.toMatchObject({
        result: { status: 'failure' },
      });
    } finally {
      route.resetDaemonPlanDiagramRouteForTests();
      osSpy.mockRestore();
      filesSpy.mockRestore();
      connsSpy.mockRestore();
      settlementSpy.mockRestore();
      scopeHandlerSpy.mockRestore();
      latchedSpy.mockRestore();
      noteFallbackSpy.mockRestore();
    }
  });
});
