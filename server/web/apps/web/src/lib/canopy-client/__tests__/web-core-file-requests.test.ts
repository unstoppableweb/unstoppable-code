import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import { FILE_LINK_RESOLVE_CASES } from '../../../../../../packages/ui-app/src/file-link-status/__tests__/fixtures/file-link-resolve-cases';
import {
  fileLinkFailureOf,
  fileLinkFailureText,
} from '@canopy/ui-app/file-link-status';
import { FileSaveConflictError } from '@canopy/app-core';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
  classifyCloudFileRootId,
  cloudSandboxFileRootId,
  cloudSandboxWorkspacePath,
  cloudSandboxWakeAllowed,
  sandboxStatusOf,
} from '@canopy/protocol/cloud-session';
import { cloudSandboxStatusCopy } from '@canopy/ui-app/cloud-sandbox-status';
import { GENERIC_FAILURE_MESSAGE } from '@/components/chat/cloud-request-error';
import { CloudFileMentionSearch } from '@/components/remote-control/chat/use-cloud-file-mention-search';
import { resolveCloudDocumentBytes } from '@/lib/cloud-client/document-bytes';
import { fetchCloudSandboxFileResponse } from '@/lib/cloud/download-sandbox-file';
import {
  cloudSandboxDownloadTarget,
  resolveCloudSandboxFileRequest,
} from '@/lib/cloud-client/cloud-sandbox-file-request';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import type { CloudDeliverableFile } from '@/lib/cloud-client/cloud-deliverables';
import { buildDeliverablesFallbackEntries } from '@/lib/cloud-client/deliverables-fallback';
import {
  getCloudWorkspaceFilesMutationRevision,
  refreshCloudChatFiles,
} from '@/lib/cloud-client/cloud-workspace-files';
import {
  buildCloudShellState,
  cloudChatLocalId,
  cloudWorkspaceLocalId,
  cloudWorktreeLocalId,
} from '@/lib/cloud-client/cloud-snapshot';
import { cloudWorktreeSummary } from '@/lib/web-core/__tests__/outcome';
import {
  createWebCoreConnection,
  webCoreOnlineOrEnded,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import {
  CloudFileRequestError,
  cloudFileRootsToRelist,
  createCloudCanopyClient,
  listCloudFileRootsForShell,
  type CloudCanopyClient,
} from '../cloud-canopy-client';

// A Cowork chat's Files over the web core (CAN-6093): with
// a connection, /chat's cloud client lists, reads, saves,
// creates, makes folders, renames and deletes a Cowork chat's files through
// the real browser web core connection (WEB_CORE_CLIENT_DEFINITIONS,
// connectCanopyHttp, the client lease) on its single `workspace` root, and
// calls no /api/cloud/chats/<id>/files route. Only a waking call carries the
// wake proof. A refusal is the route error the Files panel reads today. A
// repository worktree's roots are covered below (A2); it keeps its one route
// root when the web core can't list them, and every chat keeps the routes
// without a connection.

const COWORK = '11111111-1111-4111-8111-111111111111';
const COWORK_CHAT = '22222222-2222-4222-8222-222222222222';
const REPO_PROJECT = '33333333-3333-4333-8333-333333333333';
const REPO_WORKTREE = '44444444-4444-4444-8444-444444444444';
const REPO_CHAT = '55555555-5555-4555-8555-555555555555';
const MTIME = Date.parse('2026-11-01T00:00:00.000Z');

/** A sleeping sandbox's download answer, when a case asks for it. */
let downloadAsleep = false;
/** The /api/cloud calls; the web core path never makes one. */
const routes: { path: string; method: string; wake: string | null }[] = [];
/** Each web core call's wake proof, read off its own POST. */
const proofs: { method: string; proof: string | null }[] = [];
let core: { fetch: (path: string, init?: RequestInit) => Promise<Response> };

/** The sandbox's absolute path, which only the Files route reports. */
const SANDBOX_PATH = '/vercel/sandbox/run-7';

const ROUTE_ANSWERS: Readonly<Record<string, unknown>> = {
  files: {
    path: 'src',
    entries: [
      { name: 'a.ts', path: 'src/a.ts', type: 'file', size: 3, mtimeMs: MTIME },
    ],
    truncated: false,
    absolutePath: SANDBOX_PATH,
  },
  content: {
    path: 'a.ts',
    content: 'one',
    encoding: 'utf8',
    size: 3,
    mtimeMs: MTIME,
    truncated: false,
    binary: false,
  },
  ops: { path: 'new.ts', kind: 'create', mtimeMs: MTIME },
  // The index and link routes answer workspace paths (A2 translates them).
  // `find` keeps dependency folders and prunes dot-names (Core's index).
  index: {
    paths: [
      'README.md',
      'repos/web/src/a.ts',
      'repos/web/package.json',
      'repos/web/node_modules/dep/index.js',
    ],
    truncated: false,
  },
  resolve: { relativePath: 'repos/web/src/a.ts' },
};

jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string, init: RequestInit = {}) => {
    if (path.startsWith('/cloud/core/connections')) {
      const message: unknown =
        typeof init.body === 'string' ? JSON.parse(init.body) : null;
      const method =
        typeof message === 'object' && message !== null
          ? Reflect.get(message, 'method')
          : undefined;
      if (typeof method === 'string' && method.startsWith('worker.filesystem'))
        proofs.push({
          method,
          proof: new Headers(init.headers).get(CLOUD_SESSION_WAKE_HEADER),
        });
      return core.fetch(`/api${path}`, init);
    }
    const { method = 'GET' } = init;
    routes.push({
      path,
      method,
      wake: new Headers(init.headers).get(CLOUD_SESSION_WAKE_HEADER),
    });
    if (path.includes('/files/download'))
      return Promise.resolve(
        downloadAsleep
          ? Response.json(
              {
                error: {
                  code: 'SANDBOX_NOT_READY',
                  message: 'Asleep.',
                  details: { wakeAllowed: false },
                },
              },
              { status: 409 },
            )
          : new Response('bytes'),
      );
    const kind = path.includes('/files/ops')
      ? 'ops'
      : path.includes('/files/index')
        ? 'index'
        : path.includes('/files/resolve')
          ? 'resolve'
          : path.includes('/files/content')
            ? method === 'PUT'
              ? 'write'
              : 'content'
            : 'files';
    return Promise.resolve(
      Response.json(
        kind === 'write'
          ? {
              // The route answers the path it was sent.
              path: String(JSON.parse(String(init.body)).path),
              size: 4,
              mtimeMs: MTIME + 1,
              created: false,
            }
          : ROUTE_ANSWERS[kind],
      ),
    );
  },
}));

const calls: { method: string; params: Record<string, unknown> }[] = [];
const refusals = new Map<string, CanopyErrorPayload>();
const owners: WebCoreConnection[] = [];

