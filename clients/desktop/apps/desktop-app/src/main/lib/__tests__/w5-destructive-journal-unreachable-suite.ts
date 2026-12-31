/**
 * CAN-9912 D3-3a (CAN-10006 I3/I4): Electron main saves the destructive
 * lifecycle journal only through core-daemon. With the daemon away nothing
 * is written in process, and a step whose intent save is refused never runs
 * its effect. Registered from w5-daemon-record-unreachable.test.ts, whose
 * hooks give it a private data root.
 */
import { mkdir, readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createDestructiveJournalStore } from '@canopy/core-runtime/node/w5/destructive-journal-store';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import { CanopyClientError } from '@canopy/core-client';
import { markCanopyAnswer } from '@canopy/core-client/outcome';
import { lifecycleJournalSlotName } from '@canopy/core-runtime/node/w5/destructive-journal';
import {
  DESTRUCTIVE_JOURNAL_ATTEMPT_TIMEOUT_MS,
  DESTRUCTIVE_JOURNAL_DRAIN_HOLD_MAX_MS,
  DESTRUCTIVE_JOURNAL_DRAIN_PROBE_DELAYS_MS,
  DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS,
  DestructiveJournalUnavailableError,
  createDestructiveJournalReadSessions,
  destructiveJournalTransport,
  journalInspectionsDrainedForTests,
  queryJournalReadOnSessions,
  removeDestructiveJournalEntry,
  writeDestructiveJournalEntry,
} from '../../canopy-runtime/daemon-destructive-journal-client';
import { WORKTREE_RECOVERY_JOURNAL_GRANTS } from '@canopy/protocol/canopy-core';
import { getDataDir, getW5DestructiveLifecycleDir } from '../paths';
import { workspacePersistenceTestExports } from '../workspace-persistence';
import type { ElectronDaemonClient } from '../../canopy-runtime/electron-daemon-host';
import {
  destructiveStep,
  withDestructiveLifecycle,
  withExclusiveLifecycleJournalAccess,
} from '../w5-destructive-recovery';

import {
  inspectLifecycleJournal,
  lifecycleJournalLocationLabel as localLabel,
  quarantineLifecycleJournalEntry,
  portableLifecycleJournalLocationLabel as label,
} from '../w5-lifecycle-journal-review';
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

const unavailable = (): CanopyClientError =>
  new CanopyClientError({
    kind: 'unavailable',
    message: 'The daemon owner is not available.',
    retry: { kind: 'never' },
  });

async function namesUnderW5(): Promise<string[]> {
  return readdir(join(getDataDir(), 'w5'), { recursive: true }).catch(() => []);
}

