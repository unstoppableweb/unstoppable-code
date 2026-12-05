/**
 * CAN-4099 golden: `readRemoteControlFilePreview` on real temporary filesystems.
 * The Portal read stays a direct, recorded path in CAN-4099; this pins the
 * behavior a later move onto `worker.filesystem.file.read` must keep (or
 * name as a difference): the 256 KiB byte cut, its UTF-8 decoding, the
 * `version` token and single-root containment.
 */
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FileBrowserRoot } from '../../lib/file-browser-roots';

jest.mock('electron', () => ({
  nativeImage: { createThumbnailFromPath: jest.fn() },
  shell: { openExternal: jest.fn(), showItemInFolder: jest.fn() },
}));

jest.mock('../../ipc/register', () => ({ registerIpcHandler: jest.fn() }));

jest.mock('../../lib/file-browser-roots', () => ({
  getFileBrowserRoots: jest.fn(),
}));

import { getFileBrowserRoots } from '../../lib/file-browser-roots';
import { readRemoteControlFilePreview } from '../files-service';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { resetResolvedCanopyDataDirForTests } from '@canopy/execution-engine/canopy-paths';
import {
  WorkflowChatScopeAccessError,
  isWorkflowScopedMessageBlocked,
  setWorkflowScopeOwnerSourcesForTesting,
  setWorkflowScopeSelectedOwnerReader,
} from '../../pipeline-editor/workflow-scope-access';
import { createHostFileReader } from '../../remote-control/host/file-reads';
import { listRemoteDirectory } from '../../remote-control/host/list-directory';
import { readFilePreview } from '../../ipc/file-preview';
import { assertExternalFileOpenAllowed } from '../../lib/external-file-open';
import {
  observeWebContentsSends,
  sendToWebContents,
  sendWrappedToWebContents,
  setOutboundMessageGate,
} from '../../lib/web-contents-send';

const mockedGetFileBrowserRoots = jest.mocked(getFileBrowserRoots);
const PREVIEW_BYTES = 256 * 1024;

function root(repoId: string, absolutePath: string): FileBrowserRoot {
  return {
    repoId,
    repoName: repoId,
    absolutePath,
    rootKind: 'git-repo',
    gitAware: true,
    excludedDescendantRoots: [],
  };
}

let tempRoot = '';
let repo = '';
let other = '';

beforeEach(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'portal-file-read-golden-'));
  repo = join(tempRoot, 'repo');
  other = join(tempRoot, 'other');
  await mkdir(repo, { recursive: true });
  await mkdir(other, { recursive: true });
  const roots = [root('repo', repo), root('other', other)];
  mockedGetFileBrowserRoots.mockResolvedValue({
    roots,
    rootMap: new Map(roots.map((entry) => [entry.repoId, entry])),
  });
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

function read(
  relativePath: string,
): ReturnType<typeof readRemoteControlFilePreview> {
  return readRemoteControlFilePreview({
    projectId: 'project-1',
    worktreeId: 'wt-1',
    fileRootLocalId: 'repo',
    relativePath,
  });
}

it('reads text with the size:round(mtimeMs) version token', async () => {
  const file = join(repo, 'src', 'main.ts');
  await mkdir(join(repo, 'src'), { recursive: true });
  await writeFile(file, 'main();\n');
  const stats = await stat(file);
  await expect(read('src/main.ts')).resolves.toEqual({
    workspaceLocalId: 'project-1',
    worktreeLocalId: 'wt-1',
    fileRootLocalId: 'repo',
    path: 'src/main.ts',
    content: 'main();\n',
    language: 'ts',
    size: 8,
    version: `8:${Math.round(stats.mtimeMs)}`,
    truncated: false,
    modifiedAt: stats.mtime.toISOString(),
  });
});

it('cuts at 256 KiB of bytes and decodes a split character as U+FFFD', async () => {
  // 'é' is two bytes; the cut falls inside the last one.
  const body = Buffer.concat([
    Buffer.alloc(PREVIEW_BYTES - 1, 'a'),
    Buffer.from('é tail', 'utf8'),
  ]);
  await writeFile(join(repo, 'long.txt'), body);
  const result = await read('long.txt');
  expect(result.truncated).toBe(true);
  expect(result.size).toBe(body.length);
  expect(result.content).toHaveLength(PREVIEW_BYTES);
  expect(result.content.endsWith('a�')).toBe(true);
});

it('refuses a symlink into another root of the same worktree', async () => {
  await writeFile(join(other, 'shared.txt'), 'shared');
  await symlink(join(other, 'shared.txt'), join(repo, 'shared-link.txt'));
  await expect(read('shared-link.txt')).rejects.toThrow(
    'File is outside the selected worktree root.',
  );
});

it('refuses a NUL-bearing file as binary', async () => {
  await writeFile(join(repo, 'data.txt'), Buffer.from([0x41, 0x00]));
  await expect(read('data.txt')).rejects.toThrow(
    'Binary files cannot be read.',
  );
});

