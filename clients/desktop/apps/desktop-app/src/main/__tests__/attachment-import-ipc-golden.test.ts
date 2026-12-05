// CAN-4070 rule: captured on the unchanged `worktree:import-attachments`,
// `workspace-items:import-attachments` and `workspace-items:list-attachments`
// IPC handlers and the Portal `list_attachments` command before CAN-4105
// routed them through `core.workspace.item.*`. Real data root, real source
// files and the real workspace registry; only handler registration, the
// native dialog and publication scheduling are mocked.
// The parallel same-name race of the worktree channel is scheduling-dependent
// and deliberately not pinned (see attachment-import-ipc-changes.test.ts).
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import {
  CORE_WORKSPACE_ITEM_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  IPC_CHANNELS,
  PIPELINE_EDITOR_PROJECT_ID,
  PIPELINE_EDITOR_WORKTREE_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type WorkspaceType,
} from '@canopy/desktop-shared/types';

// Jest runs tests in a separate realm, so built-in fs errors fail the
// production `instanceof Error` checks. Rethrow them as same-realm errors with
// the same fields, which is what Electron main sees.
jest.mock('node:fs/promises', () => {
  const actual =
    jest.requireActual<Record<string, unknown>>('node:fs/promises');
  const sameRealm = (error: unknown): unknown =>
    typeof error === 'object' && error !== null && !(error instanceof Error)
      ? Object.assign(new Error(String(Reflect.get(error, 'message'))), error)
      : error;
  const wrapped = Object.fromEntries(
    [
      'copyFile',
      'mkdir',
      'open',
      'readFile',
      'readdir',
      'realpath',
      'rm',
      'stat',
      'writeFile',
    ].map((name) => {
      const original = actual[name];
      if (typeof original !== 'function') throw new Error(name);
      return [
        name,
        async (...args: unknown[]): Promise<unknown> => {
          try {
            return await Reflect.apply(original, actual, args);
          } catch (error) {
            throw sameRealm(error);
          }
        },
      ];
    }),
  );
  return { ...actual, ...wrapped };
});

const mockShowOpenDialog = jest.fn<
  Promise<{ canceled: boolean; filePaths: string[] }>,
  unknown[]
>(() => Promise.resolve({ canceled: true, filePaths: [] }));
jest.mock('electron', () => ({
  dialog: {
    showOpenDialog: (
      ...args: unknown[]
    ): Promise<{ canceled: boolean; filePaths: string[] }> =>
      mockShowOpenDialog(...args),
  },
  BrowserWindow: { fromWebContents: (): null => null },
}));

const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));
jest.mock('../shared-containers/publish/scheduler', () => ({
  getSharedContainerPublishScheduler: (): {
    scheduleWorkspace: () => Promise<void>;
  } => ({ scheduleWorkspace: (): Promise<void> => Promise.resolve() }),
}));

import { registerWorktreeAttachmentHandlers } from '../ipc/worktree-attachments';
import { registerWorkspaceItemHandlers } from '../ipc/workspace-items';
import {
  beginWorkspaceRegistryRead,
  publishWorkspaceRegistry,
} from '../lib/workspace-registry';
import { getWorkspacesRootDir } from '../lib/paths';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import { setDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { listAttachmentsInDir } from '../lib/agent-attachments';
import { setChatScopeSealedStorageForTesting } from '../lib/chat-scope-file-codec';
import { setWorkflowAssistantChatScopesAdmittedForTesting } from '../lib/resolve-worktree';
import {
  getWorkflowAttachmentStore,
  setWorkflowAttachmentOwnersForTesting,
  WORKFLOW_ATTACHMENT_MAX_BYTES,
} from '../pipeline-editor/workflow-attachments';
import {
  createWorkflowSealedStorage,
  type WorkflowVaultEncryptionPort,
} from '../pipeline-editor/workflow-sealed-storage';
import { PIPELINE_EDITOR_TOOL_REGISTRY } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import { toMcpToolResult } from '../mcp/canopy-route-tools';
import {
  createPipelineEditorToolRuntime,
  type PipelineEditorToolRuntime,
} from '../pipeline-editor/runtime';
import type { CanopyInjectedToolTextResult } from '../canopy-tools/core';
import type { DynamicToolCallResponse } from '@canopy/execution-engine/node/codex-runtime/generated/v2/DynamicToolCallResponse';
import { executePipelineEditorTool } from '../pipeline-editor/tool-executor';
import {
  buildPipelineEditorDynamicToolSpecs,
  handlePipelineEditorDynamicToolCall,
} from '../pipeline-editor/codex-dynamic-tools';
import {
  bindInMemoryAttachments,
  resolveWorkflowAttachmentRefs,
  workflowAttachmentNotice,
} from '../pipeline-editor/workflow-turn-attachments';
import { resolvePipelineEditorCwd } from '../pipeline-editor/chat-service';
import {
  WorkflowChatScopeAccessError,
  setWorkflowScopeOwnerSourcesForTesting,
} from '../pipeline-editor/workflow-scope-access';
import { createCoreWorkspaceItemsAdapter } from '../canopy-runtime/core-workspace-items-adapter';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE,
  LegacyPipelineEditorScopeReadOnlyError,
} from '../lib/legacy-pipeline-editor-scope';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type {
  ChatCommandResult,
  ChatStateCommandPort,
} from '@canopy/desktop-shared/types';
import {
  copyAttachmentFileToDir,
  listAttachments as listCoworkAttachments,
} from '../lib/standalone-workspace-files';

jest.setTimeout(30_000);

let dir: string;
let dataDir: string;
let sourceDir: string;
let originalDataDir: string | undefined;

let runtime: DesktopCanopyDispatcher | null = null;
const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.workspace.read', 'core.worktree.read'],
};

function registerHandlers(): void {
  runtime = createDesktopRuntime();
  setDesktopCanopyRuntime(runtime);
  const access = {
    dispatcher: runtime,
    resolveCaller: (): CanopyCallerDescriptor => caller,
  };
  registerWorktreeAttachmentHandlers(access);
  registerWorkspaceItemHandlers(access);
}

async function closeHandlers(): Promise<void> {
  setDesktopCanopyRuntime(null);
  await runtime?.shutdown();
}

const WORKSPACE_TYPES: ReadonlyArray<[string, WorkspaceType]> = [
  ['code-ws', 'single-repo'],
  ['multi-ws', 'multi-repo'],
  ['cowork-ws', 'cowork'],
  [STANDALONE_CHAT_PROJECT_ID, 'cowork'],
];

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'attachment-ipc-golden-')));
  dataDir = join(dir, 'data');
  sourceDir = join(dir, 'source');
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataDir;
  registerHandlers();
});

