// A cloud chat's saved files (deliverables) listed over the web core
// (CAN-6093): with canopy-web-core-client on, the browser's deliverable
// listing reads `core.artifact.list` (the chat as owner, kind file) on the
// real browser connection against the real web core list, and lists what
// `GET /api/cloud/chats/[chatId]/deliverables` lists with no route called.
// Without a connection it keeps the route, unchanged. A project's workspace
// files list the same way at revision 3 (CAN-6924), with each file's origin.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/agentic-core/config', () => ({
  ...jest.requireActual('@/lib/agentic-core/config'),
  isAgenticCoreEnabledByDeployment: () => true,
}));
jest.mock('@/lib/feature-flags/cloud', () => ({
  isCloudAgentsEnabledForBrowserUser: async () => true,
  resolveCloudSurface: async () => 'available',
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: async () => ({
    ok: true,
    user: { id: 7, isAnonymous: false },
  }),
  jsonError: (status: number, error: string) =>
    Response.json({ error }, { status }),
}));
jest.mock('@/lib/cloud/cloud-service', () => ({
  getOwnedChat: async (userId: number, chatId: string) =>
    userId === 7 && chatId === mockChat
      ? { accountId: 'acct-7', coreAgentSessionId: 'session-1' }
      : null,
}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: jest.requireActual('@/lib/agentic-core/core-facade')
    .CoreApiError,
  getCoreFacade: () => ({
    // The REST attachment list's row, with the content source only it sends.
    listSessionAttachments: async () => [
      {
        attachmentId: '99999999-9999-4999-8999-999999999999',
        filename: 'brief.pdf',
        mediaType: 'application/pdf',
        size: 10,
        contentSha256: 'a'.repeat(64),
        storageKind: 'blob',
        source: 'https://core.test/attachments/brief',
      },
    ],
    // An attachment beside the deliverables, which the listing leaves out.
    listSessionAttachmentRows: async () => {
      mockAttachments.onRead?.();
      return [
        {
          id: '99999999-9999-4999-8999-999999999999',
          filename: 'brief.pdf',
          mediaType: 'application/pdf',
          size: 10,
          contentSha256: 'a'.repeat(64),
          storageKind: 'blob',
          contentPath: '/attachments/brief',
          createdAt: '2026-11-10T00:00:00.000Z',
        },
        ...mockAttachments.more,
      ];
    },
    // Core's pages, by its own cursor.
    listSessionDeliverables: async (
      _account: string,
      _session: string,
      { limit = 100, cursor }: { limit?: number; cursor?: string },
    ) => {
      mockCoreReads.push(cursor);
      if (mockDeliverablesDown.down)
        throw new Error('Core deliverables unavailable');
      const start = cursor === undefined ? 0 : Number(cursor);
      const end = start + limit;
      return {
        deliverables: mockDeliverables.slice(start, end),
        nextCursor: end < mockDeliverables.length ? String(end) : null,
      };
    },
  }),
}));

/** The project's files as the REST files GET and the web core both read them. */
jest.mock('@/lib/cloud/cloud-workspace-files', () => ({
  ...jest.requireActual('@/lib/cloud/cloud-workspace-files'),
  listCloudWorkspaceFiles: async ({
    userId,
    workspaceId,
    adopt = true,
  }: {
    userId: number;
    workspaceId: string;
    adopt?: boolean;
  }) => {
    if (userId !== 7 || workspaceId !== mockWorkspace)
      throw new Error(`No files for ${workspaceId}`);
    mockListHook.run?.(adopt);
    return { items: [...mockWorkspaceFiles], reconcile: mockReconcile.state };
  },
}));
jest.mock('@/lib/cloud/workspace-files-capability', () => ({
  workspaceFilesEnabled: () => true,
}));

/** The REST routes the browser called, by path; the flag-on path calls none. */
const routeCalls: string[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string): Promise<Response> => {
    routeCalls.push(path);
    if (path.endsWith('/attachments')) return callAttachmentsRoute(path);
    return path.startsWith('/cloud/workspaces/')
      ? callWorkspaceFilesRoute(path)
      : callDeliverablesRoute(path);
  },
}));

