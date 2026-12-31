import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type {
  ConnectedExecutionHostChannel,
  ExecutionHostChannel,
} from '@canopy/core-platform/execution-host/channel';
import {
  killProcessGroupByPid,
  signalExitedProcessGroup,
} from '@canopy/execution-engine/node/lib/process-kill';
import {
  spawnProviderProcessDirect,
  type ProviderProcess,
  type ProviderProcessOwner,
  type ProviderProcessSpawner,
} from '@canopy/execution-engine/node/provider-process/spawn';
import {
  isProviderProcessHostRequest,
  PROVIDER_PROCESS_STDERR_LIMIT_BYTES,
  PROVIDER_PROCESS_STDOUT_WINDOW_BYTES,
  type ProviderProcessHostRequest,
  type ProviderProcessHostResponse,
} from './protocol';

const SHUTDOWN_STOP_TIMEOUT_MS = 5_000;

export interface ProviderProcessHostChildSnapshot {
  readonly requestId: string;
  readonly pid: number | undefined;
  readonly owner: ProviderProcessOwner;
  readonly stderrTruncated: boolean;
}

export interface ProviderProcessHostHandle {
  shutdown(): Promise<void>;
  liveChildren(): readonly ProviderProcessHostChildSnapshot[];
}

interface HostedChild {
  readonly requestId: string;
  readonly child: ProviderProcess;
  readonly owner: ProviderProcessOwner;
  exited: boolean;
  credit: number;
  draining: boolean;
  stdoutTruncated: boolean;
  stderrBytes: number;
  stderrTruncated: boolean;
  readonly reapsDescendants: boolean;
  stop?: Promise<void>;
}

type SpawnRequest = Extract<ProviderProcessHostRequest, { type: 'spawn' }>;

