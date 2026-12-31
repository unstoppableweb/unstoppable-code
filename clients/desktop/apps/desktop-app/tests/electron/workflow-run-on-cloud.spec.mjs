import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { startCloudPipelinesWebCore } from './fixtures/cloudPipelinesWebCore.mjs';
import { closeCanopy, launchCanopy, launchCanopyApp } from './launchCanopy.mjs';
import { connectMockCloudAccount } from './seeders/connectMockCloudAccount.mjs';
import { seedAutomations } from './seeders/seedAutomations.mjs';
import { seedStoredPipeline } from './seeders/seedStoredPipeline.mjs';

const WORKTREE_BRANCH = 'demo-main';
const CLOUD_WORKFLOW = 'Anywhere review';
const LOCAL_PIPELINE_ID = 'run-on-local-review';
const LOCAL_PIPELINE = 'Local-only review';
const RUNNABLE = (name) =>
  `name: ${name}\non: dispatch\nscope: [global, worktree, directory]\njobs:\n  review:\n    steps:\n      - run: echo reviewed\n`;

async function pickOwner(window) {
  const ownerSelect = window.getByTestId('pipeline-run-owner-select');
  if (await ownerSelect.isVisible().catch(() => false)) {
    await ownerSelect.click();
    await window.getByRole('option').first().click();
  }
}

async function openRunDialog(window, app, name) {
  await app.openPipelinesPage();
  await app.searchWorkflowsLibrary(LOCAL_PIPELINE);
  const row = app.workflowsLibraryPipelineRow(LOCAL_PIPELINE_ID);
  await expect(row).toBeVisible();
  await row.getByTestId('workflows-library-run').click();
  const modal = window.getByTestId('pipeline-trigger-modal-body');
  await expect(modal).toBeVisible();
  await modal.getByRole('button', { name }).click();
  const continueButton = window.getByTestId('pipeline-trigger-modal-run');
  await expect(continueButton).toBeEnabled();
  await continueButton.click();
  await expect(window.getByTestId('pipeline-run-context-fields')).toBeVisible();
  await pickOwner(window);
  return modal;
}

async function listExecutions(window) {
  const result = await window.evaluate(() => window.pipelines.listExecutions());
  expect(result.success).toBe(true);
  return result.data;
}

async function runAndClose(window) {
  const run = window.getByTestId('pipeline-trigger-modal-run');
  await expect(run).toBeEnabled();
  await run.click();
  await expect(window.getByTestId('pipeline-trigger-modal-body')).toBeHidden({
    timeout: 30_000,
  });
}

