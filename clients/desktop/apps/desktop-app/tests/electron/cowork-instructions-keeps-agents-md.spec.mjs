import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CanopyAppDriver } from './canopyApp.mjs';
import {
  createGitFailureFixture,
  GIT_FAILURE_CASES,
} from './gitFailureFixture.js';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { seedCoworkWorkspace, writeJson } from './seeders/index.mjs';

const WORKSPACE_ID = 'cowork-instructions-layout';

async function withInstructionsTab(files, body, { managed = false } = {}) {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-cowork-instructions-'),
  );
  const folder = managed
    ? path.join(userDataDir, 'workspaces', WORKSPACE_ID, 'home')
    : mkdtempSync(path.join(os.tmpdir(), 'canopy-cowork-instructions-folder-'));
  let electronApp;
  try {
    seedCoworkWorkspace({
      userDataDir,
      workspaceId: WORKSPACE_ID,
      name: 'Instructions Layout',
      collapsed: false,
      ...(managed ? {} : { externalPath: folder }),
    });
    mkdirSync(folder, { recursive: true });
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(path.join(folder, name), text);
    }
    ({ electronApp } = await launchCanopy({ userDataDir }));
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await app.openChatPage();

    const openInstructions = () =>
      openProjectInstructions(window, WORKSPACE_ID);

    await body({ window, folder, openInstructions });
  } finally {
    try {
      if (electronApp) await closeCanopy(electronApp, userDataDir);
      else rmSync(userDataDir, { recursive: true, force: true });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
}

async function openProjectInstructions(window, workspaceId) {
  const rowTestId = `sidebar-cowork-project-${workspaceId}`;
  const header = window.getByTestId(`${rowTestId}-header`);
  const settings = window.getByTestId(`${rowTestId}-settings`);
  const dialog = window
    .locator('[role="dialog"]')
    .filter({ has: window.locator('#chat-project-settings-title') });
  await expect(async () => {
    if (await dialog.isVisible()) return;
    await header.hover({ timeout: 2_000 });
    await settings.click({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('tab', { name: 'Instructions', exact: true }).click();
  const editor = dialog.getByTestId('chat-project-instructions-editor');
  await expect(editor).toBeEnabled();
  return { dialog, editor };
}

async function appendAndSave(dialog, editor, addition) {
  const current = await editor.inputValue();
  await editor.fill(`${current}${addition}`);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
}

function read(folder, name) {
  return readFileSync(path.join(folder, name), 'utf8');
}

test('edits a standalone AGENTS.md in place and pairs a missing CLAUDE.md', async () => {
  const original = '# Team rules\n- Original rule\n';
  await withInstructionsTab(
    { 'AGENTS.md': original },
    async ({ folder, openInstructions }) => {
      const { dialog, editor } = await openInstructions();
      await expect(
        dialog.getByRole('heading', { name: 'AGENTS.md', exact: true }),
      ).toBeVisible();
      await expect(editor).toHaveValue(original);
      await expect(
        dialog.getByTestId('chat-project-instructions-notice'),
      ).toContainText('creates CLAUDE.md only if');

      const agentsInode = lstatSync(path.join(folder, 'AGENTS.md')).ino;
      await appendAndSave(dialog, editor, '- Added rule\n');

      const agents = lstatSync(path.join(folder, 'AGENTS.md'));
      expect(agents.isFile()).toBe(true);
      expect(agents.isSymbolicLink()).toBe(false);
      expect(agents.ino).toBe(agentsInode);
      expect(read(folder, 'AGENTS.md')).toBe(`${original}- Added rule\n`);
      const claude = lstatSync(path.join(folder, 'CLAUDE.md'));
      if (process.platform === 'win32') {
        expect(read(folder, 'CLAUDE.md')).toBe(`${original}- Added rule\n`);
      } else {
        expect(claude.isSymbolicLink()).toBe(true);
        expect(readlinkSync(path.join(folder, 'CLAUDE.md'))).toBe('AGENTS.md');
      }

      const reopened = await openInstructions();
      await expect(reopened.editor).toHaveValue(`${original}- Added rule\n`);
    },
  );
});

test('leaves a separate CLAUDE.md byte-identical', async () => {
  const claudeText = '# Claude-only rules\n';
  await withInstructionsTab(
    { 'AGENTS.md': '# Shared rules\n', 'CLAUDE.md': claudeText },
    async ({ folder, openInstructions }) => {
      const { dialog, editor } = await openInstructions();
      await expect(
        dialog.getByTestId('chat-project-instructions-notice'),
      ).toContainText('CLAUDE.md stays unchanged');

      await appendAndSave(dialog, editor, '- New shared rule\n');

      expect(read(folder, 'AGENTS.md')).toBe(
        '# Shared rules\n- New shared rule\n',
      );
      expect(lstatSync(path.join(folder, 'CLAUDE.md')).isFile()).toBe(true);
      expect(read(folder, 'CLAUDE.md')).toBe(claudeText);
    },
  );
});

test('keeps the CLAUDE.md convention and pairs a missing AGENTS.md', async () => {
  await withInstructionsTab(
    { 'CLAUDE.md': '# Project rules\n' },
    async ({ folder, openInstructions }) => {
      const { dialog, editor } = await openInstructions();
      await expect(
        dialog.getByRole('heading', { name: 'CLAUDE.md', exact: true }),
      ).toBeVisible();
      await expect(
        dialog.getByTestId('chat-project-instructions-notice'),
      ).toHaveCount(0);

      await appendAndSave(dialog, editor, '- Keep it short\n');

      expect(read(folder, 'CLAUDE.md')).toBe(
        '# Project rules\n- Keep it short\n',
      );
      if (process.platform !== 'win32') {
        expect(lstatSync(path.join(folder, 'AGENTS.md')).isSymbolicLink()).toBe(
          true,
        );
      }
      expect(read(folder, 'AGENTS.md')).toBe(
        '# Project rules\n- Keep it short\n',
      );
    },
  );
});

test('saves and reopens managed-home instructions with the CLAUDE.md convention', async () => {
  await withInstructionsTab(
    { 'CLAUDE.md': '# Managed rules\n' },
    async ({ folder, openInstructions }) => {
      const { dialog, editor } = await openInstructions();
      await expect(
        dialog.getByRole('heading', { name: 'CLAUDE.md', exact: true }),
      ).toBeVisible();
      const before = lstatSync(path.join(folder, 'CLAUDE.md'));
      await appendAndSave(dialog, editor, '- Managed addition\n');
      expect(lstatSync(path.join(folder, 'CLAUDE.md')).ino).toBe(before.ino);
      expect(read(folder, 'CLAUDE.md')).toBe(
        '# Managed rules\n- Managed addition\n',
      );
      expect(read(folder, 'AGENTS.md')).toBe(
        '# Managed rules\n- Managed addition\n',
      );
      if (process.platform !== 'win32') {
        expect(readlinkSync(path.join(folder, 'AGENTS.md'))).toBe('CLAUDE.md');
      }
      const reopened = await openInstructions();
      await expect(reopened.editor).toHaveValue(
        '# Managed rules\n- Managed addition\n',
      );
    },
    { managed: true },
  );
});

test('retains edits on a real revision conflict and reloads only on request', async () => {
  await withInstructionsTab(
    { 'AGENTS.md': '# Original rules\n' },
    async ({ folder, openInstructions }) => {
      const { dialog, editor } = await openInstructions();
      const edit = '# Original rules\n- My edit\n';
      await editor.fill(edit);
      writeFileSync(path.join(folder, 'AGENTS.md'), '# External edit\n');
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(
        dialog.getByTestId('chat-project-instructions-save-issue'),
      ).toContainText('Your edits have not been saved');
      await expect(editor).toHaveValue(edit);
      expect(read(folder, 'AGENTS.md')).toBe('# External edit\n');
      await expect(
        dialog.getByRole('button', { name: 'Save', exact: true }),
      ).toHaveCount(0);

      const loadFailure = dialog.locator(
        '[data-app-error-code="app.unexpected"]',
      );
      await expect(loadFailure).toHaveCount(0);
      rmSync(path.join(folder, 'AGENTS.md'));
      mkdirSync(path.join(folder, 'AGENTS.md'));
      await dialog.getByRole('button', { name: 'Reload', exact: true }).click();
      await expect(loadFailure).toBeVisible();
      await expect(
        loadFailure.getByTestId('app-error-details-reference'),
      ).not.toBeEmpty();
      await expect(
        loadFailure.getByRole('button', { name: 'Restart app' }),
      ).toHaveCount(0);
      await expect(
        dialog.getByTestId('chat-project-instructions-save-issue'),
      ).toBeVisible();
      await expect(editor).toBeDisabled();
      await expect(editor).toHaveValue(edit);
      await dialog.getByRole('tab', { name: 'General', exact: true }).click();
      await dialog.locator('#chat-project-name').fill('Renamed instructions');
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(
        dialog.getByTestId('chat-project-instructions-save-issue'),
      ).toBeVisible();
      await expect(editor).toHaveValue(edit);

      rmSync(path.join(folder, 'AGENTS.md'), { recursive: true });
      writeFileSync(path.join(folder, 'AGENTS.md'), '# External edit\n');
      await dialog.getByRole('button', { name: 'Reload', exact: true }).click();
      await expect(editor).toHaveValue('# External edit\n');
      await expect(
        dialog.getByTestId('chat-project-instructions-save-issue'),
      ).toHaveCount(0);
    },
  );
});

const SOURCE_PROJECT = 'source-instructions';

async function withSourceProject({ committed, source, own }, body) {
  const root = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'canopy-source-instructions-')),
  );
  const userDataDir = path.join(root, 'app');
  const sourceRepo = path.join(root, 'source');
  const origin = path.join(root, 'origin.git');
  const workspaceDir = path.join(userDataDir, 'workspaces', SOURCE_PROJECT);
  const checkout = path.join(workspaceDir, 'worktrees', 'task');
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=E2E',
        '-c',
        'user.email=e2e@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: sourceRepo, stdio: 'pipe' },
    );
  const write = (folder, text) => {
    if (text !== undefined) writeFileSync(path.join(folder, 'AGENTS.md'), text);
  };
  let electronApp;
  try {
    mkdirSync(sourceRepo);
    writeJson(path.join(sourceRepo, 'canopy.json'), { version: 1, repos: [] });
    write(sourceRepo, committed);
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('commit', '-q', '-m', 'initial');
    git('init', '-q', '--bare', '-b', 'main', origin);
    git('remote', 'add', 'origin', origin);
    git('push', '-q', '-u', 'origin', 'main');
    git('remote', 'set-head', 'origin', 'main');
    mkdirSync(path.dirname(checkout), { recursive: true });
    git('worktree', 'add', '-q', '-b', 'task', checkout);
    write(sourceRepo, source);
    write(checkout, own);
    writeJson(path.join(userDataDir, 'workspaces', 'index.json'), {
      version: 1,
      workspaces: [
        {
          id: SOURCE_PROJECT,
          name: 'Team stack',
          type: 'multi-repo',
          color: '#7C9B6D',
          collapsed: false,
          order: 0,
        },
      ],
    });
    writeJson(path.join(workspaceDir, 'workspace.json'), {
      version: 1,
      type: 'multi-repo',
      sourceRepoPath: sourceRepo,
      repos: [],
      alwaysShow: true,
    });
    writeJson(path.join(workspaceDir, 'worktrees.json'), {
      version: 1,
      worktrees: [
        {
          id: 'task',
          branchName: 'task',
          createdAt: '2026-07-01T09:00:00.000Z',
        },
      ],
    });

    ({ electronApp } = await launchCanopy({ userDataDir }));
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    const title = window.locator('#workspace-settings-title');
    const header = window.getByTestId(
      `sidebar-project-header-${SOURCE_PROJECT}`,
    );
    await expect(async () => {
      if (await title.isVisible()) return;
      await header.hover({ timeout: 2_000 });
      await header
        .getByLabel('Settings for Team stack')
        .click({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    await window.getByTestId('project-settings-nav-claude-md').click();
    const editor = window.getByTestId('workspace-instructions-textarea');
    await expect(editor).toBeEditable();
    await expect(editor).toHaveValue(source ?? committed ?? '');
    await body({ window, title, editor, checkout });
  } finally {
    try {
      if (electronApp) await closeCanopy(electronApp, userDataDir);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

async function changeSourceScript(window) {
  await window.getByTestId('project-settings-nav-scripts').click();
  await window
    .getByLabel('Settings source')
    .getByText('Source controlled', { exact: true })
    .click();
  await window.getByLabel('Before setup', { exact: true }).fill('echo ready');
}

async function addToExistingWorktree(window, title) {
  await window.getByTestId('add-to-existing-worktree-trigger').click();
  await window
    .getByTestId('add-to-existing-worktree-menu')
    .getByRole('option')
    .click();
  await expect(title).toBeHidden({ timeout: 30_000 });
}

function scriptsOf(checkout) {
  return JSON.parse(read(checkout, 'canopy.json')).scripts;
}

for (const [what, committed] of [
  ['has other instructions', '# Source rules\n'],
  ['has no instructions', undefined],
]) {
  test(`keeps the instructions of a worktree that gets a new script when the source repository ${what}`, async () => {
    const own = '# Rules of this task\n- Not committed yet\n';
    await withSourceProject(
      { committed, own },
      async ({ window, title, checkout }) => {
        await changeSourceScript(window);
        await addToExistingWorktree(window, title);
        expect(scriptsOf(checkout)).toEqual({ 'before-setup': 'echo ready' });
        expect(read(checkout, 'AGENTS.md')).toBe(own);
        expect(existsSync(path.join(checkout, 'CLAUDE.md'))).toBe(false);
      },
    );
  });
}

test('writes changed project instructions to an existing worktree', async () => {
  await withSourceProject(
    { committed: '# Source rules\n', own: '# Rules of this task\n' },
    async ({ window, title, editor, checkout }) => {
      await editor.fill('# New rules\n');
      await addToExistingWorktree(window, title);
      expect(read(checkout, 'AGENTS.md')).toBe('# New rules\n');
    },
  );
});

test('gives a new worktree the instructions that the source folder shows', async () => {
  const source = '# Source rules\n- Not committed yet\n';
  await withSourceProject(
    { committed: '# Source rules\n', source, own: '# Rules of this task\n' },
    async ({ window, title, checkout }) => {
      await changeSourceScript(window);
      await window
        .getByRole('button', { name: 'Add to new worktree', exact: true })
        .click();
      await expect(title).toBeHidden({ timeout: 60_000 });
      const folder = path.dirname(checkout);
      const added = readdirSync(folder).filter(
        (name) =>
          name !== 'task' && existsSync(path.join(folder, name, '.git')),
      );
      expect(added).toHaveLength(1);
      expect(scriptsOf(path.join(folder, added[0]))).toEqual({
        'before-setup': 'echo ready',
      });
      expect(read(path.join(folder, added[0]), 'AGENTS.md')).toBe(source);
      expect(read(checkout, 'AGENTS.md')).toBe('# Rules of this task\n');
    },
  );
});

for (const scenario of GIT_FAILURE_CASES) {
  test(`creates first Cowork project with ${scenario} and preserves user Git policy`, async () => {
    test.skip(
      process.platform === 'win32',
      'POSIX Git policy fixtures require shell hooks and ssh-keygen',
    );
    const root = mkdtempSync(
      path.join(os.tmpdir(), 'canopy-cowork-git-policy-'),
    );
    const userDataDir = path.join(root, 'app');
    const fixture = createGitFailureFixture(
      path.join(root, 'policy'),
      scenario,
    );
    let electronApp;
    try {
      expect(
        existsSync(path.join(userDataDir, 'workspaces', 'index.json')),
      ).toBe(false);
      ({ electronApp } = await launchCanopy({ userDataDir, env: fixture.env }));
      const window = await electronApp.firstWindow();
      const app = new CanopyAppDriver(window);
      await app.waitForShell({ timeout: 30_000 });
      const beforeCreationTrace = fixture.readTrace();
      expect(fixture.readInvocations()).toEqual([]);

      await window.getByTestId('sidebar-section-code-toggle').hover();
      await window.getByTestId('sidebar-section-code-add').click();
      const createDialog = window.getByTestId('add-workspace-modal');
      await expect(createDialog).toBeVisible();
      await expect(
        createDialog.getByTestId('add-workspace-mode-create'),
      ).toHaveCount(0);
      await expect(
        createDialog.getByTestId('add-workspace-choose-folder'),
      ).toBeVisible();
      await expect(createDialog.getByTestId('add-workspace-type')).toHaveCount(
        0,
      );
      await expect(
        createDialog.getByTestId('add-workspace-name-input'),
      ).toBeFocused();
      const workspaceId = `git-policy-${scenario}`;
      await window.getByTestId('add-workspace-name-input').fill(workspaceId);
      const deadline = Date.now() + 15_000;
      await window.getByTestId('add-workspace-create-submit').click();
      await expect(createDialog).toBeHidden({
        timeout: Math.max(1, deadline - Date.now()),
      });
      await expect(
        window.getByTestId(`sidebar-cowork-project-${workspaceId}-header`),
      ).toBeVisible({ timeout: Math.max(1, deadline - Date.now()) });
      expect(Date.now()).toBeLessThan(deadline);
      const creationTrace = fixture
        .readTrace()
        .slice(beforeCreationTrace.length);
      expect(creationTrace).not.toMatch(/(?:^|\s)commit(?:-tree)?(?:\s|$)/);

      const folder = path.join(userDataDir, 'workspaces', workspaceId, 'home');
      expect(existsSync(path.join(folder, '.git'))).toBe(false);
      expect(read(folder, 'AGENTS.md')).toBe(read(folder, 'CLAUDE.md'));
      const { dialog, editor } = await openProjectInstructions(
        window,
        workspaceId,
      );
      const original = await editor.inputValue();
      expect(original.length).toBeGreaterThan(0);
      await appendAndSave(dialog, editor, '\n- Keep my Git policy.\n');
      expect(read(folder, 'CLAUDE.md')).toBe(
        `${original}\n- Keep my Git policy.\n`,
      );
      expect(fixture.readInvocations()).toEqual([]);
      expect(existsSync(path.join(folder, '.git'))).toBe(false);
      fixture.assertPolicyUnchanged();

      await fixture.runControl(folder);
      fixture.assertPolicyUnchanged();
      const reopened = await openProjectInstructions(window, workspaceId);
      await expect(reopened.editor).toHaveValue(
        `${original}\n- Keep my Git policy.\n`,
      );
      await appendAndSave(
        reopened.dialog,
        reopened.editor,
        '- Still usable.\n',
      );
      expect(read(folder, 'CLAUDE.md')).toContain('- Still usable.');
    } finally {
      try {
        if (electronApp) await closeCanopy(electronApp, userDataDir);
      } finally {
        try {
          fixture.assertPolicyUnchanged();
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    }
  });
}

test('saves the text of a skill whose folder has a hidden file, and that file stays', async () => {
  const userDataDir = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'canopy-skill-text-')),
  );
  const source = process.platform === 'win32' ? 'custom%3Aapp' : 'custom:app';
  const folder = path.join(userDataDir, 'skills', source, 'helper');
  let electronApp;
  try {
    mkdirSync(path.join(folder, 'refs'), { recursive: true });
    writeFileSync(
      path.join(folder, 'SKILL.md'),
      '---\nname: helper\ndescription: Helps.\n---\n\nOne.\n',
    );
    writeFileSync(path.join(folder, 'refs', 'a.md'), 'A.\n');
    writeFileSync(path.join(folder, 'refs', '.env'), 'KEY=1\n');
    ({ electronApp } = await launchCanopy({ userDataDir }));
    const window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await app.openPluginsTab('installed');
    await window.getByTestId('customize-row-skill:custom:app:helper').click();
    await window.getByTestId('skill-read-detail-edit').click();
    const editor = window.getByTestId('skill-editor-page');
    const body = editor
      .getByTestId('skill-editor-body-field')
      .getByRole('textbox');
    await expect(body).toHaveValue(/One\./);
    await expect(editor).toContainText(folder);
    await expect(editor.getByTestId('skill-editor-add-file')).toHaveCount(0);
    await body.fill('Two.\n');
    await editor.getByTestId('skill-editor-save').click();
    await expect(editor).toBeHidden();
    expect(read(folder, 'SKILL.md')).toContain('Two.');
    expect(read(folder, 'refs/a.md')).toBe('A.\n');
    expect(read(folder, 'refs/.env')).toBe('KEY=1\n');
  } finally {
    if (electronApp) await closeCanopy(electronApp, userDataDir);
    else rmSync(userDataDir, { recursive: true, force: true });
  }
});
