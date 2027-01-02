import {
  createPlatformEndpointServices,
  hostPlatformOperatingSystem,
  hostPlatformServices,
} from '@canopy/core-platform';
import type {
  PlatformProcessIdentity,
  PlatformSupervisionServices,
} from '@canopy/core-runtime';

const LIST_ATTEMPTS = 3;
const LIST_RETRY_MS = 50;
const IDENTIFY_ATTEMPTS = 3;
const TRACE_CONCURRENCY = 4;
const TRACE_BUDGET_MS = 2_000;
const CONFIRM_SHARE = 0.4;
const PROOF_CONCURRENCY = 4;
const VERIFY_BUDGET_MS = 1_000;
const REAP_ROUND_BUDGET_MS = 3_000;
const GROUP_PROOF_BUDGET_MS = 1_500;

export type DescendantCleanup = 'none' | 'reaped' | 'unverified';

export type DescendantReapReason = 'proof-inconclusive' | 'verify-deadline';

export interface DescendantReap {
  readonly cleanup: DescendantCleanup;
  readonly reason?: DescendantReapReason;
}

interface SignalRound {
  readonly signalled: number[];
  readonly unknown: number[];
}

export type DescendantGroups = Map<number, Map<string, number>>;

let supervision: PlatformSupervisionServices | undefined;

function supervisionServices(): PlatformSupervisionServices {
  supervision ??= hostPlatformServices(
    createPlatformEndpointServices(hostPlatformOperatingSystem()),
  ).supervision;
  return supervision;
}

export function delay(
  ms: number,
  unref = false,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (unref) timer.unref();
    signal?.addEventListener('abort', done, { once: true });
  });
}

type Identify = NonNullable<PlatformSupervisionServices['identifyProcess']>;

async function identifySettled(
  identify: Identify,
  pid: number,
  signal: AbortSignal,
): Promise<PlatformProcessIdentity | undefined> {
  let found: PlatformProcessIdentity | undefined;
  for (let attempt = 1; attempt <= IDENTIFY_ATTEMPTS; attempt += 1) {
    if (attempt > 1) await delay(LIST_RETRY_MS, true, signal);
    if (signal.aborted) return found;
    found = await identify({ pid, signal }).catch(() => undefined);
    if (found?.state !== 'unverifiable') return found;
  }
  return found;
}

function timeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  void delay(ms, true).then(() => {
    controller.abort(new DOMException('The budget elapsed.', 'TimeoutError'));
  });
  return controller.signal;
}

function settleBy<T>(
  work: Promise<T>,
  signal: AbortSignal,
  fallback: T,
): Promise<T> {
  if (signal.aborted) return Promise.resolve(fallback);
  return new Promise<T>((resolve) => {
    const onAbort = (): void => resolve(fallback);
    signal.addEventListener('abort', onAbort, { once: true });
    work
      .then(resolve, () => resolve(fallback))
      .finally(() => {
        signal.removeEventListener('abort', onAbort);
      });
  });
}

function record(
  into: DescendantGroups,
  group: number,
  startIdentity: string,
  pid: number,
): void {
  const members = into.get(group);
  if (members) members.set(startIdentity, pid);
  else into.set(group, new Map([[startIdentity, pid]]));
}

function protectedGroup(group: number, rootPid: number): boolean {
  return group <= 1 || group === rootPid || group === process.pid;
}

