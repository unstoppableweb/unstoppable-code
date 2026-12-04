/**
 * CAN-4735: the daemon reads a scope's annotations from the same state file
 * Electron main reads and projects them over the same file roots. Over one
 * real data root with single-repo, multi-repo and Cowork records, Electron
 * main's annotation operations and the daemon's read module answer
 * `core.annotation.document.get`, `core.annotation.thread.get` and
 * `core.annotation.thread.list` with byte-equal JSON: a document in a root, a
 * file with no document yet, a visible thread, an unknown thread and the open
 * threads, including a file outside every root, which both project to the
 * same host handle.
 */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as paths from 'node:path';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import {
  createFilesystemScopeResolver,
  readNativeRootIdentity,
} from '@canopy/core-runtime/node';
import {
  createCoreAnnotationReadModule,
  createDaemonAnnotationReadHost,
} from '@canopy/core-runtime/node/annotations/daemon-annotation-reads';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  type AnnotationFileRef,
  type AnnotationScope,
} from '@canopy/protocol/canopy-core';
import {
  COWORK_WORKSPACE_FILE_ROOT_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/protocol/ui-labels';

jest.mock('../lib/desktop-telemetry', () => ({
  recordWorkspaceCrudTelemetry: jest.fn(),
  recordWorktreeCrudTelemetry: jest.fn(),
}));

import { getDesktopAnnotationOperations } from '../canopy-runtime/core-annotation-adapter';
import { installDesktopWorktreeRowSource } from '../lib/paths';
import { registerWorkspaceTypes } from '../lib/workspace-registry';
import {
  seedFilesystemRecords,
  WORKTREE_IDS,
  worktreeHome,
} from '../../../../core-daemon/src/__tests__/filesystem-fixtures';

jest.setTimeout(30_000);

let dataRoot: string;
let originalDataDir: string | undefined;
let uninstallRowSource: () => void;
let daemonModule: ReturnType<typeof createCoreAnnotationReadModule>;

const context = {
  requestId: 'annotation-reads-daemon-golden',
  caller: {
    principalId: 'local-desktop-user',
    clientInstanceId: 'annotation-reads-daemon-golden',
    authorityId: 'local',
    interfaceKind: 'desktop',
    grants: ['core.annotation.read'],
  },
  metadata: {},
  signal: new AbortController().signal,
} as unknown as CanopyHandlerContext;

interface Fixture {
  scope: AnnotationScope;
  /** Where the scope's state file is, relative to the data root. */
  state: string;
  /** An annotated file in a root, and its root reference. */
  annotated: { hostPath: () => string; ref: AnnotationFileRef };
  /** A second root's file, annotated too. */
  second: { hostPath: () => string; ref: AnnotationFileRef };
  /** A file in a root that has no document. */
  empty: AnnotationFileRef;
}

const multiHome = (): string => worktreeHome(dataRoot, 'multi');
const coworkHome = (): string =>
  paths.join(dataRoot, 'workspaces', 'cowork', 'home');

const FIXTURES: Record<'single-repo' | 'multi-repo' | 'cowork', Fixture> = {
  'single-repo': {
    scope: { projectId: 'single', worktreeId: WORKTREE_IDS.single },
    state: 'workspaces/single/worktree-data/task/file-annotations.json',
    annotated: {
      hostPath: () =>
        paths.join(worktreeHome(dataRoot, 'single'), 'src', 'index.ts'),
      ref: { kind: 'root', rootId: 'single', path: 'src/index.ts' },
    },
    second: {
      hostPath: () =>
        paths.join(
          dataRoot,
          'workspaces',
          'single',
          'attachments',
          'task',
          'image.png',
        ),
      ref: { kind: 'root', rootId: 'attachments', path: 'image.png' },
    },
    empty: { kind: 'root', rootId: 'single', path: 'README.md' },
  },
  'multi-repo': {
    scope: { projectId: 'multi', worktreeId: WORKTREE_IDS.multi },
    state: 'workspaces/multi/worktree-data/task/file-annotations.json',
    annotated: {
      hostPath: () => paths.join(multiHome(), 'repos', 'api', 'index.ts'),
      ref: { kind: 'root', rootId: 'api', path: 'index.ts' },
    },
    second: {
      hostPath: () => paths.join(multiHome(), 'README.md'),
      ref: { kind: 'root', rootId: WORKSPACE_ROOT_REPO_ID, path: 'README.md' },
    },
    empty: { kind: 'root', rootId: 'api', path: 'missing.ts' },
  },
  cowork: {
    scope: { projectId: 'cowork', worktreeId: 'home' },
    state: 'workspaces/cowork/worktree-data/home/file-annotations.json',
    annotated: {
      hostPath: () => paths.join(coworkHome(), 'doc.md'),
      ref: {
        kind: 'root',
        rootId: COWORK_WORKSPACE_FILE_ROOT_ID,
        path: 'doc.md',
      },
    },
    second: {
      hostPath: () => paths.join(coworkHome(), '.canopy', 'notes', 'note.md'),
      ref: { kind: 'root', rootId: 'notes', path: 'note.md' },
    },
    empty: {
      kind: 'root',
      rootId: COWORK_WORKSPACE_FILE_ROOT_ID,
      path: 'x.md',
    },
  },
};

function thread(
  id: string,
  filePath: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    status: 'open',
    createdAt: '2026-12-01T00:00:00.000Z',
    anchorState: 'matched',
    anchor: { source: 'code', quote: 'line', filePath, lineStart: 2 },
    comments: [
      {
        id: `${id}-c`,
        author: 'user',
        body: 'Please check.',
        createdAt: '2026-12-01T00:00:01.000Z',
      },
    ],
    ...extra,
  };
}

