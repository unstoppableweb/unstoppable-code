import type {
  LiveShareOwnerPerson,
  LiveSharePresenceNoticePerson,
  LiveShareViewerEvent,
} from '@canopy/protocol/live-share';

/*
 * Tells the owner who joins and leaves their shared entries (CAN-10740), so
 * "Sergii joined" shows wherever the owner is in the app, not only on the
 * entry's Share control. A person is here while a session of theirs is open
 * on this computer (the same presence the Share dialog shows). Leaving waits
 * a few seconds first: a viewer that drops and reconnects (a relay blip, a
 * reload) neither left nor joined. A background presence connection opens
 * no session, so it never counts.
 */

/** A departure is announced only after the person stays gone this long. */
export const LIVE_SHARE_LEAVE_SETTLE_MS = 8_000;
/** How long a notice waits for the people read that names who joined. */
const NAMES_WAIT_MS = 3_000;
/** A people read that timed out or failed is tried once more after this. */
const NAMES_RETRY_MS = 5_000;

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
  /** This account's hosted shares, as the host list says. */
  readonly shares: () => readonly LiveSharePresenceShare[];
  /** The grants with a session open now, per share. */
  readonly viewingNow: (shareId: string) => readonly string[];
  /** The share's people, by grant (`viewerId`), with their names. */
  readonly people: (
    share: LiveSharePresenceShare,
  ) => Promise<readonly LiveShareOwnerPerson[]>;
  readonly emit: (notice: PresenceNotice) => void;
  readonly settleMs?: number;
  readonly log?: (message: string, details?: unknown) => void;
}

interface ShareState {
  /** Announced as here, by grant, with who they were then. */
  readonly here: Map<string, LiveSharePresenceNoticePerson | null>;
  /** Gone but not announced yet, by grant. */
  readonly leaving: Map<string, ReturnType<typeof setTimeout>>;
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
  private stopped = false;

  constructor(private readonly options: LiveSharePresenceNoticesOptions) {}

  /** Who is here may have changed: compare, and announce what did. */
  changed(): void {
    if (this.stopped) return;
    const shares = this.options.shares();
    const listed = new Set(shares.map((share) => share.shareId));
    // A share no longer hosted here says nothing more.
    for (const [shareId, state] of this.states)
      if (!listed.has(shareId)) {
        for (const timer of state.leaving.values()) clearTimeout(timer);
        this.states.delete(shareId);
      }
    for (const share of shares) this.compare(share);
  }

  stop(): void {
    this.stopped = true;
    for (const state of this.states.values())
      for (const timer of state.leaving.values()) clearTimeout(timer);
    this.states.clear();
  }

  private compare(share: LiveSharePresenceShare): void {
    const state = this.states.get(share.shareId) ?? {
      here: new Map<string, LiveSharePresenceNoticePerson | null>(),
      leaving: new Map<string, ReturnType<typeof setTimeout>>(),
    };
    this.states.set(share.shareId, state);
    const now = new Set(this.options.viewingNow(share.shareId));
    const joined: string[] = [];
    for (const grantId of now) {
      const leaving = state.leaving.get(grantId);
      if (leaving !== undefined) {
        // Back within the settle time: they never left.
        clearTimeout(leaving);
        state.leaving.delete(grantId);
        continue;
      }
      if (!state.here.has(grantId)) {
        state.here.set(grantId, null);
        joined.push(grantId);
      }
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

  /** The share's people, or null when the read timed out or failed. */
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

  /**
   * Names who joined from the share's people, then says so. A read that
   * timed out or failed is tried once more; until then they stay here,
   * unannounced, so nobody is forgotten for a slow read.
   */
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
      // Someone the owner's list doesn't name (removed meanwhile) isn't
      // announced, and isn't announced leaving either.
      if (!person || !state.here.has(grantId)) {
        state.here.delete(grantId);
        continue;
      }
      // Already gone again before they were named: neither is said (an
      // unnamed entry's leave announces nothing).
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
