/** @jest-environment jsdom */
// CAN-4098 L6-0 capture: the renderer's own steps before a worktree removal,
// split or combine, on the unchanged store and app actions. Only `window.api`
// (main) is faked; it records each effect in the order main receives it.
import '../../cloud-chats/__tests__/jsdom-globals';
import type {
  MultiRepoSidebarItem,
  SingleRepoSidebarItem,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { createProjectScriptDescriptor } from '../../lib/scriptDescriptors';
import { dispatchAppAction } from '../../lib/app-actions/dispatcher';
import { useGitHubStore } from '../githubStore';
import { useHooksStore } from '../hooksStore';
import { useProjectsStore } from '../projectsStore';
import { useScriptsStore } from '../scriptsStore';

const SUCCESS = {
  success: true,
  exitCode: 0,
  output: '',
  timedOut: false,
  durationMs: 0,
};

let effects: string[];
let admission: { status: string; worktreeId?: string; message?: string };
let teardownSucceeds: boolean;
let archiveRefusal: Error | undefined;

function record(effect: string): Promise<undefined> {
  effects.push(effect);
  return Promise.resolve(undefined);
}

const api: Record<string, unknown> = {
  remoteControl: undefined,
  checkWorktreeRemovalAdmission: () => {
    effects.push('admission');
    return Promise.resolve(admission);
  },
  cancelWorktreeSetup: () => record('cancel setup'),
  getWorktreeEffective: () => Promise.resolve({}),
  // Main's list still holds what the renderer holds; the archive suppression
  // keeps a removed row hidden.
  loadProjects: () =>
    Promise.resolve({
      items: useProjectsStore.getState().projects,
      warnings: [],
    }),
  stopScript: (request: { scriptKey: string }) =>
    record(`stop script ${request.scriptKey}`),
  stopHook: (request: { hookKey: string }) =>
    record(`stop hook ${request.hookKey}`),
  runScript: (request: { scriptName: string; repoId?: string }) => {
    effects.push(
      `run ${request.scriptName}${request.repoId ? ` ${request.repoId}` : ''}`,
    );
    return Promise.resolve({
      ...SUCCESS,
      success: teardownSucceeds,
      output: teardownSucceeds ? '' : 'teardown exploded',
    });
  },
  chat: {
    flushScope: (request: { worktreeId: string }) =>
      record(`flush tabs ${request.worktreeId}`),
  },
  archiveWorktree: () => {
    effects.push('archive');
    return archiveRefusal
      ? Promise.reject(archiveRefusal)
      : Promise.resolve({ success: true, warnings: [] });
  },
  archiveWorkspaceWorktree: () => {
    effects.push('archive');
    return archiveRefusal
      ? Promise.reject(archiveRefusal)
      : Promise.resolve({ success: true, warnings: [] });
  },
  splitTemporaryWorkspace: () => {
    effects.push('split');
    return Promise.reject(new Error('Split refused by the fake main.'));
  },
  listAdhocMultiRepoJoinOptions: () =>
    Promise.resolve({ options: [{ id: 'other' }] }),
  listExistingWorktreeJoinOptions: () =>
    Promise.resolve({
      groups: [
        { candidates: [{ workspaceId: 'other', worktreeId: 'joined' }] },
      ],
    }),
  combineWorktreeWithWorkspace: () => {
    effects.push('combine');
    return Promise.reject(new Error('Combine refused by the fake main.'));
  },
  combineWorktreeWithExistingWorktree: () => {
    effects.push('combine');
    return Promise.reject(new Error('Join refused by the fake main.'));
  },
};

// Anything else main is asked (row refreshes, diff stats, telemetry) resolves
// empty and is not part of the pinned order.
const quietApi = new Proxy(api, {
  get: (target, property): unknown => {
    if (typeof property !== 'string') return undefined;
    return property in target
      ? target[property]
      : (): Promise<undefined> => Promise.resolve(undefined);
  },
});

/** A row as a legacy (pre-UUID) worktree reads: its name is not its id. */
function row(uuid: string, extra: Partial<WorktreeData> = {}): WorktreeData {
  return {
    uuid,
    displayName: `legacy-${uuid}`,
    branchName: `legacy-${uuid}`,
    createdAt: '2026-11-01T00:00:00.000Z',
    ...extra,
  };
}

function singleRepo(worktree: WorktreeData): SingleRepoSidebarItem {
  return {
    type: 'single-repo',
    id: 'project',
    name: 'Project',
    repoPath: '/repos/project',
    color: '#3B82F6',
    collapsed: false,
    order: 0,
    worktrees: [worktree],
    effectiveScripts: { teardown: 'make clean' },
  };
}

function multiRepo(temporary: boolean): MultiRepoSidebarItem {
  return {
    type: 'multi-repo',
    id: 'project',
    name: 'Project',
    color: '#3B82F6',
    collapsed: false,
    order: 0,
    temporary,
    repos: [
      {
        id: 'api',
        name: 'api',
        repoPath: '/repos/api',
        effectiveScripts: { teardown: 'make clean' },
      },
      {
        id: 'web',
        name: 'web',
        repoPath: '/repos/web',
        effectiveScripts: { teardown: 'make clean' },
      },
    ],
    worktrees: [row('wt')],
    effectiveScripts: {
      'before-teardown': 'echo before',
      'after-teardown': 'echo after',
    },
  };
}

/** A running dev script and a running hook on the worktree. */
function seedRunning(worktreeId: string): void {
  useScriptsStore
    .getState()
    .startRun(
      'project',
      worktreeId,
      createProjectScriptDescriptor('dev', 'pnpm dev'),
    );
  useHooksStore.getState().startRun('project', worktreeId, {
    hookKey: 'on-save',
    triggerName: 'file-saved',
    label: 'On save',
    actions: [],
    target: 'project',
  });
}

function rowIds(): string[] {
  const project = useProjectsStore
    .getState()
    .projects.find((item) => item.id === 'project');
  return project && project.type !== 'cowork'
    ? project.worktrees.map((worktree) => worktree.uuid)
    : [];
}

const RUNNING_STOPPED = ['stop script project:dev', 'stop hook on-save'];

beforeAll(() => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: quietApi,
  });
});