const READ = {
  fileRootId: 'workspace',
  relativePath: 'a.ts',
  name: 'a.ts',
  contentKind: 'text',
  encoding: 'utf8',
  content: 'one',
  sizeBytes: 3,
  returnedBytes: 3,
  truncated: false,
  modifiedAt: new Date(MTIME).toISOString(),
  version: `3:${MTIME}`,
};
/** A multi-repository worktree's catalog: the workspace root, then a child. */
const REPO_ROOTS = {
  roots: [
    {
      fileRootId: '__workspace_root__',
      name: 'Workspace',
      kind: 'workspace-root',
      mountPath: '',
    },
    {
      fileRootId: 'repo-web',
      name: 'web',
      kind: 'git-repo',
      mountPath: 'repos/web',
    },
  ],
  catalogRevision: 'rev-1',
};
const RESULTS: Readonly<Record<string, unknown>> = {
  'worker.filesystem.roots.list': REPO_ROOTS,
  'worker.filesystem.directory.list': {
    entries: [
      {
        name: 'a.ts',
        relativePath: 'src/a.ts',
        kind: 'file',
        isIgnored: false,
        isIndexExcluded: false,
        isSymlink: false,
        hasChildren: false,
        sizeBytes: 3,
        modifiedAt: new Date(MTIME).toISOString(),
      },
      {
        name: 'lib',
        relativePath: 'src/lib',
        kind: 'directory',
        isIgnored: false,
        isIndexExcluded: false,
        isSymlink: false,
        hasChildren: true,
        modifiedAt: new Date(MTIME).toISOString(),
      },
      // The route's listing drops symlinks; the web core lists them as files.
      {
        name: 'link',
        relativePath: 'src/link',
        kind: 'file',
        isIgnored: false,
        isIndexExcluded: false,
        isSymlink: true,
        hasChildren: false,
      },
    ],
    truncated: false,
    catalogRevision: 'rev-1',
  },
  'worker.filesystem.file.read': READ,
  // A transcript link, answered on the root that holds it (A3).
  'worker.filesystem.link.resolve': {
    fileRootId: 'repo-web',
    relativePath: 'src/a.ts',
    name: 'a.ts',
    kind: 'file',
    catalogRevision: 'rev-1',
  },
  'worker.filesystem.search': null,
  'worker.filesystem.file.write': {
    relativePath: 'a.ts',
    sizeBytes: 4,
    sha256: 'a'.repeat(64),
    version: `4:${MTIME + 1}`,
    modifiedAt: new Date(MTIME + 1).toISOString(),
  },
  'worker.filesystem.directory.create': {
    fileRootId: 'workspace',
    relativePath: 'docs/new',
    createdParentPaths: [],
    version: `0:${MTIME}`,
  },
  'worker.filesystem.entry.move': {
    fromRelativePath: 'a.ts',
    toRelativePath: 'b.ts',
    version: `0:${MTIME}`,
    sourceFileRootId: 'workspace',
    destinationFileRootId: 'workspace',
    requestedToRelativePath: 'b.ts',
    conflictPolicy: 'error',
  },
  'worker.filesystem.entry.delete': {
    deleted: true,
    deletedEntryCount: 1,
    disposition: 'permanent',
  },
};
let readResult: unknown = READ;
let linkResult: unknown = RESULTS['worker.filesystem.link.resolve'];
/** Each root's files, root-relative, as the web core's name search walks them (A4). */
const SEARCH_FILES: Readonly<Record<string, readonly string[]>> = {
  workspace: ['notes/a.md'],
  __workspace_root__: ['README.md'],
  // Core's walker skips only `.git`; a built-in index glob is the web
  // core's: `mentions` leaves it out, `file-explorer` walks it last.
  'repo-web': [
    'node_modules/dep/index.js',
    'src/a.ts',
    'package.json',
    '.github/ci.yml',
  ],
};
let searchFiles = SEARCH_FILES;
/** At most this many matches a page, as Core's byte budget ends one early. */
let searchPageCap = Infinity;
/** A search's continuation cursor has expired, when a case sets it. */
const EXPIRED_CURSOR = {
  kind: 'not_found',
  message: 'The search cursor expired; search again.',
  code: 'worker.filesystem.search.cursorExpired',
  retry: { kind: 'never' },
} as const;
let cursorsExpire = false;
/** One page of the walk: `limit` matches from the offset the cursor names. */
function searchAnswer(params: Record<string, unknown>): unknown {
  const root = String(params.fileRootId);
  const query = String(params.query).toLowerCase();
  const builtIn = (path: string) => path.split('/').includes('node_modules');
  const walked = (searchFiles[root] ?? []).filter(
    (path) => params.purpose === 'file-explorer' || !builtIn(path),
  );
  const found = [
    ...walked.filter((path) => !builtIn(path)),
    ...walked.filter(builtIn),
  ].filter((path) => path.toLowerCase().includes(query));
  const from = Number(params.cursor ?? 0);
  const to =
    from + Math.min(searchPageCap, Number(params.limit ?? found.length));
  return {
    matches: found.slice(from, to).map((path) => ({
      fileRootId: root,
      path,
      kind: 'file',
      name: path.split('/').at(-1) ?? path,
      isIgnored: false,
    })),
    nextCursor: to < found.length ? String(to) : null,
    truncated: false,
    catalogRevision: 'rev-1',
  };
}
/** Runs while the web core answers roots.list, when a case sets it. */
let duringRootsList: (() => void) | null = null;

function open(): WebCoreConnection {
  const lease = new FakeLeaseCore();
  const handler =
    (method: string) =>
    (params: Record<string, unknown>): unknown => {
      calls.push({ method, params });
      if (method === 'worker.filesystem.roots.list') duringRootsList?.();
      const refusal = refusals.get(method);
      if (refusal) throw new CanonicalCoreError(refusal);
      if (method === 'worker.filesystem.link.resolve') return linkResult;
      if (method === 'worker.filesystem.search') {
        if (cursorsExpire && params.cursor !== undefined)
          throw new CanonicalCoreError(EXPIRED_CURSOR);
        return searchAnswer(params);
      }
      return method === 'worker.filesystem.file.read'
        ? readResult
        : RESULTS[method];
    };
  const http = createHttpTestServer((server) => {
    lease.serve(server, {
      handlers: Object.fromEntries(
        Object.keys(RESULTS).map((method) => [method, handler(method)]),
      ),
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            ...Object.keys(RESULTS),
          ],
          events: [],
          streams: [],
        },
        runtime: {
          runtimeId: 'helm-release',
          hostId: 'cluster',
          authorityId: 'web-core-authority',
          profile: 'core+worker',
          daemonEpoch: 'web-core-cursor-1',
          protocolVersions: [1],
          state: 'ready',
          buildVersion: 'test',
        },
      },
    });
    return true;
  });
  core = http;
  // The default definitions: the operations /chat calls.
  const owner = createWebCoreConnection();
  owners.push(owner);
  return owner;
}

function reach(owner: WebCoreConnection, state: string): Promise<void> {
  return new Promise((resolve) => {
    if (owner.getSnapshot().state === state) return resolve();
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== state) return;
      stop();
      resolve();
    });
  });
}

const chat = (
  externalId: string,
  worktreeId?: string,
): CloudWorkspaceSummary['chats'][number] => ({
  externalId,
  title: 'Task',
  taskChatExternalId: null,
  ...(worktreeId === undefined ? {} : { worktreeId }),
  modelDefinitionId: null,
  thinkingLevel: null,
  coreAgentSessionId: `session-${externalId}`,
  createdAtMs: 1,
});

const SHELL = buildCloudShellState(
  [
    {
      externalId: COWORK,
      name: 'Notes',
      description: null,
      color: null,
      coreSandboxId: null,
      createdAtMs: 1,
      retainedChatCount: 0,
      deletionRetentionDays: 30,
      executionKind: 'COWORK',
      chats: [chat(COWORK_CHAT)],
    },
    {
      externalId: REPO_PROJECT,
      name: 'Website',
      description: null,
      color: null,
      coreSandboxId: null,
      createdAtMs: 2,
      retainedChatCount: 0,
      deletionRetentionDays: 30,
      executionKind: 'REPOSITORY',
      worktrees: [
        cloudWorktreeSummary({
          externalId: REPO_WORKTREE,
          workspaceId: REPO_PROJECT,
          state: 'READY',
        }),
      ],
      chats: [chat(REPO_CHAT, REPO_WORKTREE)],
    },
  ],
  [],
  {},
);

const COWORK_TARGET = {
  projectId: cloudWorkspaceLocalId(COWORK),
  worktreeId: cloudWorktreeLocalId(COWORK_CHAT),
};
const REPO_TARGET = {
  projectId: cloudWorkspaceLocalId(REPO_PROJECT),
  worktreeId: cloudWorktreeLocalId(REPO_WORKTREE),
};

/** The cloud client /chat builds, with the page's connection (or none). */
async function files(
  webCore: WebCoreConnection | null,
  target: { projectId: string; worktreeId: string },
): Promise<{ client: CloudCanopyClient; rootId: string }> {
  const client = createCloudCanopyClient({
    shellState: SHELL,
    webCore: () => webCore,
  });
  const [root] = await client.query('file.roots', target);
  if (root?.fileRootLocalId === undefined) throw new Error('no root listed');
  return { client, rootId: root.fileRootLocalId };
}

async function online(): Promise<WebCoreConnection> {
  const owner = open();
  await reach(owner, 'online');
  return owner;
}