import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import type { RemoteControlChatSummaryEntity } from '@/components/remote-control/remote-control-types';
import { GET as attachmentsRoute } from '@/app/api/cloud/chats/[chatId]/attachments/route';
import { GET as deliverablesRoute } from '@/app/api/cloud/chats/[chatId]/deliverables/route';
import { GET as workspaceFilesRoute } from '@/app/api/cloud/workspaces/[workspaceId]/files/route';
import { WEB_CORE_ARTIFACT_HANDLERS } from '@/lib/web-core/artifacts';
import { WebCoreError } from '@/lib/web-core/operations';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import {
  CORE_ARTIFACT_LIST_ORIGIN_REVISION,
  CoreArtifactListParamsSchema,
  CoreArtifactListResultSchema,
  CoreArtifactSchema,
} from '@canopy/protocol/canopy-core';
import type { WebCoreArtifactSources } from '@/lib/web-core/artifacts';
import type { CloudWorkspaceFileRow } from '@/lib/cloud/cloud-workspace-files';
import {
  listCloudWorkspaceFiles,
  type CloudWorkspaceFile,
} from '../cloud-workspace-files';
import type { CanopyClient } from '@canopy/app-core';
import {
  fetchChatDeliverableFiles,
  type CloudDeliverableFile,
} from '../cloud-deliverables';
import {
  fetchDeliverableTree,
  findDurableDeliverable,
} from '../deliverables-fallback';
import { resolveSavedDeliverableMetadata } from '../saved-deliverable-preview';
import { cloudChatLocalId } from '../cloud-snapshot';
import { listCloudAttachmentRows } from '../cloud-attachments';
import { CloudFileMentionSearch } from '@/components/remote-control/chat/use-cloud-file-mention-search';

const mockChat = '11111111-1111-4111-8111-111111111111';
/** Core's deliverable page reads, by cursor. */
const mockCoreReads: (string | undefined)[] = [];
/** More attachments, and a hook run on each read to change them between pages. */
const mockAttachments: {
  more: Record<string, unknown>[];
  onRead: (() => void) | null;
} = { more: [], onRead: null };
/** Whether Core's deliverable list fails, when a case sets it. */
const mockDeliverablesDown = { down: false };
const OTHER_CHAT = '22222222-2222-4222-8222-222222222222';
const mockWorkspace = '77777777-7777-4777-8777-777777777777';
const mockLiveSession = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const mockGoneSession = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
/**
 * Runs on each read of the project's files, to change them between pages;
 * `adopt` says whether the read advances the adoption of older files.
 */
const mockListHook: { run: ((adopt: boolean) => void) | null } = { run: null };
/** The project's file adoption state, as each read finds it. */
const mockReconcile: { state: 'done' | 'partial' | 'failed' } = {
  state: 'done',
};

function workspaceFileRow(
  n: number,
  origin: { session: string; chat: string | null } | null,
): CloudWorkspaceFileRow {
  const id = `88888888-8888-4888-8888-88888888888${n}`;
  return {
    id,
    name: `notes-${n}.md`,
    origin: origin === null ? 'UPLOAD' : 'GENERATED',
    originAgentSessionId: origin?.session ?? null,
    removedAt: null,
    version: {
      id: `99999999-9999-4999-8999-99999999999${n}`,
      number: n + 1,
      sourceKind: origin === null ? 'UPLOAD' : 'DELIVERABLE',
      createdByAgentSessionId: origin?.session ?? null,
      filename: `notes-${n}.md`,
      mediaType: 'text/markdown',
      size: 10 + n,
      contentSha256: String(n).repeat(64),
      createdAt: '2026-11-20T00:00:00.000Z',
    },
    contentPath: `/context-accounts/acct-7/workspaces/sandbox-7/files/${id}/content`,
    createdAt: `2026-11-2${n}T00:00:00.000Z`,
    updatedAt: `2026-11-2${n}T00:00:00.000Z`,
    originChatId: origin?.chat ?? null,
  };
}

/** An upload, a file of a chat still listed, and one whose chat is gone. */
const mockWorkspaceFiles = [
  workspaceFileRow(1, null),
  workspaceFileRow(2, { session: mockLiveSession, chat: mockChat }),
  workspaceFileRow(3, { session: mockGoneSession, chat: null }),
];

/** 600 saved files: more than one page on both paths. */
const mockDeliverables = Array.from({ length: 600 }, (_, index) => {
  const n = String(index).padStart(3, '0');
  return {
    deliverableId: `00000000-0000-4000-8000-000000000${n}`,
    filename: index === 599 ? 'report.md' : `file-${n}.txt`,
    mediaType: 'text/plain',
    sizeBytes: index,
    contentSha256: n.padEnd(64, 'b'),
    createdAt: new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString(),
    contentPath: `/sessions/session-1/deliverables/${n}`,
  };
});

function callWorkspaceFilesRoute(path: string): Promise<Response> {
  const url = new URL(`https://canopy.test/api${path}`);
  const match = /^\/api\/cloud\/workspaces\/([^/]+)\/files$/.exec(url.pathname);
  if (!match) throw new Error(`No route for ${path}`);
  return workspaceFilesRoute(new Request(url), {
    params: Promise.resolve({
      workspaceId: decodeURIComponent(match[1] ?? ''),
    }),
  });
}

