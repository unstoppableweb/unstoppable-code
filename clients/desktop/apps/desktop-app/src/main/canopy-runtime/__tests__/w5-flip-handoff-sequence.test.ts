import { CanopyClientError } from '@canopy/core-client';
import {
  canopyDaemonRefusalError,
  type CanopyRuntimeDescriptor,
} from '@canopy/core-client/node';
import { deferW5FlipBackup } from '../../lib/w5-flip-backup';
import {
  probeElectronDaemonW5,
  type ElectronW5DaemonProbe,
} from '../electron-daemon-access';
import { runW5FlipHandoff } from '../w5-flip-handoff-sequence';
import { settleRefusedW5Daemon } from '../w5-refused-daemon';

jest.mock('../electron-daemon-access', (): object => ({
  probeElectronDaemonW5: jest.fn(),
  getElectronDaemonFilesContext: (): Promise<object> =>
    Promise.resolve({ canonicalDataRoot: '/data' }),
}));
jest.mock('../w5-refused-daemon', (): object => ({
  settleRefusedW5Daemon: jest.fn(),
}));
jest.mock('../electron-w5-record-port', (): object => ({
  leaseElectronW5RecordPort: (): object => ({
    transport: { recovery: (): Promise<void> => Promise.resolve() },
    close: (): void => undefined,
  }),
}));
jest.mock('../w5-read-cache', (): object => ({
  isDesktopW5ReadCacheSelected: (): boolean => false,
}));
jest.mock('../../lib/w5-daemon-record-store', (): object => ({
  createW5DaemonRecordStore: (): object => ({}),
}));
jest.mock('../../lib/w5-flip-backup', (): object => ({
  deferW5FlipBackup: jest.fn((): Promise<void> => Promise.resolve()),
  noteW5DaemonServed: (): Promise<void> => Promise.resolve(),
  stopInProcessW5Host: (): Promise<void> => Promise.resolve(),
  w5FlipStepFailure: (): undefined => undefined,
}));
jest.mock('@canopy/core-runtime/node/w5/service-history', (): object => ({
  w5RootEvidenceScope: (): Promise<string> => Promise.resolve('scope'),
}));

const descriptor: CanopyRuntimeDescriptor = {
  version: 1,
  pid: 7,
  startIdentity: 'start-7',
  endpoint: { kind: 'socket', path: '/private/run/core.sock' },
  protocolRange: { min: 1, max: 1 },
  buildVersion: '1.0.0',
  tokenRef: 'token-ref',
};
type Probe = ElectronW5DaemonProbe;
type Wait = Extract<Probe, { kind: 'wait' }>;
const wait = (verdict: Omit<Wait, 'kind' | 'descriptor'> = {}): Wait => ({
  kind: 'wait',
  descriptor,
  ...verdict,
});
const DOC = wait({ afterWait: 'attach' });
const SKEW = wait({ refusal: 'version_skew' });
const NO_W5 = wait();
/** Another build's (CAN-8121): only the bound branch decides it. */
const OTHER = wait({
  anotherBuild: { instance: 'old', buildVersion: '0.9.0' },
});

/** The bound branch's outcome; `stuck`: stopped, but it outlived the stop. */
type AtBound = 'admitted' | 'replaced' | 'released' | 'stuck';

/**
 * A probe verdict, then its settle on the fake clock: `ms` to leave, or
 * outliving the bound (`peer_held`); `atBound` is what the bound branch
 * settles another build with. `DEADLINE`: the final shortened probe runs out
 * at the bound.
 */
type Step =
  | { readonly probe: Probe; readonly ms?: number; readonly atBound?: AtBound }
  | 'deadline';
const leaves = (probe: Probe, ms: number, atBound?: AtBound): Step => ({
  probe,
  ms,
  ...(atBound && { atBound }),
});
const outlives = (probe: Probe, atBound?: AtBound): Step => ({
  probe,
  ...(atBound && { atBound }),
});
const ABSENT: Step = { probe: { kind: 'absent' }, ms: 0 };
const DEADLINE: Step = 'deadline';

let clock = 0;
let now: jest.SpiedFunction<typeof performance.now>;
const probeTimeouts: number[] = [];
/** The bound branch's calls, as the fake clock read at each. */
const boundCalls: number[] = [];

function script(steps: readonly Step[]): void {
  const pending = [...steps];
  let settleMs: number | undefined;
  let atBound: AtBound | undefined;
  jest.mocked(probeElectronDaemonW5).mockImplementation((timeoutMs) => {
    probeTimeouts.push(timeoutMs);
    const step = pending.shift();
    if (!step) return Promise.reject(new Error('unscripted probe'));
    if (step !== 'deadline') {
      settleMs = step.ms;
      atBound = step.atBound;
      return Promise.resolve(step.probe);
    }
    clock += timeoutMs;
    return Promise.reject(
      new CanopyClientError({
        kind: 'deadline_exceeded',
        message: 'Late.',
        retry: { kind: 'never' },
      }),
    );
  });
  jest.mocked(settleRefusedW5Daemon).mockImplementation((_d, timeoutMs) => {
    if (timeoutMs === 0) {
      boundCalls.push(clock);
      if (atBound === undefined)
        return Promise.reject(new Error('unscripted bound'));
      return atBound === 'stuck'
        ? Promise.reject(canopyDaemonRefusalError('peer_held', 'Stopping.'))
        : Promise.resolve(atBound);
    }
    clock += settleMs ?? timeoutMs;
    return settleMs === undefined
      ? Promise.reject(canopyDaemonRefusalError('peer_held', 'Still running.'))
      : Promise.resolve('released');
  });
}

