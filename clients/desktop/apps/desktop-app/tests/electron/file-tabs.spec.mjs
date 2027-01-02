import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import {
  cleanupDemoWorkspaces,
  seedDemoWorkspaces,
} from './demoWorkspaces.mjs';
import { startExternalOpenCapture } from './fixtures/external-open-capture.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import { chatPanelLocator } from './panelHarness.mjs';
import { seededWorktreeIdentity } from './seededWorktreeIdentity.mjs';
import { seedWorktreeChat } from './seeders/index.mjs';

const PROJECT_ID = 'demo-ts-pnpm-vite';
const WORKTREE_ID = 'demo-main';
const CHAT_ID = 'filename-identity-chat';
const FIXTURE_DIRECTORY = 'identity-fixtures';
const SCOPE = { projectId: PROJECT_ID, worktreeId: WORKTREE_ID };

function isCaseSensitive(directory) {
  const upper = path.join(directory, 'Sensitivity.probe');
  const lower = path.join(directory, 'sensitivity.probe');
  try {
    writeFileSync(upper, 'upper', { flag: 'wx' });
    if (existsSync(lower)) return false;
    writeFileSync(lower, 'lower', { flag: 'wx' });
    return (
      readFileSync(upper, 'utf8') === 'upper' &&
      readFileSync(lower, 'utf8') === 'lower'
    );
  } finally {
    rmSync(upper, { force: true });
    rmSync(lower, { force: true });
  }
}

function seedIdentityFiles(names, casePair) {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-file-identity-'),
  );
  let demoSeed;
  try {
    demoSeed = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    const root = demoSeed.workspaces[0].worktreePath;
    const directory = path.join(root, FIXTURE_DIRECTORY);
    mkdirSync(directory, { recursive: true });
    if (casePair) {
      const sensitive = isCaseSensitive(directory);
      if (process.platform === 'linux') expect(sensitive).toBe(true);
      test.skip(
        !sensitive,
        'The actual fixture filesystem is case-insensitive',
      );
    }
    const files = names.map((name, index) => {
      const relativePath = `${FIXTURE_DIRECTORY}/${name}`;
      const absolutePath = path.join(root, FIXTURE_DIRECTORY, name);
      mkdirSync(path.dirname(absolutePath), { recursive: true });
      const marker = `can3224_exact_file_${index}`;
      writeFileSync(absolutePath, `export const marker = '${marker}';\n`, {
        flag: 'wx',
      });
      return { name, relativePath, absolutePath, marker };
    });
    execFileSync(
      'git',
      [
        'add',
        '--intent-to-add',
        '--',
        ...files.map((file) => file.relativePath),
      ],
      { cwd: root, stdio: 'pipe' },
    );
    if (casePair) {
      const entries = readdirSync(directory);
      expect(entries).toContain('A.ts');
      expect(entries).toContain('a.ts');
    }
    const markdown = files
      .flatMap((file, index) => [
        `[absolute-${index}](${file.absolutePath.split(path.sep).map(encodeURIComponent).join('/')})`,
        `[relative-${index}](./${file.relativePath.split('/').map(encodeURIComponent).join('/')})`,
      ])
      .join('\n\n');
    seedWorktreeChat({
      userDataDir,
      workspaceId: PROJECT_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [
        {
          id: CHAT_ID,
          title: 'Exact filename links',
          blocks: [{ type: 'text', text: markdown }],
        },
        {
          id: 'filename-identity-picker',
          title: 'Open file',
          kind: 'file',
          filePath: '',
        },
      ],
      activeTabId: 'filename-identity-picker',
      lastActiveEditableChatId: CHAT_ID,
    });
    const worktreeData = path.join(
      userDataDir,
      'workspaces',
      PROJECT_ID,
      'worktree-data',
      WORKTREE_ID,
    );
    mkdirSync(worktreeData, { recursive: true });
    writeFileSync(
      path.join(worktreeData, 'panel-layout-mode.json'),
      JSON.stringify({ version: 1, mode: 'advanced' }),
    );
    return { userDataDir, demoSeed, files };
  } catch (error) {
    cleanupDemoWorkspaces(demoSeed);
    rmSync(userDataDir, { recursive: true, force: true });
    throw error;
  }
}

