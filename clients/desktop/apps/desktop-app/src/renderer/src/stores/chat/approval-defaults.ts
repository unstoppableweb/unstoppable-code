import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type ApprovalMode,
  type WorktreeSelection,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { worktreeKey } from './utils';
import type { ChatState } from './state';
import { inFlightTabCreation } from './pending-tab-creation';

type ChatSet = (
  partial:
    | ChatState
    | Partial<ChatState>
    | ((state: ChatState) => ChatState | Partial<ChatState>),
) => void;
type ChatGet = () => ChatState;

let approvalDefaultsGeneration = 0;
const approvalDefaultsGenerationListeners = new Set<() => void>();

export function getApprovalDefaultsGeneration(): number {
  return approvalDefaultsGeneration;
}

export function subscribeApprovalDefaultsGeneration(
  listener: () => void,
): () => void {
  approvalDefaultsGenerationListeners.add(listener);
  return (): void => {
    approvalDefaultsGenerationListeners.delete(listener);
  };
}

export function invalidateApprovalDefaults(): void {
  approvalDefaultsGeneration += 1;
  approvalDefaultsGenerationListeners.forEach((listener) => listener());
}

export function approvalDefaultCacheKey(
  projectId: string,
  worktreeId?: string,
): string {
  if (
    worktreeId &&
    (projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
      projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
      projectId === STANDALONE_CHAT_PROJECT_ID)
  ) {
    return `${projectId}/${worktreeId}`;
  }
  return projectId;
}

const provisionalApprovalModeResolutions = new Map<string, Promise<void>>();

const FIRST_CHAT_PICK_PREFIX = 'canopy.firstChatApprovalPick.v1:';
const FIRST_CHAT_PICK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const FIRST_CHAT_PICK_SOURCE = 'chat_tabs.first_chat_approval_pick';
const APPROVAL_MODE_BREADTH: Readonly<Record<ApprovalMode, number>> = {
  ask: 0,
  auto: 1,
  'full-access': 2,
};

function isApprovalMode(value: unknown): value is ApprovalMode {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(APPROVAL_MODE_BREADTH, value)
  );
}

function firstChatPickStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch (error: unknown) {
    reportClientAppError(error, { source: FIRST_CHAT_PICK_SOURCE });
    return undefined;
  }
}

interface FirstChatPick {
  mode: ApprovalMode;
  at: number;
  chatId?: string;
  raw: string;
}

const livePicks = new Map<string, FirstChatPick>();
const inheritedPicks = new Map<string, FirstChatPick>();
const savedModes = new Map<string, ApprovalMode>();

function pickKey(key: string, chatId: string): string {
  return JSON.stringify([key, chatId]);
}

export function isNarrowerApprovalMode(
  a: ApprovalMode,
  b: ApprovalMode,
): boolean {
  return APPROVAL_MODE_BREADTH[a] < APPROVAL_MODE_BREADTH[b];
}

function forgetFirstChatPick(key: string, raw?: string): void {
  try {
    const storage = firstChatPickStorage();
    if (!raw || storage?.getItem(FIRST_CHAT_PICK_PREFIX + key) === raw)
      storage?.removeItem(FIRST_CHAT_PICK_PREFIX + key);
  } catch (error: unknown) {
    reportClientAppError(error, { source: FIRST_CHAT_PICK_SOURCE });
  }
}

export function forgetChatPick(key: string, chatId: string): void {
  const id = pickKey(key, chatId);
  livePicks.delete(id);
  inheritedPicks.delete(id);
  savedModes.delete(id);
  forgetFirstChatPick(id);
}

export function savedChatMode(
  key: string,
  chatId: string,
): ApprovalMode | undefined {
  return savedModes.get(pickKey(key, chatId));
}

function writeFirstChatPick(key: string, raw: string): void {
  try {
    const storage = firstChatPickStorage();
    storage?.setItem(FIRST_CHAT_PICK_PREFIX + key, raw);
    for (const name of Object.keys(storage ?? {}))
      if (name.startsWith(FIRST_CHAT_PICK_PREFIX))
        readFirstChatPick(name.slice(FIRST_CHAT_PICK_PREFIX.length));
  } catch (error: unknown) {
    reportClientAppError(error, { source: FIRST_CHAT_PICK_SOURCE });
  }
}

export function confirmFirstChatMode(
  key: string,
  chatId: string,
  mode: ApprovalMode | undefined,
  starter = false,
): void {
  if (!mode) return;
  const id = pickKey(key, chatId);
  savedModes.set(id, mode);
  const local = livePicks.get(id);
  const inherited = inheritedPicks.get(id);
  const pick = local ?? inherited;
  if (!pick || APPROVAL_MODE_BREADTH[mode] > APPROVAL_MODE_BREADTH[pick.mode])
    return;
  livePicks.delete(id);
  inheritedPicks.delete(id);
  if (pick.chatId === chatId) forgetFirstChatPick(id, pick.raw);
  if (!pick.chatId || pick.chatId === chatId || starter)
    forgetFirstChatPick(key, pick.raw);
}