const KEY = { _meta: { idempotencyKey: expect.any(String) } };
const SCOPE = { scope: { chatId: COWORK_CHAT }, fileRootId: 'workspace' };

function refuse(method: string, refusal: CanopyErrorPayload): void {
  refusals.set(method, refusal);
}

beforeEach(() => {
  downloadAsleep = false;
  calls.length = 0;
  routes.length = 0;
  proofs.length = 0;
  refusals.clear();
  readResult = READ;
  duringRootsList = null;
  linkResult = RESULTS['worker.filesystem.link.resolve'];
  searchFiles = SEARCH_FILES;
  searchPageCap = Infinity;
  cursorsExpire = false;
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe("a Cowork chat's files over the web core (CAN-6093)", () => {
  it('lists a folder, waking only when asked, with the proof on that call alone', async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    const listing = await client.query('file.directory', {
      ...COWORK_TARGET,
      repoId: rootId,
      relativeDir: 'src',
    });
    await client.query('file.directory', {
      ...COWORK_TARGET,
      repoId: rootId,
      relativeDir: '',
      wake: true,
    });
    expect(listing).toEqual({
      workspaceLocalId: COWORK_TARGET.projectId,
      worktreeLocalId: COWORK_TARGET.worktreeId,
      fileRootLocalId: rootId,
      path: 'src',
      entries: [
        {
          name: 'a.ts',
          path: 'src/a.ts',
          type: 'file',
          size: 3,
          modifiedAt: new Date(MTIME).toISOString(),
        },
        {
          name: 'lib',
          path: 'src/lib',
          type: 'directory',
          modifiedAt: new Date(MTIME).toISOString(),
        },
      ],
      truncated: false,
    });
    expect(calls).toEqual([
      {
        method: 'worker.filesystem.directory.list',
        params: { ...SCOPE, relativePath: 'src' },
      },
      {
        method: 'worker.filesystem.directory.list',
        params: { ...SCOPE, relativePath: '', wake: true },
      },
    ]);
    expect(proofs).toEqual([
      { method: 'worker.filesystem.directory.list', proof: null },
      {
        method: 'worker.filesystem.directory.list',
        proof: CLOUD_SESSION_WAKE_HEADER_VALUE,
      },
    ]);
    expect(routes).toEqual([]);
  });

  it('answers a sleeping sandbox as the not-ready error the tree auto-wakes on', async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    refuse('worker.filesystem.directory.list', {
      kind: 'failed_precondition',
      message: 'The sandbox is asleep.',
      code: 'worker.filesystem.directory.invalidState',
      details: { reason: 'sandbox_sleeping', wakeAllowed: true },
      retry: { kind: 'after_refresh', resource: 'worker.filesystem.directory' },
    });
    const error = await client
      .query('file.directory', {
        ...COWORK_TARGET,
        repoId: rootId,
        relativeDir: '',
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CloudFileRequestError);
    expect(error).toMatchObject({
      status: 409,
      code: 'SANDBOX_NOT_READY',
      details: { wakeAllowed: true },
    });
  });

  it.each([
    ['SANDBOX_STOPPING', true],
    ['SANDBOX_SESSION_EXPIRED', false],
    ['SANDBOX_MATERIALIZATION_FAILED', false],
  ] as const)(
    'keeps the route code of a sandbox that is not awake (%s)',
    async (cloudCode, wakeAllowed) => {
      const { client, rootId } = await files(await online(), COWORK_TARGET);
      refuse('worker.filesystem.directory.list', {
        kind: 'failed_precondition',
        message: 'The sandbox is asleep.',
        code: 'worker.filesystem.directory.invalidState',
        details: { reason: 'sandbox_sleeping', wakeAllowed, cloudCode },
        retry: {
          kind: 'after_refresh',
          resource: 'worker.filesystem.directory',
        },
      });
      await expect(
        client.query('file.directory', {
          ...COWORK_TARGET,
          repoId: rootId,
          relativeDir: '',
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: cloudCode,
        details: { wakeAllowed },
      });
    },
  );

  it('reads a sandbox whose idle session ended as sleeping, woken by a message, never expired (CAN-6654)', () => {
    // What the File Explorer and the terminal show for Core's code: the
    // session ended while idle, and a turn restarts it with its files.
    const notAwake = {
      code: 'SANDBOX_SESSION_EXPIRED' as const,
      wakeAllowed: cloudSandboxWakeAllowed('SANDBOX_SESSION_EXPIRED', {}),
    };
    expect(notAwake.wakeAllowed).toBe(false);
    expect(sandboxStatusOf(notAwake, false)).toEqual({ kind: 'sleeping' });
    expect(sandboxStatusOf(notAwake, true)).toEqual({ kind: 'waking' });
    // No Wake from a read, so the line names the way out.
    expect(
      cloudSandboxStatusCopy('sleeping', null, { wake: false, tryAgain: true }),
    ).toEqual({
      action: null,
      copy: 'Project is sleeping. Send a message to wake it.',
    });
    // A stopping sandbox and one Core calls not ready still wake on a read.
    expect(cloudSandboxWakeAllowed('SANDBOX_STOPPING', {})).toBe(true);
    expect(cloudSandboxWakeAllowed('SANDBOX_NOT_READY', {})).toBe(true);
    expect(
      cloudSandboxWakeAllowed('SANDBOX_NOT_READY', { wakeAllowed: false }),
    ).toBe(false);
    expect(cloudSandboxWakeAllowed('SANDBOX_MATERIALIZATION_FAILED', {})).toBe(
      false,
    );
  });

  it('answers a waking list without credit as the 402 the route answered', async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    refuse('worker.filesystem.directory.list', {
      kind: 'failed_precondition',
      message: 'Add credits to keep working.',
      code: 'worker.filesystem.directory.invalidState',
      details: {
        reason: 'insufficient_credits',
        cloudCode: 'INSUFFICIENT_CREDITS',
      },
      retry: { kind: 'after_refresh', resource: 'worker.filesystem.directory' },
    });
    const error = await client
      .query('file.directory', {
        ...COWORK_TARGET,
        repoId: rootId,
        relativeDir: '',
        wake: true,
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CloudFileRequestError);
    expect(error).toMatchObject({
      status: 402,
      code: 'INSUFFICIENT_CREDITS',
      message: 'Add credits to keep working.',
    });
  });

  it('answers a missing folder as the route 404 the tree shows as unavailable', async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    refuse('worker.filesystem.directory.list', {
      kind: 'not_found',
      message: 'The chat or path does not exist.',
      code: 'worker.filesystem.directory.notFound',
      retry: { kind: 'never' },
    });
    await expect(
      client.query('file.directory', {
        ...COWORK_TARGET,
        repoId: rootId,
        relativeDir: 'gone',
      }),
    ).rejects.toMatchObject({ status: 404, code: 'FILE_NOT_FOUND' });
  });

  it("shows a coded Files refusal's own text, and an uncoded one as REST's generic copy (CAN-6924)", async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    const read = {
      ...COWORK_TARGET,
      fileRootLocalId: rootId,
      relativePath: 'src',
    };
    // A folder opened as a file: the handler's authored, coded refusal.
    refuse('worker.filesystem.file.read', {
      kind: 'failed_precondition',
      message: 'The path is not a regular file.',
      code: 'worker.filesystem.file.notRegularFile',
      retry: { kind: 'never' },
    });
    await expect(client.query('file.read', read)).rejects.toMatchObject({
      code: 'worker.filesystem.file.notRegularFile',
      message: 'The path is not a regular file.',
    });
    // No code: the text is never shown.
    refuse('worker.filesystem.file.read', {
      kind: 'internal',
      message: 'Unexpected cloud files failure (418).',
      retry: { kind: 'never' },
    });
    await expect(client.query('file.read', read)).rejects.toMatchObject({
      status: 500,
      message: GENERIC_FAILURE_MESSAGE,
    });
  });

  it('reads a file without waking, and refuses an unsupported one as binary', async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    const read = {
      ...COWORK_TARGET,
      fileRootLocalId: rootId,
      relativePath: 'a.ts',
    };
    await expect(client.query('file.read', read)).resolves.toEqual({
      workspaceLocalId: COWORK_TARGET.projectId,
      worktreeLocalId: COWORK_TARGET.worktreeId,
      fileRootLocalId: rootId,
      path: 'a.ts',
      content: 'one',
      language: 'typescript',
      size: 3,
      version: `3:${MTIME}`,
      truncated: false,
      modifiedAt: new Date(MTIME).toISOString(),
    });
    readResult = {
      ...READ,
      contentKind: 'unsupported',
      content: '',
      returnedBytes: 0,
    };
    await expect(client.query('file.read', read)).rejects.toThrow(
      'Binary files cannot be read.',
    );
    expect(calls).toEqual([
      {
        method: 'worker.filesystem.file.read',
        params: { ...SCOPE, relativePath: 'a.ts', maxBytes: 1048576 },
      },
      {
        method: 'worker.filesystem.file.read',
        params: { ...SCOPE, relativePath: 'a.ts', maxBytes: 1048576 },
      },
    ]);
    expect(proofs.every(({ proof }) => proof === null)).toBe(true);
    expect(routes).toEqual([]);
  });

  it('saves against the version it read, and a stale one is a save conflict', async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    const unversioned = {
      ...COWORK_TARGET,
      fileRootLocalId: rootId,
      relativePath: 'a.ts',
      content: 'four',
      expectedModifiedAtMs: MTIME,
    };
    const save = { ...unversioned, expectedVersion: `3:${MTIME}` };
    await expect(client.command('file.save', save)).resolves.toMatchObject({
      path: 'a.ts',
      content: 'four',
      size: 4,
      version: `4:${MTIME + 1}`,
      modifiedAt: new Date(MTIME + 1).toISOString(),
    });
    expect(calls).toEqual([
      {
        method: 'worker.filesystem.file.write',
        params: {
          ...SCOPE,
          relativePath: 'a.ts',
          content: 'four',
          createOnly: false,
          expectedVersion: `3:${MTIME}`,
          ...KEY,
        },
      },
    ]);
    refuse('worker.filesystem.file.write', {
      kind: 'conflict',
      message: 'The file changed since it was read.',
      code: 'worker.filesystem.file.revisionConflict',
      retry: { kind: 'after_refresh', resource: 'worker.filesystem.file' },
    });
    await expect(client.command('file.save', save)).rejects.toBeInstanceOf(
      FileSaveConflictError,
    );
    // A save without the version it read has no web core form.
    await expect(client.command('file.save', unversioned)).rejects.toThrow(
      'cloud: a save needs the version it read',
    );
    expect(calls).toHaveLength(2);
    expect(proofs.every(({ proof }) => proof === null)).toBe(true);
    expect(routes).toEqual([]);
  });

  it("hands back the web core's own version when its mtime rounded up from a fraction", async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    // Core's mtime was MTIME + 0.7 ms: the version rounds it, the ISO time
    // truncates it.
    readResult = { ...READ, version: `3:${MTIME + 1}` };
    await expect(
      client.query('file.read', {
        ...COWORK_TARGET,
        fileRootLocalId: rootId,
        relativePath: 'a.ts',
      }),
    ).resolves.toMatchObject({ version: `3:${MTIME + 1}` });
  });

  it('creates, makes folders, renames and deletes, each waking with the proof', async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    const target = { ...COWORK_TARGET, fileRootLocalId: rootId };
    await expect(
      client.command('file.create', { ...target, relativePath: 'a.ts' }),
    ).resolves.toEqual({
      fileRootLocalId: rootId,
      path: 'a.ts',
      kind: 'create',
      modifiedAt: new Date(MTIME + 1).toISOString(),
    });
    await expect(
      client.command('file.mkdir', { ...target, relativePath: 'docs/new' }),
    ).resolves.toEqual({
      fileRootLocalId: rootId,
      path: 'docs/new',
      kind: 'mkdir',
    });
    await expect(
      client.command('file.rename', {
        ...target,
        relativePath: 'a.ts',
        toRelativePath: 'b.ts',
      }),
    ).resolves.toEqual({
      fileRootLocalId: rootId,
      path: 'b.ts',
      fromPath: 'a.ts',
      kind: 'rename',
    });
    await expect(
      client.command('file.delete', {
        ...target,
        relativePath: 'docs',
        recursive: true,
      }),
    ).resolves.toEqual({
      fileRootLocalId: rootId,
      path: 'docs',
      kind: 'delete',
    });
    expect(calls).toEqual([
      {
        method: 'worker.filesystem.file.write',
        params: {
          ...SCOPE,
          relativePath: 'a.ts',
          content: '',
          createOnly: true,
          wake: true,
          ...KEY,
        },
      },
      {
        method: 'worker.filesystem.directory.create',
        params: {
          ...SCOPE,
          relativePath: 'docs/new',
          createParents: true,
          expectedAbsent: true,
          wake: true,
          ...KEY,
        },
      },
      {
        method: 'worker.filesystem.entry.move',
        params: {
          scope: { chatId: COWORK_CHAT },
          sourceFileRootId: 'workspace',
          destinationFileRootId: 'workspace',
          fromRelativePath: 'a.ts',
          toRelativePath: 'b.ts',
          expectedSourceVersion: null,
          expectedDestinationAbsent: true,
          conflictPolicy: 'error',
          wake: true,
          ...KEY,
        },
      },
      {
        method: 'worker.filesystem.entry.delete',
        params: {
          ...SCOPE,
          relativePath: 'docs',
          expectedVersion: null,
          recursive: true,
          disposition: 'permanent',
          wake: true,
          ...KEY,
        },
      },
    ]);
    expect(proofs).toEqual(
      calls.map(({ method }) => ({
        method,
        proof: CLOUD_SESSION_WAKE_HEADER_VALUE,
      })),
    );
    expect(routes).toEqual([]);
  });

  it('answers an existing path as the route conflict it was', async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    refuse('worker.filesystem.file.write', {
      kind: 'already_exists',
      message: 'The file already exists.',
      retry: { kind: 'never' },
    });
    await expect(
      client.command('file.create', {
        ...COWORK_TARGET,
        fileRootLocalId: rootId,
        relativePath: 'a.ts',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'FILE_CONFLICT' });
  });

  it('accepts a folder that already exists, as the route mkdir -p does, but not a file in the way', async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    const target = { ...COWORK_TARGET, fileRootLocalId: rootId };
    refuse('worker.filesystem.directory.create', {
      kind: 'already_exists',
      message: 'The path already exists.',
      code: 'worker.filesystem.entry.exists',
      retry: { kind: 'never' },
    });
    // src lists a.ts (a file) and lib (a folder).
    await expect(
      client.command('file.mkdir', { ...target, relativePath: 'src/lib' }),
    ).resolves.toEqual({
      fileRootLocalId: rootId,
      path: 'src/lib',
      kind: 'mkdir',
    });
    // The parent's listing tells a folder from a file; the sandbox is awake.
    expect(calls.at(-1)).toEqual({
      method: 'worker.filesystem.directory.list',
      params: { ...SCOPE, relativePath: 'src' },
    });
    await expect(
      client.command('file.mkdir', { ...target, relativePath: 'src/a.ts' }),
    ).rejects.toMatchObject({ status: 409, code: 'PATH_EXISTS' });
    refuse('worker.filesystem.directory.list', {
      kind: 'failed_precondition',
      message: 'The sandbox is asleep.',
      details: { reason: 'sandbox_sleeping', wakeAllowed: true },
      retry: { kind: 'after_refresh', resource: 'worker.filesystem.directory' },
    });
    await expect(
      client.command('file.mkdir', { ...target, relativePath: 'src/lib' }),
    ).rejects.toMatchObject({ status: 409, code: 'PATH_EXISTS' });
    expect(routes).toEqual([]);
  });

  it("searches a Cowork chat's files for a mention over the web core", async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    const index = await client.query('file.index', {
      ...COWORK_TARGET,
      fileRootLocalId: rootId,
      q: 'notes',
      limit: 50,
    });
    expect(index).toEqual({
      fileRootLocalId: rootId,
      paths: ['notes/a.md'],
      truncated: false,
    });
    expect(calls).toEqual([
      {
        method: 'worker.filesystem.search',
        params: {
          scope: { chatId: COWORK_CHAT },
          fileRootId: 'workspace',
          query: 'notes',
          mode: 'name',
          purpose: 'mentions',
          limit: 50,
        },
      },
    ]);
    expect(routes).toEqual([]);
  });

  it("resolves a Cowork chat's link over the web core onto its workspace root", async () => {
    linkResult = {
      fileRootId: 'workspace',
      relativePath: 'notes/a.md',
      name: 'a.md',
      kind: 'file',
    };
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    await expect(
      client.query('file.resolveLink', {
        ...COWORK_TARGET,
        chatId: cloudChatLocalId(COWORK_CHAT),
        href: 'notes/a.md',
      }),
    ).resolves.toEqual({ fileRootLocalId: rootId, relativePath: 'notes/a.md' });
    expect(calls).toEqual([
      {
        method: 'worker.filesystem.link.resolve',
        params: {
          scope: { chatId: COWORK_CHAT },
          mode: 'transcript',
          href: 'notes/a.md',
        },
      },
    ]);
    expect(routes).toEqual([]);
  });

  it("keeps a repository worktree on its one route root when the web core can't list its roots", async () => {
    refuse('worker.filesystem.roots.list', {
      kind: 'unavailable',
      message: 'Try again.',
      retry: { kind: 'same_request' },
    });
    const { client, rootId } = await files(await online(), REPO_TARGET);
    expect(rootId).toBe(
      cloudSandboxFileRootId(REPO_TARGET.worktreeId, REPO_CHAT),
    );
    await client.query('file.directory', {
      ...REPO_TARGET,
      repoId: rootId,
      relativeDir: 'src',
    });
    await client.query('file.read', {
      ...REPO_TARGET,
      fileRootLocalId: rootId,
      relativePath: 'a.ts',
    });
    await client.command('file.create', {
      ...REPO_TARGET,
      fileRootLocalId: rootId,
      relativePath: 'new.ts',
    });
    await expect(
      client.query('file.resolveLink', {
        ...REPO_TARGET,
        chatId: cloudChatLocalId(REPO_CHAT),
        href: 'repos/web/src/a.ts',
      }),
    ).resolves.toEqual({
      fileRootLocalId: rootId,
      relativePath: 'repos/web/src/a.ts',
    });
    // A failed listing isn't kept, so the link asks again, then keeps the route.
    expect(calls.map(({ method }) => method)).toEqual([
      'worker.filesystem.roots.list',
      'worker.filesystem.roots.list',
    ]);
    expect(
      routes.map(({ path, method }) => `${method} ${path.split('?')[0]}`),
    ).toEqual([
      `GET /cloud/chats/${REPO_CHAT}/files`,
      `GET /cloud/chats/${REPO_CHAT}/files/content`,
      `POST /cloud/chats/${REPO_CHAT}/files/ops`,
      `GET /cloud/chats/${REPO_CHAT}/files/resolve`,
    ]);
  });

  it("reads quick-open's index over the route on a connection refused for good", async () => {
    // The page's connection, refused by a web core that can't serve it.
    const refused: WebCoreConnection = {
      getSnapshot: () => ({
        state: 'offline',
        authorityId: null,
        generation: 0,
        error: {
          kind: 'unavailable',
          message: 'The web core is not configured.',
          retry: { kind: 'never' },
        },
      }),
      subscribe: () => () => undefined,
      signal: AbortSignal.abort(),
      close: () => Promise.resolve(),
      invoker: {
        request: () => Promise.reject(new Error('refused for good')),
        openStream: () => Promise.reject(new Error('refused for good')),
      },
    };
    const { client, rootId } = await files(refused, COWORK_TARGET);
    routes.length = 0;
    const index = await client.query('file.index', {
      ...COWORK_TARGET,
      fileRootLocalId: rootId,
    });
    expect(index.paths).toEqual(
      (ROUTE_ANSWERS.index as { paths: string[] }).paths,
    );
    expect(routes.map(({ path }) => path.split('?')[0])).toEqual([
      `/cloud/chats/${COWORK_CHAT}/files/index`,
    ]);
    expect(calls).toEqual([]);
  });

  it("reads quick-open's index over the route while the connection comes up, never its failed call", async () => {
    // The page's connection before it is live: each call fails.
    const connecting: WebCoreConnection = {
      getSnapshot: () => ({
        state: 'connecting',
        authorityId: null,
        generation: 0,
        error: null,
      }),
      subscribe: () => () => undefined,
      signal: new AbortController().signal,
      close: () => Promise.resolve(),
      invoker: {
        request: () => Promise.reject(new Error('The connection dropped.')),
        openStream: () => Promise.reject(new Error('The connection dropped.')),
      },
    };
    const { client, rootId } = await files(connecting, COWORK_TARGET);
    routes.length = 0;
    const index = await client.query('file.index', {
      ...COWORK_TARGET,
      fileRootLocalId: rootId,
    });
    expect(index.paths).toEqual(
      (ROUTE_ANSWERS.index as { paths: string[] }).paths,
    );
    expect(routes.map(({ path }) => path.split('?')[0])).toEqual([
      `/cloud/chats/${COWORK_CHAT}/files/index`,
    ]);
  });

  it("reads quick-open's index over the route when a live connection's search fails", async () => {
    const { client, rootId } = await files(await online(), COWORK_TARGET);
    refuse('worker.filesystem.search', {
      kind: 'unavailable',
      message: 'The cloud core connection dropped.',
      retry: { kind: 'same_request' },
    });
    routes.length = 0;
    const index = await client.query('file.index', {
      ...COWORK_TARGET,
      fileRootLocalId: rootId,
    });
    expect(index.paths).toEqual(
      (ROUTE_ANSWERS.index as { paths: string[] }).paths,
    );
    expect(calls.map(({ method }) => method)).toEqual([
      'worker.filesystem.search',
    ]);
    expect(routes.map(({ path }) => path.split('?')[0])).toEqual([
      `/cloud/chats/${COWORK_CHAT}/files/index`,
    ]);
  });

  it('keeps every chat on the routes without a connection', async () => {
    const { client, rootId } = await files(null, COWORK_TARGET);
    await client.query('file.directory', {
      ...COWORK_TARGET,
      repoId: rootId,
      relativeDir: 'src',
      wake: true,
    });
    await client.command('file.save', {
      ...COWORK_TARGET,
      fileRootLocalId: rootId,
      relativePath: 'a.ts',
      content: 'four',
      expectedVersion: `3:${MTIME}`,
    });
    expect(calls).toEqual([]);
    expect(routes).toEqual([
      {
        path: `/cloud/chats/${COWORK_CHAT}/files?path=src&depth=0&limit=2000&wake=true`,
        method: 'GET',
        wake: CLOUD_SESSION_WAKE_HEADER_VALUE,
      },
      {
        path: `/cloud/chats/${COWORK_CHAT}/files/content`,
        method: 'PUT',
        wake: null,
      },
    ]);
  });
});

