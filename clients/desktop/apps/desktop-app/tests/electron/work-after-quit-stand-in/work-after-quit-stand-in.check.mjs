import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from '../canopyApp.mjs';
import { seedDemoWorkspaces } from '../demoWorkspaces.mjs';
import { closeCanopy, launchCanopy } from '../launchCanopy.mjs';
import {
  cleanup,
  daemonPid,
  dispatch,
  isAlive,
  launch,
  mockState,
  nativeLaunchEnvironment,
} from '../nativeSurvivalFixture.mjs';
import { pipelineRunsSection, reopenCompletedStep } from '../pipelineUi.mjs';
import {
  readChatStorageIndexes,
  readChatStorageMessages,
} from '../readChatStorage.mjs';
import {
  clearScenario,
  DEFAULT_MOCK_BASE_URL,
  registerScenario,
} from '../seeders/registerScenario.mjs';
import { seedStoredPipeline } from '../seeders/seedStoredPipeline.mjs';
import { seedWorkspaceApprovals } from '../seeders/seedWorkspaceApprovals.mjs';
import { seedWorktreeChat } from '../seeders/seedWorktreeChat.mjs';
import { saveEvidence } from './evidence.mjs';

const WORKSPACE_ID = 'demo-ts-pnpm-vite';
const WORKTREE_ID = 'demo-main';
const CHAT_ID = 'quit-check';
const PIPELINE_NAME = 'Quit check workflow';
const IDLE_LIMIT_MS = 30_000;
const IDLE_MARGIN_MS = 15_000;
const UNFINISHED_WATCH_MS = 10_000;
const QUIT_LIMIT_MS = 20_000;
const FINISHED = new Set(['success', 'failure', 'cancelled', 'paused']);

let currentRun;

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const count = (text, part) => text.split(part).length - 1;

function processes() {
  return execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,comm='], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map(([, pid, ppid, command]) => ({
      pid: Number(pid),
      ppid: Number(ppid),
      command: path.basename(command),
    }));
}

function descendants(root) {
  const rows = processes();
  const found = [];
  const queue = [root];
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const row of rows.filter((entry) => entry.ppid === parent)) {
      found.push(row);
      queue.push(row.pid);
    }
  }
  return found;
}

function createRun(name, prefix) {
  const userDataDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  const run = { name, userDataDir, evidence: { modelServer: 'stand-in' } };
  currentRun = run;
  const seeded = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  const worktreePath = realpathSync(seeded.workspaces[0].worktreePath);
  const files = path.join(worktreePath, '.canopy', 'quit-check');
  mkdirSync(files, { recursive: true });
  const word = `word${randomBytes(6).toString('hex')}`;
  const answer = `answer${randomBytes(6).toString('hex')}`;
  const key = `Canopy-Quit${randomBytes(6).toString('hex')}`;
  const started = path.join(files, 'started');
  const gate = path.join(files, 'gate');
  const result = path.join(files, 'word.txt');
  const command = [
    `echo started >> '${started}'`,
    `n=0; while [ ! -f '${gate}' ] && [ $n -lt 100 ]; do sleep 1; n=$((n+1)); done`,
    `[ -f '${gate}' ] && printf '%s\\n' ${word} >> '${result}'`,
  ].join('; ');
  const home = path.join(userDataDir, 'native-home');
  mkdirSync(home, { recursive: true });
  return Object.assign(run, {
    word,
    answer,
    key,
    started,
    gate,
    result,
    command,
    prompt: `[${key}] Use the Bash tool exactly once to run this command in the foreground, with a timeout of 120000 ms and no changes: ${command} -- When it has finished, say so in one word.`,
    options: {
      retainDaemon: true,
      env: nativeLaunchEnvironment(home, key),
      onSupervisedProcessStarted: ({ electronApp }) => {
        run.electronApp = electronApp;
      },
    },
  });
}

function seedPreferences(run, preferences) {
  const file = path.join(run.userDataDir, 'preferences.json');
  const saved = existsSync(file) ? readJson(file) : { version: 1 };
  writeFileSync(
    file,
    JSON.stringify({
      ...saved,
      preferences: { ...saved.preferences, ...preferences },
    }),
  );
}

