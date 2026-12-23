// CAN-3224: real filesystem names must retain their identity through the
// user's file-opening routes and durable tabs. No fs/platform mocks, no
// checked-in case-pair fixture, and no live provider or network dependencies.
// Run after the coordinated E2E build:
// pnpm run test:electron:built file-tabs.spec.mjs --reporter=line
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
import { seedWorktreeChat } from './seeders/index.mjs';

const PROJECT_ID = 'demo-ts-pnpm-vite';
const WORKTREE_ID = 'demo-main';
const CHAT_ID = 'filename-identity-chat';
const FIXTURE_DIRECTORY = 'identity-fixtures';
const SCOPE = { projectId: PROJECT_ID, worktreeId: WORKTREE_ID };

/** Probe the very directory that will contain A.ts/a.ts, not the host label. */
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
      // The curated Ubuntu lane must exercise this, never silently skip it.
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
    // Git sees real files; intent-to-add exposes additions to the actual diff
    // reader without making fixture commits or replacing any backend methods.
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
        // Agent prose supports absolute workspace paths. Keep the initial
        // slash and encode segments; do not broaden the renderer's URL-scheme
        // policy to make file: links actionable in this filename golden.
        `[absolute-${index}](${file.absolutePath.split(path.sep).map(encodeURIComponent).join('/')})`,
        // Encode EACH segment: %5C denotes a literal POSIX backslash, not a
        // separator. The slash-neighbor fixture below detects accidental aliases.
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

/** Escape for the selector only; never normalize, fold or rewrite the path. */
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
  // The empty picker defaults to an OPEN tree. Before its panel has mounted,
  // isVisible() returns false immediately; clicking the eventually-mounted
  // toggle then closes that default tree. Wait for the controlling button and
  // read its rendered state, rather than treating "not mounted" as "closed".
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
  // Distinct case neighbors must retain distinct durable tab ids, not merely
  // two labels referring to the same persisted identity.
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
      // Remove the filter and collapse the tree, so jump-to-file must really
      // expand/reveal the current exact file rather than reuse a visible row.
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
      // Embedded trees put Collapse all in a portalled overflow menu, not
      // inline inside the tree. Reveal first also guarantees an expanded
      // ancestor, so this action is enabled rather than already collapsed.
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
      // Embedded trees deliberately clear ordinary selection after opening
      // a file (noteFileOpened). Use the real modifier-selection gesture to
      // select this exact row without triggering that open/reset path.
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
      // FileViewer keeps its raw body (and raw header) hidden while diff
      // renders a separate alternate header outside data-testid=file-viewer.
      // Select the visible control itself in BOTH modes, not the raw body.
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
        // Desktop ChatMarkdownLink exposes disabled=opening, not the shared
        // TranscriptFileLinks state attribute. Return to the source chat so
        // even an already-open target must complete without a resolver error.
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

    // A new process, not only a store read or renderer reload: history and
    // all opened tabs must survive the durable serialization boundary.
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

/**
 * Two chats, each linking one committed doc. The docs are committed on the
 * base branch too, so they are not changes that would open the Activity rail.
 */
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

/** Each group's tabs, active tab and fold, from the live layout store. */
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

/** Opens a chat's linked doc and returns its file panel id. */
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

/**
 * A chat whose reply links a file inside its folder and deliverables outside
 * it (CAN-10318): a note with spaces in its folder and name, a missing file
 * and a script, plus app links. The outside files live in their own
 * temporary folder, never under the worktree or the app's data.
 */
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
    // A note-shaped name that is really the script: the real file decides.
    // Windows needs extra rights for symlinks, so it runs without this one.
    const scriptAlias =
      process.platform === 'win32'
        ? null
        : path.join(outsideRoot, 'Totally a note.md');
    if (scriptAlias !== null) symlinkSync(script, scriptAlias);
    const chart = path.join(outsideRoot, 'chart.png');
    // A 1x1 transparent PNG, so a load that shouldn't happen would succeed.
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
      // An image the reply names by file: URL never loads on its own, even
      // a real one.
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

test.describe('file tabs', () => {
  // Each case drives several opening routes and a complete process relaunch.
  test.setTimeout(180_000);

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

      // A opens doc 1 in a separate group.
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
      // A link and what it says beside it, once it has said something.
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

      // Rendering agent output loads no file: image and launches nothing.
      await expect(chat.locator('img[src^="file:" i]')).toHaveCount(0);
      await expect(
        window.locator('link[rel="preload"][href^="file:" i]'),
      ).toHaveCount(0);
      // Every launch below goes through main's chat-link:open-in-default-app
      // handler, which the E2E build points at the external-open capture
      // instead of the OS.
      await window.waitForTimeout(500);
      expect(capture.opened).toEqual([]);

      // Inside the chat's folder: the in-app viewer, as before.
      await fileLink('inside').click();
      await expectFileContent(window, seeded.inside, [seeded.inside]);
      await window
        .getByTestId(`panel-tab-panel-chat-${EXTERNAL_CHAT_ID}`)
        .click();
      expect(capture.opened).toEqual([]);

      // Outside it, spelled encoded, with spaces in brackets, or as a file
      // URL: the link says where the file is, and only the person's second
      // click hands that exact file to its default app.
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

      // A file that isn't there, and a script, say so and offer nothing to
      // open; neither reaches the OS.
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

      // A supported app link opens its app on a click, or says no app on
      // this computer opens it; an unsupported action stays plain text.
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
    // Windows cannot create these POSIX names. Do not reinterpret them as
    // Windows paths or mock the platform; Linux/macOS create the real entries.
    test.skip(
      process.platform === 'win32',
      'Literal backslash/colon names require a POSIX filesystem',
    );
    await runIdentityFlow(
      [
        "space's name.ts",
        // Stable under NFC/NFD so HFSX's mandatory decomposition does not
        // change the spelling; Linux still exercises real Unicode names.
        '資料-雪.ts',
        'literal\\name.ts',
        'literal/name.ts',
        'report:12.ts',
      ],
      false,
    );
  });
});
