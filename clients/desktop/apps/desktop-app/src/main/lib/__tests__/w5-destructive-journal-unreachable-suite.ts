import { standIn } from '@canopy/core-runtime/platform/testing';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { markCanopyAnswer } from '@canopy/core-client/outcome';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import { lifecycleJournalSlotName } from '@canopy/core-runtime/node/w5/destructive-journal';
import { createDestructiveJournalStore } from '@canopy/core-runtime/node/w5/destructive-journal-store';
import { WORKTREE_RECOVERY_JOURNAL_GRANTS } from '@canopy/protocol/canopy-core';
import {
  createDestructiveJournalReadSessions,
  DESTRUCTIVE_JOURNAL_ATTEMPT_TIMEOUT_MS,
  DESTRUCTIVE_JOURNAL_DRAIN_HOLD_MAX_MS,
  DESTRUCTIVE_JOURNAL_DRAIN_PROBE_DELAYS_MS,
  DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS,
  destructiveJournalTransport,
  DestructiveJournalUnavailableError,
  journalInspectionsDrainedForTests,
  queryJournalReadOnSessions,
  removeDestructiveJournalEntry,
  writeDestructiveJournalEntry,
} from '../../canopy-runtime/daemon-destructive-journal-client';
import { getDataDir, getW5DestructiveLifecycleDir } from '../paths';
import {
  destructiveStep,
  withDestructiveLifecycle,
  withExclusiveLifecycleJournalAccess,
} from '../w5-destructive-recovery';
import {
  inspectLifecycleJournal,
  lifecycleJournalLocationLabel as localLabel,
  portableLifecycleJournalLocationLabel as label,
  quarantineLifecycleJournalEntry,
} from '../w5-lifecycle-journal-review';
import { workspacePersistenceTestExports } from '../workspace-persistence';

const RECORD = JSON.stringify({
  version: 1,
  operationId: '0b6f1d2e-8c4a-4f3b-9e7d-5a2c1b0e9f84',
  operation: 'workspace-delete',
  workspaceId: 'a',
  directoryIdentity: null,
  state: 'active',
  steps: [],
  ownedPaths: [],
});

const failure = (
  kind: ConstructorParameters<typeof CanopyClientError>[0]['kind'],
): CanopyClientError =>
  new CanopyClientError({
    kind,
    message: 'The daemon refused.',
    retry: { kind: 'never' },
  });
const turn = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));
const slot = lifecycleJournalSlotName('a');
const path = (): string => join(getW5DestructiveLifecycleDir(), slot);
const entries = (): Promise<string[]> =>
  readdir(getW5DestructiveLifecycleDir()).catch((error: unknown): string[] => {
    if (Reflect.get(Object(error), 'code') === 'ENOENT') return [];
    throw error;
  });

