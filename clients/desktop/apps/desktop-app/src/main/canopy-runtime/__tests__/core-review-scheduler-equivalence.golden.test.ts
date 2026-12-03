/**
 * The core review scheduler decides exactly as Electron's does. Both run on
 * the same mockHost fakes and one fake clock: the Electron
 * scheduler through jest mocks of the modules it imports, the core one
 * through the desktop ports, which import those same modules. Each case
 * runs a scenario once per scheduler and compares what reached the mockHost, in
 * order: armed and artifact writes, artifact removals, anchor
 * re-evaluation, each artifact generation and every window push.
 */

import type * as DesktopSharedTypes from '@canopy/desktop-shared/types';
import type * as CoreReviewScheduler from '@canopy/core-runtime/node/review/scheduler';
import type * as ElectronReviewScheduler from '../../lib/code-review-scheduler';
import type * as ReviewSchedulerPorts from '../core-review-scheduler-ports';

type Scope = { projectId: string; worktreeId: string };
type Artifact = {
  status: 'generating' | 'ready' | 'error';
  data: unknown;
  derivedFromFingerprint: string;
  generatedAt?: string;
  error?: string;
};
type ReviewFile = {
  armed: boolean;
  annotations?: Artifact;
  diagrams: { logicDiff?: Artifact; dataModelDiff?: Artifact };
  commentThreads: unknown[];
};
type HostCall = [string, ...unknown[]];

const scope: Scope = { projectId: 'project-1', worktreeId: 'worktree-1' };
const scopeKey = 'project-1/worktree-1';

function mockDefaultGenerators(): {
  annotations: () => Promise<unknown>;
  logicDiff: () => Promise<unknown>;
  dataModelDiff: () => Promise<unknown>;
} {
  return {
    annotations: () =>
      Promise.resolve({ value: { annotations: [] }, usage: undefined }),
    logicDiff: () =>
      Promise.resolve({ value: { nodes: [] }, usage: undefined }),
    dataModelDiff: () =>
      Promise.resolve({
        value: { applicable: true, diagram: { tables: [] } },
        usage: undefined,
      }),
  };
}

// One mockHost world per run; the jest mocks below read it.
const mockHost = {
  calls: [] as HostCall[],
  files: new Map<string, ReviewFile>(),
  fingerprint: 'fp-1',
  bundleText: 'diff --git a/src/app.ts b/src/app.ts',
  projectionReads: 0,
  generators: mockDefaultGenerators(),
  reset(): void {
    this.calls = [];
    this.files = new Map();
    this.fingerprint = 'fp-1';
    this.bundleText = 'diff --git a/src/app.ts b/src/app.ts';
    this.projectionReads = 0;
    // A case's held or failing generator must not reach the next case.
    this.generators = mockDefaultGenerators();
  },
};

function mockKey({ projectId, worktreeId }: Scope): string {
  return `${projectId}/${worktreeId}`;
}

function mockFileFor(projectId: string, worktreeId: string): ReviewFile {
  const id = mockKey({ projectId, worktreeId });
  let file = mockHost.files.get(id);
  if (!file) {
    file = { armed: false, diagrams: {}, commentThreads: [] };
    mockHost.files.set(id, file);
  }
  return file;
}

function mockSnapshot(file: ReviewFile): ReviewFile {
  return JSON.parse(JSON.stringify(file)) as ReviewFile;
}

jest.mock('../../lib/code-review-persistence', () => ({
  CodeReviewStateAdmissionError: class extends Error {},
  readCodeReviewState: jest.fn((p: string, w: string) =>
    Promise.resolve(mockSnapshot(mockFileFor(p, w))),
  ),
  readCodeReviewStateProjection: jest.fn((p: string, w: string) => {
    mockHost.projectionReads += 1;
    return Promise.resolve({ review: mockSnapshot(mockFileFor(p, w)) });
  }),
  setCodeReviewArmed: jest.fn((p: string, w: string) => {
    mockFileFor(p, w).armed = true;
    mockHost.calls.push(['setArmed', mockKey({ projectId: p, worktreeId: w })]);
    return Promise.resolve(mockSnapshot(mockFileFor(p, w)));
  }),
  setCodeReviewArtifact: jest.fn(
    (p: string, w: string, artifactKey: string, artifact: Artifact) => {
      const file = mockFileFor(p, w);
      if (artifactKey === 'annotations') file.annotations = artifact;
      else
        file.diagrams[artifactKey as 'logicDiff' | 'dataModelDiff'] = artifact;
      mockHost.calls.push(['setArtifact', artifactKey, artifact.status]);
      return Promise.resolve(mockSnapshot(file));
    },
  ),
  removeCodeReviewDiagramArtifact: jest.fn(
    (p: string, w: string, artifactKey: string) => {
      const file = mockFileFor(p, w);
      delete file.diagrams[artifactKey as 'logicDiff' | 'dataModelDiff'];
      mockHost.calls.push(['removeDiagram', artifactKey]);
      return Promise.resolve(mockSnapshot(file));
    },
  ),
  reevaluateReviewAnchors: jest.fn((p: string, w: string) => {
    mockHost.calls.push(['reevaluateAnchors']);
    return Promise.resolve(mockSnapshot(mockFileFor(p, w)));
  }),
  skippedCommentThreadsField: jest.fn(() => ({})),
}));

