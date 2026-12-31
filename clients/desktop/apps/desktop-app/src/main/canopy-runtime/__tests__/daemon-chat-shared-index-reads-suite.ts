import { open, readdir, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { FRAME_DIGEST_OFFSET } from '@canopy/core-runtime/node/chat/storage/chat-delta-journal/format';
import { readCommittedChatIndexMetadata } from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  legacyPaths,
  readCommittedChatStatus,
  readCommittedChatTurns,
} from '../../lib/committed-chat-scope';
import {
  createSharedChatIndexReads,
  type SharedChatIndexReads,
} from '../../lib/shared-chat-index-reads';
import {
  onDaemonChatProjectChanged,
  onDaemonChatTurnEnded,
} from '../../services/daemon-chat-turn-ends';
import {
  CHAT,
  QUIET_MS,
  SCOPE,
  eventually,
  patch,
  pause,
  runtime,
  tab,
  withDaemonChats,
  type HarnessOptions,
} from './daemon-chat-after-commit-suite';
import { attempt, recordAttempt } from './daemon-chat-turn-ended-suite';

const LONG_HOLD_MS = 60_000;

interface CountedReads {
  readonly shared: SharedChatIndexReads;
  readonly count: () => number;
}

function countedReads(
  holdMs: number,
  afterRead: () => Promise<void> = () => Promise.resolve(),
): CountedReads {
  let reads = 0;
  return {
    count: () => reads,
    shared: createSharedChatIndexReads({
      holdMs,
      readIndexes: async (scope) => {
        reads += 1;
        const indexes = await readCommittedChatIndexMetadata(
          legacyPaths(scope),
        );
        await afterRead();
        return indexes;
      },
    }),
  };
}

interface Followers extends CountedReads {
  readonly options: HarnessOptions;
  readonly seen: { marks: number; turnEnds: number };
}

function countedFollowers(holdMs: number): Followers {
  const counted = countedReads(holdMs);
  const seen = { marks: 0, turnEnds: 0 };
  return {
    ...counted,
    seen,
    options: {
      steps: {
        readScope: async (scope) => {
          const state = await readCommittedChatStatus(
            scope,
            counted.shared.read,
          );
          if (scope.projectId === SCOPE.projectId)
            seen.marks = state?.revision ?? 0;
          return state;
        },
      },
      turnEnds: {
        readScope: async (scope) => {
          const state = await readCommittedChatTurns(
            scope,
            counted.shared.read,
          );
          if (scope.projectId === SCOPE.projectId)
            seen.turnEnds = state?.revision ?? 0;
          return state;
        },
        isUnchanged: counted.shared.isUnchanged,
        endReadDelaysMs: Array.from({ length: 500 }, () => 10),
      },
    },
  };
}

const committedRevision = async (): Promise<number> =>
  (await readCommittedChatStatus(SCOPE))?.revision ?? 0;

