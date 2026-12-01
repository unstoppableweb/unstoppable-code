/**
 * Migration equivalence (CAN-8223): shared artifact source reads moved
 * behind `worker.sharedArtifact.source.*` on the desktop dispatcher. Every
 * read through the worker answers what desktop preparation answers for the
 * same source on real files (the bytes, hash, key, kind and title, and the
 * same refusals with their site detail), only Electron main's sources
 * principal reaches the operations, and no renderer relay surface or the
 * daemon's composed registry does.
 */
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as PathModule from 'node:path';
import {
  CANOPY_QUERY_DEFINITIONS,
  WORKER_SHARED_ARTIFACT_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';

const mockBase = realpathSync(mkdtempSync(join(tmpdir(), 'sa-worker-')));
const mockRoot = join(mockBase, 'root');
const mockOutside = join(mockBase, 'outside');
mkdirSync(mockRoot);
mkdirSync(mockOutside);

const mockState = { runtime: null as DesktopCanopyDispatcher | null };

jest.mock('../desktop-runtime', () => ({
  ...jest.requireActual<Record<string, unknown>>('../desktop-runtime'),
  getActiveDesktopRuntime: (): unknown => mockState.runtime,
}));
jest.mock('../../services/files-service', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '../../services/files-service',
  ),
  resolveRemoteControlFileTarget: (request: {
    readonly relativePath: string;
  }): Promise<unknown> => {
    const path = jest.requireActual<typeof PathModule>('node:path');
    if (request.relativePath.split('/').includes('..'))
      return Promise.reject(new Error('outside the root'));
    return Promise.resolve({
      root: { repoId: 'repo', absolutePath: mockRoot },
      rootReal: mockRoot,
      relativePath: request.relativePath,
      joinedAbsolutePath: path.join(
        mockRoot,
        ...request.relativePath.split('/'),
      ),
    });
  },
}));
jest.mock('../../lib/file-browser-roots', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '../../lib/file-browser-roots',
  ),
  getFileBrowserRoots: (): Promise<unknown> =>
    Promise.resolve({
      roots: [{ repoId: 'repo', absolutePath: mockRoot }],
      rootMap: new Map(),
    }),
}));
jest.mock('../../codex/runtime-service', () => ({
  getCodexRuntimeService: (): unknown => ({
    getCanonicalState: (): Promise<never> =>
      Promise.reject(new Error('no codex state')),
  }),
}));

import { createCoreOperationAdapter } from '../core-operation-adapter';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../desktop-runtime';
import { INTERFACE_RELAY_ALLOWLIST } from '../renderer-relay/interface-allowlist.generated';
import { toSharedArtifactFailure } from '../../shared-artifacts/hosted-client';
import * as direct from '../../shared-artifacts/prepare';
import { confirmWorkspaceFolderSource } from '../../shared-artifacts/prepare-site';
import * as routed from '../../shared-artifacts/worker-sources';

const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

type WorkspaceSource = Extract<
  SharedArtifactSource,
  { type: 'workspaceFile' | 'workspaceFolder' }
>;
const file = (relativePath: string): WorkspaceSource => ({
  type: 'workspaceFile',
  ...SCOPE,
  relativePath,
});
const folder = (relativePath: string): WorkspaceSource => ({
  type: 'workspaceFolder',
  ...SCOPE,
  relativePath,
});

function write(path: string, content: string | Buffer): void {
  const absolute = join(mockRoot, ...path.split('/'));
  mkdirSync(join(absolute, '..'), { recursive: true });
  writeFileSync(absolute, content);
}

/** A settled call, as the publish flow and the IPC channels observe it. */
async function settle(
  run: () => Promise<unknown>,
): Promise<{ ok: true; value: unknown } | { ok: false; failure: unknown }> {
  try {
    const value = await run();
    return {
      ok: true,
      value:
        value !== null &&
        typeof value === 'object' &&
        'bytes' in value &&
        Buffer.isBuffer(value.bytes)
          ? { ...value, bytes: value.bytes.toString('base64') }
          : value,
    };
  } catch (error) {
    return { ok: false, failure: toSharedArtifactFailure(error) };
  }
}

