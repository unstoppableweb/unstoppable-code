import {
  CoreCoworkRequestError,
  type CanopyCoreRelayLikeReply,
  type CoreCoworkStream,
  type DurableTerminalConnection,
} from '@canopy/app-state/core-cowork';
import { createCloudTerminalPersistence } from '../../persistence/cloud-terminal-persistence';
import { createCloudTerminalRuntime } from '../cloud-terminal-runtime';
import type { CloudTerminalApi } from '../sandbox-terminal-api';
import { createConversationV2AccountLifecycle } from '@/lib/cloud-client/conversation-v2-account-lifecycle';
import {
  closeWebCoreConnectionLater,
  webCoreSignOutBinding,
} from '@/components/chat/use-web-core-connection';

// Cloud terminals on the browser's web core connection (CAN-6094): a shell
// keeps running across a page reload, and the next page reattaches to it
// from where its saved history ends. The web core here is one in-memory
// durable terminal served through the connection's invoker contract (the
// transport itself is the CAN-6091 golden); the runtime and its terminal
// history are the production ones.

const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };
const CHAT = 'chat-1';
const EPOCH = 'daemon-epoch-1';

/** One durable terminal, as the web core serves it. */
class FakeWebCore {
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  /** The output as a binary string: one character per byte. */
  private output = '';
  private exit: { code: number | null; signal: string | null } | null = null;
  private exists = false;
  private changed: () => void = () => {};
  private held: Promise<void> | null = null;

  /** One page's connection; closing it ends its calls and streams at once. */
  link(): DurableTerminalConnection & { close(): Promise<void> } {
    const controller = new AbortController();
    const { signal } = controller;
    return {
      signal,
      invoker: {
        request: (method, params) => this.request(method, params, signal),
        openStream: (method, params) => this.openStream(method, params, signal),
      },
      close: () => {
        controller.abort();
        this.wake();
        return Promise.resolve();
      },
    };
  }

  /** The shell prints. */
  print(text: string): void {
    this.printBytes(new TextEncoder().encode(text));
  }

  printBytes(bytes: Uint8Array): void {
    this.output += String.fromCharCode(...bytes);
    this.wake();
  }

  /** The shell exits. */
  end(code: number): void {
    this.exit = { code, signal: null };
    this.wake();
  }

