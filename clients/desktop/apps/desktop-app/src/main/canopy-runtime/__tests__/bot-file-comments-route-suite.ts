import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  createCoreAnnotationReadModule,
  createCoreAnnotationWriteModule,
  createDaemonAnnotationReadHost,
} from '@canopy/core-runtime/node/annotations/daemon-annotation-reads';
import { STORAGE_OWNERSHIP } from '@canopy/core-runtime/storage';
import {
  ANNOTATION_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  appendFileAnnotationsForIpc,
  dismissFileAnnotationForIpc,
  getFileAnnotationsForIpc,
  saveFileAnnotationsForIpc,
} from '../../ipc/file-annotations';
import { getDataDir, getFileAnnotationsStateFilePath } from '../../lib/paths';
import { resolveWorktreeCwd } from '../../lib/resolve-worktree';
import {
  createCoreAnnotationAdapter,
  getDesktopAnnotationOperations,
} from '../core-annotation-adapter';
import * as daemonAccess from '../electron-daemon-access';

const SCOPE = { projectId: 'app-advisor', worktreeId: 'entry-1' };
const AT = '2026-12-26T00:00:00.000Z';
const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'desktop',
  interfaceKind: 'desktop',
  grants: [],
};

type Dispatcher = Parameters<typeof saveFileAnnotationsForIpc>[0];

const threadOn = (filePath: string, id = 'thread-1'): object => ({
  id,
  status: 'open',
  createdAt: AT,
  anchorState: 'matched',
  anchor: { source: 'code', quote: 'const a = 1;', lineStart: 3, filePath },
  comments: [{ id: `${id}-c`, author: 'user', body: 'Why?', createdAt: AT }],
});

