/**
 * The daemon lists a scope's detected plans from the same file Electron main
 * reads: for a registered workspace and for an unregistered legacy project,
 * keyed through the worktree row's storage key, both resolvers name one path.
 * The chat sentinels and cowork projects have no detected plans on either
 * side, so both answer `[]` even with a stray file where one would be.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  createCorePlanDetectedModule,
  createDaemonDetectedPlansPathResolver,
  installDetectedPlansPathResolver,
  type DetectedPlanEntry,
} from '@canopy/core-runtime/node/plans';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { readDetectedPlans } from '../lib/detected-plan-persistence';
import { resolveDetectedPlansFilePath } from '../lib/resolve-worktree';
import { registerWorkspaceTypes } from '../lib/workspace-registry';

const dataRoot = (): string => {
  const root = process.env.CANOPY_DATA_DIR?.trim();
  if (!root) throw new Error('CANOPY_DATA_DIR is not set');
  return root;
};

const CODE = 'detected-code-ws';
const LEGACY = 'detected-legacy-ws';
const COWORK = 'detected-cowork-ws';
const SENTINELS = ['plan-explore-chat', 'code-review-chat', 'standalone-chat'];
const KEYED = deriveWorktreeUuid(CODE, 'wt-keyed', '2026-12-01');

function entry(id: string): DetectedPlanEntry {
  return {
    id,
    sourceRepoId: 'repo-a',
    sourceFilePath: 'docs/plan.md',
    status: 'detected',
    bannerSeen: false,
    detectedInChatId: 'chat-a',
    detectedAt: '2026-12-01T00:00:00.000Z',
  };
}

function writeDetected(path: string, entries: DetectedPlanEntry[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, entries }));
}

function onDaemon<T>(read: () => Promise<T>): Promise<T> {
  const uninstall = installDetectedPlansPathResolver(
    createDaemonDetectedPlansPathResolver(dataRoot()),
  );
  return read().finally(uninstall);
}

const context = {
  requestId: 'detected-golden',
  caller: {
    principalId: 'local-user',
    clientInstanceId: 'detected-golden',
    authorityId: 'local',
    interfaceKind: 'desktop',
    grants: ['core.plan.read'],
  },
  metadata: {},
  signal: new AbortController().signal,
} as unknown as CanopyHandlerContext;

async function daemonList(
  projectId: string,
  worktreeId: string,
): Promise<unknown> {
  const list = createCorePlanDetectedModule({ dataRoot: dataRoot() }).handlers
    .queries['core.plan.detected.list'];
  return onDaemon(() =>
    Promise.resolve(list?.({ scope: { projectId, worktreeId } }, context)),
  );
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
  'resolves %s to the same file on both sides',
  async (_label, projectId, worktreeId, storageKey) => {
    const expected = join(
      dataRoot(),
      'workspaces',
      projectId,
      'detected-plans',
      `${storageKey}.json`,
    );
    expect(resolveDetectedPlansFilePath(projectId, worktreeId)).toBe(expected);
    expect(
      createDaemonDetectedPlansPathResolver(dataRoot())(projectId, worktreeId),
    ).toBe(expected);

    writeDetected(expected, [entry(`plan-${storageKey}`)]);
    await expect(readDetectedPlans(projectId, worktreeId)).resolves.toEqual([
      entry(`plan-${storageKey}`),
    ]);
    await expect(daemonList(projectId, worktreeId)).resolves.toEqual({
      detected: [entry(`plan-${storageKey}`)],
    });
  },
);

it.each(SENTINELS)('names no file for %s on either side', (projectId) => {
  expect(() => resolveDetectedPlansFilePath(projectId, 'wt-a')).toThrow();
  expect(() =>
    createDaemonDetectedPlansPathResolver(dataRoot())(projectId, 'wt-a'),
  ).toThrow();
});

it.each([...SENTINELS, COWORK])(
  'answers [] on both sides for %s, even with a stray file',
  async (projectId) => {
    expect(() => resolveDetectedPlansFilePath(projectId, 'wt-a')).toThrow();

    writeDetected(
      join(dataRoot(), 'workspaces', projectId, 'detected-plans', 'wt-a.json'),
      [entry('stray')],
    );
    await expect(readDetectedPlans(projectId, 'wt-a')).resolves.toEqual([]);
    await expect(daemonList(projectId, 'wt-a')).resolves.toEqual({
      detected: [],
    });
  },
);

it('drops an entry that is not a portable record, as main answers the operation', async () => {
  const path = join(
    dataRoot(),
    'workspaces',
    LEGACY,
    'detected-plans',
    'wt-mixed.json',
  );
  writeDetected(path, [
    entry('kept'),
    { ...entry('dropped'), sourceFilePath: '../outside.md' },
  ]);
  await expect(daemonList(LEGACY, 'wt-mixed')).resolves.toEqual({
    detected: [entry('kept')],
  });
});
