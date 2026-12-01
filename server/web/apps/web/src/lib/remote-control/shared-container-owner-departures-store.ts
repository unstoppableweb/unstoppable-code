import {
  isListSharedContainerOwnerDeparturesResponse,
  SHARED_CONTAINER_OWNER_DEPARTURE_NOT_FOUND_ERROR_CODE,
  type SharedContainerOwnerDepartureNotice,
} from '@canopy/protocol/shared-containers';

import { OWNER_DEPARTURE_ACCOUNT_HEADER } from '@/lib/shared-containers/owner-departure-account';

const OWNER_DEPARTURES_PATH = '/account/shared-containers/owner-departures';
const LIST_UNAVAILABLE_RETRY_MS = 5 * 60_000;

export type OwnerDeparturesFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface OwnerDeparturesSnapshot {
  readonly notices: readonly SharedContainerOwnerDepartureNotice[];
  readonly dismissingIds: ReadonlySet<string>;
  readonly refreshing: boolean;
  readonly error:
    | { readonly kind: 'load' }
    | { readonly kind: 'dismiss'; readonly noticeId: string }
    | null;
}

export const EMPTY_OWNER_DEPARTURES: OwnerDeparturesSnapshot = {
  notices: [],
  dismissingIds: new Set<string>(),
  refreshing: false,
  error: null,
};

/**
 * The signed-in account's owner departure notices (CAN-5120), one copy shared
 * by the rail and the lost-chat panel so dismissing in either clears both.
 * Reads are unscoped: a recipient keeps notices from an organization they left.
 */
export class SharedContainerOwnerDeparturesStore {
  private snapshot = EMPTY_OWNER_DEPARTURES;
  private readonly listeners = new Set<() => void>();
  private accountKey: string | null = null;
  private listRetryAt = 0;
  /** Bumped by each read, so only the newest answer lands. */
  private loadEpoch = 0;
  /** Bumped on an account change, so an earlier account's answers cannot land. */
  private sessionEpoch = 0;
  /**
   * A read that left the server before a delete still carries the notice. Ids
   * are never reused, so this filter is safe for the rest of the session.
   */
  private readonly dismissedIds = new Set<string>();