async function prepareStandIn(run) {
  await registerScenario(DEFAULT_MOCK_BASE_URL, run.key, {
    authUsage: { scenario: 'authed-low-usage' },
    llm: {
      steps: [
        {
          toolCalls: [
            { name: 'Bash', input: { command: run.command, timeout: 120_000 } },
          ],
          stopReason: 'tool_use',
        },
        { text: run.answer, stopReason: 'end_turn' },
      ],
    },
  });
}

async function noteModelRequests(run) {
  const { requests } = await mockState('requests', run.key);
  run.evidence.modelRequests = requests.length;
}

async function accountTypeOf(window) {
  return window.evaluate(async () => {
    const status = await window.api.getClaudeAuthStatus();
    return {
      signedIn: status?.authenticated === true,
      accountType: status?.accountKind ?? 'not recorded',
    };
  });
}

function executionFile(run, executionId) {
  return path.join(
    run.userDataDir,
    'pipeline-executions',
    `${executionId}.json`,
  );
}

function storedExecution(run, executionId) {
  const file = executionFile(run, executionId);
  return existsSync(file) ? readJson(file) : undefined;
}

function runState(run, executionId) {
  const stored = storedExecution(run, executionId);
  const { survival_assessment: survival } = stored;
  return {
    status: stored.status,
    statusReasons: stored.status_reasons,
    pauses: Object.values(stored.pending_pauses ?? {}).map(
      ({ reason, kind }) => reason ?? kind,
    ),
    disposition: survival?.disposition,
    blockers: survival?.blockers,
  };
}

const wordsIn = (run) =>
  existsSync(run.result)
    ? readFileSync(run.result, 'utf8').trim().split('\n')
    : [];

const appLog = (run) =>
  readFileSync(path.join(run.userDataDir, 'logs/main.log'), 'utf8');

function shutdownStages(log) {
  return [
    ...log.matchAll(
      /timestamp: '([^']+)',\s+kind: 'runtime_cleanup_stage',\s+reason: '[^']+',\s+cleanupStage: '([^']+)',\s+cleanupStatus: '([^']+)',\s+cleanupElapsedMs: (\d+)/g,
    ),
  ].map(([, at, stage, status, elapsedMs]) => ({
    at,
    stage,
    status,
    elapsedMs: Number(elapsedMs),
  }));
}

async function quit(run) {
  const { electronApp } = run;
  const appPid = await electronApp.evaluate(() => process.pid);
  const daemon = daemonPid(run.userDataDir);
  const loggedBefore = appLog(run).length;
  let hung = false;
  await closeCanopy(electronApp, run.userDataDir, {
    keepUserData: true,
    retainDaemon: true,
    gracefulCloseTimeoutMs: QUIT_LIMIT_MS,
    scheduleTimeout: (stop, ms) => {
      const limit = Date.now() + ms;
      const watch = setInterval(() => {
        if (isAlive(appPid)) {
          if (Date.now() < limit) return;
          hung = true;
        }
        clearInterval(watch);
        stop();
      }, 50);
      return watch;
    },
  });
  run.electronApp = undefined;
  const stages = shutdownStages(appLog(run).slice(loggedBefore));
  const failed = stages.filter(({ status }) =>
    ['failed', 'timed_out'].includes(status),
  );
  const finished = stages.some(
    ({ stage, status }) => stage === 'runtime' && status === 'completed',
  );
  if (hung || !finished || failed.length > 0)
    run.evidence.unfinishedQuit = {
      hung,
      lastStage: stages.at(-1) ?? 'none logged',
      notCompleted: [
        ...new Map(stages.map((entry) => [entry.stage, entry])).values(),
      ].filter(({ status }) => status !== 'completed'),
    };
  expect(hung, 'the app quit by itself within the time limit').toBe(false);
  expect(finished, 'the app finished its own shutdown').toBe(true);
  expect(failed, 'every shutdown step finished').toEqual([]);
  expect(isAlive(daemon), 'core-daemon outlives the app').toBe(true);
}