export function registerW5DestructiveJournalUnreachableSuite(): void {
  describe('CAN-9912 D3-3a journal writes go only through core-daemon', () => {
    const path = (): string =>
      join(getW5DestructiveLifecycleDir(), lifecycleJournalSlotName('a'));

    afterEach(() => jest.restoreAllMocks());

    test.each(['host', 'win32'] as const)(
      'with the daemon away nothing is written and the save throws journal-unavailable (%s)',
      async (platform) => {
        // The client has no platform branch; Windows behaves the same.
        const original = Object.getOwnPropertyDescriptor(process, 'platform');
        if (platform === 'win32')
          Object.defineProperty(process, 'platform', { value: 'win32' });
        try {
          const write = jest
            .spyOn(destructiveJournalTransport, 'write')
            .mockRejectedValue(unavailable());
          const before = await namesUnderW5();
          await expect(
            writeDestructiveJournalEntry(path(), RECORD),
          ).rejects.toThrow(DestructiveJournalUnavailableError);
          await expect(
            removeDestructiveJournalEntry(path()),
          ).rejects.toMatchObject({ code: 'journal-unavailable' });
          // One retry with the same write id, then not saved.
          expect(write).toHaveBeenCalledTimes(4);
          expect(write.mock.calls[0]?.[0].writeId).toBe(
            write.mock.calls[1]?.[0].writeId,
          );
          expect(await namesUnderW5()).toEqual(before);
        } finally {
          if (original) Object.defineProperty(process, 'platform', original);
        }
      },
    );

    test('an attempt with no reply times out, retries once with the same write id, then is not saved', async () => {
      const write = jest
        .spyOn(destructiveJournalTransport, 'write')
        .mockImplementation(() => new Promise(() => undefined));
      const turn = (): Promise<void> =>
        new Promise((resolve) => setImmediate(resolve));
      jest.useFakeTimers({
        doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
      });
      try {
        const settled = expect(
          writeDestructiveJournalEntry(path(), RECORD),
        ).rejects.toThrow(DestructiveJournalUnavailableError);
        while (write.mock.calls.length < 1) await turn();
        await jest.advanceTimersByTimeAsync(
          DESTRUCTIVE_JOURNAL_ATTEMPT_TIMEOUT_MS,
        );
        while (write.mock.calls.length < 2) await turn();
        await jest.advanceTimersByTimeAsync(
          DESTRUCTIVE_JOURNAL_ATTEMPT_TIMEOUT_MS,
        );
        await settled;
        expect(write.mock.calls[0]?.[0].writeId).toBe(
          write.mock.calls[1]?.[0].writeId,
        );
      } finally {
        jest.useRealTimers();
      }
    });

    test('a refused change is not retried and is not saved', async () => {
      const write = jest
        .spyOn(destructiveJournalTransport, 'write')
        .mockRejectedValue(
          new CanopyClientError({
            kind: 'failed_precondition',
            code: 'core.worktree.recovery.journal.conflict',
            message: 'The journal entry changed since the writer read it.',
            retry: { kind: 'never' },
          }),
        );
      await expect(
        writeDestructiveJournalEntry(path(), RECORD),
      ).rejects.toThrow(DestructiveJournalUnavailableError);
      expect(write).toHaveBeenCalledTimes(1);
    });

    test.each(['host', 'win32'])(
      'lifecycle-journal:quarantine (lifecycleJournalQuarantine) uses core.worktree.recovery.journal.write without fallback and replays the original name (%s)',
      async (platform) => {
        await mkdir(getW5DestructiveLifecycleDir(), { recursive: true });
        await writeFile(path(), '{');
        const scan = await inspectLifecycleJournal(label);
        if (scan.status !== 'unreadable-entries' || !scan.entries[0])
          throw new Error('Missing reviewed entry');
        const { name, identity } = scan.entries[0];
        // Inject the Windows host, keeping POSIX directory handles out of
        // its flush implementation. Host rows use the normal schema checks.
        const windows = createDestructiveJournalStore({
          dataRoot: getDataDir(),
          windows: true,
          rename: renameWithRetry,
          flushDirectory: () => Promise.resolve(),
        });
        const real =
          platform === 'win32'
            ? windows.write.bind(windows)
            : destructiveJournalTransport.write.bind(
                destructiveJournalTransport,
              );
        const write = jest
          .spyOn(destructiveJournalTransport, 'write')
          .mockRejectedValue(unavailable());
        // A failure obtaining the owner session never submits a move.
        const offline = new DestructiveJournalUnavailableError(unavailable());
        write.mockRejectedValueOnce(offline).mockRejectedValueOnce(offline);
        await expect(
          quarantineLifecycleJournalEntry({ name, identity }, label),
        ).rejects.toMatchObject({ reason: 'unconfirmed' });
        expect((await inspectLifecycleJournal(label)).status).toBe(
          'unreadable-entries',
        );
        expect(write).toHaveBeenCalledTimes(2);
        write.mockRejectedValueOnce(offline).mockResolvedValueOnce({
          digest: null,
          refusal: { reason: 'changed', message: 'Changed.' },
        });
        await expect(
          quarantineLifecycleJournalEntry({ name, identity }, label),
        ).rejects.toMatchObject({ reason: 'changed' });
        for (const kind of ['not_found', 'failed_precondition'] as const) {
          const fenced = new CanopyClientError({
            kind,
            message: 'Lease ended.',
            retry: { kind: 'never' },
          });
          write.mockRejectedValueOnce(fenced).mockRejectedValueOnce(fenced);
          await expect(
            quarantineLifecycleJournalEntry({ name, identity }, label),
          ).rejects.toMatchObject({ reason: 'unconfirmed' });
          await expect(inspectLifecycleJournal(label)).rejects.toThrow();
          write.mockImplementationOnce(real);
          expect((await inspectLifecycleJournal(label)).status).toBe(
            'unreadable-entries',
          );
        }
        const unsupported = new CanopyClientError({
          kind: 'capability_unavailable',
          message: 'Not advertised.',
          retry: { kind: 'never' },
        });
        write.mockClear().mockRejectedValueOnce(unsupported);
        await expect(
          quarantineLifecycleJournalEntry({ name, identity }, label),
        ).rejects.toMatchObject({ reason: 'unconfirmed' });
        expect((await inspectLifecycleJournal(label)).status).toBe(
          'unreadable-entries',
        );
        expect(write).toHaveBeenCalledTimes(1);
        write
          .mockClear()
          .mockRejectedValueOnce(unavailable())
          .mockRejectedValueOnce(unsupported);
        await expect(
          quarantineLifecycleJournalEntry({ name, identity }, label),
        ).rejects.toMatchObject({ reason: 'unconfirmed' });
        expect(await readFile(path(), 'utf8')).toBe('{');
        // Even if both replies were lost while the handler was still
        // moving, direct readers cannot pass until a drain succeeds.
        await expect(inspectLifecycleJournal(label)).rejects.toThrow();
        const uncertain = write.mock.calls[0]?.[0];
        expect(write.mock.calls[2]?.[0]).toEqual({
          ...uncertain,
          change: { ...uncertain?.change, settleOnly: true },
        });
        write.mockImplementation(real);
        expect((await inspectLifecycleJournal(label)).status).toBe(
          'unreadable-entries',
        );
        if (!uncertain) throw new Error('Missing original move');
        // Delayed delivery of a drained request must not move anything.
        expect((await real(uncertain)).refusal?.reason).toBe('unconfirmed');
        expect(await readFile(path(), 'utf8')).toBe('{');
        write.mockImplementationOnce(async (params) => {
          await real(params);
          throw unavailable();
        });
        const result = await quarantineLifecycleJournalEntry(
          { name, identity },
          label,
        );
        expect(write.mock.calls[4]?.[0]).toEqual(write.mock.calls[5]?.[0]);
        expect(result.quarantineLocationLabel).toBe(
          '<data>/w5/quarantined-lifecycles',
        );
        expect(
          await readdir(join(getDataDir(), 'w5/quarantined-lifecycles')),
        ).toEqual([result.quarantinedName]);
      },
    );

    test('a lost reply is retried with the same write id and counts once', async () => {
      const real = destructiveJournalTransport.write.bind(
        destructiveJournalTransport,
      );
      let lost = true;
      const write = jest
        .spyOn(destructiveJournalTransport, 'write')
        .mockImplementation(async (params) => {
          const result = await real(params);
          if (!lost) return result;
          lost = false;
          throw unavailable();
        });
      await writeDestructiveJournalEntry(path(), RECORD);
      expect(write).toHaveBeenCalledTimes(2);
      expect(await readdir(getW5DestructiveLifecycleDir())).toEqual([
        lifecycleJournalSlotName('a'),
      ]);
    });

    test('a refused intent save never runs the step effect', async () => {
      jest
        .spyOn(destructiveJournalTransport, 'write')
        .mockRejectedValue(unavailable());
      const effect = jest.fn(() => Promise.resolve());
      await expect(
        withDestructiveLifecycle(
          { operation: 'workspace-delete', workspaceId: 'a' },
          () => destructiveStep('canonical-row-removal', effect),
        ),
      ).rejects.toBeDefined();
      expect(effect).not.toHaveBeenCalled();
      await expect(
        readdir(getW5DestructiveLifecycleDir()),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    test.each(['host', 'win32'] as const)(
      'lifecycle-journal:inspect (lifecycleJournalInspect) uses core.worktree.recovery.journal.read without in-process fallback (%s)',
      async (platform) => {
        const original = Object.getOwnPropertyDescriptor(process, 'platform');
        if (platform === 'win32')
          Object.defineProperty(process, 'platform', { value: 'win32' });
        try {
          await mkdir(getW5DestructiveLifecycleDir(), { recursive: true });
          await writeFile(path(), '{');
          const read = jest.spyOn(destructiveJournalTransport, 'read');
          // A retryable unavailable error retries once without ever falling
          // back to an in-process filesystem scan.
          read.mockRejectedValue(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'The daemon disconnected.',
              retry: { kind: 'same_request' },
            }),
          );
          await expect(inspectLifecycleJournal(label)).rejects.toMatchObject({
            name: 'DestructiveJournalUnavailableError',
            code: 'journal-unavailable',
            message: 'The worktree recovery journal could not be inspected.',
          });
          expect(read).toHaveBeenCalledTimes(2);

          // Refusals, terminal retry: never errors (including non-retryable
          // unavailable), and confirmed timeouts are not retried.
          for (const terminalError of [
            unavailable(),
            new CanopyClientError({
              kind: 'permission_denied',
              message: 'Owner only.',
              retry: { kind: 'never' },
            }),
            new CanopyClientError({
              kind: 'internal',
              message: 'The worktree recovery journal could not be inspected.',
              retry: { kind: 'never' },
            }),
            new CanopyClientError({
              kind: 'deadline_exceeded',
              message: 'Timed out.',
              retry: { kind: 'same_request' },
            }),
          ]) {
            read.mockClear().mockRejectedValueOnce(terminalError);
            await expect(inspectLifecycleJournal(label)).rejects.toThrow(
              DestructiveJournalUnavailableError,
            );
            expect(read).toHaveBeenCalledTimes(1);
          }

          // Restoring daemon transport preserves per-sender label projection
          // and filters Electron's recently-removed worktree tombstones while
          // stripping internal worktreeCreatedAt from the shell DTO.
          read.mockRestore();
          const removedWorktreeId = '44444444-4444-4444-8444-444444444444';
          const keptWorktreeId = '55555555-5555-4555-8555-555555555555';
          const removedCreatedAt = '2026-12-18T00:00:00.000Z';
          await mkdir(join(getDataDir(), 'workspaces', 'ws-tombstone'), {
            recursive: true,
          });
          await writeFile(
            join(getDataDir(), 'workspaces', 'index.json'),
            JSON.stringify({
              version: 1,
              workspaces: [
                {
                  id: 'ws-tombstone',
                  name: 'Tombstone Repo',
                  type: 'single-repo',
                  color: '#555555',
                  collapsed: false,
                  order: 0,
                },
              ],
            }),
          );
          await writeFile(
            join(getDataDir(), 'workspaces', 'ws-tombstone', 'worktrees.json'),
            JSON.stringify({
              version: 2,
              worktrees: [
                {
                  uuid: removedWorktreeId,
                  displayName: 'removed-wt',
                  branchName: 'feat/removed',
                  label: 'Removed WT',
                  createdAt: removedCreatedAt,
                },
                {
                  uuid: keptWorktreeId,
                  displayName: 'kept-wt',
                  branchName: 'feat/kept',
                  label: 'Kept WT',
                  createdAt: '',
                },
              ],
            }),
          );
          const removedSlot = lifecycleJournalSlotName(
            'ws-tombstone',
            removedWorktreeId,
          );
          const keptSlot = lifecycleJournalSlotName(
            'ws-tombstone',
            keptWorktreeId,
          );
          await writeFile(
            join(getW5DestructiveLifecycleDir(), removedSlot),
            '{bad',
          );
          await writeFile(
            join(getW5DestructiveLifecycleDir(), keptSlot),
            '{bad',
          );
          workspacePersistenceTestExports.markWorktreeRecentlyRemoved(
            'ws-tombstone',
            removedWorktreeId,
            removedCreatedAt,
          );
          // A tombstone for a DIFFERENT incarnation of keptWorktreeId must NOT
          // suppress the legacy empty-string createdAt row.
          workspacePersistenceTestExports.markWorktreeRecentlyRemoved(
            'ws-tombstone',
            keptWorktreeId,
            '2026-12-18T02:00:00.000Z',
          );
          const portable = await inspectLifecycleJournal(label);
          expect(portable).toMatchObject({
            status: 'unreadable-entries',
            locationLabel: '<data>/w5/destructive-lifecycles',
            quarantineLocationLabel: '<data>/w5/quarantined-lifecycles',
          });
          expect(JSON.stringify(portable)).not.toContain(getDataDir());
          if (portable.status === 'unreadable-entries') {
            const byName = new Map(
              portable.entries.map((item) => [item.name, item]),
            );
            expect(byName.get(removedSlot)?.match).toBeUndefined();
            expect(byName.get(keptSlot)?.match).toEqual({
              kind: 'worktree',
              workspaceId: 'ws-tombstone',
              worktreeId: keptWorktreeId,
              projectName: 'Tombstone Repo',
              worktreeName: 'Kept WT',
            });
            expect(JSON.stringify(byName.get(keptSlot)?.match)).not.toContain(
              'worktreeCreatedAt',
            );
          }
          const local = await inspectLifecycleJournal(localLabel);
          expect(local).toMatchObject({
            status: 'unreadable-entries',
            locationLabel: localLabel(getW5DestructiveLifecycleDir()),
          });

          // Exercise the unmocked Electron route session path (owner handover
          // on a surviving daemon + wire deadlineAt < client bound).
          const staleClient = {
            identity: { runtimeVersion: 'test', dataRootHash: 'hash' },
            signal: new AbortController().signal,
            manifest: { has: (): boolean => false },
            query: jest.fn(),
            close: jest.fn((): Promise<void> => Promise.resolve()),
          };
          const freshQuery = jest.fn(
            (): Promise<{ status: 'clear' }> =>
              Promise.resolve({ status: 'clear' as const }),
          );
          const freshClient = {
            identity: { runtimeVersion: 'test', dataRootHash: 'hash' },
            signal: new AbortController().signal,
            manifest: {
              has: (_section: string, name: string): boolean =>
                name === 'core.worktree.recovery.journal.read',
            },
            query: freshQuery,
            close: jest.fn((): Promise<void> => Promise.resolve()),
          };
          let adopted = false;
          const adoptOwner = jest.fn(
            (): Promise<{ client: never; close: () => Promise<void> }> => {
              adopted = true;
              return Promise.resolve({
                client: {} as never,
                close: (): Promise<void> => Promise.resolve(),
              });
            },
          );
          const getCalls: Array<{
            clientInstanceId: string;
            grants: readonly string[];
          }> = [];
          const sessions = await createDestructiveJournalReadSessions({
            selected: () => true,
            connections: () =>
              ({
                get: (caller: {
                  clientInstanceId: string;
                  grants: readonly string[];
                }): Promise<{
                  client: ElectronDaemonClient;
                  close: () => Promise<void>;
                }> => {
                  getCalls.push({
                    clientInstanceId: caller.clientInstanceId,
                    grants: caller.grants,
                  });
                  return Promise.resolve({
                    client: (adopted
                      ? freshClient
                      : staleClient) as unknown as ElectronDaemonClient,
                    close: (): Promise<void> => Promise.resolve(),
                  });
                },
                replace: (): Promise<void> => Promise.resolve(),
              }) as never,
            filesContext: (): Promise<{
              authorityId: string;
              canonicalDataRoot: string;
            }> =>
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
            onLeaseActive: (): (() => void) => (): void => undefined,
            adoptOwner: adoptOwner as never,
            isAnotherBuild: () => false,
          });
          const startedAt = Date.now();
          expect(await queryJournalReadOnSessions(sessions, {})).toEqual({
            status: 'clear',
          });
          expect(adoptOwner).toHaveBeenCalledTimes(1);
          expect(getCalls[0]).toEqual({
            clientInstanceId: 'electron-main:destructive-journal-read',
            grants: [WORKTREE_RECOVERY_JOURNAL_GRANTS.read],
          });
          expect(freshQuery).toHaveBeenCalledTimes(1);
          const sentOptions = (
            freshQuery.mock.calls[0] as unknown as [
              string,
              unknown,
              { metadata: { deadlineAt: string }; signal: AbortSignal },
            ]
          )[2];
          const wireDeadlineMs = Date.parse(sentOptions.metadata.deadlineAt);
          expect(wireDeadlineMs).toBeGreaterThan(startedAt);
          expect(wireDeadlineMs).toBeLessThanOrEqual(
            startedAt + DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS + 1_000,
          );

          // Post-dispatch lost connection and lease not_found refusals through
          // the production route runner must NEVER trigger a second query.
          for (const postDispatchError of [
            new CanopyClientError({
              kind: 'not_found',
              message:
                'This operation requires a live client lease on this connection.',
              retry: { kind: 'never' },
            }),
            new Error('socket closed mid-reply'),
          ]) {
            const singleQuery = jest.fn(
              (): Promise<never> => Promise.reject(postDispatchError),
            );
            const dropClient = {
              identity: { runtimeVersion: 'test', dataRootHash: 'hash' },
              signal: new AbortController().signal,
              manifest: {
                has: (_section: string, name: string): boolean =>
                  name === 'core.worktree.recovery.journal.read',
              },
              query: singleQuery,
              close: jest.fn((): Promise<void> => Promise.resolve()),
            };
            const dropSessions = await createDestructiveJournalReadSessions({
              selected: () => true,
              connections: () =>
                ({
                  get: (): Promise<{
                    client: ElectronDaemonClient;
                    close: () => Promise<void>;
                  }> =>
                    Promise.resolve({
                      client: dropClient as unknown as ElectronDaemonClient,
                      close: (): Promise<void> => Promise.resolve(),
                    }),
                  replace: (): Promise<void> => Promise.resolve(),
                }) as never,
              filesContext: (): Promise<{
                authorityId: string;
                canonicalDataRoot: string;
              }> =>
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
              onLeaseActive: (): (() => void) => (): void => undefined,
              adoptOwner: adoptOwner as never,
              isAnotherBuild: () => false,
            });
            const wiredRead = jest
              .spyOn(destructiveJournalTransport, 'read')
              .mockImplementation((params, signal, daemonDeadlineAtMs) =>
                queryJournalReadOnSessions(dropSessions, params, {
                  signal,
                  daemonDeadlineAtMs,
                }),
              );
            await expect(inspectLifecycleJournal(label)).rejects.toThrow(
              DestructiveJournalUnavailableError,
            );
            expect(singleQuery).toHaveBeenCalledTimes(1);
            wiredRead.mockRestore();
          }

          // Slow acquisition deducts from the original call-start deadline so
          // the wire deadline never exceeds callStart + daemonDeadlineMs.
          const slowQuery = jest.fn(
            (): Promise<{ status: 'clear' }> =>
              Promise.resolve({ status: 'clear' as const }),
          );
          const slowClient = {
            identity: { runtimeVersion: 'test', dataRootHash: 'hash' },
            signal: new AbortController().signal,
            manifest: {
              has: (_section: string, name: string): boolean =>
                name === 'core.worktree.recovery.journal.read',
            },
            query: slowQuery,
            close: jest.fn((): Promise<void> => Promise.resolve()),
          };
          const slowSessions = await createDestructiveJournalReadSessions({
            selected: () => true,
            connections: () =>
              ({
                get: async (): Promise<{
                  client: ElectronDaemonClient;
                  close: () => Promise<void>;
                }> => {
                  await new Promise((resolve) => setTimeout(resolve, 60));
                  return {
                    client: slowClient as unknown as ElectronDaemonClient,
                    close: (): Promise<void> => Promise.resolve(),
                  };
                },
                replace: (): Promise<void> => Promise.resolve(),
              }) as never,
            filesContext: (): Promise<{
              authorityId: string;
              canonicalDataRoot: string;
            }> =>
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
            onLeaseActive: (): (() => void) => (): void => undefined,
            adoptOwner: adoptOwner as never,
            isAnotherBuild: () => false,
          });
          const fixedDeadlineAtMs = Date.now() + 5_000;
          expect(
            await queryJournalReadOnSessions(
              slowSessions,
              {},
              { daemonDeadlineAtMs: fixedDeadlineAtMs },
            ),
          ).toEqual({ status: 'clear' });
          const slowOptions = (
            slowQuery.mock.calls[0] as unknown as [
              string,
              unknown,
              { metadata: { deadlineAt: string } },
            ]
          )[2];
          expect(
            Date.parse(slowOptions.metadata.deadlineAt),
          ).toBeLessThanOrEqual(fixedDeadlineAtMs);
        } finally {
          if (original) Object.defineProperty(process, 'platform', original);
        }
      },
    );

    test('an inspection the daemon never answered holds main exclusive journal access until the daemon confirms the scan drained', async () => {
      const turn = (): Promise<void> =>
        new Promise((resolve) => setImmediate(resolve));
      const exclusiveState = (): { ran: boolean; done: Promise<void> } => {
        const state = { ran: false, done: Promise.resolve() };
        state.done = withExclusiveLifecycleJournalAccess(() => {
          state.ran = true;
          return Promise.resolve();
        });
        return state;
      };

      // 1) Electron's own 30s timeout: no daemon reply, so no release until
      // a later daemon scan result proves the abandoned scan finished.
      let answerProbe: ((result: { status: 'clear' }) => void) | undefined;
      const read = jest
        .spyOn(destructiveJournalTransport, 'read')
        .mockImplementationOnce((_params, _signal, _deadline, onDispatched) => {
          onDispatched?.();
          return new Promise(() => undefined);
        })
        .mockImplementationOnce(() => Promise.reject(unavailable()))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              answerProbe = resolve;
            }),
        );
      jest.useFakeTimers({
        doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
      });
      try {
        const settled = expect(inspectLifecycleJournal(label)).rejects.toThrow(
          DestructiveJournalUnavailableError,
        );
        while (read.mock.calls.length < 1) await turn();
        await jest.advanceTimersByTimeAsync(
          DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS,
        );
        await settled;
        const writer = exclusiveState();
        await jest.advanceTimersByTimeAsync(
          DESTRUCTIVE_JOURNAL_DRAIN_PROBE_DELAYS_MS[1] ?? 0,
        );
        while (read.mock.calls.length < 3) await turn();
        expect(writer.ran).toBe(false);
        answerProbe?.({ status: 'clear' });
        await writer.done;
        expect(writer.ran).toBe(true);
        await journalInspectionsDrainedForTests();
      } finally {
        jest.useRealTimers();
        read.mockRestore();
      }

      // 1b) A timeout while the session was still being acquired sent
      // nothing: no hold and no drain probe.
      const unsent = jest
        .spyOn(destructiveJournalTransport, 'read')
        .mockImplementation(() => new Promise(() => undefined));
      jest.useFakeTimers({
        doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
      });
      try {
        const settled = expect(inspectLifecycleJournal(label)).rejects.toThrow(
          DestructiveJournalUnavailableError,
        );
        while (unsent.mock.calls.length < 1) await turn();
        await jest.advanceTimersByTimeAsync(
          DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS,
        );
        await settled;
        const unsentWriter = exclusiveState();
        await unsentWriter.done;
        expect(unsentWriter.ran).toBe(true);
        expect(unsent).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
        unsent.mockRestore();
      }

      // 1c) A dispatched scan the daemon never confirms (it stays away) holds
      // only up to the ceiling past the call's wire deadline, then releases.
      const away = jest
        .spyOn(destructiveJournalTransport, 'read')
        .mockImplementationOnce((_params, _signal, _deadline, onDispatched) => {
          onDispatched?.();
          return new Promise(() => undefined);
        })
        .mockImplementation(() => Promise.reject(unavailable()));
      jest.useFakeTimers({
        doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
      });
      try {
        const settled = expect(inspectLifecycleJournal(label)).rejects.toThrow(
          DestructiveJournalUnavailableError,
        );
        while (away.mock.calls.length < 1) await turn();
        await jest.advanceTimersByTimeAsync(
          DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS,
        );
        await settled;
        const heldWriter = exclusiveState();
        await jest.advanceTimersByTimeAsync(
          DESTRUCTIVE_JOURNAL_DRAIN_HOLD_MAX_MS - 1_000,
        );
        expect(heldWriter.ran).toBe(false);
        expect(away.mock.calls.length).toBeGreaterThan(2);
        await jest.advanceTimersByTimeAsync(2_000);
        await heldWriter.done;
        expect(heldWriter.ran).toBe(true);
        await journalInspectionsDrainedForTests();
      } finally {
        jest.useRealTimers();
        away.mockRestore();
      }

      // 2) A locally generated deadline_exceeded (lost reply) is not a drained
      // daemon reply; the same error kind sent by the daemon is.
      const deadlineAt = (): string =>
        new Date(
          Date.now() + DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS,
        ).toISOString();
      const sessionsFailingWith = (error: CanopyClientError): never =>
        ({
          run: (
            _operation: string,
            call: (
              session: unknown,
              options: {
                metadata: { deadlineAt: string };
                signal: AbortSignal;
              },
            ) => Promise<unknown>,
          ) =>
            call(
              { query: () => Promise.reject(error) },
              {
                metadata: { deadlineAt: deadlineAt() },
                signal: new AbortController().signal,
              },
            ),
        }) as never;
      const deadlineError = (): CanopyClientError =>
        new CanopyClientError({
          kind: 'deadline_exceeded',
          message: 'The request deadline passed.',
          retry: { kind: 'same_request' },
        });

      let answerLocalProbe: ((result: { status: 'clear' }) => void) | undefined;
      const localRead = jest
        .spyOn(destructiveJournalTransport, 'read')
        .mockImplementationOnce((params, signal, daemonDeadlineAtMs) =>
          queryJournalReadOnSessions(
            sessionsFailingWith(deadlineError()),
            params,
            { signal, daemonDeadlineAtMs },
          ),
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              answerLocalProbe = resolve;
            }),
        );
      await expect(inspectLifecycleJournal(label)).rejects.toThrow(
        DestructiveJournalUnavailableError,
      );
      const localWriter = exclusiveState();
      while (localRead.mock.calls.length < 2) await turn();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(localWriter.ran).toBe(false);
      answerLocalProbe?.({ status: 'clear' });
      await localWriter.done;
      expect(localWriter.ran).toBe(true);
      await journalInspectionsDrainedForTests();
      localRead.mockRestore();

      const answeredRead = jest
        .spyOn(destructiveJournalTransport, 'read')
        .mockImplementationOnce((params, signal, daemonDeadlineAtMs) =>
          queryJournalReadOnSessions(
            sessionsFailingWith(markCanopyAnswer(deadlineError())),
            params,
            { signal, daemonDeadlineAtMs },
          ),
        );
      await expect(inspectLifecycleJournal(label)).rejects.toThrow(
        DestructiveJournalUnavailableError,
      );
      const answeredWriter = exclusiveState();
      await answeredWriter.done;
      expect(answeredWriter.ran).toBe(true);
      // A drained daemon reply needs no confirmation probe.
      expect(answeredRead).toHaveBeenCalledTimes(1);
      answeredRead.mockRestore();
    });

    test('lifecycle-journal:inspect fails closed after one timeout without starting a second overlapping scan and waits behind main exclusive journal access', async () => {
      const read = jest
        .spyOn(destructiveJournalTransport, 'read')
        .mockImplementation((_params, _signal, _deadline, onDispatched) => {
          onDispatched?.();
          return new Promise(() => undefined);
        });
      const turn = (): Promise<void> =>
        new Promise((resolve) => setImmediate(resolve));
      jest.useFakeTimers({
        doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
      });
      try {
        const settled = expect(inspectLifecycleJournal(label)).rejects.toThrow(
          DestructiveJournalUnavailableError,
        );
        while (read.mock.calls.length < 1) await turn();
        await jest.advanceTimersByTimeAsync(
          DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS - 1,
        );
        // Never launches a second overlapping inspection before the timeout.
        expect(read).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        await settled;
        expect(read.mock.calls[0]?.[1]?.aborted).toBe(true);
        // The unanswered scan is only confirmed drained by a later daemon
        // scan result; the first drain probe also goes unanswered here.
        read.mockImplementation(() =>
          Promise.resolve({ status: 'clear' as const }),
        );
        await jest.advanceTimersByTimeAsync(
          DESTRUCTIVE_JOURNAL_INSPECT_TIMEOUT_MS +
            (DESTRUCTIVE_JOURNAL_DRAIN_PROBE_DELAYS_MS[1] ?? 0),
        );
        await journalInspectionsDrainedForTests();
      } finally {
        jest.useRealTimers();
      }
      read.mockRestore();

      // Main's exclusive journal lock (used by D3-3b-2 writers) holds back
      // daemon inspection until released.
      let releaseExclusive: (() => void) | undefined;
      const exclusiveHeld = new Promise<void>((resolve) => {
        releaseExclusive = resolve;
      });
      let allowExclusiveDone: (() => void) | undefined;
      const waitExclusiveDone = new Promise<void>((resolve) => {
        allowExclusiveDone = resolve;
      });
      const spy = jest.spyOn(destructiveJournalTransport, 'read');
      const exclusiveTask = withExclusiveLifecycleJournalAccess(async () => {
        releaseExclusive?.();
        await waitExclusiveDone;
      });
      await exclusiveHeld;
      const inspectTask = inspectLifecycleJournal(label);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(spy).not.toHaveBeenCalled();
      allowExclusiveDone?.();
      await exclusiveTask;
      const result = await inspectTask;
      expect(spy).toHaveBeenCalledTimes(1);
      expect(result.status).toBe('clear');
    });
  });
}
