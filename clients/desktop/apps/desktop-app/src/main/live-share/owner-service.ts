import {
  LIVE_SHARE_ERROR_CODES,
  LIVE_SHARE_MAX_VIEWERS,
  LiveShareCreateParamsSchema,
  type LiveShareCreateParams,
  type LiveShareViewer,
} from '@canopy/protocol/canopy-core';
import type {
  LiveShareAddRefusal,
  LiveShareEntryRef,
  LiveShareOwnerPerson,
  LiveShareOwnerResult,
  LiveShareOwnerState,
  LiveShareOwnerTitlesResult,
} from '@canopy/protocol/live-share';
import type {
  LiveShareOwnerHere,
  LiveShareHostEndedShare,
  LiveShareHostScope,
  LiveShareHostShare,
  LiveShareHostShareEndParams,
} from '@canopy/protocol/canopy-core';
import type { LiveShareHelloPerson } from '@canopy/protocol/remote-control';
import { liveSharePersonKey } from '@canopy/protocol/live-share';
import {
  endLiveShareHostSharesInDaemon,
  endMissingLiveShareHostSharesInDaemon,
  getLiveShareHostShareInDaemon,
  listLiveShareHostEndedSharesInDaemon,
  listLiveShareHostSharesInDaemon,
  putLiveShareHostShareInDaemon,
  putLiveShareHostViewerInDaemon,
  removeLiveShareHostShareInDaemon,
  removeLiveShareHostViewerInDaemon,
  settleLiveShareHostEndedShareInDaemon,
} from '../canopy-runtime/daemon-live-share-route';
import { readLiveShareOwnerHereInDaemon } from '../canopy-runtime/daemon-live-share-comment-route';
import type { LiveShareHosting } from './hosting';
import type { LiveShareWebCore } from './web-core-calls';

/*
 * The owner's Share dialog (CAN-10120, D20, D24). Two lists move together:
 * the web's grants and invites (`core.liveShare.*`, the record viewers'
 * tokens are minted from) and this computer's own list in core-daemon
 * (`core.liveShareHost.*`, what it admits by, D3). Adding writes the web
 * first, then the host; removing ends access on the host first, then on the
 * web, so a removed person loses access at once (P7). Each dialog read
 * reconciles the host list to the web's.
 *
 * Share create never names an organization: the server derives it from the
 * entry's workspace (D28, CAN-10169; see liveShareCreateParams).
 *
 * Archiving or deleting an entry ends its share (CAN-10455), the same way
 * round: the host list and the grants' sessions first, then the web. The
 * host records the web delete it owes as it ends the share, and it is retried
 * at startup, after each hosting refresh and on a backoff until the web
 * takes it or reports the share gone. Unarchiving brings nothing back.
 */

export interface LiveShareOwnerServiceOptions {
  readonly web: LiveShareWebCore;
  /** The subset of hosting the owner's dialog drives. */
  readonly hosting: Pick<
    LiveShareHosting,
    'refresh' | 'endGrant' | 'viewingNow'
  > &
    Partial<Pick<LiveShareHosting, 'followingNow'>>;
  /** This computer's grant list; core-daemon's by default. */
  readonly hostList?: LiveShareHostList;
  /** The signed-in account's id; null or undefined while signed out. */
  readonly ownerAccountId: () => string | null | undefined;
  readonly flagEnabled: () => boolean;
  /** This computer's relay device ID, the share's host. */
  readonly hostDeviceId: () => Promise<string>;
  readonly log?: (message: string, details?: unknown) => void;
  /** The clock for the forced-read interval; `Date.now` by default. */
  readonly now?: () => number;
  /**
   * Who is in which of the entry's chats now (CAN-10563); core-daemon's
   * `core.liveShareComment.owner.here` by default.
   */
  readonly here?: (
    projectId: string,
    entryId: string,
  ) => Promise<LiveShareOwnerHere>;
}

