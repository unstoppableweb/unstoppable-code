import { createHash } from 'node:crypto';
import { CanonicalCoreError } from '../../../../../../packages/core-client/src/__tests__/fixtures/canonical-core';
import { FakeLeaseCore } from '../../../../../../packages/core-client/src/__tests__/fixtures/lease-core';
import { createHttpTestServer } from '../../../../../../packages/core-transport/src/__tests__/fixtures/http-pair';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PendingAttachmentRow } from '@canopy/ui-app';
import { workspaceFilesCardWrite } from '@canopy/ui-app/workspace-files';
import { CLOUD_CHAT_CAPABILITIES } from '@/lib/canopy-client/cloud-capabilities';
import {
  CloudAttachmentRequestError,
  deleteCloudAttachment,
  downloadCloudAttachment,
  isRetryableCloudAttachmentError,
  resolveCloudAttachmentContentUrl,
  uploadCloudAttachment,
} from '../cloud-attachments';
import {
  CloudWorkspaceFileRequestError,
  downloadCloudWorkspaceFileVersion,
  removeCloudWorkspaceFile,
  uploadCloudWorkspaceFile,
} from '../cloud-workspace-files';
import {
  buildDeliverableLocator,
  cloudDeliverableContentPath,
  type CloudDeliverableFile,
} from '../cloud-deliverables';
import { resolveCloudDocumentBytes } from '../document-bytes';
import { cloudSandboxFileRootId } from '@canopy/protocol/cloud-session';

// The browser's cloud chat attachment and workspace file uploads and deletes
// (CAN-6108): with a web core connection (canopy-web-core-client on) they go
// over worker.artifact.* on the real browser connection against a test web
// core; without one, over their /api/cloud routes, unchanged.

const CHAT = '11111111-1111-4111-8111-111111111111';
const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const ATTACHMENT = '33333333-3333-4333-8333-333333333333';
const FILE = '44444444-4444-4444-8444-444444444444';
const VERSION = '55555555-5555-4555-8555-555555555555';
const UPLOAD = '66666666-6666-4666-8666-666666666666';
const OPERATION = '77777777-7777-4777-8777-777777777777';
const DELIVERABLE = '88888888-8888-4888-8888-888888888888';
const SOURCE = `https://core.example/attachments/${ATTACHMENT}`;

const routes: { path: string; method: string }[] = [];
jest.mock('@/lib/backend-api/base', () => ({
  backendApiUrl: (path: string) => `https://example.com/api${path}`,
  fetchBackendUrl: (path: string, init: RequestInit): Promise<Response> => {
    routes.push({ path, method: init.method ?? 'GET' });
    // A sleeping sandbox: the probe answers not ready, a wake its bytes.
    if (path.includes('/files/download?'))
      return Promise.resolve(
        path.endsWith('wake=true')
          ? new Response('woken')
          : Response.json(
              { error: { code: 'SANDBOX_NOT_READY' } },
              { status: 409 },
            ),
      );
    if (init.method === 'DELETE')
      return Promise.resolve(new Response(null, { status: 204 }));
    return Promise.resolve(
      Response.json(
        {
          attachmentId: ATTACHMENT,
          filename: 'notes.txt',
          mediaType: 'text/plain',
          size: 5,
          contentSha256: createHash('sha256').update('hello').digest('hex'),
          storageKind: 'blob',
          source: SOURCE,
        },
        { status: 201 },
      ),
    );
  },
}));

// Downloads fetch the resolved content URL and save what it answers.
const fetched: string[] = [];
let fetchStatus = 200;
jest.mock('@/lib/remote-control/safe-fetch', () => ({
  safeFetch: (url: string): Promise<Response> => {
    fetched.push(url);
    return Promise.resolve(
      fetchStatus === 200
        ? new Response('hello')
        : Response.json({ error: 'gone' }, { status: fetchStatus }),
    );
  },
}));
const saved: string[] = [];
jest.mock('@/lib/cloud/download-sandbox-file', () => ({
  ...jest.requireActual('@/lib/cloud/download-sandbox-file'),
  saveResponseAsDownload: async (_response: Response, name: string) => {
    saved.push(name);
  },
}));