function query(
  name: string,
  params: unknown,
  caller: CanopyCallerDescriptor,
): Promise<unknown> {
  const runtime = mockState.runtime;
  if (!runtime) throw new Error('No runtime.');
  return (
    runtime.query as unknown as (
      name: string,
      params: unknown,
      options: { caller: CanopyCallerDescriptor },
    ) => Promise<unknown>
  )(name, params, { caller });
}

let dataRoot: string;

beforeAll(() => {
  write(
    'page.html',
    '<!doctype html><title>Report</title><meta http-equiv="refresh" content="0"><img src="img.png">',
  );
  write('img.png', PNG);
  write('escape.html', '<img src="../outside/secret.png">');
  writeFileSync(join(mockOutside, 'secret.png'), PNG);
  write('docs/notes.md', '# Notes');
  write('doc.pdf', '%PDF-1.7 body');
  write('fake.png', 'not an image');
  write('big.md', Buffer.alloc(8 * 1024 * 1024 + 1, 0x61));
  write('empty.md', '');
  symlinkSync(join(mockRoot, 'docs'), join(mockRoot, 'linked-docs'));
  write(
    'site/index.html',
    '<!doctype html><title> Masa   Motor &amp; Co </title><link rel="stylesheet" href="style.css"><a href="about.html">About</a>',
  );
  write('site/style.css', 'body { color: red }');
  write('site/about.html', '<p>About</p>');
  write(
    'importing/index.html',
    '<script type="module">import "./x.js"</script>',
  );
  write('importing/x.js', 'export {}');
  write('no-entry/about.html', '<p>x</p>');
  mkdirSync(join(mockRoot, 'escaping'));
  writeFileSync(join(mockOutside, 'index.html'), '<title>Secret</title>');
  symlinkSync(
    join(mockOutside, 'index.html'),
    join(mockRoot, 'escaping', 'index.html'),
  );
});
afterAll(() => {
  rmSync(mockBase, { recursive: true, force: true });
});

beforeEach(() => {
  dataRoot = mkdtempSync(join(tmpdir(), 'sa-worker-data-'));
  mockState.runtime = createDesktopRuntime({
    operationAdapter: createCoreOperationAdapter({
      ledgerPath: () => join(dataRoot, 'ledger.sqlite'),
    }),
    shutdownTimeoutMs: 25,
  });
});
afterEach(async () => {
  await mockState.runtime?.shutdown();
  mockState.runtime = null;
  rmSync(dataRoot, { recursive: true, force: true });
});

const SOURCES: readonly SharedArtifactSource[] = [
  file('page.html'),
  file('escape.html'),
  file('docs/notes.md'),
  file('linked-docs/notes.md'),
  file('img.png'),
  file('doc.pdf'),
  file('fake.png'),
  file('big.md'),
  file('empty.md'),
  file('missing.html'),
  file('notes.txt'),
  file('../outside/secret.png'),
  { ...file('img.png'), projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID },
  folder('site'),
  folder('importing'),
  folder('no-entry'),
  folder('escaping'),
  folder('docs/notes.md'),
  folder('../outside'),
];