async function selectWorktree(electronApp) {
  const window = await electronApp.firstWindow();
  const app = new CanopyAppDriver(window);
  await app.waitForShell({ timeout: 30_000 });
  await app.openMainPage();
  await app.selectWorktree(WORKTREE_ID);
  await expect(window.getByTestId('panel-grid-root')).toBeVisible();
  return window;
}

async function exactPathRow(window, testId, relativePath, parent = window) {
  const escaped = await window.evaluate(
    (value) => CSS.escape(value),
    relativePath,
  );
  return parent
    .getByTestId(testId)
    .and(window.locator(`[data-path="${escaped}"]`));
}

function visibleViewer(window) {
  return window.getByTestId('file-viewer').filter({ visible: true });
}

async function expectFileContent(window, file, files) {
  const viewer = visibleViewer(window);
  await expect(viewer).toBeVisible();
  await expect(viewer).toContainText(file.marker);
  for (const other of files) {
    if (other !== file) await expect(viewer).not.toContainText(other.marker);
  }
}

async function openTree(window) {
  const tree = window.getByTestId('file-tab-tree').filter({ visible: true });
  const toggle = window
    .getByTestId('file-tab-tree-toggle')
    .filter({ visible: true });
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-pressed')) === 'false') {
    await toggle.click();
  }
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(tree).toBeVisible();
  return tree;
}

async function canonicalFileTabs(window) {
  return window.evaluate(async (scope) => {
    const state = await window.api.chat.loadTabs(scope);
    return state.tabs.filter((tab) => tab.kind === 'file');
  }, SCOPE);
}

async function expectDurableIdentities(window, files) {
  const expected = files.map((file) => file.absolutePath).sort();
  await expect
    .poll(async () => {
      const tabs = await canonicalFileTabs(window);
      return tabs
        .map((tab) => tab.filePath)
        .filter(Boolean)
        .sort();
    })
    .toEqual(expected);
  const tabs = await canonicalFileTabs(window);
  expect(
    new Set(tabs.filter((tab) => tab.filePath).map((tab) => tab.id)).size,
  ).toBe(files.length);
  for (const file of files) {
    expect(tabs.find((tab) => tab.filePath === file.absolutePath)?.title).toBe(
      path.basename(file.absolutePath),
    );
  }
}

