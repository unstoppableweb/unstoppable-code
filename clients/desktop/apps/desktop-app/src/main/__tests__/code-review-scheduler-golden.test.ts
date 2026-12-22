// CAN-4167 golden: code review scheduling as desktop runs it, captured
// before core.review took it over. The scheduler, code-review persistence
// and the deletion fence are real, on a temporary data root; since PR 2c the
// `code-review:get`, `arm` and `save-comments` handlers dispatch
// `core.review.*` on a real desktop dispatcher. The branch diff
// (its fingerprint and bundle), the model generators, helper-task
// bookkeeping, the turn-hook registry lookup and window sends are replaced,
// so each case controls when the diff changes and when a generation settles.
// A change here is a behaviour change: re-record deliberately with
// `pnpm test <this file> -u` and review the snapshot diff.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as fsPromises from 'node:fs/promises';
import { join } from 'node:path';
import {
  IPC_CHANNELS,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_DIAGRAM_SCHEMA_VERSION,
  buildCodeReviewScopeKey,
  emptyCodeReviewFile,
  type CodeReviewFile,
  type CodeReviewGetResponse,
  type CodeReviewGenerationResult,
  type ReviewAnnotation,
  type ReviewCommentThread,
} from '@canopy/desktop-shared/types';
import {
  ReviewCommentThreadSchema,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type * as Scheduler from '../lib/code-review-scheduler';
import type * as Persistence from '../lib/code-review-persistence';
import type * as ReviewDiff from '../lib/code-review-diff';
import type * as Generator from '../lib/code-review-generator';
import type * as Registry from '../lib/code-review-registry';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type * as MainProcessLogging from '../lib/main-process-logging';
import {
  getCodeReviewRegistryFilePath,
  getCodeReviewStateFilePath,
} from '../lib/paths';
import { getRemoteChannelDisposition } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import { controllerMayInvoke } from '../remote-control/host/controller-profile';
import { relayAllows } from '../canopy-runtime/renderer-relay/surface-allowlist';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { withReviewStateLock } from '@canopy/core-runtime/node/review';
import { registerWorkspaceTypes } from '../lib/workspace-registry';

// Share function mocks across the host and core-runtime interop namespaces.
jest.mock('node:fs/promises', () => {
  const fs = jest.requireActual<typeof fsPromises>('node:fs/promises');
  return { ...fs, readFile: jest.fn(fs.readFile), rename: jest.fn(fs.rename) };
});

jest.setTimeout(60_000);

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));
const sends: { channel: string; status: unknown }[] = [];
const sentPayloads: { channel: string; payload: unknown }[] = [];
const recordSend = (channel: string, payload: unknown): void => {
  sentPayloads.push({ channel, payload });
  const review = (payload as { review?: CodeReviewFile } | undefined)?.review;
  sends.push({
    channel,
    status: review
      ? {
          armed: review.armed,
          annotations: review.annotations?.status ?? null,
          logicDiff: review.diagrams.logicDiff?.status ?? null,
          dataModelDiff: review.diagrams.dataModelDiff?.status ?? null,
        }
      : null,
  });
};
jest.mock('../lib/main-process-logging', () => ({
  ...jest.requireActual<typeof MainProcessLogging>(
    '../lib/main-process-logging',
  ),
  logMainProcessWarn: jest.fn(),
}));
jest.mock('../lib/window-send', () => ({
  sendToAllWindows: (channel: string, payload: unknown): void => {
    recordSend(channel, payload);
  },
  sendToWindow: (_window: unknown, channel: string, payload: unknown): void => {
    recordSend(channel, payload);
  },
}));

// The branch diff: each case sets the fingerprint and bundle it wants.
const diff = {
  fingerprint: 'fp-1',
  text: 'diff --git a/src/a.ts b/src/a.ts\n+one',
};
let worktreePath = '';
jest.mock('../lib/code-review-diff', () => ({
  listReviewRepos: (): Promise<{ repoId: string; repoPath: string }[]> =>
    Promise.resolve([{ repoId: '__workspace_root__', repoPath: worktreePath }]),
  computeReviewFingerprint: (): Promise<string> =>
    Promise.resolve(diff.fingerprint),
  buildReviewDiffBundle: (): Promise<{ text: string }> =>
    Promise.resolve({ text: diff.text }),
}));

// Generators settle when a case releases them; every call is counted.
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
const calls: string[] = [];
const logicDiff = {
  schemaVersion: PLAN_DIAGRAM_SCHEMA_VERSION,
  current: { nodes: [], edges: [] },
  planned: { nodes: [], edges: [] },
  changes: [],
};
jest.mock('../lib/code-review-generator', () => ({
  generateReviewAnnotations: async (): Promise<unknown> => {
    calls.push('annotations');
    if (hold) await hold.promise;
    return {
      value: {
        schemaVersion: 1,
        annotations: [
          {
            id: 'a1',
            repoId: '__workspace_root__',
            filePath: 'src/a.ts',
            side: 'new',
            lineStart: 1,
            lineEnd: 1,
            kind: 'explanation',
            title: 'Adds one',
            body: 'Adds a line.',
          },
        ],
      },
      usage: undefined,
    };
  },
  generateReviewLogicDiff: async (): Promise<unknown> => {
    calls.push('logicDiff');
    if (hold) await hold.promise;
    return { value: logicDiff, usage: undefined };
  },
  generateReviewDataModelDiff: async (): Promise<unknown> => {
    calls.push('dataModelDiff');
    if (hold) await hold.promise;
    return { value: null, usage: undefined };
  },
  sanitizeReviewAnnotations: (value: unknown): Promise<unknown> =>
    Promise.resolve(value),
}));
const helperTasks: string[] = [];
jest.mock('../lib/helper-observed-task', () => ({
  startObservedHelperTask: (task: { taskKey: string }): void => {
    helperTasks.push(`start ${task.taskKey.replace(/:[^:]*$/, ':<fp>')}`);
  },
  finalizeObservedHelperTask: (taskKey: string, outcome: string): void => {
    helperTasks.push(`${outcome} ${taskKey.replace(/:[^:]*$/, ':<fp>')}`);
  },
}));
jest.mock('../lib/helper-transcript-observer', () => ({
  createHelperTranscriptObserver: (): unknown => ({}),
}));
const TURN_SCOPE_KEY = 'golden-review--golden-wt';
jest.mock('../lib/code-review-registry', () => ({
  ...jest.requireActual<object>('../lib/code-review-registry'),
  getCodeReviewTargetSync: (
    key: string,
  ): { projectId: string; worktreeId: string } | null =>
    key === 'golden-review--golden-wt'
      ? { projectId: 'golden-review', worktreeId: 'golden-wt' }
      : null,
}));

const WORKSPACE_ID = 'golden-review';
const WORKTREE_ID = 'golden-wt';
const scope = { projectId: WORKSPACE_ID, worktreeId: WORKTREE_ID };
const getWindow = (): null => null;

let root: string;
let scheduler: typeof Scheduler;
let persistence: typeof Persistence;
let dispatcher: DesktopCanopyDispatcher;
// The dispatcher's calls since the case began, without their spies' types.
let dispatcherCalls: { calls(): unknown[][]; clear(): void };
const originalDataDir = process.env.CANOPY_DATA_DIR;

const RENDERER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'desktop-local',
  interfaceKind: 'desktop',
  grants: [],
};
// The caller the IPC handlers resolve for the next call: the renderer, or a
// paired controller's bridge.
let ipcCaller: CanopyCallerDescriptor = RENDERER;

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'code-review-golden-')));
  const dataDir = join(root, 'data');
  process.env.CANOPY_DATA_DIR = dataDir;
  worktreePath = join(
    dataDir,
    'workspaces',
    WORKSPACE_ID,
    'worktrees',
    WORKTREE_ID,
  );
  mkdirSync(join(worktreePath, 'src'), { recursive: true });
  writeFileSync(join(worktreePath, 'src', 'a.ts'), 'one\n');
  writeJson(join(dataDir, 'workspaces', 'index.json'), {
    version: 1,
    workspaces: [
      {
        id: WORKSPACE_ID,
        name: 'Review',
        type: 'single-repo',
        color: '#38BDF8',
        collapsed: false,
        order: 0,
      },
    ],
  });
  writeJson(join(dataDir, 'workspaces', WORKSPACE_ID, 'workspace.json'), {
    version: 1,
    type: 'single-repo',
    repoPath: join(root, 'repo'),
    repos: [],
  });
  // The app hydrates the model catalog at startup; the default review model
  // (haiku) resolves to the Claude harness once it is.
  const { initClaudeModels } = await import('@canopy/desktop-shared/types');
  initClaudeModels([{ id: 'haiku', label: 'Haiku' }]);
  const registry = await import('../lib/workspace-registry');
  registry.registerWorkspaceTypes(new Map([[WORKSPACE_ID, 'single-repo']]));
  const { createDesktopRuntime } =
    await import('../canopy-runtime/desktop-runtime');
  dispatcher = createDesktopRuntime({ shutdownTimeoutMs: 25 });
  const querySpy = jest.spyOn(dispatcher, 'query');
  const instructionSpy = jest.spyOn(dispatcher, 'instruction');
  dispatcherCalls = {
    calls: (): unknown[][] =>
      [...querySpy.mock.calls, ...instructionSpy.mock.calls].map(
        (call): unknown[] => [...call],
      ),
    clear: (): void => {
      querySpy.mockClear();
      instructionSpy.mockClear();
    },
  };
  const { registerCodeReviewHandlers } = await import('../ipc/code-review');
  registerCodeReviewHandlers(getWindow, dispatcher, () => ipcCaller);
  scheduler = await import('../lib/code-review-scheduler');
  persistence = await import('../lib/code-review-persistence');
});

afterAll(async () => {
  await dispatcher.shutdown();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  dispatcherCalls.clear();
  ipcCaller = RENDERER;
  sends.length = 0;
  calls.length = 0;
  helperTasks.length = 0;
  hold = null;
});

it('binds a queued review mutation to the path it locked even if workspace routing changes', async () => {
  registerWorkspaceTypes(new Map([[WORKSPACE_ID, 'single-repo']]));
  const reviewProject = CODE_REVIEW_CHAT_PROJECT_ID;
  const capturedPath = getCodeReviewStateFilePath(reviewProject, WORKTREE_ID);
  const blocked = gate();
  const acquired = gate();
  const lock = withReviewStateLock(capturedPath, async () => {
    acquired.release();
    await blocked.promise;
  });
  await acquired.promise;
  const mutation = persistence.setCodeReviewArmed(reviewProject, WORKTREE_ID);
  registerWorkspaceTypes(new Map([[reviewProject, 'single-repo']]));
  const otherPath = getCodeReviewStateFilePath(reviewProject, WORKTREE_ID);
  try {
    expect(otherPath).not.toBe(capturedPath);
    blocked.release();
    await lock;
    await mutation;
    expect(JSON.parse(readFileSync(capturedPath, 'utf8'))).toMatchObject({
      armed: true,
    });
    expect(existsSync(otherPath)).toBe(false);
  } finally {
    blocked.release();
    registerWorkspaceTypes(new Map([[WORKSPACE_ID, 'single-repo']]));
  }
});

function invoke<T>(channel: string, request: unknown): Promise<T> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`No handler for ${channel}`);
  return Promise.resolve(handler({ sender: { id: 1 } }, request)) as Promise<T>;
}

