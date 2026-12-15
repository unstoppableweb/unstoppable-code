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
/** A stranded startup guard this port removed, as closed codes only. */
export interface CanopyStartupGuardRecovery {
  /**
   * `owner_recorded`: a guard naming its holder; `unreadable`: a torn guard
   * file; `legacy`: a directory guard, which records no holder.
   */
  readonly format: 'owner_recorded' | 'unreadable' | 'legacy';
  /**
   * `before_boot`: the unreadable guard was written before this boot;
   * `age_bound`: the directory is at least 30 s old and no recorded claim or
   * daemon owner is running (CAN-8679 D1).
   */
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
  /** Called after this port removed a guard whose holder is gone; must not throw. */
  readonly onGuardRecovered?: (recovery: CanopyStartupGuardRecovery) => void;
  /** Wall-clock boot time in ms; defaults to now minus the OS uptime. */
  readonly bootTimeMs?: () => number;
  /** Wall-clock time in ms for a directory guard's age; defaults to `Date.now`. */
  readonly wallClockMs?: () => number;
}
export interface CanopyStartupClaimAcquireOptions {
  /** Replaces a claim whose owner is proven departed: absent, or a changed start identity. */
  readonly recoverDeparted?: boolean;
  /** Supervisor-held token from a failed attempt whose child cleanup was confirmed. */
  readonly recoverOwnHandle?: object;
}
export interface CanopyStartupClaimRecovery {
  /** The departed lineage marked a bind at a path it had verified empty. */
  readonly endpointBound: boolean;
}
export type CanopyStartupClaimResult =
  | {
      readonly kind: 'acquired';
      readonly handle: object;
      /** Present only when this acquisition replaced a departed owner's claim. */
      readonly recovered?: CanopyStartupClaimRecovery;
    }
  | { readonly kind: 'held' }
  | {
      readonly kind: 'ambiguous';
      /** Why the guarded claim I/O could not be proven; absent otherwise. */
      readonly cause?: CanopyStartupClaimAmbiguity;
      /** Raw errno name of the I/O failure, when it had one. */
      readonly errno?: string;
      /** With `stale_guard` only: what held the guard when the wait ran out. */
      readonly guardHolder?: CanopyStartupGuardHolder;
    };
/**
 * `live`: a running holder; `unknown`: its holder could not be inspected;
 * `legacy`: a directory guard that records no holder; `unreadable`: a guard
 * file whose holder cannot be read.
 */
export type CanopyStartupGuardHolder =
  | 'live'
  | 'unknown'
  | 'legacy'
  | 'unreadable';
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
  /** Launchers cannot clean up an endpoint marked by a departed lineage. */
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
  /** The current owner records that it is about to bind at a path it verified empty. */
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
/**
 * The guard file names its holder. Later versions keep `pid`, `startIdentity`
 * and `nonce`; extra fields are allowed. The nonce names reclaim markers, so it
 * must stay a UUID.
 */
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
      /** Absent for the directory guard of a filesystem without hard links. */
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
  | { readonly kind: 'absent' | 'other' }
  | { readonly kind: 'owned'; readonly record: GuardRecord }
  | {
      readonly kind: 'unreadable';
      readonly key: string;
      readonly mtimeMs: number;
    }
  | {
      readonly kind: 'legacy';
      readonly key: string;
      /** The later of its birth and modification times. */
      readonly changedAtMs: number;
    };
/** Total budget for contention before `stale_guard`, as before CAN-8679. */
const GUARD_WAIT_MS = 2_000;
const GUARD_RETRY_MS = 5;
/** A dead holder costs one `kill(pid, 0)`; real contention lasts a few ms. */
const GUARD_OBSERVE_MS = 25;
const HOLDER_REINSPECT_MS = 500;
const INSPECTION_CACHE_LIMIT = 64;
/** Slack for a wall clock stepped after boot (CAN-8679 plan §4). */
const BOOT_CLOCK_SLACK_MS = 5 * 60_000;
/**
 * D1 (c), matching CAN-5736's INCOMPLETE_OWNER_GRACE_MS: a directory guard's
 * holder keeps it for milliseconds. Accepted residual: a holder suspended by
 * system sleep inside that window, with mixed versions sharing the data root.
 */
const LEGACY_GUARD_GRACE_MS = 30_000;
/**
 * fsync the guard before linking it (~4 ms per guarded call on APFS). Without
 * it a power loss can publish an empty guard, which blocks starts until a boot
 * more than 5 minutes after it was written.
 */
