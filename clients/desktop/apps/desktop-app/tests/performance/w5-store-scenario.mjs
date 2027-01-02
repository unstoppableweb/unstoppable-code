import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { diffWorkCounters, evaluateMainWithRetry } from './monitor.mjs';
import { seededWorktreeId } from './seeded-worktree-ids.mjs';
import { percentile } from './statistics.mjs';

export function w5StoreScenarios(helpers) {
  return {
    prepare: (userDataDir, config) =>
      prepareW5StoreScenario(helpers, userDataDir, config),
    runStartup: (context) => runW5StoreStartup(helpers, context),
    reloadSidebar: (context) => reloadW5StoreSidebar(helpers, context),
    runReload: (context) => runW5StoreReload(helpers, context),
    runWrites: (context) => runW5StoreWrites(helpers, context),
  };
}

const W5_ROW_SELECTOR =
  '[data-testid="app-sidebar"] [data-testid="worktree-row"]';
const FIRST_ROW_TIMEOUT_MS = 60_000;
export const W5_SIDEBAR_PROJECT_PAGE = 10;
const SETTLED_BADGES = Object.freeze({
  version: 2,
  unreadChats: [],
  approvalChats: [],
  needsHydration: false,
  updatedAt: '2026-07-20T12:00:00.000Z',
});
const DEFAULT_CHATS_WORKSPACE = Object.freeze({
  id: 'cowork-default',
  name: 'Chats',
  type: 'cowork',
  color: '#14B8A6',
  collapsed: false,
});

