/**
 * The daemon lists and gets a scope's tracked plans from the same file
 * Electron main reads, and answers what main answers: for a registered
 * workspace and for an unregistered legacy project, keyed through the
 * worktree row's storage key, both resolvers name one path, and one stored
 * file reads to the same records, skipped count and refusals on both sides.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  createCorePlanReadModule,
  createDaemonTrackedPlansPathResolver,
} from '@canopy/core-runtime/node/plans';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type * as MainProcessLogging from '../lib/main-process-logging';

jest.mock('../lib/daemon-plan-read-route', () => ({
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
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (): void => undefined,
}));
jest.mock('../lib/window-send', () => ({
  sendToWindow: (): void => undefined,
  sendToAllWindows: (): void => undefined,
}));
jest.mock('../lib/main-process-logging', () => ({
  ...jest.requireActual<typeof MainProcessLogging>(
    '../lib/main-process-logging',
  ),
  logMainProcessWarn: jest.fn(),
}));

import { createCorePlanAdapter } from '../canopy-runtime/core-plan-adapter';
import { resolveTrackedPlansFilePath } from '../lib/resolve-worktree';
import { registerWorkspaceTypes } from '../lib/workspace-registry';

const dataRoot = (): string => {
  const root = process.env.CANOPY_DATA_DIR?.trim();
  if (!root) throw new Error('CANOPY_DATA_DIR is not set');
  return root;
};

const CODE = 'tracked-code-ws';
const LEGACY = 'tracked-legacy-ws';
const COWORK = 'tracked-cowork-ws';
const SENTINELS = ['plan-explore-chat', 'code-review-chat'];
const KEYED = deriveWorktreeUuid(CODE, 'wt-keyed', '2026-12-01');

function plan(
  id: string,
  projectId: string,
  worktreeId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    projectId,
    worktreeId,
    source: 'imported',
    title: 'Plan',
    content: '# Plan\n',
    reviewStatus: 'pending',
    createdAt: '2026-12-02T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
    latestRevisionNumber: 1,
    revisions: [
      {
        revisionNumber: 1,
        content: '# Plan\n',
        source: 'imported',
        reviewStatus: 'pending',
        createdAt: '2026-12-02T10:00:00.000Z',
      },
    ],
    linkedExecutionIds: [],
    ...extra,
  };
}

function writePlans(path: string, plans: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, plans }));
}

const context = {
  requestId: 'tracked-golden',
  caller: {
    principalId: 'local-user',
    clientInstanceId: 'tracked-golden',
    authorityId: 'local',
    interfaceKind: 'desktop',
    grants: ['core.plan.read'],
  },
  metadata: {},
  signal: new AbortController().signal,
} as unknown as CanopyHandlerContext;

type Sides = {
  list: (scope: { projectId: string; worktreeId: string }) => Promise<unknown>;
  get: (
    scope: { projectId: string; worktreeId: string },
    planId: string,
  ) => Promise<unknown>;
};

function mainSide(): Sides {
  const { queries } = createCorePlanAdapter();
  return {
    list: (scope) =>
      Promise.resolve(queries['core.plan.list']({ scope }, context)),
    get: (scope, planId) =>
      Promise.resolve(queries['core.plan.get']({ scope, planId }, context)),
  };
}

function daemonSide(): Sides {
  const { queries } = createCorePlanReadModule({
    dataRoot: dataRoot(),
  }).handlers;
  return {
    list: (scope) =>
      Promise.resolve(queries['core.plan.list']?.({ scope }, context)),
    get: (scope, planId) =>
      Promise.resolve(queries['core.plan.get']?.({ scope, planId }, context)),
  };
}

/** The refusal's payload, or the answer when there is none. */
async function outcome(read: () => Promise<unknown>): Promise<unknown> {
  try {
    return { answer: await read() };
  } catch (error) {
    const payload = (error as { payload?: Record<string, unknown> }).payload;
    return {
      refused: {
        kind: payload?.kind,
        code: payload?.code,
        message: payload?.message,
      },
    };
  }
}

beforeAll(() => {
  const workspaces = join(dataRoot(), 'workspaces');
  rmSync(workspaces, { recursive: true, force: true });
  mkdirSync(join(workspaces, CODE), { recursive: true });
  // A version 1 row: its ID is derived and its storage key is its name.
  writeFileSync(
    join(workspaces, CODE, 'worktrees.json'),
    JSON.stringify({
      version: 1,
      worktrees: [
        { id: 'wt-keyed', branchName: 'keyed', createdAt: '2026-12-01' },
      ],
    }),
  );
  writeFileSync(
    join(workspaces, 'index.json'),
    JSON.stringify({
      version: 1,
      workspaces: [
        { id: CODE, name: 'Code', type: 'single-repo', color: 'blue' },
        { id: COWORK, name: 'Cowork', type: 'cowork', color: 'green' },
      ],
    }),
  );
  // Main's registry comes from the same index.
  registerWorkspaceTypes(
    new Map([
      [CODE, 'single-repo'],
      [COWORK, 'cowork'],
    ]),
  );
});