  constructor(private readonly fetchImpl: OwnerDeparturesFetch) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.activate(null);
    };
  };

  getSnapshot = (): OwnerDeparturesSnapshot => this.snapshot;

  getSnapshotForAccount = (
    accountKey: string | null,
  ): OwnerDeparturesSnapshot =>
    accountKey === this.accountKey ? this.snapshot : EMPTY_OWNER_DEPARTURES;

  /** Follows the signed-in account (`null`: none). */
  activate(accountKey: string | null): void {
    if (accountKey !== this.accountKey) {
      this.accountKey = accountKey;
      this.clear();
    }
  }

  refresh = async (accountKey: string | null): Promise<void> => {
    if (
      accountKey === null ||
      accountKey !== this.accountKey ||
      Date.now() < this.listRetryAt
    )
      return;
    this.loadEpoch += 1;
    const epoch = this.loadEpoch;
    this.publish({ ...this.snapshot, refreshing: true });
    let body: unknown;
    try {
      const response = await this.fetchImpl(OWNER_DEPARTURES_PATH, {
        headers: { [OWNER_DEPARTURE_ACCOUNT_HEADER]: accountKey },
      });
      if (epoch !== this.loadEpoch) return;
      if (response.status === 404) {
        this.clear(Date.now() + LIST_UNAVAILABLE_RETRY_MS);
        return;
      }
      if (
        response.status === 401 ||
        response.status === 403 ||
        (response.ok &&
          response.headers.get(OWNER_DEPARTURE_ACCOUNT_HEADER) !== accountKey)
      ) {
        this.clear();
        return;
      }
      if (!response.ok) throw new Error('Notice listing failed');
      body = await response.json();
      if (!isListSharedContainerOwnerDeparturesResponse(body)) {
        throw new Error('Invalid notice listing');
      }
    } catch {
      // Keep what is listed: a failed read says nothing about the notices.
      if (epoch === this.loadEpoch) {
        this.publish({
          ...this.snapshot,
          refreshing: false,
          error: { kind: 'load' },
        });
      }
      return;
    }
    if (
      epoch !== this.loadEpoch ||
      !isListSharedContainerOwnerDeparturesResponse(body)
    ) {
      return;
    }
    const notices = body.notices.filter(
      (notice) => !this.dismissedIds.has(notice.id),
    );
    const { error } = this.snapshot;
    this.publish({
      ...this.snapshot,
      refreshing: false,
      error:
        error?.kind === 'dismiss' &&
        notices.some((notice) => notice.id === error.noticeId)
          ? error
          : null,
      notices,
    });
  };

  retry = async (accountKey: string | null): Promise<void> => {
    if (accountKey === null || accountKey !== this.accountKey) return;
    const error = this.snapshot.error;
    if (error?.kind === 'dismiss')
      await this.dismiss(accountKey, error.noticeId);
    else await this.refresh(accountKey);
  };

  /** The notice stays listed until the server has answered; never rejects. */
  dismiss = async (
    accountKey: string | null,
    noticeId: string,
  ): Promise<void> => {
    if (
      accountKey === null ||
      accountKey !== this.accountKey ||
      this.snapshot.dismissingIds.has(noticeId) ||
      !this.snapshot.notices.some((notice) => notice.id === noticeId)
    )
      return;
    const session = this.sessionEpoch;
    this.publishDismissing(noticeId, true);
    const result = await this.requestDismissal(accountKey, noticeId);
    if (session !== this.sessionEpoch) return;
    if (result === 'account-changed') {
      this.clear();
      return;
    }
    this.publishDismissing(noticeId, false);
    if (result === 'failed') {
      if (this.snapshot.notices.some((notice) => notice.id === noticeId)) {
        this.publish({
          ...this.snapshot,
          error: { kind: 'dismiss', noticeId },
        });
      }
      return;
    }
    this.dismissedIds.add(noticeId);
    this.publish({
      ...this.snapshot,
      error:
        this.snapshot.error?.kind === 'dismiss' &&
        this.snapshot.error.noticeId === noticeId
          ? null
          : this.snapshot.error,
      notices: this.snapshot.notices.filter((notice) => notice.id !== noticeId),
    });
  };

  private clear(listRetryAt = 0): void {
    this.loadEpoch += 1;
    this.sessionEpoch += 1;
    this.listRetryAt = listRetryAt;
    this.dismissedIds.clear();
    this.publish(EMPTY_OWNER_DEPARTURES);
  }

  private async requestDismissal(
    accountKey: string,
    noticeId: string,
  ): Promise<'dismissed' | 'failed' | 'account-changed'> {
    try {
      const response = await this.fetchImpl(
        `${OWNER_DEPARTURES_PATH}/${encodeURIComponent(noticeId)}`,
        {
          method: 'DELETE',
          headers: { [OWNER_DEPARTURE_ACCOUNT_HEADER]: accountKey },
        },
      );
      if (response.status === 401 || response.status === 403)
        return 'account-changed';
      if (response.ok) return 'dismissed';
      // Only the typed answer means "gone": a bare 404 says nothing about
      // this notice.
      if (response.status !== 404) return 'failed';
      const body: unknown = await response.json();
      return typeof body === 'object' &&
        body !== null &&
        'code' in body &&
        body.code === SHARED_CONTAINER_OWNER_DEPARTURE_NOT_FOUND_ERROR_CODE
        ? 'dismissed'
        : 'failed';
    } catch {
      return 'failed';
    }
  }

  private publishDismissing(noticeId: string, dismissing: boolean): void {
    const dismissingIds = new Set(this.snapshot.dismissingIds);
    if (dismissing) dismissingIds.add(noticeId);
    else dismissingIds.delete(noticeId);
    this.publish({ ...this.snapshot, dismissingIds });
  }

  private publish(snapshot: OwnerDeparturesSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}