export function registerDaemonChatSharedIndexReadsSuite(): void {
  describe('the services that follow chat commits share their index reads (CAN-11206)', () => {
    it('reads the indexes once for both services after a change, and not again while they stay the same', async () => {
      const { count, seen, options } = countedFollowers(LONG_HOLD_MS);
      const stop = onDaemonChatProjectChanged(SCOPE.projectId, () => undefined);
      try {
        await withDaemonChats(async ({ commit, openPush, losePush }) => {
          const bothSeeLatest = async (): Promise<void> => {
            const latest = await committedRevision();
            await eventually(() =>
              expect(seen).toEqual({ marks: latest, turnEnds: latest }),
            );
            await pause(QUIET_MS);
          };
          await openPush();
          await bothSeeLatest();
          const opened = count();
          await commit(runtime('streaming', 'm-1'));
          await bothSeeLatest();
          expect(count() - opened).toBe(1);
          losePush();
          await openPush();
          await bothSeeLatest();
          expect(count() - opened).toBe(1);
          await Promise.all([
            commit(runtime('completed')),
            commit(patch({ unread: true })),
          ]);
          await bothSeeLatest();
          expect(count() - opened).toBeGreaterThanOrEqual(2);
          expect(count() - opened).toBeLessThanOrEqual(3);
        }, options);
      } finally {
        stop();
      }
    });

    it('gives a caller that joins during a read the change made meanwhile', async () => {
      let letGo = (): void => undefined;
      let taken = (): void => undefined;
      const firstTaken = new Promise<void>((resolve) => (taken = resolve));
      const firstHeld = new Promise<void>((resolve) => (letGo = resolve));
      const { shared, count } = countedReads(LONG_HOLD_MS, () => {
        taken();
        return firstHeld;
      });
      const titleRead = async (): Promise<string | null | undefined> =>
        (await readCommittedChatStatus(SCOPE, shared.read))?.tabsFile.tabs[0]
          ?.customTitle;
      await withDaemonChats(async ({ commit }) => {
        await commit(patch({ customTitle: 'First' }));
        const early = titleRead();
        await firstTaken;
        await commit(patch({ customTitle: 'Later' }));
        const late = [titleRead(), titleRead()];
        letGo();
        await expect(early).resolves.toBe('First');
        await expect(Promise.all(late)).resolves.toEqual(['Later', 'Later']);
        expect(count()).toBe(2);
        await expect(titleRead()).resolves.toBe('Later');
        expect(count()).toBe(2);
      });
    });

    it('sees a rewrite that keeps the size and the times of every file', async () => {
      await withDaemonChats(async ({ commit, dataRoot }) => {
        await commit(patch({ customTitle: 'First' }));
        const { shared } = countedReads(LONG_HOLD_MS);
        const identity = (await shared.read(SCOPE))?.identity;
        if (!identity) throw new Error('The read did not name its content');
        await expect(shared.isUnchanged(SCOPE, identity)).resolves.toBe(true);
        const journals = (await readdir(dataRoot, { recursive: true })).filter(
          (path) => path.endsWith(identity.journalFile),
        );
        expect(journals).toHaveLength(1);
        const path = join(dataRoot, String(journals[0]));
        const before = await stat(path);
        const flipDigest = async (): Promise<void> => {
          const file = await open(path, 'r+');
          try {
            const at = identity.lastFrameOffset + FRAME_DIGEST_OFFSET;
            const byte = Buffer.alloc(1);
            await file.read(byte, 0, 1, at);
            byte.writeUInt8(byte.readUInt8(0) ^ 0xff, 0);
            await file.write(byte, 0, 1, at);
          } finally {
            await file.close();
          }
          await utimes(path, before.atime, before.mtime);
        };
        await flipDigest();
        try {
          expect((await stat(path)).size).toBe(before.size);
          await expect(shared.isUnchanged(SCOPE, identity)).resolves.toBe(
            false,
          );
        } finally {
          await flipDigest();
        }
      });
    });

    it('keeps the indexes of only the two chat scopes read last', async () => {
      await withDaemonChats(async ({ commit }) => {
        await commit(patch({ customTitle: 'First' }));
        const indexes = await readCommittedChatIndexMetadata(
          legacyPaths(SCOPE),
        );
        const taken: string[] = [];
        const shared = createSharedChatIndexReads({
          holdMs: LONG_HOLD_MS,
          isUnchanged: () => Promise.resolve(true),
          readIndexes: ({ worktreeId }) => {
            taken.push(worktreeId);
            return Promise.resolve(indexes);
          },
        });
        const read = async (...worktreeIds: string[]): Promise<void> => {
          for (const worktreeId of worktreeIds)
            await shared.read({ projectId: SCOPE.projectId, worktreeId });
        };
        await read('one', 'two', 'three');
        expect(taken).toEqual(['one', 'two', 'three']);
        await read('three', 'two');
        expect(taken).toHaveLength(3);
        await read('one');
        expect(taken.slice(3)).toEqual(['one']);
        await read('two');
        expect(taken).toHaveLength(4);
        await read('three');
        expect(taken.slice(4)).toEqual(['three']);
      });
    });

    it('lets go of the old indexes before it reads changed ones', async () => {
      await withDaemonChats(async ({ commit }) => {
        await commit(patch({ customTitle: 'First' }));
        const indexes = await readCommittedChatIndexMetadata(
          legacyPaths(SCOPE),
        );
        let unchanged = true;
        let reads = 0;
        const shared = createSharedChatIndexReads({
          holdMs: LONG_HOLD_MS,
          isUnchanged: () => Promise.resolve(unchanged),
          readIndexes: () => {
            reads += 1;
            return reads === 2
              ? Promise.reject(new Error('The changed indexes are unreadable'))
              : Promise.resolve(indexes);
          },
        });
        await shared.read(SCOPE);
        await shared.read(SCOPE);
        expect(reads).toBe(1);
        unchanged = false;
        await expect(shared.read(SCOPE)).rejects.toThrow('unreadable');
        unchanged = true;
        await shared.read(SCOPE);
        expect(reads).toBe(3);
      });
    });

    it('waits for the end of a turn without reading unchanged indexes, and still tells of that end', async () => {
      const at = { projectId: APP_ADVISOR_PROJECT_ID, worktreeId: 'entry-1' };
      const { count, options } = countedFollowers(1);
      const ends: string[] = [];
      const stop = onDaemonChatTurnEnded(({ state: { lastEnded } }) =>
        ends.push(`${lastEnded?.userMessageId}:${lastEnded?.outcome}`),
      );
      try {
        await withDaemonChats(
          async ({ commitTo, openPush, losePush, repository }) => {
            await commitTo(at, tab(CHAT));
            await openPush();
            await recordAttempt(repository, attempt('m-1', 1, 'accepted'), at);
            await commitTo(at, runtime('streaming', 'm-1'));
            await commitTo(at, runtime('completed'));
            await pause(QUIET_MS);
            const waiting = count();
            await pause(QUIET_MS);
            expect(count()).toBe(waiting);
            expect(ends).toEqual([]);
            losePush();
            await recordAttempt(
              repository,
              attempt('m-1', 1, 'ended', 'completed'),
              at,
            );
            await eventually(() => expect(ends).toEqual(['m-1:completed']));
          },
          {
            ...options,
            scopes: [{ workspaceId: at.projectId, worktreeId: at.worktreeId }],
          },
        );
      } finally {
        stop();
      }
    });
  });
}
