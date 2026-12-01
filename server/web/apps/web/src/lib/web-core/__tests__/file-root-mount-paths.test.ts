// `worker.filesystem.roots.list` over the web core (CAN-6093): each root
// carries its optional `mountPath`, the workspace-relative directory the
// root's relative paths sit under in the sandbox ('' is the workspace), so a
// client can address the REST routes that stay (index, search, download,
// link resolve) from a repository root. The roots and their order are the
// desktop catalog's (`fileRootCatalog`); desktop itself omits `mountPath`.
jest.mock('server-only', () => ({}));
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/auth', () => ({}));

import { WORKER_FILESYSTEM_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  fileRootCatalog,
  WEB_CORE_FILE_HANDLERS,
  type WebCoreFileCheckout,
  type WebCoreSandboxFiles,
} from '@/lib/web-core/files';
import { webCoreTestSession } from './outcome';

const unused = (): never => {
  throw new Error('Not read by roots.list.');
};

async function rootsFor(
  checkouts: readonly WebCoreFileCheckout[],
): Promise<unknown> {
  const files: WebCoreSandboxFiles = {
    session: async () => ({
      ok: true,
      value: {
        accountId: 'account-1',
        coreAgentSessionId: 'session-1',
        key: 'sandbox-key',
        catalogRevision: 'revision-1',
        roots: fileRootCatalog(checkouts),
      },
    }),
    list: unused,
    read: unused,
    search: unused,
  };
  const result = await WEB_CORE_FILE_HANDLERS.rootsList(
    files,
    webCoreTestSession(7),
    { scope: { chatId: 'chat-1' } },
  );
  // What the browser receives: the published result schema keeps the field.
  return WORKER_FILESYSTEM_QUERY_DEFINITIONS[
    'worker.filesystem.roots.list'
  ].result.parse(result);
}

describe('worker.filesystem.roots.list mountPath', () => {
  it('puts a Cowork chat at the workspace', async () => {
    await expect(rootsFor([])).resolves.toEqual({
      roots: [
        {
          fileRootId: 'workspace',
          name: 'Workspace',
          kind: 'workspace-root',
          mountPath: '',
        },
      ],
      catalogRevision: 'revision-1',
    });
  });

  it('puts a single repository at the workspace', async () => {
    await expect(
      rootsFor([{ id: 'repo-1', name: 'api', mountPath: 'workspace' }]),
    ).resolves.toEqual({
      roots: [
        { fileRootId: 'repo-1', name: 'api', kind: 'git-repo', mountPath: '' },
      ],
      catalogRevision: 'revision-1',
    });
  });

  it('puts each child of a multi-repository worktree under its directory', async () => {
    await expect(
      rootsFor([
        { id: 'repo-root', name: 'app', mountPath: 'workspace' },
        { id: 'repo-web', name: 'web', mountPath: 'workspace/repos/web' },
        { id: 'repo-docs', name: 'docs', mountPath: 'docs' },
      ]),
    ).resolves.toEqual({
      roots: [
        {
          fileRootId: WORKSPACE_ROOT_REPO_ID,
          name: expect.any(String),
          kind: 'workspace-root',
          mountPath: '',
        },
        {
          fileRootId: 'repo-web',
          name: 'web',
          kind: 'git-repo',
          mountPath: 'repos/web',
        },
        {
          fileRootId: 'repo-docs',
          name: 'docs',
          kind: 'git-repo',
          mountPath: 'docs',
        },
      ],
      catalogRevision: 'revision-1',
    });
  });

  it('puts a combination (no root checkout) under its repos directory', async () => {
    const result = await rootsFor([
      { id: 'repo-a', name: 'a', mountPath: 'workspace/repos/a' },
      { id: 'repo-b', name: 'b', mountPath: 'workspace/repos/b' },
    ]);
    expect(result).toMatchObject({
      roots: [
        { fileRootId: WORKSPACE_ROOT_REPO_ID, mountPath: '' },
        { fileRootId: 'repo-a', mountPath: 'repos/a' },
        { fileRootId: 'repo-b', mountPath: 'repos/b' },
      ],
    });
  });
});

/**
 * `worker.filesystem.link.resolve` in transcript mode over a worktree's
 * catalog: a relative link is tried in every root, as the spec places it,
 * because an agent writes it relative to its checkout, not the workspace.
 */
async function resolveLink(
  checkouts: readonly WebCoreFileCheckout[],
  present: readonly string[],
  href: string,
): Promise<unknown> {
  const files: WebCoreSandboxFiles = {
    session: async () => ({
      ok: true,
      value: {
        accountId: 'account-1',
        coreAgentSessionId: 'session-1',
        key: 'sandbox-key',
        catalogRevision: 'revision-1',
        roots: fileRootCatalog(checkouts),
      },
    }),
    list: async () => ({
      ok: true,
      value: {
        path: '.',
        absolutePath: '/vercel/sandbox/workspace',
        entries: [],
        truncated: false,
      },
    }),
    read: async (_session, path) =>
      present.includes(path)
        ? {
            ok: true,
            value: {
              path,
              content: '',
              encoding: 'utf8',
              size: 1,
              mtimeMs: 1,
              truncated: true,
              binary: false,
            },
          }
        : {
            ok: false,
            status: 404,
            body: { error: { code: 'FILE_NOT_FOUND', message: 'Not found.' } },
          },
    search: unused,
  };
  return WEB_CORE_FILE_HANDLERS.linkResolve(files, webCoreTestSession(7), {
    scope: { chatId: 'chat-1' },
    mode: 'transcript',
    href,
  });
}

describe('worker.filesystem.link.resolve over the catalog', () => {
  it('resolves a relative link in a repository mounted beside the workspace', async () => {
    await expect(
      resolveLink(
        [{ id: 'repo-1', name: 'subject', mountPath: 'subject' }],
        ['subject/notes.txt'],
        'notes.txt',
      ),
    ).resolves.toMatchObject({
      fileRootId: 'repo-1',
      relativePath: 'notes.txt',
      kind: 'file',
    });
  });

  it("resolves a relative link in a child checkout's root", async () => {
    await expect(
      resolveLink(
        [
          { id: 'repo-root', name: 'app', mountPath: 'workspace' },
          { id: 'repo-web', name: 'web', mountPath: 'workspace/repos/web' },
        ],
        ['repos/web/src/a.ts'],
        'src/a.ts',
      ),
    ).resolves.toMatchObject({
      fileRootId: 'repo-web',
      relativePath: 'src/a.ts',
    });
  });

  it('refuses a relative link two roots both hold as ambiguous', async () => {
    await expect(
      resolveLink(
        [
          { id: 'repo-root', name: 'app', mountPath: 'workspace' },
          { id: 'repo-web', name: 'web', mountPath: 'workspace/repos/web' },
        ],
        ['README.md', 'repos/web/README.md'],
        'README.md',
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        code: 'worker.filesystem.link.ambiguous',
      },
    });
  });

  it('still answers a missing relative link as not found', async () => {
    await expect(
      resolveLink(
        [{ id: 'repo-1', name: 'subject', mountPath: 'subject' }],
        [],
        'notes.txt',
      ),
    ).rejects.toMatchObject({ payload: { kind: 'not_found' } });
  });
});