  /** Writes wait until the returned release, as a slow write would. */
  holdWrites(): () => void {
    let release = (): void => {};
    this.held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      this.held = null;
      release();
    };
  }

  /** The sandbox dropped the terminal. */
  forget(): void {
    this.exists = false;
  }

  callsOf(method: string): Record<string, unknown>[] {
    return this.calls
      .filter((call) => call.method === method)
      .map((call) => call.params);
  }

  private wake(): void {
    const changed = this.changed;
    this.changed = () => {};
    changed();
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<CanopyCoreRelayLikeReply> {
    if (signal.aborted)
      return { ok: false, error: { ...NOT_FOUND, kind: 'cancelled' } };
    this.calls.push({ method, params });
    if (method === 'worker.filesystem.roots.list')
      return {
        ok: true,
        value: {
          roots: [{ fileRootId: 'root-1', name: 'repo', kind: 'git-repo' }],
        },
      };
    if (method === 'worker.terminal.create') {
      this.exists = true;
      return { ok: true, value: this.terminal() };
    }
    if (!this.exists) return { ok: false, error: NOT_FOUND };
    if (method === 'worker.terminal.write') {
      await this.held;
      // The shell echoes what it is sent.
      this.output += atob(String(params.input));
      this.wake();
      return {
        ok: true,
        value: { acceptedBytes: 1, outputOffset: this.output.length },
      };
    }
    if (method === 'worker.terminal.kill') this.end(129);
    return { ok: true, value: this.terminal() };
  }

  private openStream(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<CoreCoworkStream> {
    this.calls.push({ method, params });
    if (!this.exists)
      return Promise.reject(new CoreCoworkRequestError(NOT_FOUND));
    let at = Number(params.fromOffset);
    let exitSent = false;
    let closed = false;
    const next = async (): Promise<
      { done: true } | { done: false; value: unknown }
    > => {
      for (;;) {
        if (closed || signal.aborted) return { done: true };
        if (this.output.length > at) {
          const fromOffset = at;
          at = this.output.length;
          return {
            done: false,
            value: {
              kind: 'item',
              cursor: { daemonEpoch: EPOCH, sequence: at * 2 },
              item: {
                terminalId: 'terminal-1',
                fromOffset,
                toOffset: at,
                data: btoa(this.output.slice(fromOffset)),
                encoding: 'base64',
                truncatedBefore: false,
                exit: null,
              },
            },
          };
        }
        if (this.exit && !exitSent) {
          exitSent = true;
          return {
            done: false,
            value: {
              kind: 'item',
              cursor: { daemonEpoch: EPOCH, sequence: at * 2 + 1 },
              item: {
                terminalId: 'terminal-1',
                fromOffset: at,
                toOffset: at,
                data: '',
                encoding: 'utf8',
                truncatedBefore: false,
                exit: this.exit,
              },
            },
          };
        }
        if (exitSent) {
          closed = true;
          return {
            done: false,
            value: {
              kind: 'end',
              cursor: { daemonEpoch: EPOCH, sequence: at * 2 + 1 },
              outcome: 'completed',
              error: null,
            },
          };
        }
        await new Promise<void>((resolve) => {
          const previous = this.changed;
          this.changed = () => {
            previous();
            resolve();
          };
        });
      }
    };
    return Promise.resolve({
      next,
      close: () => {
        closed = true;
        this.wake();
        return Promise.resolve();
      },
    });
  }

  private terminal(): Record<string, unknown> {
    return {
      terminalId: 'terminal-1',
      scope: { chatId: CHAT },
      state: this.exit ? 'exited' : 'running',
      cwdRootId: 'root-1',
      cwdRelativePath: '',
      cols: 80,
      rows: 24,
      exitCode: this.exit?.code ?? null,
      signal: null,
      outputOffset: this.output.length,
      profileId: null,
      initialCommand: null,
    };
  }
}

const NOT_FOUND = {
  kind: 'not_found',
  message: 'No such terminal.',
  code: 'worker.terminal.notFound',
  retry: { kind: 'never' },
} as const;

function sandboxApi(): CloudTerminalApi & { mints: number } {
  const api = {
    mints: 0,
    mint: () => {
      api.mints += 1;
      return Promise.resolve({
        url: 'wss://sandbox.test/pty',
        token: 'pty-token',
        cwd: '/workspace',
      });
    },
    keepalive: () =>
      Promise.resolve({
        sandboxId: 'sandbox-1',
        sandboxKey: 'sandbox-key',
        sandboxStatus: 'running',
        running: true,
        honoured: true,
        extended: true,
        expiresAt: null,
        sessionCapAt: null,
        activityWindowMs: 60_000,
      }),
  };
  return api;
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** One page: a runtime and connection over the shared terminal history. */
function page(
  core: FakeWebCore | undefined,
  store: ReturnType<typeof createCloudTerminalPersistence>,
  api = sandboxApi(),
) {
  const link = core?.link();
  let gone = false;
  const runtime = createCloudTerminalRuntime({
    accountKey: 'account-1',
    api,
    // A reloaded page's code stops: nothing it does after is saved.
    persistence: {
      ...store,
      putTerminal: (record) =>
        gone ? Promise.resolve() : store.putTerminal(record),
    },
    ...(link ? { durableTerminals: () => link } : {}),
  });
  /**
   * A hard reload: no React cleanup runs, so nothing is disposed. It waits
   * out the save timer first, as the page's pagehide flush does in a browser.
   */
  const reload = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    gone = true;
    await link?.close();
  };
  const seen = { output: '', events: [] as string[] };
  const decoder = new TextDecoder();
  runtime.subscribe('terminal.output', (event) => {
    const text = decoder.decode(event.data, { stream: true });
    seen.output += text;
    seen.events.push(`output:${text}`);
  });
  runtime.subscribe('terminal.running-changed', (event) => {
    seen.events.push(
      `running:${String(event.running)}:${String(event.processName)}`,
    );
  });
  runtime.subscribe('terminal.exit', (event) => {
    seen.events.push(`exit:${String(event.exitCode)}:${String(event.signal)}`);
  });
  return { runtime, seen, api, link, reload };
}

const pages: ReturnType<typeof page>[] = [];
const open = (...args: Parameters<typeof page>): ReturnType<typeof page> => {
  const opened = page(...args);
  pages.push(opened);
  return opened;
};

afterEach(() => {
  for (const { runtime } of pages.splice(0)) runtime.dispose();
});

async function startShell(
  core: FakeWebCore,
  persistence: ReturnType<typeof createCloudTerminalPersistence>,
) {
  const first = open(core, persistence);
  const session = await first.runtime.spawn({
    ...SCOPE,
    chatId: CHAT,
    cols: 100,
    rows: 30,
  });
  core.print('hello\r\n$ ');
  await waitFor(() => first.seen.output === 'hello\r\n$ ');
  return { first, session };
}

describe('cloud terminals on the web core (CAN-6094)', () => {
  it('reattaches after a reload with only the output it missed, and keeps working', async () => {
    const core = new FakeWebCore();
    const persistence = createCloudTerminalPersistence({
      indexedDB: undefined,
    });
    const { first, session } = await startShell(core, persistence);
    expect(core.callsOf('worker.terminal.create')).toEqual([
      expect.objectContaining({ cols: 100, rows: 30, kind: 'interactive' }),
    ]);

    // A reload: the shell keeps running.
    await first.reload();
    expect(core.callsOf('worker.terminal.kill')).toEqual([]);
    core.print('built\r\n$ ');

    const second = open(core, persistence);
    const state = await second.runtime.getWorktreeState(SCOPE);
    expect(state.liveTerminalIds).toEqual([session.id]);
    expect(state.terminals[0]?.scrollbackLines.join('\n')).toContain('hello');

    // From where the saved history ends: nothing is replayed twice.
    await waitFor(() => second.seen.output === 'built\r\n$ ');
    expect(core.callsOf('worker.terminal.attach').at(-1)).toMatchObject({
      terminalId: 'terminal-1',
      fromOffset: 'hello\r\n$ '.length,
    });
    expect(second.api.mints).toBe(0);

    // The pane's size reaches the reattached shell, and input works.
    await second.runtime.resize({
      terminalId: session.id,
      cols: 120,
      rows: 40,
    });
    await second.runtime.write({ terminalId: session.id, data: 'ls\r' });
    await waitFor(() => second.seen.output.endsWith('ls\r'));
    expect(core.callsOf('worker.terminal.resize').at(-1)).toMatchObject({
      cols: 120,
      rows: 40,
    });

    // The exit follows the final output and is not output itself.
    core.print('bye\r\n');
    core.end(3);
    await waitFor(() => second.seen.events.some((e) => e.startsWith('exit')));
    expect(second.seen.events.slice(-2)).toEqual([
      'output:bye\r\n',
      'exit:3:null',
    ]);
    expect(
      (await second.runtime.getWorktreeState(SCOPE)).liveTerminalIds,
    ).toEqual([]);
  });

  it('sends an Enter before the keys typed after it', async () => {
    const core = new FakeWebCore();
    const persistence = createCloudTerminalPersistence({
      indexedDB: undefined,
    });
    const { first, session } = await startShell(core, persistence);
    // A slow write: the keys typed meanwhile queue behind it.
    const release = core.holdWrites();
    for (const data of ['r', 'e', 'a', 'd', '\r', 'o', 'k', '\r'])
      await first.runtime.write({ terminalId: session.id, data });
    release();
    await waitFor(() => first.seen.output.endsWith('read\rok\r'));
    // A shell switches its terminal mode after reading a line: keys sent
    // with the Enter would be read in the old mode, unechoed and untranslated.
    expect(
      core
        .callsOf('worker.terminal.write')
        .map((call) => atob(String(call.input))),
    ).toEqual(['r', 'ead\r', 'ok\r']);
  });

  it('keeps the saved history read-only when the shell is gone after a reload', async () => {
    const core = new FakeWebCore();
    const persistence = createCloudTerminalPersistence({
      indexedDB: undefined,
    });
    const { first, session } = await startShell(core, persistence);
    await first.reload();
    core.forget();

    const second = open(core, persistence);
    await second.runtime.getWorktreeState(SCOPE);
    await waitFor(() => second.seen.events.length > 0);
    expect(second.seen.events).toEqual(['exit:null:app-quit']);
    const state = await second.runtime.getWorktreeState(SCOPE);
    expect(state.liveTerminalIds).toEqual([]);
    expect(state.terminals).toEqual([
      expect.objectContaining({
        session: expect.objectContaining({ id: session.id }),
        signal: 'app-quit',
      }),
    ]);
    expect(state.terminals[0]?.scrollbackLines.join('\n')).toContain('hello');
  });

  it('kills the shell on sign-out, before the connection closes', async () => {
    const core = new FakeWebCore();
    const persistence = createCloudTerminalPersistence({
      indexedDB: undefined,
    });
    const { first } = await startShell(core, persistence);
    const lifecycle = createConversationV2AccountLifecycle({
      BroadcastChannel: class {
        onmessage = null;
        postMessage(): void {}
        close(): void {}
      },
      createPersistence: () => ({
        revokeAccount: () => Promise.resolve(),
        close: () => undefined,
      }),
      createTerminalPersistence: () => persistence,
    });
    // As /chat registers them: the connection first, then the terminals.
    if (!first.link) throw new Error('The page has no connection.');
    lifecycle.register(
      'account-1',
      'auth-1',
      webCoreSignOutBinding(first.link),
    );
    lifecycle.register('account-1', 'auth-1', first.runtime);
    await lifecycle.revoke('account-1', 'auth-1');
    lifecycle.dispose();
    expect(core.callsOf('worker.terminal.kill')).toEqual([
      expect.objectContaining({ terminalId: 'terminal-1' }),
    ]);
  });

  it('kills the shell when the page leaves /chat inside the app', async () => {
    const core = new FakeWebCore();
    const persistence = createCloudTerminalPersistence({
      indexedDB: undefined,
    });
    const { first } = await startShell(core, persistence);
    if (!first.link) throw new Error('The page has no connection.');
    // /chat's cleanups in hook order: the connection's first, then the
    // terminal runtime's, in one tick.
    void closeWebCoreConnectionLater(first.link);
    first.runtime.dispose();
    await waitFor(() => core.callsOf('worker.terminal.kill').length > 0);
    expect(core.callsOf('worker.terminal.kill')).toEqual([
      expect.objectContaining({ terminalId: 'terminal-1' }),
    ]);
  });

  it('keeps command tracking on after a reload', async () => {
    const core = new FakeWebCore();
    const persistence = createCloudTerminalPersistence({
      indexedDB: undefined,
    });
    const { first } = await startShell(core, persistence);
    // The shell draws its first prompt, which arms command tracking.
    core.print('\x1b]133;D;0\x07\x1b]133;A\x07$ ');
    await waitFor(() => first.seen.output.endsWith('$ '));
    await first.reload();

    const second = open(core, persistence);
    await second.runtime.getWorktreeState(SCOPE);
    core.print('\x1b]133;C;make\x07');
    await waitFor(() => second.seen.events.includes('running:true:make'));
    core.print('done\r\n\x1b]133;D;0\x07');
    await waitFor(() => second.seen.events.includes('running:false:make'));
  });

  it('delivers a character split across a reload whole', async () => {
    const core = new FakeWebCore();
    const persistence = createCloudTerminalPersistence({
      indexedDB: undefined,
    });
    const { first } = await startShell(core, persistence);
    const euro = new TextEncoder().encode('€');
    core.printBytes(euro.subarray(0, 2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await first.reload();

    const second = open(core, persistence);
    await second.runtime.getWorktreeState(SCOPE);
    core.printBytes(euro.subarray(2));
    await waitFor(() => second.seen.output.length > 0);
    expect(second.seen.output).toBe('€');
  });

  it('does not reattach without the web core terminals', async () => {
    const core = new FakeWebCore();
    const persistence = createCloudTerminalPersistence({
      indexedDB: undefined,
    });
    const { first } = await startShell(core, persistence);
    await first.reload();
    const attaches = core.callsOf('worker.terminal.attach').length;

    const second = open(undefined, persistence);
    const state = await second.runtime.getWorktreeState(SCOPE);
    expect(state.liveTerminalIds).toEqual([]);
    expect(state.terminals[0]?.signal).toBe('app-quit');
    expect(core.callsOf('worker.terminal.attach')).toHaveLength(attaches);
  });
});
