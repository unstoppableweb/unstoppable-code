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
} from '@canopy/protocol/live-share';
import type { LiveShareHostShare } from '@canopy/protocol/canopy-core';
import {
  getLiveShareHostShareInDaemon,
  putLiveShareHostShareInDaemon,
  putLiveShareHostViewerInDaemon,
  removeLiveShareHostShareInDaemon,
  removeLiveShareHostViewerInDaemon,
} from '../canopy-runtime/daemon-live-share-route';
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
 */

export interface LiveShareOwnerServiceOptions {
  readonly web: LiveShareWebCore;
  /** The subset of hosting the owner's dialog drives. */
  readonly hosting: Pick<
    LiveShareHosting,
    'refresh' | 'endGrant' | 'viewingNow'
  >;
  /** This computer's grant list; core-daemon's by default. */
  readonly hostList?: LiveShareHostList;
  /** The signed-in account's id; null or undefined while signed out. */
  readonly ownerAccountId: () => string | null | undefined;
  readonly flagEnabled: () => boolean;
  /** This computer's relay device ID, the share's host. */
  readonly hostDeviceId: () => Promise<string>;
  readonly log?: (message: string, details?: unknown) => void;
}

/** This computer's own grant list (`core.liveShareHost.*`). */
export interface LiveShareHostList {
  get(
    projectId: string,
    entryId: string,
  ): Promise<{ share: LiveShareHostShare | null; admittedViewerIds: string[] }>;
  putShare(share: {
    shareId: string;
    kind: LiveShareEntryRef['kind'];
    projectId: string;
    entryId: string;
    title: string;
    ownerAccountId: string;
  }): Promise<unknown>;
  removeShare(shareId: string): Promise<unknown>;
  /** `label` names the viewer's messages: the email the owner entered. */
  putViewer(shareId: string, viewerId: string, label: string): Promise<unknown>;
  removeViewer(shareId: string, viewerId: string): Promise<unknown>;
}

const DAEMON_HOST_LIST: LiveShareHostList = {
  get: getLiveShareHostShareInDaemon,
  putShare: putLiveShareHostShareInDaemon,
  removeShare: removeLiveShareHostShareInDaemon,
  putViewer: putLiveShareHostViewerInDaemon,
  removeViewer: removeLiveShareHostViewerInDaemon,
};

function entryKey(entry: LiveShareEntryRef): string {
  return `${entry.projectId}\0${entry.entryId}`;
}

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

  constructor(private readonly options: LiveShareOwnerServiceOptions) {
    this.host = options.hostList ?? DAEMON_HOST_LIST;
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  state(entry: LiveShareEntryRef): Promise<LiveShareOwnerResult> {
    return this.serial(() => this.stateNow(entry));
  }

  /** The last read with fresh presence; a full read only when none exists. */
  viewing(entry: LiveShareEntryRef): Promise<LiveShareOwnerResult> {
    const last = this.lastRead.get(entryKey(entry));
    if (!last || last.owner !== this.options.ownerAccountId())
      return this.state(entry);
    const viewing = new Set(
      last.state.shareId === null
        ? []
        : this.options.hosting.viewingNow(last.state.shareId),
    );
    return Promise.resolve({
      ok: true,
      state: {
        ...last.state,
        canShare: this.options.flagEnabled(),
        people: last.state.people.map((person) => ({
          ...person,
          viewing: viewing.has(person.viewerId),
        })),
      },
    });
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
    const people: LiveShareOwnerPerson[] = listed.map((viewer) => ({
      viewerId: viewer.viewerId,
      email: viewer.email,
      addedAt: viewer.addedAt,
      invited: !admitted.has(viewer.viewerId),
      viewing: viewing.has(viewer.viewerId),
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
