import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { createFileLookups } from '@canopy/core-runtime/node';
import type { ChatStateChangedEvent } from '@canopy/desktop-shared/types';

import * as filesService from '../../services/files-service';
import { absolutePathsForFileRefs } from '../core-chat-command-adapter';
import {
  withPushedFilePaths,
  type DataRootSpellings,
} from '../daemon-chat-pushed-file-paths';
import { createChatEventsRoute } from '../daemon-chat-events-route';
import type { daemonChatSnapshot } from '../daemon-chat-view';
import { windowSpelledPath } from '../data-root-spelling';
import { registerSharedDaemonChatEventsSuite } from './shared-daemon-chat-events-suite';

const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };
const CANONICAL = join(sep, 'private', 'var', 'canopy');
const DISPLAY = join(sep, 'var', 'canopy');

async function pushed(
  filePath: string,
  dataRoots: () => Promise<DataRootSpellings>,
): Promise<ChatStateChangedEvent[]> {
  const events: ChatStateChangedEvent[] = [];
  const close = await createChatEventsRoute({
    route: () => 'daemon',
    platform: () => 'linux',
    queueRefresh: { read: () => Promise.resolve(null), send: jest.fn() },
    retryBanner: jest.fn(),
    dataRoots,
    commits: {
      opened: () => undefined,
      lost: () => undefined,
      commit: (event) => void events.push(event),
    },
    daemon: {
      open: (_params, { onFrame }, attempt) => {
        attempt.markReached();
        (
          [
            {
              type: 'tab.metadata_patched',
              tabId: 'tab-1',
              patch: { filePath },
            },
            { type: 'tab.removed', tabId: 'tab-2' },
          ] as const
        ).forEach((change, index) =>
          onFrame({
            kind: 'item',
            cursor: { daemonEpoch: 'epoch', sequence: index + 1 },
            item: {
              schemaVersion: 1,
              eventId: `event-${String(index)}`,
              occurredAt: '2026-12-25T00:00:00.000Z',
              ...SCOPE,
              baseRevision: index + 1,
              revision: index + 2,
              changes: [change],
            },
          }),
        );
        return Promise.resolve({ close: () => undefined });
      },
    },
  }).open(
    { scope: 'all' },
    {
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main-chat-push',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.chat.read'],
      },
      requestId: 'push',
      metadata: {},
      signal: new AbortController().signal,
    },
    {
      emit: () => null,
      emitAt: (cursor) => cursor,
      end: () => undefined,
      endAt: () => undefined,
    },
    () => undefined,
  );
  for (let turn = 0; turn < 50 && events.length < 2; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
  close();
  return events;
}