const calls: { method: string; params: Record<string, unknown> }[] = [];
let refusal: CanopyErrorPayload | null = null;
/** A call of this method fails once, as on a connection that just dropped. */
let dropped: string | null = null;
/** While set, every call of `held.method` waits for `held.until`. */
let held: { method: string; until: Promise<void> } | null = null;
const owners: WebCoreConnection[] = [];

/** The stored artifact a commit answers for the open's artifact id. */
function stored(params: Record<string, unknown>) {
  const open = calls.find(
    (call) => call.method === 'worker.artifact.upload.open',
  )?.params;
  const workspaceFile = String(open?.artifactId).startsWith('workspace-file:');
  return {
    artifactId: workspaceFile
      ? `workspace-file:${FILE}`
      : `attachment:${ATTACHMENT}`,
    name: String(open?.name),
    mediaType: String(open?.mediaType),
    sizeBytes: Number(params.finalSizeBytes),
    sha256: String(params.sha256),
    storageState: 'available',
    createdAt: '2026-11-10T00:00:00.000Z',
    ...(workspaceFile ? {} : { source: SOURCE }),
  };
}

const RESULTS: Record<string, (params: Record<string, unknown>) => unknown> = {
  'worker.artifact.upload.open': (params) => ({
    artifact: {
      artifactId: params.artifactId,
      name: params.name,
      mediaType: params.mediaType,
      sizeBytes: params.sizeBytes,
      sha256: params.sha256,
      storageState: 'pending',
      createdAt: '2026-11-10T00:00:00.000Z',
    },
    uploadId: UPLOAD,
    // Small, so a file takes more than one write.
    chunkSizeBytes: 3,
    nextOffset: 0,
  }),
  'worker.artifact.upload.write': (params) => ({
    nextOffset:
      Number(params.offset) +
      Buffer.from(String(params.data), 'base64').byteLength,
  }),
  'worker.artifact.upload.commit': stored,
  'worker.artifact.delete': (params) => ({
    artifactId: params.artifactId,
    storageState: 'deleted',
  }),
  // A path the route builders never make, so a URL built from it came from
  // the op.
  'worker.artifact.download.open': (params) => ({
    contentPath: `/cloud/from-op/${String(params.artifactId)}/content`,
  }),
  'core.artifact.list': (params) => ({
    artifacts: [
      {
        artifactId: `dlv:${CHAT}:${DELIVERABLE}`,
        owner: params.owner,
        kind: 'file',
        name: 'notes.txt',
        mediaType: 'text/plain',
        sizeBytes: 5,
        sha256: hex('hello'),
        createdAt: '2026-11-10T00:00:00.000Z',
        availability: 'available',
        transfer: null,
      },
    ],
    nextCursor: null,
  }),
};

