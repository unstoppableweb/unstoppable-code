import { create } from 'zustand';
import type { ModelLibraryAccess } from '@canopy/protocol/models';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { cloudAccountIdentityKey } from '@canopy/desktop-shared/lib/guest-account';
import type {
  AiCreditsScopeRequest,
  CanopyCloudEntitlementsState,
} from '@canopy/desktop-shared/types';
import { aiCreditsScopeKey, readNavigationScopeKey } from './aiCreditsScope';

export type LockedModelLibraryAccess = Exclude<ModelLibraryAccess, 'unlocked'>;

interface ModelLibraryAccessState {
  readonly accountKey: string | null | undefined;
  readonly access: ModelLibraryAccess | undefined;
  readonly workAccess?: Readonly<Record<string, ModelLibraryAccessRead>>;
}

export const useModelLibraryAccessStore = create<ModelLibraryAccessState>(
  () => ({ accountKey: undefined, access: undefined }),
);

export interface ModelLibraryAccessRead {
  readonly accountKey: string | null;
  readonly access: ModelLibraryAccess | undefined;
  readonly authoritative: boolean;
  readonly ownerKey?: string;
}

export function resolveModelLibraryLock(
  isGuest: boolean,
  access: ModelLibraryAccess | undefined,
): LockedModelLibraryAccess | undefined {
  if (isGuest) {
    return access === 'needs_sign_in_then_purchase' ? access : 'needs_sign_in';
  }
  return access === 'needs_purchase' ? access : undefined;
}

let inFlight: Promise<ModelLibraryAccessRead | null> | null = null;
let readEpoch = 0;

interface WorkRead {
  readonly result: Promise<ModelLibraryAccessRead | null>;
  readonly failed: () => boolean;
}

const workReads = new Map<string, WorkRead>();

const WORK_CHANGE_MERGE_MS = 100;

interface PendingWorkChange {
  olderRead: WorkRead | undefined;
}

const pendingWorkChanges = new Map<string, PendingWorkChange>();

function isFailedWorkAnswer(
  result: CanopyCloudEntitlementsState,
  currentAccountKey: string | null | undefined,
): boolean {
  const accountKey = result.modelLibraryAccountKey;
  const reported = result.workModelLibrary;
  if (
    accountKey === undefined ||
    result.modelLibraryOwnerKey === undefined ||
    !reported
  )
    return true;
  if (accountKey === null) return currentAccountKey !== null;
  if (currentAccountKey !== undefined && currentAccountKey !== accountKey)
    return false;
  if (reported.status === 'reported' || reported.status === 'not-reported')
    return false;
  return !(result.resolved && result.modelLibrary?.status === 'not-reported');
}

function joinWorkRead(scope?: AiCreditsScopeRequest): WorkRead {
  const navigationKey = readNavigationScopeKey();
  const key = aiCreditsScopeKey(scope, navigationKey);
  const existing = workReads.get(key);
  if (existing) return existing;
  const epoch = readEpoch;
  let failed = false;
  const result = (async (): Promise<ModelLibraryAccessRead | null> => {
    const load = window.api?.loadCanopyCloudEntitlements;
    if (!load) return null;
    try {
      const state = await load(scope ?? { kind: 'navigation' });
      if (epoch !== readEpoch || navigationKey !== readNavigationScopeKey())
        return null;
      const current = useModelLibraryAccessStore.getState();
      failed = isFailedWorkAnswer(state, current.accountKey);
      if (
        state.modelLibraryAccountKey === undefined ||
        state.modelLibraryOwnerKey === undefined ||
        !state.workModelLibrary
      )
        return null;
      const reported = state.workModelLibrary;
      const read: ModelLibraryAccessRead = {
        accountKey: state.modelLibraryAccountKey,
        ownerKey: state.modelLibraryOwnerKey,
        access:
          reported.status === 'reported' || reported.status === 'retained'
            ? reported.access
            : undefined,
        authoritative: reported.status === 'reported',
      };
      if (
        current.accountKey !== undefined &&
        current.accountKey !== read.accountKey
      )
        return null;
      const entries = { ...current.workAccess, [key]: read };
      const keys = Object.keys(entries);
      if (keys.length > 100 && keys[0]) delete entries[keys[0]];
      useModelLibraryAccessStore.setState({ workAccess: entries });
      return read;
    } catch {
      failed = true;
      return null;
    }
  })().finally((): void => {
    if (workReads.get(key) === started) workReads.delete(key);
  });
  const started: WorkRead = { result, failed: () => failed };
  workReads.set(key, started);
  return started;
}

