import type {
  PlatformExecutionOutcome,
  PlatformExecutionProcess,
  PlatformExecutionProcessServices,
} from '@canopy/core-runtime';
import { TerminalHostSupervisor } from '@canopy/core-runtime/node/terminal/host';
import { encodeExecutionHostFrame } from '../execution-host/channel';
import type { ExecutionHostProcess } from '../execution-host/port';
import { createOwnedProcessHostPort } from '../execution-host/owned-process-host';

// A host killed as it spawns, over a scripted owned-process primitive: the
// messages posted while it was starting never reach its stdin.

function scriptedServices(
  frame?: Uint8Array,
  early = false,
): {
  services: PlatformExecutionProcessServices;
  start: () => void;
  written: Uint8Array[];
  terminated: string[];
  keepOutputs: boolean[];
  outcome: Promise<PlatformExecutionOutcome>;
} {
  const written: Uint8Array[] = [];
  const terminated: string[] = [];
  const keepOutputs: boolean[] = [];
  let finish: (outcome: PlatformExecutionOutcome) => void = () => undefined;
  const outcome = new Promise<PlatformExecutionOutcome>((resolve) => {
    finish = resolve;
  });
  let sent = false;
  let kept = false;
  const ended = {
    read: (): Promise<Uint8Array | null> =>
      (early ? Promise.resolve() : outcome).then(() =>
        (early || kept) && frame && !sent ? ((sent = true), frame) : null,
      ),
  };
  const child: PlatformExecutionProcess = {
    pid: 4242,
    stdin: {
      write: (bytes) => {
        written.push(bytes);
        return Promise.resolve();
      },
      end: () => Promise.resolve(),
    },
    stdout: {
      ...ended,
      acknowledge: () => undefined,
      discard: () => undefined,
    },
    stderr: null,
    outcome,
    terminate: (options) => {
      terminated.push(options?.mode ?? 'force');
      kept = options?.keepOutput === true;
      keepOutputs.push(kept);
      finish({
        kind: 'cancelled',
        code: null,
        signal: 'SIGTERM',
        output: kept ? 'complete' : 'discarded',
      });
      return Promise.resolve();
    },
  };
  let started: (process: PlatformExecutionProcess) => void = () => undefined;
  const launched = new Promise<PlatformExecutionProcess>((resolve) => {
    started = resolve;
  });
  return {
    services: {
      start: () => launched,
      shutdown: () => Promise.resolve(),
    },
    start: () => started(child),
    written,
    terminated,
    keepOutputs,
    outcome,
  };
}

const launch = (s: PlatformExecutionProcessServices): ExecutionHostProcess =>
  createOwnedProcessHostPort({
    services: s,
    nodeExecutable: process.execPath,
    entryDirectory: '/',
    cwd: '/',
    environment: () => ({}),
  }).launch({ entry: 't.js', serviceName: 't' });

describe('owned-process host killed while it starts', () => {
  it('never delivers what was posted before spawn to a host killed on spawn', async () => {
    const scripted = scriptedServices();
    const port = createOwnedProcessHostPort({
      services: scripted.services,
      nodeExecutable: '/usr/bin/node',
      entryDirectory: '/entries',
      cwd: '/',
      environment: () => ({}),
    });
    const host = port.launch({ entry: 'channel-host.js', serviceName: 'test' });
    const exited = new Promise<void>((resolve) => {
      host.once('exit', () => resolve());
    });
    host.postMessage({ type: 'build' });
    expect(host.kill()).toBe(false);
    host.once('spawn', () => {
      expect(host.kill()).toBe(true);
    });

    scripted.start();
    await exited;
    expect(scripted.terminated).toEqual(['graceful']);
    expect(scripted.written).toEqual([]);
  });

  it('drains late PID reply via keepOutput and discards on corrupt frames', async () => {
    const value = {
      session: { id: 't1' },
      pid: 52_345,
      cols: 80,
      rows: 24,
      outputOffset: 0,
      running: true,
    };
    const s = scriptedServices(
      encodeExecutionHostFrame({ kind: 'response', id: 1, ok: true, value }),
    );
    const reaped: number[] = [];
    const sup = new TerminalHostSupervisor({
      launch: (): ExecutionHostProcess => launch(s.services),
      requestTimeoutMs: 25,
      killProcessGroup: (pid): void => void reaped.push(pid),
    });
    s.start();
    const l = {
      projectId: 'p',
      worktreeId: 'w',
      root: '/',
      cwd: '/',
      environment: {},
      shell: { shell: '/bin/sh', args: [], shellBasename: 'sh' },
    };
    await expect(sup.create(l, 80, 24)).rejects.toMatchObject({
      error: { code: 'failed' },
    });
    await s.outcome;
    await new Promise((r) => setImmediate(r));
    expect([s.keepOutputs, reaped]).toEqual([[true, true], [52_345]]);
    const frame = encodeExecutionHostFrame({ kind: 'ready' });
    const bad = scriptedServices(
      Buffer.concat([Buffer.from('\u001ecanopy-host:!!!\n'), frame]),
      true,
    );
    const got: unknown[] = [];
    launch(bad.services).on('message', (m) => got.push(m));
    bad.start();
    await bad.outcome;
    expect([bad.keepOutputs, got]).toEqual([[false], []]);
  });
});
