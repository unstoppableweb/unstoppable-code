import type { PlatformSupervisionServices } from '../../../platform/platform-services';
import { FORCE_KILL_DELAY_MS } from './process-runner';
import type {
  ScriptRunChild,
  ScriptRunChildReap,
  ScriptRunChildReapOptions,
} from './script-run-log';

export type ScriptRunChildStop =
  | 'stopped'
  | 'still_running'
  | 'gone'
  | 'not_same'
  | 'unverifiable'
  | 'group_remains';

export type ScriptRunChildStopMode = 'stop' | 'force';

export interface ScriptRunChildStopOptions {
  readonly child: ScriptRunChild;
  readonly mode: ScriptRunChildStopMode;
  readonly supervision: Pick<
    PlatformSupervisionServices,
    'inspectProcess' | 'identifyProcess' | 'terminateIdentifiedProcess'
  >;
  readonly kill?: ScriptRunSignal;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly graceMs?: number;
  readonly pollMs?: number;
}

export function isScriptRunChildIdentified(
  child: ScriptRunChild,
): child is ScriptRunChild & {
  startIdentity: string;
  processGroupId: number;
  executablePath: string;
} {
  return (
    child.startIdentity !== undefined &&
    child.processGroupId !== undefined &&
    child.executablePath !== undefined
  );
}

const WINDOWS_START_IDENTITY = /^win32:v1:([1-9]\d{0,9}):\d{20}$/;

export function isScriptRunChildWindowsIdentified(
  child: ScriptRunChild,
): child is ScriptRunChild & { startIdentity: string } {
  const match =
    child.startIdentity === undefined
      ? null
      : WINDOWS_START_IDENTITY.exec(child.startIdentity);
  return (
    child.processGroupId === undefined &&
    child.executablePath === undefined &&
    match !== null &&
    match[1] === String(child.pid)
  );
}

export function isScriptRunChildProven(child: ScriptRunChild): boolean {
  return (
    isScriptRunChildIdentified(child) ||
    isScriptRunChildWindowsIdentified(child)
  );
}

async function stopWindowsScriptRunChild(
  child: ScriptRunChild & { startIdentity: string },
  supervision: Pick<PlatformSupervisionServices, 'terminateIdentifiedProcess'>,
): Promise<ScriptRunChildStop> {
  const terminate = supervision.terminateIdentifiedProcess;
  if (!terminate) return 'unverifiable';
  const ended = await terminate({
    pid: child.pid,
    startIdentity: child.startIdentity,
  }).catch((): { state: 'unverifiable' } => ({ state: 'unverifiable' }));
  switch (ended.state) {
    case 'terminated':
      return 'stopped';
    case 'absent':
      return 'gone';
    case 'not_same':
      return 'not_same';
    case 'still_running':
      return 'still_running';
    default:
      return 'unverifiable';
  }
}

export type ScriptRunSignal = (
  target: number,
  signal: 'SIGTERM' | 'SIGKILL' | 0,
) => void;

const processKill: ScriptRunSignal = (target, signal): void => {
  process.kill(target, signal);
};