describe('worker.sharedArtifact.source.* on the desktop dispatcher (CAN-8223)', () => {
  it('prepares every source exactly as desktop preparation does', async () => {
    for (const source of SOURCES) {
      const expected = await settle(() =>
        direct.prepareSharedArtifactSource(source),
      );
      await expect(
        settle(() => routed.prepareSharedArtifactSource(source)),
      ).resolves.toEqual(expected);
    }
    // Each outcome is covered above, so the equality is not vacuous.
    await expect(
      routed.prepareSharedArtifactSource(file('page.html')),
    ).resolves.toMatchObject({ kind: 'html', mediaType: 'text/html' });
    const site = await routed.prepareSharedArtifactSource(folder('site'));
    expect(site.kind).toBe('site');
    expect(site.posterHtml).toContain('color: red');
    await expect(
      routed.prepareSharedArtifactSource(file('big.md')),
    ).rejects.toMatchObject({ code: 'core.sharedArtifact.tooLarge' });
    await expect(
      routed.prepareSharedArtifactSource(folder('importing')),
    ).rejects.toMatchObject({
      code: 'core.sharedArtifact.unsupportedContent',
      detail: 'moduleImport',
      page: 'index.html',
    });
  });

  it('resolves the same key and kind, and confirms as the share dialog did', async () => {
    for (const source of SOURCES) {
      await expect(
        settle(() => routed.resolveSharedArtifactSource(source)),
      ).resolves.toEqual(
        await settle(() => direct.resolveSharedArtifactSource(source)),
      );
      if (source.type === 'chatVisual') continue;
      const confirmed = await settle(() =>
        source.type === 'workspaceFolder'
          ? confirmWorkspaceFolderSource(source)
          : direct.confirmWorkspaceFileSource(source),
      );
      const routedConfirm = await settle(() =>
        routed.confirmSharedArtifactSource(source),
      );
      expect(routedConfirm.ok).toBe(confirmed.ok);
      if (!confirmed.ok && !routedConfirm.ok)
        expect(routedConfirm.failure).toEqual(confirmed.failure);
    }
    const [linked, own] = await Promise.all([
      routed.resolveSharedArtifactSource(file('linked-docs/notes.md')),
      routed.resolveSharedArtifactSource(file('docs/notes.md')),
    ]);
    expect(linked.sourceKey).toBe(own.sourceKey);
    await expect(
      routed.confirmSharedArtifactSource(folder('no-entry')),
    ).rejects.toMatchObject({ detail: 'entryMissing' });
  });

  it("reads the page title under the publish read's confinement", async () => {
    for (const source of SOURCES)
      await expect(
        settle(() => routed.readSharedArtifactPageTitle(source)),
      ).resolves.toEqual(
        await settle(() => direct.readSharedArtifactPageTitle(source)),
      );
    await expect(
      routed.readSharedArtifactPageTitle(folder('site')),
    ).resolves.toBe('Masa Motor & Co');
    // The folder's index.html leaves the folder: no title, and no publish.
    await expect(
      routed.readSharedArtifactPageTitle(folder('escaping')),
    ).rejects.toMatchObject({ kind: 'not_found' });
    await expect(
      routed.prepareSharedArtifactSource(folder('escaping')),
    ).rejects.toMatchObject({ kind: 'invalid_argument' });
  });

  it('keeps a chat visual off the worker: its key needs no read and it has no page title', async () => {
    const visual: SharedArtifactSource = {
      type: 'chatVisual',
      ...SCOPE,
      chatId: 'chat-1',
      messageId: 'message-1',
      toolUseId: 'tool-1',
    };
    await expect(routed.resolveSharedArtifactSource(visual)).resolves.toEqual(
      await direct.resolveSharedArtifactSource(visual),
    );
    await expect(
      routed.readSharedArtifactPageTitle(visual),
    ).resolves.toBeNull();
  });

  it('serves only a caller holding worker.sharedArtifact.read, never a relay surface or the daemon registry', async () => {
    const params = {
      scope: { workspaceId: SCOPE.projectId, worktreeId: SCOPE.worktreeId },
      source: { type: 'workspaceFile', relativePath: 'page.html' },
    };
    const caller: CanopyCallerDescriptor = {
      principalId: 'desktop-shared-artifact-sources',
      clientInstanceId: 'desktop-main',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: [WORKER_SHARED_ARTIFACT_GRANTS.read],
    };
    await expect(
      query('worker.sharedArtifact.source.pageTitle', params, caller),
    ).resolves.toEqual({ title: 'Report' });
    for (const name of [
      'worker.sharedArtifact.source.resolve',
      'worker.sharedArtifact.source.prepare',
      'worker.sharedArtifact.source.pageTitle',
    ]) {
      await expect(
        query(name, params, { ...caller, grants: ['worker.filesystem.read'] }),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      // A host path never crosses: a source is root-relative only.
      await expect(
        query(
          name,
          { ...params, source: { ...params.source, absolutePath: mockRoot } },
          caller,
        ),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      expect(Object.keys(CANOPY_QUERY_DEFINITIONS)).not.toContain(name);
    }
    for (const mode of Object.values(INTERFACE_RELAY_ALLOWLIST))
      for (const operations of Object.values(mode))
        expect(
          operations.filter((name) =>
            name.startsWith('worker.sharedArtifact.'),
          ),
        ).toEqual([]);
  });
});
