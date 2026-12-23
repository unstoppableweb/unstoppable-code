import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { readStepLogFile } from '@canopy/execution-engine/node/pipelines/executor/step-log-positions';
import { STEP_LOG_READ_MAX_BYTES } from '@canopy/execution-engine/pipelines/step-log-tail';
import { restoreIpcRejection } from '@canopy/protocol/app-errors/ipc-rejection';
import { toAppError } from '@canopy/protocol/app-errors';
import * as appErrorPolicy from '../ipc/app-error-policy';
import {
  IPC_REPLY_LIMIT_BYTES,
  IpcReplyTooLargeError,
  refuseOversizedIpcReply,
} from '../ipc/ipc-reply-limit';
import { registerIpcHandler } from '../ipc/register';
import * as mainProcessLogging from '../lib/main-process-logging';
import { addRendererDeliveryBarrier } from '../lib/web-contents-send';

const KiB = 1024;
const MiB = 1024 * KiB;
/** Repeated by reference, so a reply far past the limit costs 1 MiB here. */
const HELD_TEXT = 'chat text '.repeat(MiB / 10).padEnd(MiB, '.');
const SIZE_WARNING = '[ipc] reply refused: too large to send';

type Invoke = (event: IpcMainInvokeEvent) => Promise<unknown>;

