import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import {
  createFilesystemScopeResolver,
  filesystemDocumentBytesError,
  readFilesystemScopeDocumentBytes,
  readNativeRootIdentity,
} from '@canopy/core-runtime/node';
import { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  WORKER_FILESYSTEM_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerFilesystemDocumentBytesReadParams,
  type WorkerFilesystemDocumentBytesReadResult,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonDocumentBytesRoute,
  DAEMON_DOCUMENT_BYTES_PLATFORMS,
  legacyDocumentBytesReadUnavailable,
  readDocumentBytesWithChunks,
  resolveDocumentBytesIdentity,
  type DaemonDocumentBytesQueryClient,
  type DocumentBytesReadOutcome,
} from '../daemon-document-bytes-route';
import { createElectronDaemonCallerLifetime } from '../electron-daemon-caller-lifetime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import type { FileBrowserRootsResult } from '../../lib/file-browser-roots';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';

const AUTHORITY_ID = 'local-desktop-doc-route-test';
const PROJECT_ID = 'doc-route-proj';
const WORKTREE_ID = 'main';
const WORKTREE_CREATED_AT = '2026-12-19T00:00:00.000Z';
const WORKTREE_UUID = deriveWorktreeUuid(
  PROJECT_ID,
  WORKTREE_ID,
  WORKTREE_CREATED_AT,
);

function localCaller(senderId = 1): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: `electron-web-contents:${senderId}`,
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [WORKER_FILESYSTEM_GRANTS.read],
  };
}

function remoteBridgeCaller(senderId = 7): CanopyCallerDescriptor {
  return {
    principalId: 'remote-user',
    clientInstanceId: `remote-bridge:${senderId}`,
    authorityId: AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: [WORKER_FILESYSTEM_GRANTS.read],
  };
}

function senderOf(id = 1): {
  readonly id: number;
  isDestroyed: () => boolean;
  on: () => void;
  off: () => void;
  removeListener: () => void;
} {
  return {
    id,
    isDestroyed: () => false,
    on: () => undefined,
    off: () => undefined,
    removeListener: () => undefined,
  };
}

