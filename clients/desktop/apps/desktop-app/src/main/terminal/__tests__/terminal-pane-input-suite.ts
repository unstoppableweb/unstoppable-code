import {
  createDurableTerminalClient,
  type CoreCoworkInvoker,
  type CoreCoworkStream,
  type DurableTerminalClient,
} from '@canopy/app-state/core-cowork';

type CloudReply = Awaited<ReturnType<CoreCoworkInvoker['request']>>;

const CLOUD_CHUNK = 512 * 1024;
const CLOUD_TERMINAL = 'cloud-1';
const OPENS = '\u001b[200~';
const CLOSES = '\u001b[201~';
const TAKEN: CloudReply = { ok: true, value: null };
const REFUSED: CloudReply = {
  ok: false,
  error: {
    kind: 'failed_precondition',
    code: 'worker.terminal.invalidState',
    message: 'refused',
    retry: { kind: 'after_refresh', resource: 'worker.terminal.get' },
  },
};

interface CloudTerminal {
  readonly client: DurableTerminalClient;
  readonly sent: string[];
  readonly answers: (() => Promise<CloudReply>)[];
  readonly open: () => Promise<void>;
  readonly end: () => Promise<void>;
}

function cloudTerminal(
  opening: Promise<void> = Promise.resolve(),
): CloudTerminal {
  const sent: string[] = [];
  const answers: (() => Promise<CloudReply>)[] = [];
  const over = Promise.withResolvers<{ done: true }>();
  const { signal } = new AbortController();
  const client = createDurableTerminalClient({
    connection: () => ({
      signal,
      invoker: {
        request: (method, { input }): Promise<CloudReply> => {
          if (method !== 'worker.terminal.write' || typeof input !== 'string')
            return Promise.resolve(TAKEN);
          sent.push(Buffer.from(input, 'base64').toString('utf8'));
          return answers.shift()?.() ?? Promise.resolve(TAKEN);
        },
        openStream: async (): Promise<CoreCoworkStream> => {
          await opening;
          return {
            next: (): Promise<{ done: true }> => over.promise,
            close: (): Promise<void> => Promise.resolve(),
          };
        },
      },
    }),
    chatIdOf: () => 'chat-1',
    maxTerminals: 1,
    records: {
      list: (projectId, worktreeId) => [
        {
          sessionId: CLOUD_TERMINAL,
          projectId,
          worktreeId,
          chatId: 'chat-1',
          shellTerminalId: 'shell-1',
          createdAt: 1,
        },
      ],
      put: () => undefined,
      remove: () => undefined,
    },
  });
  return {
    client,
    sent,
    answers,
    open: async (): Promise<void> => {
      await client.query('terminal.list', { projectId: 'p', worktreeId: 'w' });
      await turns();
    },
    end: async (): Promise<void> => {
      client.dispose();
      over.resolve({ done: true });
      await turns();
    },
  };
}

async function turns(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
}

