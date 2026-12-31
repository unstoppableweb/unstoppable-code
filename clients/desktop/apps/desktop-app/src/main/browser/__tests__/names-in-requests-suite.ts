import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApprovalCheck } from '@canopy/desktop-shared/types';
import { setChatSecretStoreForTests } from '../../agent-secrets/chat-secret-store';
import { dispatchAdvisorMemoryAction } from '../../app-advisor/advisor-memory-actions';
import { dispatchAdvisorRecordsAction } from '../../app-advisor/advisor-records-actions';
import { registerApprovalSession } from '../../approvals/approval-session-registry';
import type { ApprovalCheckDisplay } from '../../approvals/approval-service';
import {
  DAEMON_TURN_REQUEST_UNHIDDEN,
  runForDaemonTurn,
} from '../../approvals/daemon-turn-requests';
import { secretStoreIn } from '../../approvals/__tests__/daemon-turn-requests-suite';
import type { BotUploadApprovalInput } from '../bot-upload-approval';
import type { BrowserService } from '../browser-service';
import { BrowserTaskFiles } from '../files/task-files';

const JWT_HEADER = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
const KEY = `key-${'0123456789'.repeat(40)}`;
const HIDDEN = '[secret:KEY]';

type SavedPdf = Awaited<ReturnType<BrowserService['savePdf']>>;