function readFirstChatPick(key: string): FirstChatPick | undefined {
  let raw: string | null | undefined;
  try {
    raw = firstChatPickStorage()?.getItem(FIRST_CHAT_PICK_PREFIX + key);
  } catch (error: unknown) {
    reportClientAppError(error, { source: FIRST_CHAT_PICK_SOURCE });
    return undefined;
  }
  if (raw === null || raw === undefined) return undefined;
  let stored: unknown;
  try {
    stored = JSON.parse(raw);
  } catch (error: unknown) {
    reportClientAppError(error, { source: FIRST_CHAT_PICK_SOURCE });
    forgetFirstChatPick(key, raw);
    return undefined;
  }
  const now = Date.now();
  if (
    typeof stored === 'object' &&
    stored !== null &&
    'mode' in stored &&
    'at' in stored &&
    isApprovalMode(stored.mode) &&
    typeof stored.at === 'number' &&
    stored.at <= now &&
    now - stored.at < FIRST_CHAT_PICK_MAX_AGE_MS
  )
    return {
      mode: stored.mode,
      at: stored.at,
      raw,
      ...('chatId' in stored && typeof stored.chatId === 'string'
        ? { chatId: stored.chatId }
        : {}),
    };
  forgetFirstChatPick(key, raw);
  return undefined;
}

export function restoredFirstChatPick(
  key: string,
  chatId: string,
  mode: ApprovalMode,
): boolean {
  const id = pickKey(key, chatId);
  const pick = readFirstChatPick(id) ?? readFirstChatPick(key);
  if (pick?.chatId !== chatId) return false;
  inheritedPicks.set(id, pick);
  if (APPROVAL_MODE_BREADTH[mode] > APPROVAL_MODE_BREADTH[pick.mode])
    return true;
  confirmFirstChatMode(key, chatId, mode);
  return false;
}

function applyFirstChatPick(
  sel: WorktreeSelection,
  chatId: string,
  mode: ApprovalMode | undefined,
  set: ChatSet,
  get: ChatGet,
): ApprovalMode | undefined {
  if (mode === undefined) return mode;
  const key = worktreeKey(sel);
  const id = pickKey(key, chatId);
  if (livePicks.has(id)) return mode;
  const stored = readFirstChatPick(id) ?? readFirstChatPick(key);
  if (!stored) return mode;
  if (
    stored.chatId !== chatId &&
    get().worktreeChats[key]?.tabs.some(
      (tab) => tab.id !== chatId && tab.kind !== 'file',
    )
  ) {
    if (!stored.chatId) forgetFirstChatPick(key, stored.raw);
    return mode;
  }
  inheritedPicks.set(id, stored);
  const picked =
    APPROVAL_MODE_BREADTH[stored.mode] < APPROVAL_MODE_BREADTH[mode]
      ? stored.mode
      : mode;
  if (picked === mode) return mode;
  set((state) => {
    const wc = state.worktreeChats[key];
    if (!wc) return state;
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [key]: {
          ...wc,
          tabs: wc.tabs.map((tab) =>
            tab.id === chatId && tab.kind !== 'file'
              ? { ...tab, approvalMode: picked }
              : tab,
          ),
        },
      },
    };
  });
  return picked;
}

function provisionalResolutionKey(
  sel: WorktreeSelection,
  chatId: string,
): string {
  return `${worktreeKey(sel)}/${chatId}`;
}

export function pendingProvisionalApprovalMode(
  sel: WorktreeSelection,
  chatId: string,
): Promise<void> | undefined {
  return provisionalApprovalModeResolutions.get(
    provisionalResolutionKey(sel, chatId),
  );
}

export function recordPendingFirstChatPick(
  sel: WorktreeSelection,
  chatId: string,
  mode: ApprovalMode,
  state: ChatState,
): boolean {
  const key = worktreeKey(sel);
  const id = pickKey(key, chatId);
  const tabs = state.worktreeChats[key]?.tabs;
  if (
    !pendingProvisionalApprovalMode(sel, chatId) &&
    !livePicks.has(id) &&
    !tabs?.some((tab) => tab.id === chatId && tab.pendingInitialCreation) &&
    !inFlightTabCreation(sel.projectId, sel.worktreeId, chatId)
  )
    return false;
  const at = Date.now();
  const raw = JSON.stringify({ mode, at, chatId });
  livePicks.set(id, { mode, at, chatId, raw });
  writeFirstChatPick(id, raw);
  const named = readFirstChatPick(key)?.chatId;
  if (
    !tabs?.some(
      (tab) =>
        tab.kind !== 'file' &&
        tab.id !== chatId &&
        (named === undefined || tab.id === named),
    )
  )
    writeFirstChatPick(key, raw);
  return true;
}

