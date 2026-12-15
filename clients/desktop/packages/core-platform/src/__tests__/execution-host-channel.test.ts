import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type {
  PlatformExecutionOutcome,
  PlatformExecutionProcess,
  PlatformExecutionProcessServices,
} from '@canopy/core-runtime';
import {
  createNodeIpcExecutionHostChannel,
  createStdioExecutionHostChannel,
  encodeExecutionHostFrame,
  ExecutionHostFrameReader,
  type NodeIpcProcessLike,
} from '../execution-host/channel';
import { runExecutionProbe } from '../execution-host/owned-process-host';
import type { ConnectedExecutionHostChannel } from '../execution-host/channel';
import type { InProcessExecutionHostLauncher } from '../execution-host/in-process-channel';

function reader(maxFrameBytes = 1024): {
  push: (text: string | Buffer) => void;
  frames: unknown[];
  other: string[];
  oversize: number;
} {
  const frames: unknown[] = [];
  const other: string[] = [];
  const state = { oversize: 0 };
  const instance = new ExecutionHostFrameReader(
    (message) => frames.push(message),
    (bytes) => other.push(bytes.toString('utf8')),
    () => {
      state.oversize += 1;
    },
    maxFrameBytes,
  );
  return {
    push: (text) =>
      instance.push(typeof text === 'string' ? Buffer.from(text) : text),
    frames,
    other,
    get oversize(): number {
      return state.oversize;
    },
  };
}

describe('execution host frame reader', () => {
  it('decodes a frame split across chunks', () => {
    const subject = reader();
    const frame = encodeExecutionHostFrame({ type: 'result', value: 1 });
    subject.push(frame.subarray(0, 5));
    subject.push(frame.subarray(5, 20));
    subject.push(frame.subarray(20));
    expect(subject.frames).toEqual([{ type: 'result', value: 1 }]);
    expect(subject.other).toEqual([]);
  });

  it('passes unterminated output on as it arrives instead of buffering it', () => {
    const subject = reader(64);
    const chunk = 'x'.repeat(100);
    for (let index = 0; index < 50; index += 1) subject.push(chunk);
    // Far past the frame bound, but output that is not a frame is never held.
    expect(subject.other.join('')).toBe(chunk.repeat(50));
    subject.push('\n');
    subject.push(encodeExecutionHostFrame({ type: 'after' }));
    expect(subject.frames).toEqual([{ type: 'after' }]);
    expect(subject.oversize).toBe(0);
  });

  it('drops an oversized frame that arrives complete in one chunk', () => {
    const subject = reader(64);
    subject.push(encodeExecutionHostFrame({ payload: 'z'.repeat(200) }));
    expect(subject.oversize).toBe(1);
    expect(subject.frames).toEqual([]);
    expect(subject.other).toEqual([]);
    subject.push(encodeExecutionHostFrame({ type: 'next' }));
    expect(subject.frames).toEqual([{ type: 'next' }]);
  });

  it('drops a frame past its bound, reports it once, and decodes the next', () => {
    const subject = reader(64);
    const oversized = encodeExecutionHostFrame({ payload: 'y'.repeat(200) });
    for (let start = 0; start < oversized.byteLength; start += 16)
      subject.push(oversized.subarray(start, start + 16));
    expect(subject.oversize).toBe(1);
    expect(subject.frames).toEqual([]);
    subject.push(encodeExecutionHostFrame({ type: 'next' }));
    expect(subject.frames).toEqual([{ type: 'next' }]);
  });
});

/** A pipe that accepts one write at a time until `release` is called. */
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

  release(): void {
    for (const callback of this.pending.splice(0)) callback();
  }
}

