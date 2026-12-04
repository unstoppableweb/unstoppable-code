import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import {
  CoreCoworkRequestError,
  type CanopyCoreRelayLikeReply,
  type CoreCoworkStream,
  type DurableTerminalConnection,
} from '@canopy/app-state/core-cowork';
import { createCloudTerminalPersistence } from '../../persistence/cloud-terminal-persistence';
import { createCloudTerminalRuntime } from '../cloud-terminal-runtime';
import { CLOUD_SESSION_TERMINAL_KEEPALIVE_INTERVAL_MS } from '@canopy/protocol/cloud-session';
import { type CloudTerminalApi } from '../sandbox-terminal-api';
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
  readonly calls: {
    method: string;
    params: Record<string, unknown>;
    headers?: Readonly<Record<string, string>>;
  }[] = [];
  /** When set, a create is refused with it (CAN-6924). */
  refuseCreate: CanopyErrorPayload | null = null;
  /** When set, a roots list answers only once it settles. */
  rootsGate: Promise<void> | null = null;
  /** When set, a create answers only once it settles. */
  createGate: Promise<void> | null = null;
  /** A keepalive answers the sandbox asleep, as a stale binding does mid-wake. */
  keepaliveAsleep = false;
  /** A keepalive fails without saying the sandbox is asleep. */
  keepaliveFails = false;
  /** A keepalive answers the handler's refusal: the caller lost access. */
  keepaliveDenied = false;
  /**
   * A rebuild left the chat bound to a retired sandbox whose replacement
   * sleeps: only a waking create moves it, so until then the roots list and
   * a create without wake are refused as asleep.
   */
  retiredBinding = false;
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
        request: (method, params, options) =>
          this.request(method, params, signal, options?.headers),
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
    headers?: Readonly<Record<string, string>>,
  ): Promise<CanopyCoreRelayLikeReply> {
    if (signal.aborted)
      return { ok: false, error: { ...NOT_FOUND, kind: 'cancelled' } };
    this.calls.push({ method, params, ...(headers ? { headers } : {}) });
    if (method === 'worker.terminal.keepalive' && this.keepaliveDenied)
      return {
        ok: false,
        error: {
          kind: 'not_found',
          message: 'The terminal or chat was not found.',
          code: 'worker.terminal.notFound',
          retry: { kind: 'never' },
        },
      };
    if (method === 'worker.terminal.keepalive')
      return this.keepaliveAsleep
        ? { ok: false, error: sleeping('SANDBOX_NOT_READY', true) }
        : this.keepaliveFails
          ? {
              ok: false,
              error: {
                kind: 'unavailable',
                message: 'The keepalive failed.',
                retry: { kind: 'same_request' },
              },
            }
          : { ok: true, value: KEEPALIVE };
    if (method === 'worker.filesystem.roots.list' && this.rootsGate)
      await this.rootsGate;
    if (
      this.retiredBinding &&
      (method === 'worker.filesystem.roots.list' ||
        (method === 'worker.terminal.create' && params.wake !== true))
    )
      return { ok: false, error: sleeping('SANDBOX_NOT_READY', true) };
    if (method === 'worker.filesystem.roots.list')
      return {
        ok: true,
        value: {
          roots: [{ fileRootId: 'root-1', name: 'repo', kind: 'git-repo' }],
        },
      };
    if (method === 'worker.terminal.create') {
      if (this.createGate) await this.createGate;
      if (this.refuseCreate) return { ok: false, error: this.refuseCreate };
      this.retiredBinding = false;
      this.exit = null;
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

const KEEPALIVE = {
  sandboxId: 'sandbox-1',
  sandboxKey: 'sandbox-key',
  sandboxStatus: 'running',
  running: true,
  honoured: true,
  extended: true,
  expiresAt: null,
  sessionCapAt: null,
  activityWindowMs: 60_000,
};

/** The web core's refusal of a call to a sleeping sandbox, with REST's code. */
function sleeping(cloudCode: string, wakeAllowed: boolean): CanopyErrorPayload {
  return {
    kind: 'failed_precondition',
    message: 'The sandbox is asleep.',
    details: { reason: 'sandbox_sleeping', wakeAllowed, cloudCode },
    retry: { kind: 'after_refresh', resource: 'worker.terminal' },
  };
}

const NOT_FOUND = {
  kind: 'not_found',
  message: 'No such terminal.',
  code: 'worker.terminal.notFound',
  retry: { kind: 'never' },
} as const;

function sandboxApi(): CloudTerminalApi & {
  mints: number;
  keepalives: number;
} {
  const api = {
    mints: 0,
    keepalives: 0,
    mint: () => {
      api.mints += 1;
      return Promise.resolve({
        url: 'wss://sandbox.test/pty',
        token: 'pty-token',
        cwd: '/workspace',
      });
    },
    keepalive: () => {
      api.keepalives += 1;
      return Promise.resolve(KEEPALIVE);
    },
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
  timers: { readonly setTimeout?: typeof globalThis.setTimeout } = {},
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
    ...timers,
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

describe('durable cloud terminals without the terminal mint (CAN-6924)', () => {
  const persistence = () =>
    createCloudTerminalPersistence({ indexedDB: undefined });

  it("starts and restarts a shell at the chat's first file root with no mint, keeping it up over the web core", async () => {
    const core = new FakeWebCore();
    const { first, session } = await startShell(core, persistence());
    // Where the shell starts is the web core's choice: the chat's first root.
    expect(core.callsOf('worker.terminal.create')).toEqual([
      expect.objectContaining({ cwdRootId: 'root-1', cwdRelativePath: '' }),
    ]);
    expect(session.cwd).toBe('');
    core.end(0);
    await waitFor(() => first.seen.events.some((e) => e.startsWith('exit')));
    await first.runtime.restore({
      terminalId: session.id,
      cols: 80,
      rows: 24,
      fallbackChatId: CHAT,
    });
    expect(core.callsOf('worker.terminal.create')).toEqual([
      expect.objectContaining({ cwdRootId: 'root-1', cwdRelativePath: '' }),
      expect.objectContaining({ cwdRootId: 'root-1', cwdRelativePath: '' }),
    ]);
    expect(first.api.mints).toBe(0);
    await waitFor(() => core.callsOf('worker.terminal.keepalive').length > 0);
    expect(core.callsOf('worker.terminal.keepalive')[0]).toEqual({
      scope: { chatId: CHAT },
      idleMs: expect.any(Number),
    });
    expect(first.api.keepalives).toBe(0);
  });

  it("wakes the sandbox through the chat's next shell, with the wake proof", async () => {
    const core = new FakeWebCore();
    const { runtime, api } = open(core, persistence());
    await runtime.wake(CHAT);
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'waking' });
    await runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    await runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    const creates = core.calls.filter(
      (call) => call.method === 'worker.terminal.create',
    );
    expect(creates[0]).toMatchObject({
      params: { wake: true },
      headers: { 'x-canopy-wake': '1' },
    });
    // The web core picks a waking shell's root; the lookup never wakes.
    expect(creates[0]?.params.cwdRootId).toBeUndefined();
    expect(core.callsOf('worker.filesystem.roots.list')).toEqual([
      { scope: { chatId: CHAT } },
    ]);
    // Only the next shell wakes.
    expect(creates[1]?.params).toMatchObject({ cwdRootId: 'root-1' });
    expect(creates[1]?.params.wake).toBeUndefined();
    expect(creates[1]?.headers).toBeUndefined();
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
    expect(api.mints).toBe(0);
  });

  it('shows an unfunded or rate-limited start as that state, not a lost connection', async () => {
    const core = new FakeWebCore();
    const { runtime } = open(core, persistence());
    core.refuseCreate = {
      kind: 'failed_precondition',
      message: 'Add credits to wake this worktree.',
      code: 'worker.terminal.invalidState',
      details: { reason: 'insufficient_credits' },
      retry: { kind: 'after_refresh', resource: 'worker.terminal' },
    };
    await expect(
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 }),
    ).rejects.toBeDefined();
    expect(runtime.sandboxState(CHAT)).toEqual({
      kind: 'insufficient-balance',
      message: 'Add credits to wake this worktree.',
    });
    core.refuseCreate = {
      kind: 'resource_exhausted',
      message: 'Too many terminal requests.',
      details: { reason: 'rate_limited', retryAfterSeconds: 30 },
      retry: { kind: 'same_idempotency_key' },
    };
    await expect(
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 }),
    ).rejects.toBeDefined();
    expect(runtime.sandboxState(CHAT)).toEqual({
      kind: 'rate-limited',
      retryAfterSeconds: 30,
    });
  });

  it('shows a failed or missing sandbox as the mint does, not as asleep', async () => {
    const core = new FakeWebCore();
    const { runtime } = open(core, persistence());
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    core.refuseCreate = sleeping('SANDBOX_MATERIALIZATION_FAILED', false);
    await expect(spawn()).rejects.toBeDefined();
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'failed' });
    core.refuseCreate = sleeping('SANDBOX_NOT_READY', false);
    await expect(spawn()).rejects.toBeDefined();
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'no-sandbox' });
    core.refuseCreate = sleeping('SANDBOX_SESSION_EXPIRED', false);
    await expect(spawn()).rejects.toBeDefined();
    expect(runtime.sandboxState(CHAT)).toEqual({
      kind: 'sleeping',
      wakeAllowed: false,
    });
  });

  it('settles a wake whose shell never starts, offering a retry', async () => {
    const core = new FakeWebCore();
    const { runtime } = open(core, persistence());
    await runtime.wake(CHAT);
    core.refuseCreate = {
      kind: 'internal',
      message: 'Lost.',
      retry: { kind: 'never' },
    };
    await expect(
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 }),
    ).rejects.toBeDefined();
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'unreachable' });
  });

  it('wakes a chat whose binding a rebuild retired through its create alone, naming no root', async () => {
    const core = new FakeWebCore();
    core.retiredBinding = true;
    const { runtime } = open(core, persistence());
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    await expect(spawn()).rejects.toBeDefined();
    expect(runtime.sandboxState(CHAT)).toEqual({
      kind: 'sleeping',
      wakeAllowed: true,
    });
    const looked = core.callsOf('worker.filesystem.roots.list').length;
    await runtime.wake(CHAT);
    await spawn();
    // The waking shell looks no root up: its create is the only wake.
    expect(core.callsOf('worker.filesystem.roots.list')).toHaveLength(looked);
    const creates = core.calls.filter(
      (call) => call.method === 'worker.terminal.create',
    );
    expect(creates).toEqual([
      expect.objectContaining({
        params: expect.not.objectContaining({ cwdRootId: expect.anything() }),
        headers: { 'x-canopy-wake': '1' },
      }),
    ]);
    expect(creates[0]?.params.wake).toBe(true);
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
  });

  it('drops a wake that no shell followed: no later shell wakes, and Retry shows', async () => {
    const core = new FakeWebCore();
    const { runtime } = open(core, persistence());
    const abandon = await runtime.wake(CHAT);
    // The recovery that asked for it ended before starting a shell.
    expect(abandon).toBeInstanceOf(Function);
    abandon?.();
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'unreachable' });
    await runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    const [create] = core.calls.filter(
      (call) => call.method === 'worker.terminal.create',
    );
    expect(create?.params.wake).toBeUndefined();
    expect(create?.headers).toBeUndefined();
  });

  it("keeps a wake a shell took: only an untaken one's own abandon drops it", async () => {
    const core = new FakeWebCore();
    const { runtime } = open(core, persistence());
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    const first = await runtime.wake(CHAT);
    const second = await runtime.wake(CHAT);
    expect(first).toBeInstanceOf(Function);
    // An earlier recovery's abandon leaves a later wake of the chat alone.
    first?.();
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'waking' });
    let answer = (): void => undefined;
    core.createGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const spawned = spawn();
    await waitFor(() => core.callsOf('worker.terminal.create').length > 0);
    // The shell took the wake and its create is still out: its recovery's
    // abandon changes nothing.
    second?.();
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'waking' });
    answer();
    await spawned;
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
    const creates = core.calls.filter(
      (call) => call.method === 'worker.terminal.create',
    );
    expect(creates.map((call) => call.params.wake)).toEqual([true]);
  });

  it('settles a wake whose shell is closed before its create answers, offering a retry', async () => {
    const core = new FakeWebCore();
    let answer = (): void => undefined;
    core.createGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { runtime } = open(core, persistence());
    const abandon = await runtime.wake(CHAT);
    const spawned = runtime
      .spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 })
      .catch(() => undefined);
    await waitFor(() => core.callsOf('worker.terminal.create').length > 0);
    const [terminalId] = (await runtime.getWorktreeState(SCOPE))
      .liveTerminalIds;
    if (terminalId === undefined) throw new Error('no pending terminal');
    // The user closes the panel while the waking create is out.
    await runtime.kill({ terminalId });
    abandon?.();
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'unreachable' });
    answer();
    await spawned;
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'unreachable' });
  });

  it("leaves a newer wake standing when an older wake's shell is closed before it opens", async () => {
    const core = new FakeWebCore();
    let answer = (): void => undefined;
    core.createGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { runtime } = open(core, persistence());
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    await runtime.wake(CHAT);
    const first = spawn().catch(() => undefined);
    await waitFor(() => core.callsOf('worker.terminal.create').length > 0);
    const [terminalId] = (await runtime.getWorktreeState(SCOPE))
      .liveTerminalIds;
    if (terminalId === undefined) throw new Error('no pending terminal');
    // Another recovery wakes the chat again, then the first shell is closed.
    await runtime.wake(CHAT);
    await runtime.kill({ terminalId });
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'waking' });
    core.createGate = null;
    answer();
    await first;
    // The newer wake goes with the next shell.
    await spawn();
    const creates = core.calls.filter(
      (call) => call.method === 'worker.terminal.create',
    );
    expect(creates.map((call) => call.params.wake)).toEqual([true, true]);
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
  });

  it("keeps a newer wake's waking state when an older wake's shell is refused (CAN-6924)", async () => {
    const core = new FakeWebCore();
    let answer = (): void => undefined;
    core.createGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { runtime } = open(core, persistence());
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    await runtime.wake(CHAT);
    const first = spawn().catch(() => undefined);
    await waitFor(() => core.callsOf('worker.terminal.create').length > 0);
    // Another panel wakes the chat again while the first create is out.
    await runtime.wake(CHAT);
    core.refuseCreate = {
      kind: 'failed_precondition',
      message: 'Add credits to wake this worktree.',
      code: 'worker.terminal.invalidState',
      details: { reason: 'insufficient_credits' },
      retry: { kind: 'after_refresh', resource: 'worker.terminal' },
    };
    answer();
    await first;
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'waking' });
    // The newer wake's shell decides the chat's state.
    core.createGate = null;
    core.refuseCreate = null;
    await spawn();
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
  });

  it("stays ready when an older wake's shell opens and the newer wake is then dropped (CAN-6924)", async () => {
    const core = new FakeWebCore();
    let answer = (): void => undefined;
    core.createGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { runtime } = open(core, persistence());
    await runtime.wake(CHAT);
    const first = runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    await waitFor(() => core.callsOf('worker.terminal.create').length > 0);
    const abandon = await runtime.wake(CHAT);
    answer();
    await first;
    // The open proves the sandbox up, newer wake or not.
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
    abandon?.();
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
  });

  it("stays ready when an older wake's shell is refused after a newer wake's shell opened (CAN-6924)", async () => {
    const core = new FakeWebCore();
    let answer = (): void => undefined;
    core.createGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { runtime } = open(core, persistence());
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    await runtime.wake(CHAT);
    const first = spawn().catch(() => undefined);
    await waitFor(() => core.callsOf('worker.terminal.create').length > 0);
    // Another panel wakes the chat again, and its shell opens first.
    await runtime.wake(CHAT);
    core.createGate = null;
    await spawn();
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
    core.refuseCreate = {
      kind: 'failed_precondition',
      message: 'Add credits to wake this worktree.',
      code: 'worker.terminal.invalidState',
      details: { reason: 'insufficient_credits' },
      retry: { kind: 'after_refresh', resource: 'worker.terminal' },
    };
    answer();
    await first;
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
  });

  it('leaves the state to a later wake when an earlier non-waking shell is refused (CAN-6924)', async () => {
    const core = new FakeWebCore();
    let answer = (): void => undefined;
    core.createGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { runtime } = open(core, persistence());
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    const first = spawn().catch(() => undefined);
    await waitFor(() => core.callsOf('worker.terminal.create').length > 0);
    // The chat is woken after that create went out, and its shell opens.
    await runtime.wake(CHAT);
    core.createGate = null;
    await spawn();
    expect(
      core.callsOf('worker.terminal.create').map((params) => params.wake),
    ).toEqual([undefined, true]);
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
    core.refuseCreate = {
      kind: 'failed_precondition',
      message: 'Add credits to wake this worktree.',
      code: 'worker.terminal.invalidState',
      details: { reason: 'insufficient_credits' },
      retry: { kind: 'after_refresh', resource: 'worker.terminal' },
    };
    answer();
    await first;
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
  });

  it("stays ready when a shell started during a wake is refused asleep after the wake's shell opened (CAN-6924)", async () => {
    const core = new FakeWebCore();
    const gate = () => {
      let release = (): void => undefined;
      core.createGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    };
    const { runtime } = open(core, persistence());
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    await runtime.wake(CHAT);
    // Panel 1's create takes the wake and is held.
    const openWaking = gate();
    const waking = spawn();
    await waitFor(() => core.callsOf('worker.terminal.create').length === 1);
    // Panel 2 starts a shell while the wake is out: it does not wake.
    const answerSecond = gate();
    const second = spawn().catch(() => undefined);
    await waitFor(() => core.callsOf('worker.terminal.create').length === 2);
    expect(
      core.callsOf('worker.terminal.create').map((params) => params.wake),
    ).toEqual([true, undefined]);
    openWaking();
    await waking;
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
    // Panel 2's create was read before the wake landed, so it answers asleep.
    core.refuseCreate = sleeping('SANDBOX_NOT_READY', true);
    answerSecond();
    await second;
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
  });

  it("keeps a newer wake's refused cause on its own shell after an older wake's shell opened (CAN-6924)", async () => {
    const core = new FakeWebCore();
    const gate = () => {
      let release = (): void => undefined;
      core.createGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    };
    const { runtime } = open(core, persistence());
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    // Panel 1 takes wake A and is held; panel 2 wakes B and is held.
    await runtime.wake(CHAT);
    const openFirst = gate();
    const first = spawn();
    await waitFor(() => core.callsOf('worker.terminal.create').length === 1);
    await runtime.wake(CHAT);
    const answerSecond = gate();
    const second = spawn().then(
      () => null,
      (error: unknown) => error,
    );
    await waitFor(() => core.callsOf('worker.terminal.create').length === 2);
    expect(
      core.callsOf('worker.terminal.create').map((params) => params.wake),
    ).toEqual([true, true]);
    openFirst();
    await first;
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
    core.refuseCreate = {
      kind: 'resource_exhausted',
      message: 'Too many terminal requests.',
      details: { reason: 'rate_limited', retryAfterSeconds: 30 },
      retry: { kind: 'same_idempotency_key' },
    };
    answerSecond();
    // The chat stays ready; panel 2 still learns why its shell did not start.
    expect(await second).toMatchObject({
      name: 'CloudTerminalUnavailableError',
      kind: 'rate-limited',
      retryAfterSeconds: 30,
    });
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
  });

  it('settles a wake whose restart fails its lifetime check, once its recovery ends', async () => {
    const core = new FakeWebCore();
    const { first, session } = await startShell(core, persistence());
    core.end(0);
    await waitFor(() => first.seen.events.some((e) => e.startsWith('exit')));
    const abandon = await first.runtime.wake(CHAT);
    const restored = first.runtime
      .restore({
        terminalId: session.id,
        cols: 80,
        rows: 24,
        fallbackChatId: CHAT,
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    // Closed while the restart is out: it starts no shell.
    await first.runtime.kill({ terminalId: session.id });
    expect(await restored).toBeInstanceOf(Error);
    abandon?.();
    expect(first.runtime.sandboxState(CHAT)).toEqual({ kind: 'unreachable' });
    // The dropped wake goes with no later shell.
    await first.runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    const creates = core.calls.filter(
      (call) => call.method === 'worker.terminal.create',
    );
    expect(creates.at(-1)?.params.wake).toBeUndefined();
  });

  it('sends no waking create again once its terminal is disposed during the retry backoff', async () => {
    const core = new FakeWebCore();
    core.refuseCreate = {
      kind: 'unavailable',
      message: 'The chat sandbox is unavailable.',
      retry: { kind: 'same_request' },
    };
    const { runtime } = open(core, persistence());
    await runtime.wake(CHAT);
    const spawned = runtime
      .spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 })
      .catch(() => undefined);
    await waitFor(() => core.callsOf('worker.terminal.create').length === 1);
    runtime.dispose();
    core.refuseCreate = null;
    // Past the first backoff (500 ms).
    await new Promise((resolve) => setTimeout(resolve, 800));
    await spawned;
    expect(core.callsOf('worker.terminal.create')).toHaveLength(1);
  });

  // The keepalive cadence, run in 30 ms instead of a minute. The runtime
  // only passes a callback and a delay, so one shape serves both overloads.
  const fastKeepalive = ((handler: () => void, ms?: number) =>
    setTimeout(
      handler,
      ms !== undefined && ms >= CLOUD_SESSION_TERMINAL_KEEPALIVE_INTERVAL_MS
        ? 30
        : ms,
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
    )) as unknown as typeof setTimeout;

  it('polls no keepalive while a waking create is out, past its interval, and opens the shell (CAN-6924)', async () => {
    const core = new FakeWebCore();
    let answer = (): void => undefined;
    core.createGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    // The chat's stale binding reads asleep until the wake lands.
    core.keepaliveAsleep = true;
    const { runtime } = open(core, persistence(), sandboxApi(), {
      setTimeout: fastKeepalive,
    });
    await runtime.wake(CHAT);
    const spawned = runtime.spawn({
      ...SCOPE,
      chatId: CHAT,
      cols: 80,
      rows: 24,
    });
    await waitFor(() => core.callsOf('worker.terminal.create').length > 0);
    // Several keepalive intervals pass while the wake runs.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(core.callsOf('worker.terminal.keepalive')).toEqual([]);
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'waking' });
    core.keepaliveAsleep = false;
    answer();
    await spawned;
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
    // Awake, the shell is kept up.
    await waitFor(() => core.callsOf('worker.terminal.keepalive').length > 0);
    expect(
      (await runtime.getWorktreeState(SCOPE)).liveTerminalIds,
    ).toHaveLength(1);
  });

  it("keeps a waking create, and its waking state, through another shell's asleep keepalive (CAN-6924)", async () => {
    const core = new FakeWebCore();
    const { runtime } = open(core, persistence(), sandboxApi(), {
      setTimeout: fastKeepalive,
    });
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    // A shell already open on the chat keeps polling.
    await spawn();
    let answer = (): void => undefined;
    core.createGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await runtime.wake(CHAT);
    const waking = spawn();
    await waitFor(() => core.callsOf('worker.terminal.create').length > 1);
    // The open shell's poll reads the chat asleep while the wake runs.
    const polled = core.callsOf('worker.terminal.keepalive').length;
    core.keepaliveAsleep = true;
    await waitFor(
      () => core.callsOf('worker.terminal.keepalive').length > polled,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'waking' });
    core.keepaliveAsleep = false;
    answer();
    await waking;
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
  });

  it("leaves a failed wake to Retry when another shell's keepalive succeeds while its create is out (CAN-6924)", async () => {
    const core = new FakeWebCore();
    const { runtime } = open(core, persistence(), sandboxApi(), {
      setTimeout: fastKeepalive,
    });
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    // A shell already open on the chat keeps polling.
    await spawn();
    let answer = (): void => undefined;
    core.createGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await runtime.wake(CHAT);
    const waking = spawn().catch(() => undefined);
    await waitFor(() => core.callsOf('worker.terminal.create').length > 1);
    // That shell's polls answer running while the wake's create is out.
    const polled = core.callsOf('worker.terminal.keepalive').length;
    await waitFor(
      () => core.callsOf('worker.terminal.keepalive').length > polled + 1,
    );
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'waking' });
    core.refuseCreate = {
      kind: 'unavailable',
      message: 'The chat sandbox is unavailable.',
      retry: { kind: 'never' },
    };
    answer();
    await waking;
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'unreachable' });
  });

  it.each([
    ['leaves it to Retry when the create fails', false],
    ['settles it ready when the create opens', true],
  ])(
    "keeps the wake's state through another shell's failed keepalive, then %s (CAN-6924)",
    async (_, opens) => {
      const core = new FakeWebCore();
      const { runtime } = open(core, persistence(), sandboxApi(), {
        setTimeout: fastKeepalive,
      });
      const spawn = () =>
        runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
      // A shell already open on the chat keeps polling.
      await spawn();
      let answer = (): void => undefined;
      core.createGate = new Promise<void>((resolve) => {
        answer = resolve;
      });
      await runtime.wake(CHAT);
      const waking = spawn().catch(() => undefined);
      await waitFor(() => core.callsOf('worker.terminal.create').length > 1);
      // That shell's polls fail for now while the wake's create is out.
      core.keepaliveFails = true;
      const polled = core.callsOf('worker.terminal.keepalive').length;
      await waitFor(
        () => core.callsOf('worker.terminal.keepalive').length > polled + 1,
      );
      expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'waking' });
      core.keepaliveFails = false;
      if (!opens)
        core.refuseCreate = {
          kind: 'unavailable',
          message: 'The chat sandbox is unavailable.',
          retry: { kind: 'never' },
        };
      answer();
      await waking;
      expect(runtime.sandboxState(CHAT)).toEqual(
        opens ? { kind: 'ready' } : { kind: 'unreachable' },
      );
    },
  );

  it("ends a wake's shell when another shell's keepalive loses access, so its late open never reads ready (CAN-6924)", async () => {
    const core = new FakeWebCore();
    const { runtime, seen } = open(core, persistence(), sandboxApi(), {
      setTimeout: fastKeepalive,
    });
    const states: string[] = [];
    runtime.subscribeSandboxState(CHAT, () =>
      states.push(runtime.sandboxState(CHAT).kind),
    );
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    await spawn();
    let answer = (): void => undefined;
    core.createGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await runtime.wake(CHAT);
    const waking = spawn().then(
      () => 'opened',
      () => 'failed',
    );
    await waitFor(() => core.callsOf('worker.terminal.create').length > 1);
    states.length = 0;
    // The open shell's poll says the caller lost access while the wake's
    // create is still out.
    core.keepaliveDenied = true;
    await waitFor(() => runtime.sandboxState(CHAT).kind === 'unreachable');
    answer();
    expect(await waking).toBe('failed');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(states).not.toContain('ready');
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'unreachable' });
    // Both shells ended: the open one and the wake's.
    expect(seen.events.filter((e) => e.startsWith('exit'))).toHaveLength(2);
  });

  it("keeps a wake's state through an asleep keepalive before its shell takes it (CAN-6924)", async () => {
    const core = new FakeWebCore();
    const { runtime } = open(core, persistence(), sandboxApi(), {
      setTimeout: fastKeepalive,
    });
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    await spawn();
    await runtime.wake(CHAT);
    // An open shell's poll reads the chat asleep before the wake's shell
    // starts: the asleep shell ends, and the wake stays out.
    const polled = core.callsOf('worker.terminal.keepalive').length;
    core.keepaliveAsleep = true;
    await waitFor(
      () => core.callsOf('worker.terminal.keepalive').length > polled,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'waking' });
    core.keepaliveAsleep = false;
    await spawn();
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
  });

  it("publishes a keepalive's recovery once the wake's shell has opened (CAN-6924)", async () => {
    const core = new FakeWebCore();
    const { runtime } = open(core, persistence(), sandboxApi(), {
      setTimeout: fastKeepalive,
    });
    await runtime.wake(CHAT);
    await runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    expect(runtime.sandboxState(CHAT)).toEqual({ kind: 'ready' });
    core.keepaliveFails = true;
    await waitFor(() => runtime.sandboxState(CHAT)?.kind === 'unreachable');
    // No wake is out any more: a poll that succeeds again says so.
    core.keepaliveFails = false;
    await waitFor(() => runtime.sandboxState(CHAT)?.kind === 'ready');
  });

  it("drops a purged worktree's taken wake, so a later shell's asleep keepalive shows (CAN-6924)", async () => {
    const core = new FakeWebCore();
    let answer = (): void => undefined;
    core.createGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { runtime } = open(core, persistence(), sandboxApi(), {
      setTimeout: fastKeepalive,
    });
    const spawn = () =>
      runtime.spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 });
    await runtime.wake(CHAT);
    const waking = spawn().catch(() => undefined);
    await waitFor(() => core.callsOf('worker.terminal.create').length > 0);
    // The worktree is purged while the waking create is out.
    await runtime.purgeWorktrees([SCOPE.worktreeId]);
    core.createGate = null;
    answer();
    await waking;
    // A later shell opens and its keepalive finds the chat asleep.
    await spawn();
    core.keepaliveAsleep = true;
    await waitFor(() => runtime.sandboxState(CHAT)?.kind === 'sleeping');
  });

  it('starts no shell when its terminal closes during the roots lookup', async () => {
    const core = new FakeWebCore();
    let answer = (): void => undefined;
    core.rootsGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { runtime } = open(core, persistence());
    const spawned = runtime
      .spawn({ ...SCOPE, chatId: CHAT, cols: 80, rows: 24 })
      .catch(() => undefined);
    await waitFor(
      () => core.callsOf('worker.filesystem.roots.list').length > 0,
    );
    runtime.dispose();
    answer();
    await spawned;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(core.callsOf('worker.terminal.create')).toEqual([]);
  });
});
