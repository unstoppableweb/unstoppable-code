import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { closeCanopy, launchCanopy, launchCanopyApp } from './launchCanopy.mjs';
import { collectLeaves, getLayout } from './panelHarness.mjs';
import { seedStoredPipeline } from './seeders/seedStoredPipeline.mjs';
import { seedWorktreeChat } from './seeders/seedWorktreeChat.mjs';

const ROW_HEIGHT = 40;

const LIST_PAGE = `<!doctype html>
<html><head><title>Hidden tab list</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; font: 14px sans-serif; }
  #list { height: 100vh; overflow-y: auto; position: relative; }
  #spacer { position: relative; }
  .row { position: absolute; left: 0; right: 0; height: ${ROW_HEIGHT}px; box-sizing: border-box; border-bottom: 1px solid #ccc; }
  #sentinel { height: 1px; }
  #status { position: fixed; right: 0; bottom: 0; background: #fff; }
</style></head>
<body>
<div id="list"><div id="spacer"></div><div id="sentinel"></div></div>
<output id="status"></output>
<script>
  const list = document.getElementById('list');
  const spacer = document.getElementById('spacer');
  const status = document.getElementById('status');
  let loaded = 0;
  function draw() {
    spacer.style.height = loaded * ${ROW_HEIGHT} + 'px';
    spacer.replaceChildren();
    const top = list.scrollTop;
    const bottom = top + list.clientHeight;
    for (let index = Math.floor(top / ${ROW_HEIGHT}); index < loaded && index * ${ROW_HEIGHT} < bottom; index += 1) {
      const row = document.createElement('div');
      row.className = 'row';
      row.style.top = index * ${ROW_HEIGHT} + 'px';
      row.textContent = 'Result ' + index;
      spacer.appendChild(row);
    }
    status.textContent = JSON.stringify({
      innerWidth, innerHeight, height: list.clientHeight, top,
      drawn: spacer.children.length, loaded,
    });
  }
  new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    loaded += 30;
    draw();
  }, { root: list }).observe(document.getElementById('sentinel'));
  list.addEventListener('scroll', draw);
  new ResizeObserver(draw).observe(list);
  draw();
</script></body></html>`;

const UPLOAD_SCRIPT = `
  const status = document.getElementById('status');
  function watch(input) {
    input.addEventListener('change', () => {
      status.textContent = JSON.stringify({
        gen: input.dataset.gen,
        files: Array.from(input.files).map((file) => file.name),
      });
    });
  }
  watch(document.getElementById('pick'));`;

function uploadPage(title, after) {
  return `<!doctype html>
<html><head><title>${title}</title></head>
<body>
<div id="slot"><input type="file" id="pick" data-gen="1"></div>
<output id="status">ready</output>
<script>${UPLOAD_SCRIPT}
  setTimeout(() => {${after}}, 2000);
</script></body></html>`;
}

const REDRAW_PAGE = uploadPage(
  'Redraws its input',
  `
    const next = document.createElement('input');
    next.type = 'file';
    next.id = 'pick';
    next.dataset.gen = '2';
    watch(next);
    document.getElementById('pick').replaceWith(next);
    status.textContent = 'redrawn';`,
);
const GONE_PAGE = uploadPage(
  'Loses its input',
  `
    document.getElementById('pick').remove();
    status.textContent = 'gone';`,
);

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('The page server did not bind a TCP port.');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startPageServer() {
  const otherRequests = [];
  const serve = (pages, requests) => (request, response) => {
    const { pathname } = new URL(request.url ?? '/', 'http://x');
    requests?.push(pathname);
    if (pathname === '/redirect') {
      response.writeHead(302, { Location: `${other.origin}/elsewhere` }).end();
      return;
    }
    const page = pages[pathname];
    if (page === undefined) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end(page);
  };
  const other = await listen(
    serve(
      {
        '/elsewhere': `<!doctype html>
<html><head><title>Another site</title></head>
<body>
<div id="slot"><input type="file" id="pick" data-gen="other"></div>
<output id="status">elsewhere</output>
<script>${UPLOAD_SCRIPT}</script></body></html>`,
      },
      otherRequests,
    ),
  );
  const main = await listen(
    serve({
      '/results': LIST_PAGE,
      '/redraw': REDRAW_PAGE,
      '/gone': GONE_PAGE,
      '/reframe': uploadPage(
        "Redraws its input into another site's frame",
        `
    const frame = document.createElement('iframe');
    frame.src = '${other.origin}/elsewhere';
    document.getElementById('pick').replaceWith(frame);`,
      ),
      '/leave': uploadPage(
        'Leaves for another site',
        `location.href = '${other.origin}/elsewhere';`,
      ),
      '/links': `<!doctype html>
<html><head><title>Links</title></head>
<body>
<a id="near" href="/arrived">This site</a>
<a id="away" href="${other.origin}/elsewhere">Another site</a>
</body></html>`,
      '/arrived': `<!doctype html>
<html><head><title>Arrived</title></head>
<body><output id="status">arrived</output></body></html>`,
    }),
  );
  return {
    url: `${main.origin}/results`,
    origin: main.origin,
    otherOrigin: other.origin,
    otherRequests,
    close: () => Promise.all([main.close(), other.close()]),
  };
}