async function quitWhileRunning(run) {
  const electronPid = await run.electronApp.evaluate(() => process.pid);
  const daemon = daemonPid(run.userDataDir);
  expect(isAlive(daemon), 'core-daemon runs before the quit').toBe(true);
  const working = descendants(daemon);
  const kept = new Set([daemon, ...working.map(({ pid }) => pid)]);
  const appProcesses = [
    electronPid,
    ...descendants(electronPid).map(({ pid }) => pid),
  ].filter((pid) => !kept.has(pid));
  expect(existsSync(run.started), 'the command had started').toBe(true);
  expect(existsSync(run.result), 'no word was written before the quit').toBe(
    false,
  );
  await quit(run);
  await expect
    .poll(() => appProcesses.filter((pid) => isAlive(pid)), {
      timeout: 15_000,
      message: 'app processes left after the quit',
    })
    .toEqual([]);
  expect(isAlive(daemon), 'core-daemon still runs with no app').toBe(true);
  expect(existsSync(run.result), 'no word was written during the quit').toBe(
    false,
  );
  run.evidence.appProcessesGone = appProcesses.length;
  return { daemon, working };
}

async function stopDaemon(run) {
  const pid = daemonPid(run.userDataDir);
  if (pid === undefined || !isAlive(pid)) return;
  process.kill(pid, 'SIGTERM');
  await expect.poll(() => isAlive(pid), { timeout: 30_000 }).toBe(false);
}

function vaultKeyCreated(run) {
  const file = path.join(`${run.userDataDir}-secure`, 'vault/vault.sqlite');
  if (!existsSync(file)) return false;
  const database = new DatabaseSync(file);
  try {
    const { found } = database
      .prepare('SELECT count(*) AS found FROM vault_header')
      .get();
    return found > 0;
  } finally {
    database.close();
  }
}

function shutdownReceipt(run, pid) {
  return readJson(
    path.join(run.userDataDir, `e2e-daemon-shutdown-${pid}.json`),
  );
}

async function finishRun(run) {
  try {
    if (run.electronApp)
      await closeCanopy(run.electronApp, run.userDataDir, {
        keepUserData: true,
      });
    await stopDaemon(run);
    run.evidence.keychainItemAdded = vaultKeyCreated(run);
    saveEvidence(run.name, run.evidence, run.userDataDir);
    if (run.key) await clearScenario(DEFAULT_MOCK_BASE_URL, run.key);
  } finally {
    if (process.env.CANOPY_QUIT_CHECK_KEEP === '1') await stopDaemon(run);
    else await cleanup(run.userDataDir);
  }
}

test.afterEach(async () => {
  const run = currentRun;
  currentRun = undefined;
  if (run) await finishRun(run);
});