// CAN-9912: Electron ends the main process, uncatchably, when an invoke reply
// needs too large a buffer. Registered from a golden that already hosts IPC
// suites: the jest golden layer is at its cap.
export function registerIpcReplyLimitSuite(): void {
  describe('an invoke reply too large for Electron is refused (CAN-9912)', () => {
    let warn: jest.SpyInstance;

    beforeEach(() => {
      jest.restoreAllMocks();
      warn = jest
        .spyOn(mainProcessLogging, 'logMainProcessWarn')
        .mockImplementation(() => undefined);
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    const sizeWarnings = (): unknown[] =>
      warn.mock.calls
        .filter(([message]) => message === SIZE_WARNING)
        .map(([, context]: unknown[]) => context);

    /** Invokes `reply`'s handler as Electron would, noting barrier order. */
    async function invoke(
      channel: string,
      reply: unknown,
    ): Promise<{ outcome: PromiseSettledResult<unknown>; order: string[] }> {
      const handle = jest.spyOn(ipcMain, 'handle');
      registerIpcHandler(channel, () => reply);
      const handler = handle.mock.calls.at(-1)?.[1] as Invoke;
      const sender = {};
      const order: string[] = [];
      const remove = addRendererDeliveryBarrier((target, invoked) => {
        if (target === sender && invoked === channel) order.push('delivered');
      });
      try {
        const [outcome] = await Promise.allSettled([
          handler({ sender } as IpcMainInvokeEvent).finally(() => {
            order.push('settled');
          }),
        ]);
        return { outcome, order };
      } finally {
        remove();
      }
    }

    it('rejects with readable copy, logs the channel and size, and runs the delivery barriers', async () => {
      jest
        .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
        .mockReturnValue(false);
      const channel = IPC_CHANNELS.desktopSessionSnapshot;
      const { outcome, order } = await invoke(channel, {
        chats: Array.from({ length: 300 }, () => ({ text: HELD_TEXT })),
      });

      expect(order).toEqual(['delivered', 'settled']);
      if (outcome.status !== 'rejected') throw new Error('The reply was sent');
      expect(sizeWarnings()).toEqual([
        {
          source: `ipc:${channel}`,
          estimatedBytes: expect.any(Number) as number,
          limitBytes: IPC_REPLY_LIMIT_BYTES,
        },
      ]);
      const [{ estimatedBytes }] = sizeWarnings() as {
        estimatedBytes: number;
      }[];
      expect(estimatedBytes).toBeGreaterThan(IPC_REPLY_LIMIT_BYTES);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('chat text');

      // A window that keeps asking is refused each time and logged once.
      const again = await invoke(channel, Array(300).fill(HELD_TEXT));
      expect(again.outcome.status).toBe('rejected');
      expect(sizeWarnings()).toHaveLength(1);

      // The window's side of the rejection, as the portable client reads it.
      let restored: unknown;
      try {
        restoreIpcRejection(
          new Error(
            `Error invoking remote method '${channel}': ${String(outcome.reason)}`,
          ),
        );
      } catch (error) {
        restored = error;
      }
      expect(String(restored)).toContain(IpcReplyTooLargeError.copy.title);
      expect(toAppError(restored)).toMatchObject({
        kind: 'defect',
        source: `ipc:${channel}`,
        copy: IpcReplyTooLargeError.copy,
      });
    });

    it('passes a reply just under the limit through unchanged', async () => {
      const reply = Array<string>(255).fill(HELD_TEXT);
      const { outcome, order } = await invoke(
        IPC_CHANNELS.desktopSessionSnapshot,
        reply,
      );
      if (outcome.status !== 'fulfilled') throw outcome.reason;
      expect(outcome.value).toBe(reply);
      expect(order).toEqual(['delivered', 'settled']);
      expect(warn).not.toHaveBeenCalled();
    });

    it('sends what a read of a step log over the limit returns, in both formats', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'ipc-reply-limit-'));
      const logFile = join(dir, 'step.log');
      try {
        // One character outside Latin-1 stores the whole text as two-byte, so
        // half the reply limit on disk is already too much to send whole.
        const block = `${'compiled a module '.repeat(60)}\u2713\n`.repeat(1000);
        const blockBytes = Buffer.byteLength(block);
        let size = IPC_REPLY_LIMIT_BYTES / 2;
        const file = await open(logFile, 'w');
        try {
          for (let left = STEP_LOG_READ_MAX_BYTES; left > 0; left -= blockBytes)
            size += (await file.write(block, size)).bytesWritten;
        } finally {
          await file.close();
        }
        for (const format of ['text', 'lines'] as const) {
          const log = await readStepLogFile(logFile, { format });
          expect(log.byteLength).toBe(size);
          expect(refuseOversizedIpcReply('test', log)).toBe(log);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("never logs a private channel's name", async () => {
      const channel = IPC_CHANNELS.agentSecretsList;
      const { outcome } = await invoke(
        channel,
        Array<string>(300).fill(HELD_TEXT),
      );
      expect(outcome.status).toBe('rejected');
      expect(sizeWarnings()).toEqual([
        expect.objectContaining({ source: 'ipc' }),
      ]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(channel);
    });

    const text = 'x'.repeat(64 * KiB);
    const backing = new ArrayBuffer(2 * MiB);
    const twoByte = `\u6f22${'x'.repeat(600 * KiB)}`;

    it.each<[string, unknown]>([
      ['one string referenced many times', Array(20).fill(text)],
      ['a typed array', new Uint8Array(2 * MiB)],
      ['a small view of a large buffer', new Uint8Array(backing, 0, 8)],
      ['a Node buffer', { file: Buffer.alloc(2 * MiB) }],
      ['ASCII cut from two-byte text', twoByte.slice(1)],
      ['map entries', new Map([['key', Array(20).fill(text)]])],
      ['set members', new Set([new Uint8Array(2 * MiB)])],
      ['an error', new Error(text.repeat(10))],
      ["an error's cause", new Error('m', { cause: Array(20).fill(text) })],
      ['a BigInt', 1n << BigInt(16 * MiB)],
      ['RegExp matches', Array.from({ length: 20 }, () => /x/.exec(text))],
      ['sparse slots', Object.assign([], { 5000: text.repeat(20) })],
      [
        'long keys',
        Object.fromEntries(
          Array.from({ length: 20 }, (_, index) => [`${text}${index}`, 1]),
        ),
      ],
    ])('counts %s', (_name, reply) => {
      expect(() => refuseOversizedIpcReply('test', reply, MiB)).toThrow(
        IpcReplyTooLargeError,
      );
    });

    it('counts an object once however often it is referenced, and ends on a cycle', () => {
      const shared = { text };
      const cycle: Record<string, unknown> = { shared };
      cycle.self = cycle;
      cycle.chats = Array(1000).fill(shared);
      cycle.views = Array.from(
        { length: 50 },
        (_, index) => new Uint8Array(backing, index, 1),
      );
      expect(refuseOversizedIpcReply('test', cycle, 3 * MiB)).toBe(cycle);
      expect(warn).not.toHaveBeenCalled();
    });

    it('lets a long, nearly empty sparse list through', () => {
      const sparse: string[] = [];
      sparse[4_000_000_000] = 'last';
      expect(refuseOversizedIpcReply('test', sparse, 4 * KiB)).toBe(sparse);
    });

    it('is never below what V8 writes for ordinary values', () => {
      for (const reply of [
        Array.from({ length: 500 }, (_, id) => ({
          id,
          at: new Date(id),
          ratio: id / 3,
          name: `row ${String(id)}`,
          tags: ['a', '\u6f22'],
          done: false,
          parent: null,
        })),
        new Map([[1, new Set(['a', 2n ** 80n])]]),
        [Object('text'), Object(1), /a+/giu, new Error('m')],
      ])
        expect(() =>
          refuseOversizedIpcReply(
            'test',
            reply,
            serialize(reply).byteLength - 1,
          ),
        ).toThrow(IpcReplyTooLargeError);
    });

    it('runs a getter once, leaves a proxy alone, and passes a reply it cannot read', () => {
      const getter = jest.fn(() => 'value');
      const trap = jest.fn(() => null);
      const reply = {
        get value(): string {
          return getter();
        },
        proxy: new Proxy({}, { get: trap, getPrototypeOf: trap }),
      };
      expect(refuseOversizedIpcReply('test', reply)).toBe(reply);
      expect(getter).toHaveBeenCalledTimes(1);
      expect(trap).not.toHaveBeenCalled();

      const unreadable = {
        get value(): string {
          throw new Error('unreadable');
        },
      };
      expect(refuseOversizedIpcReply('test', unreadable)).toBe(unreadable);
    });

    it('stops counting once the limit is passed', () => {
      const later = jest.fn(() => 1);
      const reply = {
        text,
        get later(): number {
          return later();
        },
      };
      expect(() => refuseOversizedIpcReply('test', reply, KiB)).toThrow(
        IpcReplyTooLargeError,
      );
      expect(later).not.toHaveBeenCalled();
    });
  });
}
