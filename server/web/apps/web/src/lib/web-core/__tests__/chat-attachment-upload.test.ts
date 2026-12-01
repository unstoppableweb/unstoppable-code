import { createHash } from 'node:crypto';

const CHAT = '00000000-0000-4000-8000-0000000000c1';
const PROJECT = '00000000-0000-4000-8000-0000000000a1';

const mockAccess: {
  current: { isOwner: boolean; capabilities: string[] } | null;
} = { current: { isOwner: true, capabilities: ['VIEW', 'PROMPT'] } };
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findUnique: async () => ({
        taskChatExternalId: null,
        createdAt: new Date(0),
      }),
    },
  },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/agent-actions/cloud-agent-backend', () => ({}));
jest.mock('@/lib/cloud/cloud-chat-actor', () => ({
  CloudChatActorInputError: class extends Error {},
}));
jest.mock('@/lib/cloud/cloud-chat-access', () => ({
  resolveCloudChatAccess: async () =>
    mockAccess.current === null
      ? null
      : {
          actor: mockAccess.current,
          chat: {
            chatId: '00000000-0000-4000-8000-0000000000c1',
            workspaceId: '00000000-0000-4000-8000-0000000000a1',
            accountId: 'core-account-1',
            coreAgentSessionId: 'session-1',
            protocolVersion: 2,
            title: 'Chat',
            modelDefinitionId: null,
          },
        },
}));
jest.mock('@/lib/web-core/chat-feed', () => ({ head: async () => 3 }));
// Replays a stored outcome per key, as the real store does.
const mockStored = new Map<string, unknown>();
jest.mock('@/lib/web-core/idempotency', () => ({
  withIdempotency: async (
    _session: unknown,
    _operation: unknown,
    key: string,
    _params: unknown,
    run: () => Promise<unknown>,
  ) => {
    if (mockStored.has(key)) return mockStored.get(key);
    const outcome = await run();
    mockStored.set(key, outcome);
    return outcome;
  },
}));
const mockUpload = jest.fn();
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  },
  getCoreFacade: () => ({
    uploadSessionAttachment: (...args: unknown[]) => mockUpload(...args),
  }),
}));
const mockSlots = { free: true };
jest.mock('@/lib/uploads/user-upload-slots', () => ({
  acquireUserUploadSlot: () => (mockSlots.free ? () => undefined : null),
}));

import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { WEB_CORE_CHAT_ATTACHMENT_OPERATIONS } from '../chat-attachments';
import { outcome, webCoreTestSession } from './outcome';