test('a workflow finishes with no app open, shows its result once, and runInBackground decides whether core-daemon stays', async () => {
  const run = createRun('workflow', 'cq-w-');
  seedPreferences(run, { runInBackground: true });
  seedStoredPipeline({
    userDataDir: run.userDataDir,
    id: 'quit-check-workflow',
    name: PIPELINE_NAME,
    yaml: [
      `name: ${PIPELINE_NAME}`,
      'on: dispatch',
      'jobs:',
      '  work:',
      '    name: Work',
      '    steps:',
      '      - id: write_word',
      '        uses: builtin/agent-prompt',
      '        with:',
      '          model: sonnet',
      '          permission_preset: dangerous_all',
      `          prompt: ${JSON.stringify(run.prompt)}`,
      '',
    ].join('\n'),
  });
  await prepareStandIn(run);
  const first = await launch(run.userDataDir, run.options);
  run.evidence.account = await accountTypeOf(first.window);
  expect(run.evidence.account.signedIn, 'the app sees a sign-in').toBe(true);
  const { executionId } = await dispatch(first.window, PIPELINE_NAME);
  await expect
    .poll(
      () => {
        const status = storedExecution(run, executionId)?.status;
        expect(FINISHED.has(status), `ended early: ${status}`).toBe(false);
        return existsSync(run.started);
      },
      { timeout: 120_000, message: 'the step started its command' },
    )
    .toBe(true);
  run.evidence.beforeQuit = runState(run, executionId);
  expect(run.evidence.beforeQuit, 'the run may go on with no app').toEqual(
    expect.objectContaining({ status: 'running', disposition: 'continues' }),
  );
  const { daemon, working } = await quitWhileRunning(run);
  run.evidence.afterQuit = runState(run, executionId);
  expect(run.evidence.afterQuit.status).toBe('running');
  run.evidence.providerProcesses = working.map(({ command }) => command);

  writeFileSync(run.gate, 'go\n');
  await expect
    .poll(() => storedExecution(run, executionId)?.status, {
      timeout: 150_000,
      message: 'the run is saved as succeeded with no app open',
    })
    .toBe('success');
  const endedAt = Date.now();
  expect(wordsIn(run)).toEqual([run.word]);
  const recorded = storedExecution(run, executionId);
  run.evidence.recordedRoutes = recorded.survival_assessment?.routes?.map(
    ({ harness, effectiveRoute, authentication, runtimeModel }) => ({
      harness,
      effectiveRoute,
      authentication,
      runtimeModel,
    }),
  );
  expect(run.evidence.recordedRoutes).toEqual([
    expect.objectContaining({
      harness: 'claude',
      effectiveRoute: 'native',
      authentication: 'vendor-profile',
    }),
  ]);
  await noteModelRequests(run);

  await expect
    .poll(
      () => {
        expect(isAlive(daemon), 'core-daemon stays with the setting on').toBe(
          true,
        );
        return Date.now() - endedAt;
      },
      {
        timeout: IDLE_LIMIT_MS + IDLE_MARGIN_MS + 10_000,
        intervals: [1_000],
      },
    )
    .toBeGreaterThan(IDLE_LIMIT_MS + IDLE_MARGIN_MS);
  run.evidence.settingOn = {
    aliveAfterMs: Date.now() - endedAt,
    idleLimitMs: IDLE_LIMIT_MS,
  };

  const second = await launch(run.userDataDir, run.options);
  const runs = await pipelineRunsSection(second.window);
  const cards = runs
    .locator('[data-testid^="pipeline-run-card-"]')
    .filter({ hasText: PIPELINE_NAME });
  const card = runs.getByTestId(`pipeline-run-card-${executionId}`);
  await expect(card).toHaveAttribute('data-run-status', 'success', {
    timeout: 30_000,
  });
  await expect(cards).toHaveCount(1);
  const step = await reopenCompletedStep(
    second.window,
    card,
    'work',
    'write_word',
  );
  await expect(step).toContainText(run.answer, { timeout: 30_000 });
  expect(wordsIn(run), 'the reopened app repeated nothing').toEqual([run.word]);
  expect(count(readFileSync(run.started, 'utf8'), 'started')).toBe(1);
  expect(
    readdirSync(path.join(run.userDataDir, 'pipeline-executions')).filter(
      (name) => /^[^.]+\.json$/.test(name),
    ),
  ).toEqual([`${executionId}.json`]);
  run.evidence.reopened = 'one run, one result, right word';

  await quit(run);
  await stopDaemon(run);
  seedPreferences(run, { runInBackground: false });
  await launch(run.userDataDir, run.options);
  const idleDaemon = daemonPid(run.userDataDir);
  await quit(run);
  const quitAt = Date.now();
  await expect
    .poll(() => isAlive(idleDaemon), {
      timeout: IDLE_LIMIT_MS + 60_000,
      message: 'core-daemon exits with the setting off',
    })
    .toBe(false);
  const { reason, phases } = shutdownReceipt(run, idleDaemon);
  run.evidence.settingOff = { exitedAfterMs: Date.now() - quitAt, reason };
  expect(reason, 'core-daemon stopped because it was idle').toBe('idle');
  expect(phases.length).toBeGreaterThan(0);
  expect(phases.filter(({ status }) => status !== 'completed')).toEqual([]);
});