async function writeState(fixture: Fixture): Promise<void> {
  const annotated = fixture.annotated.hostPath();
  const second = fixture.second.hostPath();
  // Outside every root: both hosts project it to the same host handle.
  const outside = paths.join(dataRoot, 'outside', 'notes.md');
  const target = paths.join(dataRoot, fixture.state);
  await mkdir(paths.dirname(target), { recursive: true });
  await writeFile(
    target,
    JSON.stringify({
      version: 1,
      files: [
        {
          filePath: annotated,
          revision: 4,
          annotations: [
            {
              id: 'annotation-1',
              repoId: 'repo',
              side: 'new',
              lineStart: 1,
              lineEnd: 3,
              kind: 'caution',
              title: 'Careful',
              body: 'This changes.',
              filePath: annotated,
            },
          ],
          commentThreads: [
            thread('thread-open', annotated),
            thread('thread-resolved', annotated, { status: 'resolved' }),
            // An annotation's draft thread is hidden from the agent reads.
            thread('thread-draft', annotated, {
              anchor: {
                source: 'code',
                quote: 'line',
                filePath: annotated,
                annotationId: 'annotation-1',
              },
              comments: [],
            }),
          ],
        },
        {
          filePath: second,
          revision: 1,
          annotations: [],
          commentThreads: [thread('thread-second', second)],
        },
        {
          filePath: outside,
          revision: 2,
          annotations: [],
          commentThreads: [thread('thread-outside', outside)],
        },
      ],
    }),
  );
}

/** The answer or the refusal, as JSON a caller of the query would see. */
async function outcome(read: () => Promise<unknown>): Promise<string> {
  try {
    return JSON.stringify({ answer: await read() });
  } catch (error) {
    if (!(error instanceof Error)) return JSON.stringify({ thrown: error });
    const payload: unknown = Reflect.get(error, 'payload');
    return JSON.stringify({
      name: error.name,
      message: error.message,
      payload,
    });
  }
}

type DaemonQuery = (params: unknown, context: CanopyHandlerContext) => unknown;

function daemonQuery(name: string): DaemonQuery {
  const handler: unknown = Reflect.get(daemonModule.handlers.queries, name);
  if (typeof handler !== 'function')
    throw new Error(`the daemon module serves no ${name}`);
  return (params, handlerContext): unknown => {
    const answer: unknown = Reflect.apply(handler, undefined, [
      params,
      handlerContext,
    ]);
    return answer;
  };
}