async function trace(
  rootPid: number,
  into: DescendantGroups,
  services: PlatformSupervisionServices | undefined,
  budgetMs: number,
): Promise<boolean> {
  const supervisor = services ?? supervisionServices();
  const identify = supervisor.identifyProcess?.bind(supervisor);
  if (!identify) return false;
  const confirmMs = Math.round(budgetMs * CONFIRM_SHARE);
  const signal = timeoutSignal(budgetMs - confirmMs);
  const table = await supervisor
    .readProcessTable({ signal })
    .catch(() => undefined);
  if (table?.kind !== 'sampled') return false;
  const children = new Map<number, number[]>();
  for (const row of table.rows.values()) {
    const siblings = children.get(row.ppid);
    if (siblings) siblings.push(row.pid);
    else children.set(row.ppid, [row.pid]);
  }
  const candidates: Array<{ pid: number; ppid: number; pgid: number }> = [];
  const pending = [rootPid];
  const seen = new Set<number>(pending);
  while (pending.length > 0) {
    const pid = pending.pop();
    if (pid === undefined) break;
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      pending.push(child);
      const pgid = table.rows.get(child)?.pgid;
      if (pgid !== undefined && !protectedGroup(pgid, rootPid))
        candidates.push({ pid: child, ppid: pid, pgid });
    }
  }
  const identified: Array<{
    pid: number;
    ppid: number;
    pgid: number;
    startIdentity: string;
  }> = [];
  let next = 0;
  let complete = true;
  const worker = async (): Promise<void> => {
    while (next < candidates.length && !signal.aborted) {
      const candidate = candidates[next];
      next += 1;
      if (!candidate) break;
      const found = await identifySettled(identify, candidate.pid, signal);
      if (found?.state === 'absent') continue;
      if (
        found?.state !== 'running' ||
        found.processGroupId !== candidate.pgid
      ) {
        complete = false;
        continue;
      }
      identified.push({ ...candidate, startIdentity: found.startIdentity });
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(TRACE_CONCURRENCY, candidates.length) },
      worker,
    ),
  );
  if (next < candidates.length) complete = false;
  if (identified.length === 0) return complete;
  const confirm = await supervisor
    .readProcessTable({ signal: timeoutSignal(confirmMs) })
    .catch(() => undefined);
  if (confirm?.kind !== 'sampled') return false;
  for (const entry of identified) {
    const row = confirm.rows.get(entry.pid);
    if (!row) continue;
    if (row.ppid !== entry.ppid || row.pgid !== entry.pgid) {
      complete = false;
      continue;
    }
    record(into, entry.pgid, entry.startIdentity, entry.pid);
  }
  return complete;
}

export function traceWithin(
  rootPid: number,
  into: DescendantGroups,
  budgetMs: number = TRACE_BUDGET_MS,
  services?: PlatformSupervisionServices,
): Promise<boolean> {
  const traced = trace(rootPid, into, services, budgetMs).catch(() => false);
  return Promise.race([traced, delay(budgetMs, true).then(() => false)]);
}

type Proof = 'proven' | 'notOurs' | 'unknown';

async function recordedMemberRemains(
  services: PlatformSupervisionServices,
  group: number,
  members: ReadonlyMap<string, number>,
  signal: AbortSignal,
): Promise<Proof> {
  const identify = services.identifyProcess?.bind(services);
  if (!identify) return 'unknown';
  let unknown = false;
  for (const [startIdentity, pid] of members) {
    if (signal.aborted) return 'unknown';
    const found = await identifySettled(identify, pid, signal);
    if (
      found?.state === 'running' &&
      found.startIdentity === startIdentity &&
      found.processGroupId === group
    )
      return 'proven';
    if (!found || found.state === 'unverifiable') unknown = true;
  }
  return unknown ? 'unknown' : 'notOurs';
}

async function stillOurs(
  services: PlatformSupervisionServices,
  group: number,
  members: Map<string, number>,
  signal: AbortSignal,
  recordMembers: boolean,
): Promise<Proof> {
  const directProof = await recordedMemberRemains(
    services,
    group,
    members,
    signal,
  );
  const direct = directProof === 'proven';
  if (!services.listProcessGroup || (direct && !recordMembers))
    return directProof;
  let listed:
    | Awaited<
        ReturnType<NonNullable<PlatformSupervisionServices['listProcessGroup']>>
      >
    | undefined;
  const attempts = direct ? 1 : LIST_ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (signal.aborted) break;
    listed = await services
      .listProcessGroup({ processGroupId: group, signal })
      .catch(() => undefined);
    if (listed?.state === 'listed' || attempt === attempts) break;
    await delay(LIST_RETRY_MS);
  }
  if (listed?.state !== 'listed')
    return direct
      ? recordedMemberRemains(services, group, members, signal)
      : 'unknown';
  const proven = listed.members.some((member) =>
    members.has(member.startIdentity),
  );
  if (!proven) return 'notOurs';
  const freshProof = await recordedMemberRemains(
    services,
    group,
    members,
    signal,
  );
  if (freshProof !== 'proven') return freshProof;
  for (const member of listed.members)
    members.set(member.startIdentity, member.pid);
  return 'proven';
}