// A repository worktree's Files over the web core (CAN-6093 A2): with
// a connection, its tree has one root per checkout, as on the
// desktop (the user's decision), and lists, reads and writes them by
// fileRootId. Index, search, download and link resolve stay on their routes,
// which take workspace paths: one helper puts a root's mountPath in front.
describe("a repository worktree's files over the web core (CAN-6093 A2)", () => {
  const WORKSPACE_ROOT = cloudSandboxFileRootId(
    REPO_TARGET.worktreeId,
    REPO_CHAT,
    { fileRootId: '__workspace_root__', mountPath: '' },
  );
  const WEB_ROOT = cloudSandboxFileRootId(REPO_TARGET.worktreeId, REPO_CHAT, {
    fileRootId: 'repo-web',
    mountPath: 'repos/web',
  });

  async function repositoryClient(): Promise<CloudCanopyClient> {
    const owner = await online();
    return createCloudCanopyClient({ shellState: SHELL, webCore: () => owner });
  }

  it("lists one root per checkout in the catalog's order, still sandbox roots", async () => {
    const client = await repositoryClient();
    const roots = await client.query('file.roots', REPO_TARGET);
    expect(
      roots.map(({ fileRootLocalId, label }) => [fileRootLocalId, label]),
    ).toEqual([
      [WORKSPACE_ROOT, 'Workspace'],
      [WEB_ROOT, 'web'],
    ]);
    expect(
      roots.map(
        ({ fileRootLocalId }) => classifyCloudFileRootId(fileRootLocalId)?.kind,
      ),
    ).toEqual(['sandbox', 'sandbox']);
    expect(calls).toEqual([
      {
        method: 'worker.filesystem.roots.list',
        // Bounded, so a lost reply falls back to the route root.
        params: {
          scope: { chatId: REPO_CHAT },
          _meta: { deadlineAt: expect.any(String) },
        },
      },
    ]);
  });

  it('lists the chat-less root when the chat closes while its roots are listed', async () => {
    const owner = await online();
    let shell = SHELL;
    const client = createCloudCanopyClient({
      get shellState() {
        return shell;
      },
      webCore: () => owner,
    });
    duringRootsList = () => {
      shell = buildCloudShellState(
        [
          {
            externalId: REPO_PROJECT,
            name: 'Website',
            description: null,
            color: null,
            coreSandboxId: null,
            createdAtMs: 2,
            retainedChatCount: 0,
            deletionRetentionDays: 30,
            executionKind: 'REPOSITORY',
            worktrees: [
              cloudWorktreeSummary({
                externalId: REPO_WORKTREE,
                workspaceId: REPO_PROJECT,
                state: 'READY',
              }),
            ],
            chats: [],
          },
        ],
        [],
        {},
      );
    };
    const roots = await client.query('file.roots', REPO_TARGET);
    expect(
      roots.map(({ fileRootLocalId, label }) => [
        classifyCloudFileRootId(fileRootLocalId)?.chatId,
        label,
      ]),
    ).toEqual([[null, 'Workspace']]);
  });

  it("gives a child root's own folders no saved deliverables rows", () => {
    // A sleeping sandbox's tree lists saved copies from the directory's
    // workspace path: only the workspace's own deliverables folder is the chat's.
    const tree = new Map<string, CloudDeliverableFile[]>([['session-1', []]]);
    const saved = (rootId: string, dir: string) =>
      buildDeliverablesFallbackEntries(
        cloudSandboxWorkspacePath(rootId, dir),
        tree,
      );
    expect(saved(WEB_ROOT, '')).toEqual([]);
    expect(saved(WEB_ROOT, 'deliverables')).toEqual([]);
    expect(saved(WORKSPACE_ROOT, '')).toEqual([
      { name: 'deliverables', isDir: true, savedCopy: true },
    ]);
  });

  it('lists the roots over the web core on a reload, once the connection is up', async () => {
    // A reload asks for the roots before chat-page has opened the connection.
    let connection: WebCoreConnection | null = null;
    let opened: (owner: WebCoreConnection) => void = () => {};
    const opening = new Promise<WebCoreConnection>((resolve) => {
      opened = resolve;
    });
    const client = createCloudCanopyClient({
      shellState: SHELL,
      webCore: () => connection,
      awaitWebCore: async () => {
        const owner = await opening;
        await webCoreOnlineOrEnded(owner);
        return owner;
      },
    });
    const roots = client.query('file.roots', REPO_TARGET);
    connection = open();
    opened(connection);
    expect((await roots).map(({ fileRootLocalId }) => fileRootLocalId)).toEqual(
      [WORKSPACE_ROOT, WEB_ROOT],
    );
    expect(routes).toEqual([]);
  });

  it('keeps the one route root when the connection ended before it came up', async () => {
    const owner = open();
    await owner.close();
    const client = createCloudCanopyClient({
      shellState: SHELL,
      webCore: () => owner,
      awaitWebCore: async () => {
        await webCoreOnlineOrEnded(owner);
        return owner;
      },
    });
    const roots = await client.query('file.roots', REPO_TARGET);
    expect(roots.map(({ fileRootLocalId }) => fileRootLocalId)).toEqual([
      cloudSandboxFileRootId(REPO_TARGET.worktreeId, REPO_CHAT),
    ]);
  });

  it('names the repository worktrees whose published roots fell back to the route', async () => {
    refuse('worker.filesystem.roots.list', {
      kind: 'unavailable',
      message: 'Try again.',
      retry: { kind: 'same_request' },
    });
    const fallback = await listCloudFileRootsForShell(
      await repositoryClient(),
      REPO_TARGET,
    );
    refusals.clear();
    const listed = await listCloudFileRootsForShell(
      await repositoryClient(),
      REPO_TARGET,
    );
    const cowork = await listCloudFileRootsForShell(
      createCloudCanopyClient({ shellState: SHELL, webCore: () => null }),
      COWORK_TARGET,
    );
    expect(cloudFileRootsToRelist(fallback, SHELL)).toEqual([
      {
        workspaceLocalId: REPO_TARGET.projectId,
        worktreeLocalId: REPO_TARGET.worktreeId,
      },
    ]);
    expect(cloudFileRootsToRelist([...listed, ...cowork], SHELL)).toEqual([]);
  });

  it("marks every bound root of a chat's workspace stale when its turn ends", async () => {
    // A turn the web core thread saw end refreshes Files as REST's finish does.
    const stale: string[] = [];
    const owner = await online();
    const client = createCloudCanopyClient({
      shellState: SHELL,
      webCore: () => owner,
      onFileSystemChange: (rootId) => stale.push(rootId),
    });
    await client.query('file.roots', REPO_TARGET);
    await client.query('file.roots', COWORK_TARGET);
    client.refreshChatFiles(cloudChatLocalId(REPO_CHAT));
    expect([...new Set(stale)].sort()).toEqual(
      [
        cloudSandboxFileRootId(REPO_TARGET.worktreeId, REPO_CHAT),
        WORKSPACE_ROOT,
        WEB_ROOT,
      ].sort(),
    );
  });

  it("marks the workspace's roots stale on a running turn's files signal", async () => {
    // Mid-turn, the coalesced refresh goes through the client (CAN-9502).
    const stale: string[] = [];
    const owner = await online();
    const client = createCloudCanopyClient({
      shellState: SHELL,
      webCore: () => owner,
      onFileSystemChange: (rootId) => stale.push(rootId),
    });
    await client.query('file.roots', REPO_TARGET);
    const revision = getCloudWorkspaceFilesMutationRevision(
      REPO_TARGET.projectId,
    );
    refreshCloudChatFiles(
      SHELL.chatSummaries,
      cloudChatLocalId(REPO_CHAT),
      client,
    );
    expect(getCloudWorkspaceFilesMutationRevision(REPO_TARGET.projectId)).toBe(
      revision + 1,
    );
    expect([...new Set(stale)].sort()).toEqual(
      [
        cloudSandboxFileRootId(REPO_TARGET.worktreeId, REPO_CHAT),
        WORKSPACE_ROOT,
        WEB_ROOT,
      ].sort(),
    );
  });

  it("marks the chat's roots stale when REST settles its turn without a finish frame", async () => {
    // A turn the web core thread reports while REST still holds it is left to
    // REST's settle, which may come with no finish frame (staging, #9112).
    const stale: string[] = [];
    const owner = await online();
    const client = createCloudCanopyClient({
      shellState: SHELL,
      webCore: () => owner,
      onFileSystemChange: (rootId) => stale.push(rootId),
    });
    await client.query('file.roots', REPO_TARGET);
    client.settleTerminalStream(cloudChatLocalId(REPO_CHAT), 'complete');
    expect([...new Set(stale)].sort()).toEqual(
      [
        cloudSandboxFileRootId(REPO_TARGET.worktreeId, REPO_CHAT),
        WORKSPACE_ROOT,
        WEB_ROOT,
      ].sort(),
    );
  });

  it('lists, reads, saves and changes a child root by its fileRootId, with no Files route', async () => {
    const client = await repositoryClient();
    await client.query('file.roots', REPO_TARGET);
    calls.length = 0;
    await client.query('file.directory', {
      ...REPO_TARGET,
      repoId: WEB_ROOT,
      relativeDir: 'src',
    });
    // The tree's background listing too, which a Cowork chat keeps on REST.
    await client.query(
      'file.directory',
      { ...REPO_TARGET, repoId: WEB_ROOT, relativeDir: '' },
      { background: true },
    );
    await client.query('file.read', {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      relativePath: 'a.ts',
    });
    await client.command('file.save', {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      relativePath: 'a.ts',
      content: 'four',
      expectedVersion: `3:${MTIME}`,
    });
    await client.command('file.rename', {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      relativePath: 'a.ts',
      toRelativePath: 'b.ts',
    });
    expect(routes).toEqual([]);
    expect(
      calls.map(({ method, params }) => [
        method,
        params.fileRootId ?? params.sourceFileRootId,
        params.relativePath ?? params.fromRelativePath,
      ]),
    ).toEqual([
      ['worker.filesystem.directory.list', 'repo-web', 'src'],
      ['worker.filesystem.directory.list', 'repo-web', ''],
      ['worker.filesystem.file.read', 'repo-web', 'a.ts'],
      ['worker.filesystem.file.write', 'repo-web', 'a.ts'],
      ['worker.filesystem.entry.move', 'repo-web', 'a.ts'],
    ]);
  });

  it("learns the sandbox's absolute path from the workspace root's background listing, on the route (A7)", async () => {
    const client = await repositoryClient();
    await client.query('file.roots', REPO_TARGET);
    await client.query(
      'file.directory',
      { ...REPO_TARGET, repoId: WORKSPACE_ROOT, relativeDir: '' },
      { background: true },
    );
    const roots = await client.query('file.roots', REPO_TARGET);
    expect(roots.map(({ absolutePath }) => absolutePath)).toEqual([
      SANDBOX_PATH,
      `${SANDBOX_PATH}/repos/web`,
    ]);
    // Only that listing: the web core carries no host path.
    expect(routes.map(({ path }) => path.split('?')[0])).toEqual([
      `/cloud/chats/${encodeURIComponent(REPO_CHAT)}/files`,
    ]);
  });

  it("mentions a child root's file by its workspace path", async () => {
    const client = await repositoryClient();
    const search = new CloudFileMentionSearch(
      {
        client,
        enabled: true,
        workspaceLocalId: REPO_TARGET.projectId,
        worktreeLocalId: REPO_TARGET.worktreeId,
      },
      0,
      false,
    );
    search.activate();
    const options = await search.search('a.ts');
    search.dispose();
    expect(options.map(({ relativePath }) => relativePath)).toEqual([
      'repos/web/src/a.ts',
    ]);
    // Each root's name search over the web core (A4), and no index route.
    expect(
      calls
        .filter(({ method }) => method === 'worker.filesystem.search')
        .map(({ params }) => params),
    ).toEqual(
      ['__workspace_root__', 'repo-web'].map((fileRootId) => ({
        scope: { chatId: REPO_CHAT },
        fileRootId,
        query: 'a.ts',
        mode: 'name',
        purpose: 'mentions',
        limit: 50,
      })),
    );
    expect(routes).toEqual([]);
  });

  it("reads quick-open's whole index over the web core, as the route lists it", async () => {
    const client = await repositoryClient();
    await client.query('file.roots', REPO_TARGET);
    // Core's byte budget ends each page early: the index reads them all.
    searchPageCap = 2;
    const index = await client.query('file.index', {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      limit: 25_000,
    });
    expect(index).toEqual({
      fileRootLocalId: WEB_ROOT,
      paths: [
        'src/a.ts',
        'package.json',
        '.github/ci.yml',
        'node_modules/dep/index.js',
      ],
      truncated: false,
    });
    // No query: an empty name search as the file explorer, page after page.
    expect(
      calls
        .filter(({ method }) => method === 'worker.filesystem.search')
        .map(({ params }) => params),
    ).toEqual([
      {
        scope: { chatId: REPO_CHAT },
        fileRootId: 'repo-web',
        query: '',
        mode: 'name',
        purpose: 'file-explorer',
        limit: 25_000,
      },
      {
        scope: { chatId: REPO_CHAT },
        fileRootId: 'repo-web',
        query: '',
        mode: 'name',
        purpose: 'file-explorer',
        limit: 24_998,
        cursor: '2',
      },
    ]);
    expect(routes).toEqual([]);
    // The route's index of the same root: the same files, a dependency
    // folder's included, but no dot-name, which its `find` prunes.
    const routeClient = createCloudCanopyClient({
      shellState: SHELL,
      webCore: () => null,
    });
    const [routeRoot] = await routeClient.query('file.roots', REPO_TARGET);
    const route = await routeClient.query('file.index', {
      ...REPO_TARGET,
      fileRootLocalId: routeRoot.fileRootLocalId,
      limit: 25_000,
    });
    expect(
      new Set(
        route.paths.flatMap((path) =>
          path.startsWith('repos/web/')
            ? [path.slice('repos/web/'.length)]
            : [],
        ),
      ),
    ).toEqual(new Set(index.paths.filter((path) => path !== '.github/ci.yml')));
  });

  it("reads quick-open's index over the route when a later page's cursor expires, though a first page's 404 stands", async () => {
    const client = await repositoryClient();
    await client.query('file.roots', REPO_TARGET);
    searchPageCap = 2;
    cursorsExpire = true;
    routes.length = 0;
    const index = await client.query('file.index', {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      limit: 25_000,
    });
    // The second page's expired cursor says nothing of the root: the index
    // reads the route's, which lists this root's files.
    expect(
      calls
        .filter(({ method }) => method === 'worker.filesystem.search')
        .map(({ params }) => params.cursor),
    ).toEqual([undefined, '2']);
    expect(routes.map(({ path }) => path.split('?')[0])).toEqual([
      `/cloud/chats/${REPO_CHAT}/files/index`,
    ]);
    expect(index.paths).toContain('src/a.ts');
    // The same refusal on the first page answers for the root, and stands.
    refuse('worker.filesystem.search', EXPIRED_CURSOR);
    await expect(
      client.query('file.index', {
        ...REPO_TARGET,
        fileRootLocalId: WEB_ROOT,
        limit: 25_000,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("stops quick-open's index at the old index's 25,000 paths, marked truncated", async () => {
    const client = await repositoryClient();
    await client.query('file.roots', REPO_TARGET);
    searchFiles = {
      ...SEARCH_FILES,
      'repo-web': Array.from({ length: 25_001 }, (_, n) => `src/${n}.ts`),
    };
    searchPageCap = 1_000;
    const index = await client.query('file.index', {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      limit: 25_000,
    });
    expect(index.paths).toHaveLength(25_000);
    expect(index.truncated).toBe(true);
  });

  it("downloads a child root's file from its workspace path", async () => {
    const client = await repositoryClient();
    await client.query('file.roots', REPO_TARGET);
    const request = await resolveCloudSandboxFileRequest(client, {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      relativePath: 'src/a.ts',
    });
    expect(request.fileRootLocalId).toBe(WEB_ROOT);
    const fetched = await fetchCloudSandboxFileResponse(
      cloudSandboxDownloadTarget(request),
    );
    expect(fetched.status).toBe('ready');
    expect(routes.map(({ path }) => path)).toEqual([
      `/cloud/chats/${REPO_CHAT}/files/download?path=repos%2Fweb%2Fsrc%2Fa.ts&wake=false`,
    ]);
  });

  it('resolves a link over the web core onto the child root that holds it', async () => {
    const client = await repositoryClient();
    await expect(
      client.query('file.resolveLink', {
        ...REPO_TARGET,
        chatId: cloudChatLocalId(REPO_CHAT),
        href: '/vercel/sandbox/repos/web/src/a.ts',
      }),
    ).resolves.toEqual({ fileRootLocalId: WEB_ROOT, relativePath: 'src/a.ts' });
    expect(calls).toContainEqual({
      method: 'worker.filesystem.link.resolve',
      params: {
        scope: { chatId: REPO_CHAT },
        mode: 'transcript',
        href: '/vercel/sandbox/repos/web/src/a.ts',
      },
    });
    expect(routes).toEqual([]);
  });

  it('answers no target for a link the web core finds no file for', async () => {
    refuse('worker.filesystem.link.resolve', {
      kind: 'not_found',
      message: 'The link is outside the workspace.',
      code: 'worker.filesystem.link.outsideRoots',
      retry: { kind: 'never' },
    });
    const client = await repositoryClient();
    await expect(
      client.query('file.resolveLink', {
        ...REPO_TARGET,
        chatId: cloudChatLocalId(REPO_CHAT),
        href: '/etc/passwd',
      }),
    ).resolves.toBeNull();
    expect(routes).toEqual([]);
  });

  // The shared table every platform runs (CAN-6665): the refusal set is a
  // security boundary and answers no target, as before; only link.notFound
  // leaves it, and it and a sleeping sandbox reject marked with why, so the
  // shared link says so. Anything else rejects unmarked and stays retryable.
  it.each(FILE_LINK_RESOLVE_CASES)(
    'answers $name as the shared link reads it: $outcome',
    async ({ refusal, outcome, text }) => {
      refuse('worker.filesystem.link.resolve', refusal);
      const client = await repositoryClient();
      const resolving = client.query('file.resolveLink', {
        ...REPO_TARGET,
        chatId: cloudChatLocalId(REPO_CHAT),
        href: '/vercel/sandbox/repos/web/src/a.ts',
      });
      if (outcome === 'refused') {
        await expect(resolving).resolves.toBeNull();
      } else {
        const error: unknown = await resolving.then(
          () => null,
          (cause: unknown) => cause,
        );
        expect(error).toBeInstanceOf(Error);
        const failure = fileLinkFailureOf(error);
        if (outcome === 'failed') {
          expect(failure).toBeNull();
        } else {
          expect(failure?.kind).toBe(outcome);
          expect(failure === null ? null : fileLinkFailureText(failure)).toBe(
            text,
          );
        }
      }
      expect(routes).toEqual([]);
    },
  );

  it('answers no target for a link resolved onto no root the worktree lists', async () => {
    linkResult = {
      fileRootId: 'unlisted-root',
      relativePath: 'src/a.ts',
      name: 'a.ts',
      kind: 'file',
      catalogRevision: 'rev-1',
    };
    const client = await repositoryClient();
    await expect(
      client.query('file.resolveLink', {
        ...REPO_TARGET,
        chatId: cloudChatLocalId(REPO_CHAT),
        href: '/vercel/sandbox/repos/web/src/a.ts',
      }),
    ).resolves.toBeNull();
  });

  it("finds a child root's file by its workspace path", async () => {
    const client = await repositoryClient();
    await client.query('file.roots', REPO_TARGET);
    const index = await client.query('file.index', {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      q: 'repos/web/src',
    });
    expect(index.paths).toEqual(['src/a.ts']);
    // The search walks the root, so the mount's part of the query is dropped.
    const searched = calls.filter(
      ({ method }) => method === 'worker.filesystem.search',
    );
    expect(searched.map(({ params }) => params.query)).toEqual(['src']);
    expect(routes).toEqual([]);
  });

  it("finds a child root's file by a query that starts inside its mount", async () => {
    const client = await repositoryClient();
    await client.query('file.roots', REPO_TARGET);
    const index = await client.query('file.index', {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      q: 'web/src/a',
    });
    expect(index.paths).toEqual(['src/a.ts']);
    // A query inside the mount names every file the root holds.
    const all = await client.query('file.index', {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      q: 'web',
    });
    expect(all.paths).toEqual(['src/a.ts', 'package.json', '.github/ci.yml']);
    expect(routes).toEqual([]);
  });

  it('keeps searching a child root past the matches its workspace path drops', async () => {
    // The mount-stripped query `src` matches 60 deeper files first; none sits
    // under `repos/web/src`, so a single page of 50 would hide `src/main.ts`.
    searchFiles = {
      ...SEARCH_FILES,
      'repo-web': [
        ...Array.from({ length: 60 }, (_, n) => `aaa/src/n${String(n)}.ts`),
        'src/main.ts',
      ],
    };
    const client = await repositoryClient();
    await client.query('file.roots', REPO_TARGET);
    const index = await client.query('file.index', {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      q: 'repos/web/src',
      limit: 50,
    });
    expect(index.paths).toEqual(['src/main.ts']);
    expect(index.truncated).toBe(false);
    expect(routes).toEqual([]);
  });

  it("saves a child root's file over the route once the connection is gone, answering the root's path", async () => {
    let connection: WebCoreConnection | null = await online();
    const client = createCloudCanopyClient({
      shellState: SHELL,
      webCore: () => connection,
    });
    await client.query('file.roots', REPO_TARGET);
    connection = null;
    const saved = await client.command('file.save', {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      relativePath: 'src/a.ts',
      content: 'four',
      expectedVersion: `3:${MTIME}`,
    });
    expect(saved).toMatchObject({
      fileRootLocalId: WEB_ROOT,
      path: 'src/a.ts',
    });
    expect(routes.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `PUT /cloud/chats/${REPO_CHAT}/files/content`,
    ]);
  });

  it('reads a retained child-root request from the workspace root when the roots fall back', async () => {
    refuse('worker.filesystem.roots.list', {
      kind: 'unavailable',
      message: 'Try again.',
      retry: { kind: 'same_request' },
    });
    const client = await repositoryClient();
    await expect(
      resolveCloudSandboxFileRequest(client, {
        ...REPO_TARGET,
        fileRootLocalId: WEB_ROOT,
        relativePath: 'src/a.ts',
      }),
    ).resolves.toMatchObject({
      fileRootLocalId: cloudSandboxFileRootId(
        REPO_TARGET.worktreeId,
        REPO_CHAT,
      ),
      relativePath: 'repos/web/src/a.ts',
    });
  });

  it('moves a retained workspace-path request onto the root that holds it, without a doubled prefix', async () => {
    const client = await repositoryClient();
    const request = await resolveCloudSandboxFileRequest(client, {
      ...REPO_TARGET,
      fileRootLocalId: cloudSandboxFileRootId(
        REPO_TARGET.worktreeId,
        REPO_CHAT,
      ),
      relativePath: 'repos/web/src/a.ts',
    });
    expect(request).toMatchObject({
      fileRootLocalId: WEB_ROOT,
      relativePath: 'src/a.ts',
    });
    expect(cloudSandboxDownloadTarget(request).relativePath).toBe(
      'repos/web/src/a.ts',
    );
  });

  it("changes a child root's own top-level deliverables folder like any other", async () => {
    const client = await repositoryClient();
    await client.query('file.roots', REPO_TARGET);
    calls.length = 0;
    await client.command('file.create', {
      ...REPO_TARGET,
      fileRootLocalId: WEB_ROOT,
      relativePath: 'deliverables/notes.md',
    });
    expect(
      calls.map(({ method, params }) => [method, params.relativePath]),
    ).toEqual([['worker.filesystem.file.write', 'deliverables/notes.md']]);
  });

  it("previews a child root's deliverables-shaped file from its sandbox, never a saved chat deliverable", async () => {
    downloadAsleep = true;
    const result = await resolveCloudDocumentBytes(
      {
        ...REPO_TARGET,
        fileRootLocalId: WEB_ROOT,
        relativePath: 'deliverables/session-1/report.pdf',
      },
      new AbortController().signal,
      undefined,
      {
        savedCopyChats: [
          { chatId: REPO_CHAT, coreAgentSessionId: 'session-1' },
        ],
      },
    );
    expect(result.status).toBe('failed');
    expect(routes.map(({ path }) => path.split('?')[0])).toEqual([
      `/cloud/chats/${REPO_CHAT}/files/download`,
    ]);
  });

  it("keeps a Cowork chat's one workspace root id and a flag-off repository worktree's", async () => {
    const cowork = await files(await online(), COWORK_TARGET);
    expect(cowork.rootId).toBe(
      cloudSandboxFileRootId(COWORK_TARGET.worktreeId, COWORK_CHAT),
    );
    const flagOff = await files(null, REPO_TARGET);
    expect(flagOff.rootId).toBe(
      cloudSandboxFileRootId(REPO_TARGET.worktreeId, REPO_CHAT),
    );
    expect(calls).toEqual([]);
  });
});