async function both(
  name:
    | 'core.annotation.document.get'
    | 'core.annotation.thread.get'
    | 'core.annotation.thread.list',
  params: Record<string, unknown> & { scope: AnnotationScope },
): Promise<{ desktop: string; daemon: string }> {
  const operations = getDesktopAnnotationOperations();
  const desktop = (): Promise<unknown> => {
    switch (name) {
      case 'core.annotation.document.get':
        return operations.getDocument({
          scope: params.scope,
          file: params.file as AnnotationFileRef,
        });
      case 'core.annotation.thread.get':
        return operations.getThread({
          scope: params.scope,
          threadId: String(params.threadId),
        });
      case 'core.annotation.thread.list':
        return operations.listThreads({ scope: params.scope });
    }
  };
  const daemon = daemonQuery(name);
  return {
    desktop: await outcome(desktop),
    daemon: await outcome(() => Promise.resolve(daemon(params, context))),
  };
}

beforeAll(async () => {
  dataRoot = await realpath(
    await mkdtemp(paths.join(tmpdir(), 'annotation-reads-golden-')),
  );
  await seedFilesystemRecords(dataRoot);
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataRoot;
  registerWorkspaceTypes(
    new Map([
      ['single', 'single-repo'],
      ['multi', 'multi-repo'],
      ['cowork', 'cowork'],
    ]),
  );
  uninstallRowSource = installDesktopWorktreeRowSource();
  for (const fixture of Object.values(FIXTURES)) await writeState(fixture);
  daemonModule = createCoreAnnotationReadModule(
    createDaemonAnnotationReadHost({
      dataRoot,
      resolveScope: await createFilesystemScopeResolver({
        canonicalDataRoot: dataRoot,
        authorityId: 'local',
        targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
        coworkManagedDirName: '.canopy',
        paths,
        rootIdentity: readNativeRootIdentity,
      }),
    }),
  );
});

afterAll(async () => {
  uninstallRowSource();
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  await rm(dataRoot, { recursive: true, force: true });
});

describe.each(Object.entries(FIXTURES))(
  'annotation reads on the daemon for a %s scope (CAN-4735)',
  (_shape, fixture) => {
    it('gets the annotated document alike, projected to its root', async () => {
      const { desktop, daemon } = await both('core.annotation.document.get', {
        scope: fixture.scope,
        file: fixture.annotated.ref,
      });
      expect(daemon).toBe(desktop);
      expect(JSON.parse(daemon)).toMatchObject({
        answer: {
          document: {
            file: fixture.annotated.ref,
            revision: 4,
            annotations: [{ id: 'annotation-1' }],
          },
        },
      });
    });

    it("gets a second root's document alike", async () => {
      const { desktop, daemon } = await both('core.annotation.document.get', {
        scope: fixture.scope,
        file: fixture.second.ref,
      });
      expect(daemon).toBe(desktop);
      expect(JSON.parse(daemon)).toMatchObject({
        answer: { document: { file: fixture.second.ref, revision: 1 } },
      });
    });

    it('gets an empty document for a file with none alike', async () => {
      const { desktop, daemon } = await both('core.annotation.document.get', {
        scope: fixture.scope,
        file: fixture.empty,
      });
      expect(daemon).toBe(desktop);
      expect(JSON.parse(daemon)).toMatchObject({
        answer: { document: { revision: 0, annotations: [] } },
      });
    });

    it('gets a visible thread alike', async () => {
      const { desktop, daemon } = await both('core.annotation.thread.get', {
        scope: fixture.scope,
        threadId: 'thread-open',
      });
      expect(daemon).toBe(desktop);
      expect(JSON.parse(daemon)).toMatchObject({
        answer: { file: fixture.annotated.ref, thread: { id: 'thread-open' } },
      });
    });

    it.each(['thread-missing', 'thread-draft'])(
      'refuses the thread %s alike',
      async (threadId) => {
        const { desktop, daemon } = await both('core.annotation.thread.get', {
          scope: fixture.scope,
          threadId,
        });
        expect(daemon).toBe(desktop);
        expect(JSON.parse(daemon)).toMatchObject({
          payload: { kind: 'not_found' },
        });
      },
    );

    it('lists the open threads alike, a file outside every root included', async () => {
      const { desktop, daemon } = await both('core.annotation.thread.list', {
        scope: fixture.scope,
      });
      expect(daemon).toBe(desktop);
      const { answer } = JSON.parse(daemon) as {
        answer: {
          threads: { file: AnnotationFileRef; thread: { id: string } }[];
        };
      };
      expect(answer.threads.map((entry) => entry.thread.id)).toEqual([
        'thread-open',
        'thread-second',
        'thread-outside',
      ]);
      expect(answer.threads[2]?.file.kind).toBe('host');
    });
  },
);