function browserStepWorkflow(name, site, actions) {
  return `name: ${name}
on: dispatch
jobs:
  work:
    steps:
      - id: browse
        uses: builtin/browser-actions
        with:
          sites: ${site}
          actions: '${JSON.stringify(actions)}'
`;
}

const STATUS_SHOWN = { type: 'browser.wait_for', locator: '#status' };

function siteLimitWorkflows(origin) {
  const open = (pathname) => ({
    type: 'browser.open',
    url: `${origin}${pathname}`,
  });
  const click = (locator) => ({ type: 'browser.click', locator });
  return {
    stays: [open('/links'), click('#near'), STATUS_SHOWN],
    link: [open('/links'), click('#away'), STATUS_SHOWN],
    redirect: [open('/redirect'), STATUS_SHOWN],
  };
}

function rowsThatFit(height, top = 0) {
  return Math.ceil((top + height) / ROW_HEIGHT) - Math.floor(top / ROW_HEIGHT);
}

function pngSize(dataUrl) {
  const bytes = Buffer.from(dataUrl.split(',')[1], 'base64');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function worktreeRow(window, projectId) {
  return window.locator(
    `[data-sidebar-workspace-id="${projectId}"] [data-testid="worktree-row"]`,
  );
}

async function selectProjectWorktree(window, projectId) {
  const row = worktreeRow(window, projectId).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.evaluate((element) => {
    if (!(element instanceof HTMLElement)) throw new Error('Expected a row');
    element.click();
  });
  await expect(
    window.locator(
      `[data-sidebar-workspace-id="${projectId}"] [data-sidebar-selected-item] [data-testid="worktree-row"]`,
    ),
  ).toHaveCount(1);
}

test.describe('agent browser in an unattended Bot run', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(240_000);

  let outer;
  let userDataDir;
  let electronApp;
  let window;
  let page;
  let agentProject;
  let otherProject;
  let agentFolder;
  const destination = { chatId: 'hidden-tab-chat' };
  const dispatch = (action) =>
    electronApp.evaluate(
      async (_electron, input) =>
        globalThis.__CANOPY_E2E_DISPATCH_BROWSER_ACTION__(input),
      { action, destination, path: 'scoped' },
    );
  const readStatus = async (browserId) => {
    const inspected = await dispatch({
      type: 'browser.inspect',
      browserId,
      locator: '#status',
    });
    expect(inspected.ok, JSON.stringify(inspected)).toBe(true);
    return JSON.parse(inspected.result.element.text);
  };
  const pageFocused = (url) =>
    electronApp.evaluate(
      ({ webContents }, target) =>
        webContents
          .getAllWebContents()
          .some(
            (contents) => contents.getURL() === target && contents.isFocused(),
          ),
      url,
    );

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    outer = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cht-')));
    userDataDir = path.join(outer, 'd');
    const seed = seedDemoWorkspaces({
      userDataDir,
      apps: ['ts-pnpm-vite', 'ts-npm-next'],
    });
    [agentProject, otherProject] = seed.workspaces.map(
      (workspace) => workspace.id,
    );
    agentFolder = seed.workspaces[0].worktreePath;
    destination.projectId = agentProject;
    seedWorktreeChat({
      userDataDir,
      workspaceId: agentProject,
      worktreeId: 'demo-main',
      providerType: 'claude',
      tabs: [{ id: destination.chatId, title: 'Bot run' }],
    });
    page = await startPageServer();
    for (const [id, actions] of Object.entries(siteLimitWorkflows(page.origin)))
      seedStoredPipeline({
        userDataDir,
        id,
        name: id,
        yaml: browserStepWorkflow(id, page.origin, actions),
      });
    ({ electronApp } = await launchCanopy({ userDataDir }));
    window = await electronApp.firstWindow();
    const app = new CanopyAppDriver(window);
    await app.waitForShell({ timeout: 30_000 });
    await app.openMainPage();
    const agentRow = worktreeRow(window, agentProject).first();
    await expect(agentRow).toBeVisible({ timeout: 20_000 });
    destination.worktreeId = await agentRow.getAttribute('data-worktree-id');
    expect(destination.worktreeId).toBeTruthy();
  });

  test.afterAll(async () => {
    if (electronApp)
      await closeCanopy(electronApp, userDataDir).catch(() => undefined);
    await page?.close();
    if (outer) rmSync(outer, { recursive: true, force: true });
  });

  test('a tab behind a closed panel has a page size, draws, scrolls and gives a screenshot', async () => {
    await selectProjectWorktree(window, otherProject);

    const opened = await dispatch({ type: 'browser.open', url: page.url });
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    const browserId = opened.result.browser.id;
    await expect(
      window.locator(`[data-testid="browser-pane-${browserId}"]:visible`),
    ).toHaveCount(0);

    const waited = await dispatch({
      type: 'browser.wait_for',
      browserId,
      locator: '.row',
    });
    expect(waited.ok, JSON.stringify(waited)).toBe(true);
    const snapshot = await dispatch({
      type: 'browser.input_snapshot',
      browserId,
    });
    expect(snapshot.ok, JSON.stringify(snapshot)).toBe(true);
    const hidden = await readStatus(browserId);
    expect({ width: hidden.innerWidth, height: hidden.innerHeight }).toEqual({
      width: 1280,
      height: 800,
    });
    expect(snapshot.result.inputSnapshot.viewport).toEqual({
      width: hidden.innerWidth,
      height: hidden.innerHeight,
    });

    expect(hidden.drawn).toBe(rowsThatFit(hidden.height));

    const scrolled = await dispatch({
      type: 'browser.scroll',
      browserId,
      locator: '#list',
      direction: 'down',
      pages: 2,
    });
    expect(scrolled.ok, JSON.stringify(scrolled)).toBe(true);
    await expect
      .poll(async () => (await readStatus(browserId)).loaded, {
        timeout: 10_000,
      })
      .toBeGreaterThan(hidden.loaded);
    const afterScroll = await readStatus(browserId);
    expect(afterScroll.top).toBeGreaterThan(0);
    expect(afterScroll.drawn).toBe(
      rowsThatFit(afterScroll.height, afterScroll.top),
    );

    const shot = await dispatch({
      type: 'browser.screenshot',
      browserId,
      saveToAttachments: false,
    });
    expect(shot.ok, JSON.stringify(shot).slice(0, 500)).toBe(true);
    const image = pngSize(shot.toolImageDataUrl);
    expect(image.width).toBeGreaterThanOrEqual(hidden.innerWidth);
    expect(image.width * hidden.innerHeight).toBe(
      image.height * hidden.innerWidth,
    );
    expect(await pageFocused(page.url)).toBe(false);

    await selectProjectWorktree(window, agentProject);
    const pane = window.locator(
      `[data-testid="browser-pane-${browserId}"]:visible`,
    );
    let panelId;
    await expect
      .poll(
        async () => {
          const layout = await getLayout(window).catch(() => null);
          panelId = collectLeaves(layout?.root)
            .flatMap((leaf) => leaf.panels)
            .find(
              (panel) =>
                panel.kind === 'browser' &&
                panel.instance?.browserId === browserId,
            )?.panelId;
          return panelId ?? null;
        },
        { timeout: 20_000 },
      )
      .not.toBeNull();
    if ((await pane.count()) === 0)
      await window.getByTestId(`panel-tab-${panelId}`).click();
    await expect(pane).toHaveCount(1, { timeout: 20_000 });
    const area = pane.locator('[data-browser-native-view-available]');
    await expect
      .poll(
        async () => {
          const box = await area.boundingBox();
          const status = await readStatus(browserId);
          return box !== null &&
            Math.abs(status.innerWidth - box.width) <= 1 &&
            Math.abs(status.innerHeight - box.height) <= 1
            ? 'matches'
            : JSON.stringify({ box, status });
        },
        { timeout: 10_000 },
      )
      .toBe('matches');
    const shown = await readStatus(browserId);
    expect(shown.drawn).toBe(rowsThatFit(shown.height, shown.top));

    await selectProjectWorktree(window, otherProject);
    await expect(pane).toHaveCount(0);
    const hiddenAgain = await readStatus(browserId);
    expect({
      width: hiddenAgain.innerWidth,
      height: hiddenAgain.innerHeight,
    }).toEqual({ width: shown.innerWidth, height: shown.innerHeight });
  });

  test('a workflow browser step stops before a link or a redirect leaves its sites', async () => {
    const before = page.otherRequests.length;
    const runWorkflow = async (id) => {
      const started = await window.evaluate(
        async ({ id: pipelineId, cwd, projectId, worktreeId }) => {
          const saved = await window.pipelines.get({
            id: pipelineId,
            source: 'user',
          });
          if (!saved.success) return saved;
          return window.pipelines.execute(saved.data.content, {
            pipelineId,
            cwd,
            repoPath: cwd,
            projectId,
            worktreeId,
          });
        },
        { id, cwd: agentFolder, ...destination },
      );
      expect(started.success, JSON.stringify(started)).toBe(true);
      let run;
      await expect
        .poll(
          async () => {
            run = await window.evaluate(
              async (executionId) =>
                (await window.pipelines.getExecution(executionId)).data,
              started.data.id,
            );
            return run?.status;
          },
          { timeout: 60_000 },
        )
        .toMatch(/^(success|failure|cancelled|paused)$/);
      return {
        status: run.status,
        reason: run.jobs.work.steps.browse.outputs.failure_reason,
      };
    };

    const outcomes = {
      stays: await runWorkflow('stays'),
      link: await runWorkflow('link'),
      redirect: await runWorkflow('redirect'),
      reached: page.otherRequests.slice(before),
    };
    const stopped = { status: 'failure', reason: 'navigation_blocked' };
    expect(outcomes).toEqual({
      stays: { status: 'success', reason: '' },
      link: stopped,
      redirect: stopped,
      reached: [],
    });
  });

  test('an upload survives a slow approval while the page redraws its file input', async () => {
    await selectProjectWorktree(window, otherProject);
    const session = await electronApp.evaluate(
      async (_electron, input) =>
        globalThis.__CANOPY_E2E_APPROVAL_SESSION__(input),
      {
        kind: 'create',
        projectId: destination.projectId,
        worktreeId: destination.worktreeId,
        chatId: destination.chatId,
        mode: 'full-access',
        root: {
          projectId: destination.projectId,
          worktreeId: destination.worktreeId,
        },
      },
    );
    const fileName = 'upload-note.txt';
    writeFileSync(path.join(session.workspaceRoot, fileName), 'approved\n');
    const uploadPrompt = async () => {
      let found;
      await expect
        .poll(
          async () => {
            const pending = await window.evaluate(() =>
              window.api.approvals.pendingRequests(),
            );
            found = pending.find(
              (request) =>
                request.chatId === destination.chatId &&
                request.details?.kind === 'browser-upload',
            );
            return found?.details.origin ?? null;
          },
          { timeout: 20_000 },
        )
        .toBe(page.origin);
      return found;
    };
    const approve = async (prompt) => {
      const answered = await window.evaluate(
        (request) =>
          window.api.approvals.respond({
            requestId: request.requestId,
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            chatId: request.chatId,
            decision: { behavior: 'allow', scope: 'once' },
            policyRevision: request.policyRevision,
          }),
        prompt,
      );
      expect(answered).toBe(true);
    };
    const statusText = async (browserId) => {
      const inspected = await dispatch({
        type: 'browser.inspect',
        browserId,
        locator: '#status',
      });
      expect(inspected.ok, JSON.stringify(inspected)).toBe(true);
      return inspected.result.element.text;
    };
    const uploadAfter = async (pathname, changed) => {
      const opened = await dispatch({
        type: 'browser.open',
        url: `${page.origin}${pathname}`,
      });
      expect(opened.ok, JSON.stringify(opened)).toBe(true);
      const browserId = opened.result.browser.id;
      const ready = await dispatch({
        type: 'browser.wait_for',
        browserId,
        locator: '#pick',
        state: 'attached',
      });
      expect(ready.ok, JSON.stringify(ready)).toBe(true);
      const upload = dispatch({
        type: 'browser.upload_files',
        browserId,
        locator: '#pick',
        files: [{ path: fileName }],
      });
      const prompt = await uploadPrompt();
      await changed(browserId);
      await approve(prompt);
      return { browserId, result: await upload };
    };

    try {
      const redrawn = await uploadAfter('/redraw', async (browserId) => {
        await expect
          .poll(() => statusText(browserId), { timeout: 10_000 })
          .toBe('redrawn');
      });
      expect(redrawn.result.ok, JSON.stringify(redrawn.result)).toBe(true);
      expect(redrawn.result.result.receipt.upload.status).toBe('attached');
      expect(JSON.parse(await statusText(redrawn.browserId))).toEqual({
        gen: '2',
        files: [fileName],
      });

      const gone = await uploadAfter('/gone', async (browserId) => {
        await expect
          .poll(() => statusText(browserId), { timeout: 10_000 })
          .toBe('gone');
      });
      expect(gone.result.ok, JSON.stringify(gone.result)).toBe(false);
      expect(gone.result.error.message).toMatch(/nothing was attached/i);
      expect(gone.result.error.message).toMatch(/try .*again/i);

      const reframed = await uploadAfter('/reframe', async (browserId) => {
        const framed = await dispatch({
          type: 'browser.wait_for',
          browserId,
          frame: 'iframe',
          locator: '#pick',
          state: 'attached',
        });
        expect(framed.ok, JSON.stringify(framed)).toBe(true);
      });
      expect(reframed.result.ok, JSON.stringify(reframed.result)).toBe(false);
      expect(reframed.result.error.message).toMatch(/another frame/i);
      expect(reframed.result.error.message).toMatch(/nothing was attached/i);
      const inFrame = await dispatch({
        type: 'browser.inspect',
        browserId: reframed.browserId,
        frame: 'iframe',
        locator: '#status',
      });
      expect(inFrame.ok, JSON.stringify(inFrame)).toBe(true);
      expect(inFrame.result.element.text).toBe('elsewhere');

      const left = await uploadAfter('/leave', async (browserId) => {
        await expect
          .poll(
            async () => {
              const listed = await dispatch({ type: 'browser.list' });
              return (
                listed.result?.browsers?.find(
                  (browser) => browser.id === browserId,
                )?.url ?? null
              );
            },
            { timeout: 10_000 },
          )
          .toBe(`${page.otherOrigin}/elsewhere`);
        const there = await dispatch({
          type: 'browser.wait_for',
          browserId,
          locator: '#pick',
          state: 'attached',
        });
        expect(there.ok, JSON.stringify(there)).toBe(true);
      });
      expect(left.result.ok, JSON.stringify(left.result)).toBe(false);
      expect(left.result.error.details.error.code).toBe('origin_changed');
      expect(left.result.error.message).toMatch(/another site/i);
      expect(left.result.error.message).toMatch(/nothing was attached/i);
      expect(await statusText(left.browserId)).toBe('elsewhere');
    } finally {
      await electronApp
        .evaluate(
          async (_electron, id) =>
            globalThis.__CANOPY_E2E_APPROVAL_SESSION__({ kind: 'dispose', id }),
          session.id,
        )
        .catch(() => undefined);
    }
  });
});