describe('associated-state recovery admission', () => {
  const recoveryScope = { projectId: WORKSPACE_ID, worktreeId: 'recovery-wt' };
  const { projectId, worktreeId } = recoveryScope;
  const statePath = (): string =>
    getCodeReviewStateFilePath(projectId, worktreeId);
  const rawBytes = (): string => readFileSync(statePath(), 'utf8');
  const stored = (): { commentThreads: unknown } => {
    const parsed: unknown = JSON.parse(rawBytes());
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('commentThreads' in parsed)
    ) {
      throw new Error('Stored review is missing commentThreads');
    }
    return parsed;
  };
  const get = (): Promise<CodeReviewGetResponse> =>
    invoke(IPC_CHANNELS.codeReviewGet, recoveryScope);
  const arm = (): Promise<CodeReviewFile> =>
    persistence.setCodeReviewArmed(projectId, worktreeId);
  const save = (commentThreads: unknown[] = []): Promise<unknown> =>
    invoke(IPC_CHANNELS.codeReviewSaveComments, {
      ...recoveryScope,
      commentThreads,
    });
  const envelope = {
    data: null,
    status: 'generating' as const,
    derivedFromFingerprint: 'old',
  };
  const thread: ReviewCommentThread = {
    id: 'replace-me',
    status: 'open',
    createdAt: '2026-11-17',
    anchorState: 'matched',
    anchor: { source: 'code', quote: '', unanchored: true },
    comments: [],
  };
  const rawState = (fields: object): string =>
    JSON.stringify({ ...emptyCodeReviewFile(), ...fields });
  const install = (raw: string): void => {
    writeJson(statePath(), emptyCodeReviewFile());
    writeFileSync(statePath(), raw);
  };
  const rawCases = [
    ['invalid JSON', '{incomplete', 'invalid_json'],
    ['empty file', '', 'invalid_json'],
    ['unsupported version', rawState({ version: 2 }), 'unsupported_version'],
    ['missing version', '{}', 'unsupported_version'],
    ['non-object state', 'null', 'lossy_state'],
    ['array state', '[]', 'lossy_state'],
  ];
  const lossyFields: [string, object][] = [
    ['thread container', { commentThreads: {} }],
    ['null threads', { commentThreads: null }],
    ['missing threads', { commentThreads: undefined }],
    ['missing armed', { armed: undefined }],
    ['missing diagrams', { diagrams: undefined }],
    ['armed value', { armed: 'yes' }],
    ['armed timestamp', { armedAt: 42 }],
    ['diagram container', { diagrams: [] }],
    ['null diagram container', { diagrams: null }],
    ['annotation envelope', { annotations: { status: 'ready' } }],
    [
      'annotation payload',
      { annotations: { ...envelope, data: { damaged: true } } },
    ],
    ['logic envelope', { diagrams: { logicDiff: null } }],
    ['logic payload', { diagrams: { logicDiff: { ...envelope, data: {} } } }],
    [
      'model payload',
      { diagrams: { dataModelDiff: { ...envelope, data: [] } } },
    ],
    ['envelope status', { annotations: { ...envelope, status: 'unknown' } }],
    ['envelope metadata', { annotations: { ...envelope, generatedAt: 42 } }],
    ['unknown extension', { future: { evidence: true } }],
    ['diagram extension', { diagrams: { future: envelope } }],
    ['artifact extension', { annotations: { ...envelope, future: true } }],
  ];
  const mutations = [
    arm,
    save,
    (): Promise<unknown> =>
      persistence.appendReviewCommentReply({
        ...recoveryScope,
        threadId: thread.id,
        body: 'reply',
      }),
    (): Promise<unknown> =>
      persistence.setCodeReviewArtifact(
        projectId,
        worktreeId,
        'logicDiff',
        envelope,
      ),
    (): Promise<unknown> =>
      persistence.removeCodeReviewDiagramArtifact(
        projectId,
        worktreeId,
        'dataModelDiff',
        'old',
      ),
    (): Promise<unknown> =>
      persistence.reevaluateReviewAnchors(projectId, worktreeId),
    (): Promise<unknown> => invoke(IPC_CHANNELS.codeReviewArm, recoveryScope),
    (): Promise<unknown> =>
      invoke(IPC_CHANNELS.codeReviewGenerate, recoveryScope),
  ];
  it.each([
    ...rawCases,
    ...lossyFields.map(([label, fields]) => [
      label,
      rawState(fields),
      'lossy_state',
    ]),
  ])('preserves %s and refuses every mutation', async (_label, raw, reason) => {
    install(raw);
    const failure = { code: 'code_review_state_unavailable', reason };
    for (const mutate of mutations) {
      await expect(mutate()).rejects.toMatchObject(failure);
      expect(rawBytes()).toBe(raw);
    }
    const projection = await get();
    expect(projection.mutationFailure).toMatchObject(failure);
    expect(calls).toEqual([]);
    expect(sends).toEqual([]);
  });
  it.each(['EIO', 'EACCES'])(
    'refuses %s instead of treating it as absence',
    async (code) => {
      const raw = rawState({ armed: true });
      install(raw);
      const error = Object.assign(new Error(code), { code });
      const reader = jest.mocked(fsPromises.readFile).mockRejectedValue(error);
      try {
        await expect(arm()).rejects.toMatchObject({
          code: 'code_review_state_unavailable',
          reason: 'read_failed',
          underlyingError: error,
        });
        await expect(get()).resolves.toMatchObject({
          mutationFailure: {
            code: 'code_review_state_unavailable',
            reason: 'read_failed',
          },
        });
      } finally {
        reader.mockImplementation(
          jest.requireActual<typeof fsPromises>('node:fs/promises').readFile,
        );
      }
      expect(rawBytes()).toBe(raw);
      expect(sends).toEqual([]);
    },
  );
  it('refuses a directory at the state-file path without replacing it', async () => {
    rmSync(statePath(), { force: true });
    mkdirSync(statePath(), { recursive: true });
    const evidence = join(statePath(), 'evidence');
    writeFileSync(evidence, 'keep');
    try {
      await expect(arm()).rejects.toMatchObject({
        code: 'code_review_state_unavailable',
        reason: 'read_failed',
      });
      expect(readFileSync(evidence, 'utf8')).toBe('keep');
      expect(sends).toEqual([]);
    } finally {
      rmSync(statePath(), { recursive: true, force: true });
    }
  });
  it.each(['{broken', rawState({ armed: true, diagrams: null })])(
    'skips refused activity until repair (%s)',
    async (raw) => {
      install(raw);
      const warn = jest.mocked(logMainProcessWarn).mockClear();
      jest.useFakeTimers({
        doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
      });
      try {
        scheduler.setCodeReviewModalOpen(recoveryScope, true, getWindow);
        for (let i = 0; i < 2; i += 1) {
          scheduler.noteWorktreeActivityForCodeReview(
            projectId,
            worktreeId,
            getWindow,
          );
          await settle();
          await jest.advanceTimersByTimeAsync(
            scheduler.CODE_REVIEW_POLL_INTERVAL_MS,
          );
          await settle();
        }
        expect(warn).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
        expect(sends).toEqual([]);
        expect(rawBytes()).toBe(raw);
        scheduler.setCodeReviewModalOpen(recoveryScope, false, getWindow);
        install(rawState({ armed: true }));
        scheduler.noteWorktreeActivityForCodeReview(
          projectId,
          worktreeId,
          getWindow,
        );
        await settle();
        await jest.advanceTimersByTimeAsync(
          scheduler.CODE_REVIEW_IDLE_DEBOUNCE_MS,
        );
        await waitFor(ran, 'the repaired review');
        expect(calls).toContain('annotations');
        expect(warn).not.toHaveBeenCalled();
      } finally {
        scheduler.__testing.reset();
        jest.useRealTimers();
        warn.mockReset();
      }
    },
  );
  it('logs unexpected background failures with scope and preserves awaited rejection', async () => {
    install(rawState({ armed: true }));
    const error = new Error('fingerprint unavailable');
    const reviewDiff = jest.requireMock<typeof ReviewDiff>(
      '../lib/code-review-diff',
    );
    const fingerprint = jest
      .spyOn(reviewDiff, 'computeReviewFingerprint')
      .mockRejectedValue(error);
    const warn = jest.mocked(logMainProcessWarn).mockClear();
    try {
      scheduler.noteWorktreeActivityForCodeReview(
        projectId,
        worktreeId,
        getWindow,
      );
      await settle();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        '[code-review] background review failed',
        { ...recoveryScope, error },
      );
      await expect(
        scheduler.requestManualCodeReviewRefresh(recoveryScope, getWindow),
      ).rejects.toBe(error);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(calls).toEqual([]);
      expect(sends).toEqual([]);
    } finally {
      fingerprint.mockRestore();
      scheduler.__testing.reset();
      warn.mockReset();
    }
  });
  it('keeps readable comment projections available while refusing agent mutations', async () => {
    install(rawState({ armed: 'damaged', commentThreads: [thread] }));
    await expect(
      persistence.readReviewCommentThread(recoveryScope),
    ).resolves.toMatchObject({ ok: true, threads: [thread] });
    await expect(mutations[2]()).rejects.toMatchObject({
      code: 'code_review_state_unavailable',
      reason: 'lossy_state',
    });
  });
  it('creates only on ENOENT and admits repaired state without a cached failure', async () => {
    rmSync(statePath(), { force: true });
    await expect(get()).resolves.not.toHaveProperty('mutationFailure');
    await save([thread]);
    expect(stored().commentThreads).toEqual([thread]);
    install('{broken');
    await expect(arm()).rejects.toMatchObject({ reason: 'invalid_json' });
    await expect(
      persistence.setCodeReviewArmed(projectId, 'healthy-recovery-wt'),
    ).resolves.toMatchObject({ armed: true });
    install(rawState({}));
    await expect(arm()).resolves.toMatchObject({ armed: true });
  });
  it('carries unreadable members and supersedes only a matching ID', async () => {
    const unreadable = [
      { id: thread.id, comments: ['evidence'] },
      null,
      { id: 'keep-me' },
    ];
    const readable = {
      ...thread,
      id: 'readable',
      extension: { keep: true },
      comments: [
        {
          id: 'c1',
          author: 'user',
          body: 'keep',
          createdAt: '',
          extension: true,
        },
      ],
      anchor: { ...thread.anchor, extension: true },
    };
    install(rawState({ commentThreads: [readable, ...unreadable] }));
    await arm();
    expect(stored().commentThreads).toEqual([readable, ...unreadable]);
    await expect(get()).resolves.toMatchObject({ skippedCommentThreads: 3 });
    await save([readable, thread]);
    expect(stored().commentThreads).toEqual([
      readable,
      thread,
      null,
      { id: 'keep-me' },
    ]);
    await expect(get()).resolves.toMatchObject({ skippedCommentThreads: 2 });
  });
  it('publishes skipped threads while a concurrent projection is still reading', async () => {
    install(rawState({ commentThreads: [null] }));
    const broadcastEntered = gate();
    const broadcastBlocked = gate();
    const readEntered = gate();
    const readBlocked = gate();
    const reviewDiff = jest.requireMock<typeof ReviewDiff>(
      '../lib/code-review-diff',
    );
    const fingerprint = jest
      .spyOn(reviewDiff, 'computeReviewFingerprint')
      .mockImplementationOnce(async () => {
        broadcastEntered.release();
        await broadcastBlocked.promise;
        return diff.fingerprint;
      });
    const saving = save();
    await broadcastEntered.promise;
    const readFile =
      jest.requireActual<typeof fsPromises>('node:fs/promises').readFile;
    const reader = jest
      .mocked(fsPromises.readFile)
      .mockImplementationOnce(async (...args) => {
        readEntered.release();
        await readBlocked.promise;
        return readFile(...args);
      });
    const reading = persistence.readCodeReviewStateProjection(
      projectId,
      worktreeId,
    );
    try {
      await readEntered.promise;
      broadcastBlocked.release();
      await saving;
      expect(sentPayloads.at(-1)?.payload).toMatchObject({
        skippedCommentThreads: 1,
      });
      expect(stored().commentThreads).toEqual([null]);
      readBlocked.release();
      await expect(reading).resolves.toMatchObject({
        skippedCommentThreads: 1,
      });
    } finally {
      broadcastBlocked.release();
      readBlocked.release();
      await Promise.allSettled([saving, reading]);
      reader.mockImplementation(readFile);
      fingerprint.mockRestore();
    }
  });
  it.each(['invalid_json', 'lossy_state', 'read_failed'])(
    'ends observed helper lifetimes on %s during generation',
    async (reason) => {
      scheduler.__testing.reset();
      install(rawState({ armed: true, diagrams: { dataModelDiff: envelope } }));
      const blocked = gate();
      hold = blocked;
      const generators = jest.requireMock<typeof Generator>(
        '../lib/code-review-generator',
      );
      const model = jest
        .spyOn(generators, 'generateReviewDataModelDiff')
        .mockImplementation(async () => {
          calls.push('dataModelDiff');
          await blocked.promise;
          return {
            value: {
              schemaVersion: PLAN_DIAGRAM_SCHEMA_VERSION,
              applicable: true,
              diagram: {
                schemaVersion: PLAN_DIAGRAM_SCHEMA_VERSION,
                current: { entities: [], relationships: [] },
                planned: { entities: [], relationships: [] },
                changes: [],
              },
            },
            usage: {},
          };
        });
      const readFile =
        jest.requireActual<typeof fsPromises>('node:fs/promises').readFile;
      const refreshing = scheduler.requestManualCodeReviewRefresh(
        recoveryScope,
        getWindow,
      );
      const rejection = expect(refreshing).rejects.toMatchObject({
        code: 'code_review_state_unavailable',
        reason,
      });
      try {
        await waitFor(() => calls.length === 3, 'all review generators');
        const raw =
          reason === 'invalid_json'
            ? '{damaged during generation'
            : rawState({ armed: reason === 'read_failed' ? true : 'yes' });
        install(raw);
        if (reason === 'read_failed') {
          jest
            .mocked(fsPromises.readFile)
            .mockRejectedValue(
              Object.assign(new Error('read failed'), { code: 'EIO' }),
            );
        }
        sends.length = 0;
        blocked.release();
        await rejection;
        expect(rawBytes()).toBe(raw);
        expect(sends).toEqual([]);
        const starts = helperTasks
          .filter((task) => task.startsWith('start '))
          .map((task) => task.slice(6))
          .sort();
        const failures = helperTasks
          .filter((task) => task.startsWith('failure '))
          .map((task) => task.slice(8))
          .sort();
        expect(starts).toHaveLength(3);
        expect(failures).toEqual(starts);
        expect(helperTasks).toHaveLength(6);
      } finally {
        blocked.release();
        await refreshing.catch(() => undefined);
        hold = null;
        model.mockRestore();
        jest.mocked(fsPromises.readFile).mockImplementation(readFile);
        scheduler.__testing.reset();
      }
    },
  );
  it('does not publish a result or update before rename and preserves old bytes on failure', async () => {
    install(rawState({}));
    const raw = rawBytes();
    const entered = gate();
    const blocked = gate();
    const rename =
      jest.requireActual<typeof fsPromises>('node:fs/promises').rename;
    const writer = jest
      .mocked(fsPromises.rename)
      .mockImplementationOnce(async (...args) => {
        entered.release();
        await blocked.promise;
        return rename(...args);
      });
    let published = false;
    const saving = save([thread]).then(() => {
      published = true;
    });
    try {
      await Promise.race([
        entered.promise,
        saving.then(() => {
          throw new Error('write bypassed rename gate');
        }),
      ]);
      expect(published).toBe(false);
      expect(sends).toEqual([]);
      expect(rawBytes()).toBe(raw);
      blocked.release();
      await saving;
      expect(published).toBe(true);
      expect(sends).toHaveLength(1);
      expect(stored().commentThreads).toEqual([thread]);
      sends.length = 0;
      const installed = rawBytes();
      writer.mockRejectedValueOnce(new Error('rename failed'));
      await expect(save()).rejects.toThrow('rename failed');
      expect(rawBytes()).toBe(installed);
      expect(sends).toEqual([]);
    } finally {
      blocked.release();
      await saving.catch(() => undefined);
      writer.mockImplementation(rename);
    }
  });
  it('rechecks the captured file after queueing, not the new routing branch', async () => {
    const projectId = CODE_REVIEW_CHAT_PROJECT_ID;
    const worktreeId = 'recovery-routing-wt';
    registerWorkspaceTypes(new Map([[WORKSPACE_ID, 'single-repo']]));
    const captured = getCodeReviewStateFilePath(projectId, worktreeId);
    writeJson(captured, emptyCodeReviewFile());
    const entered = gate();
    const blocked = gate();
    const locking = withReviewStateLock(captured, async () => {
      entered.release();
      await blocked.promise;
    });
    await entered.promise;
    const queued = persistence.setCodeReviewArmed(projectId, worktreeId);
    writeFileSync(captured, '{damaged while queued');
    registerWorkspaceTypes(new Map([[projectId, 'single-repo']]));
    const other = getCodeReviewStateFilePath(projectId, worktreeId);
    writeJson(other, emptyCodeReviewFile());
    try {
      blocked.release();
      await locking;
      await expect(queued).rejects.toMatchObject({
        code: 'code_review_state_unavailable',
        reason: 'invalid_json',
        filePath: captured,
      });
      expect(readFileSync(captured, 'utf8')).toBe('{damaged while queued');
      expect(JSON.parse(readFileSync(other, 'utf8'))).toEqual(
        emptyCodeReviewFile(),
      );
    } finally {
      blocked.release();
      await locking;
      registerWorkspaceTypes(new Map([[WORKSPACE_ID, 'single-repo']]));
    }
  });
});

it('the review registry keeps colliding targets apart and preserves the historical key owner', async () => {
  // Both targets built `ipc-project--part--tree` before CAN-6848 PR 4.
  const legacyKey = 'ipc-project--part--tree';
  const historical = { projectId: 'ipc-project--part', worktreeId: 'tree' };
  const other = { projectId: 'ipc-project', worktreeId: 'part--tree' };
  const registryPath = getCodeReviewRegistryFilePath();
  const readTargets = (): Record<string, unknown> => {
    const parsed: unknown = JSON.parse(readFileSync(registryPath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || !('targets' in parsed))
      throw new Error('registry has no targets');
    const { targets } = parsed;
    if (typeof targets !== 'object' || targets === null)
      throw new Error('registry targets are not an object');
    return { ...targets };
  };
  writeJson(registryPath, {
    version: 1,
    targets: {
      ...(existsSync(registryPath) ? readTargets() : {}),
      [legacyKey]: historical,
    },
  });
  const registry = jest.requireActual<typeof Registry>(
    '../lib/code-review-registry',
  );
  for (const target of [historical, other, other])
    await registry.registerCodeReviewTarget(
      buildCodeReviewScopeKey(target.projectId, target.worktreeId),
      target,
    );
  const historicalKey = buildCodeReviewScopeKey(
    historical.projectId,
    historical.worktreeId,
  );
  const otherKey = buildCodeReviewScopeKey(other.projectId, other.worktreeId);
  // The persisted format: changing it orphans registered review chats.
  expect([historicalKey, otherKey]).toEqual([
    'cr2-1ipc-0project-0-0part-1tree',
    'cr2-1ipc-0project-1part-0-0tree',
  ]);
  const targets = readTargets();
  expect(targets[legacyKey]).toEqual(historical);
  expect(targets[historicalKey]).toMatchObject({
    ...historical,
    state: 'active',
  });
  expect(targets[otherKey]).toMatchObject({ ...other, state: 'active' });
  expect(await registry.getCodeReviewTarget(legacyKey)).toEqual(historical);
  expect(await registry.getCodeReviewTarget(historicalKey)).toEqual(historical);
  expect(await registry.getCodeReviewTarget(otherKey)).toEqual(other);
  // A versioned key only ever names the target it encodes.
  await expect(
    registry.registerCodeReviewTarget(otherKey, historical),
  ).rejects.toMatchObject({ reason: 'owner_changed' });
  expect(readTargets()).toEqual(targets);
});

// The real clock, captured before any case installs fake timers. Scheduler
// work finishes on the thread pool, so waits are measured in real time, not
// event-loop turns, which a slow runner can exhaust first.
const realSetTimeout = globalThis.setTimeout;
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    realSetTimeout(resolve, ms);
  });
// Lets fire-and-forget scheduler work settle.
async function settle(): Promise<void> {
  await sleep(100);
}
// Waits until a fire-and-forget run has produced what a case expects, then
// lets its remaining writes and update event follow.
async function waitFor(done: () => boolean, what: string): Promise<void> {
  // Counted, not timed: fake timers also fake Date. 1,500 x 10 ms is 15 s.
  for (let i = 0; i < 1_500 && !done(); i += 1) await sleep(10);
  if (!done()) throw new Error(`Timed out waiting for ${what}`);
  await settle();
}
// Waits until the stored review holds `fingerprint`'s finished annotations
// and logic diagram: the run that made them has written its last artifact.
// Under load a run reaches its generators after any fixed wait, so a case
// that counts a run's calls waits for the run itself (CAN-6826).
async function waitForReviewOf(fingerprint: string): Promise<void> {
  const finished = (artifact?: {
    status: string;
    derivedFromFingerprint: string;
  }): boolean =>
    artifact?.derivedFromFingerprint === fingerprint &&
    artifact.status !== 'generating';
  // Counted, not timed: fake timers also fake Date. 1,500 x 10 ms is 15 s.
  for (let i = 0; i < 1_500; i += 1) {
    const file = await persistence.readCodeReviewState(
      WORKSPACE_ID,
      WORKTREE_ID,
    );
    if (finished(file.annotations) && finished(file.diagrams.logicDiff)) {
      await settle();
      return;
    }
    await sleep(10);
  }
  throw new Error(`Timed out waiting for the review of ${fingerprint}`);
}
const ran = (): boolean =>
  helperTasks.some((t) =>
    t.startsWith('success helper:code-review-annotations'),
  );

function shape(file: CodeReviewFile): unknown {
  const artifact = (a?: {
    status: string;
    derivedFromFingerprint: string;
    error?: string;
    data: unknown;
  }): unknown =>
    a
      ? {
          status: a.status,
          fingerprint: a.derivedFromFingerprint,
          hasData: a.data !== null,
          error: a.error,
        }
      : null;
  return {
    armed: file.armed,
    annotations: artifact(file.annotations),
    logicDiff: artifact(file.diagrams.logicDiff),
    dataModelDiff: artifact(file.diagrams.dataModelDiff),
    threads: file.commentThreads.length,
  };
}