beforeEach(() => {
  effects = [];
  admission = { status: 'admitted' };
  teardownSucceeds = true;
  archiveRefusal = undefined;
  useScriptsStore.setState({ runs: {} });
  useHooksStore.setState({ runs: {} });
  useGitHubStore.setState({
    addToast: jest.fn(),
    splitLockedWorktrees: new Set<string>(),
  });
  useProjectsStore.setState({
    projects: [singleRepo(row('wt'))],
    hasHydratedProjects: true,
    appliedProjectWorktreeScripts: {},
    archivingWorktrees: new Set<string>(),
    tearingDownWorktrees: new Set<string>(),
  });
  seedRunning('wt');
});

describe('T1: archive or delete from the app', () => {
  it('admits, cancels setup, stops scripts then hooks, tears down, flushes tabs, then archives', async () => {
    await useProjectsStore.getState().archiveWorktree('project', 'wt');

    expect(effects).toEqual([
      'admission',
      'cancel setup',
      ...RUNNING_STOPPED,
      'run teardown',
      'flush tabs wt',
      'archive',
    ]);
    expect(rowIds()).toEqual([]);
  });

  it('runs a multi-repo teardown root first, every member, then root last, before the archive', async () => {
    useProjectsStore.setState({ projects: [multiRepo(false)] });

    await useProjectsStore.getState().archiveWorktree('project', 'wt');

    expect(effects).toEqual([
      'admission',
      'cancel setup',
      ...RUNNING_STOPPED,
      'run before-teardown',
      'run teardown api',
      'run teardown web',
      'run after-teardown',
      'flush tabs wt',
      'archive',
    ]);
  });

  it('a failed teardown blocks the archive and keeps the row', async () => {
    teardownSucceeds = false;

    await expect(
      useProjectsStore.getState().archiveWorktree('project', 'wt'),
    ).rejects.toThrow();

    expect(effects).toEqual([
      'admission',
      'cancel setup',
      ...RUNNING_STOPPED,
      'run teardown',
    ]);
    expect(rowIds()).toEqual(['wt']);
  });

  it('a git-pending worktree skips stopping and teardown, after cancelling its setup', async () => {
    useProjectsStore.setState({
      projects: [singleRepo(row('wt', { setupPhase: 'git-pending' }))],
    });

    await useProjectsStore.getState().archiveWorktree('project', 'wt');

    expect(effects).toEqual([
      'admission',
      'cancel setup',
      'flush tabs wt',
      'archive',
    ]);
  });

  it('a removal refused at source admission runs no teardown and touches nothing else', async () => {
    admission = {
      status: 'refused',
      worktreeId: 'wt',
      message: 'The source repository is unavailable.',
    };

    await expect(
      useProjectsStore.getState().archiveWorktree('project', 'wt'),
    ).rejects.toThrow('The source repository is unavailable.');

    expect(effects).toEqual(['admission']);
    expect(rowIds()).toEqual(['wt']);
    expect(useProjectsStore.getState().archivingWorktrees.size).toBe(0);
  });

  // Today the renderer tears down before main admits the archive, so a
  // refusal from main's archive comes after the teardown already ran. B2
  // (CAN-4098 L6b) moves teardown after admission; that change updates this.
  it("today, an archive main refuses has already run the renderer's teardown", async () => {
    archiveRefusal = new Error('A worktree is busy. Retry after it finishes.');

    await expect(
      useProjectsStore.getState().archiveWorktree('project', 'wt'),
    ).rejects.toThrow('A worktree is busy. Retry after it finishes.');

    expect(effects).toEqual([
      'admission',
      'cancel setup',
      ...RUNNING_STOPPED,
      'run teardown',
      'flush tabs wt',
      'archive',
    ]);
    expect(rowIds()).toEqual(['wt']);
  });
});