async function exerciseFileRoutes(window, files) {
  for (const file of files) {
    await test.step(`tree, selection, reveal and diff: ${file.name}`, async () => {
      const tree = await openTree(window);
      if (!(await tree.getByTestId('files-tree-search-input').isVisible())) {
        await tree.getByTestId('files-tree-search-toggle').click();
      }
      await tree.getByTestId('files-tree-search-input').fill(file.name);
      const row = await exactPathRow(
        window,
        'files-tree-row',
        file.relativePath,
        tree,
      );
      await expect(row).toBeVisible();
      await row.click();
      const openedTree = await openTree(window);
      await expect(
        await exactPathRow(
          window,
          'files-tree-row',
          file.relativePath,
          openedTree,
        ),
      ).toHaveAttribute('data-current-file', 'true');
      await expectFileContent(window, file, files);

      const currentTree = await openTree(window);
      if (
        await currentTree.getByTestId('files-tree-search-close').isVisible()
      ) {
        await currentTree.getByTestId('files-tree-search-close').click();
      }
      const revealed = await exactPathRow(
        window,
        'files-tree-row',
        file.relativePath,
        currentTree,
      );
      const jumpToFile = currentTree.getByTestId('files-tree-jump-to-file');
      await jumpToFile.click();
      await expect(revealed).toBeVisible();
      await currentTree
        .getByRole('button', { name: 'File tree actions', exact: true })
        .click();
      const collapseAll = window.getByTestId('files-tree-collapse-all');
      await expect(collapseAll).toBeEnabled();
      await collapseAll.click();
      await expect(revealed).not.toBeVisible();
      await jumpToFile.click();
      await expect(revealed).toBeVisible();
      await expect(revealed).toHaveAttribute('data-current-file', 'true');
      await expect(revealed).toHaveAttribute('aria-selected', 'false');
      await revealed.click({ modifiers: ['ControlOrMeta'] });
      await expect(revealed).toHaveAttribute('aria-selected', 'true');
      const selectedRows = currentTree
        .getByTestId('files-tree-row')
        .and(window.locator('[aria-selected="true"]'));
      await expect(selectedRows).toHaveCount(1);
      await expect(selectedRows).toHaveAttribute(
        'data-path',
        file.relativePath,
      );
      const diffToggle = window
        .getByTestId('file-viewer-view-diff')
        .filter({ visible: true });
      await expect(diffToggle).toHaveAttribute('aria-pressed', 'false');
      await diffToggle.click();
      await expect(diffToggle).toHaveAttribute('aria-pressed', 'true');
      const diff = window
        .getByTestId('file-panel-diff')
        .filter({ visible: true });
      await expect(diff).toContainText(file.marker);
      for (const other of files) {
        if (other !== file) await expect(diff).not.toContainText(other.marker);
      }
      await diffToggle.click();
      await expect(diffToggle).toHaveAttribute('aria-pressed', 'false');
      await expectFileContent(window, file, files);
    });
  }

  for (const [index, file] of files.entries()) {
    await test.step(`real transcript links and file search: ${file.name}`, async () => {
      for (const kind of ['absolute', 'relative']) {
        await window.getByTestId(`panel-tab-panel-chat-${CHAT_ID}`).click();
        const link = window.getByTestId('chat-local-file-link').and(
          window.getByRole('button', {
            name: `${kind}-${index}`,
            exact: true,
          }),
        );
        await expect(link).toBeVisible();
        await link.click();
        await expectFileContent(window, file, files);
        await window.getByTestId(`panel-tab-panel-chat-${CHAT_ID}`).click();
        await expect(link).toBeEnabled();
        await expect(
          chatPanelLocator(window, CHAT_ID)
            .getByRole('status')
            .filter({ hasText: "Couldn't open file" }),
        ).toHaveCount(0);
      }
      await window.keyboard.press('ControlOrMeta+p');
      await window.getByTestId('file-search-palette-input').fill(file.name);
      const result = await exactPathRow(
        window,
        'file-search-palette-result',
        file.relativePath,
      );
      await expect(result).toBeVisible();
      await result.click();
      await expect(
        window.getByTestId('file-search-palette-input'),
      ).not.toBeVisible();
      await expectFileContent(window, file, files);
    });
  }
  await expectDurableIdentities(window, files);
}

async function runIdentityFlow(names, casePair) {
  const { userDataDir, demoSeed, files } = seedIdentityFiles(names, casePair);
  let electronApp;
  try {
    ({ electronApp } = await launchCanopy({ userDataDir }));
    let window = await selectWorktree(electronApp);
    await exerciseFileRoutes(window, files);
    await closeCanopy(electronApp, userDataDir, { keepUserData: true });
    electronApp = undefined;

    ({ electronApp } = await launchCanopy({ userDataDir }));
    window = await selectWorktree(electronApp);
    await expectDurableIdentities(window, files);
    const tabs = await canonicalFileTabs(window);
    for (const file of files) {
      const tab = tabs.find(
        (candidate) => candidate.filePath === file.absolutePath,
      );
      await window.getByTestId(`panel-tab-panel-file-${tab.id}`).click();
      await expectFileContent(window, file, files);
    }
  } finally {
    if (electronApp) await closeCanopy(electronApp, userDataDir);
    else rmSync(userDataDir, { recursive: true, force: true });
    cleanupDemoWorkspaces(demoSeed);
  }
}

