import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import {
  constants,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rmdir,
  unlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { uptime } from 'node:os';
import { basename, isAbsolute, join, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

export interface CanopyStartupClaimOwner {
  readonly pid: number;
  readonly startIdentity: string;
}
export type CanopyStartupProcessInspection =
  | { readonly kind: 'alive'; readonly startIdentity: string }
  | { readonly kind: 'dead' | 'unknown' };
export interface CanopyStartupGuardRecovery {
  readonly format: 'owner_recorded' | 'unreadable' | 'legacy';
  readonly proof:
    | 'absent'
    | 'start_identity_changed'
    | 'before_boot'
    | 'age_bound';
}
export interface CanopyStartupClaimOptions {
  readonly dataRoot: string;
  readonly owner: CanopyStartupClaimOwner;
  readonly inspectProcess: (
    pid: number,
    signal?: AbortSignal,
  ) => Promise<CanopyStartupProcessInspection>;
  readonly onGuardRecovered?: (recovery: CanopyStartupGuardRecovery) => void;
  readonly bootTimeMs?: () => number;
  readonly wallClockMs?: () => number;
}
export interface CanopyStartupClaimAcquireOptions {
  readonly recoverDeparted?: boolean;
  readonly recoverOwnHandle?: object;
}
export interface CanopyStartupClaimRecovery {
  readonly endpointBound: boolean;
}
export type CanopyStartupClaimResult =
  | {
      readonly kind: 'acquired';
      readonly handle: object;
      readonly recovered?: CanopyStartupClaimRecovery;
    }
  | { readonly kind: 'held' }
  | {
      readonly kind: 'ambiguous';
      readonly cause?: CanopyStartupClaimAmbiguity;
      readonly errno?: string;
      readonly guardHolder?: CanopyStartupGuardHolder;
    };
export type CanopyStartupGuardHolder =
  | 'live'
  | 'unknown'
  | 'legacy'
  | 'unreadable'
  | 'unchecked';
export type CanopyStartupClaimAmbiguity =
  | 'stale_guard'
  | 'guard_io'
  | 'record_io';
export type CanopyStartupClaimReleaseResult =
  | 'released'
  | 'not_owner'
  | 'ambiguous';
export interface CanopyStartupClaimIdentity {
  readonly dataRoot: string;
  readonly claimId: string;
}
export interface CanopyStartupClaimReleaseOptions {
  readonly preserveEndpointBind?: boolean;
}
export interface CanopyStartupClaimPort {
  tryAcquire(
    signal?: AbortSignal,
    options?: CanopyStartupClaimAcquireOptions,
  ): Promise<CanopyStartupClaimResult>;
  adopt(
    handle: object,
    signal?: AbortSignal,
  ): Promise<CanopyStartupClaimResult>;
  release(
    handle: object,
    options?: CanopyStartupClaimReleaseOptions | AbortSignal,
  ): Promise<CanopyStartupClaimReleaseResult>;
  identity(handle: object): Promise<CanopyStartupClaimIdentity | null>;
  verify(claim: CanopyStartupClaimIdentity): Promise<boolean>;
  markEndpointBind(handle: object): Promise<boolean>;
}

const ownerSchema = z.object({
  pid: z.number().int().positive(),
  startIdentity: z.string().min(1),
});
const handleSchema = z.object({
  version: z.literal(1),
  dataRoot: z.string(),
  claimId: z.uuidv4(),
  launcher: ownerSchema,
});
const recordSchema = handleSchema.extend({
  owner: ownerSchema,
  endpointBound: z.literal(true).optional(),
});
type ClaimHandle = z.infer<typeof handleSchema>;
type ClaimRecord = z.infer<typeof recordSchema>;
const guardRecordSchema = ownerSchema.extend({
  version: z.number().int().min(2),
  nonce: z.uuid(),
});
type GuardRecord = z.infer<typeof guardRecordSchema>;
type GuardFallback<T> = (
  cause?: CanopyStartupClaimAmbiguity,
  errno?: string,
  guardHolder?: CanopyStartupGuardHolder,
) => T;
type DepartureProof = 'absent' | 'start_identity_changed';
type HolderState = 'live' | 'unknown' | DepartureProof;
type GuardAcquisition =
  | {
      readonly kind: 'held';
      readonly nonce?: string;
      readonly reclaimed: boolean;
    }
  | { readonly kind: 'aborted' }
  | {
      readonly kind: 'failed';
      readonly cause: 'guard_io' | 'stale_guard';
      readonly errno?: string;
      readonly guardHolder?: CanopyStartupGuardHolder;
    };
type GuardObservation =
  | { readonly kind: 'absent' | 'changed' | 'other' }
  | { readonly kind: 'owned'; readonly record: GuardRecord }
  | {
      readonly kind: 'unreadable';
      readonly key: string;
      readonly mtimeMs: number;
    }
  | {
      readonly kind: 'legacy';
      readonly key: string;
      readonly changedAtMs: number;
    };
const GUARD_WAIT_MS = 2_000;
const GUARD_RETRY_MS = 5;
const GUARD_OBSERVE_MS = 25;
const HOLDER_REINSPECT_MS = 500;
const INSPECTION_CACHE_LIMIT = 64;
const BOOT_CLOCK_SLACK_MS = 5 * 60_000;
const LEGACY_GUARD_GRACE_MS = 30_000;
const FLUSH_GUARD = true;
const GUARD_RELEASE_ATTEMPTS = 5;
const GUARD_RELEASE_RETRY_MS = 10;
const RECLAIM_MARKER_ATTEMPTS = 64;
const LINK_UNSUPPORTED = new Set(['ENOTSUP', 'ENOSYS', 'EPERM', 'EXDEV']);
const GUARD_NAME = 'startup-claim.guard';
const GUARD_TEMPORARY = /^\.startup-claim\.guard-([0-9a-f-]{36})\.tmp$/;
const RECLAIM_MARKER = /^startup-claim\.guard\.reclaim-(.+)-\d+$/;
const RECORD_TEMPORARY = /^\.startup-claim-[0-9a-f-]{36}\.tmp$/;
function openFollowsLinks(): boolean {
  return constants.O_NOFOLLOW === undefined;
}
function noFollowReadFlags(): number {
  return openFollowsLinks()
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
}
type RegularFileRead =
  | { readonly kind: 'other' | 'changed' }
  | { readonly kind: 'directory'; readonly stats: BigIntStats }
  | {
      readonly kind: 'file';
      readonly stats: BigIntStats;
      readonly text: string;
    };
const ignore = (): void => undefined;
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}
function errnoOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}
async function readRegularFile(path: string): Promise<RegularFileRead> {
  const seen = await lstat(path, { bigint: true });
  if (seen.isDirectory()) return { kind: 'directory', stats: seen };
  if (!seen.isFile()) return { kind: 'other' };
  let handle: FileHandle;
  try {
    handle = await open(path, noFollowReadFlags());
  } catch (error) {
    if (hasCode(error, 'ELOOP')) return { kind: 'other' };
    throw error;
  }
  try {
    const stats = await handle.stat({ bigint: true });
    if (stats.dev !== seen.dev || stats.ino !== seen.ino)
      return { kind: 'changed' };
    if (!stats.isFile()) return { kind: 'other' };
    return { kind: 'file', stats, text: await handle.readFile('utf8') };
  } finally {
    await handle.close();
  }
}
const ambiguous = (
  cause?: CanopyStartupClaimAmbiguity,
  errno?: string,
  guardHolder?: CanopyStartupGuardHolder,
): CanopyStartupClaimResult => ({
  kind: 'ambiguous',
  ...(cause && { cause }),
  ...(errno && { errno }),
  ...(guardHolder && { guardHolder }),
});
function isDeparture(state: HolderState | 'cut_off'): state is DepartureProof {
  return state === 'absent' || state === 'start_identity_changed';
}
function sameOwner(
  left: CanopyStartupClaimOwner,
  right: CanopyStartupClaimOwner,
): boolean {
  return left.pid === right.pid && left.startIdentity === right.startIdentity;
}