export async function refreshCreationMode(
  sel: WorktreeSelection,
  chatId: string,
  set: ChatSet,
  get: ChatGet,
): Promise<void> {
  const key = worktreeKey(sel);
  const id = pickKey(key, chatId);
  if (livePicks.has(id)) return;
  const fresh = await get().fetchApprovalDefault(
    sel.projectId,
    sel.worktreeId,
    { forceFresh: true },
  );
  if (!fresh || livePicks.has(id)) return;
  set((state) => {
    const wc = state.worktreeChats[key];
    const tab = wc?.tabs.find((entry) => entry.id === chatId);
    if (
      !wc ||
      !tab ||
      tab.kind === 'file' ||
      (tab.approvalMode &&
        APPROVAL_MODE_BREADTH[tab.approvalMode] <= APPROVAL_MODE_BREADTH[fresh])
    )
      return state;
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [key]: {
          ...wc,
          tabs: wc.tabs.map((entry) =>
            entry === tab ? { ...entry, approvalMode: fresh } : entry,
          ),
        },
      },
    };
  });
}

export async function applyResolvedApprovalModeForNewTab(
  sel: WorktreeSelection,
  chatId: string,
  set: ChatSet,
  get: ChatGet,
): Promise<ApprovalMode | undefined> {
  const key = worktreeKey(sel);
  const existingTab = get().worktreeChats[key]?.tabs.find(
    (entry) => entry.id === chatId,
  );
  if (existingTab?.kind !== 'file' && existingTab?.approvalMode !== undefined) {
    if (existingTab.approvalModeProvisional === true) {
      return resolveProvisionalApprovalMode(sel, chatId, set, get);
    }
    return applyFirstChatPick(sel, chatId, existingTab.approvalMode, set, get);
  }

  const mode = await get().fetchApprovalDefault(sel.projectId, sel.worktreeId, {
    forceFresh: true,
  });
  set((state) => {
    const wc = state.worktreeChats[key];
    if (!wc) return state;
    const tab = wc.tabs.find((t) => t.id === chatId);
    if (!tab || tab.kind === 'file' || tab.approvalMode !== undefined) {
      return state;
    }
    const updatedTabs = wc.tabs.map((t) =>
      t.id === chatId ? { ...t, approvalMode: mode } : t,
    );
    const updated = { ...wc, tabs: updatedTabs };
    return { worktreeChats: { ...state.worktreeChats, [key]: updated } };
  });
  const tab = get().worktreeChats[key]?.tabs.find(
    (entry) => entry.id === chatId,
  );
  if (!tab || tab.kind === 'file') return undefined;
  return applyFirstChatPick(sel, chatId, tab.approvalMode, set, get);
}

function clearProvisionalMarker(
  set: ChatSet,
  key: string,
  chatId: string,
  fresh: ApprovalMode | undefined,
): void {
  set((state) => {
    const wc = state.worktreeChats[key];
    if (!wc) return state;
    const tab = wc.tabs.find((t) => t.id === chatId);
    if (!tab || tab.kind === 'file' || tab.approvalModeProvisional !== true) {
      return state;
    }
    const updatedTabs = wc.tabs.map((t) =>
      t.id === chatId
        ? {
            ...t,
            approvalMode: fresh ?? 'ask',
            approvalModeProvisional: undefined,
          }
        : t,
    );
    return {
      worktreeChats: {
        ...state.worktreeChats,
        [key]: { ...wc, tabs: updatedTabs },
      },
    };
  });
}

async function resolveProvisionalApprovalMode(
  sel: WorktreeSelection,
  chatId: string,
  set: ChatSet,
  get: ChatGet,
): Promise<ApprovalMode | undefined> {
  const key = worktreeKey(sel);
  const resolutionKey = provisionalResolutionKey(sel, chatId);
  const inFlight = provisionalApprovalModeResolutions.get(resolutionKey);
  if (inFlight) {
    await inFlight;
    const joined = get().worktreeChats[key]?.tabs.find(
      (entry) => entry.id === chatId,
    );
    return joined?.kind === 'file' ? undefined : joined?.approvalMode;
  }
  let fresh: ApprovalMode | undefined;
  const resolution = (async (): Promise<void> => {
    try {
      fresh = await get().fetchApprovalDefault(sel.projectId, sel.worktreeId, {
        forceFresh: true,
        rejectOnFailure: true,
      });
    } catch (error: unknown) {
      reportClientAppError(error, { source: FIRST_CHAT_PICK_SOURCE });
      fresh = undefined;
    } finally {
      clearProvisionalMarker(set, key, chatId, fresh);
    }
  })();
  const settled = resolution.then(
    () => undefined,
    () => undefined,
  );
  provisionalApprovalModeResolutions.set(resolutionKey, settled);
  try {
    await resolution;
  } finally {
    if (provisionalApprovalModeResolutions.get(resolutionKey) === settled) {
      provisionalApprovalModeResolutions.delete(resolutionKey);
    }
  }
  const tab = get().worktreeChats[key]?.tabs.find(
    (entry) => entry.id === chatId,
  );
  if (!tab || tab.kind === 'file') return undefined;
  if (tab.approvalMode !== fresh) return tab.approvalMode;
  return applyFirstChatPick(sel, chatId, tab.approvalMode, set, get);
}