export function registerDaemonDocumentBytesRouteSuite(): void {
  describe('daemon-document-bytes-route (CAN-9912 L6)', () => {
    let dir: string;
    let dataRoot: string;
    let repoDir: string;
    let canonicalDataRoot: string;
    let canonicalRepoDir: string;

    beforeEach(async () => {
      dir = await realpath(
        await mkdtemp(join(tmpdir(), 'canopy-doc-bytes-route-')),
      );
      dataRoot = join(dir, 'data');
      repoDir = join(
        dataRoot,
        'workspaces',
        PROJECT_ID,
        'worktrees',
        WORKTREE_ID,
      );
      await mkdir(repoDir, { recursive: true });
      canonicalDataRoot = dataRoot;
      canonicalRepoDir = repoDir;

      await writeFile(
        join(dataRoot, 'workspaces', 'index.json'),
        JSON.stringify({
          version: 1,
          workspaces: [
            {
              id: PROJECT_ID,
              name: 'Doc Route Project',
              type: 'single-repo',
              color: '#fff',
            },
          ],
        }),
      );
      await writeFile(
        join(dataRoot, 'workspaces', PROJECT_ID, 'workspace.json'),
        JSON.stringify({
          version: 1,
          type: 'single-repo',
          repos: [],
        }),
      );
      await writeFile(
        join(dataRoot, 'workspaces', PROJECT_ID, 'worktrees.json'),
        JSON.stringify({
          version: 1,
          worktrees: [
            {
              id: WORKTREE_ID,
              branchName: 'main',
              createdAt: WORKTREE_CREATED_AT,
            },
          ],
        }),
      );
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it('selects darwin, linux, and win32 in DAEMON_DOCUMENT_BYTES_PLATFORMS', () => {
      expect(DAEMON_DOCUMENT_BYTES_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('routes file:read-document-bytes (IPC_CHANNELS.fileReadDocumentBytes) local window reads to core-daemon without calling direct', async () => {
      expect(IPC_CHANNELS.fileReadDocumentBytes).toBe(
        'file:read-document-bytes',
      );
      const payload = Buffer.from('PDF-1.7-daemon-served-bytes');
      await writeFile(join(repoDir, 'spec.pdf'), payload);

      const resolveScope = await createFilesystemScopeResolver({
        canonicalDataRoot,
        authorityId: AUTHORITY_ID,
        targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
        coworkManagedDirName: '.canopy-cowork',
        paths: { join, resolve, isAbsolute, sep, basename },
        rootIdentity: readNativeRootIdentity,
      });

      const queryMock = jest.fn<
        Promise<WorkerFilesystemDocumentBytesReadResult>,
        [string, WorkerFilesystemDocumentBytesReadParams]
      >(async (_name, params) =>
        readFilesystemScopeDocumentBytes(
          params,
          await resolveScope(params.scope, 'documentBytes'),
        ),
      );
      const clientAc = new AbortController();
      const client: DaemonDocumentBytesQueryClient = {
        signal: clientAc.signal,
        query: (name, params) => queryMock(name, params),
      };

      const route = createDaemonDocumentBytesRoute({
        lifetime: createElectronDaemonCallerLifetime(),
        connections: () => ({
          get: (): Promise<{
            readonly client: DaemonDocumentBytesQueryClient;
          }> => Promise.resolve({ client }),
        }),
        hostContext: () =>
          Promise.resolve({
            authorityId: AUTHORITY_ID,
            canonicalDataRoot,
          }),
        coworkManagedDirName: '.canopy-cowork',
        workspaceType: () => 'single-repo',
        resolveWorktreeTargetIds: (projectId) => ({
          projectId,
          worktreeId: WORKTREE_UUID,
        }),
        platform: 'win32',
      });

      const direct = jest.fn<Promise<DocumentBytesReadOutcome>, []>();
      const outcome = await route.readDocumentBytes(
        {
          scope: { workspaceId: PROJECT_ID, worktreeId: WORKTREE_ID },
          fileRootId: PROJECT_ID,
          relativePath: 'spec.pdf',
          maxFileBytes: 1024,
        },
        { caller: localCaller(1), signal: new AbortController().signal },
        { sender: senderOf(1) },
        direct,
      );

      expect(direct).not.toHaveBeenCalled();
      expect(queryMock).toHaveBeenCalledTimes(1);
      expect(queryMock).toHaveBeenCalledWith(
        'worker.filesystem.documentBytes.read',
        expect.objectContaining({
          fileRootId: PROJECT_ID,
          relativePath: 'spec.pdf',
          offset: 0,
          maxFileBytes: 1024,
        }),
      );
      expect(outcome.status).toBe('ready');
      if (outcome.status === 'ready') {
        expect(Buffer.from(outcome.bytes)).toEqual(payload);
        expect(outcome.filename).toBe('spec.pdf');
        expect(outcome.sizeBytes).toBe(payload.length);
      }
      route.dispose();
    });

    it('fails closed on latched daemon health with zero direct fallback', async () => {
      const direct = jest.fn<Promise<DocumentBytesReadOutcome>, []>();
      const route = createDaemonDocumentBytesRoute({
        lifetime: createElectronDaemonCallerLifetime(),
        connections: () => ({
          get: (): Promise<never> =>
            Promise.reject(new Error('should not connect while latched')),
        }),
        hostContext: () =>
          Promise.resolve({
            authorityId: AUTHORITY_ID,
            canonicalDataRoot,
          }),
        coworkManagedDirName: '.canopy-cowork',
        workspaceType: () => 'single-repo',
        resolveWorktreeTargetIds: (projectId) => ({
          projectId,
          worktreeId: WORKTREE_UUID,
        }),
        reachability: {
          isLatched: () => true,
          noteFallback: () => undefined,
        },
        platform: 'darwin',
      });

      let caught: unknown;
      try {
        await route.readDocumentBytes(
          {
            scope: { workspaceId: PROJECT_ID, worktreeId: WORKTREE_ID },
            fileRootId: PROJECT_ID,
            relativePath: 'spec.pdf',
            maxFileBytes: 1024,
          },
          { caller: localCaller(1), signal: new AbortController().signal },
          { sender: senderOf(1) },
          direct,
        );
      } catch (error) {
        caught = error;
      }

      expect(direct).not.toHaveBeenCalled();
      expect(legacyDocumentBytesReadUnavailable(caught)).toBeDefined();
      route.dispose();
    });

    it('keeps remote bridge callers on direct', async () => {
      const direct = jest
        .fn<Promise<DocumentBytesReadOutcome>, []>()
        .mockResolvedValue({ status: 'missing' });
      const route = createDaemonDocumentBytesRoute({
        lifetime: createElectronDaemonCallerLifetime(),
        connections: () => ({
          get: (): Promise<never> =>
            Promise.reject(
              new Error('should not contact daemon for remote bridge'),
            ),
        }),
        hostContext: () =>
          Promise.resolve({
            authorityId: AUTHORITY_ID,
            canonicalDataRoot,
          }),
        coworkManagedDirName: '.canopy-cowork',
        workspaceType: () => 'single-repo',
        resolveWorktreeTargetIds: (projectId) => ({
          projectId,
          worktreeId: WORKTREE_UUID,
        }),
        platform: 'linux',
      });

      const outcome = await route.readDocumentBytes(
        {
          scope: { workspaceId: PROJECT_ID, worktreeId: WORKTREE_ID },
          fileRootId: PROJECT_ID,
          relativePath: 'spec.pdf',
          maxFileBytes: 1024,
        },
        { caller: remoteBridgeCaller(7), signal: new AbortController().signal },
        { sender: senderOf(7) },
        direct,
      );

      expect(outcome).toEqual({ status: 'missing' });
      expect(direct).toHaveBeenCalledTimes(1);
      route.dispose();
    });

    it('retries once from offset 0 on mid-read versionConflict and maps tooLarge/notFound', async () => {
      let calls = 0;
      const retried = await readDocumentBytesWithChunks(
        {
          scope: { workspaceId: PROJECT_ID, worktreeId: WORKTREE_ID },
          fileRootId: PROJECT_ID,
          relativePath: 'multi.pdf',
          maxFileBytes: 100,
          maxChunkBytes: 4,
        },
        (params) => {
          calls += 1;
          if (calls === 1) {
            return Promise.resolve({
              result: {
                fileRootId: params.fileRootId,
                relativePath: params.relativePath,
                name: 'multi.pdf',
                data: Buffer.from('AAAA').toString('base64'),
                offset: 0,
                bytesRead: 4,
                sizeBytes: 8,
                eof: false,
                modifiedAt: '2026-12-19T00:00:00.000Z',
                version: '8:100',
                catalogRevision: 'rev-1',
              },
              modifiedAtMs: 100,
            });
          }
          if (calls === 2) {
            expect(params.expectedVersion).toBe('8:100');
            expect(params.catalogRevision).toBe('rev-1');
            return Promise.reject(
              filesystemDocumentBytesError('versionConflict'),
            );
          }
          expect(params.offset).toBe(0);
          expect(params.expectedVersion).toBeUndefined();
          return Promise.resolve({
            result: {
              fileRootId: params.fileRootId,
              relativePath: params.relativePath,
              name: 'multi.pdf',
              data: Buffer.from('NEW!').toString('base64'),
              offset: 0,
              bytesRead: 4,
              sizeBytes: 4,
              eof: true,
              modifiedAt: '2026-12-19T00:00:01.000Z',
              version: '4:200',
              catalogRevision: 'rev-1',
            },
            modifiedAtMs: 200,
          });
        },
      );
      expect(retried.status).toBe('ready');
      if (retried.status === 'ready') {
        expect(Buffer.from(retried.bytes).toString('utf8')).toBe('NEW!');
      }

      const tooLarge = await readDocumentBytesWithChunks(
        {
          scope: { workspaceId: PROJECT_ID, worktreeId: WORKTREE_ID },
          fileRootId: PROJECT_ID,
          relativePath: 'big.pdf',
          maxFileBytes: 50,
        },
        () =>
          Promise.reject(
            filesystemDocumentBytesError('tooLarge', {
              details: { sizeBytes: 99, maxBytes: 50 },
            }),
          ),
      );
      expect(tooLarge).toEqual({
        status: 'too-large',
        maxBytes: 50,
        sizeBytes: 99,
      });

      const missing = await readDocumentBytesWithChunks(
        {
          scope: { workspaceId: PROJECT_ID, worktreeId: WORKTREE_ID },
          fileRootId: PROJECT_ID,
          relativePath: 'gone.pdf',
          maxFileBytes: 50,
        },
        () => Promise.reject(filesystemDocumentBytesError('notFound')),
      );
      expect(missing).toEqual({ status: 'missing' });
    });

    it('rejects Windows network/device paths and preserves lexical identity for missing files inside roots', async () => {
      const roots: FileBrowserRootsResult = {
        roots: [
          {
            repoId: PROJECT_ID,
            repoName: 'repo',
            absolutePath: canonicalRepoDir,
            rootKind: 'git-repo',
            gitAware: true,
            excludedDescendantRoots: [],
          },
        ],
        rootMap: new Map(),
      };
      await expect(
        resolveDocumentBytesIdentity(roots, '\\\\server\\share\\doc.pdf'),
      ).rejects.toThrow(/network and device paths/i);
      await expect(
        resolveDocumentBytesIdentity(roots, '\\??\\C:\\doc.pdf'),
      ).rejects.toThrow(/network and device paths/i);

      const lexicalMissing = await resolveDocumentBytesIdentity(
        roots,
        join(canonicalRepoDir, 'does-not-exist.pdf'),
      );
      expect(lexicalMissing).toEqual({
        kind: 'lexical-missing',
        fileRootId: PROJECT_ID,
        relativePath: 'does-not-exist.pdf',
      });

      const outsideMissing = await resolveDocumentBytesIdentity(
        roots,
        join(dir, 'outside-missing.pdf'),
      );
      expect(outsideMissing).toEqual({ kind: 'outside-missing' });
    });
  });
}