afterAll(() => {
  registerWorkspaceTypes(new Map());
  rmSync(join(dataRoot(), 'workspaces'), { recursive: true, force: true });
});

it.each([
  ['a registered workspace, keyed by its row', CODE, KEYED, 'wt-keyed'],
  ['a registered workspace without a row', CODE, 'wt-plain', 'wt-plain'],
  ['an unregistered legacy project', LEGACY, 'wt-legacy', 'wt-legacy'],
])(
  'resolves %s to the same file, and reads it the same, on both sides',
  async (_label, projectId, worktreeId, storageKey) => {
    const expected = join(
      dataRoot(),
      'workspaces',
      projectId,
      'plans',
      `${storageKey}.json`,
    );
    expect(resolveTrackedPlansFilePath(projectId, worktreeId)).toBe(expected);
    expect(
      createDaemonTrackedPlansPathResolver(dataRoot())({
        projectId,
        worktreeId,
      }),
    ).toBe(expected);

    writePlans(expected, [plan(`plan-${storageKey}`, projectId, storageKey)]);
    const scope = { projectId, worktreeId };
    const onMain = await mainSide().list(scope);
    expect(onMain).toMatchObject({
      plans: [{ id: `plan-${storageKey}`, projectId }],
    });
    await expect(daemonSide().list(scope)).resolves.toEqual(onMain);
    const got = await mainSide().get(scope, `plan-${storageKey}`);
    expect(got).toMatchObject({ plan: { id: `plan-${storageKey}` } });
    await expect(
      daemonSide().get(scope, `plan-${storageKey}`),
    ).resolves.toEqual(got);
  },
);

it.each(SENTINELS)('names no file for %s on either side', (projectId) => {
  expect(() => resolveTrackedPlansFilePath(projectId, 'wt-a')).toThrow();
  expect(() =>
    createDaemonTrackedPlansPathResolver(dataRoot())({
      projectId,
      worktreeId: 'wt-a',
    }),
  ).toThrow();
});

it('reads records main cannot type, carry a host path or a bad diagram time the same on both sides', async () => {
  const scope = { projectId: LEGACY, worktreeId: 'wt-mixed' };
  writePlans(join(dataRoot(), 'workspaces', LEGACY, 'plans', 'wt-mixed.json'), [
    plan('kept', LEGACY, 'wt-mixed'),
    plan('untypeable', LEGACY, 'wt-mixed', { source: 'not-a-source' }),
    plan('host-path', LEGACY, 'wt-mixed', {
      sourceFilePath: '/Users/someone/plans/plan.md',
    }),
    plan('diagram-time', LEGACY, 'wt-mixed', {
      diagrams: {
        sequence: {
          derivedFromRevision: 1,
          status: 'ready',
          data: null,
          generatedAt: 42,
        },
      },
    }),
    { id: 'unreadable' },
  ]);
  const onMain = await mainSide().list(scope);
  const ids = (onMain as { plans: { id: string }[] }).plans.map(({ id }) => id);
  expect(ids).toContain('kept');
  expect(ids).not.toContain('untypeable');
  expect((onMain as { skipped?: number }).skipped).toBeGreaterThanOrEqual(2);
  await expect(daemonSide().list(scope)).resolves.toEqual(onMain);

  for (const planId of [
    'kept',
    'untypeable',
    'host-path',
    'diagram-time',
    'unreadable',
    'absent',
  ])
    await expect(daemonSide().get(scope, planId)).resolves.toEqual(
      await mainSide().get(scope, planId),
    );
});

it.each([...SENTINELS, 'standalone-chat', COWORK])(
  'answers %s the same on both sides, even with a stray file',
  async (projectId) => {
    writePlans(
      join(dataRoot(), 'workspaces', projectId, 'plans', 'wt-a.json'),
      [plan('stray', projectId, 'wt-a')],
    );
    const scope = { projectId, worktreeId: 'wt-a' };
    const listed = await outcome(() => mainSide().list(scope));
    expect(listed).not.toMatchObject({ answer: { plans: [{ id: 'stray' }] } });
    await expect(outcome(() => daemonSide().list(scope))).resolves.toEqual(
      listed,
    );
    const got = await outcome(() => mainSide().get(scope, 'stray'));
    expect(got).toMatchObject({
      refused: {
        kind: 'failed_precondition',
        code: 'core.plan.unsupportedScope',
      },
    });
    await expect(
      outcome(() => daemonSide().get(scope, 'stray')),
    ).resolves.toEqual(got);
  },
);
