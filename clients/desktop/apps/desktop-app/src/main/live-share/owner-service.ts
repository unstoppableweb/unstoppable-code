import {
  LIVE_SHARE_ERROR_CODES,
  LIVE_SHARE_MAX_VIEWERS,
  LiveShareCreateParamsSchema,
  type LiveShareAudience,
  type LiveShareAudienceInput,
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
import { errorField, type LiveShareWebCore } from './web-core-calls';

export interface LiveShareOwnerServiceOptions {
  readonly web: LiveShareWebCore;
  readonly hosting: Pick<
    LiveShareHosting,
    'refresh' | 'endGrant' | 'viewingNow'
  > &
    Partial<Pick<LiveShareHosting, 'followingNow'>>;
  readonly hostList?: LiveShareHostList;
  readonly ownerAccountId: () => string | null | undefined;
  readonly flagEnabled: () => boolean;
  readonly hostDeviceId: () => Promise<string>;
  readonly log?: (message: string, details?: unknown) => void;
  readonly now?: () => number;
  readonly here?: (
    projectId: string,
    entryId: string,
  ) => Promise<LiveShareOwnerHere>;
}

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
  endShare(
    params: LiveShareHostShareEndParams,
  ): Promise<readonly LiveShareHostShare[]>;
  endMissing?(): Promise<{
    readonly ended: readonly LiveShareHostShare[];
    readonly recheckAfterMs?: number;
  }>;
  endedShares(): Promise<readonly LiveShareHostEndedShare[]>;
  settleEndedShare(shareId: string): Promise<unknown>;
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

const HELLO_PEOPLE_WAIT_MS = 3_000;
const FORCED_READ_FIRST_INTERVAL_MS = 15_000;
const FORCED_READ_MAX_INTERVAL_MS = 5 * 60_000;

const ENDED_RETRY_FIRST_MS = 60_000;
const ENDED_RETRY_MAX_MS = 30 * 60_000;
const ENDED_DELETES_PER_PASS = 16;
const SWEEP_MIN_INTERVAL_MS = 10_000;
const SWEEP_CONFIRM_MARGIN_MS = 1_000;
const AUDIENCE_SYNC_MIN_INTERVAL_MS = 3_000;

const AUDIENCE_SERVED_TTL_MS = 10 * 60_000;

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
  private queue: Promise<unknown> = Promise.resolve();

  private readonly host: LiveShareHostList;
  private readonly lastRead = new Map<
    string,
    { owner: string | null | undefined; state: LiveShareOwnerState }
  >();
  private readonly forcedRead = new Map<
    string,
    { at: number; intervalMs: number; waiting: ReadonlySet<string> }
  >();

  private readonly unended = new Map<string, LiveShareHostShareEndParams>();
  private retryQueued: Promise<void> | null = null;
  private ending = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs = ENDED_RETRY_FIRST_MS;
  private lastSweepAt: number | null = null;
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;
  private sweepFailureLogged = false;
  private readonly organizationIds = new Map<string, string | null>();
  private audienceServedAt: {
    readonly served: boolean;
    readonly at: number;
  } | null = null;
  private lastAudienceSyncAt: number | null = null;
  private audienceSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private audienceSyncRunning = false;
  private audienceSyncPending = false;

  constructor(private readonly options: LiveShareOwnerServiceOptions) {
    this.host = options.hostList ?? DAEMON_HOST_LIST;
  }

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

  viewing(entry: LiveShareEntryRef): Promise<LiveShareOwnerResult> {
    return this.viewingNow(entry).then((result) =>
      this.withChats(entry, result),
    );
  }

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

  audience(
    entry: LiveShareEntryRef,
    audience: LiveShareAudienceInput,
    organizationId?: string,
  ): Promise<LiveShareOwnerResult> {
    return this.serial(() => this.audienceNow(entry, audience, organizationId));
  }

  syncAudiences(): Promise<void> {
    if (this.audienceSyncTimer) return Promise.resolve();
    if (this.audienceSyncRunning) {
      this.audienceSyncPending = true;
      return Promise.resolve();
    }
    const now = this.now();
    const wait =
      this.lastAudienceSyncAt === null
        ? 0
        : this.lastAudienceSyncAt + AUDIENCE_SYNC_MIN_INTERVAL_MS - now;
    if (wait > 0) {
      this.audienceSyncTimer = setTimeout(() => {
        this.audienceSyncTimer = null;
        void this.syncAudiences();
      }, wait);
      this.audienceSyncTimer.unref?.();
      return Promise.resolve();
    }
    this.lastAudienceSyncAt = now;
    this.audienceSyncRunning = true;
    return this.serial(() => this.syncAudiencesNow())
      .catch((error: unknown) => {
        this.options.log?.('Live share audience sync failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
      })
      .finally(() => {
        this.lastAudienceSyncAt = this.now();
        this.audienceSyncRunning = false;
        if (this.audienceSyncPending) {
          this.audienceSyncPending = false;
          void this.syncAudiences();
        }
      });
  }

  private async syncAudiencesNow(): Promise<void> {
    const owner = this.options.ownerAccountId();
    if (!owner || !this.options.flagEnabled()) return;
    const shares = await this.host.list();
    for (const share of shares) {
      if (share.ownerAccountId !== owner) continue;
      try {
        await this.read({
          kind: share.kind,
          projectId: share.projectId,
          entryId: share.entryId,
          title: share.title,
        });
      } catch (error) {
        this.options.log?.('Live share audience sync failed for a share', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
      }
    }
  }

  endEntry(params: LiveShareHostShareEndParams): Promise<void> {
    return this.serial(() => this.endNow(params)).catch(this.logFailure);
  }

  retryEndedShares(): Promise<void> {
    if (this.ending > 0) return Promise.resolve();
    this.retryQueued ??= this.serial(async () => {
      this.retryQueued = null;
      await this.deleteEndedNow();
    }).catch(this.logFailure);
    return this.retryQueued;
  }

  retryEndedSharesAfterRefresh(): Promise<void> {
    if (this.retryTimer) return Promise.resolve();
    return this.retryEndedShares();
  }

  sweepSoon(): Promise<void> {
    const now = this.now();
    if (
      this.lastSweepAt !== null &&
      now - this.lastSweepAt < SWEEP_MIN_INTERVAL_MS
    )
      return Promise.resolve();
    this.lastSweepAt = now;
    return this.sweepNow();
  }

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
    if (ended.size > 0)
      await this.deleteEndedNow((owed) => ended.has(owed.shareId));
  }

  private async endOnHost(
    params: LiveShareHostShareEndParams,
  ): Promise<readonly LiveShareHostShare[]> {
    const key = `${params.projectId}\0${params.entryId ?? ''}`;
    let ended: readonly LiveShareHostShare[];
    try {
      ended = await this.host.endShare(params);
      this.unended.delete(key);
    } catch (error) {
      this.unended.set(key, params);
      this.options.log?.('Live share end failed', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      this.scheduleRetry();
      return [];
    }
    return this.endedOnHost(ended);
  }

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
        const params = liveShareCreateParams(
          entry,
          await this.options.hostDeviceId(),
        );
        if (params === null) continue;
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

  private async audienceServed(): Promise<boolean> {
    const known = this.audienceServedAt;
    if (known !== null && this.now() - known.at < AUDIENCE_SERVED_TTL_MS)
      return known.served;
    const { web } = this.options;
    if (web.audienceAvailable === undefined) return false;
    try {
      const served = await web.audienceAvailable();
      this.audienceServedAt = { served, at: this.now() };
      return served;
    } catch {
      return false;
    }
  }

  private async ensureShare(
    entry: LiveShareEntryRef,
  ): Promise<
    | { readonly ok: true; readonly shareId: string }
    | { readonly ok: false; readonly result: LiveShareOwnerResult }
  > {
    const { web } = this.options;
    let unrecorded: string | null = null;
    try {
      const ownerAccountId = await this.owner(entry);
      if (ownerAccountId === null)
        return { ok: false, result: { ok: false, reason: 'unavailable' } };
      const params = liveShareCreateParams(
        entry,
        await this.options.hostDeviceId(),
      );
      if (params === null) {
        this.options.log?.('Live share waits for server-verified workspaces');
        return { ok: false, result: { ok: false, reason: 'unavailable' } };
      }
      await this.deleteEndedNow(
        (owed) =>
          owed.projectId === entry.projectId && owed.entryId === entry.entryId,
      );
      const previous = await this.host.get(entry.projectId, entry.entryId);
      const share = await web.createShare(params);
      const shareId = share.shareId;
      this.organizationIds.set(shareId, share.organizationId);
      if (previous.share?.shareId !== shareId) unrecorded = shareId;
      await this.host.putShare({
        shareId,
        kind: entry.kind,
        projectId: entry.projectId,
        entryId: entry.entryId,
        title: entry.title,
        ownerAccountId,
      });
      unrecorded = null;
      const owed = await this.host.endedShares().catch(() => []);
      if (owed.some((ended) => ended.shareId === shareId))
        await this.host.settleEndedShare(shareId).catch(() => undefined);
      if (previous.share !== null && previous.share.shareId !== shareId)
        for (const grantId of previous.share.viewerIds)
          this.options.hosting.endGrant(grantId);
      return { ok: true, shareId };
    } catch (error) {
      if (unrecorded !== null)
        await web.deleteShare(unrecorded).catch(() => undefined);
      const code = errorField(error, 'code');
      this.options.log?.('Live share create failed', {
        errorName: error instanceof Error ? error.name : typeof error,
        code,
      });
      if (code === LIVE_SHARE_ERROR_CODES.workspaceUnverified)
        return {
          ok: false,
          result: { ok: false, reason: 'workspaceUnverified' },
        };
      if (code === LIVE_SHARE_ERROR_CODES.organizationChanged)
        return {
          ok: false,
          result: { ok: false, reason: 'organizationChanged' },
        };
      return { ok: false, result: { ok: false, reason: 'failed' } };
    }
  }

  private async addNow(
    entry: LiveShareEntryRef,
    emails: readonly string[],
  ): Promise<LiveShareOwnerResult> {
    if (!this.options.flagEnabled())
      return { ok: false, reason: 'unavailable' };
    const { web } = this.options;
    const shared = await this.ensureShare(entry);
    if (!shared.ok) return shared.result;
    const { shareId } = shared;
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

  private async audienceNow(
    entry: LiveShareEntryRef,
    audience: LiveShareAudienceInput,
    pickedInOrganizationId: string | undefined,
  ): Promise<LiveShareOwnerResult> {
    const widening = audience.scope !== 'invited';
    if (widening && !this.options.flagEnabled())
      return { ok: false, reason: 'unavailable' };
    let shareId: string;
    if (widening) {
      const shared = await this.ensureShare(entry);
      if (!shared.ok) return shared.result;
      shareId = shared.shareId;
      const organizationId = this.organizationIds.get(shareId);
      if (organizationId === null)
        return { ok: false, reason: 'audienceUnavailable' };
      if (
        pickedInOrganizationId === undefined ||
        organizationId === undefined ||
        organizationId.toLowerCase() !== pickedInOrganizationId.toLowerCase()
      )
        return { ok: false, reason: 'organizationChanged' };
    } else {
      try {
        if ((await this.owner(entry)) === null)
          return { ok: false, reason: 'unavailable' };
        const { share } = await this.host.get(entry.projectId, entry.entryId);
        if (share === null) return { ok: true, state: await this.read(entry) };
        shareId = share.shareId;
      } catch (error) {
        this.options.log?.('Live share audience failed', {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return { ok: false, reason: 'failed' };
      }
    }
    try {
      const set =
        (await this.options.web.setAudience?.(shareId, audience)) ?? null;
      if (set === null) return { ok: false, reason: 'audienceUnavailable' };
    } catch (error) {
      const code = errorField(error, 'code');
      this.options.log?.('Live share audience failed', {
        errorName: error instanceof Error ? error.name : typeof error,
        code,
      });
      switch (code) {
        case LIVE_SHARE_ERROR_CODES.audienceUnavailable:
          return { ok: false, reason: 'audienceUnavailable' };
        case LIVE_SHARE_ERROR_CODES.workspaceUnverified:
          return { ok: false, reason: 'workspaceUnverified' };
        case LIVE_SHARE_ERROR_CODES.organizationChanged:
          return { ok: false, reason: 'organizationChanged' };
        default:
          return { ok: false, reason: 'failed' };
      }
    }
    try {
      return { ok: true, state: await this.read(entry) };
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
      const removed = await this.host.removeViewer(share.shareId, viewerId);
      if (removed === true) this.options.hosting.endGrant(viewerId);
      await this.options.hosting.refresh();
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
    if (share === null)
      return (await this.audienceServed())
        ? { ...empty, audience: { scope: 'invited' } }
        : empty;
    let listedOnWeb: Awaited<ReturnType<LiveShareWebCore['listViewers']>>;
    try {
      listedOnWeb = await this.options.web.listViewers(share.shareId);
    } catch (error) {
      if (errorField(error, 'kind') !== 'not_found') throw error;
      await this.host.removeShare(share.shareId);
      for (const grantId of share.viewerIds)
        this.options.hosting.endGrant(grantId);
      await this.options.hosting.refresh();
      return empty;
    }
    const viewers: readonly LiveShareViewer[] = listedOnWeb.viewers;
    const onWeb = new Set(viewers.map((viewer) => viewer.viewerId));
    const onHost = new Set(share.viewerIds);
    let changed = false;
    for (const grantId of share.viewerIds) {
      if (onWeb.has(grantId)) continue;
      await this.host.removeViewer(share.shareId, grantId);
      this.options.hosting.endGrant(grantId);
      onHost.delete(grantId);
      changed = true;
    }
    for (const viewer of viewers) {
      if (onHost.has(viewer.viewerId)) continue;
      if (viewer.access === 'organization' || viewer.access === 'team') {
        if (viewer.access !== listedOnWeb.audience?.scope) continue;
        try {
          await this.host.putViewer(
            share.shareId,
            viewer.viewerId,
            viewer.email,
          );
          onHost.add(viewer.viewerId);
          changed = true;
        } catch (error) {
          this.options.log?.('Live share audience person not admitted', {
            errorName: error instanceof Error ? error.name : typeof error,
          });
        }
        continue;
      }
      this.options.log?.(
        'Live share person not on this computer; removing them on the web',
      );
      await this.options.web
        .removeViewer(share.shareId, viewer.viewerId)
        .catch(() => false);
    }
    const listed = viewers.filter((viewer) => onHost.has(viewer.viewerId));
    if (changed) await this.options.hosting.refresh();
    const admitted = new Set(admittedViewerIds);
    const viewing = new Set(this.options.hosting.viewingNow(share.shareId));
    const following = new Set(
      this.options.hosting.followingNow?.(share.shareId) ?? [],
    );
    const people: LiveShareOwnerPerson[] = listed.map((viewer) => ({
      viewerId: viewer.viewerId,
      email: viewer.email,
      ...(viewer.profile?.name !== undefined && { name: viewer.profile.name }),
      ...(viewer.profile?.image !== undefined && {
        image: viewer.profile.image,
      }),
      ...(viewer.profile !== undefined && {
        external: viewer.profile.external,
      }),
      ...(viewer.access !== undefined && { access: viewer.access }),
      addedAt: viewer.addedAt,
      invited: !admitted.has(viewer.viewerId),
      viewing: viewing.has(viewer.viewerId),
      following: following.has(viewer.viewerId),
    }));
    const audience: LiveShareAudience | undefined = listedOnWeb.audience;
    this.audienceServedAt = {
      served: audience !== undefined,
      at: this.now(),
    };
    const organizationId =
      listedOnWeb.organizationId !== undefined
        ? listedOnWeb.organizationId
        : audience?.scope === 'organization'
          ? audience.organization.id
          : this.organizationIds.get(share.shareId);
    const state: LiveShareOwnerState = {
      canShare,
      shareId: share.shareId,
      people,
      maxViewers: LIVE_SHARE_MAX_VIEWERS,
      ...(audience !== undefined && { audience }),
      ...(organizationId !== undefined && { organizationId }),
    };
    this.lastRead.set(entryKey(entry), {
      owner: this.options.ownerAccountId(),
      state,
    });
    return state;
  }
}
