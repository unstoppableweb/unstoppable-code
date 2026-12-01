// ---------------------------------------------------------------------------
// Client state for per-space notification choices (CAN-3615).
//
// The server owns the preference. This store only mirrors what the server has
// acknowledged: a choice is never shown as selected before its save returns,
// there is no offline write queue, and an outcome the network left ambiguous
// is settled by reading the space again rather than by assuming it failed.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import {
  spaceNotificationLevelSchema,
  type SetSpaceNotificationPreference,
  type SpaceNotificationSnapshot,
} from '@canopy/protocol/space-notifications';
import {
  SPACE_NOTIFICATION_MENU_COPY,
  type SpaceNotificationMenuChoice,
  type SpaceNotificationMenuState,
} from '@canopy/ui-shared';

const SPACES_PATH = '/api/v1/notification-spaces';

const {
  writesClosed: WRITES_CLOSED_REASON,
  changedElsewhere: CHANGED_ELSEWHERE,
  deliveryInProgress: DELIVERY_IN_PROGRESS,
  saveFailed: SAVE_FAILED,
  unconfirmed: UNCONFIRMED,
  loadFailed: LOAD_FAILED,
} = SPACE_NOTIFICATION_MENU_COPY;

/** The fields of the server snapshot this client relies on. */
const snapshotSchema: z.ZodType<
  Pick<
    SpaceNotificationSnapshot,
    'spaceId' | 'revision' | 'override' | 'writesEnabled'
  >
> = z.object({
  spaceId: z.string().min(1),
  revision: z.number().int().nonnegative(),
  override: spaceNotificationLevelSchema.nullable(),
  writesEnabled: z.boolean(),
});
type Snapshot = z.infer<typeof snapshotSchema>;

const errorBodySchema = z.object({ policy: snapshotSchema.optional() });

interface Entry {
  /** Absent until the space has been registered or read once. */
  readonly snapshot?: Snapshot;
  readonly status: SpaceNotificationMenuState['status'];
  readonly pendingChoice?: SpaceNotificationMenuChoice;
  readonly failure?: string;
  /** The server does not know this space: explain why saving is disabled. */
  readonly unavailable?: boolean;
}

export type SpaceNotificationFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function sameSnapshot(
  a: Snapshot | undefined,
  b: Snapshot | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.spaceId === b.spaceId &&
    a.revision === b.revision &&
    a.override === b.override &&
    a.writesEnabled === b.writesEnabled
  );
}

function sameEntry(a: Entry, b: Entry): boolean {
  // Keyed by every `Entry` field, so a new field cannot be left out silently.
  const same: Record<keyof Entry, boolean> = {
    snapshot: sameSnapshot(a.snapshot, b.snapshot),
    status: a.status === b.status,
    pendingChoice: a.pendingChoice === b.pendingChoice,
    failure: a.failure === b.failure,
    unavailable: a.unavailable === b.unavailable,
  };
  return Object.values(same).every(Boolean);
}

/**
 * One instance per signed-in account. Entries are keyed by the server
 * notification space id the paired desktop projects onto each row.
 */
export class SpaceNotificationSettingsStore {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private readonly operations = new Map<string, symbol>();
  /** The operation of each space's read still on its way. */
  private readonly reads = new Map<string, symbol>();
  private generation = 0;
  private version = 0;