const FLUSH_GUARD = true;
const GUARD_RELEASE_ATTEMPTS = 5;
const GUARD_RELEASE_RETRY_MS = 10;
/**
 * Bounds marker scans that keep losing to concurrent reclaimers. Generations
 * proven dead don't count: the caller's wait deadline bounds those.
 */
const RECLAIM_MARKER_ATTEMPTS = 64;
/** `link` errnos that mean "no hard links here" once nothing is at the target. */
const LINK_UNSUPPORTED = new Set(['ENOTSUP', 'ENOSYS', 'EPERM', 'EXDEV']);
const GUARD_NAME = 'startup-claim.guard';
const GUARD_TEMPORARY = /^\.startup-claim\.guard-([0-9a-f-]{36})\.tmp$/;
const RECLAIM_MARKER = /^startup-claim\.guard\.reclaim-(.+)-\d+$/;
/** Old builds name their record temporaries the same way. */
const RECORD_TEMPORARY = /^\.startup-claim-[0-9a-f-]{36}\.tmp$/;
/**
 * True where opens can't refuse a link: Windows has no `O_NOFOLLOW` (no
 * FILE_FLAG_OPEN_REPARSE_POINT), so an open can follow a link that replaced
 * the file after `lstat`. Read at call time: importers' jest mocks of
 * `node:fs/promises` may omit `constants` (as in CAN-4100).
 */
function openFollowsLinks(): boolean {
  return constants.O_NOFOLLOW === undefined;
}
/**
 * Never follows a link, and never blocks on a planted FIFO. Windows has
 * neither flag: `readRegularFile` rejects links before opening instead.
 */
function noFollowReadFlags(): number {
  return openFollowsLinks()
    ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
}
type RegularFileRead =
  | { readonly kind: 'other' }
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
/**
 * Reads `path` only if it is a regular file, through one handle that must be
 * the file `lstat` saw: a link is never read, and never opened where the
 * platform can refuse it. Throws when `path` is absent.
 *
 * Accepted Windows residual (CAN-8679): a link swapped in between `lstat` and
 * `open` is followed (possibly to an SMB share) before the identity check
 * refuses it. Only the guard, markers, record and daemon descriptor, which
 * must be read, come here on Windows. Planting a link takes write access to the caller-verified,
 * user-owned runtime directory (another account has it only where CAN-7915
 * admitted a foreign trustee, with a warning) plus symlink rights (admin or
 * Developer Mode). Revisit if Node gains FILE_FLAG_OPEN_REPARSE_POINT opens.
 */
async function readRegularFile(path: string): Promise<RegularFileRead> {
  const seen = await lstat(path, { bigint: true });
  if (seen.isDirectory()) return { kind: 'directory', stats: seen };
  if (!seen.isFile()) return { kind: 'other' };
  let handle: FileHandle;
  try {
    handle = await open(path, noFollowReadFlags());
  } catch (error) {
    // A link replaced the file after `lstat`.
    if (hasCode(error, 'ELOOP')) return { kind: 'other' };
    throw error;
  }
  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile() || stats.dev !== seen.dev || stats.ino !== seen.ino)
      return { kind: 'other' };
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
function isDeparture(state: HolderState): state is DepartureProof {
  return state === 'absent' || state === 'start_identity_changed';
}
function sameOwner(
  left: CanopyStartupClaimOwner,
  right: CanopyStartupClaimOwner,
): boolean {
  return left.pid === right.pid && left.startIdentity === right.startIdentity;
}

