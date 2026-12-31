import type {
  LiveShareOwnerPerson,
  LiveSharePresenceNoticePerson,
  LiveShareViewerEvent,
} from '@canopy/protocol/live-share';

export const LIVE_SHARE_LEAVE_SETTLE_MS = 8_000;
const NAMES_WAIT_MS = 3_000;
const NAMES_RETRY_MS = 5_000;
const LIVE_SHARE_PRESENCE_RESTORE_MS = 60_000;
const SUSPENDED_KEEP_MS = 10 * 60_000;

export interface LiveSharePresenceShare {
  readonly shareId: string;
  readonly kind: 'worktree' | 'coworkEntry';
  readonly projectId: string;
  readonly entryId: string;
  readonly title: string;
}

type PresenceNotice = Extract<
  LiveShareViewerEvent,
  { type: 'ownerPresenceNotice' }
>;

export interface LiveSharePresenceNoticesOptions {
  readonly shares: () => readonly LiveSharePresenceShare[];
  readonly viewingNow: (shareId: string) => readonly string[];
  readonly people: (
    share: LiveSharePresenceShare,
  ) => Promise<readonly LiveShareOwnerPerson[]>;
  readonly emit: (notice: PresenceNotice) => void;
  readonly settleMs?: number;
  readonly now?: () => number;
  readonly log?: (message: string, details?: unknown) => void;
}

interface ShareState {
  readonly here: Map<string, LiveSharePresenceNoticePerson | null>;
  readonly leaving: Map<string, ReturnType<typeof setTimeout>>;
  readonly restoring: Map<string, LiveSharePresenceNoticePerson | null>;
  readonly restoreUntil: number;
}

interface Suspended {
  readonly here: ReadonlyMap<string, LiveSharePresenceNoticePerson | null>;
  readonly at: number;
}

export function sendPresenceNoticeToOneWindow<W>(
  main: W | null,
  focused: W | null,
  send: (window: W | null) => boolean,
): void {
  if (send(main)) return;
  if (focused !== null && focused !== main) send(focused);
}

function noticePerson(
  person: LiveShareOwnerPerson,
): LiveSharePresenceNoticePerson {
  return {
    viewerId: person.viewerId,
    email: person.email,
    ...(person.name !== undefined && { name: person.name }),
  };
}

export class LiveSharePresenceNotices {
  private readonly states = new Map<string, ShareState>();
  private readonly suspended = new Map<string, Suspended>();
  private stopped = false;

  constructor(private readonly options: LiveSharePresenceNoticesOptions) {}

  changed(): void {
    if (this.stopped) return;
    const shares = this.options.shares();
    const listed = new Set(shares.map((share) => share.shareId));
    const now = this.now();
    for (const [shareId, suspended] of this.suspended)
      if (now - suspended.at >= SUSPENDED_KEEP_MS)
        this.suspended.delete(shareId);
    for (const [shareId, state] of this.states)
      if (!listed.has(shareId)) {
        for (const timer of state.leaving.values()) clearTimeout(timer);
        this.states.delete(shareId);
        this.suspended.set(shareId, { here: new Map(state.here), at: now });
      }
    for (const share of shares) this.compare(share);
  }

  stop(): void {
    this.stopped = true;
    for (const state of this.states.values())
      for (const timer of state.leaving.values()) clearTimeout(timer);
    this.states.clear();
    this.suspended.clear();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private stateOf(share: LiveSharePresenceShare): ShareState {
    const existing = this.states.get(share.shareId);
    if (existing) return existing;
    const suspended = this.suspended.get(share.shareId);
    this.suspended.delete(share.shareId);
    const state: ShareState = {
      here: new Map<string, LiveSharePresenceNoticePerson | null>(),
      leaving: new Map<string, ReturnType<typeof setTimeout>>(),
      restoring: new Map(suspended?.here ?? []),
      restoreUntil: this.now() + LIVE_SHARE_PRESENCE_RESTORE_MS,
    };
    this.states.set(share.shareId, state);
    return state;
  }

  private compare(share: LiveSharePresenceShare): void {
    const state = this.stateOf(share);
    if (state.restoring.size > 0 && this.now() >= state.restoreUntil)
      state.restoring.clear();
    const now = new Set(this.options.viewingNow(share.shareId));
    const joined: string[] = [];
    for (const grantId of now) {
      const leaving = state.leaving.get(grantId);
      if (leaving !== undefined) {
        clearTimeout(leaving);
        state.leaving.delete(grantId);
        continue;
      }
      if (state.here.has(grantId)) continue;
      const restored = state.restoring.get(grantId);
      if (restored !== undefined) {
        state.restoring.delete(grantId);
        state.here.set(grantId, restored);
        continue;
      }
      state.here.set(grantId, null);
      joined.push(grantId);
    }
    for (const grantId of state.here.keys()) {
      if (now.has(grantId) || state.leaving.has(grantId)) continue;
      const timer = setTimeout(() => {
        state.leaving.delete(grantId);
        if (this.states.get(share.shareId) !== state) return;
        const person = state.here.get(grantId);
        state.here.delete(grantId);
        if (person) this.emit(share, [], [person]);
      }, this.options.settleMs ?? LIVE_SHARE_LEAVE_SETTLE_MS);
      timer.unref?.();
      state.leaving.set(grantId, timer);
    }
    if (joined.length > 0) void this.announceJoined(share, state, joined);
  }

  private async readPeople(
    share: LiveSharePresenceShare,
  ): Promise<readonly LiveShareOwnerPerson[] | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.options.people(share),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), NAMES_WAIT_MS);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      this.options.log?.('Live share people unavailable for a notice', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async announceJoined(
    share: LiveSharePresenceShare,
    state: ShareState,
    grantIds: readonly string[],
    retried = false,
  ): Promise<void> {
    const people = await this.readPeople(share);
    if (this.stopped || this.states.get(share.shareId) !== state) return;
    if (people === null) {
      if (retried) return;
      const timer = setTimeout(
        () => void this.announceJoined(share, state, grantIds, true),
        NAMES_RETRY_MS,
      );
      timer.unref?.();
      return;
    }
    const byGrant = new Map(people.map((person) => [person.viewerId, person]));
    const joined: LiveSharePresenceNoticePerson[] = [];
    for (const grantId of grantIds) {
      const person = byGrant.get(grantId);
      if (!state.here.has(grantId)) continue;
      if (!person) continue;
      if (state.leaving.has(grantId)) continue;
      const named = noticePerson(person);
      state.here.set(grantId, named);
      joined.push(named);
    }
    if (joined.length > 0) this.emit(share, joined, []);
  }

  private emit(
    share: LiveSharePresenceShare,
    joined: readonly LiveSharePresenceNoticePerson[],
    left: readonly LiveSharePresenceNoticePerson[],
  ): void {
    this.options.emit({
      type: 'ownerPresenceNotice',
      projectId: share.projectId,
      entryId: share.entryId,
      joined,
      left,
    });
  }
}
