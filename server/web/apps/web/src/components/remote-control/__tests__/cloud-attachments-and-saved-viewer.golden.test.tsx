/** @jest-environment jsdom */
/**
 * A cloud chat's Activity panel reads over the page's web core connection
 * (CAN-6924), through the real web core handlers, and gets what the routes it
 * keeps answer. The Attachments section lists again once a dropped connection
 * is back, and over its route once the connection is refused for good; the
 * attachment count's reconnect read survives an older read failing; the saved
 * file viewer opens a saved document's content route over the web core before
 * it fetches the bytes, the route the browser builds without a connection.
 */
import { runInThisContext } from 'node:vm';
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CanopyClient } from '@canopy/app-core';
import { CanopyClientProvider } from '@canopy/app-state/CanopyClientProvider';
import type { CanopyCoreRelayLikeReply } from '@canopy/app-state/core-cowork';
import {
  CoreArtifactListParamsSchema,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { cloudSandboxFileRootId } from '@canopy/protocol/cloud-session';
import { GET as attachmentsRoute } from '@/app/api/cloud/chats/[chatId]/attachments/route';
import { GET as deliverablesRoute } from '@/app/api/cloud/chats/[chatId]/deliverables/route';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import {
  cloudChatLocalId,
  cloudWorkspaceLocalId,
  cloudWorktreeLocalId,
} from '@/lib/cloud-client/cloud-snapshot';
import { buildDeliverableLocator } from '@/lib/cloud-client/cloud-deliverables';
import {
  ARTIFACT_SOURCES,
  WEB_CORE_ARTIFACT_HANDLERS,
} from '@/lib/web-core/artifacts';
import { WEB_CORE_ARTIFACT_UPLOAD_OPERATIONS } from '@/lib/web-core/artifact-uploads';
import { WebCoreError } from '@/lib/web-core/operations';
import { webCoreTestSession } from '@/lib/web-core/__tests__/outcome';
import type {
  WebCoreConnection,
  WebCoreConnectionSnapshot,
} from '@/lib/web-core-client/web-core-connection';
import { RemoteControlCloudAttachmentsSection } from '../remote-control-cloud-attachments-section';
import { RemoteControlSavedDeliverableViewer } from '../remote-control-saved-deliverable-viewer';
import {
  resetCloudAttachmentFileCounts,
  useCloudAttachmentCountSubtitle,
  useEnsureCloudAttachmentCount,
} from '../remote-control-cloud-attachments-count';

// jsdom installs no fetch API. The routes and the web core handlers run on
// the server's, so take Node's own (they are its globals, outside jsdom).
const node: typeof globalThis = runInThisContext('globalThis');
Object.assign(globalThis, {
  Request: node.Request,
  Response: node.Response,
  Headers: node.Headers,
});

const mockChat = '22222222-2222-4222-8222-222222222222';
const mockAttachment = '33333333-3333-4333-8333-333333333333';
const mockDeliverable = '44444444-4444-4444-8444-444444444444';
/** Each web core call and route call, in the order they ran. */
const events: string[] = [];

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
    // The route's attachment row, with the content source only it sends.
    listSessionAttachments: async () => [
      {
        attachmentId: mockAttachment,
        filename: 'brief.pdf',
        mediaType: 'application/pdf',
        size: 10,
        contentSha256: 'a'.repeat(64),
        storageKind: 'blob',
        source: 'https://core.test/attachments/brief',
      },
    ],
    listSessionAttachmentRows: async () => [
      {
        id: mockAttachment,
        filename: 'brief.pdf',
        mediaType: 'application/pdf',
        size: 10,
        contentSha256: 'a'.repeat(64),
        storageKind: 'blob',
        contentPath: '/attachments/brief',
        createdAt: '2026-11-10T00:00:00.000Z',
      },
    ],
    listSessionDeliverables: async () => ({
      deliverables: [
        {
          deliverableId: mockDeliverable,
          filename: 'report.pdf',
          mediaType: 'application/pdf',
          sizeBytes: 4,
          contentSha256: 'b'.repeat(64),
          createdAt: '2026-11-10T00:00:00.000Z',
          contentPath: '/sessions/session-1/deliverables/report',
        },
      ],
      nextCursor: null,
    }),
  }),
}));