const CHAT_A = 'side-view-chat-a';
const CHAT_B = 'side-view-chat-b';
const SIDE_DOCS = [
  { relativePath: 'docs/doc-one.md', marker: 'side_view_doc_one_marker' },
  { relativePath: 'docs/doc-two.md', marker: 'side_view_doc_two_marker' },
];

function seedWorktreeDocs() {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-file-side-view-'),
  );
  let demoSeed;
  try {
    demoSeed = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    const root = demoSeed.workspaces[0].worktreePath;
    for (const doc of SIDE_DOCS) {
      mkdirSync(path.join(root, path.dirname(doc.relativePath)), {
        recursive: true,
      });
      writeFileSync(
        path.join(root, doc.relativePath),
        `# ${doc.marker}\n`,
        'utf8',
      );
    }
    const git = (args, cwd = root) =>
      execFileSync('git', args, { cwd, stdio: 'pipe' }).toString().trim();
    git(['add', '--', ...SIDE_DOCS.map((doc) => doc.relativePath)]);
    git([
      '-c',
      'user.name=Canopy E2E',
      '-c',
      'user.email=e2e@example.test',
      'commit',
      '-q',
      '-m',
      'docs',
    ]);
    const commonDir = path.resolve(
      root,
      git(['rev-parse', '--git-common-dir']),
    );
    git(
      ['merge', '-q', '--ff-only', git(['rev-parse', 'HEAD'])],
      path.dirname(commonDir),
    );
    const linkTo = (doc) =>
      `[${path.basename(doc.relativePath)}](./${doc.relativePath})`;
    seedWorktreeChat({
      userDataDir,
      workspaceId: PROJECT_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [
        {
          id: CHAT_A,
          title: 'Chat A',
          blocks: [{ type: 'text', text: linkTo(SIDE_DOCS[0]) }],
        },
        {
          id: CHAT_B,
          title: 'Chat B',
          blocks: [{ type: 'text', text: linkTo(SIDE_DOCS[1]) }],
        },
      ],
      activeTabId: CHAT_A,
    });
    const worktreeData = path.join(
      userDataDir,
      'workspaces',
      PROJECT_ID,
      'worktree-data',
      WORKTREE_ID,
    );
    mkdirSync(worktreeData, { recursive: true });
    writeFileSync(
      path.join(worktreeData, 'panel-layout-mode.json'),
      JSON.stringify({ version: 1, mode: 'advanced' }),
    );
    return {
      userDataDir,
      demoSeed,
      layoutPath: path.join(worktreeData, 'panel-layout.json'),
    };
  } catch (error) {
    cleanupDemoWorkspaces(demoSeed);
    rmSync(userDataDir, { recursive: true, force: true });
    throw error;
  }
}

function serializedLeaves(node) {
  if (!node) return [];
  if (node.type === 'leaf') return [node];
  return node.children.flatMap((child) => serializedLeaves(child));
}

async function liveGroups(window) {
  const layout = await window.evaluate(() =>
    window.__canopyPanelTestApi.getSerializedLayout(),
  );
  return serializedLeaves(layout.root).map((leaf) => ({
    groupId: leaf.groupId,
    activePanelId: leaf.activePanelId,
    collapsed: leaf.collapsed,
    panels: leaf.panels,
  }));
}

async function selectChat(window, chatTabId) {
  await window.getByTestId(`panel-tab-panel-chat-${chatTabId}`).click();
  await expect
    .poll(async () => {
      const chat = (await liveGroups(window)).find(
        (group) => group.groupId === 'group-chat',
      );
      return chat?.activePanelId;
    })
    .toBe(`panel-chat-${chatTabId}`);
}

async function openLinkedDoc(window, chatTabId, doc) {
  const link = chatPanelLocator(window, chatTabId).getByTestId(
    'chat-local-file-link',
  );
  await expect(link).toBeVisible();
  await link.click();
  let panelId = null;
  await expect
    .poll(async () => {
      for (const group of await liveGroups(window)) {
        const panel = group.panels.find((candidate) =>
          candidate.instance?.filePath?.endsWith(doc.relativePath),
        );
        if (panel) panelId = panel.panelId;
      }
      return panelId;
    })
    .not.toBeNull();
  return panelId;
}