jest.mock('../../lib/code-review-diff', () => ({
  listReviewRepos: jest.fn(() =>
    Promise.resolve([
      { repoId: 'repo-1', repoPath: '/repo', baseRef: 'develop' },
    ]),
  ),
  computeReviewFingerprint: jest.fn(() =>
    Promise.resolve(mockHost.fingerprint),
  ),
  buildReviewDiffBundle: jest.fn(() =>
    Promise.resolve({ text: mockHost.bundleText }),
  ),
}));

jest.mock('../../lib/code-review-generator', () => ({
  generateReviewAnnotations: jest.fn(
    async (options: { userInitiated?: boolean }) => {
      mockHost.calls.push([
        'generate',
        'annotations',
        options.userInitiated === true,
      ]);
      return mockHost.generators.annotations();
    },
  ),
  generateReviewLogicDiff: jest.fn(
    async (options: { userInitiated?: boolean }) => {
      mockHost.calls.push([
        'generate',
        'logicDiff',
        options.userInitiated === true,
      ]);
      return mockHost.generators.logicDiff();
    },
  ),
  generateReviewDataModelDiff: jest.fn(
    async (options: { userInitiated?: boolean }) => {
      mockHost.calls.push([
        'generate',
        'dataModelDiff',
        options.userInitiated === true,
      ]);
      return mockHost.generators.dataModelDiff();
    },
  ),
  sanitizeReviewAnnotations: jest.fn((value: unknown) =>
    Promise.resolve(value),
  ),
}));

jest.mock('../../lib/code-review-registry', () => ({
  getCodeReviewTargetSync: jest.fn((composite: string) => {
    const [projectId, worktreeId] = composite.split('/');
    return projectId && worktreeId ? { projectId, worktreeId } : null;
  }),
}));

jest.mock('../../lib/preferences-store', () => ({
  readPreferencesFile: jest.fn(() =>
    Promise.resolve({
      codeReviewModel: 'review-model',
      codeReviewThinkingLevel: 'medium',
      providerModelConfigDefaults: {},
    }),
  ),
}));

jest.mock('@canopy/desktop-shared/types', () => ({
  ...jest.requireActual<typeof DesktopSharedTypes>(
    '@canopy/desktop-shared/types',
  ),
  getExecutionHarnessForModel: jest.fn(() => 'review-harness'),
  resolveProviderModelConfig: jest.fn(() => ({})),
}));

jest.mock('../../lib/window-send', () => ({
  sendToAllWindows: jest.fn(
    (channel: string, event: { review?: ReviewFile }) => {
      mockHost.calls.push([
        'push',
        channel,
        event.review?.annotations?.status ?? null,
        event.review?.diagrams.logicDiff?.status ?? null,
      ]);
    },
  ),
}));

jest.mock('../../lib/helper-observed-task', () => ({
  startObservedHelperTask: jest.fn(),
  finalizeObservedHelperTask: jest.fn(),
}));
jest.mock('../../lib/helper-transcript-observer', () => ({
  createHelperTranscriptObserver: jest.fn(() => undefined),
}));
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessWarn: jest.fn(),
}));

/** One scheduler under test, driven the same way whichever it is. */
interface Driver {
  arm(s: Scope): Promise<unknown>;
  refresh(s: Scope): Promise<unknown>;
  activity(s: Scope): void;
  turnStart(k: string): void;
  turnEnd(k: string): void;
  view(s: Scope, open: boolean, consumerId?: string): void;
  drain(s: Scope): Promise<void>;
}