it('reads a file inside .git', async () => {
  await mkdir(join(repo, '.git'), { recursive: true });
  await writeFile(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await expect(read('.git/HEAD')).resolves.toMatchObject({
    content: 'ref: refs/heads/main\n',
  });
});

// CAN-8244 phase 01f2: workflow assistant storage never leaves main toward an
// owner other than a scope's pinned one. Remote Control `file.read` and
// directory listing refuse the sealed stores outright and a provider home
// unless its scope's owner is selected; an outbound message naming such a
// scope is neither delivered nor mirrored to a paired controller.
describe('workflow assistant storage and messages', () => {
  const SCOPE = 'wf-3c4d5e6f-7081-4923-a4b5-c6d7e8f90a1b';
  const HOST_SCOPE = 'wf-9a8b7c6d-5e4f-4a3b-9c2d-1e0f2a3b4c5d';
  const ORG_A: WorkspaceContext = {
    kind: 'organization',
    organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
  };
  let dataDir = '';
  let previousDataDir: string | undefined;
  let selected: WorkspaceContext;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'workflow-outbound-golden-'));
    previousDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = dataDir;
    resetResolvedCanopyDataDirForTests();
    selected = { kind: 'personal' };
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: (scopeId) =>
        Promise.resolve(scopeId === SCOPE ? ORG_A : null),
      selectedOwner: () => Promise.resolve(selected),
    });
    setWorkflowScopeSelectedOwnerReader(() => selected);
  });

  afterEach(async () => {
    setWorkflowScopeOwnerSourcesForTesting(null);
    setWorkflowScopeSelectedOwnerReader(null);
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    resetResolvedCanopyDataDirForTests();
    await rm(dataDir, { recursive: true, force: true });
  });

  const readFile = createHostFileReader({
    authorize: () => Promise.resolve(null),
    maxBytes: 1024,
  });
  const readWhole = (absolutePath: string): ReturnType<typeof readFile> =>
    readFile({ absolutePath, offset: 0, length: 1024 });

  it('refuses sealed stores and another owner provider home over file.read and listing', async () => {
    const blob = join(
      dataDir,
      'workflow-assistant-attachments-v1',
      SCOPE,
      'blob.cwfblob',
    );
    const chat = join(dataDir, 'workflow-assistant-chats-v1', 'chats', 'x');
    const home = join(dataDir, 'workflow-assistant-homes-v1', SCOPE);
    const note = join(home, 'notes.txt');
    for (const file of [blob, chat, note]) {
      await mkdir(join(file, '..'), { recursive: true });
      await writeFile(file, 'org-a-workflow-content');
    }
    await expect(readWhole(blob)).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
    await expect(readWhole(chat)).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
    await expect(
      listRemoteDirectory({
        path: join(dataDir, 'workflow-assistant-chats-v1'),
      }),
    ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
    // A Personal owner reaches neither org A's provider home nor its files.
    await expect(readWhole(note)).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
    await expect(listRemoteDirectory({ path: home })).rejects.toBeInstanceOf(
      WorkflowChatScopeAccessError,
    );
    // Nor are they previewed over file:read-preview or opened externally.
    for (const absolutePath of [blob, chat, note]) {
      await expect(readFilePreview({ absolutePath })).rejects.toBeInstanceOf(
        WorkflowChatScopeAccessError,
      );
      await expect(
        assertExternalFileOpenAllowed({ absolutePath }),
      ).rejects.toBeInstanceOf(WorkflowChatScopeAccessError);
    }
    // Org A's owner may read its own home.
    selected = ORG_A;
    await expect(
      readFilePreview({ absolutePath: note }),
    ).resolves.toMatchObject({ content: 'org-a-workflow-content' });
    await expect(
      assertExternalFileOpenAllowed({ absolutePath: note }),
    ).resolves.toBeUndefined();
    const read = await readWhole(note);
    expect(Buffer.from(read.bytes).toString('utf8')).toBe(
      'org-a-workflow-content',
    );
    await expect(listRemoteDirectory({ path: home })).resolves.toMatchObject({
      entries: [{ name: 'notes.txt', kind: 'file' }],
    });
  });

  it('neither delivers nor mirrors a message naming a hidden workflow scope, and delivers a paired host push', async () => {
    const removeGate = setOutboundMessageGate(isWorkflowScopedMessageBlocked);
    const sent: unknown[] = [];
    const observed: unknown[] = [];
    const stopObserving = observeWebContentsSends((_target, _channel, args) =>
      observed.push(args[0]),
    );
    const target = {
      send: (_channel: string, ...args: unknown[]): void => {
        sent.push(args[0]);
      },
      isDestroyed: (): boolean => false,
    };
    const payload = {
      projectId: 'pipeline-editor',
      worktreeId: SCOPE,
      chatId: 'chat-1',
      description: 'org-a-chat-summary',
    };
    try {
      // The scope's owner is not known yet: withheld, and looked up.
      sendToWebContents(target, 'chat:tab-description-updated', payload);
      await new Promise((resolve) => setImmediate(resolve));
      // Known now, but another owner is selected: still withheld.
      sendToWebContents(target, 'chat:tab-description-updated', payload);
      expect(sent).toEqual([]);
      expect(observed).toEqual([]);
      // The pinned owner receives it; other scopes always pass.
      selected = ORG_A;
      sendToWebContents(target, 'chat:tab-description-updated', payload);
      const ordinary = { ...payload, projectId: 'code-ws', worktreeId: 'wt' };
      selected = { kind: 'personal' };
      sendToWebContents(target, 'chat:tab-description-updated', ordinary);
      expect(sent).toEqual([payload, ordinary]);
      expect(observed).toEqual([payload, ordinary]);
      // A paired host's push reaches this controller's window: the host's
      // gate decided it, and this computer's registry does not know the
      // host's scopes.
      const hostScope = { ...payload, worktreeId: HOST_SCOPE };
      const wrapped: unknown[] = [];
      sendWrappedToWebContents(
        {
          send: (_channel: string, ...args: unknown[]): void => {
            wrapped.push(args);
          },
        },
        'remote-control:push',
        'chat:tab-description-updated',
        [hostScope],
      );
      expect(wrapped).toHaveLength(1);
      expect(JSON.stringify(wrapped)).toContain(HOST_SCOPE);
    } finally {
      stopObserving();
      removeGate();
    }
  });
});