/** This computer's own grant list (`core.liveShareHost.*`). */
export interface LiveShareHostList {
  get(
    projectId: string,
    entryId: string,
  ): Promise<{ share: LiveShareHostShare | null; admittedViewerIds: string[] }>;
  list(): Promise<readonly LiveShareHostShare[]>;
  putShare(share: {
    shareId: string;
    kind: LiveShareEntryRef['kind'];
    projectId: string;
    entryId: string;
    title: string;
    ownerAccountId: string;
  }): Promise<unknown>;
  removeShare(shareId: string): Promise<unknown>;
  /** Ends an entry's (or a project's) shares; each is then owed a web delete. */
  endShare(
    params: LiveShareHostShareEndParams,
  ): Promise<readonly LiveShareHostShare[]>;
  /**
   * Ends the shares whose entries this computer no longer has, each then
   * owed a web delete (CAN-10738), and says when to sweep again for an
   * entry gone for the first time. Absent, nothing is swept.
   */
  endMissing?(): Promise<{
    readonly ended: readonly LiveShareHostShare[];
    readonly recheckAfterMs?: number;
  }>;
  endedShares(): Promise<readonly LiveShareHostEndedShare[]>;
  settleEndedShare(shareId: string): Promise<unknown>;
  /** `label` names the viewer's messages: the email the owner entered. */
  putViewer(shareId: string, viewerId: string, label: string): Promise<unknown>;
  removeViewer(shareId: string, viewerId: string): Promise<unknown>;
}

const DAEMON_HOST_LIST: LiveShareHostList = {
  get: getLiveShareHostShareInDaemon,
  list: listLiveShareHostSharesInDaemon,
  putShare: putLiveShareHostShareInDaemon,
  removeShare: removeLiveShareHostShareInDaemon,
  endShare: endLiveShareHostSharesInDaemon,
  endMissing: endMissingLiveShareHostSharesInDaemon,
  endedShares: listLiveShareHostEndedSharesInDaemon,
  settleEndedShare: settleLiveShareHostEndedShareInDaemon,
  putViewer: putLiveShareHostViewerInDaemon,
  removeViewer: removeLiveShareHostViewerInDaemon,
};

function entryKey(
  entry: Pick<LiveShareEntryRef, 'projectId' | 'entryId'>,
): string {
  return `${entry.projectId}\0${entry.entryId}`;
}

/** How long a viewer's hello waits for the owner's people read. */
const HELLO_PEOPLE_WAIT_MS = 3_000;
/**
 * Reads of the web forced by someone here who has no name yet, per entry:
 * the first at once, then at least this far apart, doubling while the same
 * people stay unnamed (a web that predates identity, an open that hasn't
 * landed) up to the most. Someone new unnamed, or everyone named, starts it
 * over. Every viewer's hello refresh can ask.
 */
const FORCED_READ_FIRST_INTERVAL_MS = 15_000;
const FORCED_READ_MAX_INTERVAL_MS = 5 * 60_000;

/** The first retry of a web delete that failed, doubling to the most. */
const ENDED_RETRY_FIRST_MS = 60_000;
const ENDED_RETRY_MAX_MS = 30 * 60_000;
/** Web deletes per pass inside the owner's queue; the rest follow. */
const ENDED_DELETES_PER_PASS = 16;
/**
 * A viewer reaching this computer, or refused by it, sweeps for shares whose
 * entries are gone at most this often (CAN-10738).
 */
const SWEEP_MIN_INTERVAL_MS = 10_000;
/** Past the host's confirmation interval, so the second sweep counts. */
const SWEEP_CONFIRM_MARGIN_MS = 1_000;

function errorField(
  error: unknown,
  field: 'code' | 'kind',
): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const payload: unknown = 'payload' in error ? error.payload : error;
  if (typeof payload !== 'object' || payload === null || !(field in payload))
    return undefined;
  const value: unknown = Reflect.get(payload, field);
  return typeof value === 'string' ? value : undefined;
}

/**
 * Share create's params, never an organization (D28): the entry's workspace,
 * its local workspace id, from which the server derives the share's
 * organization (CAN-10169). Null when the id isn't one the contract takes:
 * then nothing is shared.
 */
export function liveShareCreateParams(
  entry: LiveShareEntryRef,
  hostDeviceId: string,
): LiveShareCreateParams | null {
  const params = LiveShareCreateParamsSchema.safeParse({
    kind: entry.kind,
    hostDeviceId,
    entryId: entry.entryId,
    title: entry.title,
    workspaceClientLocalId: entry.projectId,
  });
  return params.success ? params.data : null;
}

function refusal(error: unknown): LiveShareAddRefusal {
  switch (errorField(error, 'code')) {
    case LIVE_SHARE_ERROR_CODES.viewerLimit:
      return 'viewerLimit';
    case LIVE_SHARE_ERROR_CODES.outsideSharingDisabled:
      return 'outsideSharingDisabled';
    case LIVE_SHARE_ERROR_CODES.rateLimited:
      return 'rateLimited';
    default:
      return 'failed';
  }
}