test('a chat turn that is running when the app quits is cancelled, kept once and offered for resume', async () => {
  const run = createRun('chat', 'cq-c-');
  const workspaceRoot = path.join(run.userDataDir, 'workspaces', WORKSPACE_ID);
  const saved = () =>
    readChatStorageMessages(workspaceRoot, WORKTREE_ID, CHAT_ID);
  seedPreferences(run, {});
  seedWorkspaceApprovals({
    userDataDir: run.userDataDir,
    workspaceId: WORKSPACE_ID,
    defaultMode: 'full-access',
  });
  seedWorktreeChat({
    userDataDir: run.userDataDir,
    workspaceId: WORKSPACE_ID,
    worktreeId: WORKTREE_ID,
    providerType: 'claude',
    tabs: [{ id: CHAT_ID, title: 'Quit check' }],
  });
  await prepareStandIn(run);
  const open = async () => {
    const launched = await launchCanopy({
      userDataDir: run.userDataDir,
      ...run.options,
    });
    const window = await launched.electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await app.openMainPage();
    await app.selectWorktree(WORKTREE_ID);
    const panel = window.getByTestId('panel-content-chat');
    await expect(panel).toBeVisible();
    return { window, panel };
  };
  const first = await open();
  run.evidence.account = await accountTypeOf(first.window);
  expect(run.evidence.account.signedIn, 'the app sees a sign-in').toBe(true);
  await first.window.getByRole('textbox').first().fill(run.prompt);
  await first.window.getByRole('button', { name: 'Send message' }).click();
  await expect
    .poll(() => existsSync(run.started), {
      timeout: 120_000,
      message: 'the turn started its command',
    })
    .toBe(true);
  const { working } = await quitWhileRunning(run);
  const quitAt = Date.now();
  const turnPids = new Set(
    working
      .filter(({ command }) => /claude/i.test(command))
      .map(({ pid }) => pid),
  );
  expect(turnPids.size, 'a provider process was running').toBeGreaterThan(0);
  for (const { pid, ppid } of working)
    if (turnPids.has(ppid)) turnPids.add(pid);
  await expect
    .poll(() => [...turnPids].filter((pid) => isAlive(pid)), {
      timeout: 15_000,
      message: 'processes of the cancelled turn',
    })
    .toEqual([]);
  run.evidence.afterQuit = {
    turnProcessesGone: turnPids.size,
    afterMs: Date.now() - quitAt,
  };

  const releasedAt = Date.now();
  writeFileSync(run.gate, 'go\n');
  await expect
    .poll(
      () => {
        expect(wordsIn(run), 'the turn went on with no app open').toEqual([]);
        return Date.now() - releasedAt;
      },
      { timeout: UNFINISHED_WATCH_MS + 5_000 },
    )
    .toBeGreaterThan(UNFINISHED_WATCH_MS);
  const sentMessages = () =>
    saved().filter(
      (message) =>
        message.role === 'user' && JSON.stringify(message).includes(run.key),
    );
  expect(sentMessages(), 'the message is saved with no app open').toHaveLength(
    1,
  );
  const { status, resumeReason } =
    readChatStorageIndexes(workspaceRoot, WORKTREE_ID).live.runtimeByChatId?.[
      CHAT_ID
    ] ?? {};
  run.evidence.savedWithNoApp = { status, resumeReason };
  expect(status, 'the turn is saved as interrupted').toBe('interrupted');
  await noteModelRequests(run);

  const second = await open();
  await expect(
    second.panel.getByText(run.key, { exact: false }).first(),
  ).toBeVisible({ timeout: 30_000 });
  const notice = second.window.getByTestId('interrupted-turn-resume');
  await expect(notice).toHaveCount(1, { timeout: 30_000 });
  await expect(notice).toBeVisible();
  await expect(
    notice.getByRole('button', { name: 'Resume chat' }),
  ).toBeVisible();
  const label = second.panel.getByTestId('turn-timer-label');
  await expect(label).toContainText('Interrupted');
  await expect(
    second.window.getByRole('button', { name: 'Stop generation' }),
  ).toHaveCount(0);
  await second.window.waitForTimeout(5_000);
  run.evidence.reopened = {
    notice: (await notice.innerText()).replaceAll(/\s+/g, ' ').trim(),
    turnLabel: (await label.innerText()).trim(),
  };
  expect(sentMessages(), 'the message is kept once').toHaveLength(1);
  expect(
    count(readFileSync(run.started, 'utf8'), 'started'),
    'the command ran once',
  ).toBe(1);
  expect(wordsIn(run), 'no word is written after the reopen').toEqual([]);
  run.evidence.turn = 'cancelled at quit and offered for resume';
});