afterAll(async () => {
  await closeHandlers();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  publishWorkspaceRegistry(
    beginWorkspaceRegistryRead(getWorkspacesRootDir()),
    new Map(WORKSPACE_TYPES),
    new Map([
      ['cowork-ws', null],
      [STANDALONE_CHAT_PROJECT_ID, null],
    ]),
    { completeIndex: true },
  );
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(sourceDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });
  mockShowOpenDialog.mockReset();
  mockShowOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] });
});

function scrub(value: string): string {
  return value.split(dir).join('<root>');
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Host paths scrubbed and creation times checked, then replaced. */
function describeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(describeValue);
  if (typeof value === 'string') return scrub(value);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      key === 'createdAt' && typeof child === 'string' && ISO.test(child)
        ? '<createdAt>'
        : describeValue(child),
    ]),
  );
}

function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { thrown: String(error) };
  const code: unknown = 'code' in error ? error.code : undefined;
  return {
    name: error.name,
    message: scrub(error.message),
    ...(typeof code === 'string' ? { code } : {}),
  };
}

type Run = (
  request: unknown,
  event?: Partial<IpcMainInvokeEvent>,
) => Promise<Record<string, unknown>>;

async function ipc(
  channel: string,
  request: unknown,
  event: Partial<IpcMainInvokeEvent> = {},
): Promise<Record<string, unknown>> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`${channel} was not registered`);
  try {
    return { result: describeValue(await handler(event, request)) };
  } catch (error) {
    return { error: describeError(error) };
  }
}

const importWorktree: Run = (request, event) =>
  ipc(IPC_CHANNELS.worktreeImportAttachments, request, event);
const importItems: Run = (request, event) =>
  ipc(IPC_CHANNELS.workspaceAttachmentsImport, request, event);
const listItems = (request: unknown): Promise<Record<string, unknown>> =>
  ipc(IPC_CHANNELS.workspaceAttachmentsList, request);
const CHANNELS: ReadonlyArray<[string, Run]> = [
  ['worktree', importWorktree],
  ['workspace-items', importItems],
];

/** Every file under an attachments folder of the data root, with content. */
function attachmentFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      const name = relative(dataDir, path).split(sep);
      if (entry.isDirectory()) walk(path);
      else if (name.includes('attachments'))
        files[name.join('/')] = readFileSync(path, 'utf8');
    }
  };
  walk(dataDir);
  return files;
}

function source(name: string, content = `body of ${name}`): string {
  const path = join(sourceDir, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function bytes(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text));
}

/** A Cowork-style store seeded through the real import, plus a dot file. */
async function seedSharedStore(projectId: string): Promise<void> {
  const handler = mockHandlers.get(IPC_CHANNELS.workspaceAttachmentsImport);
  if (!handler) throw new Error('import was not registered');
  const response: unknown = await handler(
    {},
    { projectId, worktreeId: 'wt-1', filePaths: [source('one.txt', '1')] },
  );
  const attachments: unknown =
    typeof response === 'object' && response !== null
      ? Reflect.get(response, 'attachments')
      : undefined;
  const first: unknown = Array.isArray(attachments) ? attachments[0] : null;
  const path: unknown =
    typeof first === 'object' && first !== null
      ? Reflect.get(first, 'absolutePath')
      : undefined;
  if (typeof path !== 'string') throw new Error('seed import failed');
  writeFileSync(join(dirname(path), '.dot'), '..');
}

function filenames(listed: Record<string, unknown>): unknown {
  const { result } = listed;
  if (!Array.isArray(result)) return listed;
  return result
    .map((item: unknown): unknown =>
      typeof item === 'object' && item !== null
        ? Reflect.get(item, 'filename')
        : null,
    )
    .map(String)
    .sort();
}

const DESTINATIONS: ReadonlyArray<[string, string, string]> = [
  ['single-repo', 'code-ws', 'wt-1'],
  ['multi-repo', 'multi-ws', 'wt-1'],
  ['cowork', 'cowork-ws', 'wt-1'],
  ['standalone chat sentinel', STANDALONE_CHAT_PROJECT_ID, 'wt-1'],
  ['App Advisor', APP_ADVISOR_PROJECT_ID, 'entry-1'],
  ['app-managed plan explore', PLAN_EXPLORE_CHAT_PROJECT_ID, 'wt-1'],
  ['home draft', 'code-ws', 'home-draft'],
  ['unregistered workspace', 'ghost-ws', 'wt-1'],
];

describe('CAN-4105 attachment import IPC golden: destinations', () => {
  it.each(DESTINATIONS)(
    'imports a file and a clipboard item into a %s scope through both channels',
    async (_layout, projectId, worktreeId) => {
      const file = source('notes.txt');
      const clipboardItems = [{ filename: 'paste.png', data: bytes('png') }];
      const worktree = await importWorktree({
        projectId,
        worktreeId,
        filePaths: [file],
        clipboardItems,
      });
      const items = await importItems({
        projectId,
        worktreeId,
        filePaths: [file],
        clipboardItems,
      });
      expect({ worktree, items, files: attachmentFiles() }).toMatchSnapshot();
    },
  );
});

describe('CAN-4105 attachment import IPC golden: inputs', () => {
  it.each(CHANNELS)(
    'keeps file results before clipboard results on the %s channel',
    async (_channel, run) => {
      const result = await run({
        projectId: 'code-ws',
        worktreeId: 'wt-1',
        filePaths: [source('a.txt'), source('nested/b.md')],
        clipboardItems: [
          { filename: 'c.png', data: bytes('c') },
          { filename: 'd.txt', data: Buffer.from('d') },
        ],
      });
      expect({ result, files: attachmentFiles() }).toMatchSnapshot();
    },
  );

  it.each(CHANNELS)(
    'returns no attachments when the %s chooser is cancelled',
    async (_channel, run) => {
      const empty = await run({
        projectId: 'code-ws',
        worktreeId: 'wt-1',
        filePaths: [],
      });
      const emptyClipboard = await run({
        projectId: 'code-ws',
        worktreeId: 'wt-1',
        filePaths: [],
        clipboardItems: [],
      });
      expect({
        empty,
        emptyClipboard,
        dialogs: mockShowOpenDialog.mock.calls,
        files: attachmentFiles(),
      }).toMatchSnapshot();
    },
  );

  it.each(CHANNELS)(
    'imports the files picked in the %s chooser',
    async (_channel, run) => {
      const picked = [source('picked-1.txt'), source('picked-2.txt')];
      mockShowOpenDialog.mockResolvedValue({
        canceled: false,
        filePaths: picked,
      });
      const result = await run({
        projectId: 'multi-ws',
        worktreeId: 'wt-2',
        filePaths: [],
      });
      expect({
        result,
        dialogs: describeValue(mockShowOpenDialog.mock.calls),
        files: attachmentFiles(),
      }).toMatchSnapshot();
    },
  );

  it('skips the chooser when only clipboard items are sent', async () => {
    const result = await importWorktree({
      projectId: 'code-ws',
      worktreeId: 'wt-1',
      filePaths: [],
      clipboardItems: [{ filename: 'only.png', data: bytes('only') }],
    });
    expect({ result, dialogs: mockShowOpenDialog.mock.calls }).toEqual({
      result: {
        result: {
          attachments: [
            {
              filename: 'only.png',
              absolutePath:
                '<root>/data/workspaces/code-ws/attachments/wt-1/only.png',
              sizeBytes: 4,
            },
          ],
        },
      },
      dialogs: [],
    });
  });
});