/**
 * Caller supplies canonical dataRoot and an existing private dataRoot/runtime
 * directory, verified through host permissions (including ACLs). All cooperating
 * processes must use this helper; the directory must remain private/stable.
 * Handles are bearer capabilities: trusted supervisor only, never argv.
 * An exclusively linked guard file that names its holder serializes record
 * access. A guard whose holder is proven gone (q-57: absent pid or changed start
 * identity) is reclaimed; a live or uninspectable holder keeps it. A directory
 * guard records no holder: it is reclaimed once 30 s old if neither the claim
 * record nor the daemon descriptor names a running owner (CAN-8679 D1 (c)).
 * Crashed claims still need offline repair unless the caller opts into
 * departed-owner recovery.
 * Release after handoff requires the supervisor to confirm child exit first.
 * This helper never touches an endpoint; it inspects processes only through
 * the injected `inspectProcess`.
 */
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
  /** The published daemon descriptor (core-runtime's publication). */
  const descriptorPath = join(runtimeDirectory, 'core.json');
  const portCreatedAtMs = Date.now();
  /** Each port sweeps once, so garbage outlives at most the processes started before it. */
  let swept = false;
  /** Nonces never return, so a departed holder stays departed. */
  const departed = new Map<string, DepartureProof>();
  const inspected = new Map<
    string,
    { readonly state: 'live' | 'unknown'; readonly at: number }
  >();
  /**
   * Per reclaim key, the lowest marker generation not yet proven dead. A
   * proven-dead marker leaves only in a sweep, once its key's guard is gone
   * for good, so a walk slower than one wait resumes on the next.
   */
  const reclaimFrom = new Map<string, number>();

  /** Hard-links a complete file into place; never exposes a partial write. */
  async function publish(
    temporary: string,
    target: string,
  ): Promise<'published' | 'exists' | 'unsupported'> {
    try {
      await link(temporary, target);
      return 'published';
    } catch (error) {
      if (hasCode(error, 'EEXIST')) return 'exists';
      // An errno alone can't tell contention from a filesystem without hard
      // links (exFAT and FAT report ENOTSUP either way): check the target.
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
  /**
   * Without hard links (q-34's directory guard), a reclaim marker is copied
   * exclusively instead. A reclaimer killed mid-copy leaves a torn marker,
   * which blocks its key until a reboot.
   */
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
  /** `holder.nonce` keys the caches, so it must never name another process. */
  async function holderState(
    holder: CanopyStartupClaimOwner & { readonly nonce: string },
    signal?: AbortSignal,
  ): Promise<HolderState> {
    // This process is alive; inspecting it could spawn a process (ps).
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
      // An aborted inspection says nothing about the holder: don't cache it.
      if (signal?.aborted) return 'unknown';
      state = 'unknown';
    }
    // Long-lived hosts see a new nonce per contended call; a cleared cache only
    // costs a repeat inspection, which reaches the same answer.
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
  /** Only a write that predates this boot by more than the clock slack is abandoned. */
  function predatesBoot(mtimeMs: number): boolean {
    return mtimeMs < bootTimeMs() - BOOT_CLOCK_SLACK_MS;
  }
  /**
   * Guards, markers and guard temporaries share one format and one reading
   * rule; `record` is null when the file is torn.
   */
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
  // Birth time stays put if the directory's entries change; it is 0 where the
  // filesystem doesn't record one.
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
  /** The owners the claim record and the daemon descriptor name, when present. */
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
  /**
   * D1 (c): no claim or daemon owner a legacy holder could be serving is
   * running. Unreadable or unparseable evidence keeps the guard.
   */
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
  /** Whether the marker's owner is proven gone; `null` when the marker vanished. */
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
  /**
   * Removes a stranded guard identified by `key` (CAN-8679, ported from
   * CAN-5736's `tryReclaimStaleLock` in core-platform's owner-lock-file.ts).
   * Reclaimers serialize on `<guard>.reclaim-<key>-<k>` markers: publishing
   * marker k requires every lower marker's owner to be proven gone, so at most
   * one live reclaimer compares and unlinks. Unlike that lock, the marker is
   * linked complete (no ownerless window) and keys never repeat, so a late
   * compare can never remove a newer guard. `temporary` is this caller's own
   * guard record and doubles as the marker's owner record. `remove` deletes
   * the guard: `unlink` for a file, `rmdir` for a directory.
   */
  async function reclaim(
    key: string,
    stillStranded: () => Promise<boolean>,
    remove: (path: string) => Promise<void>,
    temporary: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    let index = reclaimFrom.get(key) ?? 0;
    let contended = 0;
    // Dead reclaimers' markers never count against the attempt budget, or a
    // full budget of them would refuse every later start.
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
        // Only the walk past markers stops at the deadline; a holder proven
        // gone as it fires still gets its first publish.
        if (signal?.aborted) break;
        continue;
      }
      // From here to the unlink, ignore the caller's signal: an abandoned
      // marker of a live owner would block every later reclaim of this key.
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
        // No compare needed: another creator of this name exists only after a
        // sweep, once the key's guard is gone for good.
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
    } catch {
      // Telemetry never changes the claim outcome.
    }
  }
  /** Reclaims the observed guard when its holder is proven gone. */
  async function recoverObserved(
    seen: GuardObservation,
    temporary: string,
    signal?: AbortSignal,
  ): Promise<{
    readonly reclaimed: boolean;
    readonly holder?: CanopyStartupGuardHolder;
  }> {
    switch (seen.kind) {
      case 'absent':
        return { reclaimed: false };
      case 'legacy': {
        // Ages reset when relocation copies runtime/, which only delays this.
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
        // Guards are flushed before they are linked, so only a machine crash
        // tears one, and a reboot follows.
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
        // Not reclaimed: a live or uninspectable marker owner is mid-reclaim.
        return { reclaimed, holder: 'unknown' };
      }
    }
  }
  /**
   * Removes what killed processes left, while holding the guard keyed `held`
   * (empty for a directory guard):
   * markers of other keys can never be used again (their guard is gone for
   * good), and only guard holders write record temporaries. Returns the other
   * guard temporaries that predate this port (none on Windows); their owners
   * must be inspected.
   */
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
      // Windows never opens another process's temporary (see
      // `openFollowsLinks`): a temporary never blocks a start, and a
      // departed holder's is removed by name above.
      else if (
        temporaryNonce !== undefined &&
        temporaryNonce !== held &&
        !openFollowsLinks()
      )
        suspects.push(path);
    }
    // A live contender's temporary is younger than this port; skipping it
    // avoids spawning a process inspection on the startup path.
    const stale: string[] = [];
    for (const path of suspects) {
      try {
        if ((await lstat(path)).mtimeMs < portCreatedAtMs) stale.push(path);
      } catch {
        // Vanished: its owner removed it.
      }
    }
    return stale;
  }
  /**
   * Outside the guard: removes guard temporaries whose owners are proven gone.
   * A live contender's temporary is never removed, so its next `link` works.
   */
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
        // Torn: its writer was killed mid-write, and only a reboot proves it.
        const gone = record
          ? record.nonce === nonce &&
            isDeparture(await holderState(record, signal))
          : predatesBoot(Number(read.stats.mtimeMs));
        if (gone) await unlink(path);
      } catch {
        // Vanished or unreadable now: leave it for a later sweep.
      }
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
    // Allow filesystem/scheduler contention within the supervisor's cleanup budget.
    const deadline = performance.now() + GUARD_WAIT_MS;
    let nextObservation = performance.now() + GUARD_OBSERVE_MS;
    let directoryGuard = false;
    let unsupported = false;
    let reclaimed = false;
    let holder: CanopyStartupGuardHolder = 'unknown';
    // Host inspection can take seconds (ps, Windows process table): keep it
    // inside the wait budget.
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
        // A guard removed between `link` and `lstat` (a Windows delete-pending
        // name) looks the same once; only a repeat means no hard links.
        // q-34: then rather the anonymous directory guard (legacy class, D1)
        // than no startup at all.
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
        if (step.holder) holder = step.holder;
        // One publish attempt follows every reclaim, even past the deadline.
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
      // Flushed before it is linked, so a published guard is never torn.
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
  /** Removes only this acquisition's guard; anything else fails closed. */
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
        // A leaked own guard blocks this process until it exits: retry
        // transient read errors and Windows sharing violations briefly.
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
      // A directory guard holds no key, so every marker's guard is gone.
      stale = await sweep(held.nonce ?? '');
    }
    let result: T;
    try {
      result = await operation();
    } catch (error) {
      // Uncertain I/O fails closed.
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
    // Every build writes the record by rename or link: anything else is foreign.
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
  // Recovery evidence must survive a crash mid-write: replace by rename, never truncate.
  async function replaceRecord(record: ClaimRecord): Promise<void> {
    const temporary = await writeRecordTemporary(record);
    try {
      await rename(temporary, recordPath);
    } catch (error) {
      await unlink(temporary).catch(ignore);
      throw error;
    }
  }
  /** A kill mid-write leaves no torn record (CAN-8679): link a complete file. */
  async function createRecord(record: ClaimRecord): Promise<void> {
    const temporary = await writeRecordTemporary(record);
    try {
      const published = await publish(temporary, recordPath);
      if (published === 'exists')
        throw new Error('A startup claim appeared under the guard.');
      // The guard already excludes every other writer, and the record was absent.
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
          // A concurrent release/adoption requires the launcher to re-probe.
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
          // Token rotation also fences late adoption from a confirmed failed launch.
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
        // Token proof allows crash-after-spawn adoption without launcher liveness.
        if (
          !record ||
          !matches(record, parsed) ||
          (!sameOwner(record.owner, record.launcher) &&
            !sameOwner(record.owner, owner)) ||
          signal?.aborted
        )
          return { kind: 'ambiguous' };
        // Launchers never bind, so a marker before handoff is the departed lineage's.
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
        // After adoption, only the child can discard its endpoint recovery proof.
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
      // Host inspection can spawn a process; never hold the filesystem guard here.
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