describe('code review scheduling (CAN-4167 golden)', () => {
  // A finished run starts its queued rerun fire-and-forget. Left running, it
  // takes the next case's request as another rerun and writes the review
  // under that case, so each case waits until the scope has no task left.
  afterEach(() => scheduler.__testing.idle(scope));

  it('arms through IPC and generates every artifact once', async () => {
    const result = await invoke<CodeReviewGenerationResult>(
      IPC_CHANNELS.codeReviewArm,
      scope,
    );
    const review = await persistence.readCodeReviewState(
      WORKSPACE_ID,
      WORKTREE_ID,
    );
    // The artifact runs are concurrent, so only order-free facts are pinned:
    // which helper tasks ran, and the first and last update events.
    expect({
      result,
      review: shape(review),
      calls: [...calls].sort(),
      helperTasks: [...helperTasks].sort(),
      updates: { count: sends.length, first: sends[0], last: sends.at(-1) },
    }).toMatchSnapshot();
  });

  it('answers fresh without a generation when the diff has not moved', async () => {
    const result = await invoke<CodeReviewGenerationResult>(
      IPC_CHANNELS.codeReviewGenerate,
      scope,
    );
    expect(result).toEqual({ status: 'fresh' });
    expect(calls).toEqual([]);
  });

  it('coalesces activity into one run after the idle debounce', async () => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
    });
    try {
      diff.fingerprint = 'fp-2';
      scheduler.noteWorktreeActivityForCodeReview(
        WORKSPACE_ID,
        WORKTREE_ID,
        getWindow,
      );
      await settle();
      await jest.advanceTimersByTimeAsync(10_000);
      scheduler.noteWorktreeActivityForCodeReview(
        WORKSPACE_ID,
        WORKTREE_ID,
        getWindow,
      );
      await settle();
      await jest.advanceTimersByTimeAsync(
        scheduler.CODE_REVIEW_IDLE_DEBOUNCE_MS - 1,
      );
      await settle();
      const beforeDebounce = [...calls];
      await jest.advanceTimersByTimeAsync(1);
      await waitFor(ran, 'the debounced run');
      expect(beforeDebounce).toEqual([]);
      expect(calls.filter((c) => c === 'annotations')).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
    const review = await persistence.readCodeReviewState(
      WORKSPACE_ID,
      WORKTREE_ID,
    );
    expect(shape(review)).toMatchSnapshot();
  });

  it('holds a debounced run while a turn runs, and runs it when the turn ends', async () => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
    });
    try {
      diff.fingerprint = 'fp-3';
      scheduler.noteCodeReviewTurnStart(TURN_SCOPE_KEY);
      scheduler.noteWorktreeActivityForCodeReview(
        WORKSPACE_ID,
        WORKTREE_ID,
        getWindow,
      );
      await settle();
      await jest.advanceTimersByTimeAsync(
        scheduler.CODE_REVIEW_IDLE_DEBOUNCE_MS + 1,
      );
      await settle();
      const duringTurn = [...calls];
      scheduler.noteCodeReviewTurnEnd(TURN_SCOPE_KEY, getWindow);
      await waitFor(ran, 'the run after the turn');
      expect(duringTurn).toEqual([]);
      expect(calls.filter((c) => c === 'annotations')).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('polls only while a review view is open', async () => {
    jest.useFakeTimers({
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
    });
    try {
      diff.fingerprint = 'fp-4';
      scheduler.setCodeReviewModalOpen(scope, true, getWindow, 'golden');
      await jest.advanceTimersByTimeAsync(
        scheduler.CODE_REVIEW_POLL_INTERVAL_MS,
      );
      await settle();
      await jest.advanceTimersByTimeAsync(
        scheduler.CODE_REVIEW_IDLE_DEBOUNCE_MS,
      );
      await waitFor(ran, 'the polled run');
      await waitForReviewOf('fp-4');
      const whileOpen = calls.filter((c) => c === 'annotations').length;
      scheduler.setCodeReviewModalOpen(scope, false, getWindow, 'golden');
      // Closing stops the poll, but a debounce an earlier tick scheduled
      // still fires once.
      diff.fingerprint = 'fp-5';
      calls.length = 0;
      await jest.advanceTimersByTimeAsync(
        scheduler.CODE_REVIEW_IDLE_DEBOUNCE_MS * 2,
      );
      await waitForReviewOf('fp-5');
      const afterClose = [...calls].sort();
      diff.fingerprint = 'fp-5b';
      calls.length = 0;
      await jest.advanceTimersByTimeAsync(
        scheduler.CODE_REVIEW_POLL_INTERVAL_MS * 3 +
          scheduler.CODE_REVIEW_IDLE_DEBOUNCE_MS,
      );
      await settle();
      expect(whileOpen).toBe(1);
      expect({ afterClose }).toMatchSnapshot();
      expect(calls).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('queues one rerun for a request made while a run is in flight', async () => {
    diff.fingerprint = 'fp-6';
    hold = gate();
    const first = invoke<CodeReviewGenerationResult>(
      IPC_CHANNELS.codeReviewGenerate,
      scope,
    );
    // Counted, not timed: under load a fixed wait can let the next step run
    // before the review reaches its generators.
    await waitFor(() => calls.length > 0, 'the review to reach its generators');
    const second = await invoke<CodeReviewGenerationResult>(
      IPC_CHANNELS.codeReviewGenerate,
      scope,
    );
    const third = await invoke<CodeReviewGenerationResult>(
      IPC_CHANNELS.codeReviewGenerate,
      scope,
    );
    const midFlight = shape(
      await persistence.readCodeReviewState(WORKSPACE_ID, WORKTREE_ID),
    );
    hold.release();
    hold = null;
    const firstResult = await first;
    await scheduler.__testing.idle(scope);
    expect({ second, third, firstResult, midFlight }).toMatchSnapshot();
    // One run, then one queued rerun that finds the diff fresh.
    expect(calls.filter((c) => c === 'annotations')).toHaveLength(1);
  });

  it('settles an armed review with an empty diff without touching its artifacts', async () => {
    diff.fingerprint = 'fp-empty';
    const before = diff.text;
    diff.text = '';
    try {
      const result = await invoke<CodeReviewGenerationResult>(
        IPC_CHANNELS.codeReviewGenerate,
        scope,
      );
      expect(result).toEqual({ status: 'empty' });
      expect(calls).toEqual([]);
    } finally {
      diff.text = before;
    }
  });

  it('saves comment threads and an agent reply', async () => {
    // A thread as the review panel saves it: one user comment on a line.
    const thread: ReviewCommentThread = {
      id: 't1',
      status: 'open',
      createdAt: '2026-11-12T00:00:00.000Z',
      anchorState: 'matched',
      anchor: {
        source: 'code',
        quote: 'one',
        repoId: '__workspace_root__',
        filePath: 'src/a.ts',
        side: 'new',
        lineStart: 1,
        lineEnd: 1,
      },
      comments: [
        {
          id: 'c1',
          author: 'user',
          body: 'Why one?',
          createdAt: '2026-11-12T00:00:00.000Z',
        },
      ],
    };
    const saved = await invoke<CodeReviewFile | null>(
      IPC_CHANNELS.codeReviewSaveComments,
      {
        ...scope,
        commentThreads: [thread],
      },
    );
    const reply = await persistence.appendReviewCommentReply({
      ...scope,
      threadId: 't1',
      body: 'Because the plan says so.',
    });
    expect(reply?.ok).toBe(true);
    const after = await persistence.readCodeReviewState(
      WORKSPACE_ID,
      WORKTREE_ID,
    );
    expect({
      savedThreads: saved?.commentThreads.length ?? null,
      replyKeys: Object.keys(reply ?? {}).sort(),
      comments: after.commentThreads.flatMap((t) =>
        t.comments.map((c) => ({ author: c.author, body: c.body })),
      ),
    }).toMatchSnapshot();
  });

  // Changed on purpose in CAN-6667. The save used to write a thread the
  // reader does not accept, so it vanished on the next read and a reply to
  // it failed. The save now refuses it and keeps the stored threads.
  it('refuses a malformed thread on save and leaves the stored threads unchanged (CAN-6667)', async () => {
    const before = await persistence.readCodeReviewState(
      WORKSPACE_ID,
      WORKTREE_ID,
    );
    await expect(
      invoke<CodeReviewFile | null>(IPC_CHANNELS.codeReviewSaveComments, {
        ...scope,
        commentThreads: [{ id: 't-bad', status: 'open', comments: [] }],
      }),
    ).rejects.toThrow('This comment thread could not be saved.');
    const reread = await persistence.readCodeReviewState(
      WORKSPACE_ID,
      WORKTREE_ID,
    );
    expect(reread.commentThreads.map((thread) => thread.id)).toEqual(
      before.commentThreads.map((thread) => thread.id),
    );
  });

  // CAN-6667: a thread the reader rejects used to vanish silently, and the
  // next write erased it. A read keeps the valid threads and reports the one
  // it skipped to the person; writes carry it on disk as it was.
  it('reads the valid threads beside a malformed one, tells the person, and keeps it through a write (CAN-6667)', async () => {
    const file = getCodeReviewStateFilePath(WORKSPACE_ID, WORKTREE_ID);
    const state = JSON.parse(readFileSync(file, 'utf8')) as {
      commentThreads: unknown[];
    };
    const valid = (
      await persistence.readCodeReviewState(WORKSPACE_ID, WORKTREE_ID)
    ).commentThreads.length;
    state.commentThreads.push({ id: 't-bad', status: 'open', comments: [] });
    writeFileSync(file, JSON.stringify(state, null, 2));
    jest.mocked(logMainProcessWarn).mockClear();
    const reread = await persistence.readCodeReviewState(
      WORKSPACE_ID,
      WORKTREE_ID,
    );
    expect(reread.commentThreads).toHaveLength(valid);
    expect(jest.mocked(logMainProcessWarn)).toHaveBeenCalledWith(
      expect.stringContaining('skipped 1 unreadable comment thread'),
      expect.objectContaining({ worktreeId: WORKTREE_ID, skipped: 1 }),
    );
    await expect(
      invoke(IPC_CHANNELS.codeReviewGet, scope),
    ).resolves.toMatchObject({ skippedCommentThreads: 1 });

    sentPayloads.length = 0;
    await invoke(IPC_CHANNELS.codeReviewSaveComments, {
      ...scope,
      commentThreads: reread.commentThreads,
    });
    const stored = (
      JSON.parse(readFileSync(file, 'utf8')) as {
        commentThreads: { id?: unknown }[];
      }
    ).commentThreads.map((thread) => thread.id);
    expect(stored).toContain('t-bad');
    expect(stored).toHaveLength(valid + 1);
    expect(
      sentPayloads.find(
        (sent) => sent.channel === IPC_CHANNELS.codeReviewUpdated,
      )?.payload,
    ).toMatchObject({ skippedCommentThreads: 1 });
    await expect(
      invoke(IPC_CHANNELS.codeReviewGet, scope),
    ).resolves.toMatchObject({ skippedCommentThreads: 1 });
  });

  it('keeps a generating artifact as it is after a restart', async () => {
    const file = await persistence.readCodeReviewState(
      WORKSPACE_ID,
      WORKTREE_ID,
    );
    const generating = { ...file.annotations, status: 'generating' };
    await persistence.setCodeReviewArtifact(
      WORKSPACE_ID,
      WORKTREE_ID,
      'annotations',
      generating as Parameters<typeof persistence.setCodeReviewArtifact>[3],
    );
    let afterRestart: CodeReviewFile | null = null;
    await jest.isolateModulesAsync(async () => {
      const isolated = await import('../lib/code-review-persistence');
      afterRestart = await isolated.readCodeReviewState(
        WORKSPACE_ID,
        WORKTREE_ID,
      );
    });
    // R1 (CAN-4167): nothing reconciles it today, so it stays generating.
    expect((afterRestart as CodeReviewFile | null)?.annotations?.status).toBe(
      'generating',
    );
  });

  // Pinned when CAN-4167 PR 2c moved these channels onto core.review. Since
  // CAN-6848 a write over a stored review that cannot be read is refused,
  // with its message, and the file is left as it is; a read still answers
  // the empty review.
  it('refuses a write over an unreadable review and leaves the file as it is', async () => {
    const file = getCodeReviewStateFilePath(WORKSPACE_ID, WORKTREE_ID);
    const original = readFileSync(file, 'utf8');
    const damaged = '{"version": 1, "commentThreads": [';
    writeFileSync(file, damaged);
    try {
      const read = await invoke<{ review: CodeReviewFile }>(
        IPC_CHANNELS.codeReviewGet,
        scope,
      );
      const save = await invoke(IPC_CHANNELS.codeReviewSaveComments, {
        ...scope,
        commentThreads: [],
      }).then(
        () => 'saved',
        (error: unknown) => (error instanceof Error ? error.message : error),
      );
      const arm = await invoke(IPC_CHANNELS.codeReviewArm, scope).then(
        (result) => result,
        (error: unknown) => (error instanceof Error ? error.message : error),
      );
      expect({
        read: shape(read.review),
        save,
        arm,
        unchanged: readFileSync(file, 'utf8') === damaged,
        calls,
      }).toMatchSnapshot();
    } finally {
      writeFileSync(file, original);
    }
  });

  it('drains an in-flight review on worktree delete, then refuses new work', async () => {
    diff.fingerprint = 'fp-7';
    hold = gate();
    const running = invoke<CodeReviewGenerationResult>(
      IPC_CHANNELS.codeReviewGenerate,
      scope,
    );
    // Counted, not timed: under load a fixed wait can let the next step run
    // before the review reaches its generators.
    await waitFor(() => calls.length > 0, 'the review to reach its generators');
    let drained = false;
    const drain = scheduler
      .drainCodeReviewForDeletion(WORKSPACE_ID, WORKTREE_ID)
      .then(() => {
        drained = true;
      });
    await settle();
    const drainedBeforeRelease = drained;
    hold.release();
    hold = null;
    const inFlight = await running.then(
      (result) => ({ result }),
      (error: unknown) => ({
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    await drain;
    const afterDrain = await invoke<CodeReviewGenerationResult>(
      IPC_CHANNELS.codeReviewGenerate,
      scope,
    );
    expect({
      drainedBeforeRelease,
      drained,
      inFlight,
      afterDrain,
    }).toMatchSnapshot();
  });
});

// Remote Control reaches code review state only through these tunnelled
// channels. Pinned before CAN-4167 PR 2c moved them onto core.review.
describe('Remote Control access to code review state (CAN-4167 equivalence)', () => {
  const channels = [
    IPC_CHANNELS.codeReviewGet,
    IPC_CHANNELS.codeReviewArm,
    IPC_CHANNELS.codeReviewSaveComments,
  ];
  const request = { ...scope, commentThreads: [] };
  const allowed = (
    kind: 'desktop' | 'mobile' | 'browser' | 'hosted',
  ): Record<string, boolean> =>
    Object.fromEntries(
      channels.map((channel) => [
        channel,
        controllerMayInvoke(
          kind,
          channel,
          [request],
          getRemoteChannelDisposition,
        ),
      ]),
    );

  it('keeps each controller to the code review channels it had', () => {
    expect({
      desktop: allowed('desktop'),
      mobile: allowed('mobile'),
      browser: allowed('browser'),
      hosted: allowed('hosted'),
    }).toMatchSnapshot();
  });
});

// CAN-4167 PR 2c: code review state is served by core.review.* on the
// desktop dispatcher. These cases pin what the move keeps and what it adds.
describe('code review state on core.review (CAN-4167 equivalence)', () => {
  const other = { projectId: WORKSPACE_ID, worktreeId: 'golden-wt-dispatch' };
  const writer = (
    key: string,
  ): {
    caller: CanopyCallerDescriptor;
    metadata: { idempotencyKey: string };
  } => ({
    caller: { ...RENDERER, grants: ['core.review.write'] },
    metadata: { idempotencyKey: key },
  });
  const thread = (id: string): ReviewCommentThread => ({
    id,
    status: 'open',
    createdAt: '2026-11-16T00:00:00.000Z',
    anchorState: 'matched',
    anchor: { source: 'code', quote: 'one', filePath: 'src/a.ts' },
    comments: [
      {
        id: `${id}-c1`,
        author: 'user',
        body: 'Why one?',
        createdAt: '2026-11-16T00:00:00.000Z',
      },
    ],
  });
  /** The core.review operations dispatched since the case began. */
  const dispatched = (): { name: string; caller: unknown }[] =>
    dispatcherCalls
      .calls()
      .map((call) => {
        const [name, , options] = call;
        const caller =
          options && typeof options === 'object' && 'caller' in options
            ? options.caller
            : undefined;
        return { name: String(name), caller };
      })
      .filter(({ name }) => name.startsWith('core.review.'));
  const updates = (): unknown[] =>
    sentPayloads
      .filter(({ channel }) => channel === IPC_CHANNELS.codeReviewUpdated)
      .map(({ payload }) => payload);

  beforeEach(() => {
    sentPayloads.length = 0;
  });

  it('serves each state channel through core.review with only the grant it needs', async () => {
    await invoke(IPC_CHANNELS.codeReviewGet, other);
    await invoke(IPC_CHANNELS.codeReviewSaveComments, {
      ...other,
      commentThreads: [thread('e1')],
    });
    // A save announces the review to every window, as it always did.
    expect(updates()).toHaveLength(1);
    await invoke<CodeReviewGenerationResult>(IPC_CHANNELS.codeReviewArm, other);
    expect(dispatched().sort((a, b) => a.name.localeCompare(b.name))).toEqual(
      [
        ['core.review.arm', 'core.review.write'],
        ['core.review.comment.upsert', 'core.review.write'],
        ['core.review.get', 'core.review.read'],
      ].map(([name, grant]) => ({
        name,
        caller: { ...RENDERER, grants: [grant] },
      })),
    );
    const review = await persistence.readCodeReviewState(
      other.projectId,
      other.worktreeId,
    );
    expect(review.armed).toBe(true);
    expect(review.commentThreads.map(({ id }) => id)).toEqual(['e1']);
  });

  it("dispatches a paired controller's calls as its own device", async () => {
    ipcCaller = {
      principalId: 'remote-device:golden-device',
      clientInstanceId: 'remote-bridge:7',
      authorityId: 'desktop-local',
      interfaceKind: 'desktop',
      grants: ['core.workspace.read', 'core.chat.write'],
    };
    const read = await invoke<{ review: CodeReviewFile }>(
      IPC_CHANNELS.codeReviewGet,
      other,
    );
    await invoke(IPC_CHANNELS.codeReviewSaveComments, {
      ...other,
      commentThreads: read.review.commentThreads,
    });
    expect(dispatched()).toEqual(
      [
        ['core.review.get', 'core.review.read'],
        ['core.review.comment.upsert', 'core.review.write'],
      ].map(([name, grant]) => ({
        name,
        caller: { ...ipcCaller, grants: [grant] },
      })),
    );
  });

  it('dispatches the agent comment tools as their own principal', async () => {
    const { AgentToolOperationRefusedError, agentCoreOperations } =
      await import('../canopy-tools/agent-core-operations');
    const client = await import('../canopy-tools/review-comment-core-client');
    const tools = agentCoreOperations('review', dispatcher);
    const read = await client.readReviewCommentThread(
      { ...other, threadId: 'e1' },
      tools,
    );
    const reply = await client.replyToReviewCommentThread(
      { ...other, threadId: 'e1', body: 'Because.', resolve: true },
      tools,
    );
    const missing = await client.replyToReviewCommentThread(
      { ...other, threadId: 'missing', body: 'Hello?' },
      tools,
    );
    // The review family reaches nothing but its two rows: every other review
    // write the dispatcher serves is refused before dispatch, even with the
    // write grant. (comment.resolve isn't served at all.)
    const toolWriter: {
      caller: CanopyCallerDescriptor;
      metadata: { idempotencyKey: string };
    } = {
      caller: {
        ...RENDERER,
        principalId: 'desktop-review-comment-tools',
        clientInstanceId: 'desktop-main',
        grants: ['core.review.write'],
      },
      metadata: { idempotencyKey: 'tools-refused' },
    };
    const refusals = [
      tools.instruction('core.review.arm', { scope: other }, toolWriter),
      tools.instruction(
        'core.review.comment.upsert',
        { scope: other, commentThreads: [] },
        toolWriter,
      ),
    ];
    for (const [index, operation] of [
      'core.review.arm',
      'core.review.comment.upsert',
    ].entries()) {
      await expect(refusals[index]).rejects.toBeInstanceOf(
        AgentToolOperationRefusedError,
      );
      await expect(refusals[index]).rejects.toMatchObject({
        family: 'review',
        operation,
      });
    }
    expect(read).toMatchObject({ ok: true, mode: 'single' });
    expect(reply.review?.commentThreads[0]).toMatchObject({
      status: 'resolved',
      comments: [
        { author: 'user' },
        { author: 'agent', body: 'Because.', staged: false },
      ],
    });
    expect(missing).toEqual({ ok: false, error: 'Comment thread not found.' });
    expect(dispatched().map(({ name }) => name)).toEqual([
      'core.review.get',
      'core.review.comment.reply',
      'core.review.comment.reply',
    ]);
    expect(dispatched()).toMatchObject([
      {
        name: 'core.review.get',
        caller: {
          principalId: 'desktop-review-comment-tools',
          grants: ['core.review.read'],
        },
      },
      ...[1, 2].map(() => ({
        name: 'core.review.comment.reply',
        caller: {
          principalId: 'desktop-review-comment-tools',
          grants: ['core.review.write'],
        },
      })),
    ]);
    // The committed reply reaches every window, as the tools always sent it.
    expect(updates()).toMatchObject([
      {
        ...other,
        fingerprint: diff.fingerprint,
        review: { commentThreads: [{ status: 'resolved' }] },
      },
    ]);
  });

  it('announces a write from another binding to every window', async () => {
    const stored = await persistence.readCodeReviewState(
      other.projectId,
      other.worktreeId,
    );
    const resolved = ReviewCommentThreadSchema.parse(stored.commentThreads[0]);
    await dispatcher.instruction(
      'core.review.comment.upsert',
      {
        scope: other,
        commentThreads: [{ ...resolved, status: 'open' }],
        baseCommentThreads: [resolved],
      },
      writer('relay-reopen-1'),
    );
    expect(updates()).toMatchObject([
      {
        ...other,
        fingerprint: diff.fingerprint,
        review: { commentThreads: [{ status: 'open' }] },
      },
    ]);
  });

  it('replays a keyed write once and refuses its key with other parameters', async () => {
    const params = { scope: other, threadId: 'e1', body: 'Once.' };
    const first = await dispatcher.instruction(
      'core.review.comment.reply',
      params,
      writer('keyed-1'),
    );
    const repeat = await dispatcher.instruction(
      'core.review.comment.reply',
      params,
      writer('keyed-1'),
    );
    expect(repeat).toEqual(first);
    const stored = await persistence.readCodeReviewState(
      other.projectId,
      other.worktreeId,
    );
    expect(
      stored.commentThreads[0]?.comments.filter(({ body }) => body === 'Once.'),
    ).toHaveLength(1);
    await expect(
      dispatcher.instruction(
        'core.review.comment.reply',
        { ...params, body: 'Twice.' },
        writer('keyed-1'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'conflict' } });
  });

  it('refuses an unknown thread and a malformed one with typed errors', async () => {
    await expect(
      dispatcher.instruction(
        'core.review.comment.reply',
        { scope: other, threadId: 'missing', body: 'Hello?' },
        writer('missing-core.review.comment.reply'),
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found', code: 'core.review.threadNotFound' },
    });
    await expect(
      dispatcher.instruction(
        'core.review.comment.upsert',
        {
          scope: other,
          commentThreads: [
            {
              ...ReviewCommentThreadSchema.parse(thread('e2')),
              anchor: { source: 'code', quote: 'one', filePath: '../a.ts' },
            },
          ],
        },
        writer('malformed-1'),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
    // The IPC channel keeps the message it always gave.
    await expect(
      invoke(IPC_CHANNELS.codeReviewSaveComments, {
        ...other,
        commentThreads: [
          {
            ...thread('e2'),
            anchor: { ...thread('e2').anchor, filePath: '../a.ts' },
          },
        ],
      }),
    ).rejects.toThrow('This comment thread could not be saved.');
  });

  // core.review.comment.resolve isn't served yet. Code-review persistence
  // has no status change it makes under its lock, and that lock isn't
  // re-entrant, so a resolve composed over it would read and then save
  // outside one lock, and a thread deleted between the two would come back.
  // It is refused before anything runs, whichever binding sends it, and
  // nothing reads or writes the review: the desktop dispatcher doesn't
  // define it, the main window relay answers capability_unavailable, agents
  // can't reach it, and the advertised operations leave it out.
  it('refuses core.review.comment.resolve as unavailable, so a deleted thread stays deleted', async () => {
    const { statSync } = await import('node:fs');
    const { effectiveRuntimeOperations } = await import('@canopy/core-runtime');
    const { RELAY_DEFINITIONS } =
      await import('../canopy-runtime/renderer-relay/definitions');
    const { createRendererRelay } =
      await import('../canopy-runtime/renderer-relay/relay');
    const { createInterimInMemoryBindingProvider } =
      await import('../canopy-runtime/renderer-relay/interim-in-memory-binding');
    const resolveScope = {
      projectId: WORKSPACE_ID,
      worktreeId: 'golden-wt-resolve',
    };
    const resolvePath = getCodeReviewStateFilePath(
      resolveScope.projectId,
      resolveScope.worktreeId,
    );
    await invoke(IPC_CHANNELS.codeReviewSaveComments, {
      ...resolveScope,
      commentThreads: [thread('r1'), thread('r2')],
    });
    // The person deletes r1.
    await invoke(IPC_CHANNELS.codeReviewSaveComments, {
      ...resolveScope,
      commentThreads: [thread('r2')],
      baseCommentThreadIds: ['r1', 'r2'],
    });
    const bytes = readFileSync(resolvePath, 'utf8');
    const mtime = statSync(resolvePath).mtimeMs;
    // Every code-review persistence function the adapter or the update
    // publisher can call, and the scheduler's arm.
    const recorded = [
      ...(
        [
          'readCodeReviewState',
          'readCodeReviewStateProjection',
          'readReviewCommentThread',
          'saveCodeReviewComments',
          'appendReviewCommentReply',
          'setCodeReviewArmed',
          'setCodeReviewArtifact',
          'removeCodeReviewDiagramArtifact',
          'reevaluateReviewAnchors',
          'skippedCommentThreadsField',
        ] as const
      ).map((name) => jest.spyOn(persistence, name)),
      jest.spyOn(scheduler, 'armCodeReview'),
    ];
    sentPayloads.length = 0;
    dispatcherCalls.clear();
    const frame = {
      url: 'canopy://app',
      detached: false,
      isDestroyed: (): boolean => false,
    };
    const event = {
      sender: {
        id: 42,
        mainFrame: frame,
        getURL: (): string => frame.url,
        isDestroyed: (): boolean => false,
        on: (): void => undefined,
        removeListener: (): void => undefined,
      },
      senderFrame: frame,
    };
    const relay = createRendererRelay({
      bindingProvider: createInterimInMemoryBindingProvider(dispatcher),
      resolveSurface: () => ({
        surface: 'main',
        caller: {
          ...RENDERER,
          grants: ['core.review.read', 'core.review.write'],
        },
      }),
    });
    const params = (threadId: string): object => ({
      scope: resolveScope,
      threadId,
      resolved: true,
    });
    // The typed dispatcher has no core.review.comment.resolve to name, so
    // this calls it by name, as any binding would.
    const direct = (threadId: string, key: string): Promise<unknown> => {
      const instruction: unknown = Reflect.get(dispatcher, 'instruction');
      if (typeof instruction !== 'function')
        throw new Error('The dispatcher has no instruction method.');
      const call: unknown = Reflect.apply(instruction, dispatcher, [
        'core.review.comment.resolve',
        params(threadId),
        writer(key),
      ]);
      return Promise.resolve(call);
    };
    const relayed = (threadId: string, key: string): Promise<unknown> =>
      relay.invoke(event, {
        kind: 'request',
        method: 'core.review.comment.resolve',
        params: { ...params(threadId), _meta: { idempotencyKey: key } },
      });
    try {
      for (const [threadId, key] of [
        ['r1', 'resolve-direct-deleted'],
        ['r2', 'resolve-direct-kept'],
      ])
        await expect(direct(threadId, key)).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            message: 'The requested operation is unavailable.',
            retry: { kind: 'never' },
          },
        });
      // The relay allowlist names it; the relay refuses it, since the
      // desktop dispatcher doesn't define it.
      expect(
        relayAllows('main', 'instruction', 'core.review.comment.resolve'),
      ).toBe(true);
      for (const [threadId, key] of [
        ['r1', 'resolve-relay-deleted'],
        ['r2', 'resolve-relay-kept'],
      ])
        await expect(relayed(threadId, key)).resolves.toEqual({
          ok: false,
          error: {
            kind: 'capability_unavailable',
            message: 'core.review.comment.resolve is not available here.',
            retry: { kind: 'never' },
          },
        });
    } finally {
      relay.dispose();
      for (const spy of recorded) spy.mockRestore();
    }
    for (const spy of recorded) expect(spy).not.toHaveBeenCalled();
    // Only the two direct calls reached the dispatcher.
    expect(dispatched().map(({ name }) => name)).toEqual([
      'core.review.comment.resolve',
      'core.review.comment.resolve',
    ]);
    expect(readFileSync(resolvePath, 'utf8')).toBe(bytes);
    expect(statSync(resolvePath).mtimeMs).toBe(mtime);
    expect(updates()).toEqual([]);
    const stored = await persistence.readCodeReviewState(
      resolveScope.projectId,
      resolveScope.worktreeId,
    );
    expect(
      stored.commentThreads.map(({ id, status }) => ({ id, status })),
    ).toEqual([{ id: 'r2', status: 'open' }]);
    // What the main window relay advertises in its handshake and routes,
    // RELAY_DEFINITIONS, built from the desktop dispatcher's definitions:
    // the four review operations the desktop serves, and never resolve.
    const served = [
      'core.review.arm',
      'core.review.comment.reply',
      'core.review.comment.upsert',
      'core.review.get',
    ];
    expect(
      [
        ...Object.keys(RELAY_DEFINITIONS.queries),
        ...Object.keys(RELAY_DEFINITIONS.instructions),
        ...Object.keys(RELAY_DEFINITIONS.streams),
      ]
        .filter((name) => name.startsWith('core.review.'))
        .sort(),
    ).toEqual(served);
    // The runtime manifest, asked for unavailable operations too, never
    // offers resolve to an interface caller holding the write grant.
    expect(
      effectiveRuntimeOperations({
        profile: 'core+worker',
        definitions: RELAY_DEFINITIONS,
        principal: 'interface',
        grants: ['core.review.read', 'core.review.write'],
        includeUnavailable: true,
      }).find(({ name }) => name === 'core.review.comment.resolve'),
    ).toBeUndefined();
  });

  it('answers stopped for a worktree whose review state was removed', async () => {
    // The previous suite drained this worktree's review for deletion.
    await expect(
      dispatcher.instruction('core.review.arm', { scope }, writer('stopped-1')),
    ).resolves.toEqual({ status: 'stopped' });
    await expect(
      dispatcher.instruction(
        'core.review.comment.upsert',
        { scope, commentThreads: [] },
        writer('stopped-2'),
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', code: 'core.review.stopped' },
    });
    await expect(
      invoke(IPC_CHANNELS.codeReviewSaveComments, {
        ...scope,
        commentThreads: [],
      }),
    ).rejects.toThrow('Code review state is being removed for this worktree.');
  });

  // Code-review persistence stores a finished generation's annotations as
  // they were written, as develop's generator and scheduler hand them over:
  // the file's bytes are develop's. A core.review read normalises each path
  // before the repository-relative check, and leaves out and counts one that
  // still leaves the repository, writing nothing.
  it("normalises a finished generation's annotation paths on read, and leaves out and counts the ones outside the repository", async () => {
    const annotationsScope = {
      projectId: WORKSPACE_ID,
      worktreeId: 'golden-wt-annotations',
    };
    const annotation = (id: string, filePath: string): ReviewAnnotation => ({
      id,
      repoId: '__workspace_root__',
      filePath,
      side: 'new',
      lineStart: 1,
      lineEnd: 1,
      kind: 'explanation',
      title: `Note ${id}`,
      body: 'Explains a line.',
    });
    await persistence.setCodeReviewArtifact(
      annotationsScope.projectId,
      annotationsScope.worktreeId,
      'annotations',
      {
        derivedFromFingerprint: 'fp-1',
        status: 'generating',
        data: null,
      },
    );
    // A model may spell a repository path with a leading `./`, a doubled
    // separator or a `..` that stays inside; a path that still leaves the
    // repository after normalisation is left out on its own and counted.
    const ready = {
      derivedFromFingerprint: 'fp-1',
      status: 'ready' as const,
      generatedAt: '2026-11-17T00:00:00.000Z',
      data: {
        schemaVersion: 1 as const,
        annotations: [
          annotation('a1', './src/a.ts'),
          annotation('a2', 'src//b.ts'),
          annotation('a3', '../outside.ts'),
          annotation('a4', 'src/../../outside.ts'),
          annotation('a5', '/etc/passwd'),
          annotation('a6', 'src\\..\\..\\outside.ts'),
          annotation('a7', 'C:\\outside.ts'),
          // Refused as written; kept only because normalisation runs first.
          annotation('a8', 'src/../src/c.ts'),
          annotation('a9', 'src/d.ts'),
        ],
      },
    };
    await persistence.setCodeReviewArtifact(
      annotationsScope.projectId,
      annotationsScope.worktreeId,
      'annotations',
      ready,
    );
    const annotationsPath = getCodeReviewStateFilePath(
      annotationsScope.projectId,
      annotationsScope.worktreeId,
    );
    const written = readFileSync(annotationsPath, 'utf8');
    const onDisk: unknown = JSON.parse(written);
    // Stored exactly as handed over: no path rewritten, no count added.
    expect(onDisk).toHaveProperty('annotations', ready);
    const review = await persistence.readCodeReviewState(
      annotationsScope.projectId,
      annotationsScope.worktreeId,
    );
    expect(review.annotations?.status).toBe('ready');
    expect(
      review.annotations?.data?.annotations.map(({ filePath }) => filePath),
    ).toEqual([
      './src/a.ts',
      'src//b.ts',
      '../outside.ts',
      'src/../../outside.ts',
      '/etc/passwd',
      'src\\..\\..\\outside.ts',
      'C:\\outside.ts',
      'src/../src/c.ts',
      'src/d.ts',
    ]);
    expect(review.annotations?.skippedAnnotations).toBeUndefined();
    const answered = await invoke<CodeReviewGetResponse>(
      IPC_CHANNELS.codeReviewGet,
      annotationsScope,
    );
    expect(answered.review.annotations?.status).toBe('ready');
    expect(
      answered.review.annotations?.data?.annotations.map(
        ({ id, filePath }) => ({ id, filePath }),
      ),
    ).toEqual([
      { id: 'a1', filePath: 'src/a.ts' },
      { id: 'a2', filePath: 'src/b.ts' },
      { id: 'a8', filePath: 'src/c.ts' },
      { id: 'a9', filePath: 'src/d.ts' },
    ]);
    expect(answered.review.annotations?.skippedAnnotations).toBe(5);
    expect(readFileSync(annotationsPath, 'utf8')).toBe(written);
  });

  // Code-review persistence keeps a stored annotation path such as
  // `./src/a.ts` as written, and the file stays writable. A core.review read
  // shows it normalised and leaves out and counts one outside the
  // repository; a write that does not replace the annotations carries them
  // through unchanged.
  // The artifacts are fresh, so arming writes the arming and nothing else.
  it('carries stored annotations through writes unchanged while a read normalises and counts them', async () => {
    const carryScope = {
      projectId: WORKSPACE_ID,
      worktreeId: 'golden-wt-carry',
    };
    const carryPath = getCodeReviewStateFilePath(
      carryScope.projectId,
      carryScope.worktreeId,
    );
    const stored = (filePath: string, id: string): object => ({
      id,
      repoId: '__workspace_root__',
      filePath,
      side: 'new',
      lineStart: 1,
      lineEnd: 1,
      kind: 'explanation',
      title: `Note ${id}`,
      body: 'Explains a line.',
    });
    const fingerprint = diff.fingerprint;
    const annotations = {
      derivedFromFingerprint: fingerprint,
      status: 'ready',
      generatedAt: '2026-11-17T00:00:00.000Z',
      data: {
        schemaVersion: 1,
        annotations: [
          stored('./src/a.ts', 'a1'),
          stored('src//b.ts', 'a2'),
          stored('/etc/passwd', 'a3'),
        ],
      },
    };
    const storedThread = {
      id: 'c1',
      status: 'open',
      createdAt: '2026-11-16T00:00:00.000Z',
      anchorState: 'matched',
      anchor: { source: 'code', quote: 'one', filePath: 'src/a.ts' },
      comments: [
        {
          id: 'c1-1',
          author: 'user',
          body: 'Why one?',
          createdAt: '2026-11-16T00:00:00.000Z',
        },
      ],
    };
    writeJson(carryPath, {
      version: 1,
      armed: false,
      commentThreads: [storedThread],
      annotations,
      diagrams: {
        logicDiff: {
          derivedFromFingerprint: fingerprint,
          status: 'ready',
          generatedAt: '2026-11-17T00:00:00.000Z',
          data: logicDiff,
        },
      },
    });
    const storedAnnotations = (): unknown => {
      const parsed: unknown = JSON.parse(readFileSync(carryPath, 'utf8'));
      return typeof parsed === 'object' &&
        parsed !== null &&
        'annotations' in parsed
        ? parsed.annotations
        : undefined;
    };
    const savedThread = {
      ...storedThread,
      comments: [
        ...storedThread.comments,
        {
          id: 'c1-2',
          author: 'user',
          body: 'And two?',
          createdAt: '2026-11-17T00:00:00.000Z',
        },
      ],
    };
    await expect(
      invoke(IPC_CHANNELS.codeReviewSaveComments, {
        ...carryScope,
        commentThreads: [savedThread],
      }),
    ).resolves.toMatchObject({ commentThreads: [savedThread] });
    expect(storedAnnotations()).toEqual(annotations);
    await expect(
      invoke(IPC_CHANNELS.codeReviewArm, carryScope),
    ).resolves.toEqual({ status: 'fresh' });
    expect(storedAnnotations()).toEqual(annotations);
    // The save's and the arm's code-review:updated pushes carry the review as
    // code-review persistence wrote it, as develop's pushes do: the stored
    // annotations as written, the one outside the repository included, and
    // no annotation count. Only a read normalises and counts them.
    const pushed = updates();
    expect(pushed).toHaveLength(2);
    for (const update of pushed)
      expect(update).toMatchObject({ ...carryScope, review: { annotations } });
    expect(JSON.stringify(pushed)).not.toContain('skippedAnnotations');
    const answered = await invoke<CodeReviewGetResponse>(
      IPC_CHANNELS.codeReviewGet,
      carryScope,
    );
    expect(answered.mutationFailure).toBeUndefined();
    expect(answered.review.armed).toBe(true);
    expect(answered.review.commentThreads).toEqual([savedThread]);
    expect(answered.review.annotations?.skippedAnnotations).toBe(1);
    expect(calls).toEqual([]);
    expect(
      answered.review.annotations?.data?.annotations.map(
        ({ id, filePath }) => ({
          id,
          filePath,
        }),
      ),
    ).toEqual([
      { id: 'a1', filePath: 'src/a.ts' },
      { id: 'a2', filePath: 'src/b.ts' },
    ]);
  });

  // Develop refused a stored diagram whose body the desktop reader drops
  // (CAN-6848), so its next write could not store it as null. A diagram
  // with the right schema version and a malformed body is lossy_state, and
  // every write is refused before anything is written.
  it.each(['logicDiff', 'dataModelDiff'] as const)(
    'refuses writes over a stored %s with a malformed body and leaves the file as it is',
    async (kind) => {
      const malformedScope = {
        projectId: WORKSPACE_ID,
        worktreeId: `golden-wt-malformed-${kind.toLowerCase()}`,
      };
      const malformedPath = getCodeReviewStateFilePath(
        malformedScope.projectId,
        malformedScope.worktreeId,
      );
      writeJson(malformedPath, {
        version: 1,
        armed: false,
        commentThreads: [],
        diagrams: {
          [kind]: {
            derivedFromFingerprint: 'fp-old',
            status: 'ready',
            data: {
              schemaVersion: PLAN_DIAGRAM_SCHEMA_VERSION,
              current: 'damaged',
            },
          },
        },
      });
      const raw = readFileSync(malformedPath, 'utf8');
      const refusal = {
        code: 'code_review_state_unavailable',
        reason: 'lossy_state',
      };
      await expect(
        persistence.setCodeReviewArmed(
          malformedScope.projectId,
          malformedScope.worktreeId,
        ),
      ).rejects.toMatchObject(refusal);
      expect(readFileSync(malformedPath, 'utf8')).toBe(raw);
      await expect(
        persistence.setCodeReviewArtifact(
          malformedScope.projectId,
          malformedScope.worktreeId,
          kind,
          {
            derivedFromFingerprint: 'fp-new',
            status: 'generating',
            data: null,
          },
        ),
      ).rejects.toMatchObject(refusal);
      expect(readFileSync(malformedPath, 'utf8')).toBe(raw);
      await expect(
        invoke(IPC_CHANNELS.codeReviewArm, malformedScope),
      ).rejects.toMatchObject(refusal);
      expect(readFileSync(malformedPath, 'utf8')).toBe(raw);
      const answered = await invoke<CodeReviewGetResponse>(
        IPC_CHANNELS.codeReviewGet,
        malformedScope,
      );
      expect(answered.mutationFailure).toMatchObject(refusal);
      expect(answered.review.diagrams[kind]).toMatchObject({
        status: 'ready',
        data: null,
      });
      expect(calls).toEqual([]);
      expect(updates()).toEqual([]);
    },
  );

  it('serves review state to the main window relay, reads only when read-only, and nothing to App Advisor or Remote Control', () => {
    const writes = [
      'core.review.arm',
      'core.review.comment.upsert',
      'core.review.comment.reply',
      'core.review.comment.resolve',
    ];
    expect(relayAllows('main', 'query', 'core.review.get')).toBe(true);
    expect(relayAllows('main', 'query', 'core.review.get', 'read-only')).toBe(
      true,
    );
    expect(relayAllows('app-advisor', 'query', 'core.review.get')).toBe(false);
    for (const method of writes) {
      expect(relayAllows('main', 'instruction', method)).toBe(true);
      expect(relayAllows('main', 'instruction', method, 'read-only')).toBe(
        false,
      );
      expect(relayAllows('app-advisor', 'instruction', method)).toBe(false);
    }
    // A paired controller never reaches the relay; it keeps the channels.
    for (const kind of ['desktop', 'mobile', 'browser', 'hosted'] as const)
      expect(
        controllerMayInvoke(
          kind,
          IPC_CHANNELS.canopyCoreRelay,
          [{ kind: 'query', method: 'core.review.get' }],
          getRemoteChannelDisposition,
        ),
      ).toBe(false);
  });

  // CAN-6848 on core.review: a write over a stored review it cannot write
  // safely is refused before anything is written, whichever caller sends it.
  describe('refusal before any write, for each core.review caller (CAN-6848)', () => {
    const lossyScope = {
      projectId: WORKSPACE_ID,
      worktreeId: 'golden-wt-lossy',
    };
    const lossyPath = (): string =>
      getCodeReviewStateFilePath(lossyScope.projectId, lossyScope.worktreeId);
    const lossy = `${JSON.stringify(
      {
        version: 1,
        armed: true,
        commentThreads: [thread('l1')],
        diagrams: {},
        future: { evidence: true },
      },
      null,
      2,
    )}\n`;
    const install = (raw: string): void => {
      rmSync(lossyPath(), { recursive: true, force: true });
      mkdirSync(join(lossyPath(), '..'), { recursive: true });
      writeFileSync(lossyPath(), raw);
    };
    const refusal = {
      code: 'code_review_state_unavailable',
      reason: 'lossy_state',
    };
    const message =
      "Couldn't update this code review because code-review.json could not be read safely. Keep the original file and repair it before trying again.";
    const damaged = (stateFailure: string): unknown => ({
      kind: 'failed_precondition',
      code: 'core.review.damagedState',
      message,
      details: { reason: 'DAMAGED_STATE', stateFailure },
    });
    const save = (): Promise<unknown> =>
      invoke(IPC_CHANNELS.codeReviewSaveComments, {
        ...lossyScope,
        commentThreads: [thread('l1'), thread('l2')],
      });
    /** Each core.review call since the case began, by caller, in name order. */
    const principals = (): string[] =>
      dispatched()
        .map(({ name, caller }) =>
          caller && typeof caller === 'object' && 'principalId' in caller
            ? `${name} ${String(caller.principalId)}`
            : name,
        )
        .sort();

    beforeEach(() => {
      install(lossy);
      dispatcherCalls.clear();
    });

    it('refuses the renderer through the IPC channels and reports why on get', async () => {
      await expect(save()).rejects.toMatchObject(refusal);
      await expect(
        invoke(IPC_CHANNELS.codeReviewArm, lossyScope),
      ).rejects.toMatchObject(refusal);
      expect(readFileSync(lossyPath(), 'utf8')).toBe(lossy);
      await expect(
        invoke(IPC_CHANNELS.codeReviewGet, lossyScope),
      ).resolves.toMatchObject({
        review: { commentThreads: [thread('l1')] },
        mutationFailure: { ...refusal, message },
      });
      expect(principals()).toEqual([
        'core.review.arm local-desktop-user',
        'core.review.comment.upsert local-desktop-user',
        'core.review.get local-desktop-user',
      ]);
      expect(updates()).toEqual([]);
      expect(calls).toEqual([]);
    });

    // The relay passes no `details` of a core error to the renderer, so the
    // window learns the reason from core.review.get's `stateFailure`.
    it('refuses the main window through the renderer relay, and its get says why', async () => {
      const { createRendererRelay } =
        await import('../canopy-runtime/renderer-relay/relay');
      const { createInterimInMemoryBindingProvider } =
        await import('../canopy-runtime/renderer-relay/interim-in-memory-binding');
      const frame = {
        url: 'canopy://app',
        detached: false,
        isDestroyed: (): boolean => false,
      };
      const event = {
        sender: {
          id: 41,
          mainFrame: frame,
          getURL: (): string => frame.url,
          isDestroyed: (): boolean => false,
          on: (): void => undefined,
          removeListener: (): void => undefined,
        },
        senderFrame: frame,
      };
      const relay = createRendererRelay({
        bindingProvider: createInterimInMemoryBindingProvider(dispatcher),
        resolveSurface: () => ({
          surface: 'main',
          caller: {
            ...RENDERER,
            grants: ['core.review.read', 'core.review.write'],
          },
        }),
      });
      const relayed = (method: string, params: object): Promise<unknown> =>
        relay.invoke(event, { kind: 'request', method, params });
      const refusedOverRelay = {
        ok: false,
        error: {
          kind: 'failed_precondition',
          code: 'core.review.damagedState',
          message,
        },
      };
      try {
        await expect(
          relayed('core.review.comment.upsert', {
            scope: lossyScope,
            commentThreads: [thread('l1'), thread('l2')],
            _meta: { idempotencyKey: 'relay-lossy' },
          }),
        ).resolves.toMatchObject(refusedOverRelay);
        await expect(
          relayed('core.review.comment.reply', {
            scope: lossyScope,
            threadId: 'l1',
            body: 'Because.',
            _meta: { idempotencyKey: 'relay-lossy-reply' },
          }),
        ).resolves.toMatchObject(refusedOverRelay);
        expect(readFileSync(lossyPath(), 'utf8')).toBe(lossy);
        await expect(
          relayed('core.review.get', { scope: lossyScope }),
        ).resolves.toMatchObject({
          ok: true,
          value: {
            review: { commentThreads: [thread('l1')] },
            stateFailure: 'lossy_state',
          },
        });
      } finally {
        relay.dispose();
      }
      expect(principals()).toEqual([
        'core.review.comment.reply local-desktop-renderer:main',
        'core.review.comment.upsert local-desktop-renderer:main',
        'core.review.get local-desktop-renderer:main',
      ]);
      // One relay session: the refused writes and the read share one caller.
      const callers = dispatched().map(({ caller }) => caller);
      expect(callers).toHaveLength(3);
      for (const caller of callers) expect(caller).toEqual(callers[0]);
      expect(updates()).toEqual([]);
    });

    it("refuses a paired controller's device through the IPC channels", async () => {
      ipcCaller = {
        principalId: 'remote-device:golden-device',
        clientInstanceId: 'remote-bridge:7',
        authorityId: 'desktop-local',
        interfaceKind: 'desktop',
        grants: ['core.workspace.read', 'core.chat.write'],
      };
      await expect(save()).rejects.toMatchObject(refusal);
      await expect(
        invoke(IPC_CHANNELS.codeReviewArm, lossyScope),
      ).rejects.toMatchObject(refusal);
      expect(readFileSync(lossyPath(), 'utf8')).toBe(lossy);
      expect(principals()).toEqual([
        'core.review.arm remote-device:golden-device',
        'core.review.comment.upsert remote-device:golden-device',
      ]);
      expect(updates()).toEqual([]);
      expect(calls).toEqual([]);
    });

    it('refuses the agent comment tools with each reason, while they can still read the thread', async () => {
      const { agentCoreOperations } =
        await import('../canopy-tools/agent-core-operations');
      const client = await import('../canopy-tools/review-comment-core-client');
      const tools = agentCoreOperations('review', dispatcher);
      const reply = (): Promise<unknown> =>
        client.replyToReviewCommentThread(
          { ...lossyScope, threadId: 'l1', body: 'Because.', resolve: true },
          tools,
        );
      await expect(
        client.readReviewCommentThread(
          { ...lossyScope, threadId: 'l1' },
          tools,
        ),
      ).resolves.toEqual({ ok: true, mode: 'single', thread: thread('l1') });
      await expect(reply()).rejects.toMatchObject({
        payload: damaged('lossy_state'),
      });
      expect(readFileSync(lossyPath(), 'utf8')).toBe(lossy);
      for (const [stateFailure, raw] of [
        ['invalid_json', '{"version": 1, "commentThreads": ['],
        ['unsupported_version', '{"version": 2, "commentThreads": []}'],
      ]) {
        install(raw);
        await expect(reply()).rejects.toMatchObject({
          payload: damaged(stateFailure),
        });
        expect(readFileSync(lossyPath(), 'utf8')).toBe(raw);
      }
      rmSync(lossyPath(), { force: true });
      mkdirSync(lossyPath());
      writeFileSync(join(lossyPath(), 'evidence'), 'keep');
      try {
        await expect(reply()).rejects.toMatchObject({
          payload: damaged('read_failed'),
        });
        expect(readFileSync(join(lossyPath(), 'evidence'), 'utf8')).toBe(
          'keep',
        );
      } finally {
        rmSync(lossyPath(), { recursive: true, force: true });
      }
      expect(principals()).toEqual([
        ...Array.from(
          { length: 4 },
          () => 'core.review.comment.reply desktop-review-comment-tools',
        ),
        'core.review.get desktop-review-comment-tools',
      ]);
      expect(updates()).toEqual([]);
    });
  });
});

// CAN-9913 PR 7.11aa (folds 7.11h; Ruling 17:00 option b): this computer's own window's
// code-review:get, routed to the daemon, fails closed on a daemon outage.
// The real IPC handler and desktop dispatcher run; only the daemon session,
// health, platform and the worktree row are doubled. A Remote Control
// bridge is told apart by its caller alone, as in production.
import type * as FailClosedHealth from '../canopy-runtime/electron-daemon-health';
import type * as FailClosedAccess from '../canopy-runtime/electron-daemon-access';
import type * as FailClosedConnection from '../canopy-runtime/electron-daemon-connection';
import type * as FailClosedPlatform from '@canopy/core-platform';
import type * as FailClosedRows from '../lib/workspace-persistence';
import type * as FailClosedResolve from '../lib/resolve-worktree';
import type * as FailClosedIpcCaller from '../canopy-runtime/desktop-ipc-caller';
import type * as FailClosedCoreClient from '@canopy/core-client';

describe('code-review:get fails closed on a daemon outage for a local window (CAN-9913 PR 7.11aa)', () => {
  const WINDOW: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [],
  };
  const ON_DAEMON = {
    review: { version: 1, armed: true, commentThreads: [], diagrams: {} },
    fingerprint: 'fp-daemon',
  };
  const UNAVAILABLE = {
    payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
  };

  let health: typeof FailClosedHealth;
  let access: typeof FailClosedAccess;
  let markUnreachable: (typeof FailClosedConnection)['markUnreachable'];
  let platform: typeof FailClosedPlatform;
  let rows: typeof FailClosedRows;
  let resolve: typeof FailClosedResolve;
  let remoteBridgeCaller: (typeof FailClosedIpcCaller)['remoteBridgeCaller'];
  let CanopyClientError: (typeof FailClosedCoreClient)['CanopyClientError'];

  let latched = false;
  let host = 'linux';
  const noteFallback = jest.fn();
  const filesContext = jest.fn<Promise<unknown>, []>();
  const connect = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const spies: jest.SpyInstance[] = [];

  beforeAll(async () => {
    health = await import('../canopy-runtime/electron-daemon-health');
    access = await import('../canopy-runtime/electron-daemon-access');
    ({ markUnreachable } =
      await import('../canopy-runtime/electron-daemon-connection'));
    platform = await import('@canopy/core-platform');
    rows = await import('../lib/workspace-persistence');
    resolve = await import('../lib/resolve-worktree');
    ({ remoteBridgeCaller } =
      await import('../canopy-runtime/desktop-ipc-caller'));
    ({ CanopyClientError } = await import('@canopy/core-client'));
  });

  beforeEach(() => {
    latched = false;
    host = 'linux';
    ipcCaller = WINDOW;
    noteFallback.mockReset();
    filesContext.mockReset().mockResolvedValue({ authorityId: 'local' });
    connect.mockReset();
    jest.mocked(logMainProcessWarn).mockClear();
    const owner = new AbortController();
    spies.push(
      jest.spyOn(health, 'getElectronDaemonHealth').mockReturnValue({
        setConsumerEnabled: (): void => undefined,
        isLatched: (): boolean => latched,
        noteFallback: (...args: unknown[]): void => {
          noteFallback(...args);
        },
      } as unknown as ReturnType<
        (typeof FailClosedHealth)['getElectronDaemonHealth']
      >),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(
          () =>
            filesContext() as ReturnType<
              (typeof FailClosedAccess)['getElectronDaemonFilesContext']
            >,
        ),
      jest.spyOn(access, 'getElectronDaemonConnections').mockReturnValue({
        get: (caller: unknown, signal: unknown) => connect(caller, signal),
      } as unknown as ReturnType<
        (typeof FailClosedAccess)['getElectronDaemonConnections']
      >),
      jest.spyOn(access, 'getElectronDaemonCallerLifetime').mockReturnValue({
        ownerFor: (): AbortSignal => owner.signal,
      } as unknown as ReturnType<
        (typeof FailClosedAccess)['getElectronDaemonCallerLifetime']
      >),
      jest
        .spyOn(platform, 'hostPlatformOperatingSystem')
        .mockImplementation(
          () =>
            host as ReturnType<
              (typeof FailClosedPlatform)['hostPlatformOperatingSystem']
            >,
        ),
      jest
        .spyOn(rows, 'readWorkspaceWorktrees')
        .mockResolvedValue([
          { uuid: WORKTREE_ID, trackedBaseBranch: 'main' },
        ] as unknown as Awaited<
          ReturnType<(typeof FailClosedRows)['readWorkspaceWorktrees']>
        >),
      jest
        .spyOn(resolve, 'resolveWorktreeTargetIds')
        .mockImplementation((projectId: string, worktreeId: string) => ({
          projectId,
          worktreeId,
        })),
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    ipcCaller = RENDERER;
  });

  function session(
    answer: () => Promise<unknown>,
    options: { signal?: AbortSignal; advertised?: boolean } = {},
  ): {
    client: unknown;
    query: jest.Mock<Promise<unknown>, [string, unknown, unknown?]>;
  } {
    const query = jest.fn<Promise<unknown>, [string, unknown, unknown?]>(() =>
      answer(),
    );
    return {
      client: {
        query,
        signal: options.signal ?? new AbortController().signal,
        manifest: { has: (): boolean => options.advertised ?? true },
      },
      query,
    };
  }
  const refused = (payload: Record<string, unknown>) => (): Promise<never> =>
    Promise.reject(
      new CanopyClientError({
        message: 'refused',
        retry: { kind: 'never' },
        ...payload,
      } as ConstructorParameters<
        (typeof FailClosedCoreClient)['CanopyClientError']
      >[0]),
    );
  const get = (): Promise<CodeReviewGetResponse> =>
    invoke<CodeReviewGetResponse>(IPC_CHANNELS.codeReviewGet, scope);
  const inProcessReads = (): number =>
    dispatcherCalls.calls().filter(([name]) => name === 'core.review.get')
      .length;

  it.each(['linux', 'darwin', 'win32'])(
    'refuses as unavailable while the daemon is latched on %s, reading nothing in process',
    async (os) => {
      host = os;
      latched = true;
      await expect(get()).rejects.toMatchObject(UNAVAILABLE);
      expect(filesContext).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
      expect(inProcessReads()).toBe(0);
      expect(logMainProcessWarn).not.toHaveBeenCalled();
    },
  );

  const outages: [string, () => void, string][] = [
    [
      'a daemon host that cannot be set up',
      (): unknown => filesContext.mockRejectedValue(new Error('no host')),
      'host_unavailable',
    ],
    [
      'an unreachable daemon',
      (): unknown =>
        connect.mockRejectedValue(
          markUnreachable(new Error('spawn failed'), 'start_failed'),
        ),
      'start_failed',
    ],
    [
      'a session that closes under the read',
      (): void => {
        const closed = new AbortController();
        closed.abort();
        connect.mockResolvedValue({
          client: session(refused({ kind: 'cancelled' }), {
            signal: closed.signal,
          }).client,
        });
      },
      'connection_lost',
    ],
  ];
  // Past the route table no step reads the platform; win32 proves the
  // CAN-10349 flip reaches each refusal.
  it.each(
    ['linux', 'win32'].flatMap((os) =>
      outages.map(
        ([label, set, reason]): [string, string, () => void, string] => [
          label,
          os,
          set,
          reason,
        ],
      ),
    ),
  )(
    'refuses as unavailable after %s on %s, reading nothing in process',
    async (_label, os, set, reason) => {
      host = os;
      set();
      await expect(get()).rejects.toMatchObject(UNAVAILABLE);
      expect(noteFallback).toHaveBeenCalledWith('review_reads', reason);
      expect(inProcessReads()).toBe(0);
    },
  );

  it.each(['linux', 'win32'])(
    'refuses a read the daemon took after the lease lapsed on %s as unavailable',
    async (os) => {
      host = os;
      connect.mockResolvedValue({
        client: session(refused({ kind: 'not_found' })).client,
      });
      await expect(get()).rejects.toMatchObject(UNAVAILABLE);
      expect(inProcessReads()).toBe(0);
    },
  );

  it.each([
    [0, false],
    [60_000, false],
    [60_000, true],
  ])(
    'reloads a mounted window review on recovery after %i ms without a review update (late recovery refused: %s)',
    async (outageMs, lateRefusal) => {
      const { JSDOM } = await import('jsdom');
      const { act, createElement } = await import('react');
      const { toIpcRejection } = await import('../ipc/app-error-rejection');
      const preload = await import('../../preload/ipc-app-errors');
      const { useWorktreeReview } =
        await import('../../renderer/src/components/code-review/useWorktreeReview');
      const dom = new JSDOM('<!doctype html><main></main>');
      const globals = globalThis as Record<string, unknown>;
      const saved = ['window', 'document', 'IS_REACT_ACT_ENVIRONMENT'].map(
        (key) => [key, globals[key]] as const,
      );
      const listeners = new Set<(status: { state: string }) => void>();
      const read = jest.fn((request: typeof scope) =>
        invoke<CodeReviewGetResponse>(
          IPC_CHANNELS.codeReviewGet,
          request,
        ).catch((error: unknown) =>
          preload.restoreIpcAppError(
            new Error(
              `Error invoking remote method '${IPC_CHANNELS.codeReviewGet}': ${String(toIpcRejection(IPC_CHANNELS.codeReviewGet, error))}`,
            ),
          ),
        ),
      );
      Object.assign(dom.window, {
        appErrors: {
          resolveOperationFailure: preload.resolveIpcOperationFailure,
        },
        api: {
          codeReview: { get: read, onUpdated: () => (): void => undefined },
          remoteControl: { getContext: () => ({ mode: 'local' }) },
          backgroundService: {
            onStatusChanged: (
              listener: (status: { state: string }) => void,
            ) => {
              listeners.add(listener);
              return (): void => {
                listeners.delete(listener);
              };
            },
          },
        },
      });
      function Review(): string {
        const entry = useWorktreeReview(WORKSPACE_ID, WORKTREE_ID, true, false);
        return (
          entry.review?.diagrams.logicDiff?.derivedFromFingerprint ??
          entry.error ??
          ''
        );
      }
      globals.window = dom.window;
      globals.document = dom.window.document;
      globals.IS_REACT_ACT_ENVIRONMENT = true;
      try {
        const { createRoot } = await import('react-dom/client');
        const host = dom.window.document.body;
        const root = createRoot(host);
        jest.useFakeTimers({
          doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
        });
        try {
          latched = true;
          await act(async () => {
            root.render(createElement(Review));
            await jest.advanceTimersByTimeAsync(0);
          });
          expect(read).toHaveBeenCalledTimes(1);
          if (outageMs) {
            await act(async () => jest.advanceTimersByTimeAsync(outageMs));
          }
          const attempts = read.mock.calls.length;
          if (lateRefusal) {
            // Retries are spent; health recovers before this session's lease
            // does, so the recovery read is refused again.
            await act(async () => {
              for (const listener of [...listeners]) listener({ state: 'ok' });
              await jest.advanceTimersByTimeAsync(0);
            });
            expect(read).toHaveBeenCalledTimes(attempts + 1);
            expect(listeners.size).toBe(1);
          }
          expect(connect).not.toHaveBeenCalled();
          latched = false;
          const savedReview = {
            fingerprint: ON_DAEMON.fingerprint,
            review: {
              ...ON_DAEMON.review,
              armed: false,
              diagrams: {
                logicDiff: {
                  derivedFromFingerprint: ON_DAEMON.fingerprint,
                  status: 'ready',
                  generatedAt: '2026-11-17T00:00:00.000Z',
                  data: logicDiff,
                },
              },
            },
          };
          connect.mockResolvedValue(
            session(() => Promise.resolve(savedReview)),
          );
          if (lateRefusal) {
            // No further status event: the re-armed bounded retry reads it.
            await act(async () => jest.advanceTimersByTimeAsync(1_000));
          } else {
            await act(async () => {
              for (const listener of [...listeners]) listener({ state: 'ok' });
              await jest.advanceTimersByTimeAsync(0);
            });
          }
          expect(host.textContent).toBe(ON_DAEMON.fingerprint);
          expect(attempts).toBe(outageMs ? 6 : 1);
          await act(async () => jest.advanceTimersByTimeAsync(60_000));
          expect(read.mock.calls).toEqual(
            Array(attempts + (lateRefusal ? 2 : 1)).fill([scope]),
          );
          expect(inProcessReads()).toBe(0);
          expect(listeners.size).toBe(0);
        } finally {
          act(() => root.unmount());
          jest.useRealTimers();
        }
      } finally {
        for (const [key, value] of saved) globals[key] = value;
        dom.window.close();
      }
    },
  );

  it("answers the daemon's review unchanged when it serves the read", async () => {
    const daemon = session(() => Promise.resolve(ON_DAEMON));
    connect.mockResolvedValue({ client: daemon.client });
    await expect(get()).resolves.toMatchObject({
      review: { armed: true },
      fingerprint: 'fp-daemon',
    });
    expect(daemon.query.mock.calls[0]?.slice(0, 2)).toEqual([
      'core.review.get',
      { scope },
    ]);
    expect(inProcessReads()).toBe(0);
  });

  it.each<[string, () => void]>([
    [
      'a daemon that advertises no core.review.get',
      (): unknown =>
        connect.mockResolvedValue({
          client: session(() => Promise.resolve(ON_DAEMON), {
            advertised: false,
          }).client,
        }),
    ],
    [
      "the daemon's capability_unavailable refusal",
      (): unknown =>
        connect.mockResolvedValue({
          client: session(refused({ kind: 'capability_unavailable' })).client,
        }),
    ],
    [
      "the daemon's untracked-base refusal",
      (): unknown =>
        connect.mockResolvedValue({
          client: session(
            refused({
              kind: 'unavailable',
              code: 'core.review.untrackedBase',
              details: { reason: 'UNTRACKED_BASE' },
            }),
          ).client,
        }),
    ],
  ])('still reads in process after %s', async (_label, set) => {
    set();
    expect((await get()).fingerprint).not.toBe(ON_DAEMON.fingerprint);
    expect(inProcessReads()).toBe(1);
  });

  it.each<[string, () => void]>([
    [
      'a worktree with no tracked base, even while latched',
      (): void => {
        latched = true;
        jest
          .mocked(rows.readWorkspaceWorktrees)
          .mockResolvedValue([{ uuid: WORKTREE_ID }] as unknown as Awaited<
            ReturnType<(typeof FailClosedRows)['readWorkspaceWorktrees']>
          >);
      },
    ],
    [
      'a Remote Control bridge sender while the daemon is latched',
      (): void => {
        latched = true;
        ipcCaller = remoteBridgeCaller(
          { controllerDeviceId: 'phone-1', bridgeId: 1 },
          [],
        );
      },
    ],
    [
      'a Remote Control bridge sender on Windows while the daemon is latched',
      (): void => {
        host = 'win32';
        latched = true;
        ipcCaller = remoteBridgeCaller(
          { controllerDeviceId: 'phone-1', bridgeId: 1 },
          [],
        );
      },
    ],
    [
      'a Remote Control bridge sender after the daemon is found unreachable',
      (): void => {
        ipcCaller = remoteBridgeCaller(
          { controllerDeviceId: 'phone-1', bridgeId: 1 },
          [],
        );
        connect.mockRejectedValue(
          markUnreachable(new Error('spawn failed'), 'start_failed'),
        );
      },
    ],
  ])('reads %s in process, never asking the daemon', async (_label, set) => {
    set();
    expect((await get()).fingerprint).not.toBe(ON_DAEMON.fingerprint);
    expect(connect).not.toHaveBeenCalled();
    expect(inProcessReads()).toBe(1);
  });
});

import type * as ReviewOwnerMod from '../pipelines/daemon-pipeline-owner';
import type * as ReviewRouteMod from '../lib/daemon-review-route';
import type * as ReviewProtocolMod from '@canopy/protocol/canopy-core';
import type * as ReviewHostMod from '../canopy-runtime/electron-daemon-host';
import type * as ReviewDaemonOwnerMod from '../canopy-runtime/electron-daemon-owner';
import type { CanopyFramedConnection } from '@canopy/core-transport/types';
import type {
  CanopyErrorPayload,
  CanopyJsonRpcMessage,
  CanopyJsonValue,
  CanopyRetryDirective,
} from '@canopy/protocol/canopy-core';

describe('code-review:generate and code-review:modal-open daemon route (CAN-9910)', () => {
  const WINDOW: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [],
  };
  const controlScope = {
    projectId: WORKSPACE_ID,
    worktreeId: 'daemon-control-wt',
  };
  const UNAVAILABLE = {
    payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
  };

  let health: typeof FailClosedHealth;
  let access: typeof FailClosedAccess;
  let markUnreachable: (typeof FailClosedConnection)['markUnreachable'];
  let platform: typeof FailClosedPlatform;
  let remoteBridgeCaller: (typeof FailClosedIpcCaller)['remoteBridgeCaller'];
  let CanopyClientError: (typeof FailClosedCoreClient)['CanopyClientError'];
  let createCanopyClient: (typeof FailClosedCoreClient)['createCanopyClient'];
  let protocolMod: typeof ReviewProtocolMod;
  let hostMod: typeof ReviewHostMod;
  let daemonOwnerMod: typeof ReviewDaemonOwnerMod;
  let pipelineOwner: typeof ReviewOwnerMod;
  let reviewRoute: typeof ReviewRouteMod;

  type ConnectionSession = Awaited<
    ReturnType<
      ReturnType<
        (typeof FailClosedAccess)['getElectronDaemonConnections']
      >['get']
    >
  >;
  type DaemonStatusListener = Parameters<
    ReturnType<
      (typeof FailClosedHealth)['getElectronDaemonHealth']
    >['onStatusChanged']
  >[0];
  type StatusEvent = Parameters<DaemonStatusListener>[0];

  let latched = false;
  let host: 'darwin' | 'linux' | 'win32' = 'linux';
  const noteFallback = jest.fn();
  const filesContext = jest.fn<
    Promise<{ authorityId: string; canonicalDataRoot: string }>,
    []
  >();
  const connect = jest.fn<
    Promise<ConnectionSession>,
    Parameters<
      ReturnType<
        (typeof FailClosedAccess)['getElectronDaemonConnections']
      >['get']
    >
  >();
  const ensureOwner = jest.fn<Promise<void>, []>();
  const statusListeners = new Set<DaemonStatusListener>();
  const ownerOpenListeners = new Set<() => void>();
  const ownerCloseListeners = new Set<() => void>();
  const spies: jest.SpyInstance[] = [];
  const openSessions: ConnectionSession[] = [];

  beforeAll(async () => {
    health = await import('../canopy-runtime/electron-daemon-health');
    access = await import('../canopy-runtime/electron-daemon-access');
    ({ markUnreachable } =
      await import('../canopy-runtime/electron-daemon-connection'));
    platform = await import('@canopy/core-platform');
    ({ remoteBridgeCaller } =
      await import('../canopy-runtime/desktop-ipc-caller'));
    ({ CanopyClientError, createCanopyClient } =
      await import('@canopy/core-client'));
    protocolMod = await import('@canopy/protocol/canopy-core');
    hostMod = await import('../canopy-runtime/electron-daemon-host');
    daemonOwnerMod = await import('../canopy-runtime/electron-daemon-owner');
    pipelineOwner = await import('../pipelines/daemon-pipeline-owner');
    reviewRoute = await import('../lib/daemon-review-route');
  });

  beforeEach(() => {
    reviewRoute.resetDaemonReviewControlRouteForTests();
    latched = false;
    host = 'linux';
    ipcCaller = WINDOW;
    noteFallback.mockReset();
    filesContext
      .mockReset()
      .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: '/tmp' });
    connect.mockReset();
    ensureOwner.mockReset().mockResolvedValue(undefined);
    statusListeners.clear();
    ownerOpenListeners.clear();
    ownerCloseListeners.clear();
    jest.mocked(logMainProcessWarn).mockClear();
    const daemonHealth = health.getElectronDaemonHealth();
    const daemonConnections = access.getElectronDaemonConnections();
    spies.push(
      jest
        .spyOn(daemonHealth, 'setConsumerEnabled')
        .mockImplementation((): void => undefined),
      jest
        .spyOn(daemonHealth, 'isLatched')
        .mockImplementation((): boolean => latched),
      jest
        .spyOn(daemonHealth, 'noteFallback')
        .mockImplementation((...args): void => {
          noteFallback(...args);
        }),
      jest
        .spyOn(daemonHealth, 'onStatusChanged')
        .mockImplementation((listener): (() => void) => {
          statusListeners.add(listener);
          return (): void => {
            statusListeners.delete(listener);
          };
        }),
      jest
        .spyOn(access, 'getElectronDaemonFilesContext')
        .mockImplementation(() => filesContext()),
      jest
        .spyOn(daemonConnections, 'get')
        .mockImplementation((caller, ownerSignal, options) =>
          connect(caller, ownerSignal, options),
        ),
      jest
        .spyOn(platform, 'hostPlatformOperatingSystem')
        .mockImplementation(() => host),
      jest
        .spyOn(pipelineOwner, 'ensureDaemonPipelineOwnerSettlement')
        .mockImplementation(() => ensureOwner()),
      jest
        .spyOn(pipelineOwner, 'onDaemonPipelineOwnerOpened')
        .mockImplementation((listener) => {
          ownerOpenListeners.add(listener);
          return (): void => {
            ownerOpenListeners.delete(listener);
          };
        }),
      jest
        .spyOn(pipelineOwner, 'onDaemonPipelineOwnerClosed')
        .mockImplementation((listener) => {
          ownerCloseListeners.add(listener);
          return (): void => {
            ownerCloseListeners.delete(listener);
          };
        }),
    );
  });

  afterEach(async () => {
    for (const session of openSessions.splice(0)) {
      await session.close();
    }
    for (const spy of spies.splice(0)) spy.mockRestore();
    reviewRoute.resetDaemonReviewControlRouteForTests();
    ipcCaller = RENDERER;
  });

  async function makeSession(
    answer: (
      op: string,
      params: unknown,
      opts: { metadata: unknown },
    ) => Promise<CanopyJsonValue>,
    options: { advertised?: boolean; closeAfterOpen?: boolean } = {},
  ): Promise<{
    calls: Array<{ op: string; params: unknown; metadata: unknown }>;
    session: ConnectionSession;
  }> {
    const calls: Array<{ op: string; params: unknown; metadata: unknown }> = [];
    const controller = new AbortController();
    const inbox: CanopyJsonRpcMessage[] = [];
    const waiters: Array<{
      resolve: (msg: CanopyJsonRpcMessage) => void;
      reject: (err: unknown) => void;
    }> = [];
    const push = (msg: CanopyJsonRpcMessage): void => {
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(msg);
      else inbox.push(msg);
    };
    const closeConnection = (): void => {
      if (controller.signal.aborted) return;
      const err = new CanopyClientError({
        kind: 'cancelled',
        message: 'closed',
        retry: { kind: 'never' },
      });
      controller.abort(err);
      for (const waiter of waiters.splice(0)) waiter.reject(err);
    };
    const connection: CanopyFramedConnection = {
      connectionId: 'test-review-conn',
      signal: controller.signal,
      async send(message): Promise<void> {
        if (controller.signal.aborted) {
          throw new CanopyClientError({
            kind: 'cancelled',
            message: 'closed',
            retry: { kind: 'never' },
          });
        }
        if (!('method' in message) || !('id' in message)) return;
        if (message.method === 'core.runtime.initialize') {
          push({
            jsonrpc: '2.0',
            id: message.id,
            result: {
              runtime: {
                runtimeId: 'test-runtime',
                hostId: 'test-host',
                authorityId: 'local',
                profile: 'core+worker',
                daemonEpoch: 'epoch-1',
                protocolVersions: [1],
                state: 'ready',
                buildVersion: '1.0.0',
              },
              selectedProtocolVersion: 1,
              capabilities: {
                operations:
                  options.advertised === false
                    ? []
                    : [
                        'core.review.create',
                        'core.review.view.setOpen',
                        'core.review.arm',
                        'core.review.comment.upsert',
                        'core.review.comment.reply',
                      ],
                events: [],
                streams: [],
              },
              limits: {},
              authentication: { required: false, methods: [] },
            },
          });
          return;
        }
        const rawParams =
          typeof message.params === 'object' && message.params !== null
            ? message.params
            : {};
        const metadata = Reflect.get(rawParams, '_meta');
        const cleanParams: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rawParams)) {
          if (k !== '_meta') cleanParams[k] = v;
        }
        calls.push({ op: message.method, params: cleanParams, metadata });
        try {
          const result = await answer(message.method, cleanParams, {
            metadata,
          });
          push({ jsonrpc: '2.0', id: message.id, result });
        } catch (error) {
          if (error instanceof CanopyClientError) {
            push({
              jsonrpc: '2.0',
              id: message.id,
              error: {
                code: protocolMod.CANOPY_JSON_RPC_ERROR_CODES[
                  error.payload.kind
                ],
                message: error.payload.message,
                data: error.payload,
              },
            });
            return;
          }
          push({
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: protocolMod.CANOPY_JSON_RPC_ERROR_CODES.internal,
              message: 'internal',
              data: {
                kind: 'internal',
                message: 'internal',
                retry: { kind: 'never' },
              },
            },
          });
        }
      },
      receive(): Promise<CanopyJsonRpcMessage> {
        const next = inbox.shift();
        if (next) return Promise.resolve(next);
        if (controller.signal.aborted) {
          return Promise.reject(
            new CanopyClientError({
              kind: 'cancelled',
              message: 'closed',
              retry: { kind: 'never' },
            }),
          );
        }
        return new Promise<CanopyJsonRpcMessage>((resolve, reject) => {
          waiters.push({ resolve, reject });
        });
      },
      openChannel(): Promise<never> {
        return Promise.reject(new Error('unused'));
      },
      onChannel(): () => void {
        return (): void => undefined;
      },
      close: closeConnection,
    };

    const client = await createCanopyClient({
      connection,
      clientName: 'desktop-test',
      clientVersion: '1.0.0',
      definitions: hostMod.ELECTRON_DAEMON_DEFINITIONS,
    });
    if (options.closeAfterOpen) await client.close();
    const session: ConnectionSession = {
      signal: client.signal,
      client,
      lease: {
        state: 'active',
        lease: null,
        register: (): (() => void) => (): void => undefined,
      },
      close: () => client.close(),
    };
    openSessions.push(session);
    return { calls, session };
  }

  const refused =
    (
      payload: Omit<CanopyErrorPayload, 'message' | 'retry'> & {
        message?: string;
        retry?: CanopyRetryDirective;
      },
    ) =>
    (): Promise<never> =>
      Promise.reject(
        new CanopyClientError({
          message: 'refused',
          retry: { kind: 'never' },
          ...payload,
        }),
      );

  const okStatus = (): StatusEvent => ({
    ...health.getElectronDaemonHealth().getStatus(),
    state: 'ok',
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'routes code-review:generate to core.review.create on %s and opens owner settlement first',
    async (os) => {
      host = os;
      const order: string[] = [];
      ensureOwner.mockImplementation(() => {
        order.push('owner');
        return Promise.resolve();
      });
      const sess = await makeSession(() => {
        order.push('instruction');
        return Promise.resolve({ status: 'generated' });
      });
      connect.mockResolvedValue(sess.session);

      const result = await invoke<CodeReviewGenerationResult>(
        IPC_CHANNELS.codeReviewGenerate,
        scope,
      );
      expect(result).toEqual({ status: 'generated' });
      expect(order).toEqual(['owner', 'instruction']);
      expect(sess.calls).toHaveLength(1);
      const firstCall = sess.calls[0];
      expect(firstCall?.op).toBe('core.review.create');
      expect(firstCall?.params).toEqual({ scope });
      const idempotencyKey: unknown =
        typeof firstCall?.metadata === 'object' && firstCall.metadata !== null
          ? Reflect.get(firstCall.metadata, 'idempotencyKey')
          : undefined;
      expect(
        typeof idempotencyKey === 'string' && idempotencyKey.length > 0,
      ).toBe(true);
      expect(calls).toEqual([]);
    },
  );

  it.each(['darwin', 'linux', 'win32'] as const)(
    'fails closed on %s for code-review:generate and code-review:modal-open while latched and cleans up leaseGenerations',
    async (os) => {
      host = os;
      latched = true;
      await expect(
        invoke(IPC_CHANNELS.codeReviewGenerate, scope),
      ).rejects.toMatchObject(UNAVAILABLE);
      await expect(
        invoke(IPC_CHANNELS.codeReviewModalOpen, { ...scope, open: true }),
      ).rejects.toMatchObject(UNAVAILABLE);
      expect(connect).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(reviewRoute.getDaemonReviewControlRouteStateForTests()).toEqual({
        leaseGenerations: 0,
        activeOpenLeases: 0,
        pendingCloseLeases: 0,
        leasesNeedingResync: 0,
      });
    },
  );

  it('fails closed on unreachable daemon, closed session, or generic owner-channel outage without in-process fallback', async () => {
    connect.mockRejectedValueOnce(
      markUnreachable(new Error('spawn failed'), 'start_failed'),
    );
    await expect(
      invoke(IPC_CHANNELS.codeReviewGenerate, scope),
    ).rejects.toMatchObject(UNAVAILABLE);
    expect(noteFallback).toHaveBeenCalledWith('review_reads', 'start_failed');

    const closedSess = await makeSession(refused({ kind: 'cancelled' }), {
      closeAfterOpen: true,
    });
    connect.mockResolvedValueOnce(closedSess.session);
    await expect(
      invoke(IPC_CHANNELS.codeReviewGenerate, scope),
    ).rejects.toMatchObject(UNAVAILABLE);
    expect(noteFallback).toHaveBeenCalledWith(
      'review_reads',
      'connection_lost',
    );

    // A non-live probe in electron-daemon-owner throws generic failed_precondition
    // ownerUnavailable without unauthenticated/claim-refusal proof: must fail closed.
    const liveSess = await makeSession(() =>
      Promise.resolve({ status: 'generated' }),
    );
    connect.mockResolvedValueOnce(liveSess.session);
    ensureOwner.mockRejectedValueOnce(
      new CanopyClientError({
        kind: 'failed_precondition',
        message: "This app is not the background service's owner.",
        retry: { kind: 'never' },
      }),
    );
    await expect(
      invoke(IPC_CHANNELS.codeReviewGenerate, controlScope),
    ).rejects.toMatchObject(UNAVAILABLE);
    expect(calls).toEqual([]);
  });

  it('falls back in process on confirmed non-owner or unsupported owner claim refusal, and fails closed on retryable claim refusals', async () => {
    const liveSess = await makeSession(() =>
      Promise.resolve({ status: 'generated' }),
    );
    connect.mockResolvedValueOnce(liveSess.session);
    const refusedSpy = jest
      .spyOn(daemonOwnerMod, 'isDaemonOwnerRefusedForGood')
      .mockReturnValueOnce(true);
    try {
      ensureOwner.mockRejectedValueOnce(
        markUnreachable(
          new CanopyClientError({
            kind: 'unauthenticated',
            message: 'owner proof refused',
            retry: { kind: 'never' },
          }),
          'start_failed',
        ),
      );
      const res = await invoke<CodeReviewGenerationResult>(
        IPC_CHANNELS.codeReviewGenerate,
        controlScope,
      );
      expect(['fresh', 'empty', 'generated', 'queued', 'error']).toContain(
        res.status,
      );
      expect(logMainProcessWarn).toHaveBeenCalledWith(
        '[review-control] ran in process',
        { operation: 'create', reason: 'capability_unavailable' },
      );
    } finally {
      refusedSpy.mockRestore();
    }

    connect.mockResolvedValueOnce(liveSess.session);
    const unsupportedSpy = jest
      .spyOn(daemonOwnerMod, 'isDaemonOwnerClaimUnsupported')
      .mockReturnValueOnce(true);
    try {
      ensureOwner.mockRejectedValueOnce(
        markUnreachable(
          new CanopyClientError({
            kind: 'failed_precondition',
            message: 'claimOwner unsupported',
            retry: { kind: 'never' },
          }),
          'start_failed',
        ),
      );
      const resUnsupported = await invoke<CodeReviewGenerationResult>(
        IPC_CHANNELS.codeReviewGenerate,
        controlScope,
      );
      expect(['fresh', 'empty', 'generated', 'queued', 'error']).toContain(
        resUnsupported.status,
      );
    } finally {
      unsupportedSpy.mockRestore();
    }

    // peerRefused and invalidState are retryable (electron-daemon-owner.ts),
    // so both fail closed as unavailable and never fall back in process.
    for (const retryableCode of [
      protocolMod.CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused,
      protocolMod.CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState,
    ]) {
      calls.length = 0;
      connect.mockResolvedValueOnce(liveSess.session);
      ensureOwner.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'failed_precondition',
          code: retryableCode,
          message: 'retryable claim refusal',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        invoke(IPC_CHANNELS.codeReviewGenerate, controlScope),
      ).rejects.toMatchObject(UNAVAILABLE);
      expect(calls).toEqual([]);
    }
  });

  it('projects core.review.damagedState back into CodeReviewStateAdmissionError without host paths', async () => {
    const sess = await makeSession(
      refused({
        kind: 'failed_precondition',
        code: 'core.review.damagedState',
        details: { reason: 'DAMAGED_STATE', stateFailure: 'invalid_json' },
      }),
    );
    connect.mockResolvedValue(sess.session);
    await expect(
      invoke(IPC_CHANNELS.codeReviewGenerate, scope),
    ).rejects.toMatchObject({
      code: 'code_review_state_unavailable',
      reason: 'invalid_json',
      filePath: '',
    });
  });

  it('falls back in process when daemon does not advertise core.review.create or refuses capability_unavailable', async () => {
    const unadvertised = await makeSession(
      () => Promise.resolve({ status: 'generated' }),
      { advertised: false },
    );
    connect.mockResolvedValueOnce(unadvertised.session);
    const res1 = await invoke<CodeReviewGenerationResult>(
      IPC_CHANNELS.codeReviewGenerate,
      controlScope,
    );
    expect(['fresh', 'empty', 'generated', 'queued', 'error']).toContain(
      res1.status,
    );
    expect(logMainProcessWarn).toHaveBeenCalledWith(
      '[review-control] ran in process',
      { operation: 'create', reason: 'capability_unavailable' },
    );

    const refusedCap = await makeSession(
      refused({ kind: 'capability_unavailable' }),
    );
    connect.mockResolvedValueOnce(refusedCap.session);
    const res2 = await invoke<CodeReviewGenerationResult>(
      IPC_CHANNELS.codeReviewGenerate,
      controlScope,
    );
    expect(['fresh', 'empty', 'generated', 'queued', 'error']).toContain(
      res2.status,
    );

    // Compatibility open/close pairs clean up leaseGenerations, and a close
    // for an in-process-served open always closes in process even if the
    // daemon later advertises core.review.view.setOpen or is latched.
    const coreSchedulerMod =
      await import('../canopy-runtime/core-review-scheduler');
    const setOpenSpy = jest.spyOn(coreSchedulerMod, 'setCodeReviewModalOpen');
    try {
      connect.mockResolvedValueOnce(unadvertised.session);
      await invoke(IPC_CHANNELS.codeReviewModalOpen, {
        ...controlScope,
        open: true,
        consumerId: 'compat-1',
      });
      expect(setOpenSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          projectId: controlScope.projectId,
          worktreeId: controlScope.worktreeId,
          open: true,
        }),
        true,
        expect.any(Function),
        'compat-1',
      );
      // Even when daemon is now latched (or upgraded to serve view.setOpen),
      // the matching close runs in process so the worktree is never left polled.
      latched = true;
      await invoke(IPC_CHANNELS.codeReviewModalOpen, {
        ...controlScope,
        open: false,
        consumerId: 'compat-1',
      });
      expect(setOpenSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          projectId: controlScope.projectId,
          worktreeId: controlScope.worktreeId,
          open: false,
        }),
        false,
        expect.any(Function),
        'compat-1',
      );
      latched = false;
      expect(reviewRoute.getDaemonReviewControlRouteStateForTests()).toEqual({
        leaseGenerations: 0,
        activeOpenLeases: 0,
        pendingCloseLeases: 0,
        leasesNeedingResync: 0,
      });
    } finally {
      setOpenSpy.mockRestore();
    }
  });

  it('records a pending close when a daemon modal-open reaches the daemon and the session then drops (m1)', async () => {
    const droppedSess = await makeSession(() => {
      void droppedSess.session.close();
      return Promise.reject(
        new CanopyClientError({
          kind: 'cancelled',
          message: 'dropped mid-open',
          retry: { kind: 'never' },
        }),
      );
    });
    connect.mockResolvedValueOnce(droppedSess.session);
    await expect(
      invoke(IPC_CHANNELS.codeReviewModalOpen, {
        ...controlScope,
        open: true,
        consumerId: 'drop-after-send',
      }),
    ).rejects.toMatchObject(UNAVAILABLE);
    expect(
      reviewRoute.getDaemonReviewControlRouteStateForTests().pendingCloseLeases,
    ).toBe(1);

    const recoveredOps: Array<{ open: boolean; consumerId?: unknown }> = [];
    const recoveredSess = await makeSession((op, params) => {
      expect(op).toBe('core.review.view.setOpen');
      recoveredOps.push({
        open:
          typeof params === 'object' &&
          params !== null &&
          Reflect.get(params, 'open') === true,
        consumerId:
          typeof params === 'object' && params !== null
            ? Reflect.get(params, 'consumerId')
            : undefined,
      });
      return Promise.resolve({ openConsumers: 0 });
    });
    connect.mockResolvedValue(recoveredSess.session);
    for (const cb of statusListeners) cb(okStatus());
    await new Promise((r) => setTimeout(r, 15));
    expect(recoveredOps).toEqual([
      { open: false, consumerId: 'drop-after-send' },
    ]);
    expect(reviewRoute.getDaemonReviewControlRouteStateForTests()).toEqual({
      leaseGenerations: 0,
      activeOpenLeases: 0,
      pendingCloseLeases: 0,
      leasesNeedingResync: 0,
    });
  });

  it('keeps Remote Control bridge callers in process without contacting the daemon', async () => {
    latched = true;
    ipcCaller = remoteBridgeCaller(
      { controllerDeviceId: 'phone-1', bridgeId: 1 },
      [],
    );
    const res = await invoke<CodeReviewGenerationResult>(
      IPC_CHANNELS.codeReviewGenerate,
      controlScope,
    );
    expect(['fresh', 'empty', 'generated', 'queued', 'error']).toContain(
      res.status,
    );
    await invoke(IPC_CHANNELS.codeReviewModalOpen, {
      ...controlScope,
      open: true,
      consumerId: 'rc-1',
    });
    await invoke(IPC_CHANNELS.codeReviewModalOpen, {
      ...controlScope,
      open: false,
      consumerId: 'rc-1',
    });
    expect(connect).not.toHaveBeenCalled();
  });

  it('serializes open->destroyed teardown, replays on owner open without global health transitions, and retains failed replays and closes for retry', async () => {
    host = 'win32';
    const openGate = gate();
    const seen: boolean[] = [];
    let failNextOpen = false;
    let failNextClose = false;
    const sess = await makeSession(async (op, params) => {
      expect(op).toBe('core.review.view.setOpen');
      const isOpen =
        typeof params === 'object' &&
        params !== null &&
        Reflect.get(params, 'open') === true;
      if (isOpen && seen.length === 0) await openGate.promise;
      if (isOpen && failNextOpen) {
        failNextOpen = false;
        throw new CanopyClientError({
          kind: 'unavailable',
          message: 'transient',
          retry: { kind: 'same_request' },
        });
      }
      if (!isOpen && failNextClose) {
        failNextClose = false;
        throw new CanopyClientError({
          kind: 'not_found',
          message: 'lapsed lease',
          retry: { kind: 'never' },
        });
      }
      seen.push(isOpen);
      return { openConsumers: isOpen ? 1 : 0 };
    });
    connect.mockResolvedValue(sess.session);

    let onDestroyed: (() => void) | undefined;
    const sender = {
      id: 1,
      once: (event: string, listener: () => void): void => {
        if (event === 'destroyed') onDestroyed = listener;
      },
      on: (): void => undefined,
    };
    const handler = handlers.get(IPC_CHANNELS.codeReviewModalOpen);
    if (!handler) throw new Error('missing modal-open handler');

    const opening = Promise.resolve(
      handler({ sender }, { ...scope, open: true, consumerId: 'modal-win' }),
    );
    // Destroy fires while open:true is still in flight; open:false MUST wait.
    onDestroyed?.();
    await Promise.resolve();
    expect(seen).toEqual([]);
    openGate.release();
    await opening;
    await new Promise((r) => setTimeout(r, 15));
    expect(seen).toEqual([true, false]);

    // Open again, simulate owner disconnect + owner reopen while global health
    // stays 'ok' (no status event!). First replay fails -> retained in
    // leasesNeedingResync; second owner open succeeds.
    await Promise.resolve(
      handler({ sender }, { ...scope, open: true, consumerId: 'modal-keep' }),
    );
    for (const cb of ownerCloseListeners) cb();
    failNextOpen = true;
    for (const cb of ownerOpenListeners) cb();
    await new Promise((r) => setTimeout(r, 15));
    expect(
      reviewRoute.getDaemonReviewControlRouteStateForTests()
        .leasesNeedingResync,
    ).toBe(1);
    for (const cb of ownerOpenListeners) cb();
    await new Promise((r) => setTimeout(r, 15));
    expect(seen).toEqual([true, false, true, true]);
    expect(
      reviewRoute.getDaemonReviewControlRouteStateForTests()
        .leasesNeedingResync,
    ).toBe(0);

    // Failed close (lapsed review session lease while owner stream stays live)
    // retains pendingCloseLeases and window cleanup until acknowledged.
    failNextClose = true;
    await expect(
      Promise.resolve(
        handler(
          { sender },
          { ...scope, open: false, consumerId: 'modal-keep' },
        ),
      ),
    ).rejects.toMatchObject(UNAVAILABLE);
    expect(
      reviewRoute.getDaemonReviewControlRouteStateForTests().pendingCloseLeases,
    ).toBe(1);
    // Health ok flushes the pending close and clears bookkeeping.
    for (const cb of statusListeners) cb(okStatus());
    await new Promise((r) => setTimeout(r, 15));
    expect(seen).toEqual([true, false, true, true, false]);
    expect(reviewRoute.getDaemonReviewControlRouteStateForTests()).toEqual({
      leaseGenerations: 0,
      activeOpenLeases: 0,
      pendingCloseLeases: 0,
      leasesNeedingResync: 0,
    });
  });

  it('serves owner.review.refresh and owner.review.pollTick with fixed public errors and withdrawal cancellation', async () => {
    type ScopeHandler = NonNullable<
      Parameters<typeof pipelineOwner.setDaemonPipelineOwnerScopeHandler>[1]
    >;
    let registered: ScopeHandler | undefined;
    const setSpy = jest
      .spyOn(pipelineOwner, 'setDaemonPipelineOwnerScopeHandler')
      .mockImplementation((ownerScope, fn) => {
        if (ownerScope === 'core:review' && fn) {
          registered = fn;
        }
      });
    try {
      const refreshMock = jest.fn<
        Promise<CodeReviewGenerationResult>,
        [typeof scope, AbortSignal]
      >();
      const noteActivityMock = jest.fn<void, [typeof scope]>();
      reviewRoute.serveCodeReviewOwnerRequests({
        refresh: refreshMock,
        noteActivity: noteActivityMock,
      });
      expect(registered).toBeDefined();
      const baseRequest = {
        requestId: 'req-1',
        executionId: 'core:review',
        jobId: '_refresh',
        stepId: '_refresh',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      };
      const sig = new AbortController().signal;

      refreshMock.mockResolvedValueOnce({ status: 'generated' });
      expect(
        await registered?.(
          {
            ...baseRequest,
            request: { action: 'owner.review.refresh', scope },
          },
          sig,
        ),
      ).toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'review.refresh',
            outcome: 'result',
            status: 'generated',
          },
        },
      });

      // Raw provider/path error strings stay local and never cross the wire.
      refreshMock.mockResolvedValueOnce({
        status: 'error',
        error: 'Provider failure at /Users/secret/worktree/src/app.ts: 401 key',
      });
      expect(
        await registered?.(
          {
            ...baseRequest,
            request: { action: 'owner.review.refresh', scope },
          },
          sig,
        ),
      ).toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'review.refresh',
            outcome: 'result',
            status: 'error',
            error: 'Unable to generate diagrams.',
          },
        },
      });

      // Withdrawal aborts the signal passed to handlers.refresh and suppresses
      // publishing a stale result back over the owner channel.
      const cancelController = new AbortController();
      let receivedSignal: AbortSignal | undefined;
      refreshMock.mockImplementationOnce((_s, s) => {
        receivedSignal = s;
        cancelController.abort();
        return Promise.resolve({ status: 'generated' });
      });
      expect(
        await registered?.(
          {
            ...baseRequest,
            request: { action: 'owner.review.refresh', scope },
          },
          cancelController.signal,
        ),
      ).toEqual({
        result: {
          status: 'failure',
          failureReason: null,
          message: 'Code review refresh cancelled.',
          outputs: {},
        },
      });
      expect(receivedSignal).toBe(cancelController.signal);
      expect(receivedSignal?.aborted).toBe(true);

      // Scheduler refresh honors AbortSignal before starting AND mid-run
      // after 'generating' placeholders are saved: spinner always clears.
      const preAborted = new AbortController();
      preAborted.abort();
      const { requestManualCodeReviewRefresh } =
        await import('../canopy-runtime/core-review-scheduler');
      expect(
        await requestManualCodeReviewRefresh(
          controlScope,
          () => null,
          preAborted.signal,
        ),
      ).toEqual({ status: 'stopped' });

      // Mid-run cancel with NO previous artifacts: placeholders settle to error.
      const freshCancelScope = {
        projectId: WORKSPACE_ID,
        worktreeId: 'mid-cancel-fresh-wt',
      };
      const prevFp = diff.fingerprint;
      diff.fingerprint = 'fp-mid-cancel-1';
      calls.length = 0;
      hold = gate();
      const midCancelFresh = new AbortController();
      try {
        const running = requestManualCodeReviewRefresh(
          freshCancelScope,
          () => null,
          midCancelFresh.signal,
        );
        await waitFor(
          () => calls.length > 0,
          'fresh mid-cancel run to reach generators',
        );
        const midState = await persistence.readCodeReviewState(
          freshCancelScope.projectId,
          freshCancelScope.worktreeId,
        );
        expect(midState.annotations?.status).toBe('generating');
        expect(midState.diagrams.logicDiff?.status).toBe('generating');

        midCancelFresh.abort();
        hold.release();
        hold = null;
        expect(await running).toEqual({ status: 'stopped' });

        const afterFresh = await persistence.readCodeReviewState(
          freshCancelScope.projectId,
          freshCancelScope.worktreeId,
        );
        expect(afterFresh.annotations?.status).toBe('error');
        expect(afterFresh.diagrams.logicDiff?.status).toBe('error');

        // Seed ready artifacts, then cancel mid-refresh -> restores prior ready
        // artifacts so the spinner clears without losing the previous review.
        const readyCancelScope = {
          projectId: WORKSPACE_ID,
          worktreeId: 'mid-cancel-ready-wt',
        };
        diff.fingerprint = 'fp-mid-cancel-ready-1';
        expect(
          await requestManualCodeReviewRefresh(readyCancelScope, () => null),
        ).toEqual({ status: 'generated' });
        const beforeCancel = await persistence.readCodeReviewState(
          readyCancelScope.projectId,
          readyCancelScope.worktreeId,
        );
        expect(beforeCancel.annotations?.status).toBe('ready');
        expect(beforeCancel.diagrams.logicDiff?.status).toBe('ready');

        diff.fingerprint = 'fp-mid-cancel-ready-2';
        calls.length = 0;
        hold = gate();
        const midCancelReady = new AbortController();
        const runningReady = requestManualCodeReviewRefresh(
          readyCancelScope,
          () => null,
          midCancelReady.signal,
        );
        await waitFor(
          () => calls.length > 0,
          'ready mid-cancel run to reach generators',
        );
        const midReadyState = await persistence.readCodeReviewState(
          readyCancelScope.projectId,
          readyCancelScope.worktreeId,
        );
        expect(midReadyState.annotations?.status).toBe('generating');
        expect(midReadyState.diagrams.logicDiff?.status).toBe('generating');

        midCancelReady.abort();
        hold.release();
        hold = null;
        expect(await runningReady).toEqual({ status: 'stopped' });

        const afterReady = await persistence.readCodeReviewState(
          readyCancelScope.projectId,
          readyCancelScope.worktreeId,
        );
        expect(afterReady.annotations).toEqual(beforeCancel.annotations);
        expect(afterReady.diagrams.logicDiff).toEqual(
          beforeCancel.diagrams.logicDiff,
        );
      } finally {
        hold?.release();
        hold = null;
        diff.fingerprint = prevFp;
      }

      refreshMock.mockRejectedValueOnce(
        new persistence.CodeReviewStateAdmissionError(
          scope.projectId,
          scope.worktreeId,
          '/secret/path/code-review.json',
          'lossy_state',
        ),
      );
      expect(
        await registered?.(
          {
            ...baseRequest,
            request: { action: 'owner.review.refresh', scope },
          },
          sig,
        ),
      ).toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'review.refresh',
            outcome: 'refused',
            reason: 'DAMAGED_STATE',
            stateFailure: 'lossy_state',
          },
        },
      });

      expect(
        await registered?.(
          {
            ...baseRequest,
            request: { action: 'owner.review.pollTick', scopes: [scope] },
          },
          sig,
        ),
      ).toEqual({
        result: {
          status: 'owner',
          value: { kind: 'review.pollTick', acknowledged: 1 },
        },
      });
      expect(noteActivityMock).toHaveBeenCalledWith(scope);
    } finally {
      setSpy.mockRestore();
    }
  });

  it.each(['darwin', 'linux', 'win32'] as const)(
    'routes core.review.arm, comment.upsert and comment.reply through core-daemon on %s with owner settlement and caller-scoped keys',
    async (os) => {
      host = os;
      const sampleThread = {
        id: 'dt-1',
        status: 'open' as const,
        createdAt: '2026-12-19T20:00:00.000Z',
        anchor: {
          source: 'code' as const,
          quote: 'one',
          filePath: 'src/a.ts',
          lineStart: 1,
          lineEnd: 1,
        },
        anchorState: 'matched' as const,
        comments: [
          {
            id: 'dc-1',
            author: 'user' as const,
            body: 'Check?',
            createdAt: '2026-12-19T20:00:00.000Z',
          },
        ],
      };
      const daemonReview = {
        version: 1 as const,
        armed: true,
        commentThreads: [sampleThread],
        diagrams: {},
      };
      const order: string[] = [];
      ensureOwner.mockImplementation(() => {
        order.push('owner');
        return Promise.resolve();
      });
      const sess = await makeSession((op) => {
        order.push(op);
        if (op === 'core.review.arm')
          return Promise.resolve({ status: 'generated' });
        return Promise.resolve({ review: daemonReview });
      });
      connect.mockResolvedValue(sess.session);

      // Local window IPC -> core.review.arm & core.review.comment.upsert
      const armRes = await invoke<CodeReviewGenerationResult>(
        IPC_CHANNELS.codeReviewArm,
        controlScope,
      );
      expect(armRes).toEqual({ status: 'generated' });
      const saveRes = await invoke<CodeReviewFile>(
        IPC_CHANNELS.codeReviewSaveComments,
        {
          ...controlScope,
          commentThreads: [sampleThread],
          baseCommentThreadIds: ['dt-1'],
        },
      );
      expect(saveRes.commentThreads).toHaveLength(1);

      // Local renderer-relay caller -> core.review.comment.reply
      const relayCallerA: CanopyCallerDescriptor = {
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:1',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.review.write'],
      };
      const relayCallerB: CanopyCallerDescriptor = {
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'renderer-relay:2',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.review.write'],
      };
      const sharedKey = `shared-key-${os}`;
      const replyResA = await dispatcher.instruction(
        'core.review.comment.reply',
        { scope: controlScope, threadId: 'dt-1', body: 'Ack', resolve: true },
        { caller: relayCallerA, metadata: { idempotencyKey: sharedKey } },
      );
      expect(replyResA).toEqual({ review: daemonReview });
      await dispatcher.instruction(
        'core.review.comment.reply',
        { scope: controlScope, threadId: 'dt-1', body: 'Ack', resolve: true },
        { caller: relayCallerB, metadata: { idempotencyKey: sharedKey } },
      );

      expect(order).toEqual([
        'owner',
        'core.review.arm',
        'owner',
        'core.review.comment.upsert',
        'owner',
        'core.review.comment.reply',
        'owner',
        'core.review.comment.reply',
      ]);
      // Caller-scoped forwarded keys prevent collisions across callers sharing electron-main:review.
      const replyKeyA: unknown = Reflect.get(
        sess.calls[2]?.metadata as object,
        'idempotencyKey',
      );
      const replyKeyB: unknown = Reflect.get(
        sess.calls[3]?.metadata as object,
        'idempotencyKey',
      );
      expect(replyKeyA).toBe(
        reviewRoute.forwardedReviewKey(
          'core.review.comment.reply',
          relayCallerA,
          sharedKey,
        ),
      );
      expect(replyKeyB).toBe(
        reviewRoute.forwardedReviewKey(
          'core.review.comment.reply',
          relayCallerB,
          sharedKey,
        ),
      );
      expect(replyKeyA).not.toBe(replyKeyB);
      expect(calls).toEqual([]);
    },
  );

  it('fails closed on daemon outages for arm/upsert/reply, falls back only on capability_unavailable, projects typed errors, and keeps non-window callers in process', async () => {
    const relayCaller: CanopyCallerDescriptor = {
      principalId: 'local-desktop-renderer:main',
      clientInstanceId: 'renderer-relay:7',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['core.review.write'],
    };
    const sampleThread = {
      id: 'fc-1',
      status: 'open' as const,
      createdAt: '2026-12-19T20:00:00.000Z',
      anchor: {
        source: 'code' as const,
        quote: 'one',
        filePath: 'src/a.ts',
        lineStart: 1,
        lineEnd: 1,
      },
      anchorState: 'matched' as const,
      comments: [
        {
          id: 'fc-c1',
          author: 'user' as const,
          body: 'Note',
          createdAt: '2026-12-19T20:00:00.000Z',
        },
      ],
    };

    // Latched daemon -> fail closed on win32 with zero connect attempts.
    const KEYED_UNAVAILABLE = {
      payload: {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    };
    host = 'win32';
    latched = true;
    await expect(
      invoke(IPC_CHANNELS.codeReviewArm, controlScope),
    ).rejects.toMatchObject(KEYED_UNAVAILABLE);
    await expect(
      invoke(IPC_CHANNELS.codeReviewSaveComments, {
        ...controlScope,
        commentThreads: [sampleThread],
      }),
    ).rejects.toMatchObject(KEYED_UNAVAILABLE);
    await expect(
      dispatcher.instruction(
        'core.review.comment.reply',
        { scope: controlScope, threadId: 'fc-1', body: 'Hi' },
        { caller: relayCaller, metadata: { idempotencyKey: 'fc-latched' } },
      ),
    ).rejects.toMatchObject(KEYED_UNAVAILABLE);
    expect(connect).not.toHaveBeenCalled();

    // Remote Control bridge and desktop-review-comment-tools stay in process even when latched.
    ipcCaller = remoteBridgeCaller(
      { controllerDeviceId: 'phone-1', bridgeId: 2 },
      [],
    );
    const rcSaved = await invoke<CodeReviewFile>(
      IPC_CHANNELS.codeReviewSaveComments,
      { ...controlScope, commentThreads: [sampleThread] },
    );
    expect(rcSaved.commentThreads.map((t) => t.id)).toEqual(['fc-1']);
    const { agentCoreOperations } =
      await import('../canopy-tools/agent-core-operations');
    const reviewToolsClient =
      await import('../canopy-tools/review-comment-core-client');
    const agentReply = await reviewToolsClient.replyToReviewCommentThread(
      { ...controlScope, threadId: 'fc-1', body: 'Agent reply' },
      agentCoreOperations('review', dispatcher),
    );
    expect(agentReply.ok).toBe(true);
    expect(connect).not.toHaveBeenCalled();

    // Unlatch and restore local window caller for typed error projection tests.
    latched = false;
    ipcCaller = WINDOW;

    const damagedSess = await makeSession(
      refused({
        kind: 'failed_precondition',
        code: 'core.review.damagedState',
        details: { reason: 'DAMAGED_STATE', stateFailure: 'lossy_state' },
      }),
    );
    connect.mockResolvedValueOnce(damagedSess.session);
    await expect(
      invoke(IPC_CHANNELS.codeReviewArm, controlScope),
    ).rejects.toMatchObject({
      code: 'code_review_state_unavailable',
      reason: 'lossy_state',
      filePath: '',
    });
    connect.mockResolvedValueOnce(damagedSess.session);
    await expect(
      dispatcher.instruction(
        'core.review.comment.upsert',
        { scope: controlScope, commentThreads: [sampleThread] },
        { caller: relayCaller, metadata: { idempotencyKey: 'fc-damaged' } },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'core.review.damagedState',
        details: { reason: 'DAMAGED_STATE', stateFailure: 'lossy_state' },
      },
    });

    const missingSess = await makeSession(
      refused({
        kind: 'not_found',
        code: 'core.review.threadNotFound',
        details: { reason: 'THREAD_NOT_FOUND' },
      }),
    );
    connect.mockResolvedValueOnce(missingSess.session);
    await expect(
      dispatcher.instruction(
        'core.review.comment.reply',
        { scope: controlScope, threadId: 'absent', body: 'Hello' },
        { caller: relayCaller, metadata: { idempotencyKey: 'fc-missing' } },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'not_found',
        code: 'core.review.threadNotFound',
        details: { reason: 'THREAD_NOT_FOUND' },
      },
    });

    // Unadvertised daemon -> exact capability_unavailable fallback runs in process.
    const unadvertised = await makeSession(() => Promise.resolve({}), {
      advertised: false,
    });
    connect.mockResolvedValueOnce(unadvertised.session);
    const fallbackReply = await dispatcher.instruction(
      'core.review.comment.reply',
      { scope: controlScope, threadId: 'fc-1', body: 'Fallback reply' },
      { caller: relayCaller, metadata: { idempotencyKey: 'fc-fallback' } },
    );
    expect(fallbackReply.review.commentThreads[0]?.comments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ body: 'Fallback reply' }),
      ]),
    );
    expect(logMainProcessWarn).toHaveBeenCalledWith(
      '[review-control] ran in process',
      { operation: 'comment_reply', reason: 'capability_unavailable' },
    );
  });

  it('serves owner.review.arm, owner.review.comment.upsert and owner.review.comment.reply over main single-writer persistence', async () => {
    type ScopeHandler = NonNullable<
      Parameters<typeof pipelineOwner.setDaemonPipelineOwnerScopeHandler>[1]
    >;
    let registered: ScopeHandler | undefined;
    const setSpy = jest
      .spyOn(pipelineOwner, 'setDaemonPipelineOwnerScopeHandler')
      .mockImplementation((ownerScope, fn) => {
        if (ownerScope === 'core:review' && fn) registered = fn;
      });
    try {
      const ownerScope = {
        projectId: WORKSPACE_ID,
        worktreeId: 'owner-state-wt',
      };
      const threadOne = {
        id: 'own-1',
        status: 'open' as const,
        createdAt: '2026-12-19T20:00:00.000Z',
        anchor: {
          source: 'code' as const,
          quote: 'one',
          filePath: 'src/a.ts',
          lineStart: 1,
          lineEnd: 1,
        },
        anchorState: 'matched' as const,
        comments: [
          {
            id: 'own-c1',
            author: 'user' as const,
            body: 'Question?',
            createdAt: '2026-12-19T20:00:00.000Z',
          },
        ],
      };
      const published: Array<{ scope: typeof ownerScope }> = [];
      let stopped = false;
      const armMock = jest.fn<
        Promise<CodeReviewGenerationResult>,
        [typeof ownerScope, AbortSignal]
      >();
      reviewRoute.serveCodeReviewOwnerRequests({
        refresh: () => Promise.resolve({ status: 'fresh' }),
        noteActivity: () => undefined,
        arm: armMock,
        isStopped: () => stopped,
        publish: (change) => {
          published.push({ scope: change.scope });
          return Promise.resolve();
        },
      });
      expect(registered).toBeDefined();
      const baseRequest = {
        requestId: 'req-state-1',
        executionId: 'core:review',
        jobId: '_state',
        stepId: '_state',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      };
      const sig = new AbortController().signal;

      // owner.review.arm sanitizes error string and maps CodeReviewStateAdmissionError.
      armMock.mockResolvedValueOnce({
        status: 'error',
        error: 'raw /secret/path error',
      });
      expect(
        await registered?.(
          {
            ...baseRequest,
            request: { action: 'owner.review.arm', scope: ownerScope },
          },
          sig,
        ),
      ).toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'review.arm',
            outcome: 'result',
            status: 'error',
            error: 'Unable to generate diagrams.',
          },
        },
      });

      armMock.mockRejectedValueOnce(
        new persistence.CodeReviewStateAdmissionError(
          ownerScope.projectId,
          ownerScope.worktreeId,
          '/secret/code-review.json',
          'read_failed',
        ),
      );
      expect(
        await registered?.(
          {
            ...baseRequest,
            request: { action: 'owner.review.arm', scope: ownerScope },
          },
          sig,
        ),
      ).toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'review.arm',
            outcome: 'refused',
            reason: 'DAMAGED_STATE',
            stateFailure: 'read_failed',
          },
        },
      });

      // Pre-aborted arm honors AbortSignal cleanly.
      const preAborted = new AbortController();
      preAborted.abort();
      const { armCodeReview } =
        await import('../canopy-runtime/core-review-scheduler');
      expect(
        await armCodeReview(ownerScope, () => null, preAborted.signal),
      ).toEqual({ status: 'stopped' });

      // owner.review.comment.upsert writes via real main single-writer persistence and publishes.
      const upsertAnswer = await registered?.(
        {
          ...baseRequest,
          request: {
            action: 'owner.review.comment.upsert',
            scope: ownerScope,
            commentThreads: [threadOne],
          },
        },
        sig,
      );
      expect(upsertAnswer?.result.status).toBe('owner');
      const upsertValue =
        upsertAnswer?.result.status === 'owner'
          ? upsertAnswer.result.value
          : null;
      expect(upsertValue?.kind).toBe('review.comment.upsert');
      expect(
        upsertValue?.kind === 'review.comment.upsert' &&
          upsertValue.outcome === 'result' &&
          typeof upsertValue.reviewJson === 'string',
      ).toBe(true);
      expect(published).toEqual([{ scope: ownerScope }]);

      // owner.review.comment.reply appends under main's single-writer lock and publishes.
      const replyAnswer = await registered?.(
        {
          ...baseRequest,
          request: {
            action: 'owner.review.comment.reply',
            scope: ownerScope,
            threadId: 'own-1',
            body: 'Answered.',
            resolve: true,
          },
        },
        sig,
      );
      expect(replyAnswer?.result.status).toBe('owner');
      const replyValue =
        replyAnswer?.result.status === 'owner'
          ? replyAnswer.result.value
          : null;
      expect(replyValue?.kind).toBe('review.comment.reply');
      expect(
        replyValue?.kind === 'review.comment.reply' &&
          replyValue.outcome === 'result' &&
          typeof replyValue.reviewJson === 'string',
      ).toBe(true);
      expect(published).toHaveLength(2);
      const storedAfterReply = await persistence.readCodeReviewState(
        ownerScope.projectId,
        ownerScope.worktreeId,
      );
      expect(storedAfterReply.commentThreads[0]?.status).toBe('resolved');
      expect(storedAfterReply.commentThreads[0]?.comments).toHaveLength(2);

      // Missing thread -> THREAD_NOT_FOUND.
      expect(
        await registered?.(
          {
            ...baseRequest,
            request: {
              action: 'owner.review.comment.reply',
              scope: ownerScope,
              threadId: 'missing-thread',
              body: 'Hi',
            },
          },
          sig,
        ),
      ).toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'review.comment.reply',
            outcome: 'refused',
            reason: 'THREAD_NOT_FOUND',
          },
        },
      });

      // Stopped scope -> STOPPED before persistence write.
      stopped = true;
      expect(
        await registered?.(
          {
            ...baseRequest,
            request: {
              action: 'owner.review.comment.upsert',
              scope: ownerScope,
              commentThreads: [threadOne],
            },
          },
          sig,
        ),
      ).toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'review.comment.upsert',
            outcome: 'refused',
            reason: 'STOPPED',
          },
        },
      });
      expect(
        await registered?.(
          {
            ...baseRequest,
            request: {
              action: 'owner.review.comment.reply',
              scope: ownerScope,
              threadId: 'own-1',
              body: 'Late',
            },
          },
          sig,
        ),
      ).toEqual({
        result: {
          status: 'owner',
          value: {
            kind: 'review.comment.reply',
            outcome: 'refused',
            reason: 'STOPPED',
          },
        },
      });
    } finally {
      setSpy.mockRestore();
    }
  });

  it('awaits default lazy review scheduler on owner.review.pollTick and turns load/scheduler failures into failed owner answers', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    const events: string[] = [];
    const responses = new Map<string, unknown>();
    const responseWaiters = new Map<string, (result: unknown) => void>();
    const waitForResponse = (requestId: string): Promise<unknown> => {
      if (responses.has(requestId)) {
        return Promise.resolve(responses.get(requestId));
      }
      return new Promise((resolve) => {
        responseWaiters.set(requestId, resolve);
      });
    };

    type HostFrame =
      | { kind: 'item'; cursor: string; item: unknown }
      | { kind: 'end' };
    let onFrame: ((frame: HostFrame) => void) | undefined;

    const fakeOwnerClient = {
      signal: new AbortController().signal,
      openStream: (
        _name: string,
        _params: unknown,
        options: { onFrame: (frame: HostFrame) => void },
      ): Promise<{ close: () => void }> => {
        onFrame = options.onFrame;
        return Promise.resolve({ close: (): void => undefined });
      },
      instruction: (
        name: string,
        params: { requestId?: string; result?: unknown },
      ): Promise<{ status: string }> => {
        if (
          name === 'worker.pipeline.hostRequest.respond' &&
          typeof params.requestId === 'string'
        ) {
          events.push(`respond:${params.requestId}`);
          responses.set(params.requestId, params.result);
          const waiter = responseWaiters.get(params.requestId);
          if (waiter) {
            responseWaiters.delete(params.requestId);
            waiter(params.result);
          }
        }
        return Promise.resolve({ status: 'settled' });
      },
    };

    const realSchedulerNoteCalls: Array<[string, string]> = [];
    let realSchedulerThrow: Error | null = null;

    let isolatedOwner: typeof ReviewOwnerMod | undefined;
    let isolatedRoute: typeof ReviewRouteMod | undefined;
    const consoleErrorSpy = jest
      .spyOn(console, 'error')
      .mockImplementation((): void => undefined);

    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../canopy-runtime/electron-daemon-owner', () => ({
          getDaemonPipelineOwnerClient: (): Promise<typeof fakeOwnerClient> =>
            Promise.resolve(fakeOwnerClient),
          disposeDaemonPipelineOwner: (): Promise<void> => Promise.resolve(),
          ensureDaemonAgentOwnerSettlement: (): Promise<void> =>
            Promise.resolve(),
          isDaemonOwnerUnavailable: (): boolean => false,
        }));
        jest.doMock('../canopy-runtime/core-review-scheduler', () => ({
          armCodeReview: (): Promise<CodeReviewGenerationResult> =>
            Promise.resolve({ status: 'generated' }),
          requestManualCodeReviewRefresh:
            (): Promise<CodeReviewGenerationResult> =>
              Promise.resolve({ status: 'generated' }),
          noteWorktreeActivityForCodeReview: (
            projectId: string,
            worktreeId: string,
          ): void => {
            realSchedulerNoteCalls.push([projectId, worktreeId]);
            if (realSchedulerThrow) throw realSchedulerThrow;
          },
        }));

        isolatedOwner = await import('../pipelines/daemon-pipeline-owner');
        isolatedRoute = await import('../lib/daemon-review-route');

        // Register default owner handlers (no custom handlers injected).
        isolatedRoute.serveCodeReviewOwnerRequests();
        await isolatedOwner.ensureDaemonPipelineOwnerSettlement();
        expect(onFrame).toBeDefined();

        const scopeA = { projectId: WORKSPACE_ID, worktreeId: 'poll-wt-a' };
        const scopeB = { projectId: WORKSPACE_ID, worktreeId: 'poll-wt-b' };
        const sendPollTick = (
          requestId: string,
          scopes: Array<{ projectId: string; worktreeId: string }>,
        ): void => {
          onFrame?.({
            kind: 'item',
            cursor: requestId,
            item: {
              requestId,
              executionId: 'core:review',
              jobId: '_poll',
              stepId: '_poll',
              childExecutionId: null,
              attempt: 0,
              iteration: 0,
              owner: null,
              deadlineAt: new Date(Date.now() + 60_000).toISOString(),
              request: { action: 'owner.review.pollTick', scopes },
            },
          });
        };

        // 1) Delayed lazy loader: pollTick is acked only after the loader
        // resolves and noteWorktreeActivityForCodeReview runs for each scope.
        const loadGate = gate();
        const delayedNoteCalls: Array<[string, string]> = [];
        isolatedRoute.setReviewSchedulerLoaderForTests(async () => {
          await loadGate.promise;
          return {
            armCodeReview: (): Promise<CodeReviewGenerationResult> =>
              Promise.resolve({ status: 'generated' }),
            requestManualCodeReviewRefresh:
              (): Promise<CodeReviewGenerationResult> =>
                Promise.resolve({ status: 'generated' }),
            noteWorktreeActivityForCodeReview: (
              projectId: string,
              worktreeId: string,
            ): void => {
              delayedNoteCalls.push([projectId, worktreeId]);
              events.push(`note:${worktreeId}`);
            },
          };
        });

        sendPollTick('poll-delayed', [scopeA, scopeB]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(responses.has('poll-delayed')).toBe(false);
        expect(delayedNoteCalls).toEqual([]);

        loadGate.release();
        expect(await waitForResponse('poll-delayed')).toEqual({
          status: 'owner',
          value: { kind: 'review.pollTick', acknowledged: 2 },
        });
        expect(delayedNoteCalls).toEqual([
          [scopeA.projectId, scopeA.worktreeId],
          [scopeB.projectId, scopeB.worktreeId],
        ]);
        expect(events).toEqual([
          'note:poll-wt-a',
          'note:poll-wt-b',
          'respond:poll-delayed',
        ]);

        // 2) Loader rejection: propagates to daemon-pipeline-owner and yields
        // a failed answer (never acked), with no unhandled rejection.
        isolatedRoute.setReviewSchedulerLoaderForTests(() =>
          Promise.reject(new Error('review scheduler load failed')),
        );
        sendPollTick('poll-load-fail', [scopeA]);
        expect(await waitForResponse('poll-load-fail')).toEqual({
          status: 'failure',
          failureReason: null,
          message: 'The host step failed unexpectedly.',
          outputs: {},
        });

        // 3) Sync throw inside noteWorktreeActivityForCodeReview through the
        // real default lazy import: propagates to daemon-pipeline-owner as a
        // failed answer with no unhandled rejection and stops before scopeB.
        isolatedRoute.setReviewSchedulerLoaderForTests(null);
        realSchedulerThrow = new Error('sync noteActivity boom');
        sendPollTick('poll-sync-throw', [scopeA, scopeB]);
        expect(await waitForResponse('poll-sync-throw')).toEqual({
          status: 'failure',
          failureReason: null,
          message: 'The host step failed unexpectedly.',
          outputs: {},
        });
        expect(realSchedulerNoteCalls).toEqual([
          [scopeA.projectId, scopeA.worktreeId],
        ]);

        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(unhandledRejections).toEqual([]);
      });
    } finally {
      consoleErrorSpy.mockRestore();
      isolatedOwner?.stopDaemonPipelineOwnerSettlement();
      isolatedRoute?.resetDaemonReviewControlRouteForTests();
      jest.dontMock('../canopy-runtime/electron-daemon-owner');
      jest.dontMock('../canopy-runtime/core-review-scheduler');
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});