export function startProviderProcessHost(
  channel: ExecutionHostChannel,
  exitProcess: (code: number) => void = (code) => process.exit(code),
  spawner: ProviderProcessSpawner = spawnProviderProcessDirect,
): ProviderProcessHostHandle {
  const tracked = new Map<string, HostedChild>();
  const stopsInFlight = new Set<Promise<void>>();
  const closedReapers = new Map<string, HostedChild>();
  let shuttingDown = false;
  let shutdownPromise: Promise<void> | undefined;

  const post = (message: ProviderProcessHostResponse): void => {
    try {
      channel.postMessage(message);
    } catch {}
  };

  const refuse = (requestId: string): void => {
    post({
      type: 'error',
      requestId,
      message: 'The provider process host is not accepting this spawn.',
      code: 'ERR_PROVIDER_PROCESS_HOST_REFUSED',
    });
    post({ type: 'close', requestId, code: null, signal: null });
  };

  const start = (request: SpawnRequest): void => {
    const { requestId } = request;
    if (shuttingDown || tracked.has(requestId)) {
      refuse(requestId);
      return;
    }
    const child = spawner({
      command: request.command,
      args: request.args,
      cwd: request.cwd,
      env: request.env,
      owner: request.owner,
      windowsVerbatimArguments: request.windowsVerbatimArguments,
      ...(request.stdin ? { stdin: request.stdin } : {}),
      ...(request.reapDescendantGroups ? { reapDescendantGroups: true } : {}),
    });
    const hosted: HostedChild = {
      requestId,
      child,
      owner: request.owner,
      exited: false,
      credit: PROVIDER_PROCESS_STDOUT_WINDOW_BYTES,
      draining: false,
      stdoutTruncated: false,
      stderrBytes: 0,
      stderrTruncated: false,
      reapsDescendants:
        request.reapDescendantGroups === true &&
        hostPlatformOperatingSystem() !== 'win32',
    };
    tracked.set(requestId, hosted);
    child.stdin?.on('error', () => undefined);
    child.stdout.on('data', (chunk: Buffer) => {
      if (hosted.stdoutTruncated) return;
      const forwarded = chunk.subarray(0, Math.max(hosted.credit, 0));
      if (forwarded.length > 0)
        post({
          type: 'stdout',
          requestId,
          dataBase64: forwarded.toString('base64'),
        });
      hosted.credit -= forwarded.length;
      if (forwarded.length < chunk.length) {
        if (hosted.draining) {
          hosted.stdoutTruncated = true;
          return;
        }
        child.stdout.pause();
        child.stdout.unshift(chunk.subarray(forwarded.length));
        return;
      }
      if (hosted.credit <= 0 && !hosted.draining) child.stdout.pause();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (hosted.stderrTruncated) return;
      if (
        hosted.stderrBytes + chunk.length >
        PROVIDER_PROCESS_STDERR_LIMIT_BYTES
      ) {
        hosted.stderrTruncated = true;
        return;
      }
      hosted.stderrBytes += chunk.length;
      post({
        type: 'stderr',
        requestId,
        dataBase64: chunk.toString('base64'),
      });
    });
    child.once('error', (error) => {
      post({
        type: 'error',
        requestId,
        message: error.message,
        ...(error.code === undefined ? {} : { code: error.code }),
      });
    });
    child.once('exit', (code, signal) => {
      hosted.exited = true;
      post({ type: 'exit', requestId, code, signal });
    });
    child.once('close', (code, signal) => {
      tracked.delete(requestId);
      if (hosted.reapsDescendants) closedReapers.set(requestId, hosted);
      post({ type: 'close', requestId, code, signal });
    });
    const pid = child.pid;
    if (pid !== undefined) post({ type: 'started', requestId, pid });
  };

  const stopChild = (hosted: HostedChild, graceMs: number): Promise<void> => {
    hosted.draining = true;
    hosted.child.stdout.resume();
    if (hosted.stop) return hosted.stop;
    const stopping = hosted.child.stop({ graceMs });
    const settled = hosted.reapsDescendants
      ? stopping
          .then(() => hosted.child.stopCleanup?.())
          .catch(() => 'unverified' as const)
          .then((cleanup) => {
            if (cleanup)
              post({ type: 'stopped', requestId: hosted.requestId, cleanup });
          })
      : stopping.catch(() => undefined);
    hosted.stop = settled;
    stopsInFlight.add(settled);
    void settled.finally(() => {
      stopsInFlight.delete(settled);
      closedReapers.delete(hosted.requestId);
    });
    return settled;
  };

  const shutdown = (): Promise<void> => {
    shutdownPromise ??= (async (): Promise<void> => {
      shuttingDown = true;
      for (const hosted of tracked.values()) {
        const pid = hosted.child.pid;
        if (pid === undefined) continue;
        if (hosted.reapsDescendants && !hosted.exited) continue;
        if (hosted.exited) signalExitedProcessGroup(pid, 'SIGKILL');
        else void killProcessGroupByPid(pid, 'SIGKILL').catch(() => undefined);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.all([
            ...Array.from(
              [...tracked.values(), ...closedReapers.values()],
              (hosted) => stopChild(hosted, 0),
            ),
            ...Array.from(stopsInFlight, (stop) => stop.catch(() => undefined)),
          ]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, SHUTDOWN_STOP_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      post({ type: 'shutdown-complete' });
      exitProcess(0);
    })();
    return shutdownPromise;
  };

  const handle = (request: ProviderProcessHostRequest): void => {
    if (request.type === 'shutdown') {
      void shutdown();
      return;
    }
    if (request.type === 'spawn') {
      start(request);
      return;
    }
    if (request.type === 'stop') {
      const closed = closedReapers.get(request.requestId);
      if (closed) {
        void stopChild(closed, request.graceMs);
        return;
      }
    }
    const hosted = tracked.get(request.requestId);
    if (!hosted) {
      if (request.type === 'stop')
        post({
          type: 'stopped',
          requestId: request.requestId,
          cleanup: 'unverified',
        });
      return;
    }
    const { child } = hosted;
    switch (request.type) {
      case 'stdin':
        try {
          child.stdin?.write(Buffer.from(request.dataBase64, 'base64'));
        } catch {}
        return;
      case 'stdin-end':
        child.stdin?.end();
        return;
      case 'stdout-ack':
        hosted.credit = Math.min(
          PROVIDER_PROCESS_STDOUT_WINDOW_BYTES,
          hosted.credit + request.bytes,
        );
        if (hosted.credit > 0 || hosted.draining) child.stdout.resume();
        return;
      case 'stop':
        void stopChild(hosted, request.graceMs);
        return;
      case 'record-descendants':
        child.recordDescendants?.();
        return;
    }
  };

  channel.on('message', ({ data }) => {
    if (isProviderProcessHostRequest(data)) handle(data);
  });

  return {
    shutdown,
    liveChildren: () =>
      Array.from(tracked, ([requestId, hosted]) => ({
        requestId,
        pid: hosted.child.pid,
        owner: hosted.owner,
        stderrTruncated: hosted.stderrTruncated,
      })),
  };
}

export function serveProviderProcessHost(
  channel: ConnectedExecutionHostChannel,
): ProviderProcessHostHandle {
  const host = startProviderProcessHost(channel, (code) => channel.exit(code));
  channel.onDisconnect(() => {
    void host.shutdown();
  });
  return host;
}