/** The routes the browser keeps, answered by their real handlers. */
jest.mock('@/lib/backend-api/base', () => ({
  backendApiUrl: (path: string) => `https://canopy.test/api${path}`,
  fetchBackendUrl: (path: string): Promise<Response> => {
    events.push(`route ${path}`);
    return mockRoute(path);
  },
}));
function mockRoute(path: string): Promise<Response> {
  // A saved file's bytes, which its content route streams.
  if (path.endsWith('/content'))
    return Promise.resolve(new Response(new Uint8Array([37, 80, 68, 70])));
  const url = new URL(`https://canopy.test/api${path}`);
  const match =
    /^\/api\/cloud\/chats\/([^/]+)\/(attachments|deliverables)$/.exec(
      url.pathname,
    );
  if (!match) throw new Error(`No route for ${path}`);
  const context = {
    params: Promise.resolve({ chatId: decodeURIComponent(match[1] ?? '') }),
  };
  return match[2] === 'attachments'
    ? attachmentsRoute(new Request(url), context)
    : deliverablesRoute(new Request(url), context);
}

const session = webCoreTestSession(7);
const ok = (value: unknown): CanopyCoreRelayLikeReply => ({ ok: true, value });
const refusal = (error: CanopyErrorPayload): CanopyCoreRelayLikeReply => ({
  ok: false,
  error,
});

/** Answers `method` with the web core's own handler, as its dispatcher does. */
async function dispatch(
  method: string,
  params: unknown,
): Promise<CanopyCoreRelayLikeReply> {
  try {
    if (method === 'core.artifact.list')
      return ok(
        await WEB_CORE_ARTIFACT_HANDLERS.list(
          ARTIFACT_SOURCES,
          session,
          CoreArtifactListParamsSchema.parse(params),
        ),
      );
    const operation = WEB_CORE_ARTIFACT_UPLOAD_OPERATIONS[method];
    if (operation === undefined) throw new Error(`Not served: ${method}`);
    return ok(await operation.handle({ session, params }));
  } catch (error) {
    if (error instanceof WebCoreError) return refusal(error.payload);
    throw error;
  }
}

const REFUSED: WebCoreConnectionSnapshot = {
  state: 'offline',
  authorityId: null,
  generation: 0,
  error: {
    kind: 'unavailable',
    message: 'The web core is not configured.',
    retry: { kind: 'never' },
  },
};

/**
 * The page's connection over the web core's handlers. Offline, each call is
 * refused to retry; `hold` keeps the next calls of a method pending.
 */
function connection(initial: Partial<WebCoreConnectionSnapshot> = {}) {
  let snapshot: WebCoreConnectionSnapshot = {
    state: 'online',
    authorityId: 'authority',
    generation: 1,
    error: null,
    ...initial,
  };
  const listeners = new Set<() => void>();
  const held: {
    readonly method: string;
    readonly settle: (reply: CanopyCoreRelayLikeReply) => void;
  }[] = [];
  let holding: string | null = null;
  const webCore: WebCoreConnection = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    signal: new AbortController().signal,
    close: () => Promise.resolve(),
    invoker: {
      request: (method, params) => {
        events.push(method);
        if (holding === method)
          return new Promise((settle) => held.push({ method, settle }));
        if (snapshot.state !== 'online')
          return Promise.resolve(
            refusal({
              kind: 'unavailable',
              message: 'The connection dropped.',
              retry: { kind: 'same_request' },
            }),
          );
        return dispatch(method, params);
      },
      openStream: () => Promise.reject(new Error('no streams')),
    },
  };
  return {
    webCore,
    held,
    hold: (method: string | null) => {
      holding = method;
    },
    set: (next: Partial<WebCoreConnectionSnapshot>) => {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) listener();
    },
  };
}

const PROJECT = cloudWorkspaceLocalId('11111111-1111-4111-8111-111111111111');
const WORKTREE = cloudWorktreeLocalId(mockChat);

function client(): CanopyClient {
  const snapshot = {
    chatSummaries: [
      {
        chatId: cloudChatLocalId(mockChat),
        workspaceLocalId: PROJECT,
        worktreeLocalId: WORKTREE,
      },
    ],
  };
  return new Proxy(
    {},
    {
      get: (_target, key) =>
        key === 'query'
          ? (name: string) =>
              Promise.resolve(
                name === 'session.snapshot' ? snapshot : undefined,
              )
          : key === 'subscribe'
            ? () => () => undefined
            : () => Promise.resolve(undefined),
    },
  ) as CanopyClient;
}

let container: HTMLDivElement;
let root: Root;