export function refreshWorkModelLibraryAccess(
  scope?: AiCreditsScopeRequest,
): Promise<ModelLibraryAccessRead | null> {
  return joinWorkRead(scope).result;
}

export function refreshChangedWorkModelLibraryAccess(
  scope?: AiCreditsScopeRequest,
): void {
  const key = aiCreditsScopeKey(scope, readNavigationScopeKey());
  const olderRead = workReads.get(key);
  const pending = pendingWorkChanges.get(key);
  if (pending) {
    pending.olderRead = olderRead;
    return;
  }
  const change: PendingWorkChange = { olderRead };
  pendingWorkChanges.set(key, change);
  setTimeout((): void => {
    if (pendingWorkChanges.get(key) !== change) return;
    pendingWorkChanges.delete(key);
    const epoch = readEpoch;
    const isCurrent = (): boolean =>
      epoch === readEpoch &&
      key === aiCreditsScopeKey(scope, readNavigationScopeKey());
    const refresh = (): void => {
      if (!isCurrent()) return;
      const read = joinWorkRead(scope);
      void read.result.then((): void => {
        if (read.failed() && isCurrent() && !pendingWorkChanges.has(key))
          joinWorkRead(scope);
      });
    };
    if (change.olderRead && workReads.get(key) === change.olderRead) {
      void change.olderRead.result.then(refresh);
      return;
    }
    refresh();
  }, WORK_CHANGE_MERGE_MS);
}

async function readOnce(): Promise<ModelLibraryAccessRead | null> {
  const epoch = readEpoch;
  const load = window.api?.loadCanopyCloudEntitlements;
  if (typeof load !== 'function') return null;
  let state: Awaited<ReturnType<typeof load>>;
  try {
    state = await load();
  } catch {
    return null;
  }
  if (
    state.modelLibrary === undefined ||
    state.modelLibraryAccountKey === undefined
  ) {
    return null;
  }
  if (epoch !== readEpoch) return null;
  const accountKey = state.modelLibraryAccountKey;
  const previous = useModelLibraryAccessStore.getState();
  const sameAccount = previous.accountKey === accountKey;
  const reported = state.modelLibrary;
  const access =
    reported.status === 'reported' || reported.status === 'retained'
      ? reported.access
      : reported.status === 'not-reported'
        ? undefined
        : sameAccount
          ? previous.access
          : undefined;
  if (!sameAccount || previous.access !== access) {
    useModelLibraryAccessStore.setState({ accountKey, access });
  }
  return { accountKey, access, authoritative: reported.status === 'reported' };
}

export function refreshModelLibraryAccess(): Promise<ModelLibraryAccessRead | null> {
  if (inFlight !== null) return inFlight;
  const started = readOnce().finally((): void => {
    if (inFlight === started) inFlight = null;
  });
  inFlight = started;
  return started;
}

async function reconcileAccount(): Promise<void> {
  const loadAccount = window.api?.loadCanopyCloudAccount;
  if (typeof loadAccount === 'function') {
    let accountKey: string | null = null;
    try {
      accountKey = cloudAccountIdentityKey(await loadAccount());
    } catch {
      accountKey = null;
    }
    const previous = useModelLibraryAccessStore.getState().accountKey;
    if (previous !== undefined && previous !== accountKey) {
      readEpoch += 1;
      inFlight = null;
      workReads.clear();
      pendingWorkChanges.clear();
      useModelLibraryAccessStore.setState({
        accountKey,
        access: undefined,
        workAccess: {},
      });
    }
  }
  await refreshModelLibraryAccess();
}

let subscribed = false;

export function ensureModelLibraryAccessSubscribed(): void {
  if (typeof window === 'undefined') return;
  if (!subscribed) {
    subscribed = true;
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, (): void => {
      void reconcileAccount();
    });
  }
  if (useModelLibraryAccessStore.getState().accountKey === undefined) {
    void refreshModelLibraryAccess();
  }
}