describe('CAN-4105 attachment import IPC golden: names and sizes', () => {
  it.each(CHANNELS)(
    'keeps names, collisions and sizes on the %s channel',
    async (_channel, run) => {
      const existing = join(dataDir, 'workspaces/code-ws/attachments/wt-1');
      mkdirSync(existing, { recursive: true });
      writeFileSync(join(existing, 'taken.txt'), 'already here');
      writeFileSync(join(existing, 'taken-2.txt'), 'already here too');
      const result = await run({
        projectId: 'code-ws',
        worktreeId: 'wt-1',
        filePaths: [
          source('taken.txt', 'new'),
          source('My File (1).PNG'),
          source('résumé final.pdf'),
          source('README'),
          source('.env', 'SECRET=1'),
          source('empty.bin', ''),
          source(`${'é'.repeat(120)}.txt`),
          source('archive.tar.gz'),
        ],
        clipboardItems: [
          { filename: '', data: bytes('nameless') },
          { filename: '.png', data: bytes('dot') },
          { filename: 'empty.png', data: new Uint8Array() },
          { filename: `${'ü'.repeat(140)}.png`, data: bytes('long') },
        ],
      });
      expect({ result, files: attachmentFiles() }).toMatchSnapshot();
    },
  );

  it('numbers sequential duplicates on the workspace-items channel', async () => {
    const result = await importItems({
      projectId: 'code-ws',
      worktreeId: 'wt-1',
      filePaths: [source('first/x.txt', 'one'), source('second/x.txt', 'two')],
      clipboardItems: [
        { filename: 'x.txt', data: bytes('three') },
        { filename: 'x.txt', data: bytes('four') },
        // Cut to 255 UTF-8 bytes, and again around the collision suffix.
        { filename: `${'a'.repeat(300)}.png`, data: bytes('long one') },
        { filename: `${'a'.repeat(300)}.png`, data: bytes('long two') },
      ],
    });
    expect({ result, files: attachmentFiles() }).toMatchSnapshot();
  });

  it('numbers sequential Cowork duplicates on the workspace-items channel', async () => {
    const result = await importItems({
      projectId: 'cowork-ws',
      worktreeId: 'wt-1',
      filePaths: [source('first/x.txt', 'one'), source('second/x.txt', 'two')],
    });
    expect({ result, files: attachmentFiles() }).toMatchSnapshot();
  });
});

describe('CAN-4105 attachment import IPC golden: failures', () => {
  const unreadable =
    process.platform === 'win32' || process.getuid?.() === 0 ? it.skip : it;

  it.each(CHANNELS)(
    'rejects a missing source on the %s channel',
    async (_channel, run) => {
      const result = await run({
        projectId: 'code-ws',
        worktreeId: 'wt-1',
        filePaths: [join(sourceDir, 'missing.txt')],
      });
      expect({ result, files: attachmentFiles() }).toMatchSnapshot();
    },
  );

  it.each(CHANNELS)(
    'rejects a directory source on the %s channel',
    async (_channel, run) => {
      mkdirSync(join(sourceDir, 'folder'));
      const result = await run({
        projectId: 'code-ws',
        worktreeId: 'wt-1',
        filePaths: [join(sourceDir, 'folder')],
      });
      // The copy error differs by platform (ENOTSUP on macOS), so compare it
      // with the unchanged copy helper's own failure for the same paths.
      const reference = await copyAttachmentFileToDir(
        join(dataDir, 'workspaces/code-ws/attachments/wt-1'),
        join(sourceDir, 'folder'),
      ).then(
        () => ({ error: { thrown: 'copied' } }),
        (error: unknown) => ({ error: describeError(error) }),
      );
      expect(result).toEqual(reference);
      expect(attachmentFiles()).toEqual({});
    },
  );

  unreadable.each(CHANNELS)(
    'rejects an unreadable source on the %s channel',
    async (_channel, run) => {
      const file = source('locked.txt');
      chmodSync(file, 0o000);
      try {
        const result = await run({
          projectId: 'code-ws',
          worktreeId: 'wt-1',
          filePaths: [file],
        });
        expect({ result, files: attachmentFiles() }).toMatchSnapshot();
      } finally {
        chmodSync(file, 0o600);
      }
    },
  );

  it.each(CHANNELS)(
    'rejects an extension too long to fit on the %s channel',
    async (_channel, run) => {
      const result = await run({
        projectId: 'code-ws',
        worktreeId: 'wt-1',
        filePaths: [],
        clipboardItems: [
          { filename: `a.${'x'.repeat(260)}`, data: bytes('x') },
        ],
      });
      expect({ result, files: attachmentFiles() }).toMatchSnapshot();
    },
  );

  it.each(CHANNELS)(
    'removes a clipboard file whose write fails on the %s channel',
    async (_channel, run) => {
      const result = await run({
        projectId: 'code-ws',
        worktreeId: 'wt-1',
        filePaths: [],
        clipboardItems: [{ filename: 'broken.png', data: null }],
      });
      expect({ result, files: attachmentFiles() }).toMatchSnapshot();
    },
  );

  it('keeps earlier copies and skips later sources after a workspace-items failure', async () => {
    const result = await importItems({
      projectId: 'code-ws',
      worktreeId: 'wt-1',
      filePaths: [
        source('ok.txt'),
        join(sourceDir, 'missing.txt'),
        source('later.txt'),
      ],
      clipboardItems: [{ filename: 'after.png', data: bytes('after') }],
    });
    expect({ result, files: attachmentFiles() }).toMatchSnapshot();
  });

  it('keeps earlier copies when the last worktree source fails', async () => {
    const result = await importWorktree({
      projectId: 'code-ws',
      worktreeId: 'wt-1',
      filePaths: [source('ok.txt'), join(sourceDir, 'missing.txt')],
    });
    // The parallel base handler may reject before its sibling copy finishes.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect({ result, files: attachmentFiles() }).toMatchSnapshot();
  });

  it('refuses the read-only viewer on the workspace-items channel before the chooser', async () => {
    const result = await importItems({
      projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID,
      worktreeId: 'wt-1',
      filePaths: [],
    });
    expect({
      result,
      dialogs: mockShowOpenDialog.mock.calls,
      files: attachmentFiles(),
    }).toMatchSnapshot();
  });

  it.each(CHANNELS)(
    'pins invalid requests on the %s channel',
    async (_channel, run) => {
      const file = source('never.txt');
      const results = {
        missingPayload: await run(undefined),
        badProject: await run({
          projectId: 'Bad_Id',
          worktreeId: 'wt-1',
          filePaths: [file],
        }),
        emptyWorktree: await run({
          projectId: 'code-ws',
          worktreeId: '',
          filePaths: [file],
        }),
        numericProject: await run({
          projectId: 42,
          worktreeId: 'wt-1',
          filePaths: [file],
        }),
        missingFilePaths: await run({
          projectId: 'code-ws',
          worktreeId: 'wt-1',
        }),
        nonStringPath: await run({
          projectId: 'code-ws',
          worktreeId: 'wt-1',
          filePaths: [7],
        }),
      };
      expect({
        results,
        dialogs: mockShowOpenDialog.mock.calls,
        files: attachmentFiles(),
      }).toMatchSnapshot();
    },
  );
});

