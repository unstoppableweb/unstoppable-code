import { execFile, execFileSync } from 'node:child_process';
import { getLinuxProbeEnv } from '@canopy/execution-engine/pipelines/config-paths';

type SecretServiceState = 'secure' | 'unavailable' | 'locked';

interface GdbusCall {
  readonly destination: string;
  readonly objectPath: string;
  readonly method: string;
  readonly args: readonly string[];
}

const PROBE_DEADLINE_MS = 1500;

function gdbusArgs(request: GdbusCall): string[] {
  return [
    'call',
    '--session',
    '--dest',
    request.destination,
    '--object-path',
    request.objectPath,
    '--method',
    request.method,
    '--timeout',
    '1',
    ...request.args,
  ];
}

function remainingTimeout(deadline: number): number {
  const timeout = Math.ceil(deadline - performance.now());
  if (timeout <= 0) throw new Error('Secret Service probe deadline');
  return timeout;
}

function gdbusOptions(timeout: number): {
  encoding: 'utf8';
  timeout: number;
  killSignal: 'SIGKILL';
  maxBuffer: number;
  env: NodeJS.ProcessEnv;
} {
  return {
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 4096,
    env: getLinuxProbeEnv(),
  };
}

function* secretServiceProbe(): Generator<
  GdbusCall,
  SecretServiceState,
  string
> {
  const ownerReply = yield {
    destination: 'org.freedesktop.DBus',
    objectPath: '/org/freedesktop/DBus',
    method: 'org.freedesktop.DBus.GetNameOwner',
    args: ['org.freedesktop.secrets'],
  };
  const owner = /^\('(:[0-9]+\.[0-9]+)',\)$/.exec(ownerReply)?.[1];
  if (!owner) return 'unavailable';
  const aliasReply = yield {
    destination: owner,
    objectPath: '/org/freedesktop/secrets',
    method: 'org.freedesktop.Secret.Service.ReadAlias',
    args: ['default'],
  };
  const collection = /^\(objectpath '((?:\/[A-Za-z0-9_]+)+)',\)$/.exec(
    aliasReply,
  )?.[1];
  if (!collection) return 'unavailable';
  const locked = yield {
    destination: owner,
    objectPath: collection,
    method: 'org.freedesktop.DBus.Properties.Get',
    args: ['org.freedesktop.Secret.Collection', 'Locked'],
  };
  if (locked === '(<true>,)') return 'locked';
  if (locked === '(<false>,)') return 'secure';
  return 'unavailable';
}

function call(request: GdbusCall, deadline: number): string {
  return execFileSync('/usr/bin/gdbus', gdbusArgs(request), {
    ...gdbusOptions(remainingTimeout(deadline)),
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function callAsync(request: GdbusCall, deadline: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      '/usr/bin/gdbus',
      gdbusArgs(request),
      gdbusOptions(remainingTimeout(deadline)),
      (error, stdout) => {
        if (error) reject(new Error('Secret Service probe failed'));
        else resolve(stdout.trim());
      },
    );
    child.stdin?.end();
  });
}

export function getLinuxSecretServiceState(): SecretServiceState {
  try {
    const deadline = performance.now() + PROBE_DEADLINE_MS;
    const probe = secretServiceProbe();
    let step = probe.next();
    while (!step.done) step = probe.next(call(step.value, deadline));
    return step.value;
  } catch {
    return 'unavailable';
  }
}

export async function getLinuxSecretServiceStateAsync(): Promise<SecretServiceState> {
  try {
    const deadline = performance.now() + PROBE_DEADLINE_MS;
    const probe = secretServiceProbe();
    let step = probe.next();
    while (!step.done) step = probe.next(await callAsync(step.value, deadline));
    return step.value;
  } catch {
    return 'unavailable';
  }
}
