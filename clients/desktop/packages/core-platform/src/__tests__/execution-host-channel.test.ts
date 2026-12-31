import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type {
  PlatformExecutionOutcome,
  PlatformExecutionProcess,
} from '@canopy/core-runtime';
import {
  createNodeIpcExecutionHostChannel,
  createStdioExecutionHostChannel,
  encodeExecutionHostFrame,
  ExecutionHostFrameReader,
  type NodeIpcProcessLike,
} from '../execution-host/channel';
import { createInProcessExecutionHostChannelPair } from '../execution-host/in-process-channel';
import { runExecutionProbe } from '../execution-host/owned-process-host';

const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

describe('messages mixed with ordinary output', () => {
  const reading = (): {
    push: (data: string | Buffer) => void;
    seen: unknown[];
  } => {
    const seen: unknown[] = [];
    const reader = new ExecutionHostFrameReader(
      (message) => seen.push(message),
      (bytes) => seen.push(bytes.toString('utf8')),
      () => seen.push('too large'),
      64,
    );
    return { push: (data) => reader.push(Buffer.from(data)), seen };
  };
  const pieces = (frame: Buffer): Buffer[] =>
    Array.from({ length: Math.ceil(frame.byteLength / 16) }, (_, index) =>
      frame.subarray(index * 16, index * 16 + 16),
    );
  const next = encodeExecutionHostFrame({ type: 'next' });

  it('are told apart, even when they arrive in pieces', () => {
    const { push, seen } = reading();
    const chunk = 'x'.repeat(100);
    push(chunk);
    push(chunk);
    expect(seen).toEqual([chunk, chunk]);
    push('\n');
    pieces(next).forEach(push);
    expect(seen).toEqual([chunk, chunk, '\n', { type: 'next' }]);
  });

  it.each(['whole', 'in pieces'])(
    'are dropped when too large and sent %s, without losing the next one',
    (how) => {
      const { push, seen } = reading();
      const large = encodeExecutionHostFrame({ payload: 'z'.repeat(200) });
      (how === 'whole' ? [large] : pieces(large)).forEach(push);
      push(next);
      expect(seen).toEqual(['too large', { type: 'next' }]);
    },
  );
});

class SlowPipe extends Writable {
  readonly written: Buffer[] = [];
  private pending: (() => void)[] = [];

  constructor() {
    super({ highWaterMark: 1 });
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: () => void,
  ): void {
    this.written.push(chunk);
    this.pending.push(callback);
  }

  async release(): Promise<void> {
    for (const callback of this.pending.splice(0)) callback();
    await settle();
  }
}

describe('a host talking over standard output', () => {
  it('asks the sender to pause, and exits only after its last message is written', async () => {
    const output = new SlowPipe();
    const events: unknown[] = [];
    const frame = encodeExecutionHostFrame({ index: 1 });
    const channel = createStdioExecutionHostChannel(
      new PassThrough(),
      output,
      (code) => events.push(code),
      frame.byteLength * 2,
    );
    channel.postMessage({ index: 1 });
    expect(channel.congested()).toBe(false);
    channel.postMessage({ index: 2 });
    channel.postMessage({ index: 3 });
    expect(channel.congested()).toBe(true);
    channel.onceDrained(() => events.push('drained'));
    channel.exit(3);
    channel.postMessage({ index: 4 });
    await output.release();
    await output.release();
    expect(events).toEqual([]);
    expect(channel.congested()).toBe(false);
    for (let turn = 0; turn < 5; turn++) await output.release();
    expect(events).toEqual(['drained', 3]);
    expect(output.written.filter((chunk) => chunk.byteLength > 0)).toEqual(
      [1, 2, 3].map((index) => encodeExecutionHostFrame({ index })),
    );
  });

  it.each<[string, (input: PassThrough, output: PassThrough) => unknown]>([
    [
      'stops reading',
      (_, out): boolean => out.emit('error', new Error('EPIPE')),
    ],
    ['goes away', (input): PassThrough => input.end()],
    [
      'sends garbage',
      (input): boolean => input.write('\u001ecanopy-host:AAAA\n'),
    ],
  ])('exits when the app %s', async (_name, lose) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const exits: number[] = [];
    createStdioExecutionHostChannel(input, output, (code) => exits.push(code));
    lose(input, output);
    await settle();
    expect(exits).toEqual([0]);
  });
});