describe('stdio execution host channel', () => {
  it('holds frames while the pipe is full and exits only after the last one', async () => {
    const output = new SlowPipe();
    const exits: number[] = [];
    const channel = createStdioExecutionHostChannel(
      new PassThrough(),
      output,
      (code) => exits.push(code),
    );
    channel.postMessage({ index: 1 });
    channel.postMessage({ index: 2 });
    channel.postMessage({ index: 3 });
    channel.exit(0);
    // The full pipe took the first frame; the rest wait for it to drain.
    expect(output.written).toHaveLength(1);
    expect(exits).toEqual([]);

    for (let turn = 0; turn < 10 && exits.length === 0; turn += 1) {
      output.release();
      await new Promise((resolve) => setImmediate(resolve));
    }
    const frames = output.written.filter((chunk) => chunk.byteLength > 0);
    expect(frames).toEqual(
      [1, 2, 3].map((index) => encodeExecutionHostFrame({ index })),
    );
    expect(exits).toEqual([0]);
  });

  it('reports congestion past its high-water mark until held frames drain', async () => {
    const output = new SlowPipe();
    const frame = encodeExecutionHostFrame({ payload: 'x'.repeat(100) });
    const channel = createStdioExecutionHostChannel(
      new PassThrough(),
      output,
      () => undefined,
      frame.byteLength * 2,
    );
    channel.postMessage({ payload: 'x'.repeat(100) });
    expect(channel.congested()).toBe(false);
    channel.postMessage({ payload: 'x'.repeat(100) });
    channel.postMessage({ payload: 'x'.repeat(100) });
    expect(channel.congested()).toBe(true);
    const drained = jest.fn();
    channel.onceDrained(drained);
    expect(drained).not.toHaveBeenCalled();

    for (
      let turn = 0;
      turn < 10 && drained.mock.calls.length === 0;
      turn += 1
    ) {
      output.release();
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(drained).toHaveBeenCalledTimes(1);
    expect(channel.congested()).toBe(false);
  });

  it('reports drained only once the pipe itself drains', async () => {
    const output = new SlowPipe();
    const channel = createStdioExecutionHostChannel(
      new PassThrough(),
      output,
      () => undefined,
      1,
    );
    // The pipe refuses the only frame: nothing is queued, yet nothing drained.
    channel.postMessage({ index: 1 });
    const drained = jest.fn();
    channel.onceDrained(drained);
    await new Promise((resolve) => setImmediate(resolve));
    expect(drained).not.toHaveBeenCalled();

    output.release();
    await new Promise((resolve) => setImmediate(resolve));
    expect(drained).toHaveBeenCalledTimes(1);
  });

  it('exits when the launcher stops reading', () => {
    const output = new PassThrough();
    const exits: number[] = [];
    createStdioExecutionHostChannel(new PassThrough(), output, (code) =>
      exits.push(code),
    );
    output.emit('error', new Error('EPIPE'));
    expect(exits).toEqual([0]);
  });
});

describe('execution probes', () => {
  it('reports a timeout only after the probe tree has stopped', async () => {
    let releaseStop: () => void = () => undefined;
    const stop = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const read = new EventEmitter();
    const child: PlatformExecutionProcess = {
      pid: 4242,
      stdin: null,
      stderr: null,
      stdout: {
        // Never produces output: only the stop ends the stream.
        read: () =>
          new Promise((resolve) => read.once('stop', () => resolve(null))),
        acknowledge: () => undefined,
        discard: () => undefined,
      },
      outcome: new Promise<PlatformExecutionOutcome>((resolve) =>
        read.once('stop', () =>
          resolve({
            kind: 'cancelled',
            code: null,
            signal: 'SIGKILL',
            output: 'discarded',
          }),
        ),
      ),
      terminate: () => {
        read.emit('stop');
        return stop;
      },
    };
    const services: PlatformExecutionProcessServices = {
      start: () => Promise.resolve(child),
      shutdown: () => Promise.resolve(),
    };
    let settled = false;
    const result = runExecutionProbe(services, '/', {
      executable: '/bin/sh',
      args: [],
      environment: {},
      timeoutMs: 5,
      maxOutputBytes: 10,
    }).finally(() => {
      settled = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    releaseStop();
    await expect(result).resolves.toEqual({ ok: false, reason: 'timeout' });
  });
});

type SendCallback = (error: Error | null) => void;

class FakeIpc extends EventEmitter implements NodeIpcProcessLike {
  readonly sent: unknown[] = [];
  readonly callbacks: SendCallback[] = [];
  belowHighWater = true;
  throwOnSend = false;

  send(message: unknown, callback?: SendCallback): boolean {
    if (this.throwOnSend) throw new Error('channel closed');
    this.sent.push(message);
    if (callback) this.callbacks.push(callback);
    return this.belowHighWater;
  }
}

function setup(): {
  ipc: FakeIpc;
  exits: number[];
  channel: ReturnType<typeof createNodeIpcExecutionHostChannel>;
} {
  const ipc = new FakeIpc();
  const exits: number[] = [];
  const channel = createNodeIpcExecutionHostChannel(ipc, (code) =>
    exits.push(code),
  );
  return { ipc, exits, channel };
}

describe('createNodeIpcExecutionHostChannel', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('wraps incoming messages in { data }', () => {
    const { ipc, channel } = setup();
    const seen: unknown[] = [];
    channel.on('message', (event) => seen.push(event));
    ipc.emit('message', { hello: 'world' });
    expect(seen).toEqual([{ data: { hello: 'world' } }]);
  });

  it('exits immediately when nothing is pending', () => {
    const { channel, exits } = setup();
    channel.exit(3);
    expect(exits).toEqual([3]);
  });

  it('holds exit until every pending send callback completes', () => {
    const { ipc, channel, exits } = setup();
    channel.postMessage('a');
    channel.postMessage('b');
    channel.exit(0);
    expect(exits).toEqual([]);
    ipc.callbacks[0]?.(null);
    expect(exits).toEqual([]);
    ipc.callbacks[1]?.(null);
    expect(exits).toEqual([0]);
  });

  it('forces the exit after the flush timeout when a send never completes', () => {
    jest.useFakeTimers();
    const { channel, exits } = setup();
    channel.postMessage('stuck');
    channel.exit(1);
    expect(exits).toEqual([]);
    jest.advanceTimersByTime(5000);
    expect(exits).toEqual([1]);
  });

  it('drops sends after a failed send and still exits with the requested code', () => {
    const { ipc, channel, exits } = setup();
    channel.postMessage('a');
    ipc.callbacks[0]?.(new Error('EPIPE'));
    channel.postMessage('b');
    expect(ipc.sent).toEqual(['a']);
    channel.exit(2);
    expect(exits).toEqual([2]);
  });

  it('treats a synchronous send throw as a failed send', () => {
    const { ipc, channel, exits } = setup();
    ipc.throwOnSend = true;
    channel.postMessage('a');
    channel.exit(4);
    expect(exits).toEqual([4]);
  });

  it('calls onDisconnect instead of exiting when the parent disconnects', () => {
    const { ipc, channel, exits } = setup();
    const onDisconnect = jest.fn();
    channel.onDisconnect(onDisconnect);
    ipc.emit('disconnect');
    expect(onDisconnect).toHaveBeenCalledTimes(1);
    expect(exits).toEqual([]);
  });

  it('exits non-zero when the parent disconnects with no handler and no exit requested', () => {
    const { ipc, exits } = setup();
    ipc.emit('disconnect');
    expect(exits).toEqual([1]);
  });

  it('keeps the requested code when the parent disconnects after exit()', () => {
    const { ipc, channel, exits } = setup();
    channel.postMessage('a');
    channel.exit(0);
    ipc.emit('disconnect');
    expect(exits).toEqual([0]);
  });

  it('reports congestion from send backpressure and clears it on drain', () => {
    const { ipc, channel } = setup();
    ipc.belowHighWater = false;
    channel.postMessage('a');
    expect(channel.congested()).toBe(true);
    const drained = jest.fn();
    channel.onceDrained(drained);
    expect(drained).not.toHaveBeenCalled();
    ipc.callbacks[0]?.(null);
    expect(channel.congested()).toBe(false);
    expect(drained).toHaveBeenCalledTimes(1);
  });

  it('runs onceDrained immediately when not congested', () => {
    const { channel } = setup();
    const drained = jest.fn();
    channel.onceDrained(drained);
    expect(drained).toHaveBeenCalledTimes(1);
  });
});

/*
 * CAN-9909 8a-H: the core daemon serves its agent host in process, over a
 * channel pair shaped like the stdio channel. Each side gets the other's
 * messages in order, as copies, and the launcher sees `exit` only after
 * every message the host posted before it.
 */
describe('in-process execution host channel (CAN-9909 8a-H)', () => {
  const pair = async (): Promise<{
    host: ConnectedExecutionHostChannel;
    launcher: InProcessExecutionHostLauncher;
  }> => {
    const { createInProcessExecutionHostChannelPair } =
      await import('../execution-host/in-process-channel');
    return createInProcessExecutionHostChannelPair();
  };
  const settle = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));

  it('delivers posts in order as {data} and clones payloads', async () => {
    const { host, launcher } = await pair();
    const atHost: unknown[] = [];
    const atLauncher: unknown[] = [];
    host.on('message', (event) => atHost.push(event));
    launcher.onMessage((message) => atLauncher.push(message));
    const sent = { kind: 'serve', nested: { value: 1 } };
    launcher.postMessage(sent);
    launcher.postMessage({ kind: 'second' });
    const reply = { kind: 'serving', nested: { value: 2 } };
    host.postMessage(reply);
    host.postMessage({ kind: 'after' });
    // Delivery is never synchronous, as over a pipe.
    expect(atHost).toEqual([]);
    expect(atLauncher).toEqual([]);
    sent.nested.value = 99;
    reply.nested.value = 99;
    await settle();
    expect(atHost).toEqual([
      { data: { kind: 'serve', nested: { value: 1 } } },
      { data: { kind: 'second' } },
    ]);
    expect(atLauncher).toEqual([
      { kind: 'serving', nested: { value: 2 } },
      { kind: 'after' },
    ]);
    expect(host.congested()).toBe(false);
    const drained = jest.fn();
    host.onceDrained(drained);
    await settle();
    expect(drained).toHaveBeenCalledTimes(1);
  });

  it('host exit drains queued posts, then emits launcher exit with the code', async () => {
    const { host, launcher } = await pair();
    const seen: unknown[] = [];
    launcher.onMessage((message) => seen.push(message));
    launcher.onExit((code) => seen.push(`exit ${code}`));
    host.postMessage({ kind: 'reaped' });
    host.exit(3);
    host.exit(4);
    await settle();
    expect(seen).toEqual([{ kind: 'reaped' }, 'exit 3']);
  });

  it('launcher kill fires host onDisconnect once', async () => {
    const { host, launcher } = await pair();
    const lost = jest.fn();
    host.onDisconnect(lost);
    launcher.disconnect();
    launcher.disconnect();
    await settle();
    expect(lost).toHaveBeenCalledTimes(1);
    // The host can no longer be reached.
    expect(() => launcher.postMessage({ kind: 'serve' })).toThrow();
  });

  it('posts after exit are dropped', async () => {
    const { host, launcher } = await pair();
    const atHost: unknown[] = [];
    const atLauncher: unknown[] = [];
    host.on('message', (event) => atHost.push(event));
    launcher.onMessage((message) => atLauncher.push(message));
    host.exit(0);
    host.postMessage({ kind: 'late' });
    await settle();
    expect(atLauncher).toEqual([]);
    expect(() => launcher.postMessage({ kind: 'late' })).toThrow();
    expect(atHost).toEqual([]);
  });
});