test('Run on keeps each destination on this computer and starts a cloud run in the web core', async () => {
  test.setTimeout(240_000);
  const cloud = await startCloudPipelinesWebCore({
    workflowName: CLOUD_WORKFLOW,
    rawPipeline: RUNNABLE(CLOUD_WORKFLOW),
  });
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'run-on-cloud-'));
  const seeded = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  const worktreePath = seeded.workspaces.find(
    (workspace) => workspace.worktreePath,
  )?.worktreePath;
  expect(worktreePath).toBeTruthy();
  const git = (...args) =>
    execFileSync('git', args, { cwd: worktreePath, encoding: 'utf8' }).trim();
  seedStoredPipeline({
    userDataDir,
    id: LOCAL_PIPELINE_ID,
    name: LOCAL_PIPELINE,
    yaml: RUNNABLE(LOCAL_PIPELINE),
  });
  const { electronApp } = await launchCanopy({
    userDataDir,
    env: { CANOPY_E2E_CLOUD_BASE_URL: cloud.baseUrl },
  });
  try {
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });

    await app.openMainPage();
    await app.selectWorktree(WORKTREE_BRANCH);
    await openRunDialog(window, app, LOCAL_PIPELINE);
    await expect(window.getByTestId('pipeline-run-location')).toBeVisible();
    await expect(window.getByTestId('pipeline-run-on')).toHaveCount(0);
    await window.getByTestId('pipeline-trigger-modal-cancel').click();
    expect(
      await window.evaluate(() => window.pipelines.cloudRunsAvailability()),
    ).toEqual({ pipelineCloudRuns: false });

    cloud.state.cloudRuns = true;
    await connectMockCloudAccount(window, 'csk_run_on_cloud');
    expect(
      await window.evaluate(() => window.pipelines.cloudRunsAvailability()),
    ).toEqual({ pipelineCloudRuns: true });

    await openRunDialog(window, app, LOCAL_PIPELINE);
    await expect(window.getByTestId('pipeline-run-on')).toBeVisible();
    await expect(window.getByTestId('pipeline-run-on-local')).toBeChecked();
    await expect(window.getByTestId('pipeline-run-on-cloud')).toBeDisabled();
    await window.getByTestId('pipeline-trigger-modal-cancel').click();

    const before = (await listExecutions(window)).length;
    await openRunDialog(window, app, CLOUD_WORKFLOW);
    await window.getByTestId('pipeline-run-location-global').click();
    await window.getByTestId('pipeline-run-on-local').click();
    await runAndClose(window);
    await expect
      .poll(async () => (await listExecutions(window)).length)
      .toBe(before + 1);
    const globalRun = (await listExecutions(window)).find(
      (run) => run.pipeline_name === CLOUD_WORKFLOW && !run.worktree_id,
    );
    expect(globalRun).toBeTruthy();

    await openRunDialog(window, app, CLOUD_WORKFLOW);
    await window.getByTestId('pipeline-run-location-current-task').click();
    await expect(window.getByTestId('pipeline-run-on-local')).toBeChecked();
    await runAndClose(window);
    await expect
      .poll(async () => (await listExecutions(window)).length)
      .toBe(before + 2);
    expect(
      (await listExecutions(window)).some(
        (run) => run.pipeline_name === CLOUD_WORKFLOW && run.worktree_id,
      ),
    ).toBe(true);
    expect(cloud.state.starts).toEqual([]);
    expect(cloud.state.preflights).toEqual([]);

    await openRunDialog(window, app, CLOUD_WORKFLOW);
    await window.getByTestId('pipeline-run-location-global').click();
    await window.getByTestId('pipeline-run-on-cloud').click();
    await pickOwner(window);
    await expect(window.getByTestId('pipeline-run-on-blocked')).toHaveCount(0);
    await window.getByTestId('pipeline-trigger-modal-run').click();
    const models = window.getByTestId('cloud-model-replacement-dialog');
    await expect(models).toBeVisible();
    expect(cloud.state.starts).toEqual([]);
    expect(cloud.state.refusedStarts).toHaveLength(1);
    await models.getByTestId('cloud-model-replacement-select').click();
    await window.getByRole('option', { name: 'Opus 5.6' }).click();
    await models.getByTestId('cloud-model-replacement-confirm').click();
    await expect(models).toBeHidden({ timeout: 30_000 });
    await expect(
      window.getByTestId('pipeline-trigger-modal-body'),
    ).toBeHidden();
    await expect.poll(() => cloud.state.starts.length).toBe(1);
    expect(cloud.state.starts[0]).toMatchObject({
      scope: { targetId: 'cloud_sandbox_worker' },
      definitionId: cloud.curatedId,
      owner: expect.stringMatching(/^(personal|org:.+)$/),
      eventName: 'dispatch',
      modelChoices: {
        choices: [
          { itemKey: 'review#0', modelId: 'anthropic/claude-opus-5.6' },
        ],
      },
      _meta: { idempotencyKey: expect.any(String) },
    });
    expect(cloud.state.preflights).toHaveLength(1);
    expect((await listExecutions(window)).length).toBe(before + 2);

    const elsewhere = await window.evaluate(() =>
      window.pipelines.execute(
        { name: 'Elsewhere', on: 'dispatch', jobs: {} },
        {
          pipelineId: 'elsewhere',
          scope: 'global',
          target: { scope: 'global' },
          eventName: 'dispatch',
          targetId: 'another_computer',
          requestedOwner: 'personal',
        },
      ),
    );
    expect(elsewhere).toMatchObject({
      success: false,
      errorCode: 'cloud_target_unavailable',
    });
    expect(cloud.state.starts).toHaveLength(1);
    expect((await listExecutions(window)).length).toBe(before + 2);

    await openRunDialog(window, app, CLOUD_WORKFLOW);
    await window.getByTestId('pipeline-run-location-current-task').click();
    await window.getByTestId('pipeline-run-on-cloud').click();
    await expect(window.getByTestId('pipeline-run-on-blocked')).toHaveCount(0);
    await pickOwner(window);
    await window.getByTestId('pipeline-trigger-modal-run').click();
    await expect(window.getByText("isn't on GitHub")).toBeVisible();
    expect(cloud.state.starts).toHaveLength(1);

    const remote = mkdtempSync(path.join(os.tmpdir(), 'run-on-cloud-remote-'));
    execFileSync('git', ['init', '--bare', '-q', remote]);
    try {
      git('remote', 'remove', 'origin');
    } catch {}
    git('remote', 'add', 'origin', 'https://github.com/acme/app.git');
    git(
      'config',
      `url.${remote}.pushInsteadOf`,
      'https://github.com/acme/app.git',
    );
    git('push', '-q', '-u', 'origin', 'HEAD');
    const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
    git(
      '-c',
      'user.name=E2E',
      '-c',
      'user.email=e2e@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'Local only',
    );
    const commit = (message) =>
      git(
        '-c',
        'user.name=E2E',
        '-c',
        'user.email=e2e@example.com',
        'commit',
        '-q',
        '--allow-empty',
        '-m',
        message,
      );
    let head = git('rev-parse', 'HEAD');
    writeFileSync(path.join(worktreePath, 'scratch.txt'), 'not committed\n');
    const remoteHead = () =>
      execFileSync('git', ['--git-dir', remote, 'rev-parse', branch], {
        encoding: 'utf8',
      }).trim();
    expect(remoteHead()).not.toBe(head);

    git(
      'config',
      'remote.origin.pushurl',
      'https://github.com/someone/else.git',
    );
    await window.getByTestId('pipeline-trigger-modal-run').click();
    await expect(
      window.getByText('pushes somewhere other than its GitHub repository'),
    ).toBeVisible();
    git('config', '--unset', 'remote.origin.pushurl');
    git(
      'config',
      '--add',
      'remote.origin.url',
      'https://github.com/someone/else.git',
    );
    await window.getByTestId('pipeline-trigger-modal-run').click();
    await expect(
      window.getByText('pushes somewhere other than its GitHub repository'),
    ).toBeVisible();
    git('config', '--unset', 'remote.origin.url', 'someone/else');

    await window.getByTestId('pipeline-trigger-modal-run').click();
    const warning = window.getByTestId('cloud-run-checkout-dialog');
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('1 commit');
    await expect(warning).toContainText('Uncommitted changes');
    await warning.getByTestId('cloud-run-checkout-cancel').click();
    await expect(warning).toBeHidden();
    expect(remoteHead()).not.toBe(head);
    expect(cloud.state.starts).toHaveLength(1);

    await window.getByTestId('pipeline-trigger-modal-run').click();
    await expect(warning).toBeVisible();
    commit('Made after the warning');
    await warning.getByTestId('cloud-run-checkout-confirm').click();
    await expect(warning).toContainText('since you confirmed');
    expect(remoteHead()).not.toBe(git('rev-parse', 'HEAD'));
    expect(remoteHead()).not.toBe(head);
    await warning.getByTestId('cloud-run-checkout-cancel').click();
    head = git('rev-parse', 'HEAD');

    await window.getByTestId('pipeline-trigger-modal-run').click();
    await expect(warning).toBeVisible();
    git('checkout', '-q', '-b', 'same-commit-elsewhere');
    await warning.getByTestId('cloud-run-checkout-confirm').click();
    await expect(warning).toContainText('since you confirmed');
    expect(() =>
      execFileSync(
        'git',
        ['--git-dir', remote, 'rev-parse', '--verify', 'same-commit-elsewhere'],
        { stdio: 'ignore' },
      ),
    ).toThrow();
    expect(remoteHead()).not.toBe(head);
    await warning.getByTestId('cloud-run-checkout-cancel').click();
    git('checkout', '-q', branch);
    git('branch', '-q', '-D', 'same-commit-elsewhere');

    cloud.state.preparing = 1;
    await window.getByTestId('pipeline-trigger-modal-run').click();
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('2 commits');
    await warning.getByTestId('cloud-run-checkout-confirm').click();
    await expect(warning).toBeHidden({ timeout: 30_000 });
    expect(remoteHead()).toBe(head);
    const taskModels = window.getByTestId('cloud-model-replacement-dialog');
    await expect(taskModels).toBeVisible({ timeout: 45_000 });
    expect(cloud.state.preparingStarts).toHaveLength(1);
    await taskModels.getByTestId('cloud-model-replacement-select').click();
    await window.getByRole('option', { name: 'Opus 5.6' }).click();
    await taskModels.getByTestId('cloud-model-replacement-confirm').click();
    await expect(taskModels).toBeHidden({ timeout: 30_000 });
    await expect.poll(() => cloud.state.starts.length).toBe(2);
    expect(cloud.state.starts[1]).toMatchObject({
      scope: { targetId: 'cloud_sandbox_worker' },
      checkout: { repository: 'acme/app', branch, headSha: head },
      definitionId: cloud.curatedId,
    });
    expect(cloud.state.starts[1].scope).not.toHaveProperty('workspaceId');
    expect(cloud.state.preparingStarts[0]._meta.idempotencyKey).toBe(
      cloud.state.starts[1]._meta.idempotencyKey,
    );
    expect((await listExecutions(window)).length).toBe(before + 2);

    const runTaskInCloud = async () => {
      await openRunDialog(window, app, CLOUD_WORKFLOW);
      await window.getByTestId('pipeline-run-location-current-task').click();
      await window.getByTestId('pipeline-run-on-cloud').click();
      await pickOwner(window);
      await window.getByTestId('pipeline-trigger-modal-run').click();
    };

    rmSync(path.join(worktreePath, 'scratch.txt'));
    cloud.state.preparing = 5;
    const waitedFrom = cloud.state.preparingStarts.length;
    await openRunDialog(window, app, CLOUD_WORKFLOW);
    await window.getByTestId('pipeline-run-location-current-task').click();
    await window.getByTestId('pipeline-run-on-cloud').click();
    await pickOwner(window);
    await window.getByTestId('pipeline-trigger-modal-run').click();
    await expect(warning).toBeHidden();
    await expect(window.getByText('Setting up a cloud worktree')).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      window.getByRole('button', { name: 'Back to workflow list' }),
    ).toBeDisabled();
    git('checkout', '-q', '-b', 'moved-while-waiting');
    await expect(window.getByText('since this run was sent')).toBeVisible({
      timeout: 30_000,
    });
    expect(cloud.state.preparingStarts.length).toBeGreaterThan(waitedFrom);
    for (const start of cloud.state.preparingStarts.slice(waitedFrom))
      expect(start.checkout).toMatchObject({ branch, headSha: head });
    expect(cloud.state.starts).toHaveLength(2);
    await window.getByTestId('pipeline-trigger-modal-cancel').click();
    git('checkout', '-q', branch);
    git('branch', '-q', '-D', 'moved-while-waiting');

    cloud.state.preparing = 1;
    cloud.state.signedOut = 1;
    await runTaskInCloud();
    await expect(window.getByText('Log in to run workflows')).toBeVisible({
      timeout: 30_000,
    });
    git('checkout', '-q', '-b', 'moved-after-refusal');
    const sentBefore =
      cloud.state.refusedStarts.length + cloud.state.starts.length;
    await window.getByTestId('pipeline-trigger-modal-run').click();
    await expect(window.getByText('since this run was sent')).toBeVisible();
    await expect(warning).toBeHidden();
    expect(cloud.state.refusedStarts.length + cloud.state.starts.length).toBe(
      sentBefore,
    );
    await window.getByTestId('pipeline-trigger-modal-cancel').click();
    git('checkout', '-q', branch);
    git('branch', '-q', '-D', 'moved-after-refusal');
    writeFileSync(path.join(worktreePath, 'scratch.txt'), 'not committed\n');

    cloud.state.preparing = 5;
    await openRunDialog(window, app, CLOUD_WORKFLOW);
    await window.getByTestId('pipeline-run-location-current-task').click();
    await window.getByTestId('pipeline-run-on-cloud').click();
    await pickOwner(window);
    await window.getByTestId('pipeline-trigger-modal-run').click();
    await expect(warning).toBeVisible();
    await warning.getByTestId('cloud-run-checkout-confirm').click();
    await expect(window.getByText('Setting up a cloud worktree')).toBeVisible({
      timeout: 30_000,
    });
    await expect(warning).toBeHidden();
    await expect(
      window.getByTestId('pipeline-trigger-modal-run'),
    ).toBeDisabled();
    await window.getByTestId('pipeline-trigger-modal-cancel').click();
    await expect(
      window.getByTestId('pipeline-trigger-modal-body'),
    ).toBeHidden();
    const asked = cloud.state.preparingStarts.length;
    await window.waitForTimeout(12_000);
    expect(cloud.state.preparingStarts).toHaveLength(asked);
    expect(cloud.state.starts).toHaveLength(2);

    cloud.state.preparing = 1;
    const resendsUnderItsKey = async () => {
      const refused = cloud.state.refusedStarts.length;
      await runTaskInCloud();
      await expect
        .poll(() => cloud.state.refusedStarts.length)
        .toBe(refused + 1);
      expect(cloud.state.refusedStarts.at(-1)._meta.idempotencyKey).toBe(
        cloud.state.heldStarts[0]._meta.idempotencyKey,
      );
      expect(cloud.state.starts).toHaveLength(2);
      await expect(taskModels).toBeVisible();
      await taskModels.getByTestId('cloud-model-replacement-cancel').click();
      await window.getByTestId('pipeline-trigger-modal-cancel').click();
    };
    await runTaskInCloud();
    await expect(warning).toBeVisible();
    await warning.getByTestId('cloud-run-checkout-confirm').click();
    await expect(window.getByText('Setting up a cloud worktree')).toBeVisible({
      timeout: 30_000,
    });
    const lost = cloud.holdNextStart();
    await lost.arrived;
    await window.getByTestId('pipeline-trigger-modal-cancel').click();
    await expect(
      window.getByTestId('pipeline-trigger-modal-body'),
    ).toBeHidden();
    await resendsUnderItsKey();
    lost.release();
    await expect(
      window.getByText('The cloud run may have started.'),
    ).toBeVisible({ timeout: 15_000 });
    await resendsUnderItsKey();

    await openRunDialog(window, app, CLOUD_WORKFLOW);
    await expect(window.getByTestId('pipeline-run-on-cloud')).toBeChecked();
    await window.getByTestId('pipeline-trigger-modal-cancel').click();
  } finally {
    await closeCanopy(electronApp, userDataDir);
    await cloud.close();
  }
});

