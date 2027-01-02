import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import type { R0KillableWriterHost } from './chat-r0-commit-workload';

const REPO_ROOT = resolve(__dirname, '../../../../../..');
const CHILD_PRELOAD = pathToFileURL(
  join(__dirname, 'chat-writer-child-preload.ts'),
).href;
const CHILD_ENTRY = join(__dirname, 'chat-writer-child-entry.ts');

const HARD_TIMEOUT_MS = 150_000;

const MAX_SOCKET_PATH_BYTES = 103;

function socketPathFor(directory: string): string {
  const path = join(directory, 'w.sock');
  const bytes = Buffer.byteLength(path);
  if (bytes > MAX_SOCKET_PATH_BYTES)
    throw new Error(
      `The child writer's socket path is ${bytes} bytes, over the macOS limit of ${MAX_SOCKET_PATH_BYTES}: ${path}. Use a shorter TMPDIR.`,
    );
  return path;
}

export interface Reply {
  step: number;
  revision: number;
  applied: boolean;
}

export interface ChildWriter {
  readonly pid: number;
  send(step: number): Promise<Reply>;
  readonly paused: Promise<string>;
  kill(): Promise<void>;
}

interface Started {
  child: ChildProcess;
  pgid: number;
  timeout: ReturnType<typeof setTimeout>;
}

const started = new Map<number, Started>();
const groups = new Set<number>();

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

export function liveChildGroups(): number[] {
  return [...groups].filter(groupAlive);
}

function killGroup(pgid: number): void {
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch {}
}

async function stop({ child, pgid, timeout }: Started): Promise<void> {
  clearTimeout(timeout);
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    killGroup(pgid);
    await exited;
  } else {
    killGroup(pgid);
  }
  started.delete(pgid);
}

export const childWriterHost: R0KillableWriterHost = {
  start: ({ at, pauseStep, pauseAt }) =>
    startChildWriter({
      root: at,
      socketDirectory: dirname(at),
      pauseStep,
      pauseAt,
    }),
};

export async function reapChildWriters(): Promise<void> {
  await Promise.all([...started.values()].map(stop));
}

export async function startChildWriter(options: {
  root: string;
  socketDirectory: string;
  pauseStep?: string;
  pauseAt?: string;
}): Promise<ChildWriter> {
  const socketPath = socketPathFor(options.socketDirectory);
  const child = spawn(
    process.execPath,
    ['--import', CHILD_PRELOAD, '--import', 'tsx', CHILD_ENTRY],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: join(REPO_ROOT, 'tsconfig.base.json'),
        CANOPY_DATA_DIR: options.root,
        R0_WRITER_ROOT: options.root,
        R0_WRITER_SOCKET: socketPath,
        ...(options.pauseStep ? { R0_PAUSE_STEP: options.pauseStep } : {}),
        ...(options.pauseAt ? { R0_PAUSE_AT: options.pauseAt } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  );
  const pid = child.pid;
  if (pid === undefined) throw new Error('The child writer did not start');
  const spawnedAt = Date.now();
  let hardTimeoutFired = false;
  const entry: Started = {
    child,
    pgid: pid,
    timeout: setTimeout(() => {
      hardTimeoutFired = true;
      killGroup(pid);
    }, HARD_TIMEOUT_MS),
  };
  started.set(pid, entry);
  groups.add(pid);

  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const lines = createInterface({ input: child.stdout ?? process.stdin });
  const exited = once(child, 'exit').then((): never => {
    const cause = hardTimeoutFired
      ? `, killed by the ${HARD_TIMEOUT_MS} ms hard timeout`
      : '';
    throw new Error(
      `The child writer exited (code ${String(child.exitCode)}, signal ${String(child.signalCode)}${cause}) ${Date.now() - spawnedAt} ms after spawn: ${stderr.slice(-2000)}`,
    );
  });
  exited.catch(() => undefined);
  const marker = (prefix: string): Promise<string> =>
    Promise.race([
      new Promise<string>((resolveMarker) => {
        lines.on('line', (line) => {
          if (line.startsWith(prefix))
            resolveMarker(line.slice(prefix.length).trim());
        });
      }),
      exited,
    ]);
  const paused = marker('paused ');
  paused.catch(() => undefined);
  await marker('ready');

  const socket: Socket = createConnection(socketPath);
  await once(socket, 'connect');
  const replies = createInterface({ input: socket });
  const waiting = new Map<number, (reply: Reply) => void>();
  replies.on('line', (line) => {
    const reply: unknown = JSON.parse(line);
    if (
      typeof reply === 'object' &&
      reply !== null &&
      'step' in reply &&
      'revision' in reply &&
      'applied' in reply &&
      typeof reply.step === 'number' &&
      typeof reply.revision === 'number' &&
      typeof reply.applied === 'boolean'
    )
      waiting.get(reply.step)?.({
        step: reply.step,
        revision: reply.revision,
        applied: reply.applied,
      });
  });
  const closed = once(socket, 'close').then((): never => {
    throw new Error('The child writer closed its socket without replying');
  });
  closed.catch(() => undefined);

  return {
    pid,
    paused,
    send: (step: number): Promise<Reply> => {
      const reply = new Promise<Reply>((resolveReply) =>
        waiting.set(step, resolveReply),
      );
      socket.write(`${JSON.stringify({ step })}\n`);
      return Promise.race([reply, closed]);
    },
    kill: async (): Promise<void> => {
      await stop(entry);
      socket.destroy();
    },
  };
}