describe('T1′: Delete without teardown (CAN-5335)', () => {
  it('cancels setup and stops scripts then hooks, runs no teardown, then archives', async () => {
    await useProjectsStore.getState().forceArchiveWorktree('project', 'wt');

    expect(effects).toEqual([
      'admission',
      'cancel setup',
      ...RUNNING_STOPPED,
      'flush tabs wt',
      'archive',
    ]);
    expect(rowIds()).toEqual([]);
  });

  it('a git-pending worktree only cancels its setup first', async () => {
    useProjectsStore.setState({
      projects: [singleRepo(row('wt', { setupPhase: 'git-pending' }))],
    });

    await useProjectsStore.getState().forceArchiveWorktree('project', 'wt');

    expect(effects).toEqual([
      'admission',
      'cancel setup',
      'flush tabs wt',
      'archive',
    ]);
  });

  it('a refusal at source admission stops nothing', async () => {
    admission = {
      status: 'refused',
      worktreeId: 'wt',
      message: 'The source repository is unavailable.',
    };

    await expect(
      useProjectsStore.getState().forceArchiveWorktree('project', 'wt'),
    ).rejects.toThrow('The source repository is unavailable.');

    expect(effects).toEqual(['admission']);
  });
});

describe('split and combine pre-steps', () => {
  it('a split stops scripts, then hooks, then flushes tabs, before main is asked', async () => {
    useProjectsStore.setState({ projects: [multiRepo(true)] });

    await expect(
      useProjectsStore
        .getState()
        .splitTemporaryWorkspaceWorktree('project', 'wt', { api: 'split' }),
    ).rejects.toThrow('Split refused by the fake main.');

    // The second flush is the archive UI removal's own checkpoint.
    expect(effects).toEqual([
      ...RUNNING_STOPPED,
      'flush tabs wt',
      'flush tabs wt',
      'split',
    ]);
  });

  // The combine flows flush tabs only; they stop no script or hook first.
  it('adding a project flushes the source tabs before main is asked', async () => {
    const response = await dispatchAppAction({
      requestId: 'combine-capture',
      source: 'assistant',
      action: {
        type: 'worktree.add_workspace',
        sourceWorkspaceId: 'project',
        sourceWorktreeId: 'wt',
        joinWorkspaceIds: ['other'],
      },
    });

    expect(response.ok).toBe(false);
    expect(effects).toEqual(['flush tabs wt', 'combine']);
  });

  it('joining an existing worktree flushes both worktrees, source first, before main is asked', async () => {
    const response = await dispatchAppAction({
      requestId: 'join-capture',
      source: 'assistant',
      action: {
        type: 'worktree.add_existing_worktree',
        sourceWorkspaceId: 'project',
        sourceWorktreeId: 'wt',
        joinWorkspaceId: 'other',
        joinWorktreeId: 'joined',
      },
    });

    expect(response.ok).toBe(false);
    expect(effects).toEqual(['flush tabs wt', 'flush tabs joined', 'combine']);
  });
});
