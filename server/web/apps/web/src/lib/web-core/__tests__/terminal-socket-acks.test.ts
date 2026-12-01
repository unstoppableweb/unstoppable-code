import { openTerminalSocket } from '../terminal-socket';

// CAN-6272: each web pod writes to a terminal over its own daemon socket, so
// a write is answered only once the daemon handled it; otherwise one client's
// sequential keystrokes could leave on two sockets at once and reorder. A
// daemon from before acks never sends one, and nothing waits on it.

/** The daemon's side of one attach socket. */
class FakeDaemonSocket {
  static readonly OPEN = 1;
  static last: FakeDaemonSocket | undefined;
  readonly url: URL;
  readonly sent: unknown[] = [];
  readyState = 0;
  binaryType = 'blob';
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>();

  constructor(url: URL | string) {
    this.url = new URL(url);
    FakeDaemonSocket.last = this;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  /** Closing until the daemon reads the close, after any frame it is writing. */
  close(): void {
    this.readyState = 2;
  }

  /** The daemon ends the connection. */
  drop(): void {
    this.readyState = 3;
    this.emit('close', {});
  }

  /** The daemon accepts the attach, saying whether it acknowledges frames. */
  attach(acks: boolean | undefined): void {
    this.readyState = 1;
    this.message({
      type: 'attached',
      status: 'running',
      endOffset: 0,
      truncatedBefore: false,
      ...(acks === undefined ? {} : { acks }),
    });
  }

  message(item: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(item) });
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const ATTACH = {
  url: 'wss://sandbox.test/terminals/terminal-1/attach',
  protocol: 'canopy-terminal.v1',
  token: 'write-token',
};

function open(acks: boolean | undefined) {
  const socket = openTerminalSocket(
    ATTACH,
    { fromOffset: 0, maxReplayBytes: 0, ack: true },
    // The fake implements the members openTerminalSocket uses.
    FakeDaemonSocket as unknown as typeof WebSocket,
  );
  const daemon = FakeDaemonSocket.last;
  if (!daemon) throw new Error('no socket');
  daemon.attach(acks);
  return { socket, daemon };
}

const TIMEOUT_MS = 60_000;

/** The value a promise settled with by now, or 'pending'. */
async function outcome<T>(promise: Promise<T>): Promise<T | 'pending'> {
  let value: T | 'pending' = 'pending';
  void promise.then((settled) => {
    value = settled;
  });
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  return value;
}

describe('terminal input acknowledgements (CAN-6272)', () => {
  it('waits until the daemon handled every frame sent', async () => {
    const { socket, daemon } = open(true);
    await socket.opened;
    expect(daemon.url.searchParams.get('ack')).toBe('1');

    expect(socket.send(new TextEncoder().encode('ls'))).toBe(true);
    expect(socket.send('{"type":"resize","cols":90,"rows":20}')).toBe(true);
    const handled = socket.handled(TIMEOUT_MS);
    expect(await outcome(handled)).toBe('pending');
    daemon.message({ type: 'ack' });
    expect(await outcome(handled)).toBe('pending');
    daemon.message({ type: 'ack' });
    expect(await outcome(handled)).toBe(true);
    expect(await outcome(socket.handled(TIMEOUT_MS))).toBe(true);
  });

  it('stops waiting when the socket closes', async () => {
    const { socket, daemon } = open(true);
    await socket.opened;
    socket.send(new TextEncoder().encode('ls'));
    const handled = socket.handled(TIMEOUT_MS);
    daemon.drop();
    expect(await outcome(handled)).toBe(true);
  });

  it('closes the socket and reports a frame not handled in time', async () => {
    jest.useFakeTimers();
    try {
      const { socket, daemon } = open(true);
      await socket.opened;
      socket.send(new TextEncoder().encode('paste'));
      const handled = socket.handled(TIMEOUT_MS);
      jest.advanceTimersByTime(TIMEOUT_MS);
      // Closed, but not answered until the close completes: the daemon reads
      // it only after the frame it is still writing.
      expect(daemon.readyState).toBe(2);
      expect(await outcome(handled)).toBe('pending');
      daemon.drop();
      expect(await outcome(handled)).toBe(false);
      expect(socket.send(new TextEncoder().encode('next'))).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('reports a frame not handled in time once the close grace ends', async () => {
    jest.useFakeTimers();
    try {
      const { socket } = open(true);
      await socket.opened;
      socket.send(new TextEncoder().encode('paste'));
      const handled = socket.handled(TIMEOUT_MS);
      jest.advanceTimersByTime(TIMEOUT_MS);
      expect(await outcome(handled)).toBe('pending');
      jest.advanceTimersByTime(5_000);
      expect(await outcome(handled)).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['omits acks', undefined],
    ['reports no acks', false],
  ])('never waits on a daemon that %s', async (_name, acks) => {
    const { socket } = open(acks);
    await socket.opened;
    socket.send(new TextEncoder().encode('ls'));
    expect(await outcome(socket.handled(TIMEOUT_MS))).toBe(true);
  });
});