export function registerNamesInRequestsSuite(): void {
  describe('CAN-9905: names that were cut without a mark, in what the app asks for a turn in core-daemon', () => {
    let dir: string;
    let root: string;
    let chat: { projectId: string; worktreeId: string; chatId: string };
    let asked: { check: ApprovalCheck; display: ApprovalCheckDisplay }[];
    let decision: 'allow' | 'deny';
    let closeSession: () => void;

    beforeEach(async () => {
      dir = await realpath(await mkdtemp(join(tmpdir(), 'names-asked-')));
      root = join(dir, 'root');
      await mkdir(root);
      chat = {
        projectId: 'names-project',
        worktreeId: `task-${randomUUID().slice(0, 8)}`,
        chatId: 'chat-1',
      };
      const store = secretStoreIn(dir);
      await store.put(chat, {
        KEY,
        TOKEN: `${JWT_HEADER}.${randomBytes(90).toString('hex')}`,
        WORD: 'main-street-password-99',
      });
      setChatSecretStoreForTests(store);
      asked = [];
      decision = 'deny';
      closeSession = registerApprovalSession(
        chat.projectId,
        chat.worktreeId,
        chat.chatId,
        {
          check: (check, display) => {
            asked.push({ check, display });
            return Promise.resolve({ decision });
          },
          evaluate: () => Promise.resolve('prompt'),
          reevaluatePendingApprovals: () => Promise.resolve(),
        },
      );
    });
    afterEach(async () => {
      closeSession();
      setChatSecretStoreForTests(null);
      await rm(dir, { recursive: true, force: true });
    });

    const inTurn = async <T>(call: () => Promise<T>): Promise<T> =>
      (await runForDaemonTurn(chat, call)).result;

    describe('in the question an action asks', () => {
      const questionFor = async (
        change: 'watcher' | 'archive' | 'archives' | 'project',
        name: string,
      ): Promise<{ question: string; acted: unknown[] }> => {
        const questions: string[] = [];
        const acted: unknown[] = [];
        const entry = (archiveId: string): object => ({
          archiveId,
          name,
          locked: true,
          revision: 1,
          archivedAt: '2026-12-01T00:00:00.000Z',
        });
        const host = {
          chatId: chat.chatId,
          callKey: 'call-1',
          now: () => 0,
          confirm: (question: string) => {
            questions.push(question);
            return Promise.resolve('confirmed');
          },
          listWatchers: () =>
            Promise.resolve([
              { id: 'w-1', label: name, destination: { chatId: 'other' } },
            ]),
          deleteWatcher: (id: string) => {
            acted.push(id);
            return Promise.resolve(true);
          },
          listArchive: () =>
            Promise.resolve({
              containers: ['a-1', 'a-2'].map(entry),
            }),
          setArchiveLocked: (_workspace: string, archiveId: string) => {
            acted.push(archiveId);
            return Promise.resolve({ ...entry(archiveId), locked: false });
          },
          projectName: () => Promise.resolve(name),
          listSnapshots: () =>
            Promise.resolve({ revision: 'r-1', snapshots: [] }),
          rebuild: (target: unknown) => {
            acted.push(target);
            return Promise.resolve({ consolidation: {} });
          },
        } as never;
        const archived = {
          type: 'archived.set_locked',
          locked: false,
        } as const;
        await inTurn<unknown>(() => {
          switch (change) {
            case 'watcher':
              return dispatchAdvisorRecordsAction(
                { type: 'watcher.delete', id: 'w-1' } as never,
                host,
              );
            case 'archive':
              return dispatchAdvisorRecordsAction(
                {
                  ...archived,
                  workspaceId: chat.projectId,
                  containerId: 'a-1',
                },
                host,
              );
            case 'archives':
              return dispatchAdvisorRecordsAction(
                {
                  ...archived,
                  workspaceId: chat.projectId,
                  containerIds: ['a-1', 'a-2'],
                },
                host,
              );
            case 'project':
              return dispatchAdvisorMemoryAction(
                {
                  type: 'memory.rebuild',
                  scope: 'project',
                  workspaceId: chat.projectId,
                } as never,
                host,
              );
          }
        });
        return { question: questions[0] ?? '', acted };
      };

      it.each([
        ['watcher', `${'w'.repeat(152)}${KEY}`.slice(0, 160), 'w'.repeat(152)],
        ['archive', `Use ${KEY}`.slice(0, 40) + '...', 'Use '],
        ['archives', `Use ${KEY}`.slice(0, 120), 'Use '],
        ['project', `${'p'.repeat(110)}${KEY}`.slice(0, 120), 'p'.repeat(110)],
      ] as const)(
        'shows no part of a secret where the name of a %s was cut, and still acts on it',
        async (change, name, before) => {
          const { question, acted } = await questionFor(change, name);
          expect(question).toContain(`"${before}${HIDDEN}`);
          expect(question).not.toContain('key-');
          expect(acted.length).toBeGreaterThan(0);
        },
      );

      it.each([
        'main',
        'Compare main...feature',
        `Read a ${JWT_HEADER} token`,
        `Read a ${JWT_HEADER} token ${'and check its claims '.repeat(5)}`,
      ])('shows an ordinary name as it is: %s', async (name) => {
        for (const change of ['watcher', 'archives', 'project'] as const)
          expect((await questionFor(change, name)).question).toContain(
            `"${name}"`,
          );
      });
    });

    describe('in a request about a downloaded file', () => {
      const files = (): BrowserTaskFiles =>
        new BrowserTaskFiles({ emit: () => undefined });
      const download = async (
        taskFiles: BrowserTaskFiles,
        suggestedName: string,
      ): Promise<{ id: string; fileName: string }> => {
        const id = randomUUID();
        const admitted = taskFiles.admitDownload({
          scope: chat,
          runtime: {
            browserId: 'browser-1',
            runtimeGeneration: 0,
            taskIncarnationId: 'task',
          },
          downloadId: id,
          suggestedName,
          url: 'https://site.test/file',
          totalBytes: null,
          source: 'agent',
        });
        if (!admitted.ok) throw new Error(admitted.reason);
        await writeFile(admitted.stagingPath, 'content');
        await taskFiles.completeDownload(id);
        return { id, fileName: admitted.record.fileName };
      };
      const serviceOver = async (
        taskFiles: BrowserTaskFiles,
        more: object = {},
      ): Promise<BrowserService> => {
        const { BrowserService: Real } = await import('../browser-service');
        return Object.setPrototypeOf(
          {
            taskFiles,
            printing: new Map(),
            options: { resolveWorkspaceRoot: () => root },
            transferScope: () => ({
              projectId: chat.projectId,
              worktreeId: chat.worktreeId,
            }),
            ...more,
          },
          Real.prototype,
        ) as BrowserService;
      };
      const save = async (
        taskFiles: BrowserTaskFiles,
        downloadId: string,
      ): Promise<string> => {
        const service = await serviceOver(taskFiles);
        await inTurn(() =>
          service.saveDownload({
            browserId: 'browser-1',
            downloadId,
            path: 'saved.txt',
            approvalChat: chat,
          }),
        );
        return asked[asked.length - 1]?.display.title ?? '';
      };

      it.each([
        ['before its extension', `${'r'.repeat(150)}-${KEY}.txt`],
        ['in its extension', `r.${KEY}`],
        ['in a part that no file name can hold', `notes/a:${KEY}.txt`],
      ])(
        'shows no part of a secret where the name was cut %s, and saves the file under its own name',
        async (_place, suggested) => {
          const taskFiles = files();
          const { id, fileName } = await download(taskFiles, suggested);
          decision = 'allow';
          const copied = jest.spyOn(taskFiles, 'startCopy').mockReturnValue({
            ok: false,
            error: { code: 'copy_failed', message: 'Not copied here.' },
          });
          const title = await save(taskFiles, id);
          expect(title).toContain(HIDDEN);
          expect(title).not.toContain('key-0');
          expect(title).toMatch(/ to saved\.txt\?$/);
          expect(copied.mock.calls).toMatchObject([
            [
              { projectId: chat.projectId, worktreeId: chat.worktreeId },
              { downloadId: id, destinationName: 'saved.txt' },
            ],
          ]);
          expect(fileName).toContain('key-0');
          expect(taskFiles.get(chat, id)).toMatchObject({ fileName });
        },
      );

      it('still does after a restart, when only the cut name is left, also in a numbered copy', async () => {
        const taskFiles = files();
        const name = `${'r'.repeat(150)}-${KEY}.txt`;
        await download(taskFiles, name);
        const { id, fileName } = await download(taskFiles, name);
        expect(fileName).toContain(' (1).txt');
        await taskFiles.drain();
        const restarted = files();
        await restarted.bind(chat);
        expect(restarted.get(chat, id)).toMatchObject({ fileName });
        expect(restarted.fullDownloadName(chat, id)).toBeUndefined();
        const title = await save(restarted, id);
        expect(title).toBe(
          `Save ${'r'.repeat(150)}-${HIDDEN} (1).txt to saved.txt?`,
        );
      });

      it.each(['report.txt', `${JWT_HEADER}.txt`, 'main.txt'])(
        'shows an ordinary name as it is, also after a restart: %s',
        async (name) => {
          const taskFiles = files();
          const { id } = await download(taskFiles, name);
          await taskFiles.drain();
          const restarted = files();
          await restarted.bind(chat);
          for (const each of [taskFiles, restarted])
            await expect(save(each, id)).resolves.toBe(
              `Save ${name} to saved.txt?`,
            );
        },
      );

      it('shows no part of a secret where the title of a PDF was cut', async () => {
        const taskFiles = files();
        const service = await serviceOver(taskFiles, {
          requireSession: () => ({
            snapshot: { url: 'https://site.test/' },
            view: {
              webContents: {
                getTitle: (): string => '',
                printToPDF: (): Promise<Buffer> =>
                  Promise.resolve(Buffer.from('pdf')),
              },
            },
          }),
        });
        const saved: SavedPdf = await service.savePdf({
          browserId: 'browser-1',
          fileName: `Bill for ${KEY}`,
        });
        if (!saved.transfer) throw new Error(saved.error?.message);
        expect(saved.transfer).toMatchObject({
          fileName: `${`Bill for ${KEY}`.slice(0, 50)}.pdf`,
        });
        const title = await save(taskFiles, saved.transfer.id);
        expect(title).toContain(`Save Bill for ${HIDDEN}`);
        expect(title).not.toContain('key-0');
      });

      it('shows no part of a secret in an upload of it, for a Bot or in a project chat, and says why it cannot ask', async () => {
        const taskFiles = files();
        const { id, fileName } = await download(
          taskFiles,
          `${'r'.repeat(150)}-${KEY}.txt`,
        );
        const uploads: BotUploadApprovalInput[] = [];
        let byBot = true;
        const service = await serviceOver(taskFiles, {
          options: {
            approveBotUpload: (input: BotUploadApprovalInput) => {
              uploads.push(input);
              return Promise.resolve(
                byBot ? { decision: 'deny', message: 'No.' } : null,
              );
            },
          },
        });
        const finish: unknown = Reflect.get(service, 'finishUpload');
        if (typeof finish !== 'function') throw new Error('No finishUpload.');
        const upload = (): Promise<unknown> =>
          inTurn(async () => {
            const source = taskFiles.downloadUploadSource(
              chat,
              'browser-1',
              id,
            );
            if (!source.ok) throw new Error(source.error.message);
            const origin = 'https://site.test';
            const started = taskFiles.startUpload(chat, {
              browserId: 'browser-1',
              frameOrigin: origin,
              topOrigin: origin,
              sources: [source.source],
            });
            if (!started.ok) throw new Error(started.error.message);
            return (await Reflect.apply(finish, service, [
              {},
              chat,
              started.transfer.id,
              { frameOrigin: origin, topOrigin: origin },
              chat,
              [source.source],
            ])) as unknown;
          });
        await upload();
        const shown = `${'r'.repeat(150)}-${HIDDEN}.txt`;
        expect(uploads[0]?.files).toEqual([
          {
            name: shown,
            displayPath: `${shown} (downloaded)`,
            sizeBytes: 7,
            sha256: createHash('sha256').update('content').digest('hex'),
          },
        ]);
        expect(uploads[0]?.check.files[0]?.displayPath).toBe(
          `${fileName} (downloaded)`,
        );
        byBot = false;
        await upload();
        expect(asked).toMatchObject([
          {
            check: { files: [{ displayPath: `${fileName} (downloaded)` }] },
            display: {
              title: `Upload ${shown} to site.test?`,
              details: { files: [{ displayPath: `${shown} (downloaded)` }] },
            },
          },
        ]);
        await writeFile(join(dir, 'chat-secrets.json'), '{"version":2}');
        setChatSecretStoreForTests(secretStoreIn(dir));
        await expect(upload()).resolves.toMatchObject({
          upload: {
            status: 'denied',
            error: { message: DAEMON_TURN_REQUEST_UNHIDDEN },
          },
        });
        expect(uploads).toHaveLength(2);
      });
    });
  });
}