export function registerWindowFilePathSuite(): void {
  registerSharedDaemonChatEventsSuite();
  describe('the path a window shows a file tab at (CAN-9912)', () => {
    it.each([
      [
        'a file in the data root',
        join(CANONICAL, 'a.ts'),
        join(DISPLAY, 'a.ts'),
      ],
      ['the data root itself', CANONICAL, DISPLAY],
      ['a folder that only starts alike', `${CANONICAL}-2`, `${CANONICAL}-2`],
      [
        'a file elsewhere',
        join(sep, 'repo', 'a.ts'),
        join(sep, 'repo', 'a.ts'),
      ],
    ])('spells %s as the window does', (_name, stored, shown) => {
      expect(windowSpelledPath(stored, CANONICAL, DISPLAY)).toBe(shown);
    });

    it("sends a changed file tab under the window's data root, in order", async () => {
      const events = await pushed(join(CANONICAL, 'repo', 'a.ts'), () =>
        Promise.resolve({ canonical: CANONICAL, display: DISPLAY }),
      );
      expect(events.map(({ changes }) => changes)).toEqual([
        [
          {
            type: 'tab.metadata_patched',
            tabId: 'tab-1',
            patch: { filePath: join(DISPLAY, 'repo', 'a.ts') },
          },
        ],
        [{ type: 'tab.removed', tabId: 'tab-2' }],
      ]);
    });

    it('sends the stored path when the data root cannot be read', async () => {
      const stored = join(CANONICAL, 'repo', 'a.ts');
      const events = await pushed(stored, () =>
        Promise.reject(new Error('No daemon.')),
      );
      expect(events).toHaveLength(2);
      expect(events[0]?.changes).toEqual([
        {
          type: 'tab.metadata_patched',
          tabId: 'tab-1',
          patch: { filePath: stored },
        },
      ]);
    });

    it('stops waiting for a data root that never answers', async () => {
      const event: ChatStateChangedEvent = {
        schemaVersion: 1,
        eventId: 'event-1',
        occurredAt: '2026-12-25T00:00:00.000Z',
        ...SCOPE,
        baseRevision: 1,
        revision: 2,
        changes: [
          {
            type: 'tab.metadata_patched',
            tabId: 'tab-1',
            patch: { filePath: join(CANONICAL, 'a.ts') },
          },
        ],
      };
      await expect(
        withPushedFilePaths(event, () => new Promise(() => undefined), 10),
      ).resolves.toBe(event);
    });

    it('spells the files of a loaded chat the way the window does', async () => {
      const canonical = await realpath(
        await mkdtemp(join(tmpdir(), 'canopy-file-load-')),
      );
      await writeFile(join(canonical, 'a.ts'), '');
      const roots = jest
        .spyOn(filesService, 'listFileTreeRoots')
        .mockResolvedValue({
          roots: [
            {
              repoId: 'repo-1',
              repoName: 'repo',
              absolutePath: canonical,
              rootKind: 'git-repo',
            },
          ],
        });
      const snapshot: Parameters<typeof daemonChatSnapshot>[0] = {
        workspaceId: SCOPE.projectId,
        worktreeId: SCOPE.worktreeId,
        revision: 1,
        tabs: {
          activeTabId: 'file-1',
          items: [
            {
              chatId: 'file-1',
              kind: 'file',
              title: 'a.ts',
              createdAt: '2026-12-25T00:00:00.000Z',
              saved: {
                file: {
                  fileRef: { fileRootId: 'repo-1', relativePath: 'a.ts' },
                },
              },
            },
          ],
        },
        archives: [],
        runtimeByChatId: {},
        queue: [],
      } as never;
      const { createDesktopRuntime } = await import('../desktop-runtime');
      const unasked = (): Promise<never> =>
        Promise.reject(new Error('Not asked for'));
      const loaded = async (
        dataRoots: () => Promise<DataRootSpellings>,
      ): Promise<string | undefined> => {
        const runtime = createDesktopRuntime({
          chatStateReadRoute: {
            route: () => 'daemon',
            daemon: {
              snapshot: (_params, attempt) => {
                attempt.markReached();
                return Promise.resolve(snapshot);
              },
              list: unasked,
              transcriptPage: unasked,
              transcriptBlocksPage: unasked,
            },
            storedSettings: () =>
              Promise.resolve({
                status: 'read',
                stored: {},
                answered: [],
                unreadable: [],
                file: { filePath: join(canonical, 'a.ts') },
              }),
            dataRoots,
          },
        });
        const { legacyResult } = await runtime.queryChatStateForLegacyIpc(
          {
            scope: {
              workspaceId: SCOPE.projectId,
              worktreeId: SCOPE.worktreeId,
            },
          },
          {
            caller: {
              principalId: 'local-desktop-user',
              clientInstanceId: 'electron-web-contents:7',
              authorityId: 'local-desktop',
              interfaceKind: 'desktop',
              grants: ['core.chat.read', 'core.chat.write'],
            },
          },
          { tabsOnly: true },
        );
        return legacyResult.tabsFile.tabs[0]?.filePath;
      };
      try {
        await expect(
          loaded(() => Promise.resolve({ canonical, display: DISPLAY })),
        ).resolves.toBe(join(DISPLAY, 'a.ts'));
        await expect(
          loaded(() => Promise.reject(new Error('core-daemon is restarting'))),
        ).resolves.toBe(join(canonical, 'a.ts'));
      } finally {
        roots.mockRestore();
        await rm(canonical, { recursive: true, force: true });
      }
    });

    if (sep === '/')
      it('finds a file whose name has a backslash, and no path outside its root', async () => {
        const base = await realpath(
          await mkdtemp(join(tmpdir(), 'canopy-file-name-')),
        );
        const root = join(base, 'repo');
        await mkdir(root);
        await writeFile(join(root, 'back\\slash.ts'), '');
        const roots = jest
          .spyOn(filesService, 'listFileTreeRoots')
          .mockResolvedValue({
            roots: [
              {
                repoId: 'repo-1',
                repoName: 'repo',
                absolutePath: root,
                rootKind: 'git-repo',
              },
            ],
          });
        try {
          const ref = (
            relativePath: string,
          ): { fileRootId: string; relativePath: string } => ({
            fileRootId: 'repo-1',
            relativePath,
          });
          const paths = await absolutePathsForFileRefs(
            SCOPE,
            new Map([
              ['named', ref('back\\slash.ts')],
              ['outside', ref('../other.ts')],
            ]),
            createFileLookups(),
          );
          expect([...paths]).toEqual([['named', join(root, 'back\\slash.ts')]]);
        } finally {
          roots.mockRestore();
          await rm(base, { recursive: true, force: true });
        }
      });
  });
}
