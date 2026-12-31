import { randomUUID } from 'node:crypto';
import type { TerminalClient } from '@canopy/app-core';
import { RemoteTerminals } from '@canopy/core-runtime/node/terminal';
import type { TerminalWindowApi } from '@canopy/desktop-shared/types';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  WorkerTerminalWriteParams,
  WorkerTerminalWriteResult,
} from '@canopy/protocol/canopy-core';
import { createTerminalWindowApi } from '../../../preload/api/terminal-window-api';
import { createWindowTerminalRouter } from '../../../renderer/src/client/window-terminal-router';
import type * as TerminalIpcModule from '../../ipc/terminal';
import type { TerminalWindowAdmission } from '../window-admission';
import type * as WorkerTerminalModule from '../worker-terminal';
import { setUpPreGrantRelay } from './fixtures/pre-grant-relay';

type Handler = (from: unknown, request: unknown) => unknown;

export function registerTerminalInputOrderGolden(): void {
  describe('input typed into a terminal here', () => {
    const { contents, compose, holdGrant, settled } = setUpPreGrantRelay();
    const drain = (): Promise<void> => settled(() => false);
    const KIB64 = 64 * 1024;
    const MIB = 1024 * 1024;

    let handlers = new Map<string, Handler>();
    let admission: TerminalWindowAdmission;
    let registerTerminalHandlers!: typeof TerminalIpcModule.registerTerminalHandlers;
    let workerTerminal!: typeof WorkerTerminalModule.workerTerminal;
    jest.isolateModules(() => {
      const client = '../../canopy-runtime/electron-daemon-runtime-client';
      jest.doMock(client, () => ({
        ...jest.requireActual<object>(client),
        getDaemonDomainRoute: (domainId: string): object | null =>
          domainId === 'core.terminal'
            ? { terminalWindowAdmission: admission }
            : null,
      }));
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (channel: string, handler: Handler): void => {
          handlers.set(channel, handler);
        },
      }));
      ({ registerTerminalHandlers } =
        jest.requireActual<typeof TerminalIpcModule>('../../ipc/terminal'));
      ({ workerTerminal } =
        jest.requireActual<typeof WorkerTerminalModule>('../worker-terminal'));
      jest.dontMock('../../ipc/register');
      jest.dontMock(client);
    });

    let router: TerminalClient;
    let shell: string[];
    let other: string;
    let withheld: Map<string, PromiseWithResolvers<void>>;
    const relayed = jest.fn<
      Promise<WorkerTerminalWriteResult>,
      [WorkerTerminalWriteParams]
    >();
    const direct = jest.fn<
      ReturnType<TerminalWindowApi['write']>,
      [WorkerTerminalWriteParams]
    >();
    const receive = async ({
      terminalId,
      input,
    }: WorkerTerminalWriteParams): Promise<WorkerTerminalWriteResult> => {
      if (terminalId === 'other') other += input;
      else shell.push(input);
      await withheld.get(input)?.promise;
      return { acceptedBytes: input.length, outputOffset: 0 };
    };
    const withhold = (input: string): (() => void) => {
      const gate = Promise.withResolvers<void>();
      withheld.set(input, gate);
      return () => gate.resolve();
    };
    const refuseDirect = (retry: 'same_request' | 'never'): void => {
      direct.mockResolvedValueOnce({
        ok: false,
        error: {
          kind: 'unavailable',
          message: 'refused',
          retry: { kind: retry },
        },
      });
    };
    const loseReply = (kind: string, taken: boolean): void => {
      relayed.mockImplementationOnce(async (params) => {
        if (taken) await receive(params);
        throw Object.assign(new Error('no reply'), {
          payload: { kind, retry: { kind: 'never' } },
        });
      });
    };
    const write = (data: string, terminalId = 'term-1'): Promise<unknown> =>
      router.command('terminal.write', { terminalId, data });
    const type = (text: string): Promise<unknown> =>
      Promise.all(Array.from(text, (data) => write(data)));
    const mount = async (): Promise<() => void> => {
      const unmount = router.subscribe('terminal.output', jest.fn(), {
        terminalId: 'term-1',
      });
      await router.command('terminal.attach', { terminalId: 'term-1' });
      await drain();
      return unmount;
    };
    const sizes = (writes: readonly string[]): number[] =>
      writes.map((data) => Buffer.byteLength(data, 'utf8'));
    const expectWhole = (text: string): void => {
      const arrived = Buffer.concat(
        shell.map((data) => Buffer.from(data, 'utf8')),
      );
      expect(arrived.equals(Buffer.from(text, 'utf8'))).toBe(true);
    };

    beforeEach(async () => {
      shell = [];
      other = '';
      withheld = new Map();
      relayed.mockReset().mockImplementation(receive);
      direct.mockReset().mockImplementation(async (params) => ({
        ok: true,
        value: await receive(params),
      }));
      handlers = new Map();
      ({ admission } = compose());
      const senderFrame = { isDestroyed: (): boolean => false };
      const sender = Object.assign(contents(), {
        id: 1,
        mainFrame: senderFrame,
      });
      const invoke = async (
        channel: string,
        request: unknown,
      ): Promise<unknown> =>
        await handlers.get(channel)?.({ sender, senderFrame }, request);
      const scope = { workspaceId: 'p', worktreeId: 'w' };
      const daemon = new RemoteTerminals({
        transport: {
          create: jest
            .fn()
            .mockResolvedValueOnce({ terminalId: 'term-1', scope })
            .mockResolvedValueOnce({ terminalId: 'other', scope }),
          attach: jest.fn().mockResolvedValue({ close: jest.fn() }),
          write: relayed,
          resize: jest.fn(),
          restore: jest.fn(),
          kill: jest.fn(),
          release: jest.fn(),
        },
        persistence: {
          registerLiveSession: jest.fn(),
          appendTerminalOutput: jest.fn(),
          markTerminalExited: jest.fn(),
          getPersistedTerminalEntry: jest.fn().mockReturnValue(null),
        },
        resources: { register: jest.fn() },
        emit: jest.fn(),
        log: jest.fn(),
        createIdempotencyKey: randomUUID,
      });
      for (let terminals = 0; terminals < 2; terminals += 1)
        await daemon.create({
          projectId: 'p',
          worktreeId: 'w',
          scope,
          cwdRootId: 'root',
          cwdRelativePath: '',
          cwd: '/work',
          shell: { shell: '/bin/bash', shellBasename: 'bash', args: [] },
          environment: {},
          cols: 80,
          rows: 24,
        });
      workerTerminal.useDaemonTerminals(daemon);
      const appWindow: jest.Mock = jest.fn(() => ({
        webContents: sender,
        isDestroyed: (): boolean => false,
      }));
      registerTerminalHandlers(appWindow);
      const command: jest.Mock = jest.fn(
        (name: string, args: { terminalId: string }) =>
          name === 'terminal.attach'
            ? daemon.readReplay(args.terminalId)
            : invoke(IPC_CHANNELS.terminalWrite, args),
      );
      router = createWindowTerminalRouter({
        relay: {
          query: jest.fn(),
          command,
          subscribe: () => (): void => undefined,
        },
        window: createTerminalWindowApi({
          invoke,
          clientInstanceId: 'window-1',
          foreground: () => true,
          onVisible: () => undefined,
          open: () =>
            Promise.resolve({
              signal: new AbortController().signal,
              checkClock: () => undefined,
              close: () => Promise.resolve(),
              attach: () =>
                Promise.resolve({
                  ok: true,
                  stream: {
                    next: (): Promise<never> => new Promise(() => undefined),
                    close: (): Promise<void> => Promise.resolve(),
                  },
                }),
              write: direct,
              resize: jest.fn(),
            }),
        }),
        setTimeout: () => undefined,
      });
    });
    afterEach(() => {
      for (const gate of withheld.values()) gate.resolve();
    });

    it('arrives in order while the terminal moves to the window’s own connection and back', async () => {
      const land = holdGrant();
      const answerFirst = withhold('e');
      const unmount = await mount();
      await type('echo ');
      land(true);
      await drain();
      await type('on');
      await drain();
      expectWhole('e');
      answerFirst();
      await drain();
      expect(direct).not.toHaveBeenCalled();
      await type('e\r');
      expectWhole('echo one\r');
      expect(direct).toHaveBeenCalledTimes(2);

      const answerDirect = withhold('!');
      const bang = type('!');
      await drain();
      unmount();
      const answerRelayed = withhold('x');
      const x = type('x');
      await write('free', 'other');
      await drain();
      expectWhole('echo one\r!');
      expect(other).toBe('free');
      answerDirect();
      await Promise.all([bang, x]);
      await mount();
      await type('y');
      await drain();
      expectWhole('echo one\r!x');
      answerRelayed();
      await drain();
      await type('z');
      expectWhole('echo one\r!xyz');
      expect(direct.mock.lastCall?.[0].input).toBe('z');
    });

    it('arrives in order and once when the window’s own connection refuses it or a reply is lost', async () => {
      holdGrant()(true);
      await mount();
      await type('.');
      refuseDirect('same_request');
      const answerRefused = withhold('a');
      await type('ab');
      await drain();
      expectWhole('.a');
      answerRefused();
      await drain();
      expectWhole('.ab');

      refuseDirect('never');
      await expect(type('?')).rejects.toThrow('refused');
      await type('c');
      refuseDirect('same_request');
      loseReply('unavailable', true);
      await type('d');
      await drain();
      direct.mockClear();
      await type('f');
      await drain();
      expectWhole('.abcdf');
      expect(direct).not.toHaveBeenCalled();
    });

    it('keeps a large paste whole and ahead of what is typed during it, without holding up other terminals', async () => {
      holdGrant();
      await mount();
      const start = `\u001b[200~${'😀'.repeat(16_382)}`;
      const paste = `${start}${'😀'.repeat(3_618)}${'€'.repeat(30_000)}${'x'.repeat(26_596)}\u001b[201~`;
      const answerFirst = withhold(start);
      const pasted = write(paste);
      const after = type('ls\r');
      await write('free', 'other');
      await drain();
      expect([shell.length, other]).toEqual([1, 'free']);
      answerFirst();
      expect(await pasted).toBe('written');
      await after;
      await drain();
      expectWhole(`${paste}ls\r`);
      expect(sizes(shell)).toEqual([65_534, 65_535, 65_533, 6, 1, 1, 1]);
      expect(shell[3]).toBe('\u001b[201~');
    });

    it('keeps a large paste whole when the terminal moves during it', async () => {
      const land = holdGrant();
      const unmount = await mount();
      const paste = '€'.repeat(100_000);
      const answerRelayed = withhold('€'.repeat(21_845));
      const pasted = Promise.all([write(paste), type('a')]);
      await drain();
      land(true);
      await drain();
      answerRelayed();
      await pasted;
      expect(sizes(shell)).toEqual([65_535, 234_465, 1]);
      expectWhole(`${paste}a`);

      shell = [];
      const large = 'y'.repeat(MIB + 2 * KIB64);
      const answerDirect = withhold('y'.repeat(MIB));
      const pastedLarge = Promise.all([write(large), type('b')]);
      await drain();
      unmount();
      answerDirect();
      await pastedLarge;
      await drain();
      expect(sizes(shell)).toEqual([MIB, KIB64, KIB64, 1]);
      expectWhole(`${large}b`);

      shell = [];
      await mount();
      refuseDirect('same_request');
      await write('w'.repeat(100_000));
      expect(sizes(shell)).toEqual([KIB64, 34_464]);
    });

    it('stops a large paste at the first piece that may be lost, says so, and still sends what is typed next', async () => {
      const paste = 'p'.repeat(3 * KIB64);
      await expect(write(paste, 'gone')).rejects.toThrow('Terminal not found');
      holdGrant()(true);
      const unmount = await mount();
      refuseDirect('never');
      await expect(write('d'.repeat(2 * MIB))).rejects.toThrow('refused');
      unmount();
      expect(shell).toEqual([]);

      for (const [kind, taken] of [
        ['permission_denied', false],
        ['unavailable', true],
      ] as const) {
        shell = [];
        relayed.mockImplementationOnce(receive);
        loseReply(kind, taken);
        await expect(write(paste)).rejects.toThrow('may not have taken');
        await type('1');
        await drain();
        expect(sizes(shell)).toEqual([KIB64, ...(taken ? [KIB64] : []), 1]);
      }
      shell = [];
      await expect(
        router.command('terminal.write', {
          terminalId: 'term-1',
          data: paste,
          idempotencyKey: 'key-1',
        }),
      ).rejects.toThrow('exceeds maximum data size');
      expect(shell).toEqual([]);
    });
  });
}