const bytes = new TextEncoder().encode('hello');
const sha256 = (data: Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

function params(overrides: Record<string, unknown> = {}) {
  return {
    scope: { workspaceId: PROJECT, worktreeId: CHAT },
    chatId: CHAT,
    filename: 'notes.txt',
    mediaType: 'text/plain' as const,
    size: bytes.byteLength,
    contentSha256: sha256(bytes),
    data: Buffer.from(bytes).toString('base64'),
    _meta: { idempotencyKey: '00000000-0000-4000-8000-0000000000d1' },
    ...overrides,
  };
}

function upload(overrides: Record<string, unknown> = {}) {
  const operation =
    WEB_CORE_CHAT_ATTACHMENT_OPERATIONS['core.chat.attachment.upload'];
  return outcome(
    operation.handle({
      session: webCoreTestSession(1),
      params: operation.definition.params.parse(params(overrides)),
    }),
  );
}

describe('core.chat.attachment.upload (CAN-5988)', () => {
  beforeEach(() => {
    mockStored.clear();
    mockUpload.mockReset();
    mockSlots.free = true;
    mockAccess.current = { isOwner: true, capabilities: ['VIEW', 'PROMPT'] };
    mockUpload.mockImplementation(
      async (
        _account: string,
        _session: string,
        content: Uint8Array,
        input: { filename: string; mediaType: string; contentSha256: string },
      ) => ({
        attachmentId: 'att-1',
        filename: input.filename,
        mediaType: input.mediaType,
        size: content.byteLength,
        contentSha256: input.contentSha256,
        storageKind: 'blob',
        source: 'core://session-1/att-1',
      }),
    );
  });

  it("uploads an owned chat's attachment and replays it for the same idempotency key", async () => {
    const first = await upload();
    const again = await upload();
    expect(first).toEqual({
      ok: true,
      result: {
        attachment: {
          attachmentId: 'att-1',
          filename: 'notes.txt',
          mediaType: 'text/plain',
          size: 5,
          contentSha256: sha256(bytes),
          storageKind: 'blob',
          source: 'core://session-1/att-1',
        },
      },
    });
    expect(again).toEqual(first);
    expect(mockUpload).toHaveBeenCalledTimes(1);
    expect(mockUpload).toHaveBeenCalledWith(
      'core-account-1',
      'session-1',
      bytes,
      expect.objectContaining({ mediaType: 'text/plain' }),
    );
  });

  it('refuses bytes over the limit, a wrong size, bad base64 and a digest mismatch, without calling Core', async () => {
    // One byte over decodes past the limit within the schema's base64 bound;
    // the handler refuses it before any slot or Core call.
    const big = new Uint8Array(10 * 1024 * 1024 + 1);
    expect(
      await upload({
        data: Buffer.from(big).toString('base64'),
        size: 10 * 1024 * 1024,
        contentSha256: sha256(big),
      }),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'resource_exhausted',
        code: 'core.chat.attachment.tooLarge',
      },
    });
    // Anything longer is refused by the schema before the handler runs.
    const operation =
      WEB_CORE_CHAT_ATTACHMENT_OPERATIONS['core.chat.attachment.upload'];
    expect(
      operation.definition.params.safeParse(
        params({
          data: Buffer.from(new Uint8Array(10 * 1024 * 1024 + 3)).toString(
            'base64',
          ),
        }),
      ).success,
    ).toBe(false);
    expect(await upload({ size: 4 })).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument', details: { field: 'size' } },
    });
    expect(await upload({ data: 'not base64!' })).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument', details: { field: 'data' } },
    });
    expect(await upload({ contentSha256: 'a'.repeat(64) })).toMatchObject({
      ok: false,
      error: {
        kind: 'invalid_argument',
        code: 'core.chat.attachment.digestMismatch',
      },
    });
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it("refuses another user's chat as not_found, and a shared chat's recipient as permission_denied", async () => {
    mockAccess.current = null;
    expect(await upload()).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
    mockAccess.current = { isOwner: false, capabilities: ['VIEW', 'PROMPT'] };
    expect(await upload()).toMatchObject({
      ok: false,
      error: { kind: 'permission_denied' },
    });
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it("refuses another scope's or account's chat before it reads the bytes (CAN-6175 R6)", async () => {
    // Data that is not base64 would be refused as invalid_argument once read:
    // not_found here means the chat's scope and account were checked first.
    const unread = { data: 'not base64!' };
    expect(
      await upload({
        ...unread,
        scope: {
          workspaceId: '00000000-0000-4000-8000-0000000000a2',
          worktreeId: CHAT,
        },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(
      await upload({
        ...unread,
        scope: {
          workspaceId: PROJECT,
          worktreeId: '00000000-0000-4000-8000-0000000000c2',
        },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    mockAccess.current = null;
    expect(await upload(unread)).toMatchObject({
      ok: false,
      error: { kind: 'not_found' },
    });
    mockAccess.current = { isOwner: false, capabilities: ['VIEW', 'PROMPT'] };
    expect(await upload(unread)).toMatchObject({
      ok: false,
      error: { kind: 'permission_denied' },
    });
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('maps a busy upload slot to resource_exhausted with a keyed retry', async () => {
    mockSlots.free = false;
    expect(await upload()).toMatchObject({
      ok: false,
      error: {
        kind: 'resource_exhausted',
        code: 'core.chat.attachment.busy',
        retry: { kind: 'same_idempotency_key', delayMs: 1000 },
      },
    });
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it("maps Agentic Core's refusals and outages without its own message", async () => {
    const cases: [number, Record<string, unknown>][] = [
      [503, { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } }],
      [
        413,
        { kind: 'resource_exhausted', code: 'core.chat.attachment.tooLarge' },
      ],
      [
        415,
        {
          kind: 'invalid_argument',
          code: 'core.chat.attachment.unsupportedType',
        },
      ],
      [404, { kind: 'not_found' }],
    ];
    for (const [status, error] of cases) {
      mockStored.clear();
      mockUpload.mockRejectedValueOnce(
        new CoreApiError(status, 'core says secret'),
      );
      const answer = await upload();
      expect(answer).toMatchObject({ ok: false, error });
      expect(JSON.stringify(answer)).not.toContain('core says secret');
    }
  });
});