function signalGroup(group: number, name: NodeJS.Signals): void {
  try {
    process.kill(-group, name);
  } catch {}
}

async function signalProven(
  services: PlatformSupervisionServices,
  groups: DescendantGroups,
  candidates: Iterable<number>,
  rootPid: number,
  name: NodeJS.Signals,
  recordMembers: boolean,
): Promise<SignalRound> {
  const round = timeoutSignal(REAP_ROUND_BUDGET_MS);
  const queue = Array.from(candidates);
  const signalled: number[] = [];
  const unknown: number[] = [];
  const worker = async (): Promise<void> => {
    for (
      let group = queue.shift();
      group !== undefined;
      group = queue.shift()
    ) {
      if (round.aborted) {
        unknown.push(group, ...queue.splice(0));
        return;
      }
      const members = groups.get(group);
      if (!members || protectedGroup(group, rootPid)) continue;
      const signal = AbortSignal.any([
        round,
        timeoutSignal(GROUP_PROOF_BUDGET_MS),
      ]);
      const proof = await settleBy(
        stillOurs(services, group, members, signal, recordMembers),
        signal,
        'unknown',
      );
      if (proof === 'proven') {
        signalGroup(group, name);
        signalled.push(group);
      } else if (proof === 'unknown') unknown.push(group);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(PROOF_CONCURRENCY, queue.length) }, worker),
  );
  return { signalled, unknown };
}

export async function reapDescendantGroups(
  groups: DescendantGroups,
  rootPid: number,
  graceMs: number,
  services?: PlatformSupervisionServices,
): Promise<DescendantCleanup> {
  return (
    await reapDescendantGroupsWithReason(groups, rootPid, graceMs, services)
  ).cleanup;
}

export async function reapDescendantGroupsWithReason(
  groups: DescendantGroups,
  rootPid: number,
  graceMs: number,
  services?: PlatformSupervisionServices,
): Promise<DescendantReap> {
  if (groups.size === 0) return { cleanup: 'none' };
  const supervisor = services ?? supervisionServices();
  const signalled = new Set<number>();
  let unknown: readonly number[];
  if (graceMs <= 0) {
    const killed = await signalProven(
      supervisor,
      groups,
      groups.keys(),
      rootPid,
      'SIGKILL',
      false,
    );
    for (const group of killed.signalled) signalled.add(group);
    unknown = killed.unknown;
  } else {
    const first = await signalProven(
      supervisor,
      groups,
      groups.keys(),
      rootPid,
      'SIGTERM',
      true,
    );
    for (const group of first.signalled) signalled.add(group);
    const retry = [...first.signalled, ...first.unknown];
    unknown = [];
    if (retry.length > 0) {
      if (first.signalled.length > 0) await delay(graceMs);
      const killed = await signalProven(
        supervisor,
        groups,
        retry,
        rootPid,
        'SIGKILL',
        false,
      );
      for (const group of killed.signalled) signalled.add(group);
      unknown = killed.unknown;
    }
  }
  if (unknown.length > 0)
    return { cleanup: 'unverified', reason: 'proof-inconclusive' };
  if (signalled.size === 0) return { cleanup: 'none' };
  return (await verifyGone(supervisor, groups, [...signalled]))
    ? { cleanup: 'reaped' }
    : { cleanup: 'unverified', reason: 'verify-deadline' };
}

async function verifyGone(
  services: PlatformSupervisionServices,
  groups: DescendantGroups,
  killed: readonly number[],
): Promise<boolean> {
  const deadline = performance.now() + VERIFY_BUDGET_MS;
  for (const group of killed) {
    const members = groups.get(group);
    if (!members) continue;
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      const signal = timeoutSignal(
        Math.ceil(Math.min(GROUP_PROOF_BUDGET_MS, remaining)),
      );
      const proof = await settleBy(
        recordedMemberRemains(services, group, members, signal),
        signal,
        'unknown',
      );
      if (proof === 'notOurs') break;
      await delay(LIST_RETRY_MS);
    }
  }
  return true;
}