export class LiveShareOwnerService {
  /** One owner operation at a time, so a dialog read never races an add. */
  private queue: Promise<unknown> = Promise.resolve();

  private readonly host: LiveShareHostList;
  /** Each entry's last full read, for the header's presence. */
  private readonly lastRead = new Map<
    string,
    { owner: string | null | undefined; state: LiveShareOwnerState }
  >();
  /**
   * When presence last forced a read of the web, the wait after it, and the
   * people here it was for, per entry.
   */
  private readonly forcedRead = new Map<
    string,
    { at: number; intervalMs: number; waiting: ReadonlySet<string> }
  >();

  /** Ends the host list refused (core-daemon unreachable), tried again. */
  private readonly unended = new Map<string, LiveShareHostShareEndParams>();
  private retryQueued: Promise<void> | null = null;
  /** Ends waiting on their hosting refresh, whose hook then retries nothing. */
  private ending = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs = ENDED_RETRY_FIRST_MS;
  private lastSweepAt: number | null = null;
  /** The sweep that confirms entries gone for the first time. */
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;
  /** Logged once until a sweep succeeds, not on every refresh. */
  private sweepFailureLogged = false;

  constructor(private readonly options: LiveShareOwnerServiceOptions) {
    this.host = options.hostList ?? DAEMON_HOST_LIST;
  }

