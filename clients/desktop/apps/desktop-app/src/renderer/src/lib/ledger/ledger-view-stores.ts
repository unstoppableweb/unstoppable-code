import type { LedgerClient, LedgerFeedClient } from '@canopy/app-core';
import {
  createLedgerFeedStore,
  createLedgerViewStore,
  ledgerViewHoldsDraft,
  type LedgerFeedStore,
  type LedgerViewStore,
} from '@canopy/app-state';
import {
  createLedgerFeedWorkStore,
  type LedgerFeedWorkStore,
} from '@canopy/app-state/ledger-feed';
import {
  ledgerViewScopeKey,
  type LedgerViewScope,
} from '@canopy/protocol/ledger-view';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  canopyCloudAccountIdentity,
  isConclusiveAccountRead,
} from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import {
  createIpcLedgerClient,
  createIpcLedgerFeedClient,
} from '@/client/ipc-ledger-client';

export const desktopLedgerClient: LedgerClient = createIpcLedgerClient();
export const desktopLedgerFeedClient: LedgerFeedClient =
  createIpcLedgerFeedClient();

const RETAINED_LEDGER_VIEWS = 8;
const LEDGER_VIEW_PAGE_SIZE = 20;
const retainedViews = new Map<string, LedgerViewStore>();
const retainedPanelWork = new Map<string, LedgerFeedWorkStore>();
let feedStore: LedgerFeedStore | undefined;
let feedWorkStore: LedgerFeedWorkStore | undefined;

let viewsAccount: string | null | undefined;
let accountReads = 0;
let watchingAccount = false;

async function checkAccount(): Promise<void> {
  const read = ++accountReads;
  try {
    const account = await window.api.loadCanopyCloudAccount();
    if (read !== accountReads || !isConclusiveAccountRead(account)) return;
    const identity = canopyCloudAccountIdentity(account);
    if (viewsAccount !== undefined && identity !== viewsAccount) {
      retainedViews.forEach((store) => store.getState().reset());
      retainedPanelWork.forEach((store) => store.getState().reset());
      feedStore?.getState().reset();
      feedWorkStore?.getState().reset();
    }
    viewsAccount = identity;
  } catch {}
}

function watchAccount(): void {
  if (watchingAccount) return;
  watchingAccount = true;
  window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, () => {
    void checkAccount();
  });
  void checkAccount();
}

export function ledgerViewStoreFor(
  projectId: string,
  worktreeId: string,
): LedgerViewStore {
  return ledgerViewStoreForScope({ projectId, worktreeId });
}

export function ledgerViewStoreForScope(
  scope: LedgerViewScope,
): LedgerViewStore {
  watchAccount();
  const key = ledgerViewScopeKey(scope);
  const existing = retainedViews.get(key);
  if (existing !== undefined) {
    retainedViews.delete(key);
    retainedViews.set(key, existing);
    return existing;
  }
  const store = createLedgerViewStore(desktopLedgerClient, scope, {
    pageSize: LEDGER_VIEW_PAGE_SIZE,
  });
  retainedViews.set(key, store);
  while (retainedViews.size > RETAINED_LEDGER_VIEWS) {
    const oldest = Array.from(retainedViews.keys()).find(
      (candidate) =>
        candidate !== key && !holdsDraft(retainedViews.get(candidate)),
    );
    if (oldest === undefined) break;
    retainedViews.delete(oldest);
  }
  return store;
}

function holdsDraft(view: LedgerViewStore | undefined): boolean {
  return view !== undefined && ledgerViewHoldsDraft(view.getState());
}

export function ledgerViewScopeHasDraft(scope: LedgerViewScope): boolean {
  return holdsDraft(retainedViews.get(ledgerViewScopeKey(scope)));
}

export function ledgerFeedStore(): LedgerFeedStore {
  watchAccount();
  feedStore ??= createLedgerFeedStore(desktopLedgerFeedClient);
  return feedStore;
}

export function ledgerPanelWorkStoreFor(
  projectId: string,
  worktreeId: string,
): LedgerFeedWorkStore {
  watchAccount();
  const key = `${projectId}/${worktreeId}`;
  const existing = retainedPanelWork.get(key);
  if (existing !== undefined) {
    retainedPanelWork.delete(key);
    retainedPanelWork.set(key, existing);
    return existing;
  }
  const store = createLedgerFeedWorkStore(
    desktopLedgerFeedClient,
    desktopLedgerClient,
    { scope: { projectId, worktreeId }, sort: 'status' },
  );
  retainedPanelWork.set(key, store);
  while (retainedPanelWork.size > RETAINED_LEDGER_VIEWS) {
    const oldest = retainedPanelWork.keys().next().value;
    if (oldest === undefined) break;
    retainedPanelWork.delete(oldest);
  }
  return store;
}

export function ledgerFeedWorkStore(): LedgerFeedWorkStore {
  watchAccount();
  feedWorkStore ??= createLedgerFeedWorkStore(
    desktopLedgerFeedClient,
    desktopLedgerClient,
  );
  return feedWorkStore;
}