const EXTERNAL_CHAT_ID = 'external-deliverables-chat';
const OBSIDIAN_LINK = 'obsidian://open?vault=Work&file=Q4%20plan';

function seedExternalDeliverables() {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-external-link-'),
  );
  const outsideRoot = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'canopy-outside-deliverables-')),
  );
  let demoSeed;
  try {
    demoSeed = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    const root = demoSeed.workspaces[0].worktreePath;
    const inside = {
      relativePath: 'inside-docs/inside-note.md',
      marker: 'can10318_inside_note',
    };
    mkdirSync(path.join(root, 'inside-docs'), { recursive: true });
    writeFileSync(
      path.join(root, inside.relativePath),
      `# ${inside.marker}\n`,
      'utf8',
    );
    const outsideFile = path.join(outsideRoot, 'My Notes', 'Q4 plan.md');
    mkdirSync(path.dirname(outsideFile), { recursive: true });
    writeFileSync(outsideFile, '# Q4 plan\n', 'utf8');
    const script = path.join(outsideRoot, 'run.command');
    writeFileSync(script, '#!/bin/sh\necho can10318\n', {
      encoding: 'utf8',
      mode: 0o755,
    });
    const scriptAlias =
      process.platform === 'win32'
        ? null
        : path.join(outsideRoot, 'Totally a note.md');
    if (scriptAlias !== null) symlinkSync(script, scriptAlias);
    const chart = path.join(outsideRoot, 'chart.png');
    writeFileSync(
      chart,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
        'base64',
      ),
    );
    const encoded = (absolute) =>
      absolute.split(path.sep).map(encodeURIComponent).join('/');
    const markdown = [
      `[inside](./${inside.relativePath})`,
      `[outside-encoded](${encoded(outsideFile)})`,
      `[outside-spaced](<${outsideFile.split(path.sep).join('/')}>)`,
      `[outside-file-url](${pathToFileURL(outsideFile).href})`,
      `[outside-missing](${encoded(path.join(outsideRoot, 'gone.md'))})`,
      `[outside-script](${encoded(script)})`,
      ...(scriptAlias === null
        ? []
        : [`[outside-script-alias](${encoded(scriptAlias)})`]),
      `[obsidian-note](${OBSIDIAN_LINK})`,
      '[unsupported-action](obsidian://adv-uri?commandid=editor%3Adelete)',
      `![outside-image](${pathToFileURL(chart).href})`,
    ].join('\n\n');
    seedWorktreeChat({
      userDataDir,
      workspaceId: PROJECT_ID,
      worktreeId: WORKTREE_ID,
      providerType: 'claude',
      tabs: [
        {
          id: EXTERNAL_CHAT_ID,
          title: 'External deliverables',
          blocks: [{ type: 'text', text: markdown }],
        },
      ],
      activeTabId: EXTERNAL_CHAT_ID,
    });
    return {
      userDataDir,
      demoSeed,
      outsideRoot,
      inside,
      hasScriptAlias: scriptAlias !== null,
      outsideUrl: pathToFileURL(outsideFile).href,
    };
  } catch (error) {
    cleanupDemoWorkspaces(demoSeed);
    rmSync(userDataDir, { recursive: true, force: true });
    rmSync(outsideRoot, { recursive: true, force: true });
    throw error;
  }
}

const OLD_WORDS = 'Which order is first?';
const NEW_WORDS = 'Which order is the last one?';

async function sentToChat(electronApp) {
  await electronApp.evaluate(({ ipcMain }) => {
    const channel = 'chat:send-message';
    globalThis.__sentFileComments = [];
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (_event, request) => {
      globalThis.__sentFileComments.push(request.text);
    });
  });
  return () =>
    electronApp.evaluate(
      (_electron, words) =>
        globalThis.__sentFileComments.map((text) =>
          words.filter((each) => text.includes(each)),
        ),
      [OLD_WORDS, NEW_WORDS],
    );
}

