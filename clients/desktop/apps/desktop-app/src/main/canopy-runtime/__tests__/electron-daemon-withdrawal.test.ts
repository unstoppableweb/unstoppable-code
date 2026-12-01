// CAN-8196's withdrawing-daemon loop alone, with fake ports: its ordering and
// its bound. No daemon, data root or platform setup, so it runs on every OS;
// daemon-build-mismatch-golden.test.ts drives the loop through main's Windows
// attach-only path on real daemons.
import { setTimeout as delay } from 'node:timers/promises';
import { toCanopyClientError } from '@canopy/core-client';
import {
  canopyDaemonRefusalError,
  type CanopyDaemonProbe,
  type CanopyRuntimeDescriptor,
} from '@canopy/core-client/node';
import { probeOutWithdrawingDaemon } from '../electron-daemon-withdrawal';

type Value = { readonly id: string };
type Probe = CanopyDaemonProbe<Value>;

const descriptorOf = (pid: number): CanopyRuntimeDescriptor => ({
  version: 1,
  pid,
  startIdentity: `start-${pid}`,
  endpoint: { kind: 'socket', path: `/run/${pid}.sock` },
  protocolRange: { min: 1, max: 1 },
  buildVersion: '1.2.0',
  tokenRef: `/run/${pid}.token`,
});
const unreachable = (pid: number): Probe => ({
  kind: 'unreachable',
  descriptor: descriptorOf(pid),
});
const gate = (): { open: () => void; opened: Promise<void> } => {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};
/** Settles only when `signal` aborts, as a wait that never sees a release. */
const never = (signal: AbortSignal): Promise<never> =>
  new Promise((_resolve, reject) =>
    signal.addEventListener(
      'abort',
      () => reject(toCanopyClientError(signal.reason)),
      { once: true },
    ),
  );

async function until(
  condition: () => boolean,
  what: string,
  timeoutMs = 20_000,
): Promise<void> {
  const end = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > end)
      throw new Error(`Timed out waiting for ${what}.`);
    await delay(10);
  }
}

describe('the withdrawing-daemon wait, with fakes (CAN-8196)', () => {
  it('probes again only once the descriptor is gone, and returns that probe', async () => {
    const log: string[] = [];
    const released = gate();
    const result = probeOutWithdrawingDaemon<Value>(descriptorOf(1), {
      boundMs: 60_000,
      signal: new AbortController().signal,
      waitForRelease: async (descriptor) => {
        log.push(`wait ${descriptor.pid}`);
        await released.opened;
        log.push(`gone ${descriptor.pid}`);
      },
      probe: () => {
        log.push('probe');
        return Promise.resolve({ kind: 'absent' });
      },
      dispose: () => undefined,
    });
    await until(() => log.length > 0, 'the wait to start');
    expect(log).toEqual(['wait 1']);
    released.open();
    await expect(result).resolves.toEqual({ kind: 'absent' });
    expect(log).toEqual(['wait 1', 'gone 1', 'probe']);
  });

  it('waits out each unreachable daemon in turn, and never waits on an incompatible one', async () => {
    const log: string[] = [];
    const probes: Probe[] = [
      unreachable(2),
      { kind: 'incompatible', descriptor: descriptorOf(3) },
    ];
    const result = await probeOutWithdrawingDaemon<Value>(descriptorOf(1), {
      boundMs: 60_000,
      signal: new AbortController().signal,
      waitForRelease: (descriptor) => {
        log.push(`wait ${descriptor.pid}`);
        return Promise.resolve();
      },
      probe: () => {
        const next = probes.shift();
        if (!next) throw new Error('Probed too often.');
        log.push(`probe ${next.kind}`);
        return Promise.resolve(next);
      },
      dispose: () => undefined,
    });
    expect(result).toEqual({
      kind: 'incompatible',
      descriptor: descriptorOf(3),
    });
    expect(log).toEqual([
      'wait 1',
      'probe unreachable',
      'wait 2',
      'probe incompatible',
    ]);
  });

  it('returns the last unreachable at the bound, from either clock', async () => {
    const probe = (): Promise<Probe> => Promise.resolve(unreachable(2));
    // Its own bound passes first: the release wait refuses peer_held.
    let waits = 0;
    await expect(
      probeOutWithdrawingDaemon<Value>(descriptorOf(1), {
        boundMs: 60_000,
        signal: new AbortController().signal,
        waitForRelease: () => {
          waits += 1;
          return waits === 1
            ? Promise.resolve()
            : Promise.reject(
                canopyDaemonRefusalError('peer_held', 'Still published.'),
              );
        },
        probe,
        dispose: () => undefined,
      }),
    ).resolves.toEqual(unreachable(2));
    // This bound passes first: a wait that never ends is cut short.
    await expect(
      probeOutWithdrawingDaemon<Value>(descriptorOf(1), {
        boundMs: 50,
        signal: new AbortController().signal,
        waitForRelease: (_descriptor, _timeoutMs, signal) => never(signal),
        probe,
        dispose: () => undefined,
      }),
    ).resolves.toEqual(unreachable(1));
  });

  it('closes a live probe that settles after the bound', async () => {
    const late = gate();
    const disposed: Value[] = [];
    await expect(
      probeOutWithdrawingDaemon<Value>(descriptorOf(1), {
        boundMs: 50,
        signal: new AbortController().signal,
        waitForRelease: () => Promise.resolve(),
        probe: async () => {
          await late.opened;
          return {
            kind: 'live',
            descriptor: descriptorOf(2),
            value: { id: 'late' },
          };
        },
        dispose: (value) => {
          disposed.push(value);
        },
      }),
    ).resolves.toEqual(unreachable(1));
    late.open();
    await until(() => disposed.length > 0, 'the late value to close');
    expect(disposed).toEqual([{ id: 'late' }]);
  });

  it('rethrows a cancellation, and any other failure, instead of refusing', async () => {
    const owner = new AbortController();
    const cancelled = probeOutWithdrawingDaemon<Value>(descriptorOf(1), {
      boundMs: 60_000,
      signal: owner.signal,
      waitForRelease: (_descriptor, _timeoutMs, signal) => never(signal),
      probe: () => Promise.resolve({ kind: 'absent' }),
      dispose: () => undefined,
    });
    owner.abort();
    await expect(cancelled).rejects.toMatchObject({
      payload: { kind: 'cancelled' },
    });
    const broken = new Error('Discovery broke.');
    await expect(
      probeOutWithdrawingDaemon<Value>(descriptorOf(1), {
        boundMs: 60_000,
        signal: new AbortController().signal,
        waitForRelease: () => Promise.resolve(),
        probe: () => Promise.reject(broken),
        dispose: () => undefined,
      }),
    ).rejects.toMatchObject({ payload: { kind: 'internal' } });
  });
});