const READING_PROJECT_ID = 'demo-ts-pnpm-vite';

const SECRET_ATTRIBUTE = 'CANARY-ATTRIBUTE-7f3a';
const SECRET_LIVE = 'CANARY-LIVE-9c2e';
const LONG_BODY = `Long body ${'word '.repeat(600)}`.trim();
const BIG_TEXT = 'b'.repeat(1_500);

function postHtml(n) {
  const body = n === 12 ? LONG_BODY : `Post ${n} body`;
  const likes = n === 7 ? '' : `<span class="likes">${n * 10} likes</span>`;
  const secret =
    n === 3
      ? `<label>Password <input type="password" class="secret" value="${SECRET_ATTRIBUTE}"></label>`
      : '';
  return `<article class="post" data-id="${n}">
  <h2>Author ${n}</h2>
  <p class="body">${body} <b>bold</b><span style="display:none">HIDDEN-TEXT</span></p>
  <a class="link" href="/post/${n}" aria-label="Open post ${n}">Open</a>
  ${likes}${secret}
</article>`;
}

const FRAME_HTML = `<!doctype html><title>inner</title>
<article class="frame-post">Frame item one</article>
<article class="frame-post">Frame item two</article>`;

const PAGE_HTML = `<!doctype html><title>Reading fixture</title>
<main>
${Array.from({ length: 30 }, (_, i) => postHtml(i + 1)).join('\n')}
${Array.from({ length: 30 }, (_, i) => `<div class="big">${BIG_TEXT}</div>`).join('\n')}
<iframe id="inner" src="/frame"></iframe>
</main>
<script>
  document.querySelector('input.secret').value = ${JSON.stringify(SECRET_LIVE)};
</script>`;