function open(): WebCoreConnection {
  const core = new FakeLeaseCore();
  const http = createHttpTestServer((server) => {
    core.serve(server, {
      handlers: Object.fromEntries(
        Object.entries(RESULTS).map(([method, result]) => [
          method,
          async (params: Record<string, unknown>): Promise<unknown> => {
            calls.push({ method, params });
            if (refusal) throw new CanonicalCoreError(refusal);
            if (dropped === method) {
              dropped = null;
              throw new CanonicalCoreError({
                kind: 'unavailable',
                message: 'The connection dropped.',
                retry: { kind: 'same_request' },
              });
            }
            if (held?.method === method) await held.until;
            return result(params);
          },
        ]),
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
  const owner = createWebCoreConnection({
    fetch: (path, init) => http.fetch(`/api${path}`, init),
  });
  owners.push(owner);
  return owner;
}

function online(owner: WebCoreConnection): Promise<WebCoreConnection> {
  return new Promise((resolve) => {
    if (owner.getSnapshot().state === 'online') return resolve(owner);
    const stop = owner.subscribe(() => {
      if (owner.getSnapshot().state !== 'online') return;
      stop();
      resolve(owner);
    });
  });
}

const file = (text: string, name = 'notes.txt'): File =>
  new File([text], name, { type: 'text/plain' });
const hex = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

beforeEach(() => {
  fetched.length = 0;
  saved.length = 0;
  fetchStatus = 200;
  calls.length = 0;
  routes.length = 0;
  refusal = null;
  dropped = null;
  held = null;
});

afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
});

describe('cloud attachments and workspace files over the web core (CAN-6108)', () => {
  it('settles at once when the upload aborts while a write is pending', async () => {
    const webCore = await online(open());
    let release = (): void => undefined;
    held = {
      method: 'worker.artifact.upload.write',
      until: new Promise((resolve) => {
        release = resolve;
      }),
    };
    const abort = new AbortController();
    const upload = uploadCloudAttachment({
      chatId: CHAT,
      file: file('hello'),
      signal: abort.signal,
      webCore,
    });
    while (
      !calls.some((call) => call.method === 'worker.artifact.upload.write')
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    abort.abort();
    await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
    release();
    expect(
      calls.filter((call) => call.method === 'worker.artifact.upload.commit'),
    ).toEqual([]);
  });

  it('answers the stored attachment when the upload aborts while commit is pending, so the caller can delete it', async () => {
    const webCore = await online(open());
    let release = (): void => undefined;
    held = {
      method: 'worker.artifact.upload.commit',
      until: new Promise((resolve) => {
        release = resolve;
      }),
    };
    const abort = new AbortController();
    const upload = uploadCloudAttachment({
      chatId: CHAT,
      file: file('hello'),
      signal: abort.signal,
      webCore,
    });
    while (
      !calls.some((call) => call.method === 'worker.artifact.upload.commit')
    )
      await new Promise((resolve) => setTimeout(resolve, 5));
    abort.abort();
    release();
    await expect(upload).resolves.toMatchObject({ attachmentId: ATTACHMENT });
  });

  it('uploads an attachment as open, chunked writes and commit, answering the route’s attachment', async () => {
    const webCore = await online(open());
    await expect(
      uploadCloudAttachment({ chatId: CHAT, file: file('hello'), webCore }),
    ).resolves.toEqual({
      attachmentId: ATTACHMENT,
      filename: 'notes.txt',
      mediaType: 'text/plain',
      size: 5,
      contentSha256: hex('hello'),
      storageKind: 'blob',
      source: SOURCE,
    });
    expect(calls).toEqual([
      {
        method: 'worker.artifact.upload.open',
        params: {
          artifactId: 'attachment:',
          scope: { chatId: CHAT },
          name: 'notes.txt',
          mediaType: 'text/plain',
          sizeBytes: 5,
          sha256: hex('hello'),
          _meta: { idempotencyKey: expect.any(String) },
        },
      },
      {
        method: 'worker.artifact.upload.write',
        params: {
          scope: { chatId: CHAT },
          uploadId: UPLOAD,
          offset: 0,
          data: Buffer.from('hel').toString('base64'),
        },
      },
      {
        method: 'worker.artifact.upload.write',
        params: {
          scope: { chatId: CHAT },
          uploadId: UPLOAD,
          offset: 3,
          data: Buffer.from('lo').toString('base64'),
        },
      },
      {
        method: 'worker.artifact.upload.commit',
        params: {
          scope: { chatId: CHAT },
          uploadId: UPLOAD,
          finalSizeBytes: 5,
          sha256: hex('hello'),
        },
      },
    ]);
    expect(routes).toEqual([]);
  });

  it('deletes an attachment over the web core, one already gone counting as deleted as on the route', async () => {
    const webCore = await online(open());
    await deleteCloudAttachment({
      chatId: CHAT,
      attachmentId: ATTACHMENT,
      webCore,
    });
    refusal = {
      kind: 'not_found',
      message: 'The artifact was not found.',
      code: 'worker.artifact.notFound',
      retry: { kind: 'never' },
    };
    await deleteCloudAttachment({
      chatId: CHAT,
      attachmentId: ATTACHMENT,
      webCore,
    });
    expect(calls.map(({ method, params }) => [method, params])).toEqual([
      [
        'worker.artifact.delete',
        { artifactId: `attachment:${ATTACHMENT}`, scope: { chatId: CHAT } },
      ],
      [
        'worker.artifact.delete',
        { artifactId: `attachment:${ATTACHMENT}`, scope: { chatId: CHAT } },
      ],
    ]);
    // Any other refusal is the route's error status.
    refusal = {
      kind: 'unavailable',
      message: 'The artifact could not be deleted.',
      retry: { kind: 'same_request' },
    };
    await expect(
      deleteCloudAttachment({
        chatId: CHAT,
        attachmentId: ATTACHMENT,
        webCore,
      }),
    ).rejects.toMatchObject({ status: 503 });
    expect(routes).toEqual([]);
  });

  it('uploads a new workspace file version under its operation id and reads a stale version as the route’s 409', async () => {
    const webCore = await online(open());
    await uploadCloudWorkspaceFile({
      workspaceId: `cloud:ws:${WORKSPACE}`,
      file: file('hello'),
      operationId: OPERATION,
      replaceFileId: FILE,
      expectedVersionId: VERSION,
      webCore,
    });
    expect(calls[0]).toEqual({
      method: 'worker.artifact.upload.open',
      params: {
        artifactId: `workspace-file:${FILE}`,
        scope: { workspaceId: WORKSPACE },
        name: 'notes.txt',
        mediaType: 'text/plain',
        sizeBytes: 5,
        sha256: hex('hello'),
        expectedVersionId: VERSION,
        _meta: { idempotencyKey: OPERATION },
      },
    });
    expect(calls.at(-1)?.method).toBe('worker.artifact.upload.commit');
    refusal = {
      kind: 'conflict',
      message: 'file version changed',
      code: 'worker.artifact.upload.revisionConflict',
      retry: { kind: 'never' },
    };
    const conflict = await uploadCloudWorkspaceFile({
      workspaceId: WORKSPACE,
      file: file('hello'),
      operationId: OPERATION,
      replaceFileId: FILE,
      expectedVersionId: VERSION,
      webCore,
    }).catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(CloudWorkspaceFileRequestError);
    expect(conflict).toMatchObject({
      status: 409,
      message: 'This file changed. Refresh before replacing it.',
    });
    expect(routes).toEqual([]);
  });

  it('removes a workspace file over the web core', async () => {
    const webCore = await online(open());
    await removeCloudWorkspaceFile({
      workspaceId: WORKSPACE,
      fileId: FILE,
      webCore,
    });
    expect(calls).toEqual([
      {
        method: 'worker.artifact.delete',
        params: {
          artifactId: `workspace-file:${FILE}`,
          scope: { workspaceId: WORKSPACE },
        },
      },
    ]);
    expect(routes).toEqual([]);
  });

  it('keeps every call on its route without a connection', async () => {
    await expect(
      uploadCloudAttachment({ chatId: CHAT, file: file('hello') }),
    ).resolves.toMatchObject({ attachmentId: ATTACHMENT });
    await deleteCloudAttachment({ chatId: CHAT, attachmentId: ATTACHMENT });
    await removeCloudWorkspaceFile({ workspaceId: WORKSPACE, fileId: FILE });
    expect(routes).toEqual([
      {
        path: `/cloud/chats/${CHAT}/attachments?filename=notes.txt&mediaType=text%2Fplain`,
        method: 'POST',
      },
      {
        path: `/cloud/chats/${CHAT}/attachments/${ATTACHMENT}`,
        method: 'DELETE',
      },
      {
        path: `/cloud/workspaces/${WORKSPACE}/files/${FILE}`,
        method: 'DELETE',
      },
    ]);
    expect(calls).toEqual([]);
  });

  it('downloads and previews an attachment and a workspace file at the content route the web core answers', async () => {
    const webCore = await online(open());
    await expect(
      resolveCloudAttachmentContentUrl({
        chatId: CHAT,
        attachmentId: ATTACHMENT,
        webCore,
      }),
    ).resolves.toBe(
      `https://example.com/api/cloud/from-op/attachment:${ATTACHMENT}/content`,
    );
    await downloadCloudAttachment({
      chatId: CHAT,
      attachmentId: ATTACHMENT,
      filename: 'notes.txt',
      webCore,
    });
    await downloadCloudWorkspaceFileVersion({
      workspaceId: `cloud:ws:${WORKSPACE}`,
      fileId: FILE,
      versionId: VERSION,
      filename: 'report.pdf',
      webCore,
    });
    expect(calls).toEqual([
      ...Array.from({ length: 2 }, () => ({
        method: 'worker.artifact.download.open',
        params: {
          artifactId: `attachment:${ATTACHMENT}`,
          scope: { chatId: CHAT },
        },
      })),
      {
        method: 'worker.artifact.download.open',
        params: {
          artifactId: `workspace-file:${FILE}`,
          scope: { workspaceId: WORKSPACE },
        },
      },
    ]);
    expect(fetched).toEqual([
      `https://example.com/api/cloud/from-op/attachment:${ATTACHMENT}/content`,
      `https://example.com/api/cloud/from-op/workspace-file:${FILE}/content?version=${VERSION}`,
    ]);
    expect(saved).toEqual(['notes.txt', 'report.pdf']);
    // A refusal is the route's status, with the page's copy.
    refusal = {
      kind: 'not_found',
      message: 'The artifact was not found.',
      code: 'worker.artifact.notFound',
      retry: { kind: 'never' },
    };
    const gone = await downloadCloudWorkspaceFileVersion({
      workspaceId: WORKSPACE,
      fileId: FILE,
      versionId: VERSION,
      filename: 'report.pdf',
      webCore,
    }).catch((error: unknown) => error);
    expect(gone).toBeInstanceOf(CloudWorkspaceFileRequestError);
    expect(gone).toMatchObject({
      status: 404,
      message: 'Saved copy is no longer available.',
    });
    await expect(
      downloadCloudAttachment({
        chatId: CHAT,
        attachmentId: ATTACHMENT,
        filename: 'notes.txt',
        webCore,
      }),
    ).rejects.toMatchObject({
      name: 'CloudAttachmentRequestError',
      status: 404,
    });
    expect(fetched).toHaveLength(2);
    expect(routes).toEqual([]);
  });

  it('downloads and previews at the content routes without a connection', async () => {
    await expect(
      resolveCloudAttachmentContentUrl({
        chatId: CHAT,
        attachmentId: ATTACHMENT,
      }),
    ).resolves.toBe(
      `https://example.com/api/cloud/chats/${CHAT}/attachments/${ATTACHMENT}/content`,
    );
    await downloadCloudAttachment({
      chatId: CHAT,
      attachmentId: ATTACHMENT,
      filename: 'notes.txt',
    });
    await downloadCloudWorkspaceFileVersion({
      workspaceId: WORKSPACE,
      fileId: FILE,
      versionId: VERSION,
      filename: 'report.pdf',
    });
    expect(fetched).toEqual([
      `https://example.com/api/cloud/chats/${CHAT}/attachments/${ATTACHMENT}/content`,
      `https://example.com/api/cloud/workspaces/${WORKSPACE}/files/${FILE}/content?version=${VERSION}`,
    ]);
    expect(calls).toEqual([]);
  });

  it('reads a saved file at the content route the web core answers, or its own without a connection', async () => {
    const webCore = await online(open());
    await expect(
      cloudDeliverableContentPath(CHAT, DELIVERABLE, webCore),
    ).resolves.toBe(`/cloud/from-op/deliverable:${DELIVERABLE}/content`);
    await expect(
      cloudDeliverableContentPath(CHAT, DELIVERABLE, null),
    ).resolves.toBe(`/cloud/chats/${CHAT}/deliverables/${DELIVERABLE}/content`);
    expect(calls).toEqual([
      {
        method: 'worker.artifact.download.open',
        params: {
          artifactId: `deliverable:${DELIVERABLE}`,
          scope: { chatId: CHAT },
        },
      },
    ]);
    expect(routes).toEqual([]);
  });

  it('previews a saved copy from the content route the web core answers', async () => {
    const webCore = await online(open());
    const worktreeId = `cloud:wt:${CHAT}`;
    const relativePath = buildDeliverableLocator({
      chatId: CHAT,
      deliverableId: DELIVERABLE,
      filename: 'notes.txt',
    });
    const savedFile: CloudDeliverableFile = {
      chatId: CHAT,
      deliverableId: DELIVERABLE,
      filename: 'notes.txt',
      relativePath,
      mediaType: 'text/plain',
      sizeBytes: 5,
      contentSha256: 'a'.repeat(64),
      createdAt: '2026-11-10T00:00:00.000Z',
    };
    const result = await resolveCloudDocumentBytes(
      {
        projectId: `cloud:ws:${WORKSPACE}`,
        worktreeId,
        fileRootLocalId: cloudSandboxFileRootId(worktreeId, CHAT),
        relativePath,
      },
      new AbortController().signal,
      savedFile,
      { webCore },
    );
    expect(result.status).toBe('ready');
    expect(calls).toEqual([
      {
        method: 'worker.artifact.download.open',
        params: {
          artifactId: `deliverable:${DELIVERABLE}`,
          scope: { chatId: CHAT },
        },
      },
    ]);
    expect(routes).toEqual([
      {
        path: `/cloud/from-op/deliverable:${DELIVERABLE}/content`,
        method: 'GET',
      },
    ]);
  });

  it("previews a sleeping sandbox's deliverable from its saved copy's route when the web core can't answer its content route, never waking it", async () => {
    const webCore = await online(open());
    dropped = 'worker.artifact.download.open';
    const worktreeId = `cloud:wt:${CHAT}`;
    const result = await resolveCloudDocumentBytes(
      {
        projectId: `cloud:ws:${WORKSPACE}`,
        worktreeId,
        fileRootLocalId: cloudSandboxFileRootId(worktreeId, CHAT),
        relativePath: 'deliverables/session-1/notes.txt',
      },
      new AbortController().signal,
      undefined,
      {
        webCore,
        savedCopyChats: [{ chatId: CHAT, coreAgentSessionId: 'session-1' }],
      },
    );
    expect(result.status).toBe('ready');
    expect(calls.map(({ method }) => method)).toEqual([
      'core.artifact.list',
      'worker.artifact.download.open',
    ]);
    expect(routes.map(({ path }) => path)).toEqual([
      `/cloud/chats/${CHAT}/files/download?path=deliverables%2Fsession-1%2Fnotes.txt&wake=false`,
      `/cloud/chats/${CHAT}/deliverables/${DELIVERABLE}/content`,
    ]);
  });

  it('reads a too-large refusal as the route’s 413', async () => {
    const webCore = await online(open());
    refusal = {
      kind: 'resource_exhausted',
      message: 'The file is too large.',
      code: 'worker.artifact.upload.tooLarge',
      retry: { kind: 'never' },
    };
    const error = await uploadCloudAttachment({
      chatId: CHAT,
      file: file('hello'),
      webCore,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CloudAttachmentRequestError);
    expect(error).toMatchObject({ status: 413 });
    // The composer chip says why and offers no Try again; a transient
    // failure keeps Try again.
    const chip = (caught: unknown): string =>
      renderToStaticMarkup(
        createElement(PendingAttachmentRow, {
          attachments: [
            {
              localId: 'a',
              filename: 'notes.txt',
              state: 'error',
              error: caught instanceof Error ? caught.message : '',
              retryable: isRetryableCloudAttachmentError(caught),
            },
          ],
          onRemove: () => undefined,
          onRetry: () => undefined,
        }),
      );
    const refused = chip(error);
    expect(refused).toContain(error instanceof Error ? error.message : '?');
    expect(refused).not.toContain('Try again');
    refusal = {
      kind: 'unavailable',
      message: 'The upload could not finish.',
      retry: { kind: 'same_request' },
    };
    const transient = await uploadCloudAttachment({
      chatId: CHAT,
      file: file('hello'),
      webCore,
    }).catch((caught: unknown) => caught);
    expect(chip(transient)).toContain('Try again');
  });

  it("offers the workspace files card's adds, replacements and removals (CAN-7008)", () => {
    const write = {
      upload: (): Promise<void> => Promise.resolve(),
      remove: (): Promise<void> => Promise.resolve(),
    };
    expect(workspaceFilesCardWrite(CLOUD_CHAT_CAPABILITIES, write)).toBe(write);
    expect(
      workspaceFilesCardWrite({ cloudWorkspaceFileWrite: false }, write),
    ).toBeUndefined();
  });
});