async function save(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

const readSessions = (
  query: (
    name: string,
    params: unknown,
    options: { metadata: { deadlineAt: string } },
  ) => Promise<unknown>,
  current = true,
  grants: (readonly string[])[] = [],
): ReturnType<typeof createDestructiveJournalReadSessions> =>
  createDestructiveJournalReadSessions(
    {
      selected: () => true,
      connections: () =>
        standIn({
          get: (caller: {
            clientInstanceId: string;
            grants: readonly string[];
          }) => {
            if (
              caller.clientInstanceId !==
              'electron-main:destructive-journal-read'
            )
              throw new Error('Wrong journal client identity');
            grants.push(caller.grants);
            return Promise.resolve({
              client: {
                identity: { runtimeVersion: 'test', dataRootHash: 'hash' },
                signal: new AbortController().signal,
                manifest: { has: () => current },
                query,
              },
              close: () => Promise.resolve(),
            });
          },
        }),
      filesContext: () =>
        Promise.resolve({
          authorityId: 'auth-1',
          canonicalDataRoot: getDataDir(),
        }),
      sameDataRoot: () => Promise.resolve(true),
      health: {
        isLatched: () => false,
        enableConsumer: () => undefined,
        noteFallback: () => undefined,
      },
      onLeaseActive: () => () => undefined,
      adoptOwner: () => {
        current = true;
        return Promise.resolve({ client: {}, close: () => undefined });
      },
      isAnotherBuild: () => false,
    },
    { rpcTimeoutMs: 1_000 },
  );

async function withFakeTimers(body: () => Promise<void>): Promise<void> {
  jest.useFakeTimers({
    doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
  });
  try {
    await body();
  } finally {
    jest.useRealTimers();
  }
}

export function registerW5DestructiveJournalUnreachableSuite(): void {
  describe('recovery records for deletions', () => {
    afterEach(() => jest.restoreAllMocks());

    test.each(['unavailable', 'failed_precondition'] as const)(
      'nothing is recorded and nothing is deleted when the service answers %s',
      async (kind) => {
        const write = jest
          .spyOn(destructiveJournalTransport, 'write')
          .mockRejectedValue(failure(kind));
        await expect(
          writeDestructiveJournalEntry(path(), RECORD),
        ).rejects.toThrow(DestructiveJournalUnavailableError);
        expect(write).toHaveBeenCalledTimes(kind === 'unavailable' ? 2 : 1);
        if (kind === 'unavailable') {
          expect(write.mock.calls[0][0].writeId).toBeTruthy();
          expect(write.mock.calls[0][0].writeId).toBe(
            write.mock.calls[1][0].writeId,
          );
        }
        await expect(
          removeDestructiveJournalEntry(path()),
        ).rejects.toMatchObject({ code: 'journal-unavailable' });
        const remove = jest.fn(() => Promise.resolve());
        await expect(
          withDestructiveLifecycle(
            { operation: 'workspace-delete', workspaceId: 'a' },
            () => destructiveStep('canonical-row-removal', remove),
          ),
        ).rejects.toBeDefined();
        expect(remove).not.toHaveBeenCalled();
        expect(await entries()).toEqual([]);
      },
    );

    test('a save that is never answered fails after one more try', async () => {
      const write = jest
        .spyOn(destructiveJournalTransport, 'write')
        .mockImplementation(() => new Promise(() => undefined));
      await withFakeTimers(async () => {
        const settled = expect(
          writeDestructiveJournalEntry(path(), RECORD),
        ).rejects.toThrow(DestructiveJournalUnavailableError);
        for (const attempt of [1, 2]) {
          for (
            let n = 0;
            n < 1_000 && write.mock.calls.length < attempt;
            n += 1
          )
            await turn();
          expect(write).toHaveBeenCalledTimes(attempt);
          await jest.advanceTimersByTimeAsync(
            DESTRUCTIVE_JOURNAL_ATTEMPT_TIMEOUT_MS,
          );
        }
        await settled;
        expect(write).toHaveBeenCalledTimes(2);
        expect(write.mock.calls[0][0].writeId).toBeTruthy();
        expect(write.mock.calls[1][0].writeId).toBe(
          write.mock.calls[0][0].writeId,
        );
      });
    });

    test('a save whose answer was lost is recorded once', async () => {
      const real = destructiveJournalTransport.write.bind(
        destructiveJournalTransport,
      );
      const write = jest
        .spyOn(destructiveJournalTransport, 'write')
        .mockImplementationOnce(async (params) => {
          await real(params);
          throw failure('unavailable');
        });
      await writeDestructiveJournalEntry(path(), RECORD);
      expect(write).toHaveBeenCalledTimes(2);
      const [first, second] = write.mock.calls;
      expect(first[0].writeId).toBeTruthy();
      expect(second?.[0].writeId).toBe(first?.[0].writeId);
      expect(await entries()).toEqual([slot]);
      expect(await readFile(path(), 'utf8')).toBe(RECORD);
    });

    test.each([false, true])(
      'an unreadable record is set aside once, and stays put until that is certain (Windows store: %s)',
      async (windows) => {
        await save(path(), '{');
        const scan = await inspectLifecycleJournal(label);
        if (scan.status !== 'unreadable-entries' || !scan.entries[0])
          throw new Error('Missing reviewed entry');
        const { name, identity } = scan.entries[0];
        const setAside = (): ReturnType<
          typeof quarantineLifecycleJournalEntry
        > => quarantineLifecycleJournalEntry({ name, identity }, label);
        const store = windows
          ? createDestructiveJournalStore({
              dataRoot: getDataDir(),
              windows,
              rename: renameWithRetry,
              flushDirectory: () => Promise.resolve(),
            })
          : destructiveJournalTransport;
        const real = store.write.bind(store);
        const write = jest.spyOn(destructiveJournalTransport, 'write');
        const listed = async (): Promise<void> => {
          expect((await inspectLifecycleJournal(label)).status).toBe(
            'unreadable-entries',
          );
          expect(await readFile(path(), 'utf8')).toBe('{');
        };

        const offline = new DestructiveJournalUnavailableError(
          failure('unavailable'),
        );
        write.mockRejectedValueOnce(offline).mockRejectedValueOnce(offline);
        await expect(setAside()).rejects.toMatchObject({
          reason: 'unconfirmed',
        });
        await listed();
        write.mockResolvedValueOnce({
          digest: null,
          refusal: { reason: 'changed', message: 'Changed.' },
        });
        await expect(setAside()).rejects.toMatchObject({ reason: 'changed' });
        write.mockRejectedValueOnce(failure('capability_unavailable'));
        await expect(setAside()).rejects.toMatchObject({
          reason: 'unconfirmed',
        });
        await listed();

        write.mockClear();
        write
          .mockRejectedValueOnce(failure('not_found'))
          .mockRejectedValue(failure('not_found'));
        await expect(setAside()).rejects.toMatchObject({
          reason: 'unconfirmed',
        });
        await expect(inspectLifecycleJournal(label)).rejects.toThrow();
        const uncertain = write.mock.calls[0]?.[0];
        if (!uncertain) throw new Error('Missing original move');
        expect(write.mock.calls[2][0]).toEqual({
          ...uncertain,
          change: { ...uncertain.change, settleOnly: true },
        });
        write.mockImplementation(real);
        await listed();
        expect((await real(uncertain)).refusal?.reason).toBe('unconfirmed');
        await listed();

        write.mockImplementationOnce(async (params) => {
          await real(params);
          throw failure('unavailable');
        });
        write.mockClear();
        const moved = await setAside();
        expect(write).toHaveBeenCalledTimes(2);
        expect(write.mock.calls[0][0]).toEqual(write.mock.calls[1][0]);
        expect(moved.quarantineLocationLabel).toBe(
          '<data>/w5/quarantined-lifecycles',
        );
        expect(
          await readdir(join(getDataDir(), 'w5/quarantined-lifecycles')),
        ).toEqual([moved.quarantinedName]);
        expect(await entries()).toEqual([]);
      },
    );

    test.each([
      'unavailable',
      'permission_denied',
      'internal',
      'deadline_exceeded',
    ] as const)(
      'records are never read in the app instead (%s)',
      async (kind) => {
        await save(path(), '{');
        const read = jest
          .spyOn(destructiveJournalTransport, 'read')
          .mockRejectedValue(failure(kind));
        await expect(inspectLifecycleJournal(label)).rejects.toMatchObject({
          name: 'DestructiveJournalUnavailableError',
          code: 'journal-unavailable',
          message: 'The worktree recovery journal could not be inspected.',
        });
        expect(read).toHaveBeenCalledTimes(1);
      },
    );

    test('a read cut off by a short disconnection is tried again', async () => {
      jest.spyOn(destructiveJournalTransport, 'read').mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'unavailable',
          message: 'The daemon disconnected.',
          retry: { kind: 'same_request' },
        }),
      );
      expect((await inspectLifecycleJournal(label)).status).toBe('clear');
    });

    test('unreadable records name the worktree still in the project, without showing private paths', async () => {
      const workspaceId = 'ws-tombstone';
      const removed = '44444444-4444-4444-8444-444444444444';
      const kept = '55555555-5555-4555-8555-555555555555';
      const createdAt = '2026-12-18T00:00:00.000Z';
      const projects = join(getDataDir(), 'workspaces');
      await save(
        join(projects, 'index.json'),
        JSON.stringify({
          version: 1,
          workspaces: [
            {
              id: workspaceId,
              name: 'Tombstone Repo',
              type: 'single-repo',
              color: '#555555',
              collapsed: false,
              order: 0,
            },
          ],
        }),
      );
      const row = (
        uuid: string,
        name: string,
        rowCreatedAt: string,
      ): object => ({
        uuid,
        displayName: name,
        branchName: `feat/${name}`,
        label: name,
        createdAt: rowCreatedAt,
      });
      await save(
        join(projects, workspaceId, 'worktrees.json'),
        JSON.stringify({
          version: 2,
          worktrees: [row(removed, 'gone', createdAt), row(kept, 'kept', '')],
        }),
      );
      for (const id of [removed, kept]) {
        const name = lifecycleJournalSlotName(workspaceId, id);
        await save(join(getW5DestructiveLifecycleDir(), name), '{bad');
        workspacePersistenceTestExports.markWorktreeRecentlyRemoved(
          workspaceId,
          id,
          createdAt,
        );
      }
      const portable = await inspectLifecycleJournal(label);
      expect(portable).toMatchObject({
        status: 'unreadable-entries',
        locationLabel: '<data>/w5/destructive-lifecycles',
        quarantineLocationLabel: '<data>/w5/quarantined-lifecycles',
      });
      expect(JSON.stringify(portable)).not.toContain(getDataDir());
      if (portable.status !== 'unreadable-entries') return;
      const match = (id: string): unknown =>
        portable.entries.find(
          ({ name }) => name === lifecycleJournalSlotName(workspaceId, id),
        )?.match;
      expect(match(removed)).toBeUndefined();
      expect(match(kept)).toEqual({
        kind: 'worktree',
        workspaceId,
        worktreeId: kept,
        projectName: 'Tombstone Repo',
        worktreeName: 'kept',
      });
      expect(await inspectLifecycleJournal(localLabel)).toMatchObject({
        locationLabel: localLabel(getW5DestructiveLifecycleDir()),
      });
    });

    test('an older service is replaced before records are read, with only the read grant', async () => {
      const grants: (readonly string[])[] = [];
      const query = jest.fn(
        (
          _name: string,
          _params: unknown,
          options: { metadata: { deadlineAt: string } },
        ): Promise<unknown> => {
          deadlines.push(Date.parse(options.metadata.deadlineAt));
          return Promise.resolve({ status: 'clear' });
        },
      );
      const deadlines: number[] = [];
      const started = Date.now();
      const sessions = await readSessions(query, false, grants);
      expect(await queryJournalReadOnSessions(sessions, {})).toEqual({
        status: 'clear',
      });
      expect(query).toHaveBeenCalledTimes(1);
      expect(deadlines[0]).toBeGreaterThan(started);
      expect(deadlines[0]).toBeLessThanOrEqual(
        started + DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS + 1_000,
      );
      const deadline = Date.now() + 500;
      expect(
        await queryJournalReadOnSessions(
          sessions,
          {},
          { daemonDeadlineAtMs: deadline },
        ),
      ).toEqual({ status: 'clear' });
      expect(deadlines[1]).toBe(deadline);
      expect(new Set(grants.flat())).toEqual(
        new Set([WORKTREE_RECOVERY_JOURNAL_GRANTS.read]),
      );
    });

    test.each<[string, boolean, 'never' | 'later' | 'unused']>([
      ['until the service says it stopped reading', true, 'later'],
      ['only so long when the service never says so', true, 'never'],
      ['not at all when the request was never sent', false, 'unused'],
    ])(
      'after a read times out, changes wait %s',
      async (_rule, dispatched, confirms) => {
        let confirm: (() => void) | undefined;
        const read = jest
          .spyOn(destructiveJournalTransport, 'read')
          .mockImplementation(() =>
            confirms === 'later'
              ? new Promise((resolve) => {
                  confirm = (): void => resolve({ status: 'clear' });
                })
              : Promise.reject(failure('unavailable')),
          )
          .mockImplementationOnce((_params, _signal, _deadline, onSent) => {
            if (dispatched) onSent?.();
            return new Promise(() => undefined);
          });
        await withFakeTimers(async () => {
          const settled = expect(
            inspectLifecycleJournal(label),
          ).rejects.toThrow(DestructiveJournalUnavailableError);
          for (let n = 0; n < 1_000 && read.mock.calls.length < 1; n += 1)
            await turn();
          expect(read).toHaveBeenCalledTimes(1);
          await jest.advanceTimersByTimeAsync(
            DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS,
          );
          await settled;
          expect(read.mock.calls[0][1]?.aborted).toBe(true);
          if (!dispatched) expect(read).toHaveBeenCalledTimes(1);
          let changed = false;
          const change = withExclusiveLifecycleJournalAccess(() => {
            changed = true;
            return Promise.resolve();
          });
          if (dispatched) {
            await jest.advanceTimersByTimeAsync(
              confirms === 'never'
                ? DESTRUCTIVE_JOURNAL_DRAIN_HOLD_MAX_MS - 1_000
                : (DESTRUCTIVE_JOURNAL_DRAIN_PROBE_DELAYS_MS[1] ?? 0),
            );
            await turn();
            expect(changed).toBe(false);
            if (confirms === 'never')
              expect(read.mock.calls.length).toBeGreaterThan(2);
            confirm?.();
            if (confirms === 'never')
              await jest.advanceTimersByTimeAsync(2_000);
          }
          await change;
          expect(changed).toBe(true);
          await journalInspectionsDrainedForTests();
        });
      },
    );

    test.each([
      ['go ahead when the service ran out of time', 'deadline_exceeded', true],
      ['go ahead when the service cancelled it', 'cancelled', true],
      ['go ahead when the service failed', 'internal', true],
      ['wait when only the app gave up', 'deadline_exceeded', false],
      ['wait when the connection dropped', undefined, false],
    ] as const)(
      'a read that was sent and failed is not sent again, and changes %s',
      async (_rule, kind, answered) => {
        const error = kind
          ? new CanopyClientError({
              kind,
              message: 'The read failed.',
              retry: { kind: 'same_request' },
            })
          : new Error('socket closed mid-reply');
        const query = jest.fn(() =>
          Promise.reject(answered ? markCanopyAnswer(error) : error),
        );
        const sessions = await readSessions(query);
        let confirm = (): void => undefined;
        jest
          .spyOn(destructiveJournalTransport, 'read')
          .mockImplementationOnce((params, signal, daemonDeadlineAtMs) =>
            queryJournalReadOnSessions(sessions, params, {
              signal,
              daemonDeadlineAtMs,
            }),
          )
          .mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                confirm = (): void => resolve({ status: 'clear' });
              }),
          );
        await expect(inspectLifecycleJournal(label)).rejects.toThrow(
          DestructiveJournalUnavailableError,
        );
        expect(query).toHaveBeenCalledTimes(1);
        let changed = false;
        const change = withExclusiveLifecycleJournalAccess(() => {
          changed = true;
          return Promise.resolve();
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(changed).toBe(answered);
        confirm();
        await change;
        expect(changed).toBe(true);
        await journalInspectionsDrainedForTests();
      },
    );

    test('records are read only after a change in progress finishes', async () => {
      const read = jest.spyOn(destructiveJournalTransport, 'read');
      let finish = (): void => undefined;
      const change = withExclusiveLifecycleJournalAccess(
        () => new Promise<void>((resolve) => (finish = resolve)),
      );
      await turn();
      const inspection = inspectLifecycleJournal(label);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(read).not.toHaveBeenCalled();
      finish();
      await change;
      expect((await inspection).status).toBe('clear');
    });
  });
}