const SCHEDULE_ID = 'streak-schedule';
const PIPELINE_ID = 'streak-check';
const WORKFLOW = 'Nightly report';

function pipelineYaml(marker) {
  return [
    `name: ${WORKFLOW}`,
    'on: dispatch',
    'scope: [global]',
    'jobs:',
    '  check:',
    '    steps:',
    `      - run: cat "${marker.replaceAll('\\', '/')}"`,
    '',
  ].join('\n');
}

function schedule(now) {
  return {
    version: 1,
    id: SCHEDULE_ID,
    name: WORKFLOW,
    enabled: false,
    schedule: { kind: 'cron', expression: '0 3 * * *', timezone: 'local' },
    action: {
      type: 'worktree_pipeline',
      target: { kind: 'global' },
      pipelineId: PIPELINE_ID,
      pipelineSource: 'user',
      pipelineName: WORKFLOW,
    },
    createdAt: now,
    updatedAt: now,
    failureCount: 0,
  };
}

async function routine(window) {
  return window.evaluate(async (id) => {
    const snapshot = await window.api.automations.list();
    return snapshot.activities.find((activity) => activity.id === id) ?? null;
  }, SCHEDULE_ID);
}

async function runOnce(window, expected) {
  const before = (await routine(window))?.lastRunAt ?? null;
  const started = await window.evaluate(
    (id) => window.api.automations.runNow({ id }),
    SCHEDULE_ID,
  );
  expect(started.ok, JSON.stringify(started)).toBe(true);
  await expect
    .poll(
      async () => {
        const current = await routine(window);
        return current && current.lastRunAt !== before
          ? current.lastResult?.status
          : null;
      },
      { timeout: 60_000 },
    )
    .toBe(expected);
  return routine(window);
}