function callAttachmentsRoute(path: string): Promise<Response> {
  const url = new URL(`https://canopy.test/api${path}`);
  const match = /^\/api\/cloud\/chats\/([^/]+)\/attachments$/.exec(
    url.pathname,
  );
  if (!match) throw new Error(`No route for ${path}`);
  return attachmentsRoute(new Request(url), {
    params: Promise.resolve({ chatId: decodeURIComponent(match[1] ?? '') }),
  });
}

function callDeliverablesRoute(path: string): Promise<Response> {
  const url = new URL(`https://canopy.test/api${path}`);
  const match = /^\/api\/cloud\/chats\/([^/]+)\/deliverables$/.exec(
    url.pathname,
  );
  if (!match) throw new Error(`No route for ${path}`);
  return deliverablesRoute(new Request(url), {
    params: Promise.resolve({ chatId: decodeURIComponent(match[1] ?? '') }),
  });
}

const session = webCoreTestSession(7);
/** Runs before each web core list call, by its count, when a case sets it. */
const mockBeforeList: { run: ((call: number) => void) | null } = { run: null };
const owners: WebCoreConnection[] = [];
const listCalls: Record<string, unknown>[] = [];

/** The real browser connection to a test core serving the web core's list. */
async function open(): Promise<WebCoreConnection> {
  const core = new FakeLeaseCore();
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: {
        'core.artifact.list': async (params: Record<string, unknown>) => {
          listCalls.push(params);
          mockBeforeList.run?.(listCalls.length);
          try {
            return await WEB_CORE_ARTIFACT_HANDLERS.list(
              (await import('@/lib/web-core/artifacts')).ARTIFACT_SOURCES,
              session,
              CoreArtifactListParamsSchema.parse(params),
            );
          } catch (error) {
            if (error instanceof WebCoreError)
              throw new CanonicalCoreError(error.payload);
            throw error;
          }
        },
      },
      initialize: {
        capabilities: {
          operations: [
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.artifact.list',
          ],
          events: [],
          streams: [],
          // The web core's manifest revision (CAN-6924).
          schemaRevisions: {
            'core.artifact.list': CORE_ARTIFACT_LIST_ORIGIN_REVISION,
          },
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
  const owner = createWebCoreConnection({
    fetch: (path, init) => http.fetch(`/api${path}`, init),
  });
  owners.push(owner);
  await new Promise<void>((resolve) => {
    if (owner.getSnapshot().state === 'online') return resolve();
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== 'online') return;
      stop();
      resolve();
    });
  });
  return owner;
}

/** The rows by id, without the route's contentPath (`toEqual` skips undefined). */
function byId(
  files: readonly CloudDeliverableFile[],
): Record<string, CloudDeliverableFile> {
  return Object.fromEntries(
    files.map((file) => [
      file.deliverableId,
      { ...file, contentPath: undefined },
    ]),
  );
}

beforeEach(() => {
  routeCalls.length = 0;
  listCalls.length = 0;
  mockCoreReads.length = 0;
  mockDeliverablesDown.down = false;
});
afterEach(() => {
  for (const owner of owners.splice(0)) owner.close();
});

it('lists what the route lists, with no route called', async () => {
  const rest = await fetchChatDeliverableFiles(mockChat, { strict: true });
  expect(rest).toHaveLength(600);
  // The route reads Core's 6 pages once.
  expect(mockCoreReads).toHaveLength(6);
  routeCalls.length = 0;
  mockCoreReads.length = 0;
  const webCore = await open();
  for (const strict of [true, false]) {
    const listed = await fetchChatDeliverableFiles(mockChat, {
      strict,
      webCore,
    });
    expect(byId(listed)).toEqual(byId(rest));
  }
  expect(routeCalls).toEqual([]);
  expect(listCalls[0]).toEqual({
    owner: { kind: 'chat', id: mockChat },
    kinds: ['file'],
    states: [],
    cursor: null,
    limit: 500,
    revision: CORE_ARTIFACT_LIST_ORIGIN_REVISION,
  });
  // The operation's largest page, so the web core, which reads the chat's
  // whole inventory for each page, reads it at most 4 times (2000 files).
  expect(listCalls.map((call) => call.cursor)).toEqual([
    null,
    expect.any(String),
    null,
    expect.any(String),
  ]);
  expect(mockCoreReads).toHaveLength(2 * 2 * 6);
});