function electronDriver(): Driver {
  let driver: Driver | undefined;
  jest.isolateModules(() => {
    const s = jest.requireActual<typeof ElectronReviewScheduler>(
      '../../lib/code-review-scheduler',
    );
    const getWindow = (): null => null;
    driver = {
      arm: (x): Promise<unknown> => s.armCodeReview(x, getWindow),
      refresh: (x): Promise<unknown> =>
        s.requestManualCodeReviewRefresh(x, getWindow),
      activity: (x): void =>
        s.noteWorktreeActivityForCodeReview(
          x.projectId,
          x.worktreeId,
          getWindow,
        ),
      turnStart: (k): void => s.noteCodeReviewTurnStart(k),
      turnEnd: (k): void => s.noteCodeReviewTurnEnd(k, getWindow),
      view: (x, open, consumerId): void =>
        s.setCodeReviewModalOpen(x, open, getWindow, consumerId),
      drain: (x): Promise<void> =>
        s.drainCodeReviewForDeletion(x.projectId, x.worktreeId),
    };
  });
  if (!driver) throw new Error('the Electron scheduler did not load');
  return driver;
}

function coreDriver(): Driver {
  let driver: Driver | undefined;
  jest.isolateModules(() => {
    const { createReviewScheduler } = jest.requireActual<
      typeof CoreReviewScheduler
    >('@canopy/core-runtime/node/review/scheduler');
    const { createDesktopReviewSchedulerPorts } = jest.requireActual<
      typeof ReviewSchedulerPorts
    >('../core-review-scheduler-ports');
    const scheduler = createReviewScheduler(
      createDesktopReviewSchedulerPorts(),
    );
    driver = {
      arm: (x): Promise<unknown> => scheduler.arm(x),
      refresh: (x): Promise<unknown> => scheduler.refresh(x),
      activity: (x): void => scheduler.noteActivity(x),
      turnStart: (k): void => scheduler.turnStart(k),
      turnEnd: (k): void => scheduler.turnEnd(k),
      view: (x, open, consumerId): void =>
        scheduler.setViewOpen(x, open, consumerId),
      drain: (x): Promise<void> => scheduler.drain(x),
    };
  });
  if (!driver) throw new Error('the core scheduler did not load');
  return driver;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

async function advance(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
  await settle();
}

type Scenario = (d: Driver) => Promise<unknown[]>;

/**
 * Runs the scenario on Electron's scheduler and checks it against the case's
 * expected shape first, then runs it on the core scheduler from the same
 * start, and returns both for the equality check.
 */
async function both(
  expected: object,
  scenario: Scenario,
  start: () => void = () => undefined,
): Promise<{ electron: unknown; core: unknown }> {
  const run = async (make: () => Driver): Promise<unknown> => {
    mockHost.reset();
    start();
    jest.setSystemTime(new Date('2026-11-27T12:00:00.000Z'));
    const answers = await scenario(make());
    await settle();
    return {
      answers,
      calls: mockHost.calls,
      projectionReads: mockHost.projectionReads,
    };
  };
  const electron = await run(electronDriver);
  expect(electron).toMatchObject(expected);
  const core = await run(coreDriver);
  return { electron, core };
}

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-11-27T12:00:00.000Z') });
});

afterEach(() => {
  jest.useRealTimers();
});