function noticeToast(window) {
  return window.locator('[data-toast-id]').filter({
    has: window.getByTestId('schedule-failure-notice-open'),
  });
}

async function openLibraryRow(app) {
  await app.openPipelinesPage();
  await app.searchWorkflowsLibrary(WORKFLOW);
  const row = app.workflowsLibraryAutomationRow(SCHEDULE_ID);
  await expect(row).toBeVisible();
  return row;
}

test('A schedule that fails three runs in a row tells the person once per streak', async () => {
  test.setTimeout(240_000);
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), 'schedule-streak-'));
  const markerDir = mkdtempSync(path.join(os.tmpdir(), 'schedule-marker-'));
  const marker = path.join(markerDir, 'ok.txt');
  const now = new Date().toISOString();
  seedStoredPipeline({
    userDataDir,
    id: PIPELINE_ID,
    name: WORKFLOW,
    yaml: pipelineYaml(marker),
  });
  seedAutomations({ userDataDir, activities: [schedule(now)] });

  let launched = await launchCanopyApp({ userDataDir });
  try {
    let { window, app } = launched;
    const open = window.getByTestId('schedule-failure-notice-open');

    await runOnce(window, 'failure');
    const second = await runOnce(window, 'failure');
    expect(second).toMatchObject({ failureCount: 2 });
    await expect(open).toHaveCount(0);

    const third = await runOnce(window, 'failure');
    expect(third.failureCount).toBe(3);
    expect(typeof third.failureStreakStartedAt).toBe('string');
    await expect(open).toHaveCount(1, { timeout: 15_000 });
    const toast = noticeToast(window);
    await expect(toast).toContainText(WORKFLOW);
    await expect(toast).toContainText('3 runs in a row');
    const row = await openLibraryRow(app);
    await expect(row.getByTestId('workflows-library-failing')).toBeVisible();

    await open.click();
    await expect(window.getByTestId('workflow-edit-shell')).toBeVisible();

    const fourth = await runOnce(window, 'failure');
    expect(fourth).toMatchObject({
      failureCount: 4,
      failureStreakStartedAt: third.failureStreakStartedAt,
    });
    await expect(await openLibraryRow(app)).toContainText(
      'Failed the last 4 runs',
    );
    await expect(open).toHaveCount(0);

    await closeCanopy(launched.electronApp, userDataDir, {
      keepUserData: true,
    });
    launched = await launchCanopyApp({ userDataDir });
    ({ window, app } = launched);
    const reopened = window.getByTestId('schedule-failure-notice-open');
    const reopenedRow = await openLibraryRow(app);
    const badge = reopenedRow.getByTestId('workflows-library-failing');
    await expect(badge).toBeVisible();
    await expect(reopenedRow).toContainText('Failed the last 4 runs');
    await expect(reopened).toHaveCount(0);

    writeFileSync(marker, 'ok\n');
    const success = await runOnce(window, 'success');
    expect(success.failureCount).toBe(0);
    expect(success.failureStreakStartedAt).toBeUndefined();
    await expect(badge).toHaveCount(0);

    rmSync(marker);
    await runOnce(window, 'failure');
    await runOnce(window, 'failure');
    await expect(reopened).toHaveCount(0);
    const again = await runOnce(window, 'failure');
    expect(again.failureStreakStartedAt).not.toBe(third.failureStreakStartedAt);
    await expect(reopened).toHaveCount(1, { timeout: 15_000 });
    await expect(badge).toBeVisible();
  } finally {
    await closeCanopy(launched.electronApp, userDataDir).catch(() => undefined);
    rmSync(markerDir, { recursive: true, force: true });
  }
});
