import { createHash } from 'node:crypto';

// Cloud chat attachments and workspace files over worker.artifact.* (CAN-6108):
// the web core handlers with the REST routes' real services, Agentic Core and
// the private bucket faked at their edges.

const CHAT = '00000000-0000-4000-8000-0000000000c1';
const WORKSPACE = '00000000-0000-4000-8000-0000000000a1';
const ATTACHMENT = '00000000-0000-4000-8000-0000000000e1';
const FILE = '00000000-0000-4000-8000-0000000000f1';
const DELIVERABLE = '00000000-0000-4000-8000-0000000000d1';
const VERSION = '00000000-0000-4000-8000-0000000000f2';

// The private bucket, as one object per key with its write time.
const mockObjects = new Map<
  string,
  { bytes: Buffer; createdAt: Date; generation: string }
>();
const mockReads = { count: 0 };
const mockBucket = {
  generation: 0,
  /** Runs once, after a listing is taken and before it is answered. */
  afterList: null as null | (() => Promise<void>),
  /** Runs once, after an object is read and before it is answered. */
  afterRead: null as null | (() => Promise<void>),
  /** The error a call throws for its op and key, if any: the store fails. */
  fail: null as null | ((op: string, key: string) => Error | undefined),
  /** What `isObjectStoreAvailable('private')` answers. */
  configured: true,
};
const mockConfigured = (op: string, key: string): void => {
  const error = mockBucket.fail?.(op, key);
  if (error !== undefined) throw error;
};
jest.mock('@/lib/object-storage/config', () => ({
  ...jest.requireActual('@/lib/object-storage/config'),
  isObjectStoreAvailable: (store: string) =>
    store === 'private' && mockBucket.configured,
}));
jest.mock('@/lib/uploads/private-object-storage', () => ({
  writePrivateObject: async (input: {
    filePath: string;
    bytes: Uint8Array;
    ifAbsent?: boolean;
    ifGeneration?: string;
  }) => {
    mockConfigured('write', input.filePath);
    if (input.ifAbsent === true && mockObjects.has(input.filePath))
      return false;
    if (
      input.ifGeneration !== undefined &&
      mockObjects.get(input.filePath)?.generation !== input.ifGeneration
    )
      return false;
    mockObjects.set(input.filePath, {
      bytes: Buffer.from(input.bytes),
      createdAt: new Date(),
      generation: String((mockBucket.generation += 1)),
    });
    return true;
  },
  readPrivateObject: async (filePath: string) => {
    mockConfigured('read', filePath);
    mockReads.count += 1;
    const object = mockObjects.get(filePath);
    if (object === undefined)
      throw Object.assign(new Error('No such object'), { code: 404 });
    const after = mockBucket.afterRead;
    mockBucket.afterRead = null;
    await after?.();
    return object.bytes;
  },
  listPrivateObjects: async (prefix: string) => {
    mockConfigured('list', prefix);
    const listed = [...mockObjects]
      .filter(([name]) => name.startsWith(prefix))
      .map(([name, { bytes, createdAt, generation }]) => ({
        name,
        createdAt,
        sizeBytes: bytes.byteLength,
        generation,
      }));
    const after = mockBucket.afterList;
    mockBucket.afterList = null;
    await after?.();
    return listed;
  },
  deletePrivateObject: async (filePath: string, ifGeneration?: string) => {
    mockConfigured('delete', filePath);
    if (
      ifGeneration !== undefined &&
      mockObjects.get(filePath)?.generation !== ifGeneration
    )
      return;
    mockObjects.delete(filePath);
  },
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
const mockGates = { workspaceFiles: true };
jest.mock('@/lib/cloud/workspace-files-capability', () => ({
  workspaceFilesEnabled: () => mockGates.workspaceFiles,
}));
// User 1 owns the chat and the workspace; nobody else does.
jest.mock('@/lib/cloud/cloud-service', () => {
  class CloudNotFoundError extends Error {}
  return {
    CloudNotFoundError,
    CloudProvisioningLimitError: class extends Error {},
    CloudWorkspaceProvisioningError: class extends Error {},
    getOwnedChat: async (userId: number, chatId: string) =>
      userId === 1 && chatId === '00000000-0000-4000-8000-0000000000c1'
        ? { accountId: 'core-account-1', coreAgentSessionId: 'session-1' }
        : null,
    chatTranscriptSessionIds: async () => ['session-1'],
    chatLineageSessionIds: async () => ['session-1'],
    getOwnedWorkspace: async (userId: number, workspaceId: string) => {
      if (
        userId !== 1 ||
        workspaceId !== '00000000-0000-4000-8000-0000000000a1'
      )
        throw new CloudNotFoundError('workspace not found');
      return {
        executionKind: 'COWORK',
        coreSandboxId: 'sandbox-1',
        coreContextAccountId: 'core-account-1',
      };
    },
  };
});
const mockCore = {
  uploadSessionAttachment: jest.fn(),
  deleteSessionAttachment: jest.fn(),
  uploadWorkspaceFile: jest.fn(),
  removeWorkspaceFile: jest.fn(),
  downloadSessionAttachment: jest.fn(),
  downloadWorkspaceFile: jest.fn(),
  downloadSessionDeliverable: jest.fn(),
};
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  },
  coreSessionAttachmentContentSource: () => '',
  getCoreFacade: () => mockCore,
}));
jest.mock('@/lib/uploads/user-upload-slots', () => ({
  acquireUserUploadSlot: () => () => undefined,
}));