it('lists every saved file once when one is deleted between pages', async () => {
  const deleted = mockDeliverables.length - 1;
  const removed = mockDeliverables[deleted];
  // The newest, which the first page lists, is deleted before the second.
  mockBeforeList.run = (call) => {
    if (call === 2) mockDeliverables.splice(deleted, 1);
  };
  try {
    const listed = await fetchChatDeliverableFiles(mockChat, {
      strict: true,
      webCore: await open(),
    });
    expect(listCalls).toHaveLength(2);
    const ids = listed.map((file) => file.deliverableId);
    expect(ids).toHaveLength(600);
    expect(new Set(ids).size).toBe(600);
  } finally {
    mockBeforeList.run = null;
    if (removed !== undefined && mockDeliverables.length < 600)
      mockDeliverables.push(removed);
  }
});

it('lists nothing for a chat the caller cannot see, as the route does', async () => {
  const webCore = await open();
  expect(await fetchChatDeliverableFiles(OTHER_CHAT)).toEqual([]);
  expect(await fetchChatDeliverableFiles(OTHER_CHAT, { webCore })).toEqual([]);
  await expect(
    fetchChatDeliverableFiles(OTHER_CHAT, { strict: true }),
  ).rejects.toThrow('Saved files request failed (404).');
  await expect(
    fetchChatDeliverableFiles(OTHER_CHAT, { strict: true, webCore }),
  ).rejects.toThrow('Saved files request failed (404).');
  expect(routeCalls).toHaveLength(2);
});

it('keeps the route without a connection, unchanged', async () => {
  const files = await fetchChatDeliverableFiles(mockChat, { strict: true });
  expect(files[0]).toEqual({
    ...mockDeliverables[0],
    chatId: mockChat,
    relativePath: `deliverables/.by-id/${mockChat}/${mockDeliverables[0]?.deliverableId}/file-000.txt`,
  });
  expect(routeCalls).toEqual([
    ...[undefined, 100, 200, 300, 400, 500].map(
      (cursor) =>
        `/cloud/chats/${mockChat}/deliverables?limit=100${cursor === undefined ? '' : `&cursor=${cursor}`}`,
    ),
  ]);
  expect(listCalls).toEqual([]);
});

it("passes the connection through the listing's callers", async () => {
  const webCore = await open();
  const chats = [{ chatId: mockChat, coreAgentSessionId: 'session-1' }];
  const tree = await fetchDeliverableTree(chats, webCore);
  expect(tree.get('session-1')).toHaveLength(600);
  expect(
    await findDurableDeliverable(
      chats,
      'deliverables/session-1/report.md',
      webCore,
    ),
  ).toEqual({
    chatId: mockChat,
    deliverableId: mockDeliverables[599]?.deliverableId,
  });
  const summary: Pick<
    RemoteControlChatSummaryEntity,
    'chatId' | 'workspaceLocalId' | 'worktreeLocalId'
  > = {
    chatId: cloudChatLocalId(mockChat),
    workspaceLocalId: 'cloud:ws:ws-1',
    worktreeLocalId: 'cloud:wt:wt-1',
  };
  const client = {
    query: async () => ({ chatSummaries: [summary] }),
  } as unknown as CanopyClient;
  const file = await resolveSavedDeliverableMetadata(
    client,
    {
      projectId: 'cloud:ws:ws-1',
      worktreeId: 'cloud:wt:wt-1',
      relativePath: `deliverables/.by-id/${mockChat}/${mockDeliverables[599]?.deliverableId}/report.md`,
    },
    new AbortController().signal,
    webCore,
  );
  expect(file.filename).toBe('report.md');
  expect(routeCalls).toEqual([]);
});

