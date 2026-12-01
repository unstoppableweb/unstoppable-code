// A cloud chat's saved files (deliverables) listed over the web core
// (CAN-6093): with canopy-web-core-client on, the browser's deliverable
// listing reads `core.artifact.list` (the chat as owner, kind file) on the
// real browser connection against the real web core list, and lists what
// `GET /api/cloud/chats/[chatId]/deliverables` lists with no route called.
// Without a connection it keeps the route, unchanged.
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
    // An attachment beside the deliverables, which the listing leaves out.
    listSessionAttachmentRows: async () => [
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
    ],
    // Core's pages, by its own cursor.
    listSessionDeliverables: async (
      _account: string,
      _session: string,
      { limit = 100, cursor }: { limit?: number; cursor?: string },
    ) => {
      mockCoreReads.push(cursor);
      const start = cursor === undefined ? 0 : Number(cursor);
      const end = start + limit;
      return {
        deliverables: mockDeliverables.slice(start, end),
        nextCursor: end < mockDeliverables.length ? String(end) : null,
      };
    },
  }),
}));

/** The REST routes the browser called, by path; the flag-on path calls none. */
const routeCalls: string[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  fetchBackendUrl: (path: string): Promise<Response> => {
    routeCalls.push(path);
    return callDeliverablesRoute(path);
  },
}));

import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import type { RemoteControlChatSummaryEntity } from '@/components/remote-control/remote-control-types';
import { GET as deliverablesRoute } from '@/app/api/cloud/chats/[chatId]/deliverables/route';
import { WEB_CORE_ARTIFACT_HANDLERS } from '@/lib/web-core/artifacts';
import { WebCoreError } from '@/lib/web-core/operations';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import {
  CoreArtifactListParamsSchema,
  CoreArtifactListResultSchema,
  CoreArtifactSchema,
} from '@canopy/protocol/canopy-core';
import type { WebCoreArtifactSources } from '@/lib/web-core/artifacts';
import type { CoreWorkspaceFileRef } from '@/lib/agentic-core/types';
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

const mockChat = '11111111-1111-4111-8111-111111111111';
/** Core's deliverable page reads, by cursor. */
const mockCoreReads: (string | undefined)[] = [];
const OTHER_CHAT = '22222222-2222-4222-8222-222222222222';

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
  });
  // The operation's largest page, so the web core, which reads the chat's
  // whole inventory for each page, reads it at most 4 times (2000 files).
  expect(listCalls.map((call) => call.cursor)).toEqual([
    null,
    '500',
    null,
    '500',
  ]);
  expect(mockCoreReads).toHaveLength(2 * 2 * 6);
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
describe('core.artifact.list revision 2 (CAN-7008)', () => {
  const WORKSPACE = '33333333-3333-4333-8333-333333333333';
  const workspaceFile: CoreWorkspaceFileRef = {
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
  };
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
      userId === 7 && workspaceId === WORKSPACE ? [workspaceFile] : null,
    workspaceFilesEnabled: () => true,
  };
  const listOf = (
    owner: { kind: 'chat' | 'workspace'; id: string },
    revision?: 2,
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
});