export function registerBotFileCommentsRouteSuite(): void {
  describe("CAN-9905: core-daemon alone keeps the comments on a Bot's own files", () => {
    const home = (): string =>
      resolveWorktreeCwd(SCOPE.projectId, SCOPE.worktreeId);
    const state = (): string =>
      getFileAnnotationsStateFilePath(SCOPE.projectId, SCOPE.worktreeId);
    const stored = async (): Promise<unknown> =>
      JSON.parse(await readFile(state(), 'utf8'));
    let published: unknown[];
    let asked: { name: string; params: object }[];
    let connected: boolean;
    let dispatcher: Dispatcher;

    beforeEach(async () => {
      published = [];
      asked = [];
      connected = true;
      await rm(dirname(state()), { recursive: true, force: true });
      await mkdir(home(), { recursive: true });
      const host = createDaemonAnnotationReadHost({
        dataRoot: getDataDir(),
        platform: 'linux',
        resolveScope: () => Promise.reject(new Error('unused')),
        writeOwnership: STORAGE_OWNERSHIP,
        bots: {
          home: () => Promise.resolve(home()),
          olderAppWrites: () => Promise.resolve(false),
        },
      });
      const reads = createCoreAnnotationReadModule(host);
      const writes = createCoreAnnotationWriteModule(host);
      const daemon = createCanopyDispatcher({
        profile: 'core+worker',
        definitions: {
          ...reads.definitions,
          instructions: writes.definitions.instructions,
        },
        handlers: {
          ...reads.handlers,
          instructions: writes.handlers.instructions,
        },
      });
      const caller = {
        ...CALLER,
        grants: Object.values(ANNOTATION_GRANTS),
        dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
      };
      const overWire = async (
        name: string,
        params: object,
        send: () => Promise<unknown>,
      ): Promise<unknown> => {
        asked.push({ name, params });
        try {
          return await send();
        } catch (error) {
          throw error instanceof CanopyOperationError
            ? new CanopyClientError(error.payload)
            : error;
        }
      };
      const client = {
        signal: new AbortController().signal,
        query: (name: string, params: object): Promise<unknown> =>
          overWire(name, params, () => daemon.query(name, params, { caller })),
        instruction: (name: string, params: object): Promise<unknown> =>
          overWire(name, params, () =>
            daemon.instruction(name, params, { caller }),
          ),
      };
      jest
        .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
        .mockImplementation(() =>
          connected
            ? Promise.resolve({
                authorityId: 'daemon',
                canonicalDataRoot: getDataDir(),
              } as never)
            : Promise.reject(new Error('No background service.')),
        );
      jest
        .spyOn(daemonAccess, 'getElectronDaemonConnections')
        .mockReturnValue({ get: () => Promise.resolve({ client }) } as never);
      const adapter = createCoreAnnotationAdapter({
        publish: (scope, document) => {
          published.push({ scope, revision: document.revision });
          return Promise.resolve();
        },
      });
      const run =
        (handlers: object) =>
        (
          name: string,
          params: object,
          options: { caller: CanopyCallerDescriptor },
        ): Promise<unknown> => {
          const handler = Reflect.get(handlers, name) as (
            params: object,
            context: Pick<CanopyHandlerContext, 'caller'>,
          ) => Promise<unknown>;
          return handler(params, options);
        };
      dispatcher = {
        query: run(adapter.queries),
        instruction: run(adapter.instructions),
      } as never;
    });

    afterEach(() => jest.restoreAllMocks());

    const save = (
      filePath: string,
      threads: readonly object[] = [threadOn(filePath)],
    ): ReturnType<typeof saveFileAnnotationsForIpc> =>
      saveFileAnnotationsForIpc(dispatcher, CALLER, {
        ...SCOPE,
        document: { filePath, annotations: [], commentThreads: threads },
        baseCommentThreadIds: [],
      } as never);
    const read = (
      filePath: string,
    ): ReturnType<typeof getFileAnnotationsForIpc> =>
      getFileAnnotationsForIpc(dispatcher, CALLER, { ...SCOPE, filePath });

    it('saves, reads and dismisses through core-daemon, and shows each change in the windows', async () => {
      const file = join(home(), 'notes.md');
      await expect(save(file)).resolves.toMatchObject({
        filePath: file,
        revision: 1,
        commentThreads: [{ id: 'thread-1', anchor: { filePath: file } }],
      });
      const note = {
        id: 'note-1',
        filePath: file,
        repoId: SCOPE.projectId,
        side: 'new',
        lineStart: 1,
        lineEnd: 2,
        kind: 'context',
        title: 'Look',
        body: 'Here',
      };
      await appendFileAnnotationsForIpc(dispatcher, CALLER, {
        ...SCOPE,
        filePath: file,
        annotations: [note],
        commentThreads: [],
      } as never);
      await expect(read(file)).resolves.toMatchObject({
        revision: 2,
        annotations: [{ id: 'note-1', filePath: file }],
      });
      await expect(
        dismissFileAnnotationForIpc(dispatcher, CALLER, {
          ...SCOPE,
          filePath: file,
          annotationId: 'note-1',
        }),
      ).resolves.toMatchObject({ revision: 3, annotations: [] });
      expect(published).toEqual(
        [1, 2, 3].map((revision) => ({ scope: SCOPE, revision })),
      );
      expect(asked.map(({ name }) => name)).toEqual([
        'core.annotation.document.save',
        'core.annotation.document.append',
        'core.annotation.document.get',
        'core.annotation.document.dismiss',
      ]);
      expect(await stored()).toMatchObject({
        version: 2,
        files: [{ filePath: file, revision: 3 }],
      });
    });

    it("keeps comments on a file outside the Bot's folder, and tells no other caller where it is", async () => {
      const file = join(getDataDir(), 'elsewhere', 'report.md');
      await expect(save(file)).resolves.toMatchObject({
        filePath: file,
        commentThreads: [{ anchor: { filePath: file } }],
      });
      await expect(read(file)).resolves.toMatchObject({
        filePath: file,
        revision: 1,
      });
      const listed: unknown = await dispatcher.query(
        'core.annotation.thread.list',
        { scope: SCOPE },
        { caller: { ...CALLER, grants: [ANNOTATION_GRANTS.read] } },
      );
      expect(listed).toMatchObject({ threads: [{ file: { kind: 'host' } }] });
      expect(JSON.stringify(listed)).not.toContain('report.md');
      expect(listed).not.toHaveProperty('hostFiles');
    });

    it('writes and reads nothing itself while core-daemon is away', async () => {
      const file = join(home(), 'notes.md');
      await mkdir(dirname(state()), { recursive: true });
      const before = JSON.stringify({ version: 1, files: [] });
      await writeFile(state(), before);
      connected = false;
      await expect(save(file)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      await expect(read(file)).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      const own = getDesktopAnnotationOperations();
      await expect(
        own.dismissAnnotation({
          scope: SCOPE,
          file: { kind: 'root', rootId: SCOPE.projectId, path: 'notes.md' },
          annotationId: 'note-1',
        }),
      ).rejects.toThrow();
      expect(await readFile(state(), 'utf8')).toBe(before);
      expect(asked).toEqual([]);
      expect(published).toEqual([]);
    });

    it("passes on core-daemon's refusal, and needs the right to write", async () => {
      await mkdir(dirname(state()), { recursive: true });
      await writeFile(state(), 'not json');
      const file = join(home(), 'notes.md');
      await expect(save(file)).rejects.toMatchObject({
        payload: { code: 'core.annotation.damagedState' },
      });
      const reply = {
        scope: SCOPE,
        threadId: 'thread-1',
        body: 'Done',
        resolve: false,
      };
      asked = [];
      await expect(
        dispatcher.instruction('core.annotation.thread.reply', reply, {
          caller: { ...CALLER, grants: [ANNOTATION_GRANTS.read] },
        }),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      expect(asked).toEqual([]);
    });
  });
}