export function createCanopyStartupClaimPort(
  options: CanopyStartupClaimOptions,
): CanopyStartupClaimPort {
  const { dataRoot, inspectProcess, onGuardRecovered } = options;
  const owner = ownerSchema.parse(options.owner);
  if (!isAbsolute(dataRoot) || normalize(dataRoot) !== dataRoot)
    throw new Error('Expected a canonical absolute data root.');
  const bootTimeMs =
    options.bootTimeMs ?? ((): number => Date.now() - uptime() * 1_000);
  const wallClockMs = options.wallClockMs ?? ((): number => Date.now());
  const runtimeDirectory = join(dataRoot, 'runtime');
  const guardPath = join(runtimeDirectory, GUARD_NAME);
  const recordPath = join(runtimeDirectory, 'startup-claim.json');
  const descriptorPath = join(runtimeDirectory, 'core.json');
  const portCreatedAtMs = Date.now();
  let swept = false;
  const departed = new Map<string, DepartureProof>();
  const inspected = new Map<
    string,
    { readonly state: 'live' | 'unknown'; readonly at: number }
  >();
  const reclaimFrom = new Map<string, number>();

  async function publish(
    temporary: string,
    target: string,
  ): Promise<'published' | 'exists' | 'unsupported'> {
    try {
      await link(temporary, target);
      return 'published';
    } catch (error) {
      if (hasCode(error, 'EEXIST')) return 'exists';
      try {
        await lstat(target);
        return 'exists';
      } catch (probe) {
        if (!hasCode(probe, 'ENOENT')) return 'exists';
      }
      const errno = errnoOf(error);
      if (errno !== undefined && LINK_UNSUPPORTED.has(errno))
        return 'unsupported';
      throw error;
    }
  }
  async function copyMarker(
    temporary: string,
    marker: string,
  ): Promise<'published' | 'exists'> {
    try {
      await copyFile(temporary, marker, constants.COPYFILE_EXCL);
      return 'published';
    } catch (error) {
      if (hasCode(error, 'EEXIST')) return 'exists';
      throw error;
    }
  }
  async function holderState(
    holder: CanopyStartupClaimOwner & { readonly nonce: string },
    signal?: AbortSignal,
  ): Promise<HolderState | 'cut_off'> {
    if (sameOwner(holder, owner)) return 'live';
    const known = departed.get(holder.nonce);
    if (known) return known;
    const cached = inspected.get(holder.nonce);
    if (cached && performance.now() - cached.at < HOLDER_REINSPECT_MS)
      return cached.state;
    let state: HolderState;
    try {
      const observed = await inspectProcess(holder.pid, signal);
      if (observed.kind === 'alive')
        state =
          observed.startIdentity === holder.startIdentity
            ? 'live'
            : 'start_identity_changed';
      else state = observed.kind === 'dead' ? 'absent' : 'unknown';
    } catch {
      if (signal?.aborted) return 'cut_off';
      state = 'unknown';
    }
    if (inspected.size >= INSPECTION_CACHE_LIMIT) inspected.clear();
    if (departed.size >= INSPECTION_CACHE_LIMIT) departed.clear();
    if (state === 'live' || state === 'unknown')
      inspected.set(holder.nonce, { state, at: performance.now() });
    else {
      inspected.delete(holder.nonce);
      departed.set(holder.nonce, state);
    }
    return state;
  }
  function predatesBoot(mtimeMs: number): boolean {
    return mtimeMs < bootTimeMs() - BOOT_CLOCK_SLACK_MS;
  }
  async function readGuardFile(path: string): Promise<
    | Exclude<RegularFileRead, { readonly kind: 'file' }>
    | {
        readonly kind: 'file';
        readonly stats: BigIntStats;
        readonly record: GuardRecord | null;
      }
  > {
    const read = await readRegularFile(path);
    if (read.kind !== 'file') return read;
    const parsed = guardRecordSchema.safeParse(parseJson(read.text));
    return {
      kind: 'file',
      stats: read.stats,
      record: parsed.success ? parsed.data : null,
    };
  }
  async function guardNonce(): Promise<string | undefined> {
    const read = await readGuardFile(guardPath);
    return read.kind === 'file' ? read.record?.nonce : undefined;
  }
  const tornKey = (stats: BigIntStats): string =>
    `torn_${stats.ino}_${stats.mtimeNs}`;
  const legacyKey = (stats: BigIntStats): string =>
    `legacy_${stats.ino}_${stats.birthtimeNs > 0n ? stats.birthtimeNs : stats.mtimeNs}`;
  async function observeGuard(): Promise<GuardObservation> {
    try {
      const read = await readGuardFile(guardPath);
      if (read.kind === 'directory')
        return {
          kind: 'legacy',
          key: legacyKey(read.stats),
          changedAtMs: Math.max(
            Number(read.stats.birthtimeMs),
            Number(read.stats.mtimeMs),
          ),
        };
      if (read.kind === 'changed') return { kind: 'changed' };
      if (read.kind !== 'file') return { kind: 'other' };
      if (read.record) return { kind: 'owned', record: read.record };
      return {
        kind: 'unreadable',
        key: tornKey(read.stats),
        mtimeMs: Number(read.stats.mtimeMs),
      };
    } catch (error) {
      return { kind: hasCode(error, 'ENOENT') ? 'absent' : 'other' };
    }
  }
  async function unreadableKey(): Promise<string | null> {
    const read = await readGuardFile(guardPath);
    return read.kind === 'file' && !read.record ? tornKey(read.stats) : null;
  }
  async function directoryKey(): Promise<string | null> {
    const stats = await lstat(guardPath, { bigint: true });
    return stats.isDirectory() ? legacyKey(stats) : null;
  }
  async function recordedOwners(): Promise<CanopyStartupClaimOwner[]> {
    const owners: CanopyStartupClaimOwner[] = [];
    const record = await read();
    if (record) owners.push(record.owner);
    let descriptor: RegularFileRead;
    try {
      descriptor = await readRegularFile(descriptorPath);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return owners;
      throw error;
    }
    if (descriptor.kind !== 'file')
      throw new Error('Daemon descriptor is not a regular file.');
    owners.push(ownerSchema.parse(JSON.parse(descriptor.text)));
    return owners;
  }
  async function recordedOwnersGone(signal?: AbortSignal): Promise<boolean> {
    let owners: CanopyStartupClaimOwner[];
    try {
      owners = await recordedOwners();
    } catch {
      return false;
    }
    for (const recorded of owners) {
      const state = await holderState(
        {
          ...recorded,
          nonce: `owner_${recorded.pid}_${recorded.startIdentity}`,
        },
        signal,
      );
      if (!isDeparture(state)) return false;
    }
    return true;
  }
  async function markerOwnerGone(
    marker: string,
    signal?: AbortSignal,
  ): Promise<boolean | null> {
    try {
      const read = await readGuardFile(marker);
      if (read.kind !== 'file') return false;
      if (!read.record) return predatesBoot(Number(read.stats.mtimeMs));
      return isDeparture(await holderState(read.record, signal));
    } catch (error) {
      return hasCode(error, 'ENOENT') ? null : false;
    }
  }
  async function reclaim(
    key: string,
    stillStranded: () => Promise<boolean>,
    remove: (path: string) => Promise<void>,
    temporary: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    let index = reclaimFrom.get(key) ?? 0;
    let contended = 0;
    while (contended < RECLAIM_MARKER_ATTEMPTS) {
      const marker = `${guardPath}.reclaim-${key}-${index}`;
      let published: Awaited<ReturnType<typeof publish>>;
      try {
        published = await publish(temporary, marker);
        if (published === 'unsupported')
          published = await copyMarker(temporary, marker);
      } catch {
        break;
      }
      if (published === 'exists') {
        const gone = await markerOwnerGone(marker, signal);
        if (gone === false) break;
        if (gone === true) index += 1;
        else contended += 1;
        if (signal?.aborted) break;
        continue;
      }
      try {
        if (!(await stillStranded())) {
          reclaimFrom.delete(key);
          return false;
        }
        await remove(guardPath);
        reclaimFrom.delete(key);
        return true;
      } catch {
        return false;
      } finally {
        await unlink(marker).catch(ignore);
      }
    }
    if (index > 0) {
      if (reclaimFrom.size >= INSPECTION_CACHE_LIMIT) reclaimFrom.clear();
      reclaimFrom.set(key, index);
    }
    return false;
  }
  function reportRecovery(recovery: CanopyStartupGuardRecovery): void {
    try {
      onGuardRecovered?.(recovery);
    } catch {}
  }
  async function recoverObserved(
    seen: GuardObservation,
    temporary: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly reclaimed: boolean;
    readonly holder: CanopyStartupGuardHolder;
  }> {
    switch (seen.kind) {
      case 'absent':
      case 'changed':
        return { reclaimed: false, holder: 'unchecked' };
      case 'legacy': {
        if (
          wallClockMs() - seen.changedAtMs < LEGACY_GUARD_GRACE_MS ||
          !(await recordedOwnersGone(signal))
        )
          return { reclaimed: false, holder: 'legacy' };
        const reclaimed = await reclaim(
          seen.key,
          async () => (await directoryKey()) === seen.key,
          rmdir,
          temporary,
          signal,
        );
        if (reclaimed) reportRecovery({ format: 'legacy', proof: 'age_bound' });
        return { reclaimed, holder: 'legacy' };
      }
      case 'other':
        return { reclaimed: false, holder: 'unknown' };
      case 'unreadable': {
        if (!predatesBoot(seen.mtimeMs))
          return { reclaimed: false, holder: 'unreadable' };
        const reclaimed = await reclaim(
          seen.key,
          async () => (await unreadableKey()) === seen.key,
          unlink,
          temporary,
          signal,
        );
        if (reclaimed)
          reportRecovery({ format: 'unreadable', proof: 'before_boot' });
        return { reclaimed, holder: 'unreadable' };
      }
      case 'owned': {
        const { nonce } = seen.record;
        const state = await holderState(seen.record, signal);
        if (state === 'cut_off')
          return { reclaimed: false, holder: 'unchecked' };
        if (state === 'live' || state === 'unknown')
          return { reclaimed: false, holder: state };
        const reclaimed = await reclaim(
          nonce,
          async () => (await guardNonce()) === nonce,
          unlink,
          temporary,
          signal,
        );
        if (reclaimed)
          reportRecovery({ format: 'owner_recorded', proof: state });
        return { reclaimed, holder: 'unknown' };
      }
    }
  }
  async function sweep(held: string): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(runtimeDirectory);
    } catch {
      return [];
    }
    const suspects: string[] = [];
    for (const name of names) {
      const path = join(runtimeDirectory, name);
      const markerKey = RECLAIM_MARKER.exec(name)?.[1];
      const temporaryNonce = GUARD_TEMPORARY.exec(name)?.[1];
      if (
        (markerKey !== undefined && markerKey !== held) ||
        RECORD_TEMPORARY.test(name) ||
        (temporaryNonce !== undefined && departed.has(temporaryNonce))
      )
        await unlink(path).catch(ignore);
      else if (
        temporaryNonce !== undefined &&
        temporaryNonce !== held &&
        !openFollowsLinks()
      )
        suspects.push(path);
    }
    const stale: string[] = [];
    for (const path of suspects) {
      try {
        if ((await lstat(path)).mtimeMs < portCreatedAtMs) stale.push(path);
      } catch {}
    }
    return stale;
  }
  async function sweepTemporaries(
    paths: readonly string[],
    caller?: AbortSignal,
  ): Promise<void> {
    const budget = AbortSignal.timeout(GUARD_WAIT_MS);
    const signal = caller ? AbortSignal.any([caller, budget]) : budget;
    for (const path of paths) {
      if (signal.aborted) return;
      const nonce = GUARD_TEMPORARY.exec(basename(path))?.[1];
      try {
        const read = await readGuardFile(path);
        if (read.kind !== 'file') continue;
        const { record } = read;
        const gone = record
          ? record.nonce === nonce &&
            isDeparture(await holderState(record, signal))
          : predatesBoot(Number(read.stats.mtimeMs));
        if (gone) await unlink(path);
      } catch {}
    }
  }
  async function publishDirectoryGuard(): Promise<'published' | 'exists'> {
    try {
      await mkdir(guardPath, { mode: 0o700 });
      return 'published';
    } catch (error) {
      if (hasCode(error, 'EEXIST')) return 'exists';
      throw error;
    }
  }
  async function contend(
    nonce: string,
    temporary: string,
    signal?: AbortSignal,
  ): Promise<GuardAcquisition> {
    const deadline = performance.now() + GUARD_WAIT_MS;
    let nextObservation = performance.now() + GUARD_OBSERVE_MS;
    let directoryGuard = false;
    let unsupported = false;
    let reclaimed = false;
    let holder: CanopyStartupGuardHolder = 'unchecked';
    let checkedNonce: string | undefined;
    let inspection: AbortSignal | undefined;
    const inspectionSignal = (): AbortSignal => {
      if (inspection) return inspection;
      const budget = AbortSignal.timeout(
        Math.max(1, Math.ceil(deadline - performance.now())),
      );
      inspection = signal ? AbortSignal.any([signal, budget]) : budget;
      return inspection;
    };
    for (;;) {
      if (signal?.aborted) return { kind: 'aborted' };
      let outcome: 'published' | 'exists' | 'unsupported';
      try {
        outcome = directoryGuard
          ? await publishDirectoryGuard()
          : await publish(temporary, guardPath);
      } catch (error) {
        return { kind: 'failed', cause: 'guard_io', errno: errnoOf(error) };
      }
      if (outcome === 'unsupported') {
        if (unsupported) directoryGuard = true;
        unsupported = true;
        continue;
      }
      unsupported = false;
      if (outcome === 'published')
        return { kind: 'held', ...(!directoryGuard && { nonce }), reclaimed };
      let vanished = false;
      if (performance.now() >= nextObservation) {
        const seen = await observeGuard();
        const step = await recoverObserved(seen, temporary, inspectionSignal());
        const nonce = seen.kind === 'owned' ? seen.record.nonce : undefined;
        if (
          step.holder !== 'unchecked' ||
          nonce === undefined ||
          nonce !== checkedNonce
        ) {
          holder = step.holder;
          checkedNonce = nonce;
        }
        if (step.reclaimed) {
          reclaimed = true;
          continue;
        }
        vanished = seen.kind === 'absent';
        nextObservation = performance.now() + GUARD_OBSERVE_MS;
      }
      if (performance.now() >= deadline)
        return { kind: 'failed', cause: 'stale_guard', guardHolder: holder };
      if (vanished) continue;
      try {
        await delay(GUARD_RETRY_MS, undefined, { signal });
      } catch {
        return { kind: 'aborted' };
      }
    }
  }
  async function acquireGuard(signal?: AbortSignal): Promise<GuardAcquisition> {
    if (signal?.aborted) return { kind: 'aborted' };
    const nonce = randomUUID();
    const temporary = join(runtimeDirectory, `.${GUARD_NAME}-${nonce}.tmp`);
    const record = {
      version: 2,
      pid: owner.pid,
      startIdentity: owner.startIdentity,
      nonce,
      createdAt: new Date().toISOString(),
    };
    try {
      await writeFile(temporary, JSON.stringify(record), {
        flag: 'wx',
        mode: 0o600,
        flush: FLUSH_GUARD,
      });
    } catch (error) {
      await unlink(temporary).catch(ignore);
      return { kind: 'failed', cause: 'guard_io', errno: errnoOf(error) };
    }
    try {
      return await contend(nonce, temporary, signal);
    } finally {
      await unlink(temporary).catch(ignore);
    }
  }
  async function releaseGuard(
    held: Extract<GuardAcquisition, { kind: 'held' }>,
  ): Promise<{ readonly errno?: string } | null> {
    if (held.nonce === undefined) {
      try {
        await rmdir(guardPath);
        return null;
      } catch (error) {
        return { errno: errnoOf(error) };
      }
    }
    for (let attempt = 1; ; attempt += 1) {
      try {
        if ((await guardNonce()) !== held.nonce) return {};
        await unlink(guardPath);
        return null;
      } catch (error) {
        if (hasCode(error, 'ENOENT') || attempt >= GUARD_RELEASE_ATTEMPTS)
          return { errno: errnoOf(error) };
        await delay(GUARD_RELEASE_RETRY_MS);
      }
    }
  }
  async function guarded<T>(
    fallback: GuardFallback<T>,
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const held = await acquireGuard(signal);
    if (held.kind === 'aborted') return fallback();
    if (held.kind === 'failed')
      return fallback(held.cause, held.errno, held.guardHolder);
    let stale: readonly string[] = [];
    if (held.reclaimed || !swept) {
      swept = true;
      stale = await sweep(held.nonce ?? '');
    }
    let result: T;
    try {
      result = await operation();
    } catch (error) {
      result = fallback('record_io', errnoOf(error));
    }
    const failure = await releaseGuard(held);
    if (stale.length > 0) await sweepTemporaries(stale, signal);
    if (failure) return fallback('guard_io', failure.errno);
    return result;
  }
  async function read(): Promise<ClaimRecord | null> {
    let file: RegularFileRead;
    try {
      file = await readRegularFile(recordPath);
    } catch (error) {
      if (hasCode(error, 'ENOENT')) return null;
      throw error;
    }
    if (file.kind !== 'file')
      throw new Error('Startup claim is not a regular file.');
    const record = recordSchema.parse(JSON.parse(file.text));
    if (record.dataRoot !== dataRoot) throw new Error('Foreign startup claim.');
    return record;
  }
  async function ownerState(
    record: ClaimRecord,
    signal?: AbortSignal,
  ): Promise<'live' | 'departed' | 'unknown'> {
    const observed = await inspectProcess(record.owner.pid, signal);
    if (observed.kind !== 'alive')
      return observed.kind === 'dead' ? 'departed' : 'unknown';
    return observed.startIdentity === record.owner.startIdentity
      ? 'live'
      : 'departed';
  }
  async function live(
    record: ClaimRecord,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return (await ownerState(record, signal)) === 'live';
  }
  function freshHandle(): ClaimHandle {
    return {
      version: 1,
      dataRoot,
      claimId: randomUUID(),
      launcher: { ...owner },
    };
  }
  async function writeRecordTemporary(record: ClaimRecord): Promise<string> {
    const temporary = join(
      runtimeDirectory,
      `.startup-claim-${randomUUID()}.tmp`,
    );
    await writeFile(temporary, JSON.stringify(record), {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
    return temporary;
  }
  async function replaceRecord(record: ClaimRecord): Promise<void> {
    const temporary = await writeRecordTemporary(record);
    try {
      await rename(temporary, recordPath);
    } catch (error) {
      await unlink(temporary).catch(ignore);
      throw error;
    }
  }
  async function createRecord(record: ClaimRecord): Promise<void> {
    const temporary = await writeRecordTemporary(record);
    try {
      const published = await publish(temporary, recordPath);
      if (published === 'exists')
        throw new Error('A startup claim appeared under the guard.');
      if (published === 'unsupported') await rename(temporary, recordPath);
    } finally {
      await unlink(temporary).catch(ignore);
    }
  }
  function matches(record: ClaimRecord, handle: ClaimHandle): boolean {
    return (
      handle.dataRoot === dataRoot &&
      handle.claimId === record.claimId &&
      sameOwner(record.launcher, handle.launcher)
    );
  }
  async function tryAcquire(
    signal?: AbortSignal,
    acquireOptions: CanopyStartupClaimAcquireOptions = {},
  ): Promise<CanopyStartupClaimResult> {
    const snapshot = await guarded<
      CanopyStartupClaimResult | { kind: 'inspect'; record: ClaimRecord }
    >(
      ambiguous,
      async () => {
        if (signal?.aborted) return { kind: 'ambiguous' };
        const existing = await read();
        if (existing) return { kind: 'inspect', record: existing };
        if (signal?.aborted) return { kind: 'ambiguous' };
        const handle = freshHandle();
        await createRecord({ ...handle, owner });
        return { kind: 'acquired', handle };
      },
      signal,
    );
    if (snapshot.kind !== 'inspect') return snapshot;
    try {
      const state = await ownerState(snapshot.record, signal);
      return await guarded<CanopyStartupClaimResult>(
        ambiguous,
        async () => {
          if (signal?.aborted) return { kind: 'ambiguous' };
          const current = await read();
          if (
            !current ||
            !matches(current, snapshot.record) ||
            !sameOwner(current.owner, snapshot.record.owner)
          )
            return { kind: 'held' };
          const own = handleSchema.safeParse(acquireOptions.recoverOwnHandle);
          const recoverOwn =
            state === 'live' &&
            own.success &&
            matches(current, own.data) &&
            sameOwner(current.launcher, owner) &&
            sameOwner(current.owner, owner);
          if (state === 'live' && !recoverOwn) return { kind: 'held' };
          if (
            state === 'unknown' ||
            (state === 'departed' && !acquireOptions.recoverDeparted)
          )
            return { kind: 'ambiguous' };
          const handle = freshHandle();
          const endpointBound = current.endpointBound === true;
          await replaceRecord({
            ...handle,
            owner,
            ...(endpointBound && { endpointBound }),
          });
          return { kind: 'acquired', handle, recovered: { endpointBound } };
        },
        signal,
      );
    } catch {
      return { kind: 'ambiguous' };
    }
  }
  async function adopt(
    handle: object,
    signal?: AbortSignal,
  ): Promise<CanopyStartupClaimResult> {
    return guarded<CanopyStartupClaimResult>(
      () => ({ kind: 'ambiguous' }),
      async () => {
        const parsed = handleSchema.parse(handle);
        if (signal?.aborted) return { kind: 'ambiguous' };
        const record = await read();
        if (
          !record ||
          !matches(record, parsed) ||
          (!sameOwner(record.owner, record.launcher) &&
            !sameOwner(record.owner, owner)) ||
          signal?.aborted
        )
          return { kind: 'ambiguous' };
        const departedBind =
          record.endpointBound === true &&
          sameOwner(record.owner, record.launcher) &&
          !sameOwner(record.owner, owner);
        await replaceRecord({ ...record, owner });
        return {
          kind: 'acquired',
          handle: parsed,
          ...(departedBind && { recovered: { endpointBound: true } }),
        };
      },
      signal,
    );
  }
  async function release(
    handle: object,
    options: CanopyStartupClaimReleaseOptions | AbortSignal = {},
  ): Promise<CanopyStartupClaimReleaseResult> {
    const signal = 'aborted' in options ? options : undefined;
    const preserveEndpointBind =
      'preserveEndpointBind' in options &&
      options.preserveEndpointBind === true;
    return guarded<CanopyStartupClaimReleaseResult>(
      () => 'ambiguous',
      async () => {
        const parsed = handleSchema.safeParse(handle);
        if (!parsed.success || parsed.data.dataRoot !== dataRoot)
          return 'not_owner';
        const record = await read();
        if (!record || !matches(record, parsed.data)) return 'not_owner';
        if (signal?.aborted) return 'ambiguous';
        if (
          record.endpointBound &&
          (preserveEndpointBind || !sameOwner(record.owner, owner))
        )
          return 'not_owner';
        await unlink(recordPath);
        return 'released';
      },
      signal,
    );
  }
  async function verify(claim: CanopyStartupClaimIdentity): Promise<boolean> {
    return (
      (await validatedRecord(
        (record) =>
          claim.dataRoot === dataRoot && claim.claimId === record.claimId,
      )) !== null
    );
  }
  async function validatedRecord(
    accepts: (record: ClaimRecord) => boolean,
  ): Promise<ClaimRecord | null> {
    const snapshot = await guarded<ClaimRecord | null>(
      () => null,
      async () => {
        const record = await read();
        return record && accepts(record) ? record : null;
      },
    );
    if (!snapshot) return null;
    try {
      if (!(await live(snapshot))) return null;
      return await guarded<ClaimRecord | null>(
        () => null,
        async () => {
          const current = await read();
          return current &&
            matches(current, snapshot) &&
            sameOwner(current.owner, snapshot.owner)
            ? current
            : null;
        },
      );
    } catch {
      return null;
    }
  }
  async function identity(
    handle: object,
  ): Promise<CanopyStartupClaimIdentity | null> {
    const parsed = handleSchema.safeParse(handle);
    if (!parsed.success) return null;
    const record = await validatedRecord((current) =>
      matches(current, parsed.data),
    );
    return record ? { dataRoot, claimId: record.claimId } : null;
  }
  async function markEndpointBind(handle: object): Promise<boolean> {
    const parsed = handleSchema.safeParse(handle);
    if (!parsed.success) return false;
    return guarded(
      () => false,
      async () => {
        const record = await read();
        if (
          !record ||
          !matches(record, parsed.data) ||
          !sameOwner(record.owner, owner)
        )
          return false;
        if (!record.endpointBound)
          await replaceRecord({ ...record, endpointBound: true });
        return true;
      },
    );
  }
  return { tryAcquire, adopt, release, identity, verify, markEndpointBind };
}