async function selectReadingWorktree(window, projectId) {
  const row = window
    .locator(
      `[data-sidebar-workspace-id="${projectId}"] [data-testid="worktree-row"]`,
    )
    .first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  await row.evaluate((element) => {
    if (!(element instanceof HTMLElement)) throw new Error('Expected a row');
    element.click();
  });
  await expect(window.getByTestId('panel-grid-root')).toBeVisible();
}

async function browserLeaf(window) {
  const layout = await getLayout(window);
  for (const leaf of layout ? collectLeaves(layout.root) : []) {
    const panel = leaf.panels.find((entry) => entry.kind === 'browser');
    if (panel) return { leaf, panelId: panel.panelId };
  }
  return null;
}

async function startReadingPageServer() {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(request.url === '/frame' ? FRAME_HTML : PAGE_HTML);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Page server did not bind a TCP port.');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function callTool(route, name, args) {
  const response = await fetch(route.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${route.authToken}`,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const raw = await response.text();
  const payload = raw.trimStart().startsWith('{')
    ? raw
    : raw
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .at(-1);
  if (!payload) throw new Error(`No MCP reply (${response.status}): ${raw}`);
  const message = JSON.parse(payload);
  if (message.error) throw new Error(JSON.stringify(message.error));
  const text = message.result.content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n');
  return { text, isError: message.result.isError === true };
}

async function dispatch(route, action) {
  const { text, isError } = await callTool(route, 'DispatchAction', {
    action,
  });
  const reply = JSON.parse(text);
  if (isError || reply.ok !== true)
    throw new Error(`${action.type} failed: ${text}`);
  return { text, json: reply.result };
}

test.describe('browser page reading', () => {
  test.setTimeout(240_000);

  test('reads every match of a locator in bounded pages', async () => {
    const outer = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cbr-')));
    const userDataDir = path.join(outer, 'd');
    mkdirSync(userDataDir);
    const seed = seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
    expect(seed.workspaces.map((workspace) => workspace.id)).toContain(
      READING_PROJECT_ID,
    );
    seedWorktreeChat({
      userDataDir,
      workspaceId: READING_PROJECT_ID,
      worktreeId: 'demo-main',
      providerType: 'claude',
      tabs: [{ id: 'seed-chat', title: 'Chat' }],
    });
    const pages = await startReadingPageServer();
    const launched = await launchCanopyApp({
      userDataDir,
      waitForShellOptions: { timeout: 30_000 },
    });

    try {
      const { window, app } = launched;
      await app.openMainPage();
      await selectReadingWorktree(window, READING_PROJECT_ID);
      const route = await launched.electronApp.evaluate(() =>
        globalThis.__CANOPY_E2E_BROWSER_MCP_ROUTE__({ kind: 'create' }),
      );

      const found = await callTool(route, 'SearchActions', {
        query: 'read the text of every matching element',
        category: 'browser',
      });
      expect(found.isError).toBe(false);
      expect(
        JSON.parse(found.text).actions.map((action) => action.type),
        found.text,
      ).toContain('browser.read_elements');

      const opened = await dispatch(route, {
        type: 'browser.open',
        url: `${pages.origin}/`,
      });
      const browserId = opened.json.browser?.id;
      const expectedRuntimeGeneration =
        opened.json.browser?.profile?.runtimeGeneration;
      expect(typeof browserId, opened.text).toBe('string');
      expect(typeof expectedRuntimeGeneration, opened.text).toBe('number');
      const read = async (args) =>
        (
          await dispatch(route, {
            type: 'browser.read_elements',
            browserId,
            expectedRuntimeGeneration,
            ...args,
          })
        ).json.readElements;
      await dispatch(route, {
        type: 'browser.wait_for',
        browserId,
        expectedRuntimeGeneration,
        locator: 'article.frame-post',
      });
      const shown = await browserLeaf(window);
      if (shown && shown.leaf.activePanelId === shown.panelId) {
        const other = shown.leaf.panels.find(
          (entry) => entry.panelId !== shown.panelId,
        );
        expect(other, JSON.stringify(shown.leaf)).toBeDefined();
        await window.getByTestId(`panel-tab-${other.panelId}`).click();
      }
      await expect
        .poll(async () => {
          const leaf = await browserLeaf(window);
          return leaf !== null && leaf.leaf.activePanelId === leaf.panelId;
        })
        .toBe(false);

      const fields = {
        body: 'p.body',
        link: { locator: 'a.link', attributes: ['href', 'aria-label'] },
        likes: 'span.likes',
        secret: { locator: 'input.secret', attributes: ['value'] },
      };

      const first = await dispatch(route, {
        type: 'browser.read_elements',
        browserId,
        expectedRuntimeGeneration,
        locator: 'article.post',
        attributes: ['data-id'],
        fields,
      });
      expect(first.text).not.toContain(SECRET_ATTRIBUTE);
      expect(first.text).not.toContain(SECRET_LIVE);
      expect(first.text).not.toContain('HIDDEN-TEXT');
      const page1 = first.json.readElements;
      expect(page1).toMatchObject({
        url: `${pages.origin}/`,
        title: 'Reading fixture',
        offset: 0,
        limit: 25,
        total: 30,
        returned: 25,
        truncated: true,
        nextOffset: 25,
        stoppedBy: 'limit',
      });
      expect(page1.items.map((item) => item.attributes['data-id'])).toEqual(
        Array.from({ length: 25 }, (_, i) => String(i + 1)),
      );
      expect(page1.items.map((item) => item.index)).toEqual(
        Array.from({ length: 25 }, (_, i) => i),
      );
      expect(page1.items[0].text).toBe(
        'Author 1\nPost 1 body bold\nOpen 10 likes',
      );
      expect(page1.items[0].fields).toEqual({
        body: { text: 'Post 1 body bold' },
        link: {
          text: 'Open',
          attributes: { href: '/post/1', 'aria-label': 'Open post 1' },
        },
        likes: { text: '10 likes' },
        secret: { missing: true },
      });
      expect(page1.items[6].fields.likes).toEqual({ missing: true });
      expect(page1.items[7].fields.likes).toEqual({ text: '80 likes' });
      expect(page1.items[11].fields.body.text).toHaveLength(2_000);
      expect(page1.items[11].fields.body.textTruncated).toBe(true);
      expect(page1.items[11].textTruncated).toBe(true);
      expect(page1.items[2].fields.secret).toEqual({
        text: '',
        attributes: { value: '[redacted]' },
      });

      const page2 = await read({
        locator: 'article.post',
        attributes: ['data-id'],
        offset: page1.nextOffset,
      });
      expect(page2).toMatchObject({
        offset: 25,
        total: 30,
        returned: 5,
        truncated: false,
      });
      expect(page2.nextOffset).toBeUndefined();
      expect(page2.items.map((item) => item.attributes['data-id'])).toEqual([
        '26',
        '27',
        '28',
        '29',
        '30',
      ]);

      const big = await read({ locator: 'div.big', limit: 25 });
      expect(big).toMatchObject({
        total: 30,
        returned: 20,
        truncated: true,
        nextOffset: 20,
        stoppedBy: 'size',
      });
      expect(big.items.every((item) => item.text === BIG_TEXT)).toBe(true);

      const framed = await read({
        locator: 'article.frame-post',
        frame: 'iframe#inner',
      });
      expect(framed.total).toBe(2);
      expect(framed.items.map((item) => item.text)).toEqual([
        'Frame item one',
        'Frame item two',
      ]);
      expect(typeof framed.items[0].frameRef).toBe('string');

      const none = await read({ locator: 'article.nothing' });
      expect(none).toMatchObject({
        total: 0,
        returned: 0,
        truncated: false,
        items: [],
      });
    } finally {
      await closeCanopy(launched.electronApp, userDataDir);
      await pages.close();
      rmSync(outer, { recursive: true, force: true });
    }
  });
});