// Revision 2 of core.artifact.list (CAN-7008): each workspace file carries its
// current version's id, which a desktop replacement names as its expected
// version. A request without the revision reads revision 1's rows unchanged.
// Revision 3 (CAN-6924) adds each file's version number and origin, and the
// project's file adoption state, listing a partial adoption revision 2 refuses.
describe('core.artifact.list revisions 2 and 3 (CAN-7008, CAN-6924)', () => {
  const WORKSPACE = '33333333-3333-4333-8333-333333333333';
  const workspaceFile: CloudWorkspaceFileRow = {
    id: '44444444-4444-4444-8444-444444444444',
    name: 'budget.csv',
    origin: 'UPLOAD',
    originAgentSessionId: null,
    removedAt: null,
    version: {
      id: '55555555-5555-4555-8555-555555555555',
      number: 3,
      sourceKind: 'UPLOAD',
      createdByAgentSessionId: null,
      filename: 'budget.csv',
      mediaType: 'text/csv',
      size: 42,
      contentSha256: 'c'.repeat(64),
      createdAt: '2026-11-12T00:00:00.000Z',
    },
    contentPath: '/workspaces/files/budget',
    createdAt: '2026-11-10T00:00:00.000Z',
    updatedAt: '2026-11-12T00:00:00.000Z',
    originChatId: null,
  };
  let reconcile: 'done' | 'partial' = 'done';
  /** Files beside `workspaceFile`, for paging. */
  const extraFiles: CloudWorkspaceFileRow[] = [];
  const sources: WebCoreArtifactSources = {
    chat: async (userId, chatId) =>
      userId === 7 && chatId === mockChat
        ? {
            attachments: [
              {
                id: '66666666-6666-4666-8666-666666666666',
                filename: 'brief.pdf',
                mediaType: 'application/pdf',
                size: 10,
                contentSha256: 'a'.repeat(64),
                storageKind: 'blob',
                contentPath: '/attachments/brief',
                createdAt: '2026-11-10T00:00:00.000Z',
              },
            ],
            deliverables: [],
          }
        : null,
    workspace: async (userId, workspaceId) =>
      userId === 7 && workspaceId === WORKSPACE
        ? { items: [workspaceFile, ...extraFiles], reconcile }
        : null,
    workspaceFilesEnabled: () => true,
  };
  const listOf = (
    owner: { kind: 'chat' | 'workspace'; id: string },
    revision?: 2 | 3,
  ) =>
    WEB_CORE_ARTIFACT_HANDLERS.list(
      sources,
      session,
      CoreArtifactListParamsSchema.parse({
        owner,
        kinds: [],
        states: [],
        cursor: null,
        limit: 100,
        ...(revision === undefined ? {} : { revision }),
      }),
    );
  /** Revision 1's row, which a client built before revision 2 parses. */
  const RevisionOneArtifactSchema = CoreArtifactSchema.omit({
    versionId: true,
  });

  it("reads revision 1's workspace file rows unchanged without the revision", async () => {
    const result = await listOf({ kind: 'workspace', id: WORKSPACE });
    expect(JSON.stringify(result)).toBe(
      JSON.stringify({
        artifacts: [
          {
            owner: { kind: 'workspace', id: WORKSPACE },
            availability: 'available',
            transfer: null,
            artifactId: `wsf:${WORKSPACE}:${workspaceFile.id}`,
            kind: 'file',
            name: 'budget.csv',
            mediaType: 'text/csv',
            sizeBytes: 42,
            sha256: 'c'.repeat(64),
            createdAt: '2026-11-10T00:00:00.000Z',
          },
        ],
        nextCursor: null,
      }),
    );
    for (const artifact of result.artifacts)
      expect(RevisionOneArtifactSchema.safeParse(artifact).success).toBe(true);
  });

  it('adds each workspace file its current version id at revision 2, and nothing else', async () => {
    const before = await listOf({ kind: 'workspace', id: WORKSPACE });
    const after = await listOf({ kind: 'workspace', id: WORKSPACE }, 2);
    expect(CoreArtifactListResultSchema.parse(after)).toEqual(after);
    expect(after.artifacts).toEqual(
      before.artifacts.map((artifact) => ({
        ...artifact,
        versionId: workspaceFile.version.id,
      })),
    );
  });

  it("leaves a chat's attachment rows unchanged at revision 2", async () => {
    const chat = { kind: 'chat' as const, id: mockChat };
    const before = await listOf(chat);
    const after = await listOf(chat, 2);
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
    expect(after.artifacts.map((artifact) => artifact.kind)).toEqual([
      'attachment',
    ]);
    expect(after.artifacts[0]).not.toHaveProperty('versionId');
  });

  it("adds each workspace file its version number and origin at revision 3, and the files' adoption state", async () => {
    const before = await listOf({ kind: 'workspace', id: WORKSPACE }, 2);
    const after = await listOf({ kind: 'workspace', id: WORKSPACE }, 3);
    expect(CoreArtifactListResultSchema.parse(after)).toEqual(after);
    expect(after).toEqual({
      ...before,
      artifacts: before.artifacts.map((artifact) => ({
        ...artifact,
        versionNumber: 3,
        originAgentSessionId: null,
        originChatId: null,
      })),
      reconcile: 'done',
    });
  });

  it("continues revision 3's pages after the last row listed, however the files changed between pages", async () => {
    const page = (cursor: string | null, revision: 2 | 3) =>
      WEB_CORE_ARTIFACT_HANDLERS.list(
        sources,
        session,
        CoreArtifactListParamsSchema.parse({
          owner: { kind: 'workspace', id: WORKSPACE },
          kinds: [],
          states: [],
          cursor,
          limit: 1,
          revision,
        }),
      );
    const older = (id: string, createdAt: string): CloudWorkspaceFileRow => ({
      ...workspaceFile,
      id,
      createdAt,
    });
    const B = '44444444-4444-4444-8444-444444444445';
    const C = '44444444-4444-4444-8444-444444444446';
    const D = '44444444-4444-4444-8444-444444444447';
    const NEWER = '44444444-4444-4444-8444-444444444448';
    const listed = (result: { artifacts: readonly { artifactId: string }[] }) =>
      result.artifacts.map(({ artifactId }) =>
        artifactId.slice(`wsf:${WORKSPACE}:`.length),
      );
    extraFiles.push(
      older(B, '2026-11-09T00:00:00.000Z'),
      older(C, '2026-11-08T00:00:00.000Z'),
      older(D, '2026-11-07T00:00:00.000Z'),
    );
    try {
      const first = await page(null, 3);
      expect(listed(first)).toEqual([workspaceFile.id]);
      // A newer file Core registered between pages, as its reads do: the
      // next page is not refused and repeats nothing.
      extraFiles.push(older(NEWER, '2026-11-20T00:00:00.000Z'));
      const second = await page(first.nextCursor, 3);
      expect(listed(second)).toEqual([B]);
      // A listed row removed and a later row replaced since: the next page
      // skips nothing and shows the replaced row's current version.
      extraFiles.splice(0, 1);
      const [c] = extraFiles;
      if (c === undefined) throw new Error('no file to replace');
      extraFiles[0] = {
        ...c,
        version: { ...c.version, id: '55555555-5555-4555-8555-555555555556' },
      };
      const third = await page(second.nextCursor, 3);
      expect(listed(third)).toEqual([C]);
      expect(third.artifacts[0]?.versionId).toBe(
        '55555555-5555-4555-8555-555555555556',
      );
      // A cursor this core did not issue is refused.
      await expect(page('not-a-cursor', 3)).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
      // So is one another listing issued: another owner, or other filters.
      const elsewhere = (
        owner: { kind: 'chat' | 'workspace'; id: string },
        kinds: string[],
      ) =>
        WEB_CORE_ARTIFACT_HANDLERS.list(
          sources,
          session,
          CoreArtifactListParamsSchema.parse({
            owner,
            kinds,
            states: [],
            cursor: first.nextCursor,
            limit: 1,
            revision: 3,
          }),
        );
      await expect(
        elsewhere({ kind: 'chat', id: mockChat }, []),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      await expect(
        elsewhere({ kind: 'workspace', id: WORKSPACE }, ['file']),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      // A key this listing's tag carries but no row could have is refused too.
      const [, , listing] = JSON.parse(
        Buffer.from(first.nextCursor ?? '', 'base64url').toString('utf8'),
      ) as [string, string, string];
      for (const key of [
        ['', `wsf:${WORKSPACE}:${workspaceFile.id}`],
        ['9999-not-a-time', `wsf:${WORKSPACE}:${workspaceFile.id}`],
        ['2026-11-10T00:00:00.000Z', ''],
      ])
        await expect(
          page(
            Buffer.from(JSON.stringify([...key, listing])).toString(
              'base64url',
            ),
            3,
          ),
        ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      // Revision 2 keeps its offset cursor, byte for byte.
      expect((await page(null, 2)).nextCursor).toBe('1');
    } finally {
      extraFiles.length = 0;
    }
  });

  it('lists a partial adoption at revision 3, which revision 2 refuses as unavailable', async () => {
    reconcile = 'partial';
    try {
      await expect(
        listOf({ kind: 'workspace', id: WORKSPACE }, 2),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      const listed = await listOf({ kind: 'workspace', id: WORKSPACE }, 3);
      expect(listed.reconcile).toBe('partial');
      expect(listed.artifacts.map((artifact) => artifact.name)).toEqual([
        'budget.csv',
      ]);
    } finally {
      reconcile = 'done';
    }
  });

  it('refuses an attachment Core sent without createdAt as unavailable, to retry', async () => {
    const skewed: WebCoreArtifactSources = {
      ...sources,
      chat: async (userId, chatId) => {
        const chat = await sources.chat(userId, chatId);
        return chat === null
          ? null
          : {
              ...chat,
              attachments: chat.attachments.map(
                ({ createdAt: _createdAt, ...row }) => row,
              ),
            };
      },
    };
    await expect(
      WEB_CORE_ARTIFACT_HANDLERS.list(
        skewed,
        session,
        CoreArtifactListParamsSchema.parse({
          owner: { kind: 'chat', id: mockChat },
          kinds: ['attachment'],
          states: [],
          cursor: null,
          limit: 100,
        }),
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
  });

  it("leaves a chat's attachment rows unchanged at revision 3, with no adoption state", async () => {
    const chat = { kind: 'chat' as const, id: mockChat };
    expect(JSON.stringify(await listOf(chat, 3))).toBe(
      JSON.stringify(await listOf(chat)),
    );
  });
});

describe("a chat's attachments section over the web core (CAN-6924)", () => {
  it('lists what the attachments GET lists, with no route called', async () => {
    const route = await listCloudAttachmentRows({ chatId: mockChat });
    expect(routeCalls).toEqual([`/cloud/chats/${mockChat}/attachments`]);
    routeCalls.length = 0;
    const webCore = await open();
    const listed = await listCloudAttachmentRows({ chatId: mockChat, webCore });
    expect(routeCalls).toEqual([]);
    expect(listCalls).toEqual([
      expect.objectContaining({
        owner: { kind: 'chat', id: mockChat },
        kinds: ['attachment'],
      }),
    ]);
    const shown = route.map(({ attachmentId, filename, mediaType, size }) => ({
      attachmentId,
      filename,
      mediaType,
      size,
    }));
    expect(shown).toHaveLength(1);
    expect(listed).toEqual(shown);
  });

  it('lists over the route on a connection refused for good', async () => {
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
    const listed = await listCloudAttachmentRows({
      chatId: mockChat,
      webCore: refused,
    });
    expect(listed.map(({ filename }) => filename)).toEqual(['brief.pdf']);
    expect(routeCalls).toEqual([`/cloud/chats/${mockChat}/attachments`]);
    expect(listCalls).toEqual([]);
  });

  it('lists every attachment once when one is deleted between pages', async () => {
    // 500 newer than brief.pdf: two pages, brief.pdf alone on the second.
    mockAttachments.more = Array.from({ length: 500 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      filename: `photo-${index}.png`,
      mediaType: 'image/png',
      size: 1,
      contentSha256: 'c'.repeat(64),
      storageKind: 'blob',
      contentPath: `/attachments/${index}`,
      createdAt: new Date(Date.UTC(2026, 10, 11, 0, index)).toISOString(),
    }));
    let reads = 0;
    mockAttachments.onRead = () => {
      reads += 1;
      // One the first page listed is deleted before the second is read.
      if (reads === 2) mockAttachments.more.pop();
    };
    try {
      const listed = await listCloudAttachmentRows({
        chatId: mockChat,
        webCore: await open(),
      });
      expect(reads).toBe(2);
      expect(listed).toHaveLength(501);
      expect(listed.map(({ filename }) => filename)).toContain('brief.pdf');
    } finally {
      mockAttachments.more = [];
      mockAttachments.onRead = null;
    }
  });

  it("lists the attachments while Core's deliverable list fails, never reading it", async () => {
    mockDeliverablesDown.down = true;
    const webCore = await open();
    const listed = await listCloudAttachmentRows({ chatId: mockChat, webCore });
    expect(listed.map(({ filename }) => filename)).toEqual(['brief.pdf']);
    expect(mockCoreReads).toEqual([]);
  });
});

describe("a project's workspace files over the web core (CAN-6924)", () => {
  const workspaceId = `cloud:ws:${mockWorkspace}`;
  /** The fields the files section and mention search read. */
  const shown = (files: readonly CloudWorkspaceFile[]) =>
    Object.fromEntries(
      files.map((file) => [
        file.id,
        {
          name: file.name,
          originAgentSessionId: file.originAgentSessionId,
          originChatId: file.originChatId,
          version: {
            id: file.version.id,
            number: file.version.number,
            mediaType: file.version.mediaType,
          },
        },
      ]),
    );

  it('lists what the files GET lists, each origin included, with no route called', async () => {
    const route = await listCloudWorkspaceFiles({ workspaceId });
    expect(routeCalls).toEqual([`/cloud/workspaces/${mockWorkspace}/files`]);
    routeCalls.length = 0;
    const webCore = await open();
    const listed = await listCloudWorkspaceFiles({ workspaceId, webCore });
    expect(routeCalls).toEqual([]);
    expect(listCalls).toEqual([
      expect.objectContaining({
        owner: { kind: 'workspace', id: mockWorkspace },
        revision: CORE_ARTIFACT_LIST_ORIGIN_REVISION,
      }),
    ]);
    expect(listed.reconcile).toBe('done');
    expect(shown(listed.items)).toEqual(shown(route.items));
    expect(
      listed.items.map((file) => [
        file.originAgentSessionId,
        file.originChatId,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [null, null],
        [mockLiveSession, mockChat],
        [mockGoneSession, null],
      ]),
    );
  });

  it('lists every file once when Core registers one between pages, with no relist', async () => {
    const bulk = Array.from({ length: 500 }, (_, index) => ({
      ...workspaceFileRow(1, null),
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      name: `bulk-${index}.md`,
    }));
    const late = {
      ...workspaceFileRow(1, null),
      id: '00000000-0000-4000-8000-999999999999',
      name: 'late.md',
    };
    const before = mockWorkspaceFiles.length;
    mockWorkspaceFiles.push(...bulk);
    let reads = 0;
    mockListHook.run = () => {
      reads += 1;
      // Registered while the second page is read, as Core's reads do.
      if (reads === 2) mockWorkspaceFiles.push(late);
    };
    try {
      const listed = await listCloudWorkspaceFiles({
        workspaceId,
        webCore: await open(),
      });
      const ids = listed.items.map((file) => file.id);
      expect(ids).toHaveLength(before + 501);
      expect(new Set(ids).size).toBe(ids.length);
      // It sorts after the second page's key, so that page lists it.
      expect(ids).toContain(late.id);
      // Two pages, none refused.
      expect(reads).toBe(2);
    } finally {
      mockListHook.run = null;
      mockWorkspaceFiles.splice(before);
    }
  });

  it("finishes a long listing while adoption runs, keeping the first page's state", async () => {
    const bulk = Array.from({ length: 500 }, (_, index) => ({
      ...workspaceFileRow(1, null),
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      name: `bulk-${index}.md`,
    }));
    const before = mockWorkspaceFiles.length;
    mockWorkspaceFiles.push(...bulk);
    const reads: boolean[] = [];
    // Each adopting read adopts one more older file and reports its pass
    // failed; a read that does not adopt finds the adoption still partial.
    mockListHook.run = (adopt) => {
      reads.push(adopt);
      if (adopt)
        mockWorkspaceFiles.push({
          ...workspaceFileRow(1, null),
          id: `00000000-0000-4000-8000-a${String(reads.length).padStart(11, '0')}`,
          name: `adopted-${reads.length}.md`,
        });
      mockReconcile.state = adopt ? 'failed' : 'partial';
    };
    try {
      const listed = await listCloudWorkspaceFiles({
        workspaceId,
        webCore: await open(),
      });
      // Only the first page adopts, so the second is not refused.
      expect(reads).toEqual([true, false]);
      expect(listed.items).toHaveLength(before + 501);
      expect(listed.reconcile).toBe('failed');
    } finally {
      mockListHook.run = null;
      mockReconcile.state = 'done';
      mockWorkspaceFiles.splice(before);
    }
  });

  it('stops reading pages once a mention search is canceled', async () => {
    const bulk = Array.from({ length: 500 }, (_, index) => ({
      ...workspaceFileRow(1, null),
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      name: `bulk-${index}.md`,
    }));
    const before = mockWorkspaceFiles.length;
    mockWorkspaceFiles.push(...bulk);
    const surface = process.env.NEXT_PUBLIC_WORKSPACE_FILES_ENABLED;
    process.env.NEXT_PUBLIC_WORKSPACE_FILES_ENABLED = 'true';
    const search = new CloudFileMentionSearch(
      {
        client: {
          query: async () => [],
        } as unknown as CanopyClient,
        enabled: true,
        workspaceLocalId: workspaceId,
        worktreeLocalId: 'cloud:wt:worktree-1',
      },
      0,
      true,
      await open(),
    );
    let reads = 0;
    // The aborted listing's rejection is the search's own, never reported.
    const errors = jest.spyOn(console, 'error');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    // The user moves on while Core reads the first of two pages.
    mockListHook.run = () => {
      reads += 1;
      search.dispose();
    };
    try {
      search.activate();
      await expect(search.search('bulk')).resolves.toEqual([]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(reads).toBe(1);
      expect(errors).not.toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      errors.mockRestore();
      process.off('unhandledRejection', onUnhandled);
      mockListHook.run = null;
      process.env.NEXT_PUBLIC_WORKSPACE_FILES_ENABLED = surface;
      mockWorkspaceFiles.splice(before);
    }
  });

  it('shows a partial adoption with its files, as the route does', async () => {
    mockReconcile.state = 'partial';
    try {
      const route = await listCloudWorkspaceFiles({ workspaceId });
      const listed = await listCloudWorkspaceFiles({
        workspaceId,
        webCore: await open(),
      });
      expect(listed.reconcile).toBe('partial');
      expect(route.reconcile).toBe('partial');
      expect(shown(listed.items)).toEqual(shown(route.items));
    } finally {
      mockReconcile.state = 'done';
    }
  });
});