async function saveUnsentComment(window, file) {
  await window.evaluate(
    async ({ request, body }) => {
      const { fileAnnotations } = window.api;
      const document = await fileAnnotations.get(request);
      const createdAt = '2026-12-26T09:00:00.000Z';
      await fileAnnotations.save({
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        document: {
          ...document,
          commentThreads: [
            {
              id: 'unsent-thread',
              status: 'open',
              createdAt,
              anchor: {
                source: 'code',
                side: 'new',
                quote: '',
                unanchored: true,
              },
              anchorState: 'matched',
              comments: [
                {
                  id: 'unsent-comment',
                  author: 'user',
                  body,
                  createdAt,
                  staged: true,
                },
              ],
            },
          ],
        },
        baseCommentThreadIds: document.commentThreads.map(({ id }) => id),
        expectedRevision: document.revision,
      });
    },
    { request: file, body: OLD_WORDS },
  );
}

test.describe('file tabs', () => {
  test.setTimeout(180_000);

  test('a submit of file comments sends nothing while an edit is open, and then the new text', async () => {
    const { userDataDir, demoSeed, files } = seedIdentityFiles(
      ['orders.ts'],
      false,
    );
    let electronApp;
    try {
      ({ electronApp } = await launchCanopy({ userDataDir }));
      const window = await selectWorktree(electronApp);
      await window.getByTestId(`panel-tab-panel-chat-${CHAT_ID}`).click();
      await window
        .getByTestId('chat-local-file-link')
        .and(window.getByRole('button', { name: 'absolute-0', exact: true }))
        .click();
      await expectFileContent(window, files[0], files);
      const file = {
        projectId: PROJECT_ID,
        worktreeId: seededWorktreeIdentity(userDataDir, PROJECT_ID, WORKTREE_ID)
          .id,
        filePath: files[0].absolutePath,
      };
      await saveUnsentComment(window, file);
      const sentWords = await sentToChat(electronApp);
      const savedWords = () =>
        window.evaluate(
          async (request) =>
            (await window.api.fileAnnotations.get(request)).commentThreads[0]
              ?.comments[0]?.body,
          file,
        );
      const card = window.getByTestId('file-comment-thread-unsent-thread');
      const editBox = card.getByRole('textbox', { name: 'Comment' });
      const submit = window.getByTestId('file-comments-submit');
      const reason = window.getByText('Save or cancel your edit first.');
      await expect(card).toContainText(OLD_WORDS);
      await card.getByTestId('review-comment-edit-draft').click();
      await editBox.fill(NEW_WORDS);

      await submit.click({ force: true });
      await expect
        .poll(async () => (await sentWords()).length + (await reason.count()))
        .toBeGreaterThan(0);
      expect(await sentWords()).toEqual([]);
      await expect(editBox).toHaveValue(NEW_WORDS);

      await card.getByRole('button', { name: 'Save', exact: true }).click();
      await expect.poll(savedWords).toBe(NEW_WORDS);
      await expect(reason).toHaveCount(0);
      await submit.click();
      await expect.poll(sentWords).toEqual([[NEW_WORDS]]);
    } finally {
      if (electronApp) await closeCanopy(electronApp, userDataDir);
      else rmSync(userDataDir, { recursive: true, force: true });
      cleanupDemoWorkspaces(demoSeed);
    }
  });

  test('a worktree keeps its selected file and manual collapse across chat switches and restores legacy tabs', async () => {
    const { userDataDir, demoSeed, layoutPath } = seedWorktreeDocs();
    let electronApp;
    try {
      ({ electronApp } = await launchCanopy({ userDataDir }));
      const window = await selectWorktree(electronApp);
      await expect
        .poll(() => window.evaluate(() => Boolean(window.__canopyPanelTestApi)))
        .toBe(true);
      const sideGroup = async (groupId) =>
        (await liveGroups(window)).find((group) => group.groupId === groupId);
      const shownFileTabs = (groupId) =>
        window
          .getByTestId(`panel-group-${groupId}`)
          .locator('[data-testid^="panel-tab-panel-file-"]')
          .filter({ visible: true });

      await selectChat(window, CHAT_A);
      const docOne = await openLinkedDoc(window, CHAT_A, SIDE_DOCS[0]);
      const groupId = (await liveGroups(window)).find((group) =>
        group.panels.some((panel) => panel.panelId === docOne),
      ).groupId;
      expect(groupId).not.toBe('group-chat');
      await expect
        .poll(async () => (await sideGroup(groupId)).collapsed)
        .toBe(null);
      await expectFileContent(window, SIDE_DOCS[0], SIDE_DOCS);

      await selectChat(window, CHAT_B);
      await expect(window.getByTestId(`panel-tab-${docOne}`)).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expectFileContent(window, SIDE_DOCS[0], SIDE_DOCS);
      const docTwo = await openLinkedDoc(window, CHAT_B, SIDE_DOCS[1]);
      await selectChat(window, CHAT_A);
      await expect(shownFileTabs(groupId)).toHaveCount(2);
      await expect(window.getByTestId(`panel-tab-${docTwo}`)).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expectFileContent(window, SIDE_DOCS[1], SIDE_DOCS);

      const side = window.getByTestId('workspace-layout-side-panel-toggle');
      await expect(side).toHaveAttribute('aria-pressed', 'true');
      await side.click();
      await expect
        .poll(async () => (await sideGroup(groupId)).collapsed)
        .not.toBeNull();
      await selectChat(window, CHAT_B);
      await expect(side).toHaveAttribute('aria-pressed', 'false');
      await expect(shownFileTabs(groupId)).toHaveCount(0);
      await side.click();
      await expectFileContent(window, SIDE_DOCS[1], SIDE_DOCS);
      await window.getByTestId(`panel-tab-close-${docTwo}`).click();
      await expect(shownFileTabs(groupId)).toHaveCount(1);
      await expectFileContent(window, SIDE_DOCS[0], SIDE_DOCS);
      await expect(
        window.getByTestId(`panel-tab-panel-chat-${CHAT_B}`),
      ).toHaveAttribute('aria-selected', 'true');

      await closeCanopy(electronApp, userDataDir, { keepUserData: true });
      electronApp = undefined;
      const saved = JSON.parse(readFileSync(layoutPath, 'utf8'));
      const file = serializedLeaves(saved.grid.root)
        .flatMap((leaf) => leaf.panels)
        .find((panel) => panel.panelId === docOne);
      expect(file).toBeDefined();
      expect(file.chatScope).toBeUndefined();
      file.chatScope = CHAT_A;
      writeFileSync(layoutPath, JSON.stringify(saved));
      ({ electronApp } = await launchCanopy({ userDataDir }));
      const restored = await selectWorktree(electronApp);
      await selectChat(restored, CHAT_B);
      await expect(restored.getByTestId(`panel-tab-${docOne}`)).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await expectFileContent(restored, SIDE_DOCS[0], SIDE_DOCS);
    } finally {
      if (electronApp) await closeCanopy(electronApp, userDataDir);
      else rmSync(userDataDir, { recursive: true, force: true });
      cleanupDemoWorkspaces(demoSeed);
    }
  });

  test("a chat link outside the chat's folder opens in the default app only when the person asks, and supported app links reach their app (CAN-10318)", async () => {
    test.setTimeout(90_000);
    const seeded = seedExternalDeliverables();
    const capture = await startExternalOpenCapture();
    let electronApp;
    try {
      ({ electronApp } = await launchCanopy({
        userDataDir: seeded.userDataDir,
        env: capture.env,
      }));
      const window = await selectWorktree(electronApp);
      await window
        .getByTestId(`panel-tab-panel-chat-${EXTERNAL_CHAT_ID}`)
        .click();
      const chat = chatPanelLocator(window, EXTERNAL_CHAT_ID);
      const fileLink = (name) =>
        chat
          .getByTestId('chat-local-file-link')
          .and(window.getByRole('button', { name, exact: true }));
      const linkGroup = (name) =>
        chat.getByTestId('file-link-group').filter({
          has: window.getByRole('button', { name, exact: true }),
        });
      const failureOf = (name) =>
        linkGroup(name).getByTestId('file-link-status');
      const openInDefaultApp = (name) =>
        linkGroup(name).getByRole('button', {
          name: 'Open in default app',
          exact: true,
        });
      await expect(fileLink('inside')).toBeVisible();

      await expect(chat.locator('img[src^="file:" i]')).toHaveCount(0);
      await expect(
        window.locator('link[rel="preload"][href^="file:" i]'),
      ).toHaveCount(0);
      await window.waitForTimeout(500);
      expect(capture.opened).toEqual([]);

      await fileLink('inside').click();
      await expectFileContent(window, seeded.inside, [seeded.inside]);
      await window
        .getByTestId(`panel-tab-panel-chat-${EXTERNAL_CHAT_ID}`)
        .click();
      expect(capture.opened).toEqual([]);

      for (const name of [
        'outside-encoded',
        'outside-spaced',
        'outside-file-url',
      ]) {
        await fileLink(name).click();
        await expect(failureOf(name)).toHaveAttribute(
          'data-file-link-failure',
          'outside',
        );
        expect(capture.opened).toEqual([]);
        await openInDefaultApp(name).click();
        await expect.poll(() => capture.opened.length).toBe(1);
        expect(capture.opened).toEqual([seeded.outsideUrl]);
        capture.opened.length = 0;
      }

      for (const [name, failure] of [
        ['outside-missing', 'missing'],
        ['outside-script', 'not-allowed'],
        ...(seeded.hasScriptAlias
          ? [['outside-script-alias', 'not-allowed']]
          : []),
      ]) {
        await fileLink(name).click();
        await expect(failureOf(name)).toHaveAttribute(
          'data-file-link-failure',
          failure,
        );
        await expect(openInDefaultApp(name)).toHaveCount(0);
      }
      expect(capture.opened).toEqual([]);

      const handler = await electronApp.evaluate(
        ({ app }, url) => app.getApplicationNameForProtocol(url),
        OBSIDIAN_LINK,
      );
      const appLink = chat.getByTestId('chat-app-link');
      await expect(appLink).toHaveCount(1);
      await appLink.click();
      if (handler === '') {
        await expect(
          chat
            .getByTestId('file-link-group')
            .filter({ has: window.getByTestId('chat-app-link') })
            .getByTestId('file-link-status'),
        ).toHaveAttribute('data-file-link-failure', 'no-handler');
        expect(capture.opened).toEqual([]);
      } else {
        await expect.poll(() => capture.opened).toEqual([OBSIDIAN_LINK]);
      }
      await expect(chat.getByText('unsupported-action')).toBeVisible();
      await expect(
        chat.getByRole('link', { name: 'unsupported-action' }),
      ).toHaveCount(0);
      await expect(
        chat.getByRole('button', { name: 'unsupported-action' }),
      ).toHaveCount(0);
    } finally {
      if (electronApp) await closeCanopy(electronApp, seeded.userDataDir);
      else rmSync(seeded.userDataDir, { recursive: true, force: true });
      cleanupDemoWorkspaces(seeded.demoSeed);
      rmSync(seeded.outsideRoot, { recursive: true, force: true });
      await capture.close();
    }
  });

  test('preserves case-sensitive file identity across tree, reveal, diff, links, search and restart', async () => {
    await runIdentityFlow(['A.ts', 'a.ts'], true);
  });

  test('preserves POSIX filename identity across tree, reveal, diff, links, search and restart', async () => {
    test.skip(
      process.platform === 'win32',
      'Literal backslash/colon names require a POSIX filesystem',
    );
    await runIdentityFlow(
      [
        "space's name.ts",
        '資料-雪.ts',
        'literal\\name.ts',
        'literal/name.ts',
        'report:12.ts',
      ],
      false,
    );
  });
});