  constructor(private readonly fetchImpl: SpaceNotificationFetch) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  };

  /** Changes whenever any entry does; the `useSyncExternalStore` snapshot. */
  readonly getVersion = (): number => this.version;

  /**
   * Forget everything and reject whatever is still in flight. Called on
   * sign-out and account switch so one account's choice, or a save it
   * started, can never land in another's menu.
   */
  reset(): void {
    this.generation += 1;
    this.operations.clear();
    if (this.entries.size === 0) return;
    this.entries.clear();
    this.emit();
  }

  /** Unsupported spaces remain visibly disabled, with no invented selection. */
  stateFor(spaceId: string): SpaceNotificationMenuState | undefined {
    const entry = this.entries.get(spaceId);
    if (!entry?.snapshot) {
      return {
        status: entry?.unavailable
          ? 'ready'
          : entry?.status === 'failed'
            ? 'failed'
            : 'loading',
        selectionKnown: false,
        override: null,
        failure: entry?.failure,
        // Nothing is known yet, so nothing can be chosen.
        disabledReason: entry?.unavailable
          ? WRITES_CLOSED_REASON
          : entry?.status === 'failed'
            ? LOAD_FAILED
            : undefined,
      };
    }
    return {
      status: entry.status,
      override: entry.snapshot.override,
      pendingChoice: entry.pendingChoice,
      failure: entry.failure,
      disabledReason: entry.snapshot.writesEnabled
        ? undefined
        : WRITES_CLOSED_REASON,
    };
  }

  /** Read the space's saved choice. */
  async refresh(spaceId: string): Promise<void> {
    const current = this.entries.get(spaceId);
    if (current?.status === 'saving' || current?.status === 'loading') return;
    // A read already on its way answers this request too, unless a save or a
    // reset has superseded it since.
    const pending = this.reads.get(spaceId);
    if (pending !== undefined && this.operations.get(spaceId) === pending)
      return;
    const generation = this.generation;
    const operation = Symbol();
    this.operations.set(spaceId, operation);
    this.reads.set(spaceId, operation);
    try {
      await this.read(spaceId, current, generation, operation);
    } finally {
      if (this.reads.get(spaceId) === operation) this.reads.delete(spaceId);
    }
  }

  private async read(
    spaceId: string,
    current: Entry | undefined,
    generation: number,
    operation: symbol,
  ): Promise<void> {
    const known = current?.snapshot;
    // A known choice stays on screen, unchanged, while it is re-read.
    if (!known) this.put(spaceId, { status: 'loading' });
    let response: Response;
    try {
      response = await this.fetchImpl(this.spacePath(spaceId));
    } catch {
      if (!this.isCurrentOperation(spaceId, generation, operation)) return;
      this.put(spaceId, this.readFailure(known));
      return;
    }
    const body = await readJson(response);
    if (!this.isCurrentOperation(spaceId, generation, operation)) return;
    if (response.status === 404) {
      this.put(spaceId, { status: 'ready', unavailable: true });
      return;
    }
    const parsed = response.ok ? snapshotSchema.safeParse(body) : undefined;
    if (!parsed?.success || parsed.data.spaceId !== spaceId) {
      this.put(spaceId, this.readFailure(known));
      return;
    }
    // A failure message describes a save against the revision it was shown
    // with; a fresh read at a newer revision replaces it.
    const stale =
      known !== undefined && parsed.data.revision === known.revision;
    this.put(spaceId, {
      snapshot: this.newest(known, parsed.data),
      status: stale && current?.status === 'failed' ? 'failed' : 'ready',
      failure: stale ? current?.failure : undefined,
    });
  }

  /** Save a choice; `null` removes the override. */
  async set(
    spaceId: string,
    requested: SpaceNotificationMenuChoice,
  ): Promise<void> {
    // All activity is stored as no override; send and compare it that way.
    const choice = requested === 'all' ? null : requested;
    const current = this.entries.get(spaceId);
    const known = current?.snapshot;
    // One save at a time per space, and never against an unknown revision.
    if (!known || current.status === 'saving' || current.status === 'loading')
      return;
    if (!known.writesEnabled || known.override === choice) return;
    const generation = this.generation;
    const operation = Symbol();
    this.operations.set(spaceId, operation);
    this.put(spaceId, {
      snapshot: known,
      status: 'saving',
      pendingChoice: choice,
    });
    const payload: SetSpaceNotificationPreference = {
      expectedRevision: known.revision,
      override: choice,
    };
    let response: Response;
    try {
      response = await this.fetchImpl(this.spacePath(known.spaceId), {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch {
      await this.reconcile(spaceId, known, choice, generation, operation);
      return;
    }
    const body = await readJson(response);
    if (!this.isCurrentOperation(spaceId, generation, operation)) return;
    if (response.ok) {
      const parsed = snapshotSchema.safeParse(body);
      if (
        !parsed.success ||
        parsed.data.spaceId !== known.spaceId ||
        parsed.data.revision <= known.revision ||
        parsed.data.override !== choice
      ) {
        await this.reconcile(spaceId, known, choice, generation, operation);
        return;
      }
      this.put(spaceId, { snapshot: parsed.data, status: 'ready' });
      return;
    }
    if (response.status === 404) {
      this.put(spaceId, { status: 'ready', unavailable: true });
      return;
    }
    const rejected = errorBodySchema.safeParse(body);
    const authoritative = rejected.success ? rejected.data.policy : undefined;
    if (
      authoritative &&
      authoritative.spaceId === known.spaceId &&
      authoritative.revision >= known.revision &&
      (response.status === 409 ||
        response.status === 423 ||
        response.status === 503)
    ) {
      this.put(spaceId, {
        snapshot: authoritative,
        status: 'failed',
        failure:
          response.status === 409
            ? CHANGED_ELSEWHERE
            : response.status === 423
              ? DELIVERY_IN_PROGRESS
              : WRITES_CLOSED_REASON,
      });
      return;
    }
    // A 5xx or an unreadable body does not say whether the write committed.
    if (response.status >= 500) {
      await this.reconcile(spaceId, known, choice, generation, operation);
      return;
    }
    this.put(spaceId, {
      snapshot: known,
      status: 'failed',
      failure: SAVE_FAILED,
    });
  }

  /**
   * Settle a save whose outcome never arrived. The write committed only if
   * the space moved past the revision it was sent against AND now holds the
   * requested choice; anything else is reported as not saved, with whatever
   * the server holds shown as selected.
   */
  private async reconcile(
    spaceId: string,
    sentAgainst: Snapshot,
    choice: SpaceNotificationMenuChoice,
    generation: number,
    operation: symbol,
  ): Promise<void> {
    if (!this.isCurrentOperation(spaceId, generation, operation)) return;
    let latest: Snapshot | undefined;
    try {
      const response = await this.fetchImpl(
        this.spacePath(sentAgainst.spaceId),
      );
      const parsed = response.ok
        ? snapshotSchema.safeParse(await readJson(response))
        : undefined;
      latest =
        parsed?.success &&
        parsed.data.spaceId === sentAgainst.spaceId &&
        parsed.data.revision >= sentAgainst.revision
          ? parsed.data
          : undefined;
    } catch {
      latest = undefined;
    }
    if (!this.isCurrentOperation(spaceId, generation, operation)) return;
    if (!latest) {
      this.put(spaceId, {
        snapshot: sentAgainst,
        status: 'failed',
        failure: UNCONFIRMED,
      });
      return;
    }
    const committed =
      latest.revision > sentAgainst.revision && latest.override === choice;
    this.put(
      spaceId,
      committed
        ? { snapshot: latest, status: 'ready' }
        : {
            snapshot: latest,
            status: 'failed',
            failure:
              latest.revision > sentAgainst.revision
                ? CHANGED_ELSEWHERE
                : SAVE_FAILED,
          },
    );
  }

  private readFailure(known: Snapshot | undefined): Entry {
    // A failed re-read keeps the last acknowledged choice and stays usable;
    // only a first read with nothing to show reports the failure.
    return known
      ? { snapshot: known, status: 'ready' }
      : { status: 'failed', failure: LOAD_FAILED };
  }

  private isCurrentOperation(
    spaceId: string,
    generation: number,
    operation: symbol,
  ): boolean {
    return (
      generation === this.generation &&
      this.operations.get(spaceId) === operation
    );
  }

  /** A late response never rolls a space back to an older revision. */
  private newest(known: Snapshot | undefined, incoming: Snapshot): Snapshot {
    return known && known.revision > incoming.revision ? known : incoming;
  }

  private spacePath(spaceId: string): string {
    return `${SPACES_PATH}/${encodeURIComponent(spaceId)}`;
  }

  /**
   * Store an entry, notifying only when it differs from the current one. Every
   * notification rebuilds the host's menu handlers, so a re-read that finds
   * nothing new must stay silent.
   */
  private put(spaceId: string, entry: Entry): void {
    const current = this.entries.get(spaceId);
    this.entries.set(spaceId, entry);
    if (current && sameEntry(current, entry)) return;
    this.emit();
  }

  private emit(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}
