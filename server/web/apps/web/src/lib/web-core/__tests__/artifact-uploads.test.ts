import { createHash } from 'node:crypto';

const CHAT = '00000000-0000-4000-8000-0000000000c1';
const OTHER_CHAT = '00000000-0000-4000-8000-0000000000c2';
const WORKSPACE = '00000000-0000-4000-8000-0000000000a1';
const ATTACHMENT = '00000000-0000-4000-8000-0000000000e1';
const FILE = '00000000-0000-4000-8000-0000000000f1';
const DELIVERABLE = '00000000-0000-4000-8000-0000000000d1';
const VERSION = '00000000-0000-4000-8000-0000000000f2';

type Hook = null | (() => Promise<void>);
interface StoredObject {
  bytes: Buffer;
  createdAt: Date;
  generation: string;
}
const mockObjects = new Map<string, StoredObject>();
const mockBucket: {
  generation: number;
  afterList: Hook;
  afterRead: Hook;
  failing: string;
  configured: boolean;
  workspaceFiles: boolean;
} = {
  generation: 0,
  afterList: null,
  afterRead: null,
  failing: '',
  configured: true,
  workspaceFiles: true,
};
const mockAccess = (op: string, key: string, code?: number): void => {
  const [failingOp, match] = mockBucket.failing.split(' ');
  if (op === failingOp && key.includes(match ?? ''))
    throw Object.assign(new Error('The bucket failed.'), { code });
};
const mockRunHook = async (hook: 'afterList' | 'afterRead') => {
  const run = mockBucket[hook];
  mockBucket[hook] = null;
  await run?.();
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
    mockAccess('write', input.filePath);
    const held = mockObjects.get(input.filePath);
    if (input.ifAbsent === true && held !== undefined) return false;
    if (
      input.ifGeneration !== undefined &&
      held?.generation !== input.ifGeneration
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
    const object = mockObjects.get(filePath);
    if (object === undefined)
      throw Object.assign(new Error('No such object'), { code: 404 });
    await mockRunHook('afterRead');
    return object.bytes;
  },
  listPrivateObjects: async (prefix: string) => {
    mockAccess('list', prefix, 404);
    const listed = [...mockObjects]
      .filter(([name]) => name.startsWith(prefix))
      .map(([name, { bytes, createdAt, generation }]) => ({
        name,
        createdAt,
        sizeBytes: bytes.byteLength,
        generation,
      }));
    await mockRunHook('afterList');
    return listed;
  },
  deletePrivateObject: async (filePath: string, ifGeneration?: string) => {
    if (
      ifGeneration === undefined ||
      mockObjects.get(filePath)?.generation === ifGeneration
    )
      mockObjects.delete(filePath);
  },
}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/cloud/workspace-files-capability', () => ({
  workspaceFilesEnabled: () => mockBucket.workspaceFiles,
}));
jest.mock('@/lib/cloud/cloud-service', () => {
  class CloudNotFoundError extends Error {}
  return {
    CloudNotFoundError,
    CloudProvisioningLimitError: class extends Error {},
    CloudWorkspaceProvisioningError: class extends Error {},
    getOwnedChat: async (userId: number, chatId: string) =>
      userId === 1 && chatId === CHAT
        ? { accountId: 'core-account-1', coreAgentSessionId: 'session-1' }
        : null,
    chatTranscriptSessionIds: async () => ['session-1'],
    chatLineageSessionIds: async () => ['session-1'],
    getOwnedWorkspace: async (userId: number, workspaceId: string) => {
      if (userId !== 1 || workspaceId !== WORKSPACE)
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
type Params = Record<string, unknown>;

const sha256 = (data: Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');
const base64 = (data: Uint8Array): string =>
  Buffer.from(data).toString('base64');
const encode = (text: string) => new TextEncoder().encode(text);
const bytes = encode('hello, workspace');
const otherBytes = encode('HELLO, WORKSPACE');
const size = bytes.byteLength;
const otherDigest = sha256(otherBytes);

async function call(method: keyof typeof DEFS, params: Params, userId = 1) {
  const answer = await outcome(
    WEB_CORE_ARTIFACT_UPLOAD_OPERATIONS[method].handle({
      session: webCoreTestSession(userId),
      params,
    }),
  );
  if (answer.ok) DEFS[method].result.parse(answer.result);
  else DEFS[method].error.parse(answer.error);
  return answer;
}

const inChat = { scope: { chatId: CHAT } };
const inWorkspace = { scope: { workspaceId: WORKSPACE } };
const attachment = { artifactId: `attachment:${ATTACHMENT}`, ...inChat };
const deliverable = { artifactId: `deliverable:${DELIVERABLE}`, ...inChat };
const workspaceFile = { artifactId: `workspace-file:${FILE}`, ...inWorkspace };
const newFile = { artifactId: 'workspace-file:', ...inWorkspace };
const newVersion = { ...workspaceFile, expectedVersionId: VERSION };

let keys = 0;
const openParams = (over: Params = {}): Params => ({
  artifactId: 'attachment:',
  ...inChat,
  name: 'notes.txt',
  mediaType: 'text/plain',
  sizeBytes: size,
  sha256: sha256(bytes),
  _meta: { idempotencyKey: `key-${(keys += 1)}` },
  ...over,
});
const open = (params: Params, userId?: number) =>
  call('worker.artifact.upload.open', params, userId);
async function opened(over?: Params): Promise<string> {
  const answer = await open(openParams(over));
  if (!answer.ok) throw new Error(JSON.stringify(answer.error));
  return Reflect.get(Object(answer.result), 'uploadId');
}
const write = (uploadId: string, offset: number, data: Uint8Array) =>
  call('worker.artifact.upload.write', {
    uploadId,
    offset,
    data: base64(data),
  });
async function written(over?: Params): Promise<string> {
  const uploadId = await opened(over);
  expect(await write(uploadId, 0, bytes)).toEqual(reached(size));
  return uploadId;
}
const commit = (uploadId: string, over: Params = {}) =>
  call('worker.artifact.upload.commit', {
    uploadId,
    finalSizeBytes: size,
    sha256: sha256(bytes),
    ...over,
  });
const reached = (nextOffset: number) => ({ ok: true, result: { nextOffset } });
const refused = (error: object) => ({ ok: false, error });
const uploadError = (code: string) =>
  refused({ code: `worker.artifact.upload.${code}` });
const notFound = refused({
  kind: 'not_found',
  code: 'worker.artifact.notFound',
});

function expire(uploadId: string): void {
  const past = new Date(Date.now() - ARTIFACT_UPLOAD_TTL_MS - 1000);
  for (const object of mockObjects.values()) object.createdAt = past;
  const record = mockObjects.get(`web-core-uploads/${uploadId}/upload.json`);
  if (record === undefined) throw new Error('no record');
  record.bytes = Buffer.from(
    JSON.stringify({
      ...JSON.parse(record.bytes.toString()),
      createdAt: past.toISOString(),
    }),
  );
}

beforeEach(() => {
  mockObjects.clear();
  Object.assign(mockBucket, {
    afterList: null,
    afterRead: null,
    failing: '',
    configured: true,
    workspaceFiles: true,
  });
  for (const fn of Object.values(mockCore)) fn.mockReset();
  mockCore.uploadSessionAttachment.mockImplementation(
    async (_account, _session, content: Uint8Array, input: Params) => ({
      attachmentId: ATTACHMENT,
      size: content.byteLength,
      storageKind: 'blob',
      source: `https://core.example/attachments/${ATTACHMENT}`,
      ...input,
    }),
  );
  mockCore.uploadWorkspaceFile.mockImplementation(
    async (_account, _sandbox, content: Uint8Array, input: Params) => ({
      id: FILE,
      name: input.filename,
      createdAt: '2026-11-10T00:00:00.000Z',
      version: { id: VERSION, size: content.byteLength, ...input },
    }),
  );
});

describe('uploading', () => {
  it('stores an attachment once, however often a write or commit is repeated', async () => {
    const uploadId = await written();
    expect(await write(uploadId, 0, bytes)).toEqual(reached(size));
    const first = await commit(uploadId);
    expect(first).toEqual({
      ok: true,
      result: {
        artifactId: attachment.artifactId,
        name: 'notes.txt',
        mediaType: 'text/plain',
        sizeBytes: size,
        sha256: sha256(bytes),
        storageState: 'available',
        createdAt: expect.any(String),
        source: `https://core.example/attachments/${ATTACHMENT}`,
      },
    });
    expect(await commit(uploadId)).toEqual(first);
    expect(mockCore.uploadSessionAttachment.mock.calls).toEqual([
      [
        'core-account-1',
        'session-1',
        bytes,
        expect.objectContaining({ mediaType: 'text/plain' }),
      ],
    ]);
  });

  it.each([
    ['a new workspace file', newFile, undefined, undefined],
    ['a new version of a workspace file', newVersion, FILE, VERSION],
  ])(
    'stores %s under its upload’s id',
    async (_name, over, replaceFileId, expectedVersionId) => {
      const uploadId = await written(over);
      expect(await commit(uploadId)).toMatchObject({
        ok: true,
        result: { artifactId: workspaceFile.artifactId, sizeBytes: size },
      });
      const [account, sandbox, content, input] =
        mockCore.uploadWorkspaceFile.mock.calls[0];
      expect([account, sandbox, content]).toEqual([
        'core-account-1',
        'sandbox-1',
        bytes,
      ]);
      expect(input.operationId).toBe(uploadId);
      expect(input.replaceFileId).toBe(replaceFileId);
      expect(input.expectedVersionId).toBe(expectedVersionId);
    },
  );

  it('takes a file over one chunk as a full chunk and the rest, in order', async () => {
    const chunk = 4 * 1024 * 1024;
    const big = new Uint8Array(chunk + 5).fill(7);
    const total = { sizeBytes: big.byteLength, sha256: sha256(big) };
    const params = openParams(total);
    expect(await open(params)).toMatchObject({
      result: { chunkSizeBytes: chunk, nextOffset: 0 },
    });
    const uploadId = await opened(params);
    const rest = big.subarray(chunk);
    expect(await write(uploadId, chunk, rest)).toMatchObject(
      uploadError('invalidState'),
    );
    expect(await write(uploadId, 0, big.subarray(0, 4))).toMatchObject(
      refused({ kind: 'invalid_argument', details: { field: 'data' } }),
    );
    expect(await write(uploadId, 0, big.subarray(0, chunk))).toEqual(
      reached(chunk),
    );
    const done = { finalSizeBytes: big.byteLength, sha256: sha256(big) };
    expect(await commit(uploadId, done)).toMatchObject(
      uploadError('invalidState'),
    );
    expect(await write(uploadId, chunk, rest)).toEqual(reached(big.byteLength));
    expect(await commit(uploadId, done)).toMatchObject({
      ok: true,
      result: { sizeBytes: big.byteLength },
    });
  });

  it('keeps the first bytes when two writes race for one offset', async () => {
    const uploadId = await opened();
    const answers = await Promise.all([
      write(uploadId, 0, bytes),
      write(uploadId, 0, otherBytes),
      write(uploadId, 0, bytes),
    ]);
    expect(answers).toMatchObject([
      reached(size),
      refused({ kind: 'conflict' }),
      reached(size),
    ]);
    expect(await commit(uploadId)).toMatchObject({ ok: true });
  });

  it.each([
    ['another size', {}, { finalSizeBytes: size + 1 }, 'finalSizeBytes', true],
    ['another digest', {}, { sha256: otherDigest }, 'sha256', true],
    [
      'bytes that miss their digest',
      { sha256: otherDigest },
      { sha256: otherDigest },
      'sha256',
      false,
    ],
  ])(
    'stores nothing for a commit with %s, and forgets only wrong bytes',
    async (_name, over, committed, field, kept) => {
      const uploadId = await written(over);
      expect(await commit(uploadId, committed)).toMatchObject(
        refused({
          kind: 'invalid_argument',
          code: 'worker.artifact.upload.digestMismatch',
          details: { field },
        }),
      );
      expect(mockCore.uploadSessionAttachment).not.toHaveBeenCalled();
      expect(mockObjects.size > 0).toBe(kept);
      expect(await commit(uploadId)).toMatchObject(
        kept ? { ok: true } : uploadError('notFound'),
      );
    },
  );

  it.each([
    [
      'a file over 10 MB',
      { sizeBytes: 10 * 1024 * 1024 + 1 },
      { kind: 'resource_exhausted', code: 'worker.artifact.upload.tooLarge' },
    ],
    [
      'an unsupported type',
      { mediaType: 'application/x-msdownload' },
      { code: 'worker.artifact.upload.unsupportedType' },
    ],
    ['no name', { name: '' }, { details: { field: 'name' } }],
    [
      'an attachment that names an existing one',
      attachment,
      { details: { field: 'artifactId' } },
    ],
    [
      'a workspace file without its version',
      workspaceFile,
      { details: { field: 'artifactId' } },
    ],
    [
      'a deliverable',
      { artifactId: 'deliverable:' },
      { kind: 'invalid_argument' },
    ],
  ])('refuses to open %s', async (_name, over, error) => {
    expect(await open(openParams(over))).toMatchObject(refused(error));
    expect(mockObjects.size).toBe(0);
  });

  it('says a newer version won, without repeating what Core said', async () => {
    const uploadId = await written(newVersion);
    mockCore.uploadWorkspaceFile.mockRejectedValueOnce(
      new CoreApiError(409, 'core says secret'),
    );
    const conflict = await commit(uploadId);
    expect(conflict).toMatchObject(
      refused({
        kind: 'conflict',
        code: 'worker.artifact.upload.revisionConflict',
      }),
    );
    expect(JSON.stringify(conflict)).not.toContain('secret');
  });

  it.each([
    ['open', 'list web-core-uploads/', 'same_idempotency_key'],
    ['write', 'write /chunks/', 'same_request'],
    ['commit', 'write /committed.json', 'same_request'],
  ])(
    'offers to retry %s after a storage outage, but not without storage',
    async (step, failing, retry) => {
      const uploadId =
        step === 'commit' ? await written(newFile) : await opened(newFile);
      const attempt = () => {
        if (step === 'open') return open(openParams(newFile));
        return step === 'write' ? write(uploadId, 0, bytes) : commit(uploadId);
      };
      mockBucket.failing = failing;
      expect(await attempt()).toMatchObject(
        refused({ kind: 'unavailable', retry: { kind: retry } }),
      );
      mockBucket.configured = false;
      expect(await attempt()).toMatchObject(
        refused({
          kind: 'internal',
          code: 'worker.artifact.upload.storageNotConfigured',
          retry: { kind: 'never' },
        }),
      );
    },
  );
});

describe('an upload that expires', () => {
  it('is resumed by a repeated open before an hour, and starts again after it', async () => {
    const params = openParams(newFile);
    const uploadId = await written(params);
    expect(await open(params)).toMatchObject({
      result: { uploadId, nextOffset: size },
    });
    expect(await open({ ...params, name: 'b.txt' })).toMatchObject(
      refused({ kind: 'invalid_argument' }),
    );
    expire(uploadId);
    expect(await commit(uploadId)).toMatchObject(uploadError('notFound'));
    expect(await open(params)).toMatchObject({
      result: { uploadId, nextOffset: 0 },
    });
    await write(uploadId, 0, bytes);
    expect(await commit(uploadId)).toMatchObject({ ok: true });
  });

  it.each(['afterRead', 'afterList'] as const)(
    'keeps what was written after it was reopened, when another open or the sweep acts late (%s)',
    async (hook) => {
      const params = openParams(newFile);
      const uploadId = await written(params);
      expire(uploadId);
      mockBucket[hook] = async () => {
        expect(await open(params)).toMatchObject({ result: { nextOffset: 0 } });
        expect(await write(uploadId, 0, bytes)).toEqual(reached(size));
      };
      if (hook === 'afterList') await sweepWebCoreArtifactUploads(100);
      expect(await open(params)).toMatchObject({
        result: { uploadId, nextOffset: size },
      });
      expect(await commit(uploadId)).toMatchObject({ ok: true });
    },
  );

  it('is deleted by the sweep, a live one kept', async () => {
    const uploadId = await written();
    expect(await sweepWebCoreArtifactUploads(100)).toBe(0);
    expire(uploadId);
    expect(await sweepWebCoreArtifactUploads(100)).toBe(2);
    expect(mockObjects.size).toBe(0);
  });
});

describe('whose artifacts a person can reach', () => {
  const read = (params: Params, userId?: number) =>
    call(
      'worker.artifact.download.read',
      { offset: 0, length: 4096, ...params },
      userId,
    );
  const download = (params: Params, userId?: number) =>
    call('worker.artifact.download.open', params, userId);
  const remove = (params: Params, userId?: number) =>
    call('worker.artifact.delete', params, userId);
  const content = encode('0123456789');
  const unreached = () => {
    for (const fn of Object.values(mockCore)) expect(fn).not.toHaveBeenCalled();
    expect(mockObjects.size).toBe(0);
  };
  beforeEach(() => {
    for (const fn of [
      mockCore.downloadSessionAttachment,
      mockCore.downloadWorkspaceFile,
      mockCore.downloadSessionDeliverable,
    ])
      fn.mockImplementation(async () => new Response(content));
  });

  it.each([
    [
      'attachment',
      attachment,
      `/cloud/chats/${CHAT}/attachments/${ATTACHMENT}/content`,
      mockCore.downloadSessionAttachment,
      ['session-1', ATTACHMENT],
      mockCore.deleteSessionAttachment,
    ],
    [
      'workspace file',
      workspaceFile,
      `/cloud/workspaces/${WORKSPACE}/files/${FILE}/content`,
      mockCore.downloadWorkspaceFile,
      ['sandbox-1', FILE],
      mockCore.removeWorkspaceFile,
    ],
    [
      'deliverable',
      deliverable,
      `/cloud/chats/${CHAT}/deliverables/${DELIVERABLE}/content`,
      mockCore.downloadSessionDeliverable,
      ['session-1', DELIVERABLE],
      null,
    ],
  ])(
    'serves an %s to its owner only, and deletes only uploads',
    async (_name, params, contentPath, downloaded, target, deleted) => {
      expect(await download(params)).toEqual({
        ok: true,
        result: { contentPath },
      });
      expect(await download(params, 2)).toMatchObject(notFound);
      expect(await read(params, 2)).toMatchObject(notFound);
      expect(await remove(params, 2)).toMatchObject({ ok: false });
      unreached();

      expect(await read(params)).toEqual({
        ok: true,
        result: {
          sizeBytes: 10,
          offset: 0,
          data: base64(content),
          nextOffset: null,
        },
      });
      expect(downloaded.mock.calls[0]?.slice(0, 3)).toEqual([
        'core-account-1',
        ...target,
      ]);
      expect(await remove(params)).toMatchObject(
        deleted === null
          ? refused({ kind: 'invalid_argument' })
          : {
              ok: true,
              result: {
                artifactId: params.artifactId,
                storageState: 'deleted',
              },
            },
      );
      expect(deleted?.mock.calls[0]?.slice(0, 3)).toEqual(
        deleted === null ? undefined : ['core-account-1', ...target],
      );
    },
  );

  it('refuses another person’s chat, workspace or upload', async () => {
    for (const over of [{}, newFile])
      expect(await open(openParams(over), 2)).toMatchObject(
        refused({ kind: 'not_found' }),
      );
    const uploadId = await opened();
    const chunk = { uploadId, offset: 0, data: base64(bytes) };
    for (const [params, userId] of [
      [chunk, 2],
      [{ ...chunk, scope: { chatId: OTHER_CHAT } }, 1],
      [{ ...chunk, ...inWorkspace }, 1],
    ] as const)
      expect(
        await call('worker.artifact.upload.write', params, userId),
      ).toMatchObject(uploadError('notFound'));
  });

  it.each<[string, Params]>([
    ['a path for an attachment', { artifactId: 'attachment:../f', ...inChat }],
    ['the parent folder', { artifactId: 'workspace-file:..', ...inWorkspace }],
    ['no attachment', { artifactId: 'attachment:', ...inChat }],
    ['no file', { artifactId: 'workspace-file:', ...inWorkspace }],
    ['an unknown kind', { artifactId: `nope:${FILE}`, ...inChat }],
    ['another chat', { ...deliverable, scope: { chatId: OTHER_CHAT } }],
    ['an attachment of a workspace', { ...attachment, ...inWorkspace }],
    ['a workspace file of a chat', { ...workspaceFile, ...inChat }],
    [
      'two places at once',
      { ...attachment, scope: { chatId: CHAT, workspaceId: WORKSPACE } },
    ],
  ])('refuses %s for reading and deleting alike', async (_name, params) => {
    for (const refuse of [download, read, remove])
      expect(await refuse(params)).toMatchObject({ ok: false });
    unreached();
  });

  it('serves workspace files only while they are on', async () => {
    mockBucket.workspaceFiles = false;
    const off = refused({ kind: 'capability_unavailable' });
    for (const refuse of [download, read, remove])
      expect(await refuse(workspaceFile)).toMatchObject(off);
    expect(await open(openParams(newFile))).toMatchObject(off);
    unreached();
    expect(await download(attachment)).toMatchObject({ ok: true });
  });

  it.each([
    [0, { data: base64(content.slice(0, 4)), nextOffset: 4 }],
    [4, { data: base64(content.slice(4, 8)), nextOffset: 8 }],
    [8, { data: base64(content.slice(8)), nextOffset: null }],
    [10, { data: '', nextOffset: null }],
    [11, null],
  ])('reads the range at %i', async (offset, range) => {
    expect(await read({ ...attachment, offset, length: 4 })).toMatchObject(
      range === null
        ? refused({ kind: 'invalid_argument' })
        : { ok: true, result: { sizeBytes: 10, offset, ...range } },
    );
  });

  it.each([
    [404, notFound],
    [503, refused({ kind: 'unavailable', retry: { kind: 'same_request' } })],
  ])('answers Core’s %i for a read and a delete', async (status, answer) => {
    const failed = async () => {
      throw new CoreApiError(status, 'x');
    };
    mockCore.downloadSessionAttachment.mockImplementation(failed);
    mockCore.deleteSessionAttachment.mockImplementation(failed);
    expect(await read(attachment)).toMatchObject(answer);
    expect(await remove(attachment)).toMatchObject(answer);
  });
});