function registerCloudTerminalInputGolden(): void {
  describe('input typed into a cloud terminal', () => {
    const PASTE = ['a', 'b', 'c'].map((c) => c.repeat(CLOUD_CHUNK)).join('');
    let opening: PromiseWithResolvers<void>;
    let cloud: CloudTerminal;
    beforeEach(async () => {
      opening = Promise.withResolvers<void>();
      cloud = cloudTerminal(opening.promise);
      await cloud.open();
    });
    afterEach(() => cloud.end());
    const write = (data: string, idempotencyKey?: string): Promise<string> =>
      cloud.client
        .command('terminal.write', {
          terminalId: CLOUD_TERMINAL,
          data,
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        })
        .catch(
          (error: unknown) =>
            `rejected: ${error instanceof Error ? error.message : 'unknown'}`,
        );
    const connect = (): Promise<void> => {
      opening.resolve();
      return turns();
    };
    const hold = (): PromiseWithResolvers<CloudReply> => {
      const reply = Promise.withResolvers<CloudReply>();
      cloud.answers.push(() => reply.promise);
      return reply;
    };

    it.each<
      [string, (reply: PromiseWithResolvers<CloudReply>) => void, string]
    >([
      [
        'is refused',
        (reply): void => reply.resolve(REFUSED),
        'rejected: refused',
      ],
      [
        'may have arrived',
        (reply): void => reply.reject(new Error('no reply')),
        'rejected: no reply',
      ],
    ])(
      'stops a large paste at a piece that %s, says so, and still sends what was typed behind it',
      async (_case, answer, outcome) => {
        await connect();
        cloud.answers.push(() => Promise.resolve(TAKEN));
        const second = hold();
        const pasted = write(PASTE);
        await turns();
        const typed = write('ls\r');
        answer(second);
        expect(await pasted).toBe(outcome);
        expect(await typed).toBe('written');
        expect(cloud.sent.map((data) => data.length)).toEqual([
          CLOUD_CHUNK,
          CLOUD_CHUNK,
          3,
        ]);
      },
    );

    it('delivers a large paste whole and in order, or stops when the terminal is closed', async () => {
      await connect();
      const first = hold();
      const settled = jest.fn();
      const typed = Promise.all([write(PASTE), write('ls\r')]);
      void typed.then(settled);
      await turns();
      expect([cloud.sent.length, settled.mock.calls.length]).toEqual([1, 0]);
      first.resolve(TAKEN);
      expect(await typed).toEqual(['written', 'written']);
      expect(cloud.sent.join('') === `${PASTE}ls\r`).toBe(true);

      cloud.sent.length = 0;
      const last = hold();
      const exited = jest.fn();
      cloud.client.subscribe('terminal.exit', exited);
      const closing = Promise.all([write(PASTE), write('ls\r')]);
      await turns();
      await cloud.client.command('terminal.kill', {
        terminalId: CLOUD_TERMINAL,
      });
      await closing;
      expect(exited).toHaveBeenCalledTimes(1);
      last.resolve(REFUSED);
      await turns();
      expect(cloud.sent).toHaveLength(1);
    });

    it('never cuts a character or a mark that opens or closes a paste', async () => {
      await connect();
      const fits = CLOUD_CHUNK - OPENS.length - CLOSES.length;
      for (let over = 0; over <= CLOSES.length; over += 1) {
        cloud.sent.length = 0;
        const first = hold();
        const paste = `${OPENS}${'p'.repeat(fits + over)}${CLOSES}`;
        const typed = Promise.all(['k', paste, 'q'].map((data) => write(data)));
        await turns();
        first.resolve(TAKEN);
        await typed;
        expect(cloud.sent.join('') === `k${paste}q`).toBe(true);
        expect(cloud.sent.at(-1)).toBe(over === 0 ? 'q' : `${CLOSES}q`);
      }
      for (let room = 1; room < OPENS.length; room += 1) {
        cloud.sent.length = 0;
        const first = hold();
        hold().resolve(REFUSED);
        const paste = `${OPENS}ls${CLOSES}`;
        const typed = Promise.all(
          ['k', 'x'.repeat(CLOUD_CHUNK - room), paste].map((data) =>
            write(data),
          ),
        );
        await turns();
        first.resolve(TAKEN);
        expect(await typed).toEqual([
          'written',
          'rejected: refused',
          'written',
        ]);
        expect(cloud.sent.at(-1)).toBe(paste);
      }
      for (const char of ['é', '€', '😀'])
        for (let room = 1; room < Buffer.byteLength(char); room += 1) {
          cloud.sent.length = 0;
          const filler = 'x'.repeat(CLOUD_CHUNK - room);
          expect(await write(`${filler}${char}y`)).toBe('written');
          expect(cloud.sent[0] === filler).toBe(true);
          expect(cloud.sent.slice(1)).toEqual([`${char}y`]);
        }
    });

    it('waits for the connection, and is never sent twice', async () => {
      hold().resolve(REFUSED);
      const typed = write('run\r', 'key-1');
      await turns();
      expect(cloud.sent).toEqual([]);
      opening.resolve();
      expect(await typed).toBe('rejected: refused');
      expect(await write('run\r', 'key-1')).toBe('rejected: refused');
      expect(await write('ls\r', 'key-2')).toBe('written');
      expect(await write('ls\r', 'key-2')).toBe('already_written');
      expect(cloud.sent).toEqual(['run\r', 'ls\r']);
    });
  });
}