const handoff = (): ReturnType<typeof runW5FlipHandoff> =>
  runW5FlipHandoff({
    admission: { kind: 'admitted' },
    signal: new AbortController().signal,
  });

beforeEach(() => {
  clock = 0;
  probeTimeouts.length = 0;
  boundCalls.length = 0;
  jest.mocked(deferW5FlipBackup).mockClear();
  now = jest.spyOn(performance, 'now').mockImplementation(() => clock);
});
afterEach(() => now.mockRestore());

describe('GB12 flip launch: waiting out a daemon before attach or spawn', () => {
  // An attach defers the backup before the files context and again after
  // recovery; a spawn defers it only once.
  it.each<[string, 'attach' | 'spawn', ...Step[]]>([
    ['document wait outlives the bound', 'attach', outlives(DOC)],
    ['document wait ends at the bound', 'attach', leaves(DOC, 45_000)],
    ['skew leaves, document wait', 'attach', leaves(SKEW, 1), outlives(DOC)],
    ['final probe runs out', 'attach', leaves(DOC, 40_000), DEADLINE],
    ['document-wait daemon leaves', 'spawn', leaves(DOC, 2_000), ABSENT],
  ])('%s', async (_name, path, ...steps) => {
    script(steps);
    await expect(handoff()).resolves.toBeDefined();
    expect(deferW5FlipBackup).toHaveBeenCalledTimes(path === 'attach' ? 2 : 1);
  });

  it('shortens the final probe to what is left of the bound', async () => {
    script([leaves(DOC, 40_000), DEADLINE]);
    await handoff();
    expect(probeTimeouts).toEqual([30_000, 5_000]);
  });

  it.each<[string, 'peer_held' | 'version_skew', ...Step[]]>([
    ['skew outlives the bound', 'version_skew', outlives(SKEW)],
    ['document wait, skew', 'version_skew', leaves(DOC, 1), outlives(SKEW)],
    ['no W5 outlives the bound', 'peer_held', outlives(NO_W5)],
    ['no W5 ends at the bound', 'peer_held', leaves(NO_W5, 45_000)],
    ['skew, final probe out', 'version_skew', leaves(SKEW, 40_000), DEADLINE],
  ])('refuses: %s', async (_name, reason, ...steps) => {
    script(steps);
    await expect(handoff()).rejects.toMatchObject({ reason, stage: 'probe' });
    expect(deferW5FlipBackup).not.toHaveBeenCalled();
  });
});

// CAN-8314: the bound branch for another build runs once, however the bound
// runs out; a stop never asks for another probe, so it stops at most once.
describe('GB12 flip launch: another build at the bound (CAN-8314)', () => {
  it.each<[string, 'attach' | 'spawn', number[], ...Step[]]>([
    ['stopped and replaced', 'spawn', [45_000], outlives(OTHER, 'replaced')],
    ['attached', 'attach', [45_000], outlives(OTHER, 'admitted')],
    [
      'final probe runs out, then stopped',
      'spawn',
      [45_000],
      leaves(OTHER, 40_000, 'replaced'),
      DEADLINE,
    ],
    [
      'gone before the stop, then nothing published',
      'spawn',
      [45_000],
      leaves(OTHER, 45_000, 'released'),
      ABSENT,
    ],
    [
      'gone before the stop, a same-build daemon in its place',
      'attach',
      [45_000],
      leaves(OTHER, 45_000, 'released'),
      { probe: { kind: 'accept' } },
    ],
    [
      'gone before the stop, another build in its place, stopped',
      'spawn',
      [45_000, 45_000],
      leaves(OTHER, 45_000, 'released'),
      outlives(OTHER, 'replaced'),
    ],
    [
      'gone before the stop twice',
      'spawn',
      [45_000, 45_000],
      leaves(OTHER, 45_000, 'released'),
      outlives(OTHER, 'released'),
    ],
  ])('%s', async (_name, path, bound, ...steps) => {
    script(steps);
    await expect(handoff()).resolves.toBeDefined();
    expect(boundCalls).toEqual(bound);
    expect(deferW5FlipBackup).toHaveBeenCalledTimes(path === 'attach' ? 2 : 1);
  });

  it('gives the probe past the bound a full timeout', async () => {
    script([leaves(OTHER, 45_000, 'released'), ABSENT]);
    await handoff();
    expect(probeTimeouts).toEqual([30_000, 30_000]);
  });

  it('degrades, stopping once, when the stopped daemon outlives its stop', async () => {
    script([outlives(OTHER, 'stuck')]);
    await expect(handoff()).rejects.toMatchObject({
      reason: 'peer_held',
      stage: 'probe',
    });
    expect(boundCalls).toEqual([45_000]);
    expect(deferW5FlipBackup).not.toHaveBeenCalled();
  });
});
