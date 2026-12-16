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
import { lifecycleJournalSlotName } from '@canopy/core-runtime/node/w5/destructive-journal';
import {
  DESTRUCTIVE_JOURNAL_ATTEMPT_TIMEOUT_MS,
  DestructiveJournalUnavailableError,
  destructiveJournalTransport,
  removeDestructiveJournalEntry,
  writeDestructiveJournalEntry,
} from '../../canopy-runtime/daemon-destructive-journal-client';
import { getDataDir, getW5DestructiveLifecycleDir } from '../paths';
import {
  destructiveStep,
  withDestructiveLifecycle,
} from '../w5-destructive-recovery';

import {
  inspectLifecycleJournal,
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
  });
}