export function scriptRunGroupRemains(
  processGroupId: number,
  kill: ScriptRunSignal = processKill,
): boolean {
  try {
    kill(-processGroupId, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== 'ESRCH';
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

export async function stopScriptRunChild(
  options: ScriptRunChildStopOptions,
): Promise<ScriptRunChildStop> {
  const { child, mode, supervision } = options;
  const kill = options.kill ?? processKill;
  const sleep =
    options.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? ((): number => performance.now());
  const graceMs = options.graceMs ?? FORCE_KILL_DELAY_MS;
  const pollMs = options.pollMs ?? 100;
  const within = async <T>(
    settled: () => Promise<T | undefined>,
  ): Promise<T | undefined> => {
    const deadline = now() + graceMs;
    while (now() < deadline) {
      await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
      const answer = await settled();
      if (answer !== undefined) return answer;
    }
    return undefined;
  };
  const signal = (target: number, sig: 'SIGTERM' | 'SIGKILL'): boolean => {
    try {
      kill(target, sig);
      return true;
    } catch (error) {
      if (errorCode(error) === 'ESRCH') return false;
      throw error;
    }
  };
  if (isScriptRunChildIdentified(child)) {
    const identify = supervision.identifyProcess;
    if (!identify) return 'unverifiable';
    const proof = async (): Promise<
      'match' | 'absent' | 'reused' | 'changed' | 'unverifiable'
    > => {
      const found = await identify({ pid: child.pid }).catch(
        (): { state: 'unverifiable' } => ({ state: 'unverifiable' }),
      );
      if (found.state === 'absent') return 'absent';
      if (found.state !== 'running') return 'unverifiable';
      if (found.startIdentity !== child.startIdentity) return 'reused';
      return found.processGroupId === child.processGroupId &&
        found.executablePath === child.executablePath
        ? 'match'
        : 'changed';
    };
    const group = child.processGroupId;
    const ended = (): boolean => !scriptRunGroupRemains(group, kill);
    const first = await proof();
    if (first === 'absent') return ended() ? 'gone' : 'group_remains';
    if (first === 'reused') return ended() ? 'not_same' : 'unverifiable';
    if (first === 'changed') return 'unverifiable';
    if (first === 'unverifiable') return 'unverifiable';
    if (!signal(-group, 'SIGTERM')) return 'gone';
    const settled = await within(async () => {
      const seen = await proof();
      return (seen === 'absent' || seen === 'reused') && ended()
        ? 'stopped'
        : undefined;
    });
    if (settled !== undefined) return settled;
    const last = await proof();
    if (last === 'match') {
      signal(-group, 'SIGKILL');
      return 'stopped';
    }
    if ((last === 'absent' || last === 'reused') && ended()) return 'stopped';
    return last === 'absent' ? 'group_remains' : 'still_running';
  }
  if (isScriptRunChildWindowsIdentified(child))
    return stopWindowsScriptRunChild(child, supervision);
  const alive = async (): Promise<boolean> =>
    (await supervision.inspectProcess({ pid: child.pid })).state !== 'absent';
  if (!(await alive())) return 'gone';
  if (mode === 'force')
    return signal(child.pid, 'SIGKILL') ? 'stopped' : 'gone';
  if (!signal(child.pid, 'SIGTERM')) return 'gone';
  return (
    (await within(async () =>
      (await alive()) ? undefined : ('stopped' as const),
    )) ?? 'still_running'
  );
}

export const SCRIPT_RUN_MARKER_ENV = 'CANOPY_SCRIPT_RUN_ID';

export interface ScriptRunGroupMember {
  readonly pid: number;
  readonly startIdentity: string;
  readonly startedAtMs: number;
  readonly command: string;
  readonly carriesRunId: boolean;
}

export type ScriptRunGroupListing =
  | {
      readonly kind: 'members';
      readonly members: readonly ScriptRunGroupMember[];
      readonly offerable: boolean;
    }
  | { readonly kind: 'not_group' | 'unverifiable' | 'unsupported' };

export interface ScriptRunGroupOptions {
  readonly child: ScriptRunChild;
  readonly runStartedAtMs: number;
  readonly runId: string;
  readonly supervision: Pick<
    PlatformSupervisionServices,
    'identifyProcess' | 'listProcessGroup'
  >;
}

const START_SLACK_MS = 1000;

export async function listScriptRunGroup(
  options: ScriptRunGroupOptions,
): Promise<ScriptRunGroupListing> {
  const { child, supervision } = options;
  const { identifyProcess, listProcessGroup } = supervision;
  if (!identifyProcess || !listProcessGroup) return { kind: 'unsupported' };
  if (!isScriptRunChildIdentified(child)) return { kind: 'not_group' };
  const leader = await identifyProcess({ pid: child.pid }).catch(
    (): { state: 'unverifiable' } => ({ state: 'unverifiable' }),
  );
  if (leader.state === 'running') return { kind: 'not_group' };
  if (leader.state !== 'absent') return { kind: 'unverifiable' };
  const group = await listProcessGroup({
    processGroupId: child.processGroupId,
    runMarker: { name: SCRIPT_RUN_MARKER_ENV, value: options.runId },
  }).catch((): { state: 'unverifiable' } => ({ state: 'unverifiable' }));
  if (group.state !== 'listed') return { kind: 'unverifiable' };
  const earliest =
    Math.floor(options.runStartedAtMs / 1000) * 1000 - START_SLACK_MS;
  const members = group.members.map((member): ScriptRunGroupMember => ({
    pid: member.pid,
    startIdentity: member.startIdentity,
    startedAtMs: member.startedAtMs,
    command: member.command,
    carriesRunId: member.runMarker === 'match',
  }));
  return {
    kind: 'members',
    members,
    offerable:
      members.length > 0 &&
      members.every(
        (member) => member.carriesRunId && member.startedAtMs >= earliest,
      ),
  };
}

export type ScriptRunGroupMemberStop =
  | 'stopped'
  | 'killed'
  | 'gone'
  | 'not_same'
  | 'still_running';

export type ScriptRunGroupStop =
  | {
      readonly kind: 'done';
      readonly outcome: 'stopped' | 'still_running';
      readonly members: readonly {
        readonly pid: number;
        readonly outcome: ScriptRunGroupMemberStop;
      }[];
    }
  | { readonly kind: 'refused' }
  | { readonly kind: 'not_group' | 'unverifiable' | 'unsupported' };

export interface ScriptRunGroupStopOptions extends ScriptRunGroupOptions {
  readonly members: readonly {
    readonly pid: number;
    readonly startIdentity: string;
  }[];
  readonly kill?: ScriptRunSignal;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly graceMs?: number;
  readonly pollMs?: number;
}

export async function forceStopScriptRunGroup(
  options: ScriptRunGroupStopOptions,
): Promise<ScriptRunGroupStop> {
  const { child, supervision } = options;
  const kill = options.kill ?? processKill;
  const sleep =
    options.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? ((): number => performance.now());
  const graceMs = options.graceMs ?? 3000;
  const pollMs = options.pollMs ?? 100;
  const listing = await listScriptRunGroup(options);
  if (listing.kind !== 'members') return listing;
  const identify = supervision.identifyProcess;
  if (!identify || !isScriptRunChildIdentified(child))
    return { kind: 'unsupported' };
  const confirmed = new Map(
    options.members.map((member) => [member.pid, member.startIdentity]),
  );
  if (
    !listing.offerable ||
    confirmed.size !== options.members.length ||
    listing.members.some(
      (member) => confirmed.get(member.pid) !== member.startIdentity,
    )
  )
    return { kind: 'refused' };
  const group = child.processGroupId;
  const proof = async (
    pid: number,
    startIdentity: string,
  ): Promise<'match' | 'gone' | 'not_same' | 'unverifiable'> => {
    const found = await identify({ pid }).catch(
      (): { state: 'unverifiable' } => ({ state: 'unverifiable' }),
    );
    if (found.state === 'absent') return 'gone';
    if (found.state !== 'running') return 'unverifiable';
    if (found.startIdentity !== startIdentity) return 'gone';
    return found.processGroupId === group ? 'match' : 'not_same';
  };
  const send = (pid: number, sig: 'SIGTERM' | 'SIGKILL'): boolean => {
    try {
      kill(pid, sig);
      return true;
    } catch (error) {
      if (errorCode(error) === 'ESRCH') return false;
      throw error;
    }
  };
  const results = new Map<number, ScriptRunGroupMemberStop>();
  const signalled: { pid: number; startIdentity: string }[] = [];
  for (const member of options.members) {
    const seen = await proof(member.pid, member.startIdentity);
    if (seen === 'match' && send(member.pid, 'SIGTERM')) {
      signalled.push(member);
      continue;
    }
    results.set(
      member.pid,
      seen === 'match' || seen === 'gone' ? 'gone' : 'not_same',
    );
  }
  const remaining = async (): Promise<typeof signalled> => {
    const left: typeof signalled = [];
    for (const member of signalled)
      if ((await proof(member.pid, member.startIdentity)) !== 'gone')
        left.push(member);
    return left;
  };
  const deadline = now() + graceMs;
  let left = await remaining();
  while (left.length > 0 && now() < deadline) {
    await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
    left = await remaining();
  }
  const survivors = new Set(left.map((member) => member.pid));
  for (const member of signalled) {
    if (!survivors.has(member.pid)) {
      results.set(member.pid, 'stopped');
      continue;
    }
    const seen = await proof(member.pid, member.startIdentity);
    if (seen === 'match')
      results.set(
        member.pid,
        send(member.pid, 'SIGKILL') ? 'killed' : 'stopped',
      );
    else
      results.set(
        member.pid,
        seen === 'gone'
          ? 'stopped'
          : seen === 'not_same'
            ? 'not_same'
            : 'still_running',
      );
  }
  const settleUntil = now() + 1000;
  let empty = !scriptRunGroupRemains(group, kill);
  while (!empty && now() < settleUntil) {
    await sleep(Math.min(pollMs, Math.max(0, settleUntil - now())));
    empty = !scriptRunGroupRemains(group, kill);
  }
  return {
    kind: 'done',
    outcome: empty ? 'stopped' : 'still_running',
    members: options.members.map((member) => ({
      pid: member.pid,
      outcome: results.get(member.pid) ?? 'still_running',
    })),
  };
}

export async function identifyScriptRunChild(
  pid: number,
  supervision: Pick<
    PlatformSupervisionServices,
    'inspectProcess' | 'identifyProcess' | 'terminateIdentifiedProcess'
  >,
): Promise<ScriptRunChild | null> {
  if (supervision.terminateIdentifiedProcess) {
    const seen = await supervision
      .inspectProcess({ pid })
      .catch((): null => null);
    if (seen?.state === 'absent') return null;
    const child = {
      pid,
      ...(seen?.state === 'running' && { startIdentity: seen.startIdentity }),
    };
    return isScriptRunChildWindowsIdentified(child) ? child : { pid };
  }
  let found = await supervision.identifyProcess?.({ pid });
  for (
    let attempt = 0;
    attempt < 10 &&
    found?.state === 'running' &&
    found.executablePath === process.execPath;
    attempt += 1
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    found = await supervision.identifyProcess?.({ pid });
  }
  if (found?.state === 'running')
    return {
      pid,
      processGroupId: found.processGroupId,
      startIdentity: found.startIdentity,
      executablePath: found.executablePath,
    };
  return found?.state === 'absent' ? null : { pid };
}

export async function reapScriptRunChild(
  child: ScriptRunChild,
  options: ScriptRunChildReapOptions | undefined,
  supervision: Pick<
    PlatformSupervisionServices,
    'inspectProcess' | 'identifyProcess' | 'terminateIdentifiedProcess'
  >,
): Promise<ScriptRunChildReap> {
  if (isScriptRunChildWindowsIdentified(child))
    return reapWindowsScriptRunChild(child, options, supervision);
  if (!supervision.identifyProcess) {
    const seen = await supervision.inspectProcess({ pid: child.pid });
    return seen.state === 'absent' ? 'gone' : 'unproven';
  }
  const found = await supervision.identifyProcess({ pid: child.pid });
  if (found.state === 'absent')
    return child.processGroupId !== undefined &&
      scriptRunGroupRemains(child.processGroupId)
      ? 'unproven'
      : 'gone';
  if (
    found.state === 'running' &&
    child.startIdentity !== undefined &&
    found.startIdentity !== child.startIdentity
  )
    return child.processGroupId !== undefined &&
      scriptRunGroupRemains(child.processGroupId)
      ? 'unproven'
      : 'gone';
  if (
    found.state !== 'running' ||
    child.startIdentity === undefined ||
    child.processGroupId === undefined ||
    child.executablePath === undefined ||
    found.processGroupId !== child.processGroupId ||
    found.executablePath !== child.executablePath
  )
    return 'unproven';
  if (options?.signal === false) return 'unproven';
  try {
    process.kill(-child.processGroupId, 'SIGKILL');
  } catch (error) {
    const code: unknown =
      typeof error === 'object' && error !== null
        ? Reflect.get(error, 'code')
        : undefined;
    return code === 'ESRCH' ? 'gone' : 'unproven';
  }
  return 'reaped';
}

async function reapWindowsScriptRunChild(
  child: ScriptRunChild & { startIdentity: string },
  options: ScriptRunChildReapOptions | undefined,
  supervision: Pick<
    PlatformSupervisionServices,
    'inspectProcess' | 'terminateIdentifiedProcess'
  >,
): Promise<ScriptRunChildReap> {
  if (options?.signal === false || !supervision.terminateIdentifiedProcess) {
    const seen = await supervision
      .inspectProcess({ pid: child.pid })
      .catch((): { state: 'unverifiable' } => ({ state: 'unverifiable' }));
    if (seen.state === 'absent') return 'gone';
    return seen.state === 'running' &&
      seen.startIdentity !== child.startIdentity
      ? 'gone'
      : 'unproven';
  }
  const outcome = await stopWindowsScriptRunChild(child, supervision);
  if (outcome === 'stopped') return 'reaped';
  return outcome === 'gone' || outcome === 'not_same' ? 'gone' : 'unproven';
}