it('a probe reports a timeout only after its processes have stopped', async () => {
  const stopped = new EventEmitter();
  const cancelled: PlatformExecutionOutcome = {
    kind: 'cancelled',
    code: null,
    signal: 'SIGKILL',
    output: 'discarded',
  };
  const whenStopped = <T>(value: T): Promise<T> =>
    new Promise((resolve) => stopped.once('stop', () => resolve(value)));
  let release = (): void => undefined;
  const child: PlatformExecutionProcess = {
    pid: 4242,
    stdin: null,
    stderr: null,
    stdout: {
      read: () => whenStopped(null),
      acknowledge: () => undefined,
      discard: () => undefined,
    },
    outcome: whenStopped(cancelled),
    terminate: () => {
      stopped.emit('stop');
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  };
  const settled = jest.fn();
  const result = runExecutionProbe(
    { start: () => Promise.resolve(child), shutdown: () => Promise.resolve() },
    '/',
    {
      ...{ executable: '/bin/sh', args: [], environment: {} },
      ...{ timeoutMs: 5, maxOutputBytes: 10 },
    },
  ).finally(settled);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(settled).not.toHaveBeenCalled();
  release();
  await expect(result).resolves.toEqual({ ok: false, reason: 'timeout' });
});

class FakeIpc extends EventEmitter implements NodeIpcProcessLike {
  readonly sent: unknown[] = [];
  readonly callbacks: ((error: Error | null) => void)[] = [];
  roomLeft = true;
  closed = false;

  send(message: unknown, callback?: (error: Error | null) => void): boolean {
    if (this.closed) throw new Error('channel closed');
    this.sent.push(message);
    if (callback) this.callbacks.push(callback);
    return this.roomLeft;
  }
}

describe('a host talking over Node messaging', () => {
  const setup = (): {
    ipc: FakeIpc;
    exits: number[];
    channel: ReturnType<typeof createNodeIpcExecutionHostChannel>;
  } => {
    const ipc = new FakeIpc();
    const exits: number[] = [];
    const channel = createNodeIpcExecutionHostChannel(ipc, (code) =>
      exits.push(code),
    );
    return { ipc, exits, channel };
  };
  afterEach(() => jest.useRealTimers());

  it('receives messages, asks for a pause, and exits after its last send', () => {
    const { ipc, exits, channel } = setup();
    const seen: unknown[] = [];
    channel.on('message', (event) => seen.push(event));
    ipc.emit('message', { hello: 'world' });
    expect(seen).toEqual([{ data: { hello: 'world' } }]);
    const drained = jest.fn();
    channel.onceDrained(drained);
    expect(drained).toHaveBeenCalledTimes(1);
    ipc.roomLeft = false;
    channel.postMessage('a');
    channel.postMessage('b');
    expect(channel.congested()).toBe(true);
    channel.onceDrained(drained);
    channel.exit(3);
    ipc.callbacks[0]?.(null);
    expect(drained).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([]);
    ipc.callbacks[1]?.(null);
    expect(channel.congested()).toBe(false);
    expect(drained).toHaveBeenCalledTimes(2);
    expect(exits).toEqual([3]);
  });

  type Setup = ReturnType<typeof setup>;
  it.each<[string, number[], (it: Setup) => void]>([
    [
      'at once when nothing is waiting',
      [2],
      ({ channel }): void => channel.exit(2),
    ],
    [
      'after a send fails, sending nothing more',
      [2],
      ({ ipc, channel }): void => {
        channel.postMessage('a');
        ipc.callbacks[0]?.(new Error('EPIPE'));
        channel.postMessage('b');
        expect(ipc.sent).toEqual(['a']);
        channel.exit(2);
      },
    ],
    [
      'when messaging is already closed',
      [2],
      ({ ipc, channel }): void => {
        ipc.closed = true;
        channel.postMessage('a');
        channel.exit(2);
      },
    ],
    [
      'within five seconds when a send never finishes',
      [2],
      ({ exits, channel }): void => {
        jest.useFakeTimers();
        channel.postMessage('stuck');
        channel.exit(2);
        expect(exits).toEqual([]);
        jest.advanceTimersByTime(5_000);
      },
    ],
    [
      'with an error when the app disappears',
      [1],
      ({ ipc }): boolean => ipc.emit('disconnect'),
    ],
    [
      'with the chosen code when the app disappears while exiting',
      [2],
      ({ ipc, channel }): void => {
        channel.postMessage('a');
        channel.exit(2);
        ipc.emit('disconnect');
      },
    ],
    [
      'only by choice when it handles the app disappearing',
      [],
      ({ ipc, channel }): void => {
        const lost = jest.fn();
        channel.onDisconnect(lost);
        ipc.emit('disconnect');
        expect(lost).toHaveBeenCalledTimes(1);
      },
    ],
  ])('exits %s', (_name, expected, act) => {
    const it = setup();
    act(it);
    expect(it.exits).toEqual(expected);
  });
});

describe('a host inside the daemon process', () => {
  it('exchanges messages in order, unaffected by later edits', async () => {
    const { host, launcher } = createInProcessExecutionHostChannelPair();
    const atHost: unknown[] = [];
    const atLauncher: unknown[] = [];
    host.on('message', ({ data }) => atHost.push(data));
    launcher.onMessage((message) => atLauncher.push(message));
    const sent = { nested: { value: 1 } };
    const reply = { nested: { value: 2 } };
    launcher.postMessage(sent);
    launcher.postMessage('second');
    host.postMessage(reply);
    host.postMessage('after');
    host.onceDrained(() => atLauncher.push('drained'));
    sent.nested.value = 99;
    reply.nested.value = 99;
    await settle();
    expect(atHost).toEqual([{ nested: { value: 1 } }, 'second']);
    expect(atLauncher).toEqual([{ nested: { value: 2 } }, 'after', 'drained']);
  });

  it('delivers its last messages before it exits, and nothing after', async () => {
    const { host, launcher } = createInProcessExecutionHostChannelPair();
    const seen: unknown[] = [];
    launcher.onMessage((message) => seen.push(message));
    launcher.onExit((code) => seen.push(`exit ${code}`));
    host.postMessage('reaped');
    host.exit(3);
    host.exit(4);
    host.postMessage('late');
    await settle();
    expect(seen).toEqual(['reaped', 'exit 3']);
    expect(() => launcher.postMessage('late')).toThrow('no longer be reached');
  });

  it('is told once when it is disconnected', async () => {
    const { host, launcher } = createInProcessExecutionHostChannelPair();
    const lost = jest.fn();
    host.onDisconnect(lost);
    launcher.disconnect();
    launcher.disconnect();
    await settle();
    expect(lost).toHaveBeenCalledTimes(1);
    expect(() => launcher.postMessage('late')).toThrow('no longer be reached');
  });
});
