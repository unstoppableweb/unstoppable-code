// Golden (CAN-7895): a shared viewer's chat event stream on the web core
// stops delivering once the server ends their session, and its rechecks never
// extend the session.
import type { CloudChatAccess } from '@/lib/cloud/cloud-chat-access';
import { WEB_CORE_CURSOR_EPOCH } from '@/lib/web-core/identity';
import { cloudChatEventSource, WEB_CORE_EVENT_HANDLERS } from '../events';
import { webCoreTestSession } from './outcome';

const MOCK_VIEWER = 9;
/** The server's session row; the browser's cookie cache outlives a revoke. */
const mockSession = { expiresAt: 1_000, revoked: false };
let mockCore: ReadableStreamDefaultController<Uint8Array> | null = null;

// Better Auth as the session store: a cached read still vouches for a revoked
// session, and a read without disableRefresh extends its expiry.
jest.mock('@/lib/auth', () => ({
  auth: {
    api: {
      getSession: async ({
        query,
      }: {
        query?: { disableCookieCache?: boolean; disableRefresh?: boolean };
      }) => {
        if (mockSession.revoked && query?.disableCookieCache) return null;
        if (!query?.disableRefresh) mockSession.expiresAt += 1_000;
        return {
          user: { id: 'u-9', email: 'viewer@example.com' },
          session: { id: 's-9' },
        };
      },
    },
  },
}));
jest.mock('@/lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: async () => ({
        id: MOCK_VIEWER,
        externalId: 'u-9',
        name: 'Viewer',
        email: 'viewer@example.com',
        emailVerified: true,
        image: null,
        role: 'user',
        status: 'ACTIVE',
        twoFactorEnabled: false,
        isAnonymous: false,
        isServiceAccount: false,
        inviteLimit: 0,
        createdAt: new Date(0),
        updatedAt: new Date(0),
        organizationUsers: [
          {
            organizationId: 1,
            organization: { externalId: 'p', personalOwnerUserId: MOCK_VIEWER },
          },
        ],
        organizationTeamUsers: [],
      }),
    },
  },
}));
// Only the session is reread here; the container's own check is the
// shared-container goldens'.
jest.mock('@/lib/shared-containers/container-auth', () => ({
  createContainerAccessRevalidator:
    (
      _userId: number,
      _organization: string,
      _container: string,
      reauth: () => Promise<boolean>,
    ) =>
    () =>
      reauth(),
}));
jest.mock('@/lib/web-core/chat', () => ({}));
// Core's per-session event stream, fed by the test.
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class extends Error {},
  getCoreFacade: () => ({
    streamEvents: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            mockCore = controller;
          },
        }),
      ),
  }),
}));
jest.mock('@/lib/cloud/cloud-conversation-service', () => ({}));
jest.mock('@/lib/cloud/conversation-route-error', () => ({}));
jest.mock('@/lib/cloud/cloud-turn-provenance-senders', () => ({
  createCloudTurnSenderStreamTransform: () => new TransformStream(),
}));
jest.mock('@/lib/feature-flags/cloud-agent-tasks', () => ({
  isCloudAgentTasksEnabledForChat: async () => false,
}));

const viewerAccess: CloudChatAccess = {
  chat: {
    workspaceId: 'w',
    workspaceCoreSandboxId: null,
    chatId: 'c',
    coreAgentSessionId: 's',
    protocolVersion: 2,
    accountId: 'a',
    userId: 1,
    ownerIsGuest: false,
    activeCapabilityBundleDigest: null,
    pendingCapabilityBundleDigest: null,
    capabilityBundleStateVersion: 0,
  },
  actor: {
    userId: MOCK_VIEWER,
    isOwner: false,
    capabilities: ['VIEW'],
    containerId: 1,
    organizationId: 1,
    containerExternalId: 'k',
    organizationExternalId: 'o',
  },
};

const change = (sequence: number): Uint8Array =>
  new TextEncoder().encode(
    `id: ${sequence}\nevent: conversation.changed\ndata: {"sequence":${sequence}}\n\n`,
  );

/** The viewer's subscription to the chat, as the web core streams it. */
function subscribe() {
  const session = webCoreTestSession(MOCK_VIEWER);
  return WEB_CORE_EVENT_HANDLERS.frames(
    { chat: () => cloudChatEventSource(session, viewerAccess) },
    {
      session,
      params: {
        families: ['core.chat'],
        scope: { workspaceId: 'w', worktreeId: 't', chatId: 'c' },
      },
      from: { daemonEpoch: WEB_CORE_CURSOR_EPOCH, sequence: 0 },
      signal: new AbortController().signal,
    },
  );
}

async function nextItem(stream: ReturnType<typeof subscribe>) {
  const next = await stream.next();
  if (next.done || next.value.kind !== 'item') throw new Error('no item');
  // The web core checks an item again before it sends it.
  await next.value.ready?.();
  return next.value.cursor.sequence;
}

beforeEach(() => {
  mockSession.expiresAt = 1_000;
  mockSession.revoked = false;
  mockCore = null;
});

it("keeps delivering a shared viewer's chat changes while their session stands, without extending it", async () => {
  const stream = subscribe();
  const first = nextItem(stream);
  await new Promise((resolve) => setImmediate(resolve));
  mockCore?.enqueue(change(1));
  expect(await first).toBe(1);
  mockCore?.enqueue(change(2));
  expect(await nextItem(stream)).toBe(2);
  expect(mockSession.expiresAt).toBe(1_000);
  await stream.return(undefined);
});

it("stops a shared viewer's chat changes once the server ends their session, despite a still-valid cached cookie", async () => {
  const stream = subscribe();
  const first = nextItem(stream);
  await new Promise((resolve) => setImmediate(resolve));
  mockCore?.enqueue(change(1));
  expect(await first).toBe(1);
  mockSession.revoked = true;
  mockCore?.enqueue(change(2));
  await expect(stream.next()).rejects.toMatchObject({
    payload: { code: 'core.events.notFound' },
  });
});