export function settledW5Row(row) {
  return {
    ...row,
    chatBadges: { ...SETTLED_BADGES },
    lastKnownPrStatus: {
      repos: [
        {
          repoId: row.id,
          repoName: row.id,
          status: null,
          prLookupAvailable: false,
        },
      ],
      lastCheckedAt: '2026-07-20T12:00:00.000Z',
    },
  };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

const ordinal = (index) => String(index).padStart(3, '0');

function prepareW5StoreScenario(helpers, userDataDir, config) {
  const seed = helpers.seedWorkspace(userDataDir);
  const primary = seed.workspaces[0];
  if (!primary?.worktreePath || !primary.repoPath)
    throw new Error('W5 store fixture has no default Git worktree');
  const workspacesRoot = path.join(userDataDir, 'workspaces');
  const manifest = readJson(
    path.join(workspacesRoot, primary.id, 'workspace.json'),
  );
  const indexPath = path.join(workspacesRoot, 'index.json');
  const index = readJson(indexPath);
  const addWorktree = (workspaceId, id, createdAtIndex) => {
    execFileSync(
      'git',
      [
        '-C',
        primary.worktreePath,
        'worktree',
        'add',
        '-b',
        id,
        path.join(workspacesRoot, workspaceId, 'worktrees', id),
        'HEAD',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    return settledW5Row({
      id,
      branchName: id,
      createdAt: new Date(
        Date.parse('2026-07-01T12:00:00.000Z') + createdAtIndex * 1_000,
      ).toISOString(),
      trackedBaseBranch: 'main',
    });
  };

  const largeListPath = path.join(workspacesRoot, primary.id, 'worktrees.json');
  const largeList = readJson(largeListPath);
  largeList.worktrees = largeList.worktrees.map(settledW5Row);
  for (
    let row = largeList.worktrees.length;
    row < config.w5StoreLargeWorkspaceWorktrees;
    row += 1
  )
    largeList.worktrees.push(
      addWorktree(primary.id, `perf-w5-wt-${ordinal(row)}`, row),
    );
  writeJson(largeListPath, largeList);

  const workspaceIds = [primary.id];
  for (
    let workspace = 1;
    workspace < config.w5StoreWorkspaces;
    workspace += 1
  ) {
    const id = `perf-w5-ws-${ordinal(workspace + 1)}`;
    workspaceIds.push(id);
    index.workspaces.push({
      id,
      name: `W5 Workspace ${ordinal(workspace + 1)}`,
      type: 'single-repo',
      color: '#3B82F6',
      collapsed: false,
      order: index.workspaces.length,
    });
    const workspaceDir = path.join(workspacesRoot, id);
    mkdirSync(workspaceDir, { recursive: true });
    writeJson(path.join(workspaceDir, 'workspace.json'), manifest);
    writeJson(path.join(workspaceDir, 'worktrees.json'), {
      version: 1,
      worktrees: [addWorktree(id, `${id}-wt`, 10_000 + workspace)],
    });
  }
  if (!index.workspaces.some(({ id }) => id === DEFAULT_CHATS_WORKSPACE.id)) {
    index.workspaces.push({
      ...DEFAULT_CHATS_WORKSPACE,
      order: index.workspaces.length,
    });
    const chatsDir = path.join(workspacesRoot, DEFAULT_CHATS_WORKSPACE.id);
    mkdirSync(chatsDir, { recursive: true });
    writeJson(path.join(chatsDir, 'workspace.json'), {
      version: 1,
      type: 'cowork',
      repos: [],
      cowork: {
        createdAt: '2025-01-01T00:00:00.000Z',
        archiveRetentionDays: 7,
      },
      alwaysShow: true,
    });
  }
  writeJson(indexPath, index);
  return {
    workspaceIds,
    largeWorkspaceId: primary.id,
    largeRowIds: largeList.worktrees.map((row) =>
      seededWorktreeId(primary.id, row.id, row.createdAt),
    ),
    repoPath: primary.repoPath,
  };
}

async function readW5Counters(electronApp) {
  const snapshot = await evaluateMainWithRetry(() =>
    electronApp.evaluate(
      () => globalThis.__CANOPY_WORK_COUNTERS__?.snapshot() ?? null,
    ),
  );
  return snapshot?.w5
    ? { generation: snapshot.generation, w5: snapshot.w5 }
    : null;
}

function w5Delta(before, after) {
  return before && after && before.generation === after.generation
    ? diffWorkCounters(before.w5, after.w5)
    : null;
}

function hostCommits(delta) {
  return Object.entries(delta ?? {})
    .filter(
      ([key]) =>
        key.startsWith('host.commit.') &&
        key !== 'host.commit.us' &&
        key !== 'host.commit.failed',
    )
    .reduce((sum, [, value]) => sum + value, 0);
}

export function w5CommitAttempts(delta) {
  return Math.max(hostCommits(delta), delta?.['port.commit'] ?? 0);
}

export function w5WriteRefusal(delta) {
  return Object.keys(delta ?? {}).find((key) =>
    /^port\.\w+\.refused\.writeRefused(\.|$)/.test(key),
  );
}

async function failOnWriteRefusal(electronApp, before, error) {
  const refusal = w5WriteRefusal(
    w5Delta(before, await readW5Counters(electronApp)),
  );
  if (!refusal) throw error;
  throw new Error(
    `The daemon-record-port arm refused W5 writes (${refusal}): its record-port authority does not own the W5 storage rows, so write timings cannot be measured. ${error instanceof Error ? error.message : String(error)}`,
  );
}

async function waitForSidebar(page, workspaceIds) {
  return page.evaluate(
    ({ selector, workspaceIds: ids, pageSize, timeoutMs }) =>
      new Promise((resolve, reject) => {
        const started = performance.now();
        const expected = Math.min(pageSize, ids.length);
        let firstRowAt = null;
        const headers = () =>
          ids.filter((id) =>
            document.querySelector(
              `[data-testid="sidebar-project-header-${id}"]`,
            ),
          ).length;
        const check = () => {
          if (firstRowAt === null) {
            const row = document.querySelector(selector);
            if (row && row.getBoundingClientRect().height > 0)
              firstRowAt = performance.now();
          }
          const shown = headers();
          if (firstRowAt !== null && shown >= expected) {
            resolve({
              timeOrigin: performance.timeOrigin,
              firstRowAt,
              firstProjectPageAt: performance.now(),
              headers: shown,
            });
            return;
          }
          if (performance.now() - started > timeoutMs) {
            reject(
              new Error(
                firstRowAt === null
                  ? `The sidebar did not show a worktree row within ${timeoutMs} ms`
                  : `The sidebar showed ${shown} of the first ${expected} workspace headers within ${timeoutMs} ms`,
              ),
            );
            return;
          }
          if (document.hidden) setTimeout(check, 16);
          else requestAnimationFrame(check);
        };
        check();
      }),
    {
      selector: W5_ROW_SELECTOR,
      workspaceIds,
      pageSize: W5_SIDEBAR_PROJECT_PAGE,
      timeoutMs: FIRST_ROW_TIMEOUT_MS,
    },
  );
}

async function readStartupMilestones(
  helpers,
  electronApp,
  page,
  launchEpochMs,
) {
  const [main, renderer] = await Promise.all([
    evaluateMainWithRetry(() =>
      electronApp.evaluate(() => ({
        timeOrigin: performance.timeOrigin,
        marks: globalThis.__CANOPY_E2E_STARTUP_MARKS__ ?? null,
        bootstrapCompleteMs: performance.nodeTiming?.bootstrapComplete ?? null,
      })),
    ),
    page.evaluate(() => {
      const [navigation] = performance.getEntriesByType('navigation');
      return {
        timeOrigin: performance.timeOrigin,
        domContentLoadedMs: navigation?.domContentLoadedEventEnd ?? null,
        reactFirstCommitMs:
          window.__CANOPY_REACT_WORK__?.snapshot().milestones
            ?.firstCommitAtMs ?? null,
      };
    }),
  ]);
  return {
    j1: helpers.startupJourneyMilestones({ launchEpochMs, main, renderer }),
    marks: main.marks ?? {},
  };
}

const finite = (entries) =>
  Object.fromEntries(entries.filter(([, value]) => Number.isFinite(value)));

async function runW5StoreStartup(
  helpers,
  { page, electronApp, tasks, fixture, launchStartedAt },
) {
  const launchEpochMs = performance.timeOrigin + launchStartedAt;
  const sidebar = await waitForSidebar(page, fixture.workspaceIds);
  const fromLaunch = (at) => sidebar.timeOrigin + at - launchEpochMs;
  const { j1, marks } = await readStartupMilestones(
    helpers,
    electronApp,
    page,
    launchEpochMs,
  );
  tasks.timings.w5 = finite([
    ['first_sidebar_row_ms', fromLaunch(sidebar.firstRowAt)],
    ['first_project_page_ms', fromLaunch(sidebar.firstProjectPageAt)],
    ['w5_store_ready_ms', marks.w5StoreReady],
    ['w5_first_read_served_ms', marks.w5FirstReadServed],
  ]);
  tasks.timings.j1 = j1;
  const sinceWindow = await readW5Counters(electronApp);
  return {
    w5Workspaces: fixture.workspaceIds.length,
    w5LargeWorkspaceWorktrees: fixture.largeRowIds.length,
    w5ProjectHeadersShown: sidebar.headers,
    w5StartupCommits: sinceWindow ? w5CommitAttempts(sinceWindow.w5) : null,
    w5StartupCaptures: sinceWindow?.w5['host.capture'] ?? null,
    ...w5CaptureCost(sinceWindow?.w5),
    ...tasks.timings.w5,
  };
}

export function w5CaptureCost(delta) {
  const captures = delta?.['host.capture'] ?? 0;
  if (!delta || captures === 0)
    return {
      w5CaptureMeanMs: null,
      w5CaptureMeanChainDecisions: null,
      w5CaptureMeanRetainedCommits: null,
    };
  return {
    w5CaptureMeanMs: (delta['host.capture.us'] ?? 0) / captures / 1000,
    w5CaptureMeanChainDecisions:
      (delta['host.capture.chainDecisions'] ?? 0) / captures,
    w5CaptureMeanRetainedCommits:
      (delta['host.capture.retainedCommits'] ?? 0) / captures,
  };
}

async function reloadW5StoreSidebar(
  { recordTask },
  { page, electronApp, config, tasks },
) {
  for (let reload = 0; reload < config.w5StoreReloads; reload += 1) {
    const before = await readW5Counters(electronApp);
    await recordTask(
      tasks,
      'w5_sidebar_reload',
      async () => {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page
          .locator(W5_ROW_SELECTOR)
          .first()
          .waitFor({ state: 'visible', timeout: FIRST_ROW_TIMEOUT_MS });
      },
      { reload },
    );
    tasks.at(-1).w5 = w5Delta(before, await readW5Counters(electronApp));
  }
}

async function runW5StoreReload(
  { recordTask },
  { page, electronApp, config, tasks },
) {
  for (let load = 0; load < config.w5StoreReloads; load += 1) {
    const before = await readW5Counters(electronApp);
    await recordTask(
      tasks,
      'w5_projects_load',
      () => page.evaluate(() => window.api.loadProjects().then(() => null)),
      { load },
    );
    tasks.at(-1).w5 = w5Delta(before, await readW5Counters(electronApp));
  }
  return {
    w5Reloads: config.w5StoreReloads,
    ...w5CapturesPer(tasks, 'w5_sidebar_reload', 'w5CapturesPerReload'),
    ...w5CapturesPer(tasks, 'w5_projects_load', 'w5CapturesPerProjectsLoad'),
    ...w5ReadOnlyCheck(tasks, ['w5_sidebar_reload', 'w5_projects_load']),
    ...w5CaptureCost(
      sumW5Deltas(
        tasks.filter((task) => task.kind === 'w5_projects_load' && task.w5),
      ),
    ),
  };
}

export function sumW5Deltas(tasks) {
  const deltas = tasks.map((task) => task.w5).filter(Boolean);
  if (deltas.length === 0) return null;
  const sum = {};
  for (const delta of deltas)
    for (const [key, value] of Object.entries(delta))
      sum[key] = (sum[key] ?? 0) + value;
  return sum;
}

export function w5ReadOnlyCheck(tasks, kinds) {
  const counted = tasks.filter((task) => kinds.includes(task.kind) && task.w5);
  return {
    w5ReadTaskCommits: counted.reduce(
      (sum, task) => sum + w5CommitAttempts(task.w5),
      0,
    ),
    w5ReadTaskSamples: counted.length,
  };
}

export function w5CapturesPer(tasks, kind, name) {
  const captures = tasks
    .filter((task) => task.kind === kind && task.w5)
    .map((task) => task.w5['host.capture'] ?? 0);
  return {
    [`${name}P50`]: captures.length > 0 ? percentile(captures, 0.5) : null,
    [`${name}Samples`]: captures.length,
  };
}

async function waitForRow({ sidebarWorktreeRow }, page, worktreeId, state) {
  await sidebarWorktreeRow(page, worktreeId).waitFor({
    state,
    timeout: FIRST_ROW_TIMEOUT_MS,
  });
}

async function timedIpcToRow(
  { recordTask },
  tasks,
  kind,
  metadata,
  invoke,
  settle,
) {
  let ipcMs = null;
  const value = await recordTask(
    tasks,
    `${kind}_to_row`,
    async () => {
      const startedAt = performance.now();
      const result = await invoke();
      ipcMs = performance.now() - startedAt;
      await settle(result);
      return result;
    },
    metadata,
  );
  tasks.push({
    kind: `${kind}_ipc`,
    status: 'ok',
    durationMs: ipcMs,
    ...metadata,
  });
  return value;
}

async function runW5StoreWrites(
  helpers,
  { page, electronApp, config, tasks, fixture },
) {
  const {
    FatalWaitError,
    readWorktreeSetupStatus,
    recordTask,
    sidebarWorktreeRow,
    waitUntil,
  } = helpers;
  const projectId = fixture.largeWorkspaceId;
  const rowIds = [...fixture.largeRowIds];
  await waitForRow(helpers, page, rowIds[0], 'attached');
  const cycles = [];
  for (let cycle = 0; cycle < config.w5StoreWriteCycles; cycle += 1) {
    const before = await readW5Counters(electronApp);
    const metadata = { cycle };
    let created;
    try {
      created = await timedIpcToRow(
        helpers,
        tasks,
        'w5_worktree_create',
        metadata,
        () =>
          page.evaluate((request) => window.api.createWorktree(request), {
            projectId,
            repoPath: fixture.repoPath,
            existingWorktreeIds: rowIds,
            baseBranch: 'main',
            branchName: `perf-w5-created-${cycle + 1}`,
          }),
        (response) => waitForRow(helpers, page, response.id, 'visible'),
      );
    } catch (error) {
      await failOnWriteRefusal(electronApp, before, error);
    }
    await waitUntil(
      async () => {
        const status = await readWorktreeSetupStatus(
          sidebarWorktreeRow(page, created.id),
        );
        if (status.error)
          throw new FatalWaitError(
            `Worktree ${created.id} setup failed: ${status.error}`,
          );
        return status.ready;
      },
      {
        timeoutMs: 120_000,
        label: `worktree ${created.id} setup`,
        intervalMs: 50,
      },
    );
    const createDelta = w5Delta(before, await readW5Counters(electronApp));
    const archiveBefore = await readW5Counters(electronApp);
    await timedIpcToRow(
      helpers,
      tasks,
      'w5_worktree_archive',
      metadata,
      () =>
        page.evaluate((request) => window.api.archiveWorktree(request), {
          projectId,
          repoPath: fixture.repoPath,
          worktreeId: created.id,
          expectedCreatedAt: created.createdAt,
          deleteBranch: true,
        }),
      () => waitForRow(helpers, page, created.id, 'detached'),
    );
    cycles.push({
      worktreeId: created.id,
      create: createDelta,
      archive: w5Delta(archiveBefore, await readW5Counters(electronApp)),
    });
  }

  const label = (worktreeId, value) =>
    page.evaluate((request) => window.api.setWorktreeLabel(request), {
      projectId,
      worktreeId,
      label: value,
    });
  const warmBefore = await readW5Counters(electronApp);
  try {
    for (const worktreeId of rowIds.slice(0, config.w5StoreBurstWarmup))
      await label(worktreeId, 'w5-warm');
  } catch (error) {
    await failOnWriteRefusal(electronApp, warmBefore, error);
  }

  const sequentialBefore = await readW5Counters(electronApp);
  let previous = sequentialBefore;
  let sequentialTotalMs = 0;
  for (let write = 0; write < config.w5StoreBurstSequential; write += 1) {
    const worktreeId = rowIds[write % rowIds.length];
    const pass = Math.floor(write / rowIds.length);
    await recordTask(
      tasks,
      'w5_burst_sequential_write',
      () => label(worktreeId, `w5-burst-${pass % 2}`),
      { write },
    );
    const task = tasks.at(-1);
    sequentialTotalMs += task.durationMs;
    const current = await readW5Counters(electronApp);
    task.w5 = w5Delta(previous, current);
    previous = current;
  }
  const sequential = w5Delta(sequentialBefore, previous);
  const sequentialTasks = tasks.filter(
    (task) => task.kind === 'w5_burst_sequential_write',
  );
  const commitMs = sequentialTasks
    .map((task) => w5CommitMs(task.w5))
    .filter((value) => value !== null);

  const concurrentRows = rowIds.slice(0, config.w5StoreBurstConcurrent);
  const concurrentBefore = await readW5Counters(electronApp);
  const concurrentStartedAt = performance.now();
  await Promise.all(
    concurrentRows.map(async (worktreeId, write) => {
      const startedAt = performance.now();
      await label(worktreeId, 'w5-concurrent');
      tasks.push({
        kind: 'w5_burst_concurrent_write',
        status: 'ok',
        durationMs: performance.now() - startedAt,
        write,
      });
    }),
  );
  const concurrentTotalMs = performance.now() - concurrentStartedAt;
  const concurrent = w5Delta(
    concurrentBefore,
    await readW5Counters(electronApp),
  );

  const probeBefore = await readW5Counters(electronApp);
  await recordTask(tasks, 'w5_post_burst_projects_load', () =>
    page.evaluate(() => window.api.loadProjects().then(() => null)),
  );
  const postBurstRead = w5Delta(probeBefore, await readW5Counters(electronApp));

  tasks.timings.w5 = finite([
    ['burst_sequential_total_ms', sequentialTotalMs],
    ['burst_concurrent_total_ms', concurrentTotalMs],
    [
      'burst_sequential_commit_p50_ms',
      commitMs.length > 0 ? percentile(commitMs, 0.5) : null,
    ],
    [
      'burst_sequential_commit_p95_ms',
      commitMs.length > 0 ? percentile(commitMs, 0.95) : null,
    ],
  ]);
  const perToggle = (delta, toggles) =>
    delta && toggles > 0 ? w5CommitAttempts(delta) / toggles : null;
  const labelCommits = (delta) =>
    Math.max(
      delta?.['host.commit.core.worktree.update'] ?? 0,
      delta?.['port.commit'] ?? 0,
    );
  return {
    w5WriteCycles: cycles,
    w5BurstWarmupWrites: Math.min(config.w5StoreBurstWarmup, rowIds.length),
    w5BurstSequentialWrites: config.w5StoreBurstSequential,
    w5BurstConcurrentWrites: concurrentRows.length,
    w5BurstSequential: sequential,
    w5BurstConcurrent: concurrent,
    w5BurstSequentialCommitsPerToggle: perToggle(
      sequential,
      config.w5StoreBurstSequential,
    ),
    w5BurstConcurrentCommitsPerToggle: perToggle(
      concurrent,
      concurrentRows.length,
    ),
    w5BurstSequentialOtherCommits: sequential
      ? hostCommits(sequential) -
        (sequential['host.commit.core.worktree.update'] ?? 0)
      : null,
    w5BurstSequentialLabelCommits: sequential ? labelCommits(sequential) : null,
    w5BurstSequentialCommitSamples: commitMs.length,
    w5BurstSequentialRetries: sequential?.['retry.attempt'] ?? 0,
    w5BurstConcurrentRetries: concurrent?.['retry.attempt'] ?? 0,
    w5BurstCaptureCost: w5CaptureCost(sequential),
    w5PostBurstRead: {
      commits: w5CommitAttempts(postBurstRead),
      ...w5CaptureCost(postBurstRead),
    },
  };
}

export function w5CommitMs(delta) {
  if (!delta) return null;
  const port = delta['port.commit.us'] ?? 0;
  const host = delta['host.commit.us'] ?? 0;
  const us = (delta['port.commit'] ?? 0) > 0 ? port : host;
  return w5CommitAttempts(delta) > 0 ? us / 1000 : null;
}