function render(webCore: WebCoreConnection, children: JSX.Element) {
  return act(async () => {
    root.render(
      <CanopyClientProvider client={client()}>
        <WebCoreCloudChatsContext.Provider
          value={{ connection: webCore, scopeFor: () => null }}
        >
          {children}
        </WebCoreCloudChatsContext.Provider>
      </CanopyClientProvider>,
    );
  });
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1)
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

beforeEach(() => {
  (
    globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  events.length = 0;
  resetCloudAttachmentFileCounts();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const section = (
  <RemoteControlCloudAttachmentsSection chatId={cloudChatLocalId(mockChat)} />
);

it('lists the Attachments section again once a dropped connection is back, as its route lists it', async () => {
  const page = connection({ state: 'offline' });
  await render(page.webCore, section);
  await settle();
  expect(container.textContent).not.toContain('brief.pdf');
  // A new connection comes up: the list reads again over the web core.
  act(() => page.set({ state: 'online', generation: 2 }));
  await settle();
  expect(events).toEqual(['core.artifact.list', 'core.artifact.list']);
  const listed = container.textContent;
  expect(listed).toContain('brief.pdf');
  // The same chat over its route shows the same section.
  events.length = 0;
  await render(connection(REFUSED).webCore, section);
  await settle();
  expect(events).toEqual([`route /cloud/chats/${mockChat}/attachments`]);
  expect(container.textContent).toBe(listed);
});

it('lists the Attachments section over its route once the connection is refused for good', async () => {
  const page = connection({ state: 'connecting', generation: 0 });
  await render(page.webCore, section);
  await settle();
  expect(container.textContent).not.toContain('brief.pdf');
  // The refusal publishes without a new generation: the list moves to its route.
  act(() => page.set(REFUSED));
  await settle();
  expect(events).toEqual([
    'core.artifact.list',
    `route /cloud/chats/${mockChat}/attachments`,
  ]);
  expect(container.textContent).toContain('brief.pdf');
});

function Count(): JSX.Element {
  useEnsureCloudAttachmentCount(cloudChatLocalId(mockChat), true);
  return (
    <span>{useCloudAttachmentCountSubtitle(cloudChatLocalId(mockChat))}</span>
  );
}

it("counts a chat's attachments on reconnect though the read before it fails", async () => {
  const page = connection({ state: 'connecting', generation: 0 });
  page.hold('core.artifact.list');
  await render(page.webCore, <Count />);
  await settle();
  expect(page.held).toHaveLength(1);
  // The connection comes up while the first read is still pending.
  page.hold(null);
  act(() => page.set({ state: 'online', generation: 1 }));
  await settle();
  // The older read then fails: it neither answers nor cancels the new one.
  page.held[0]?.settle(
    refusal({
      kind: 'unavailable',
      message: 'The connection dropped.',
      retry: { kind: 'same_request' },
    }),
  );
  await settle();
  expect(events).toEqual(['core.artifact.list', 'core.artifact.list']);
  expect(container.textContent).toContain('1');
});

const viewer = (
  <RemoteControlSavedDeliverableViewer
    request={{
      projectId: PROJECT,
      worktreeId: WORKTREE,
      fileRootLocalId: cloudSandboxFileRootId(WORKTREE, mockChat),
      relativePath: buildDeliverableLocator({
        chatId: mockChat,
        deliverableId: mockDeliverable,
        filename: 'report.pdf',
      }),
    }}
    unsupportedFileAction={null}
    renderRichDocument={() => null}
  />
);
const content = `route /cloud/chats/${mockChat}/deliverables/${mockDeliverable}/content`;

it("opens a saved document's content route over the web core before fetching it, the route it builds without one", async () => {
  await render(connection().webCore, viewer);
  await settle();
  expect(events).toEqual([
    'core.artifact.list',
    'worker.artifact.download.open',
    content,
  ]);
  // Without the web core the viewer lists and builds the same route itself.
  act(() => root.unmount());
  root = createRoot(container);
  events.length = 0;
  await render(connection(REFUSED).webCore, viewer);
  await settle();
  expect(events).toEqual([
    `route /cloud/chats/${mockChat}/deliverables?limit=100`,
    content,
  ]);
});

it('reads a saved document again once on a new connection, though its first read failed', async () => {
  const page = connection({ state: 'offline' });
  await render(page.webCore, viewer);
  await settle();
  expect(events).toEqual(['core.artifact.list']);
  events.length = 0;
  act(() => page.set({ state: 'online', generation: 2 }));
  await settle();
  expect(events).toEqual([
    'core.artifact.list',
    'worker.artifact.download.open',
    content,
  ]);
});