describe('CAN-4105 attachment list golden', () => {
  it('lists a worktree store like the shared directory reader', async () => {
    const store = join(dataDir, 'workspaces/code-ws/attachments/wt-1');
    mkdirSync(join(store, 'portal-0001'), { recursive: true });
    writeFileSync(join(store, 'a.txt'), 'a');
    writeFileSync(join(store, '.hidden'), 'hidden');
    writeFileSync(join(store, 'portal-0001', 'inner.txt'), 'inner');
    writeFileSync(join(store, 'b.png'), 'bb');
    const listed = await listItems({
      projectId: 'code-ws',
      worktreeId: 'wt-1',
    });
    expect(listed).toEqual({
      result: describeValue(await listAttachmentsInDir(store)),
    });
    expect(filenames(listed)).toEqual(['a.txt', 'b.png']);
  });

  it.each([
    ['cowork', 'cowork-ws'],
    ['App Advisor', APP_ADVISOR_PROJECT_ID],
  ])('lists a %s store with dot files, newest first', async (_name, id) => {
    await seedSharedStore(id);
    const listed = await listItems({ projectId: id, worktreeId: 'wt-9' });
    const expected = (await listCoworkAttachments(id))
      .map((meta) => ({
        filename: meta.filename,
        absolutePath: meta.absolutePath,
        sizeBytes: meta.sizeBytes ?? 0,
        createdAt: meta.createdAt,
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    expect(listed).toEqual({ result: describeValue(expected) });
    expect(filenames(listed)).toEqual(['.dot', 'one.txt']);
    expect(listed).toMatchSnapshot();
  });

  it('lists what both import channels wrote into one code worktree', async () => {
    await importWorktree({
      projectId: 'multi-ws',
      worktreeId: 'wt-1',
      filePaths: [source('composer.txt')],
    });
    await importItems({
      projectId: 'multi-ws',
      worktreeId: 'wt-1',
      filePaths: [source('activity.txt')],
    });
    const listed = await listItems({
      projectId: 'multi-ws',
      worktreeId: 'wt-1',
    });
    expect(filenames(listed)).toEqual(['activity.txt', 'composer.txt']);
  });

  it('pins empty, missing and invalid list requests', async () => {
    mkdirSync(join(dataDir, 'workspaces/code-ws/attachments/empty'), {
      recursive: true,
    });
    expect({
      empty: await listItems({ projectId: 'code-ws', worktreeId: 'empty' }),
      missing: await listItems({ projectId: 'code-ws', worktreeId: 'none' }),
      coworkMissing: await listItems({
        projectId: 'cowork-ws',
        worktreeId: 'wt-1',
      }),
      badProject: await listItems({ projectId: 'Bad_Id', worktreeId: 'wt-1' }),
      badWorktree: await listItems({ projectId: 'code-ws', worktreeId: 42 }),
      missingPayload: await listItems(undefined),
    }).toMatchSnapshot();
  });
});

// CAN-8244 phase 01e3: a workflow assistant scope's attachments are sealed
// `.cwfblob` records in their own store, bound to the scope's pinned owner,
// and no byte or name of them reaches disk in plaintext.
describe('CAN-8244 workflow assistant scope attachments', () => {
  const SECRET_BODY = 'org-secret-attachment-body';
  const SECRET_NAME = 'org-secret-attachment-name';
  const SECRET_PASTE = 'org-secret-pasted-bytes';
  const SCOPE = 'wf-0b5f1d2e-7a64-4c1e-9d3a-2f8e6b4c1a90';
  const OTHER_SCOPE = 'wf-5c2a9e1b-3d47-4f80-b6e2-9a1c7d3e5f02';
  const BLOB = /^[0-9a-f-]{36}\.cwfblob$/;
  const encryption: WorkflowVaultEncryptionPort = {
    assertCanRead: (): void => undefined,
    assertCanWrite: (): void => undefined,
    encrypt: (text: string): Buffer =>
      Buffer.from(Buffer.from(text, 'utf8').toString('base64'), 'latin1'),
    decrypt: (ciphertext: Buffer): string =>
      Buffer.from(ciphertext.toString('latin1'), 'base64').toString('utf8'),
  };
  let owners: Record<string, string>;

  beforeEach(() => {
    owners = { [SCOPE]: 'owner-a', [OTHER_SCOPE]: 'owner-b' };
    setChatScopeSealedStorageForTesting(
      createWorkflowSealedStorage({
        keysFilePath: join(dir, 'keys', 'workflow-vault-keys-v1.bin'),
        encryption,
      }),
    );
    setWorkflowAttachmentOwnersForTesting((scopeId) =>
      Promise.resolve(owners[scopeId] ?? null),
    );
    // Phase 01f2: both scopes belong to the selected owner unless a test
    // says otherwise.
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: () => Promise.resolve({ kind: 'personal' }),
      selectedOwner: () => Promise.resolve({ kind: 'personal' }),
    });
  });

  afterEach(() => {
    setWorkflowAssistantChatScopesAdmittedForTesting(true);
    setWorkflowAttachmentOwnersForTesting(null);
    setWorkflowScopeOwnerSourcesForTesting(null);
    setChatScopeSealedStorageForTesting(null);
    rmSync(join(dir, 'keys'), { recursive: true, force: true });
  });

  /** Every file under the data root, relative, with its bytes. */
  function dataFiles(): Map<string, Buffer> {
    const files = new Map<string, Buffer>();
    const walk = (current: string): void => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const path = join(current, entry.name);
        if (entry.isDirectory()) walk(path);
        else files.set(relative(dataDir, path), readFileSync(path));
      }
    };
    walk(dataDir);
    return files;
  }

  function expectNoPlaintext(): void {
    for (const [path, content] of dataFiles())
      for (const secret of [SECRET_BODY, SECRET_NAME, SECRET_PASTE]) {
        expect(path).not.toContain(secret);
        expect(content.includes(Buffer.from(secret))).toBe(false);
      }
  }

  function field(value: unknown, key: string): unknown {
    return typeof value === 'object' && value !== null
      ? Reflect.get(value, key)
      : undefined;
  }

  function blobDir(scopeId: string): string {
    return join(dataDir, 'workflow-assistant-attachments-v1', scopeId);
  }

  function importInto(
    run: Run,
    scopeId = SCOPE,
  ): Promise<Record<string, unknown>> {
    return run({
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: scopeId,
      filePaths: [source(`${SECRET_NAME}.txt`, SECRET_BODY)],
      clipboardItems: [
        { filename: `${SECRET_NAME}-paste.png`, data: bytes(SECRET_PASTE) },
      ],
    });
  }

  it.each(CHANNELS)(
    'refuses an import into the read-only legacy Pipeline Editor scope on the %s channel (phase 01g3)',
    async (_channel, run) => {
      const result = await importInto(run, PIPELINE_EDITOR_WORKTREE_ID);
      expect(Object.keys(result)).toEqual(['error']);
      expect(result.error).toMatchObject({
        name: 'LegacyPipelineEditorScopeReadOnlyError',
      });
      expect([...dataFiles().keys()]).toEqual([]);
    },
  );

  it('refuses a direct core.workspace.item.import into the read-only legacy Pipeline Editor scope with a typed readOnlyScope error (phase 01g3)', async () => {
    const dispatcher = runtime;
    if (!dispatcher) throw new Error('runtime was not created');
    let caught: unknown;
    try {
      await dispatcher.instruction(
        'core.workspace.item.import',
        {
          workspaceId: PIPELINE_EDITOR_PROJECT_ID,
          worktreeId: PIPELINE_EDITOR_WORKTREE_ID,
          kind: 'attachment',
          sources: [
            { kind: 'host', handle: 'h-00000000000000000000000000000000' },
          ],
        },
        {
          caller: { ...caller, grants: [CORE_WORKSPACE_ITEM_GRANTS.write] },
          metadata: { idempotencyKey: 'legacy-read-only-direct' },
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CanopyOperationError);
    if (caught instanceof CanopyOperationError) {
      expect(caught.payload).toEqual({
        kind: 'failed_precondition',
        code: 'core.workspace.item.readOnlyScope',
        message: LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE,
        retry: { kind: 'never' },
      });
      expect(caught.runtimeCause).toBeInstanceOf(
        LegacyPipelineEditorScopeReadOnlyError,
      );
    }
    expect([...dataFiles().keys()]).toEqual([]);
  });

  it.each(CHANNELS)(
    'refuses a workflow assistant scope on the %s channel while the scopes are not admitted',
    async (_channel, run) => {
      setWorkflowAssistantChatScopesAdmittedForTesting(false);
      const result = await importInto(run);
      expect(Object.keys(result)).toEqual(['error']);
      expect(result.error).toMatchObject({
        name: 'WorkflowAssistantChatScopeUnavailableError',
      });
      expect([...dataFiles().keys()]).toEqual([]);
    },
  );

  it.each(CHANNELS)(
    'seals a file and a clipboard item imported on the %s channel',
    async (_channel, run) => {
      const result = await importInto(run);
      const files = [...dataFiles().keys()].sort();
      expect(files).toHaveLength(2);
      for (const file of files) {
        const [root, scopeId, name] = file.split(sep);
        expect([root, scopeId]).toEqual([
          'workflow-assistant-attachments-v1',
          SCOPE,
        ]);
        expect(name).toMatch(BLOB);
      }
      expectNoPlaintext();
      // The payload shows the sealed original names, opened in memory.
      const attachments: unknown = Reflect.get(
        result.result ?? {},
        'attachments',
      );
      const shown = (Array.isArray(attachments) ? attachments : []).map(
        (item: unknown) => ({
          filename: field(item, 'filename'),
          absolutePath: String(field(item, 'absolutePath')),
          sizeBytes: field(item, 'sizeBytes'),
        }),
      );
      expect(
        shown.map(({ filename, sizeBytes }) => ({ filename, sizeBytes })),
      ).toEqual([
        { filename: `${SECRET_NAME}.txt`, sizeBytes: SECRET_BODY.length },
        {
          filename: `${SECRET_NAME}-paste.png`,
          sizeBytes: SECRET_PASTE.length,
        },
      ]);
      for (const { absolutePath } of shown)
        expect(absolutePath).toMatch(
          new RegExp(
            `^<root>/data/workflow-assistant-attachments-v1/${SCOPE}/[0-9a-f-]{36}\\.cwfblob$`,
          ),
        );
      const listed = await listItems({
        projectId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: SCOPE,
      });
      expect(filenames(listed)).toEqual([
        `${SECRET_NAME}-paste.png`,
        `${SECRET_NAME}.txt`,
      ]);
      const store = getWorkflowAttachmentStore();
      const read = await Promise.all(
        (await store.list(SCOPE)).map((entry) => store.read(SCOPE, entry.name)),
      );
      expect(
        read.map((entry) => ({
          name: entry?.metadata.originalFilename,
          mimeType: entry?.metadata.mimeType,
          body: entry?.bytes.toString('utf8'),
        })),
      ).toEqual(
        expect.arrayContaining([
          {
            name: `${SECRET_NAME}.txt`,
            mimeType: 'text/plain',
            body: SECRET_BODY,
          },
          {
            name: `${SECRET_NAME}-paste.png`,
            mimeType: 'image/png',
            body: SECRET_PASTE,
          },
        ]),
      );
    },
  );

  it('binds each record to its scope owner, blob and part', async () => {
    await importInto(importWorktree);
    const store = getWorkflowAttachmentStore();
    const [first, second] = await store.list(SCOPE);
    expect(await store.read(SCOPE, first.name)).not.toBeNull();

    // Another owner pinned to the scope opens nothing.
    owners[SCOPE] = 'owner-c';
    expect(await store.list(SCOPE)).toEqual([]);
    expect(await store.read(SCOPE, first.name)).toBeNull();
    owners[SCOPE] = 'owner-a';

    // A record moved into another scope opens nothing there.
    mkdirSync(blobDir(OTHER_SCOPE), { recursive: true });
    writeFileSync(
      join(blobDir(OTHER_SCOPE), first.name),
      readFileSync(join(blobDir(SCOPE), first.name)),
    );
    expect(await store.list(OTHER_SCOPE)).toEqual([]);

    // A record renamed to another blob id opens nothing.
    const renamed = `${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}.cwfblob`;
    writeFileSync(
      join(blobDir(SCOPE), renamed),
      readFileSync(join(blobDir(SCOPE), first.name)),
    );
    expect(await store.readMetadata(SCOPE, renamed)).toBeNull();

    // One record's content after another's metadata opens nothing.
    const split = (name: string): { meta: Buffer; content: Buffer } => {
      const file = readFileSync(join(blobDir(SCOPE), name));
      const end = 4 + file.readUInt32BE();
      return { meta: file.subarray(0, end), content: file.subarray(end) };
    };
    writeFileSync(
      join(blobDir(SCOPE), first.name),
      Buffer.concat([split(first.name).meta, split(second.name).content]),
    );
    expect(await store.readMetadata(SCOPE, first.name)).not.toBeNull();
    expect(await store.read(SCOPE, first.name)).toBeNull();

    // A record's own content envelope never opens as its metadata, even when
    // the pasted bytes are shaped like metadata.
    const forged = JSON.stringify({
      originalFilename: 'forged.txt',
      mimeType: 'text/plain',
      createdAt: '2026-01-01T00:00:00.000Z',
      sizeBytes: 1,
    });
    await importWorktree({
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: OTHER_SCOPE,
      filePaths: [],
      clipboardItems: [{ filename: 'shaped.json', data: bytes(forged) }],
    });
    const [shaped] = (await store.list(OTHER_SCOPE)).filter(
      (entry) => entry.sizeBytes === forged.length,
    );
    const shapedPath = join(blobDir(OTHER_SCOPE), shaped.name);
    const shapedFile = readFileSync(shapedPath);
    const content = shapedFile.subarray(4 + shapedFile.readUInt32BE());
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(content.byteLength);
    writeFileSync(shapedPath, Buffer.concat([prefix, content, content]));
    expect(await store.readMetadata(OTHER_SCOPE, shaped.name)).toBeNull();

    // Names outside the blob shape never resolve to a path.
    expect(await store.read(SCOPE, '../escape.cwfblob')).toBeNull();
    expect(() => store.blobPath(SCOPE, '../escape.cwfblob')).toThrow();

    // A scope with no pinned owner takes no import.
    owners = {};
    const refused = await importInto(importWorktree);
    expect(Object.keys(refused)).toEqual(['error']);
    expect(refused.error).toMatchObject({
      name: 'WorkflowAttachmentScopeUnavailableError',
    });
  });

  it('reads back an attachment at the size bound and refuses a larger one', async () => {
    const atBound = Buffer.alloc(WORKFLOW_ATTACHMENT_MAX_BYTES, 7);
    writeFileSync(join(sourceDir, 'at-bound.bin'), atBound);
    writeFileSync(
      join(sourceDir, 'over-bound.bin'),
      Buffer.alloc(WORKFLOW_ATTACHMENT_MAX_BYTES + 1, 7),
    );
    const request = (name: string): unknown => ({
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: SCOPE,
      filePaths: [join(sourceDir, name)],
    });
    const over = await importWorktree(request('over-bound.bin'));
    expect(over.error).toMatchObject({
      name: 'WorkflowAttachmentTooLargeError',
    });
    expect([...dataFiles().keys()]).toEqual([]);
    expect(Object.keys(await importWorktree(request('at-bound.bin')))).toEqual([
      'result',
    ]);
    const store = getWorkflowAttachmentStore();
    const [entry] = await store.list(SCOPE);
    const read = await store.read(SCOPE, entry.name);
    expect(read?.metadata.sizeBytes).toBe(WORKFLOW_ATTACHMENT_MAX_BYTES);
    expect(read?.bytes.equals(atBound)).toBe(true);
  });

  it('reads back an attachment whose extension names an object property', async () => {
    await importWorktree({
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: SCOPE,
      filePaths: [],
      clipboardItems: [
        { filename: 'notes.constructor', data: bytes('a') },
        { filename: 'notes.__proto__', data: bytes('b') },
      ],
    });
    const store = getWorkflowAttachmentStore();
    const read = await Promise.all(
      (await store.list(SCOPE)).map((entry) => store.read(SCOPE, entry.name)),
    );
    expect(
      read
        .map((entry) => [
          entry?.metadata.originalFilename,
          entry?.metadata.mimeType,
        ])
        .sort(),
    ).toEqual([
      ['notes.__proto__', 'application/octet-stream'],
      ['notes.constructor', 'application/octet-stream'],
    ]);
  });

  // Phase 01e4: a turn names its sealed attachments by blob id, and the
  // provider reads each through the turn-bound ReadWorkflowAttachment tool,
  // in memory, from an isolated empty home.
  it('delivers sealed attachments in memory to both harnesses through the turn-bound tool', async () => {
    const PNG = Buffer.from(`png-${SECRET_PASTE}`);
    const imported = await importWorktree({
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: SCOPE,
      filePaths: [source(`${SECRET_NAME}.txt`, SECRET_BODY)],
      clipboardItems: [{ filename: 'diagram.png', data: new Uint8Array(PNG) }],
    });
    const listed: unknown = field(imported.result, 'attachments');
    const paths = (Array.isArray(listed) ? listed : []).map((item: unknown) =>
      // The payload host paths are scrubbed; map them back.
      String(field(item, 'absolutePath')).replace('<root>', dir),
    );
    const store = getWorkflowAttachmentStore();
    const refs = await resolveWorkflowAttachmentRefs(SCOPE, paths, store);
    expect(refs.map(({ filename, mimeType }) => [filename, mimeType])).toEqual([
      [`${SECRET_NAME}.txt`, 'text/plain'],
      ['diagram.png', 'image/png'],
    ]);
    const [textRef, imageRef] = refs;
    expect(workflowAttachmentNotice(refs, 'ReadWorkflowAttachment')).toContain(
      `blobId ${textRef.blobId}`,
    );

    // Only this scope's sealed records resolve; a plaintext path never does.
    await expect(
      resolveWorkflowAttachmentRefs(OTHER_SCOPE, paths, store),
    ).rejects.toThrow('not a sealed attachment of this workflow chat');
    await expect(
      resolveWorkflowAttachmentRefs(SCOPE, [source('plain.txt')], store),
    ).rejects.toThrow('not a sealed attachment of this workflow chat');

    const runtimeFor = (
      chatId: string,
      worktreeId = SCOPE,
    ): PipelineEditorToolRuntime =>
      createPipelineEditorToolRuntime(
        { getMainWindow: () => null },
        {
          projectId: PIPELINE_EDITOR_PROJECT_ID,
          worktreeId,
          chatId,
          providerType: 'claude',
        },
      );
    const runtime = runtimeFor('chat-1');
    expect(
      runtimeFor('chat-1', PIPELINE_EDITOR_WORKTREE_ID).workflowAttachments,
    ).toBeUndefined();
    const read = (
      blobId: string,
      on = runtime,
    ): Promise<CanopyInjectedToolTextResult> =>
      executePipelineEditorTool('workflow_attachment_read', { blobId }, on);

    // Nothing is readable before a turn of this chat attaches it.
    expect(await read(textRef.blobId)).toMatchObject({ isError: true });
    expect(() => bindInMemoryAttachments(undefined, 'turn-1', refs)).toThrow(
      'need a workflow assistant session',
    );
    bindInMemoryAttachments(runtime.workflowAttachments, 'turn-1', refs);

    // Claude: the MCP result carries the text and the image.
    const claudeText = toMcpToolResult(await read(textRef.blobId));
    expect(claudeText.isError).toBeUndefined();
    expect(JSON.stringify(claudeText.content)).toContain(SECRET_BODY);
    const claudeImage = toMcpToolResult(await read(imageRef.blobId));
    expect(claudeImage.content).toContainEqual({
      type: 'image',
      mimeType: 'image/png',
      data: PNG.toString('base64'),
    });

    // Codex: the dynamic tool result carries the text and the image.
    const codexCall = (blobId: string): Promise<DynamicToolCallResponse> =>
      handlePipelineEditorDynamicToolCall(
        {
          threadId: 'thread-1',
          turnId: 'turn-1',
          callId: `call-${blobId}`,
          namespace: null,
          tool: PIPELINE_EDITOR_TOOL_REGISTRY.workflow_attachment_read
            .codexToolName,
          arguments: { blobId },
        },
        runtime,
      );
    const codexText = await codexCall(textRef.blobId);
    expect(codexText.success).toBe(true);
    expect(JSON.stringify(codexText.contentItems)).toContain(SECRET_BODY);
    expect((await codexCall(imageRef.blobId)).contentItems).toContainEqual({
      type: 'inputImage',
      imageUrl: `data:image/png;base64,${PNG.toString('base64')}`,
    });

    // Another chat's turn, or another scope, reads nothing.
    expect(await read(textRef.blobId, runtimeFor('chat-2'))).toMatchObject({
      isError: true,
    });
    const otherScope = runtimeFor('chat-1', OTHER_SCOPE);
    bindInMemoryAttachments(otherScope.workflowAttachments, 'turn-1', refs);
    expect(await read(textRef.blobId, otherScope)).toMatchObject({
      isError: true,
    });

    // The tool is listed only in a workflow scope.
    const listedTools = (worktreeId: string): string[] =>
      buildPipelineEditorDynamicToolSpecs({
        interfaceTools: [],
        scope: { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId },
      }).map((spec) => spec.name);
    const codexName =
      PIPELINE_EDITOR_TOOL_REGISTRY.workflow_attachment_read.codexToolName;
    expect(listedTools(SCOPE)).toContain(codexName);
    expect(listedTools(PIPELINE_EDITOR_WORKTREE_ID)).not.toContain(codexName);

    // The provider runs in the scope's own empty home.
    const home = await resolvePipelineEditorCwd(SCOPE);
    expect(home).toBe(join(dataDir, 'workflow-assistant-homes-v1', SCOPE));
    expect(readdirSync(home)).toEqual([]);
    expect(statSync(home).mode & 0o777).toBe(0o700);

    // Nothing decrypted reached the disk.
    expectNoPlaintext();
    for (const [, content] of dataFiles())
      expect(content.includes(PNG)).toBe(false);
  });

  // Phase 01f1: every core.chat.* adapter reaches chat state through the
  // port guarded per workflow scope; message sends are one such route.
  it('refuses another owner on the core.chat.* message route, reads and events stream of a workflow scope', async () => {
    let current: WorkspaceContext = { kind: 'personal' };
    const orgAOwner: WorkspaceContext = {
      kind: 'organization',
      organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
    };
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: () => Promise.resolve(orgAOwner),
      selectedOwner: () => Promise.resolve(current),
    });
    const commands: string[] = [];
    const reads: string[] = [];
    const unused = (): Promise<never> => Promise.reject(new Error('unused'));
    const fake: ChatStateCommandPort = {
      searchTranscript: unused,
      getState: (request): Promise<never> => {
        reads.push(`state:${request.worktreeId}`);
        return unused();
      },
      getTranscriptPage: unused,
      readToolOutput: unused,
      readVisual: unused,
      command: (request): Promise<ChatCommandResult> => {
        commands.push(request.commandId);
        return Promise.resolve({
          commandId: request.commandId,
          revision: 1,
          outcome: 'applied',
        });
      },
      subscribe: () => () => undefined,
    };
    const guardedRuntime = createDesktopRuntime({
      chatCommandPort: fake,
      getChatStatePort: () => fake,
      chatDirectoryHost: {
        readTabs: (_projectId, worktreeId): Promise<never> => {
          reads.push(`tabs:${worktreeId}`);
          return unused();
        },
        readArchives: (_projectId, worktreeId): Promise<never> => {
          reads.push(`archives:${worktreeId}`);
          return unused();
        },
      },
    });
    const readerCaller: CanopyCallerDescriptor = {
      ...caller,
      grants: ['core.chat.read'],
    };
    const workflowScope = {
      workspaceId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: SCOPE,
    };
    const send = (id: string): Promise<unknown> =>
      guardedRuntime.instruction(
        'core.chat.message.send',
        {
          scope: { workspaceId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: SCOPE },
          commandId: id,
          chatId: 'chat-1',
          messageId: `message-${id}`,
          text: 'hello',
          _meta: { idempotencyKey: id },
        },
        {
          caller: { ...caller, grants: ['core.chat.write'] },
          metadata: { idempotencyKey: id },
        },
      );
    try {
      // Portable callers see a generic failure; the cause is the refusal.
      const refused: unknown = await send('send-1').catch(
        (error: unknown) => error,
      );
      expect(field(refused, 'runtimeCause')).toBeInstanceOf(
        WorkflowChatScopeAccessError,
      );
      expect(commands).toEqual([]);
      // Snapshot and directory reads of the scope are refused the same way.
      const guardedReads: Array<() => Promise<unknown>> = [
        () =>
          guardedRuntime.query(
            'core.chat.snapshot.get',
            { scope: workflowScope },
            { caller: readerCaller },
          ),
        () =>
          guardedRuntime.query(
            'core.chat.directory.list',
            { scope: workflowScope },
            { caller: readerCaller },
          ),
      ];
      for (const read of guardedReads) {
        const readRefused: unknown = await read().catch(
          (error: unknown) => error,
        );
        expect(field(readRefused, 'runtimeCause')).toBeInstanceOf(
          WorkflowChatScopeAccessError,
        );
      }
      expect(reads).toEqual([]);
      // So is the scope's core.chat.events stream.
      const handle = await guardedRuntime.openStream(
        'core.chat.events',
        {
          scope: { projectId: PIPELINE_EDITOR_PROJECT_ID, worktreeId: SCOPE },
          cursor: null,
        },
        { caller: readerCaller },
      );
      const first = await handle.frames[Symbol.asyncIterator]().next();
      handle.close();
      expect(first.value).toMatchObject({
        kind: 'end',
        outcome: 'error',
        error: {
          details: { diagnostic: { name: 'WorkflowChatScopeAccessError' } },
        },
      });
      current = orgAOwner;
      await expect(send('send-2')).resolves.toMatchObject({
        outcome: 'applied',
      });
      expect(commands).toEqual(['send-2']);
    } finally {
      setWorkflowScopeOwnerSourcesForTesting(null);
      await guardedRuntime.shutdown();
    }
  });

  it('checks the pinned owner before replaying a workflow attachment import', async () => {
    const orgAOwner: WorkspaceContext = {
      kind: 'organization',
      organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
    };
    let current: WorkspaceContext = orgAOwner;
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: () => Promise.resolve(orgAOwner),
      selectedOwner: () => Promise.resolve(current),
    });
    const importItem =
      createCoreWorkspaceItemsAdapter().instructions[
        'core.workspace.item.import'
      ];
    const context: CanopyHandlerContext = {
      requestId: 'request-1',
      caller: { ...caller, grants: ['core.workspace.item.write'] },
      metadata: { idempotencyKey: 'import-1' },
      signal: new AbortController().signal,
    };
    // An unknown handle copies nothing; its outcome is still the receipt a
    // replay of the same key returns.
    const params = {
      workspaceId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: SCOPE,
      kind: 'attachment' as const,
      sources: [{ kind: 'host' as const, handle: 'unknown-handle' }],
    };
    try {
      await expect(importItem(params, context)).resolves.toMatchObject({
        outcomes: [{ status: 'failed' }],
      });
      current = { kind: 'personal' };
      await expect(importItem(params, context)).rejects.toBeInstanceOf(
        WorkflowChatScopeAccessError,
      );
    } finally {
      setWorkflowScopeOwnerSourcesForTesting(null);
    }
  });

  it('lists and imports workflow attachments only for the pinned owner', async () => {
    await importInto(importWorktree);
    setWorkflowScopeOwnerSourcesForTesting({
      pinnedOwner: () =>
        Promise.resolve({
          kind: 'organization',
          organizationId: '3f9a1c2e-5b7d-4e8f-a1b2-c3d4e5f60718',
        }),
      selectedOwner: () => Promise.resolve({ kind: 'personal' }),
    });
    const before = [...dataFiles().keys()].sort();
    const listed = await listItems({
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: SCOPE,
    });
    expect(Object.keys(listed)).toEqual(['error']);
    const refused = await importInto(importItems);
    expect(Object.keys(refused)).toEqual(['error']);
    // Nothing was written for another owner.
    expect([...dataFiles().keys()].sort()).toEqual(before);
  });

  it('never copies a sealed attachment out of its scope', async () => {
    await importInto(importWorktree);
    const dispatcher = runtime;
    if (!dispatcher) throw new Error('runtime was not created');
    const listed = await dispatcher.query(
      'core.workspace.item.list',
      {
        workspaceId: PIPELINE_EDITOR_PROJECT_ID,
        worktreeId: SCOPE,
        kinds: ['attachment'],
        cursor: null,
        limit: 50,
      },
      { caller: { ...caller, grants: [CORE_WORKSPACE_ITEM_GRANTS.read] } },
    );
    const itemId = listed.items[0]?.itemId;
    if (!itemId) throw new Error('no sealed item listed');
    const copyInto = (
      workspaceId: string,
      worktreeId: string,
      key: string,
    ): Promise<unknown> =>
      dispatcher.instruction(
        'core.workspace.item.import',
        {
          workspaceId,
          worktreeId,
          kind: 'attachment',
          sources: [{ kind: 'item', itemId }],
        },
        {
          caller: {
            ...caller,
            grants: [
              CORE_WORKSPACE_ITEM_GRANTS.read,
              CORE_WORKSPACE_ITEM_GRANTS.write,
            ],
          },
          metadata: { idempotencyKey: key },
        },
      );
    const toPlaintext = await copyInto('code-ws', 'wt-1', 'copy-plain');
    const toOtherScope = await copyInto(
      PIPELINE_EDITOR_PROJECT_ID,
      OTHER_SCOPE,
      'copy-other',
    );
    const withinScope = await copyInto(
      PIPELINE_EDITOR_PROJECT_ID,
      SCOPE,
      'copy-same',
    );
    const status = (result: unknown): unknown => {
      const outcomes = field(result, 'outcomes');
      return Array.isArray(outcomes)
        ? outcomes.map((outcome: unknown): unknown => field(outcome, 'status'))
        : result;
    };
    expect({
      toPlaintext: status(toPlaintext),
      toOtherScope: status(toOtherScope),
      withinScope: status(withinScope),
    }).toEqual({
      toPlaintext: ['failed'],
      toOtherScope: ['failed'],
      withinScope: ['imported'],
    });
    expect(attachmentFiles()).toEqual({});
    expect(await getWorkflowAttachmentStore().list(OTHER_SCOPE)).toEqual([]);
    expect(await getWorkflowAttachmentStore().list(SCOPE)).toHaveLength(3);
    expectNoPlaintext();
  });
});