  /**
   * Whether presence may force a read of the web for this entry now; records
   * it when so. `waiting` is who the read is for: the people here without a
   * name (none for a first read). Someone new among them reads at once and
   * starts the backoff over, so one person who stays unnamed (an earlier
   * desktop that never opens) never keeps a newcomer waiting; otherwise
   * reads are FORCED_READ_FIRST_INTERVAL_MS apart, doubling to the most.
   */
  private takeForcedRead(key: string, waiting: readonly string[]): boolean {
    const now = this.now();
    const forced = this.forcedRead.get(key);
    const fresh =
      forced === undefined || waiting.some((id) => !forced.waiting.has(id));
    if (!fresh && now - forced.at < forced.intervalMs) return false;
    this.forcedRead.set(key, {
      at: now,
      intervalMs: fresh
        ? FORCED_READ_FIRST_INTERVAL_MS
        : Math.min(forced.intervalMs * 2, FORCED_READ_MAX_INTERVAL_MS),
      waiting: new Set(waiting),
    });
    return true;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  state(entry: LiveShareEntryRef): Promise<LiveShareOwnerResult> {
    return this.serial(() => this.stateNow(entry));
  }

  /**
   * The last read with fresh presence; a full read only when none exists,
   * or when someone here now has no name yet (CAN-10562), at most as often
   * as the forced-read backoff allows.
   */
  viewing(entry: LiveShareEntryRef): Promise<LiveShareOwnerResult> {
    return this.viewingNow(entry).then((result) =>
      this.withChats(entry, result),
    );
  }

  /**
   * Each person here with the chats they have open (CAN-10563), which turn
   * the owner's composer to room mode in those chats. When that can't be
   * read, nobody has a chat, so the composer stays as it was.
   */
  private async withChats(
    entry: LiveShareEntryRef,
    result: LiveShareOwnerResult,
  ): Promise<LiveShareOwnerResult> {
    if (!result.ok || !result.state.people.some((person) => person.viewing))
      return result;
    const here = await (this.options.here ?? readLiveShareOwnerHereInDaemon)(
      entry.projectId,
      entry.entryId,
    ).catch(() => null);
    if (here === null) return result;
    const chats = new Map<string, string[]>();
    for (const row of here.people)
      chats.set(row.viewerId, [...(chats.get(row.viewerId) ?? []), row.chatId]);
    return {
      ...result,
      state: {
        ...result.state,
        people: result.state.people.map((person) =>
          person.viewing
            ? { ...person, chatIds: chats.get(person.viewerId) ?? [] }
            : person,
        ),
      },
    };
  }

  private viewingNow(entry: LiveShareEntryRef): Promise<LiveShareOwnerResult> {
    const last = this.lastRead.get(entryKey(entry));
    if (!last || last.owner !== this.options.ownerAccountId())
      return this.state(entry);
    const viewing = new Set(
      last.state.shareId === null
        ? []
        : this.options.hosting.viewingNow(last.state.shareId),
    );
    // Someone here without a name: they just opened the share, or their
    // open hadn't reached the web at the last read (CAN-10562).
    const key = entryKey(entry);
    const unnamed = last.state.people
      .filter(
        (person) =>
          viewing.has(person.viewerId) && person.external === undefined,
      )
      .map((person) => person.viewerId);
    if (unnamed.length === 0) this.forcedRead.delete(key);
    else if (this.takeForcedRead(key, unnamed)) return this.state(entry);
    const following = new Set(
      last.state.shareId === null
        ? []
        : (this.options.hosting.followingNow?.(last.state.shareId) ?? []),
    );
    return Promise.resolve({
      ok: true,
      state: {
        ...last.state,
        canShare: this.options.flagEnabled(),
        people: last.state.people.map((person) => ({
          ...person,
          viewing: viewing.has(person.viewerId),
          following: following.has(person.viewerId),
        })),
      },
    });
  }

  /**
   * The share's accepted people for a viewer's hello (CAN-10562): each one
   * who has opened it, by the email the owner entered for their grant, with
   * their registered name and avatar. The last read's, or a fresh read when
   * there is none or someone here now has no name yet (a person who just
   * joined). Waits at most HELLO_PEOPLE_WAIT_MS for that read, then
   * answers with what it has; never throws.
   */
  async people(scope: LiveShareHostScope): Promise<LiveShareHelloPerson[]> {
    const entry: LiveShareEntryRef = {
      kind: scope.kind,
      projectId: scope.projectId,
      entryId: scope.entryId,
      title: scope.title,
    };
    const fromState = (
      state: LiveShareOwnerState,
    ): Promise<LiveShareHelloPerson[]> =>
      state.shareId !== scope.shareId
        ? Promise.resolve([])
        : Promise.all(
            state.people.flatMap((person) =>
              person.external === undefined
                ? []
                : [
                    liveSharePersonKey(scope.shareId, person.email).then(
                      (key): LiveShareHelloPerson => ({
                        key,
                        ...(person.name !== undefined && { name: person.name }),
                        ...(person.image !== undefined && {
                          image: person.image,
                        }),
                        external: person.external === true,
                      }),
                    ),
                  ],
            ),
          );
    const key = entryKey(entry);
    const last = this.lastRead.get(key);
    const cached = (): Promise<LiveShareHelloPerson[]> =>
      last && last.owner === this.options.ownerAccountId()
        ? fromState(last.state)
        : Promise.resolve([]);
    // No read yet: a read that failed just now isn't tried again for every
    // viewer's hello; the forced-read backoff applies to it too.
    if (!last && !this.takeForcedRead(key, [])) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), HELLO_PEOPLE_WAIT_MS);
      timer.unref?.();
    });
    try {
      const result = await Promise.race([
        this.viewing(entry).catch(() => null),
        waited,
      ]);
      return await (result?.ok === true ? fromState(result.state) : cached());
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The owner's rows show these titles now (CAN-10561): each of this
   * account's shares among them whose title differs takes the new one on
   * this computer's list, which viewers' hellos read, and on the web, which
   * their "Shared with you" lists read. Entries that aren't shared cost one
   * read of the host list and no web call.
   */
  titles(
    entries: readonly LiveShareEntryRef[],
  ): Promise<LiveShareOwnerTitlesResult> {
    return this.serial(() => this.titlesNow(entries));
  }

  add(
    entry: LiveShareEntryRef,
    emails: readonly string[],
  ): Promise<LiveShareOwnerResult> {
    return this.serial(() => this.addNow(entry, emails));
  }

  remove(
    entry: LiveShareEntryRef,
    viewerId: string,
  ): Promise<LiveShareOwnerResult> {
    return this.serial(() => this.removeNow(entry, viewerId));
  }

  /**
   * The entry was archived or deleted, or with no `entryId` its project was
   * deleted: its share ends (CAN-10455). Never throws and never blocks on
   * the web past this computer's own end of access; an entry that isn't
   * shared costs no web call.
   */
  endEntry(params: LiveShareHostShareEndParams): Promise<void> {
    return this.serial(() => this.endNow(params)).catch(this.logFailure);
  }

  /**
   * Retries the web deletes ended shares still owe, as their owner: at
   * startup and after each hosting refresh. A share the web no longer has
   * counts as deleted. Never rejects.
   */
  retryEndedShares(): Promise<void> {
    // An end in progress deletes on the web itself once its refresh is done.
    if (this.ending > 0) return Promise.resolve();
    this.retryQueued ??= this.serial(async () => {
      this.retryQueued = null;
      await this.deleteEndedNow();
    }).catch(this.logFailure);
    return this.retryQueued;
  }

  /**
   * The retry after a hosting refresh: none while a backoff is pending, so
   * the owner's own add and remove refreshes don't skip it.
   */
  retryEndedSharesAfterRefresh(): Promise<void> {
    if (this.retryTimer) return Promise.resolve();
    return this.retryEndedShares();
  }

  /**
   * A viewer reached this computer or was refused by it (CAN-10738): end
   * the shares whose entries are gone, and delete just those on the web, so
   * a share its entry outlived leaves its viewers' lists. At most every
   * SWEEP_MIN_INTERVAL_MS; owed deletes keep their own backoff. Never
   * rejects.
   */
  sweepSoon(): Promise<void> {
    const now = this.now();
    // Recorded before the sweep runs, so a failing one also waits.
    if (
      this.lastSweepAt !== null &&
      now - this.lastSweepAt < SWEEP_MIN_INTERVAL_MS
    )
      return Promise.resolve();
    this.lastSweepAt = now;
    return this.sweepNow();
  }

  /** A sweep that deletes on the web only what it just ended. */
  private sweepNow(): Promise<void> {
    return this.serial(async () => {
      const ended = new Set(
        (await this.endMissingOnHost()).map((share) => share.shareId),
      );
      if (ended.size > 0)
        await this.deleteEndedNow((owed) => ended.has(owed.shareId));
    }).catch((error: unknown) => {
      this.options.log?.('Live share sweep failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    });
  }

  /**
   * An entry read as gone for the first time: the host ends its share only
   * if it still is after the confirmation interval, so sweep again then.
   */
  private scheduleConfirmingSweep(afterMs: number): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null;
      void this.sweepNow();
    }, afterMs + SWEEP_CONFIRM_MARGIN_MS);
    this.sweepTimer.unref?.();
  }

  private readonly logFailure = (error: unknown): void => {
    this.options.log?.('Live share end failed', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  };

  private async endNow(params: LiveShareHostShareEndParams): Promise<void> {
    const ended = new Set(
      (await this.endOnHost(params)).map((share) => share.shareId),
    );
    // Only the shares just ended; others owed are left to their retries.
    if (ended.size > 0)
      await this.deleteEndedNow((owed) => ended.has(owed.shareId));
  }

  /** Ends access here; the shares ended, each now owed a web delete. */
  private async endOnHost(
    params: LiveShareHostShareEndParams,
  ): Promise<readonly LiveShareHostShare[]> {
    const key = `${params.projectId}\0${params.entryId ?? ''}`;
    let ended: readonly LiveShareHostShare[];
    try {
      ended = await this.host.endShare(params);
      this.unended.delete(key);
    } catch (error) {
      // Viewers are already refused while the entry is gone; the end is
      // tried again with the next retry.
      this.unended.set(key, params);
      this.options.log?.('Live share end failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      this.scheduleRetry();
      return [];
    }
    return this.endedOnHost(ended);
  }

  /**
   * The shares whose entries are gone (CAN-10738), ended as an archive ends
   * them. A failure ends nothing and is tried at the next sweep.
   */
  private async endMissingOnHost(): Promise<readonly LiveShareHostShare[]> {
    let swept:
      | {
          readonly ended: readonly LiveShareHostShare[];
          readonly recheckAfterMs?: number;
        }
      | undefined;
    try {
      swept = await this.host.endMissing?.();
    } catch (error) {
      // An earlier daemon refuses the operation on every sweep.
      if (!this.sweepFailureLogged)
        this.options.log?.('Live share sweep failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
      this.sweepFailureLogged = true;
      return [];
    }
    if (swept === undefined) return [];
    this.sweepFailureLogged = false;
    if (swept.recheckAfterMs !== undefined)
      this.scheduleConfirmingSweep(swept.recheckAfterMs);
    return this.endedOnHost(swept.ended);
  }

  /** Shares just ended here: their sessions end, then hosting follows. */
  private async endedOnHost(
    ended: readonly LiveShareHostShare[],
  ): Promise<readonly LiveShareHostShare[]> {
    if (ended.length === 0) return ended;
    for (const share of ended) {
      this.lastRead.delete(entryKey(share));
      this.forcedRead.delete(entryKey(share));
      for (const grantId of share.viewerIds)
        this.options.hosting.endGrant(grantId);
    }
    this.ending += 1;
    try {
      await this.options.hosting.refresh().catch(() => undefined);
    } finally {
      this.ending -= 1;
    }
    return ended;
  }

  /**
   * The web deletes owed as the signed-in account, at most
   * ENDED_DELETES_PER_PASS of them, so the owner's dialog never waits long
   * behind them; the rest follow on the backoff. With `only`, just those
   * (shares just ended, or a new share's entry), leaving the rest to their
   * retries.
   */
  private async deleteEndedNow(
    only?: (owed: LiveShareHostEndedShare) => boolean,
  ): Promise<void> {
    if (only === undefined) {
      for (const params of [...this.unended.values()])
        await this.endOnHost(params);
      await this.endMissingOnHost();
    }
    const owner = this.options.ownerAccountId();
    if (!owner) return;
    let owed: readonly LiveShareHostEndedShare[];
    try {
      owed = await this.host.endedShares();
    } catch (error) {
      this.options.log?.('Live share ended list unavailable', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return;
    }
    let failed = false;
    let attempts = 0;
    let more = false;
    for (const ended of owed) {
      if (only !== undefined && !only(ended)) continue;
      // Only the account that shared it can delete it on the web; another
      // account's wait until it signs in here again.
      if (ended.ownerAccountId !== undefined && ended.ownerAccountId !== owner)
        continue;
      if (attempts === ENDED_DELETES_PER_PASS) {
        more = true;
        break;
      }
      attempts += 1;
      try {
        await this.options.web.deleteShare(ended.shareId);
      } catch (error) {
        if (errorField(error, 'kind') !== 'not_found') {
          failed = true;
          this.options.log?.('Live share web delete failed; will retry', {
            errorName: error instanceof Error ? error.name : typeof error,
          });
          continue;
        }
      }
      await this.host.settleEndedShare(ended.shareId).catch(() => {
        failed = true;
      });
    }
    // More left over isn't a failure: it follows at the first delay.
    if (!failed) this.retryDelayMs = ENDED_RETRY_FIRST_MS;
    if (failed || more || this.unended.size > 0) this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.retryEndedShares();
    }, this.retryDelayMs);
    this.retryTimer.unref?.();
    this.retryDelayMs = Math.min(this.retryDelayMs * 2, ENDED_RETRY_MAX_MS);
  }

  /**
   * The signed-in account, when the entry's share on this computer (if any)
   * is its own. Another account's share is left alone: this account can't
   * see or change it, and nothing here removes it.
   */
  private async owner(entry: LiveShareEntryRef): Promise<string | null> {
    const owner = this.options.ownerAccountId();
    if (!owner) return null;
    const { share } = await this.host.get(entry.projectId, entry.entryId);
    return share === null || share.ownerAccountId === owner ? owner : null;
  }

  private async titlesNow(
    entries: readonly LiveShareEntryRef[],
  ): Promise<LiveShareOwnerTitlesResult> {
    const ownerAccountId = this.options.ownerAccountId();
    if (!this.options.flagEnabled() || ownerAccountId == null)
      return { ok: false, reason: 'unavailable' };
    let shares: readonly LiveShareHostShare[];
    try {
      shares = await this.host.list();
    } catch (error) {
      this.logFailure(error);
      return { ok: false, reason: 'failed' };
    }
    const byEntry = new Map(
      shares
        .filter((share) => share.ownerAccountId === ownerAccountId)
        .map((share) => [entryKey(share), share]),
    );
    let updated = 0;
    let failed = false;
    for (const entry of entries) {
      const share = byEntry.get(entryKey(entry));
      if (!share || share.title === entry.title || share.kind !== entry.kind)
        continue;
      try {
        // The web first: the host list keeps the old title until the web has
        // the new one, so a failed web call is tried again with the next
        // titles the owner's window sends.
        const params = liveShareCreateParams(
          entry,
          await this.options.hostDeviceId(),
        );
        if (params === null) continue;
        // The web keeps one share per entry, and share create updates its
        // title. One it no longer has would come back as a new, empty share:
        // delete that and leave this computer's list alone.
        const web = await this.options.web.createShare(params);
        if (web.shareId !== share.shareId) {
          await this.options.web.deleteShare(web.shareId);
          continue;
        }
        await this.host.putShare({
          shareId: share.shareId,
          kind: share.kind,
          projectId: share.projectId,
          entryId: share.entryId,
          title: entry.title,
          ownerAccountId,
        });
        updated += 1;
      } catch (error) {
        failed = true;
        this.logFailure(error);
      }
    }
    // A failure leaves the batch owed: the owner's window sends it again.
    return failed ? { ok: false, reason: 'failed' } : { ok: true, updated };
  }

  private async stateNow(
    entry: LiveShareEntryRef,
  ): Promise<LiveShareOwnerResult> {
    try {
      if ((await this.owner(entry)) === null)
        return { ok: false, reason: 'unavailable' };
      return { ok: true, state: await this.read(entry) };
    } catch (error) {
      this.options.log?.('Live share state failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return { ok: false, reason: 'failed' };
    }
  }

  private async addNow(
    entry: LiveShareEntryRef,
    emails: readonly string[],
  ): Promise<LiveShareOwnerResult> {
    if (!this.options.flagEnabled())
      return { ok: false, reason: 'unavailable' };
    const { web } = this.options;
    let shareId: string;
    // The web share this call returned when this computer has no record of
    // it (new, or one only the web still lists): removed again if recording
    // it fails. This computer's list decides access, so a web-only share
    // grants nothing and is never left behind.
    let unrecorded: string | null = null;
    try {
      const ownerAccountId = await this.owner(entry);
      if (ownerAccountId === null) return { ok: false, reason: 'unavailable' };
      const params = liveShareCreateParams(
        entry,
        await this.options.hostDeviceId(),
      );
      if (params === null) {
        this.options.log?.('Live share waits for server-verified workspaces');
        return { ok: false, reason: 'unavailable' };
      }
      // A delete this entry's ended share still owes goes first: the web
      // keeps one share per entry, so create would otherwise return it.
      await this.deleteEndedNow(
        (owed) =>
          owed.projectId === entry.projectId && owed.entryId === entry.entryId,
      );
      const previous = await this.host.get(entry.projectId, entry.entryId);
      const share = await web.createShare(params);
      shareId = share.shareId;
      if (previous.share?.shareId !== shareId) unrecorded = shareId;
      // A new share for the entry replaces the old one on this computer,
      // whose people lose access with it: end their sessions too.
      await this.host.putShare({
        shareId,
        kind: entry.kind,
        projectId: entry.projectId,
        entryId: entry.entryId,
        title: entry.title,
        ownerAccountId,
      });
      unrecorded = null;
      // Still owed a delete (the web was unreachable): it is live again,
      // and each read removes its earlier people from the web.
      const owed = await this.host.endedShares().catch(() => []);
      if (owed.some((ended) => ended.shareId === shareId))
        await this.host.settleEndedShare(shareId).catch(() => undefined);
      if (previous.share !== null && previous.share.shareId !== shareId)
        for (const grantId of previous.share.viewerIds)
          this.options.hosting.endGrant(grantId);
    } catch (error) {
      if (unrecorded !== null)
        await web.deleteShare(unrecorded).catch(() => undefined);
      const code = errorField(error, 'code');
      this.options.log?.('Live share create failed', {
        errorName: error instanceof Error ? error.name : typeof error,
        code,
      });
      if (code === LIVE_SHARE_ERROR_CODES.workspaceUnverified)
        return { ok: false, reason: 'workspaceUnverified' };
      if (code === LIVE_SHARE_ERROR_CODES.organizationChanged)
        return { ok: false, reason: 'organizationChanged' };
      return { ok: false, reason: 'failed' };
    }
    const refused: { email: string; reason: LiveShareAddRefusal }[] = [];
    for (const email of emails) {
      let viewer: LiveShareViewer;
      try {
        viewer = await web.addViewer(shareId, email);
      } catch (error) {
        refused.push({ email, reason: refusal(error) });
        continue;
      }
      try {
        await this.host.putViewer(shareId, viewer.viewerId, viewer.email);
      } catch {
        // Not on this computer's list means no access: undo the web grant.
        await web.removeViewer(shareId, viewer.viewerId).catch(() => false);
        refused.push({ email, reason: 'failed' });
      }
    }
    await this.options.hosting.refresh();
    try {
      return { ok: true, state: await this.read(entry), refused };
    } catch {
      return { ok: false, reason: 'failed' };
    }
  }

  private async removeNow(
    entry: LiveShareEntryRef,
    viewerId: string,
  ): Promise<LiveShareOwnerResult> {
    try {
      if ((await this.owner(entry)) === null)
        return { ok: false, reason: 'unavailable' };
      const { share } = await this.host.get(entry.projectId, entry.entryId);
      if (share === null) return { ok: true, state: await this.read(entry) };
      // Host first: access ends now, whatever the web call does. Only a
      // person on this share's list has sessions to end.
      const removed = await this.host.removeViewer(share.shareId, viewerId);
      if (removed === true) this.options.hosting.endGrant(viewerId);
      await this.options.hosting.refresh();
      // A failed web removal is retried by the next read; access is already
      // gone, because this computer's list decides it.
      await this.options.web
        .removeViewer(share.shareId, viewerId)
        .catch(() => false);
      return { ok: true, state: await this.read(entry) };
    } catch (error) {
      this.options.log?.('Live share remove failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return { ok: false, reason: 'failed' };
    }
  }

  /**
   * The dialog's view. This computer's list decides access, so the web is
   * reconciled to it: a person the host no longer lists is removed from the
   * web too (a failed earlier removal or undo), never added back here.
   */
  private async read(entry: LiveShareEntryRef): Promise<LiveShareOwnerState> {
    const canShare = this.options.flagEnabled();
    const empty: LiveShareOwnerState = {
      canShare,
      shareId: null,
      people: [],
      maxViewers: LIVE_SHARE_MAX_VIEWERS,
    };
    const { share, admittedViewerIds } = await this.host.get(
      entry.projectId,
      entry.entryId,
    );
    if (share === null) return empty;
    let viewers: readonly LiveShareViewer[];
    try {
      viewers = (await this.options.web.listViewers(share.shareId)).viewers;
    } catch (error) {
      if (errorField(error, 'kind') !== 'not_found') throw error;
      // The share ended on the web: it ends here too.
      await this.host.removeShare(share.shareId);
      for (const grantId of share.viewerIds)
        this.options.hosting.endGrant(grantId);
      await this.options.hosting.refresh();
      return empty;
    }
    const onWeb = new Set(viewers.map((viewer) => viewer.viewerId));
    let changed = false;
    for (const grantId of share.viewerIds) {
      if (onWeb.has(grantId)) continue;
      await this.host.removeViewer(share.shareId, grantId);
      this.options.hosting.endGrant(grantId);
      changed = true;
    }
    const listed = viewers.filter((viewer) =>
      share.viewerIds.includes(viewer.viewerId),
    );
    for (const viewer of viewers) {
      if (share.viewerIds.includes(viewer.viewerId)) continue;
      this.options.log?.(
        'Live share person not on this computer; removing them on the web',
      );
      await this.options.web
        .removeViewer(share.shareId, viewer.viewerId)
        .catch(() => false);
    }
    if (changed) await this.options.hosting.refresh();
    const admitted = new Set(admittedViewerIds);
    const viewing = new Set(this.options.hosting.viewingNow(share.shareId));
    const following = new Set(
      this.options.hosting.followingNow?.(share.shareId) ?? [],
    );
    const people: LiveShareOwnerPerson[] = listed.map((viewer) => ({
      viewerId: viewer.viewerId,
      email: viewer.email,
      // Who they are, once they've opened the share (CAN-10562); a web on
      // an earlier version sends nobody's.
      ...(viewer.profile?.name !== undefined && { name: viewer.profile.name }),
      ...(viewer.profile?.image !== undefined && {
        image: viewer.profile.image,
      }),
      ...(viewer.profile !== undefined && {
        external: viewer.profile.external,
      }),
      addedAt: viewer.addedAt,
      invited: !admitted.has(viewer.viewerId),
      viewing: viewing.has(viewer.viewerId),
      following: following.has(viewer.viewerId),
    }));
    const state: LiveShareOwnerState = {
      canShare,
      shareId: share.shareId,
      people,
      maxViewers: LIVE_SHARE_MAX_VIEWERS,
    };
    this.lastRead.set(entryKey(entry), {
      owner: this.options.ownerAccountId(),
      state,
    });
    return state;
  }
}