import {
  WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS,
  WORKER_ARTIFACT_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  ARTIFACT_UPLOAD_TTL_MS,
  WEB_CORE_ARTIFACT_UPLOAD_OPERATIONS,
  sweepWebCoreArtifactUploads,
} from '../artifact-uploads';
import { outcome, webCoreTestSession } from './outcome';

const DEFS = {
  ...WORKER_ARTIFACT_INSTRUCTION_DEFINITIONS,
  ...WORKER_ARTIFACT_QUERY_DEFINITIONS,
};
type Method = keyof typeof DEFS;

const sha256 = (data: Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');
const base64 = (data: Uint8Array): string =>
  Buffer.from(data).toString('base64');
const bytes = new TextEncoder().encode('hello, workspace');

/** Calls `method` as user `userId`; a result must match its schema. */
async function call(
  method: Method,
  params: Record<string, unknown>,
  userId = 1,
) {
  const operation = WEB_CORE_ARTIFACT_UPLOAD_OPERATIONS[method];
  const answer = await outcome(
    operation.handle({ session: webCoreTestSession(userId), params }),
  );
  if (answer.ok) DEFS[method].result.parse(answer.result);
  else DEFS[method].error.parse(answer.error);
  return answer;
}

let keys = 0;
function openParams(overrides: Record<string, unknown> = {}) {
  return {
    artifactId: 'attachment:',
    scope: { chatId: CHAT },
    name: 'notes.txt',
    mediaType: 'text/plain',
    sizeBytes: bytes.byteLength,
    sha256: sha256(bytes),
    _meta: { idempotencyKey: `key-${(keys += 1)}` },
    ...overrides,
  };
}

/** Opens an upload, answering its id. */
async function opened(overrides: Record<string, unknown> = {}) {
  const answer = await call(
    'worker.artifact.upload.open',
    openParams(overrides),
  );
  if (!answer.ok) throw new Error(JSON.stringify(answer.error));
  return (answer.result as { uploadId: string }).uploadId;
}

const write = (
  uploadId: string,
  offset: number,
  data: Uint8Array,
  userId = 1,
) =>
  call(
    'worker.artifact.upload.write',
    { uploadId, offset, data: base64(data) },
    userId,
  );

const commit = (uploadId: string, overrides: Record<string, unknown> = {}) =>
  call('worker.artifact.upload.commit', {
    uploadId,
    finalSizeBytes: bytes.byteLength,
    sha256: sha256(bytes),
    ...overrides,
  });

describe('artifact uploads and deletes on the web core (CAN-6108)', () => {
  beforeEach(() => {
    mockGates.workspaceFiles = true;
    mockObjects.clear();
    mockBucket.afterList = null;
    mockBucket.afterRead = null;
    mockBucket.fail = null;
    mockBucket.configured = true;
    for (const fn of Object.values(mockCore)) fn.mockReset();
    mockCore.uploadSessionAttachment.mockImplementation(
      async (
        _account: string,
        _session: string,
        content: Uint8Array,
        input: { filename: string; mediaType: string; contentSha256: string },
      ) => ({
        attachmentId: ATTACHMENT,
        filename: input.filename,
        mediaType: input.mediaType,
        size: content.byteLength,
        contentSha256: input.contentSha256,
        storageKind: 'blob',
        source: `https://core.example/attachments/${ATTACHMENT}`,
      }),
    );
    mockCore.uploadWorkspaceFile.mockImplementation(
      async (
        _account: string,
        _sandbox: string,
        content: Uint8Array,
        meta: { filename: string; mediaType: string; contentSha256: string },
      ) => ({
        id: FILE,
        name: meta.filename,
        createdAt: '2026-11-10T00:00:00.000Z',
        version: {
          id: VERSION,
          size: content.byteLength,
          mediaType: meta.mediaType,
          contentSha256: meta.contentSha256,
        },
      }),
    );
  });

  it('uploads an attachment in one write, retries a write and a commit safely, and refuses other bytes at a written offset', async () => {
    const uploadId = await opened();
    expect(await write(uploadId, 0, bytes)).toEqual({
      ok: true,
      result: { nextOffset: bytes.byteLength },
    });
    // A lost reply's retry answers again; other bytes at that offset conflict.
    expect(await write(uploadId, 0, bytes)).toEqual({
      ok: true,
      result: { nextOffset: bytes.byteLength },
    });
    expect(
      await write(uploadId, 0, new TextEncoder().encode('HELLO, WORKSPACE')),
    ).toMatchObject({ ok: false, error: { kind: 'conflict' } });
    const first = await commit(uploadId);
    expect(first).toEqual({
      ok: true,
      result: {
        artifactId: `attachment:${ATTACHMENT}`,
        name: 'notes.txt',
        mediaType: 'text/plain',
        sizeBytes: bytes.byteLength,
        sha256: sha256(bytes),
        storageState: 'available',
        createdAt: expect.any(String),
        source: `https://core.example/attachments/${ATTACHMENT}`,
      },
    });
    expect(await commit(uploadId)).toEqual(first);
    expect(mockCore.uploadSessionAttachment).toHaveBeenCalledTimes(1);
    expect(mockCore.uploadSessionAttachment).toHaveBeenCalledWith(
      'core-account-1',
      'session-1',
      bytes,
      expect.objectContaining({ mediaType: 'text/plain' }),
    );
  });

  // CAN-6924: a store failure, unset or failing, refused typed at the store
  // call it hits; the earlier steps succeed.
  const failing = (op: string, match: string, error?: Error) => {
    mockBucket.fail = (call, key) =>
      call === op && key.includes(match)
        ? (error ?? new Error('The private bucket failed.'))
        : undefined;
  };
  const notConfigured = {
    ok: false,
    error: {
      kind: 'internal',
      code: 'worker.artifact.upload.storageNotConfigured',
      message: 'The operation failed.',
      retry: { kind: 'never' },
    },
  };
  const outage = (retry: string) => ({
    ok: false,
    error: {
      kind: 'unavailable',
      message: 'The operation failed.',
      retry: { kind: retry },
    },
  });
  const workspaceFile = {
    artifactId: 'workspace-file:',
    scope: { workspaceId: WORKSPACE },
  };

  it.each([
    ['not configured', false, notConfigured],
    ['failing', true, outage('same_idempotency_key')],
  ] as const)(
    'refuses an open typed when its listing fails while the store is %s, even with a 404 (CAN-6924)',
    async (_store, configured, refused) => {
      mockBucket.configured = configured;
      // A configured bucket that is missing answers its listing with a 404.
      failing(
        'list',
        'web-core-uploads/',
        Object.assign(new Error('No such bucket'), { code: 404 }),
      );
      expect(
        await call('worker.artifact.upload.open', openParams(workspaceFile)),
      ).toMatchObject(refused);
    },
  );

  it.each([
    ['not configured', false, notConfigured],
    ['failing', true, outage('same_request')],
  ] as const)(
    "refuses a workspace file's chunk write typed while the store is %s (CAN-6924)",
    async (_store, configured, refused) => {
      const uploadId = await opened(workspaceFile);
      mockBucket.configured = configured;
      failing('write', '/chunks/');
      expect(await write(uploadId, 0, bytes)).toMatchObject(refused);
    },
  );

  it.each([
    ['not configured', false, notConfigured],
    ['failing', true, outage('same_request')],
  ] as const)(
    "refuses a workspace file's commit typed when its commit marker's write fails while the store is %s (CAN-6924)",
    async (_store, configured, refused) => {
      const uploadId = await opened(workspaceFile);
      expect(await write(uploadId, 0, bytes)).toMatchObject({ ok: true });
      mockBucket.configured = configured;
      failing('write', '/committed.json');
      expect(await commit(uploadId)).toMatchObject(refused);
    },
  );

  it('uploads a workspace file keyed by its upload, and a new version of it', async () => {
    const uploadId = await opened({
      artifactId: 'workspace-file:',
      scope: { workspaceId: WORKSPACE },
    });
    // A chunk shorter than chunkSizeBytes that isn't the rest of the file is
    // refused, so an upload can't be split into a flood of tiny chunks.
    expect(await write(uploadId, 0, bytes.subarray(0, 6))).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument', details: { field: 'data' } },
    });
    expect(await write(uploadId, 0, bytes)).toMatchObject({
      result: { nextOffset: bytes.byteLength },
    });
    expect(await commit(uploadId)).toMatchObject({
      ok: true,
      result: {
        artifactId: `workspace-file:${FILE}`,
        sizeBytes: bytes.byteLength,
        storageState: 'available',
      },
    });
    expect(mockCore.uploadWorkspaceFile).toHaveBeenCalledWith(
      'core-account-1',
      'sandbox-1',
      bytes,
      expect.objectContaining({
        operationId: uploadId,
        replaceFileId: undefined,
      }),
    );

    const versionId = await opened({
      artifactId: `workspace-file:${FILE}`,
      scope: { workspaceId: WORKSPACE },
      expectedVersionId: VERSION,
    });
    await write(versionId, 0, bytes);
    expect(await commit(versionId)).toMatchObject({ ok: true });
    expect(mockCore.uploadWorkspaceFile).toHaveBeenLastCalledWith(
      'core-account-1',
      'sandbox-1',
      bytes,
      expect.objectContaining({
        operationId: versionId,
        replaceFileId: FILE,
        expectedVersionId: VERSION,
      }),
    );
    // A version that moved meanwhile is Core's 409, the stale-version conflict.
    const stale = await opened({
      artifactId: `workspace-file:${FILE}`,
      scope: { workspaceId: WORKSPACE },
      expectedVersionId: VERSION,
    });
    await write(stale, 0, bytes);
    mockCore.uploadWorkspaceFile.mockRejectedValueOnce(
      new CoreApiError(409, 'core says secret'),
    );
    const conflict = await commit(stale);
    expect(conflict).toMatchObject({
      ok: false,
      error: {
        kind: 'conflict',
        code: 'worker.artifact.upload.revisionConflict',
      },
    });
    expect(JSON.stringify(conflict)).not.toContain('core says secret');
  });

  it('refuses a size or digest that does not match the bytes, an unfinished upload and an oversized file, storing nothing', async () => {
    const wrongDigest = await opened({ sha256: sha256(new Uint8Array([1])) });
    await write(wrongDigest, 0, bytes);
    expect(
      await commit(wrongDigest, { sha256: sha256(new Uint8Array([1])) }),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'invalid_argument',
        code: 'worker.artifact.upload.digestMismatch',
      },
    });
    const wrongSize = await opened();
    await write(wrongSize, 0, bytes);
    expect(
      await commit(wrongSize, { finalSizeBytes: bytes.byteLength + 1 }),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'worker.artifact.upload.digestMismatch',
        details: { field: 'finalSizeBytes' },
      },
    });
    const unfinished = await opened();
    await write(unfinished, 0, bytes.subarray(0, 4));
    expect(await commit(unfinished)).toMatchObject({
      ok: false,
      error: {
        kind: 'failed_precondition',
        code: 'worker.artifact.upload.invalidState',
      },
    });
    // A chunk past the written bytes is refused, not stored out of order.
    expect(await write(unfinished, 8, bytes.subarray(8))).toMatchObject({
      ok: false,
      error: { code: 'worker.artifact.upload.invalidState' },
    });
    expect(
      await call(
        'worker.artifact.upload.open',
        openParams({ sizeBytes: 10 * 1024 * 1024 + 1 }),
      ),
    ).toMatchObject({
      ok: false,
      error: {
        kind: 'resource_exhausted',
        code: 'worker.artifact.upload.tooLarge',
      },
    });
    expect(mockCore.uploadSessionAttachment).not.toHaveBeenCalled();
  });

  it('deletes an attachment and a workspace file through their services', async () => {
    expect(
      await call('worker.artifact.delete', {
        artifactId: `attachment:${ATTACHMENT}`,
        scope: { chatId: CHAT },
      }),
    ).toEqual({
      ok: true,
      result: {
        artifactId: `attachment:${ATTACHMENT}`,
        storageState: 'deleted',
      },
    });
    expect(mockCore.deleteSessionAttachment).toHaveBeenCalledWith(
      'core-account-1',
      'session-1',
      ATTACHMENT,
      expect.anything(),
    );
    expect(
      await call('worker.artifact.delete', {
        artifactId: `workspace-file:${FILE}`,
        scope: { workspaceId: WORKSPACE },
      }),
    ).toMatchObject({ ok: true });
    expect(mockCore.removeWorkspaceFile).toHaveBeenCalledWith(
      'core-account-1',
      'sandbox-1',
      FILE,
    );
    // One already gone answers not_found.
    mockCore.deleteSessionAttachment.mockRejectedValueOnce(
      new CoreApiError(404, 'gone'),
    );
    expect(
      await call('worker.artifact.delete', {
        artifactId: `attachment:${ATTACHMENT}`,
        scope: { chatId: CHAT },
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'worker.artifact.notFound' },
    });
    // An ID that is not a UUID never reaches Core: `..` would address the session.
    mockCore.deleteSessionAttachment.mockClear();
    mockCore.removeWorkspaceFile.mockClear();
    for (const [artifactId, scope] of [
      ['attachment:..', { chatId: CHAT }],
      ['attachment:../content', { chatId: CHAT }],
      ['workspace-file:..', { workspaceId: WORKSPACE }],
    ] as const)
      expect(
        await call('worker.artifact.delete', { artifactId, scope }),
      ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    expect(mockCore.deleteSessionAttachment).not.toHaveBeenCalled();
    expect(mockCore.removeWorkspaceFile).not.toHaveBeenCalled();
  });

  it("refuses another user's chat, workspace and upload, a mismatched scope and an unknown kind", async () => {
    expect(
      await call('worker.artifact.upload.open', openParams(), 2),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(
      await call(
        'worker.artifact.upload.open',
        openParams({
          artifactId: 'workspace-file:',
          scope: { workspaceId: WORKSPACE },
        }),
        2,
      ),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    const uploadId = await opened();
    expect(await write(uploadId, 0, bytes, 2)).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'worker.artifact.upload.notFound' },
    });
    expect(
      await call('worker.artifact.upload.write', {
        uploadId,
        offset: 0,
        data: base64(bytes),
        scope: { chatId: '00000000-0000-4000-8000-0000000000c2' },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    for (const [artifactId, scope] of [
      [`attachment:${ATTACHMENT}`, { chatId: CHAT }],
      [`workspace-file:${FILE}`, { workspaceId: WORKSPACE }],
    ] as const)
      expect(
        await call('worker.artifact.delete', { artifactId, scope }, 2),
      ).toMatchObject({ ok: false, error: { kind: 'not_found' } });
    expect(
      await call(
        'worker.artifact.upload.open',
        openParams({ artifactId: 'deliverable:' }),
      ),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    // An attachment scoped by a workspace is not one this core resolves.
    expect(
      await call('worker.artifact.delete', {
        artifactId: `attachment:${ATTACHMENT}`,
        scope: { workspaceId: WORKSPACE },
      }),
    ).toMatchObject({ ok: false });
    expect(mockCore.deleteSessionAttachment).not.toHaveBeenCalled();
    expect(mockCore.removeWorkspaceFile).not.toHaveBeenCalled();
  });

  it('uploads a file over one chunk as a full 4 MiB chunk and the rest', async () => {
    const big = new Uint8Array(4 * 1024 * 1024 + 5).fill(7);
    const answer = await call(
      'worker.artifact.upload.open',
      openParams({ sizeBytes: big.byteLength, sha256: sha256(big) }),
    );
    expect(answer).toMatchObject({
      ok: true,
      result: { chunkSizeBytes: 4 * 1024 * 1024 },
    });
    if (!answer.ok) throw new Error('open failed');
    const { uploadId } = answer.result as { uploadId: string };
    expect(
      await write(uploadId, 0, big.subarray(0, 4 * 1024 * 1024)),
    ).toMatchObject({ result: { nextOffset: 4 * 1024 * 1024 } });
    expect(
      await write(uploadId, 4 * 1024 * 1024, big.subarray(4 * 1024 * 1024)),
    ).toMatchObject({ result: { nextOffset: big.byteLength } });
    expect(
      await commit(uploadId, {
        finalSizeBytes: big.byteLength,
        sha256: sha256(big),
      }),
    ).toMatchObject({ ok: true, result: { sizeBytes: big.byteLength } });
  });

  it('stores one chunk when two writes race for one offset', async () => {
    const uploadId = await opened();
    const other = new TextEncoder().encode('HELLO, WORKSPACE');
    const [first, second] = await Promise.all([
      write(uploadId, 0, bytes),
      write(uploadId, 0, other),
    ]);
    expect([first.ok, second.ok].sort()).toEqual([false, true]);
    expect(first.ok ? second : first).toMatchObject({
      error: { kind: 'conflict' },
    });
    const chunks = [...mockObjects.keys()].filter((key) =>
      key.includes('/chunks/'),
    );
    expect(chunks).toHaveLength(1);
    // The same bytes racing both succeed, still as one chunk.
    const again = await opened();
    expect(
      (await Promise.all([write(again, 0, bytes), write(again, 0, bytes)])).map(
        (answer) => answer.ok,
      ),
    ).toEqual([true, true]);
  });

  it('resumes a retried open, and reopens it under the same id once expired', async () => {
    const params = openParams({
      artifactId: 'workspace-file:',
      scope: { workspaceId: WORKSPACE },
    });
    const first = await call('worker.artifact.upload.open', params);
    if (!first.ok) throw new Error('open failed');
    const { uploadId } = first.result as { uploadId: string };
    await write(uploadId, 0, bytes);
    expect(await call('worker.artifact.upload.open', params)).toMatchObject({
      ok: true,
      result: { uploadId, nextOffset: bytes.byteLength },
    });
    // The same key with another file is refused.
    expect(
      await call('worker.artifact.upload.open', { ...params, name: 'b.txt' }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    // An hour later the same key opens it again, empty, under the same id,
    // so Core's write key holds across the page's retries.
    const record = [...mockObjects].find(([key]) =>
      key.endsWith(`${uploadId}/upload.json`),
    );
    if (record === undefined) throw new Error('no record');
    const stored = JSON.parse(record[1].bytes.toString('utf8'));
    record[1].bytes = Buffer.from(
      JSON.stringify({
        ...stored,
        createdAt: new Date(
          Date.now() - ARTIFACT_UPLOAD_TTL_MS - 1000,
        ).toISOString(),
      }),
    );
    expect(await call('worker.artifact.upload.open', params)).toMatchObject({
      ok: true,
      result: { uploadId, nextOffset: 0 },
    });
    await write(uploadId, 0, bytes);
    expect(await commit(uploadId)).toMatchObject({ ok: true });
    expect(mockCore.uploadWorkspaceFile).toHaveBeenCalledWith(
      'core-account-1',
      'sandbox-1',
      bytes,
      expect.objectContaining({ operationId: uploadId }),
    );
  });

  it('refuses a mismatched commit before reading any byte, and deletes an upload whose bytes miss its digest', async () => {
    const uploadId = await opened();
    await write(uploadId, 0, bytes);
    mockReads.count = 0;
    expect(
      await commit(uploadId, { sha256: sha256(new Uint8Array([1])) }),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'worker.artifact.upload.digestMismatch',
        details: { field: 'sha256' },
      },
    });
    // Only the record and the committed check were read, no chunk.
    expect(mockReads.count).toBe(2);
    // Still committable with the right digest.
    expect(await commit(uploadId)).toMatchObject({ ok: true });

    const wrong = await opened({ sha256: sha256(new Uint8Array([1])) });
    await write(wrong, 0, bytes);
    expect(
      await commit(wrong, { sha256: sha256(new Uint8Array([1])) }),
    ).toMatchObject({
      ok: false,
      error: { code: 'worker.artifact.upload.digestMismatch' },
    });
    expect([...mockObjects.keys()].some((key) => key.includes(wrong))).toBe(
      false,
    );
    expect(
      await commit(wrong, { sha256: sha256(new Uint8Array([1])) }),
    ).toMatchObject({
      ok: false,
      error: { code: 'worker.artifact.upload.notFound' },
    });
  });

  it('lets one of two racing opens reclaim an expired upload, and the other resume it', async () => {
    const params = openParams({
      artifactId: 'workspace-file:',
      scope: { workspaceId: WORKSPACE },
    });
    const first = await call('worker.artifact.upload.open', params);
    if (!first.ok) throw new Error('open failed');
    const { uploadId } = first.result as { uploadId: string };
    await write(uploadId, 0, bytes);
    const record = mockObjects.get(`web-core-uploads/${uploadId}/upload.json`);
    if (record === undefined) throw new Error('no record');
    record.bytes = Buffer.from(
      JSON.stringify({
        ...JSON.parse(record.bytes.toString('utf8')),
        createdAt: new Date(
          Date.now() - ARTIFACT_UPLOAD_TTL_MS - 1000,
        ).toISOString(),
      }),
    );
    // The slow open has read the expired record; the fast one reclaims the
    // upload and writes the file before the slow one claims it.
    mockBucket.afterRead = async () => {
      expect(await call('worker.artifact.upload.open', params)).toMatchObject({
        ok: true,
        result: { uploadId, nextOffset: 0 },
      });
      expect(await write(uploadId, 0, bytes)).toMatchObject({ ok: true });
    };
    expect(await call('worker.artifact.upload.open', params)).toMatchObject({
      ok: true,
      result: { uploadId, nextOffset: bytes.byteLength },
    });
    expect(await commit(uploadId)).toMatchObject({ ok: true });
  });

  it('leaves an upload reopened while the sweep runs', async () => {
    const params = openParams({
      artifactId: 'workspace-file:',
      scope: { workspaceId: WORKSPACE },
    });
    const first = await call('worker.artifact.upload.open', params);
    if (!first.ok) throw new Error('open failed');
    const { uploadId } = first.result as { uploadId: string };
    await write(uploadId, 0, bytes);
    const past = new Date(Date.now() - ARTIFACT_UPLOAD_TTL_MS - 1000);
    for (const object of mockObjects.values()) object.createdAt = past;
    const record = mockObjects.get(`web-core-uploads/${uploadId}/upload.json`);
    if (record === undefined) throw new Error('no record');
    record.bytes = Buffer.from(
      JSON.stringify({
        ...JSON.parse(record.bytes.toString('utf8')),
        createdAt: past.toISOString(),
      }),
    );
    // The page's retry reopens and rewrites it after the sweep has listed the
    // expired objects, before the sweep deletes them.
    mockBucket.afterList = async () => {
      expect(await call('worker.artifact.upload.open', params)).toMatchObject({
        ok: true,
        result: { uploadId, nextOffset: 0 },
      });
      expect(await write(uploadId, 0, bytes)).toMatchObject({ ok: true });
    };
    await sweepWebCoreArtifactUploads(100);
    expect(await commit(uploadId)).toMatchObject({ ok: true });
  });

  it("opens a download as the content route of the caller's own attachment, saved file or workspace file, without Agentic Core", async () => {
    const download = (params: Record<string, unknown>, userId = 1) =>
      call('worker.artifact.download.open', params, userId);
    const attachment = {
      artifactId: `attachment:${ATTACHMENT}`,
      scope: { chatId: CHAT },
    };
    const workspaceFile = {
      artifactId: `workspace-file:${FILE}`,
      scope: { workspaceId: WORKSPACE },
    };
    expect(await download(attachment)).toEqual({
      ok: true,
      result: {
        contentPath: `/cloud/chats/${CHAT}/attachments/${ATTACHMENT}/content`,
      },
    });
    expect(await download(workspaceFile)).toEqual({
      ok: true,
      result: {
        contentPath: `/cloud/workspaces/${WORKSPACE}/files/${FILE}/content`,
      },
    });
    const notFound = {
      ok: false,
      error: { kind: 'not_found', code: 'worker.artifact.notFound' },
    };
    // Another user's chat and workspace.
    expect(await download(attachment, 2)).toMatchObject(notFound);
    expect(await download(workspaceFile, 2)).toMatchObject(notFound);
    // An item id that is not a UUID, or none.
    for (const artifactId of [
      'attachment:../files',
      'attachment:',
      'workspace-file:not-a-uuid',
      'workspace-file:',
    ])
      expect(
        await download({
          artifactId,
          scope: artifactId.startsWith('attachment')
            ? attachment.scope
            : workspaceFile.scope,
        }),
      ).toMatchObject(notFound);
    // A scope that does not match the kind is refused as delete refuses it.
    for (const params of [
      { ...attachment, scope: workspaceFile.scope },
      { ...workspaceFile, scope: attachment.scope },
      { ...attachment, scope: { ...attachment.scope, ...workspaceFile.scope } },
    ]) {
      const refused = await call('worker.artifact.delete', params);
      expect(refused).toMatchObject({ ok: false });
      expect(await download(params)).toEqual(refused);
    }
    // A chat's saved file opens its content route too (CAN-6924).
    const deliverable = {
      artifactId: `deliverable:${DELIVERABLE}`,
      scope: { chatId: CHAT },
    };
    expect(await download(deliverable)).toEqual({
      ok: true,
      result: {
        contentPath: `/cloud/chats/${CHAT}/deliverables/${DELIVERABLE}/content`,
      },
    });
    expect(await download(deliverable, 2)).toMatchObject(notFound);
    expect(
      await download({ ...attachment, artifactId: `nope:${FILE}` }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
    // A kind that is off.
    mockGates.workspaceFiles = false;
    expect(await download(workspaceFile)).toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
    expect(await download(attachment)).toMatchObject({ ok: true });
    for (const fn of Object.values(mockCore)) expect(fn).not.toHaveBeenCalled();
    expect(mockObjects.size).toBe(0);
  });

  it("reads the caller's own attachment or workspace file in ranges, without a web session (CAN-6175 R8d)", async () => {
    const read = (params: Record<string, unknown>, userId = 1) =>
      call('worker.artifact.download.read', params, userId);
    const content = new TextEncoder().encode('0123456789');
    mockCore.downloadSessionAttachment.mockImplementation(
      async () => new Response(content),
    );
    mockCore.downloadWorkspaceFile.mockImplementation(
      async () => new Response(content),
    );
    const attachment = {
      artifactId: `attachment:${ATTACHMENT}`,
      scope: { chatId: CHAT },
    };
    const workspaceFile = {
      artifactId: `workspace-file:${FILE}`,
      scope: { workspaceId: WORKSPACE },
    };
    // Ranges of four bytes, the last one short.
    const ranges = [];
    for (let offset: number | null = 0; offset !== null; ) {
      const answer = await read({ ...attachment, offset, length: 4 });
      if (!answer.ok) throw new Error(JSON.stringify(answer.error));
      const result = answer.result as {
        sizeBytes: number;
        offset: number;
        data: string;
        nextOffset: number | null;
      };
      ranges.push(result);
      offset = result.nextOffset;
    }
    expect(ranges).toEqual([
      {
        sizeBytes: 10,
        offset: 0,
        data: base64(content.slice(0, 4)),
        nextOffset: 4,
      },
      {
        sizeBytes: 10,
        offset: 4,
        data: base64(content.slice(4, 8)),
        nextOffset: 8,
      },
      {
        sizeBytes: 10,
        offset: 8,
        data: base64(content.slice(8)),
        nextOffset: null,
      },
    ]);
    expect(mockCore.downloadSessionAttachment).toHaveBeenCalledWith(
      'core-account-1',
      'session-1',
      ATTACHMENT,
      expect.anything(),
    );
    expect(await read({ ...workspaceFile, offset: 0, length: 4096 })).toEqual({
      ok: true,
      result: {
        sizeBytes: 10,
        offset: 0,
        data: base64(content),
        nextOffset: null,
      },
    });
    expect(mockCore.downloadWorkspaceFile).toHaveBeenCalledWith(
      'core-account-1',
      'sandbox-1',
      FILE,
      expect.objectContaining({ version: undefined }),
    );
    // The end itself reads as empty; past it is refused.
    expect(await read({ ...attachment, offset: 10, length: 4 })).toEqual({
      ok: true,
      result: { sizeBytes: 10, offset: 10, data: '', nextOffset: null },
    });
    expect(await read({ ...attachment, offset: 11, length: 4 })).toMatchObject({
      ok: false,
      error: { kind: 'invalid_argument' },
    });

    mockCore.downloadSessionAttachment.mockClear();
    mockCore.downloadWorkspaceFile.mockClear();
    const notFound = {
      ok: false,
      error: { kind: 'not_found', code: 'worker.artifact.notFound' },
    };
    // Another user's chat and workspace, and ids that are not UUIDs.
    expect(
      await read({ ...attachment, offset: 0, length: 4 }, 2),
    ).toMatchObject(notFound);
    expect(
      await read({ ...workspaceFile, offset: 0, length: 4 }, 2),
    ).toMatchObject(notFound);
    expect(
      await read({
        ...attachment,
        artifactId: 'attachment:../files',
        offset: 0,
        length: 4,
      }),
    ).toMatchObject(notFound);
    // A scope that does not match the kind.
    expect(
      await read({
        ...attachment,
        scope: workspaceFile.scope,
        offset: 0,
        length: 4,
      }),
    ).toMatchObject({ ok: false });
    expect(mockCore.downloadSessionAttachment).not.toHaveBeenCalled();
    expect(mockCore.downloadWorkspaceFile).not.toHaveBeenCalled();

    // Core's own answers: gone is not found, busy is retryable.
    mockCore.downloadSessionAttachment.mockRejectedValueOnce(
      new CoreApiError(404, 'gone'),
    );
    expect(await read({ ...attachment, offset: 0, length: 4 })).toMatchObject(
      notFound,
    );
    mockCore.downloadSessionAttachment.mockRejectedValueOnce(
      new CoreApiError(503, 'busy'),
    );
    expect(await read({ ...attachment, offset: 0, length: 4 })).toMatchObject({
      ok: false,
      error: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    // A kind that is off.
    mockGates.workspaceFiles = false;
    expect(
      await read({ ...workspaceFile, offset: 0, length: 4 }),
    ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    mockGates.workspaceFiles = true;
    expect(mockObjects.size).toBe(0);
  });

  it("reads the caller's own chat deliverable, and refuses another chat's and another user's (CAN-6587)", async () => {
    const read = (params: Record<string, unknown>, userId = 1) =>
      call('worker.artifact.download.read', params, userId);
    const content = new TextEncoder().encode('date,max\n');
    // Core holds the deliverable in the owning chat's session only.
    mockCore.downloadSessionDeliverable.mockImplementation(
      async (_account: string, session: string, id: string) => {
        if (session === 'session-1' && id === DELIVERABLE)
          return new Response(content);
        throw new CoreApiError(404, 'deliverable not found');
      },
    );
    const deliverable = {
      artifactId: `deliverable:${DELIVERABLE}`,
      scope: { chatId: CHAT },
      offset: 0,
      length: 4096,
    };
    expect(await read(deliverable)).toEqual({
      ok: true,
      result: {
        sizeBytes: content.byteLength,
        offset: 0,
        data: base64(content),
        nextOffset: null,
      },
    });
    expect(mockCore.downloadSessionDeliverable).toHaveBeenCalledWith(
      'core-account-1',
      'session-1',
      DELIVERABLE,
      expect.anything(),
    );

    const notFound = {
      ok: false,
      error: { kind: 'not_found', code: 'worker.artifact.notFound' },
    };
    mockCore.downloadSessionDeliverable.mockClear();
    // Another user asking for this chat's deliverable, and a chat the caller
    // doesn't own, never reach Core.
    expect(await read(deliverable, 2)).toMatchObject(notFound);
    expect(
      await read({
        ...deliverable,
        scope: { chatId: '00000000-0000-4000-8000-0000000000c2' },
      }),
    ).toMatchObject(notFound);
    expect(mockCore.downloadSessionDeliverable).not.toHaveBeenCalled();
    // Another chat's deliverable, named under this chat's scope, is not in
    // this chat's session.
    expect(
      await read({
        ...deliverable,
        artifactId: 'deliverable:00000000-0000-4000-8000-0000000000d2',
      }),
    ).toMatchObject(notFound);
    // A deliverable is read only: it is never uploaded or deleted here.
    expect(
      await call('worker.artifact.delete', {
        artifactId: `deliverable:${DELIVERABLE}`,
        scope: { chatId: CHAT },
        _meta: { idempotencyKey: 'delete-deliverable' },
      }),
    ).toMatchObject({ ok: false, error: { kind: 'invalid_argument' } });
  });

  it('forgets an upload after an hour and the sweep deletes its objects', async () => {
    const uploadId = await opened();
    await write(uploadId, 0, bytes);
    const past = new Date(Date.now() - ARTIFACT_UPLOAD_TTL_MS - 1000);
    for (const object of mockObjects.values()) object.createdAt = past;
    expect(await sweepWebCoreArtifactUploads(100)).toBe(2);
    expect(mockObjects.size).toBe(0);
    expect(await commit(uploadId)).toMatchObject({
      ok: false,
      error: { kind: 'not_found', code: 'worker.artifact.upload.notFound' },
    });
  });
});