export function registerTerminalPaneInputGolden(): void {
  registerCloudTerminalInputGolden();
  it('a terminal pane says that not all input was sent until dismissed, also after it was closed, unless its terminal ended', async () => {
    jest.resetModules();
    const WARNING = "Couldn't send all of your input.";
    const noop = (): void => undefined;
    const listen = (): { dispose(): void } => ({ dispose: noop });
    let onData: (data: string) => void = noop;
    let answer: () => Promise<unknown> = () => Promise.resolve('written');
    let shown = '';
    const { JSDOM } = await import('jsdom');
    const { window } = new JSDOM('<main></main>', {
      pretendToBeVisual: true,
      url: 'https://localhost',
    });
    const { document } = window;
    Object.assign(window, {
      ResizeObserver: class {
        observe = noop;
        unobserve = noop;
        disconnect = noop;
      },
      matchMedia: () => ({
        matches: false,
        addEventListener: noop,
        removeEventListener: noop,
      }),
    });
    const names = [
      ...['document', 'Node', 'Element', 'HTMLElement', 'HTMLButtonElement'],
      ...['HTMLInputElement', 'SVGElement', 'Event', 'MouseEvent'],
      ...['MutationObserver', 'getComputedStyle', 'requestAnimationFrame'],
      ...['cancelAnimationFrame', 'ResizeObserver'],
    ];
    const globals: Record<string, unknown> = {
      window,
      IS_REACT_ACT_ENVIRONMENT: true,
      ...Object.fromEntries(
        names.map((name) => [name, Reflect.get(window, name)]),
      ),
    };
    const saved = Object.keys(globals).map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
    );
    Object.assign(globalThis, globals);
    const instance = {
      term: {
        options: {},
        cols: 80,
        rows: 24,
        open: noop,
        blur: noop,
        loadAddon: noop,
        write: (data: Uint8Array, done?: () => void): void => {
          shown += Buffer.from(data).toString();
          done?.();
        },
        onKey: listen,
        onData: (listener: (data: string) => void): { dispose(): void } => {
          onData = listener;
          return listen();
        },
      },
      fit: { proposeDimensions: noop },
      container: document.createElement('div'),
      disposed: false,
      lastReplayedSeq: -1,
      pendingReplayWrites: 0,
      repaint: null,
      attached: false,
      heldHistory: 'unknown',
      inputDisposable: null,
      outputDisposable: null,
    };
    jest.doMock('@canopy/ui-app/code/terminal/terminal-instances', () => ({
      getOrCreateInstance: (): typeof instance => instance,
      peekInstance: (): typeof instance => instance,
      TERMINAL_BG_COLOR: '#000000',
      TERMINAL_FIND_DECORATIONS: {},
    }));
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { bindTerminalClient } = await import('@canopy/app-state/terminal');
    const { TerminalPane } =
      await import('@canopy/ui-app/code/terminal/TerminalPane');
    const host = document.querySelector('main');
    if (!host) throw new Error('expected a host element');
    const root = createRoot(host);
    const settle = (run: () => void): Promise<void> =>
      act(async () => {
        run();
        await turns();
      });
    const show = (live = true): Promise<void> =>
      settle(() =>
        root.render(
          createElement(TerminalPane, {
            terminalId: 'term-1',
            live,
            restoreOnMount: false,
            readOnlyMessage: null,
            addToChatSelectionHelper: false,
            copySelectionHelper: false,
            focused: false,
            onFocus: noop,
          }),
        ),
      );
    const hide = (): Promise<void> => settle(() => root.render(null));
    const warning = (): string =>
      document.querySelector('[data-testid="terminal-input-error"]')
        ?.textContent ?? '';
    const dismiss = (): Promise<void> =>
      settle(() =>
        document
          .querySelector('button[aria-label="Dismiss terminal input error"]')
          ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true })),
      );
    const writes: string[] = [];
    const command: jest.Mock = jest.fn(
      (name: string, args: { data: string }) => {
        if (name === 'terminal.write') {
          writes.push(args.data);
          return answer();
        }
        return Promise.resolve({
          session: { id: 'term-1', projectId: 'p', worktreeId: 'w' },
          replay: Buffer.from('history'),
          seq: 7,
        });
      },
    );
    const unbind = bindTerminalClient({
      query: jest.fn(),
      command,
      subscribe: () => noop,
    });
    const failAfter = async (leave: () => Promise<void>): Promise<void> => {
      const reply = Promise.withResolvers<unknown>();
      answer = (): Promise<unknown> => reply.promise;
      await settle(() => onData('ls\r'));
      await leave();
      await settle(() => reply.reject(new Error('refused')));
    };
    try {
      await show();
      await settle(() => onData('ls\r'));
      expect(shown).toBe('history');
      expect(warning()).toBe('');
      const limit = 4 * 1024 * 1024;
      const fits =
        OPENS +
        '😀'.repeat((limit - OPENS.length - CLOSES.length) / 4) +
        CLOSES;
      const interrupt = '\u0003';
      writes.length = 0;
      await settle(() => {
        onData(fits);
        onData(fits.slice(0, -CLOSES.length) + 'x' + CLOSES);
        onData('a'.repeat(limit + 1));
        onData(interrupt);
      });
      expect(writes).toHaveLength(2);
      expect(writes[0] === fits).toBe(true);
      expect(writes[1]).toBe(interrupt);
      expect(warning()).toMatch(/paste smaller/i);
      await dismiss();
      expect(warning()).toBe('');

      await failAfter(turns);
      expect(warning()).toContain(WARNING);
      await dismiss();
      expect(warning()).toBe('');

      await failAfter(hide);
      await show();
      expect(warning()).toContain(WARNING);
      await show(false);
      expect(warning()).toBe('');
      await show();
      await dismiss();
      await failAfter(() => show(false));
      expect(warning()).toBe('');
      await show();
      await dismiss();
      await failAfter(async () => {
        await hide();
        instance.disposed = true;
      });
      instance.disposed = false;
      await show();
      expect(warning()).toBe('');
    } finally {
      act(() => root.unmount());
      unbind();
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
      window.close();
      jest.dontMock('@canopy/ui-app/code/terminal/terminal-instances');
      jest.resetModules();
    }
  });
}