describe("the core review scheduler matches Electron's", () => {
  it('arms, then generates every artifact once', async () => {
    const { electron, core } = await both(
      { answers: [{ status: 'generated' }] },
      async (d) => [await d.arm(scope)],
    );
    expect(core).toEqual(electron);
  });

  it('answers fresh when every artifact is ready at the fingerprint', async () => {
    const ready = (): Artifact => ({
      status: 'ready',
      data: {},
      derivedFromFingerprint: 'fp-1',
      generatedAt: '2026-11-27T11:00:00.000Z',
    });
    const { electron, core } = await both(
      {
        answers: [{ status: 'fresh' }],
        calls: [],
      },
      async (d) => [await d.refresh(scope)],
      () => {
        const file = mockFileFor(scope.projectId, scope.worktreeId);
        file.armed = true;
        file.annotations = ready();
        file.diagrams.logicDiff = ready();
      },
    );
    expect(core).toEqual(electron);
  });

  it('coalesces activity into one run after the idle debounce', async () => {
    const { electron, core } = await both(
      { answers: [0] },
      async (d) => {
        d.activity(scope);
        await advance(10_000);
        d.activity(scope);
        await advance(29_999);
        const before = mockHost.calls.length;
        await advance(1);
        return [before];
      },
      () => {
        mockFileFor(scope.projectId, scope.worktreeId).armed = true;
      },
    );
    expect(core).toEqual(electron);
  });

  it('holds a debounced run while a turn runs, and runs it when the turn ends', async () => {
    const { electron, core } = await both(
      { answers: [0] },
      async (d) => {
        d.turnStart(scopeKey);
        d.activity(scope);
        await advance(30_000);
        const held = mockHost.calls.length;
        d.turnEnd(scopeKey);
        await advance(0);
        return [held];
      },
      () => {
        mockFileFor(scope.projectId, scope.worktreeId).armed = true;
      },
    );
    expect(core).toEqual(electron);
  });

  it('polls only while a review view is open', async () => {
    const { electron, core } = await both(
      { answers: [2, 2] },
      async (d) => {
        d.view(scope, true, 'panel');
        await advance(50_000);
        const whileOpen = mockHost.projectionReads;
        d.view(scope, false, 'panel');
        await advance(50_000);
        return [whileOpen, mockHost.projectionReads];
      },
      () => {
        mockFileFor(scope.projectId, scope.worktreeId).armed = true;
      },
    );
    expect(core).toEqual(electron);
  });

  it('queues one rerun for requests made while a run is in flight, keeping the queued caller attended', async () => {
    let release: () => void = () => undefined;
    let started: Promise<void> = Promise.resolve();
    const { electron, core } = await both(
      {
        answers: [
          { status: 'generated' },
          { status: 'queued' },
          { status: 'queued' },
        ],
      },
      async (d) => {
        const first = d.refresh(scope);
        await started;
        const queued = [await d.refresh(scope), await d.refresh(scope)];
        release();
        return [await first, ...queued];
      },
      () => {
        mockFileFor(scope.projectId, scope.worktreeId).armed = true;
        let calls = 0;
        let markStarted: () => void = () => undefined;
        started = new Promise((resolve) => {
          markStarted = resolve;
        });
        mockHost.generators.annotations = (): Promise<unknown> => {
          calls += 1;
          if (calls === 1) markStarted();
          return calls === 1
            ? new Promise((resolve) => {
                release = (): void =>
                  resolve({ value: { annotations: [] }, usage: undefined });
              })
            : Promise.resolve({ value: { annotations: [] }, usage: undefined });
        };
      },
    );
    expect(core).toEqual(electron);
  });

  it('settles an armed review with an empty diff without touching its artifacts', async () => {
    const { electron, core } = await both(
      {
        answers: [{ status: 'empty' }],
        calls: [],
      },
      async (d) => [await d.refresh(scope)],
      () => {
        mockFileFor(scope.projectId, scope.worktreeId).armed = true;
        mockHost.bundleText = '';
      },
    );
    expect(core).toEqual(electron);
  });

  it('stops a scope on a deletion drain and runs nothing after', async () => {
    const { electron, core } = await both(
      {
        answers: [{ status: 'stopped' }],
        calls: [],
      },
      async (d) => {
        await d.drain(scope);
        return [await d.refresh(scope)];
      },
      () => {
        mockFileFor(scope.projectId, scope.worktreeId).armed = true;
      },
    );
    expect(core).toEqual(electron);
  });

  it('gates the data-model run on the same hint', async () => {
    const { electron, core } = await both(
      { answers: [{ status: 'generated' }] },
      async (d) => [await d.refresh(scope)],
      () => {
        mockFileFor(scope.projectId, scope.worktreeId).armed = true;
        mockHost.bundleText =
          'diff --git a/prisma/schema.prisma b/prisma/schema.prisma';
      },
    );
    expect(core).toEqual(electron);
  });

  it('records the same error artifact and push when a generation fails', async () => {
    const { electron, core } = await both(
      {
        answers: [{ status: 'error', error: 'the logic diff failed' }],
      },
      async (d) => [await d.refresh(scope)],
      () => {
        mockFileFor(scope.projectId, scope.worktreeId).armed = true;
        mockHost.generators.logicDiff = (): Promise<unknown> =>
          Promise.reject(new Error('the logic diff failed'));
      },
    );
    expect(core).toEqual(electron);
  });

  it('after a restart mid-run, leaves generating artifacts as they are until asked', async () => {
    const generating = (): Artifact => ({
      status: 'generating',
      data: null,
      derivedFromFingerprint: 'fp-1',
    });
    const { electron, core } = await both(
      { answers: [0, { status: 'generated' }] },
      async (d) => {
        d.activity(scope);
        await advance(0);
        const before = mockHost.calls.length;
        return [before, await d.refresh(scope)];
      },
      () => {
        const file = mockFileFor(scope.projectId, scope.worktreeId);
        file.armed = true;
        file.annotations = generating();
        file.diagrams.logicDiff = generating();
      },
    );
    expect(core).toEqual(electron);
  });
});
