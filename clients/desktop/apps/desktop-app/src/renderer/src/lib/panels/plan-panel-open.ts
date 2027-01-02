import type {
  ActivitySectionId,
  TrackedPlanData,
} from '@canopy/desktop-shared/types';
import { useActivityStore } from '@/stores/activityStore';
import { useActivitySectionRevealStore } from '@/stores/activitySectionRevealStore';
import { useChatStore } from '@/stores/chatStore';
import {
  findPanelByInstanceKey,
  getPanelInstanceKey,
  usePanelLayoutStore,
  type PanelInstanceLocation,
} from '@/stores/panelLayoutStore';
import {
  planViewKey,
  usePlanViewStore,
  type PlanDiagramKind,
  type PlanViewInnerTab,
} from '@/stores/planViewStore';
import { getWorkspaceLayoutMode } from '@/stores/workspaceLayoutModeStore';
import {
  activityCardHost,
  useActivityCardStore,
} from '@/stores/activityCardStore';
import {
  openContentPanel,
  type ContentPanelIntent,
  type ContentPanelOpenResult,
  type ContentPanelOrigin,
  type ContentPanelSeed,
} from './chat-panel-sync';
import { ensureMinimalDestination } from './minimal-layout';
import {
  DEFAULT_CHAT_GROUP_ID,
  DEFAULT_TERMINAL_GROUP_ID,
} from './panel-group-ids';
import { findPanelLocation, revealPanel } from './panel-reveal';
import {
  isPlanPanelScope,
  planDiagramSeed,
  planDocumentSeed,
  planPanelInstanceKey,
  type PlanPanelKind,
} from './plan-panel-identity';

export interface PlanPanelScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export type PlanPanelIntent =
  | 'auto'
  | { readonly groupId: string; readonly layoutKey?: string };

export interface OpenPlanPanelOptions {
  readonly intent?: PlanPanelIntent;
  readonly origin?: ContentPanelOrigin;
}

const UNAVAILABLE: ContentPanelOpenResult = { status: 'unavailable' };
const FAILED: ContentPanelOpenResult = { status: 'failed' };

function worktreeKeyOf(scope: PlanPanelScope): string {
  return `${scope.projectId}/${scope.worktreeId}`;
}

function isOpened(
  result: ContentPanelOpenResult,
): result is Extract<
  ContentPanelOpenResult,
  { status: 'revealed' | 'placed' }
> {
  return result.status === 'revealed' || result.status === 'placed';
}

async function resolvePlan(
  scope: PlanPanelScope,
  planId: string,
): Promise<TrackedPlanData | null> {
  if (!isPlanPanelScope(scope.projectId)) return null;
  try {
    return await useActivityStore
      .getState()
      .ensureTrackedPlanLoaded(scope.projectId, scope.worktreeId, planId);
  } catch {
    return null;
  }
}

function selectInnerTab(
  scope: PlanPanelScope,
  planId: string,
  tab: PlanViewInnerTab,
): void {
  usePlanViewStore
    .getState()
    .setInnerTab(planViewKey(scope.projectId, scope.worktreeId, planId), tab);
}

function findPlanPanel(
  scope: PlanPanelScope,
  kind: PlanPanelKind,
  planId: string,
): PanelInstanceLocation | null {
  return findPanelByInstanceKey(
    worktreeKeyOf(scope),
    planPanelInstanceKey(kind, planId),
  );
}

function toContentIntent(
  intent: PlanPanelIntent | undefined,
): ContentPanelIntent {
  if (intent === undefined || intent === 'auto') return { kind: 'auto' };
  return intent.layoutKey === undefined
    ? { kind: 'group', groupId: intent.groupId }
    : { kind: 'group', groupId: intent.groupId, layoutKey: intent.layoutKey };
}

export async function openPlanPanel(
  scope: PlanPanelScope,
  planId: string,
  options: OpenPlanPanelOptions = {},
): Promise<ContentPanelOpenResult> {
  const plan = await resolvePlan(scope, planId);
  if (plan === null) return UNAVAILABLE;
  const result = await openContentPanel(
    worktreeKeyOf(scope),
    planDocumentSeed(plan),
    options.origin === undefined
      ? { intent: toContentIntent(options.intent) }
      : { intent: toContentIntent(options.intent), origin: options.origin },
  );
  if (isOpened(result)) selectInnerTab(scope, planId, 'document');
  return result;
}

export async function openPlanDiagramPanel(
  scope: PlanPanelScope,
  planId: string,
  options: {
    readonly intent: { readonly groupId: string; readonly layoutKey?: string };
  },
): Promise<ContentPanelOpenResult> {
  const plan = await resolvePlan(scope, planId);
  if (plan === null) return UNAVAILABLE;
  const result = await openContentPanel(
    worktreeKeyOf(scope),
    planDiagramSeed(plan),
    { intent: toContentIntent(options.intent) },
  );
  if (result.status === 'placed') selectInnerTab(scope, planId, 'document');
  return result;
}

function splitBesideDocument(
  worktreeKey: string,
  document: PanelInstanceLocation,
  seed: ContentPanelSeed,
): PanelInstanceLocation | null {
  const panelIdFree = findPanelLocation(worktreeKey, seed.panelId) === null;
  const store = usePanelLayoutStore.getState();
  const groupId = store.splitGroup(
    document.layoutKey,
    document.groupId,
    'right',
    {
      kind: seed.kind,
      title: seed.title,
      instance: seed.instance,
      ...(panelIdFree ? { panelId: seed.panelId } : {}),
    },
  );
  if (groupId === null) return null;
  const panelId =
    usePanelLayoutStore.getState().layouts[document.layoutKey]?.groups[groupId]
      ?.tabs[0]?.panelId;
  return panelId === undefined
    ? null
    : { layoutKey: document.layoutKey, groupId, panelId };
}

async function placeInOtherMinimalGroup(
  worktreeKey: string,
  document: PanelInstanceLocation,
  seed: ContentPanelSeed,
): Promise<ContentPanelOpenResult> {
  const groupId = ensureMinimalDestination(
    worktreeKey,
    document.groupId === DEFAULT_TERMINAL_GROUP_ID ? 'file-diff' : 'terminal',
  );
  if (groupId === null) return FAILED;
  return openContentPanel(worktreeKey, seed, {
    intent: { kind: 'group', groupId },
  });
}

export async function splitPlanDiagram(
  scope: PlanPanelScope,
  planId: string,
): Promise<ContentPanelOpenResult> {
  const plan = await resolvePlan(scope, planId);
  if (plan === null) return UNAVAILABLE;
  const existing = findPlanPanel(scope, 'plan-diagram', planId);
  if (existing !== null) {
    revealPanel(existing);
    return { status: 'revealed', location: existing };
  }
  const document = findPlanPanel(scope, 'plan', planId);
  if (document === null) return FAILED;
  const worktreeKey = worktreeKeyOf(scope);
  const seed = planDiagramSeed(plan);
  const split = splitBesideDocument(worktreeKey, document, seed);
  let result: ContentPanelOpenResult = FAILED;
  if (split !== null) {
    revealPanel(split);
    result = { status: 'placed', location: split };
  } else if (getWorkspaceLayoutMode(worktreeKey) === 'minimal') {
    result = await placeInOtherMinimalGroup(worktreeKey, document, seed);
  }
  if (isOpened(result)) selectInnerTab(scope, planId, 'document');
  return result;
}

export function revealPlanDiagram(
  scope: PlanPanelScope,
  planId: string,
): boolean {
  const location = findPlanPanel(scope, 'plan-diagram', planId);
  if (location === null) return false;
  revealPanel(location);
  return true;
}

export function revealPlanDiagramNode(
  scope: PlanPanelScope,
  planId: string,
  diagramKind: PlanDiagramKind,
  nodeId: string,
): void {
  if (!revealPlanDiagram(scope, planId)) {
    selectInnerTab(scope, planId, 'diagram');
  }
  usePlanViewStore
    .getState()
    .requestDiagramReveal(
      planViewKey(scope.projectId, scope.worktreeId, planId),
      diagramKind,
      nodeId,
    );
}

export function planPanelOriginForWorktree(
  worktreeKey: string,
): ContentPanelOrigin | undefined {
  const worktree = useChatStore.getState().worktreeChats[worktreeKey];
  if (!worktree) return undefined;
  const active = worktree.tabs.find((tab) => tab.id === worktree.activeTabId);
  if (active !== undefined && active.kind !== 'file') {
    return { chatTabId: active.id };
  }
  const lastChat = worktree.tabs.find(
    (tab) =>
      tab.id === worktree.lastActiveEditableChatId && tab.kind !== 'file',
  );
  return lastChat === undefined ? undefined : { chatTabId: lastChat.id };
}

const CHAT_PANEL_WAIT_MS = 5_000;

const pendingChatPanelReveals = new Map<string, () => void>();

function findChatPanel(
  worktreeKey: string,
  chatId: string,
): PanelInstanceLocation | null {
  return findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({ kind: 'chat', instance: { chatTabId: chatId } }),
  );
}

function revealChatPanelWhenPlaced(worktreeKey: string, chatId: string): void {
  let unsubscribe = (): void => undefined;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stopWatching = (): void => {
    unsubscribe();
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const cancel = (): void => {
    stopWatching();
    if (pendingChatPanelReveals.get(worktreeKey) === cancel) {
      pendingChatPanelReveals.delete(worktreeKey);
    }
  };
  pendingChatPanelReveals.set(worktreeKey, cancel);
  unsubscribe = usePanelLayoutStore.subscribe((): void => {
    if (findChatPanel(worktreeKey, chatId) === null) return;
    stopWatching();
    queueMicrotask((): void => {
      if (pendingChatPanelReveals.get(worktreeKey) !== cancel) return;
      cancel();
      const location = findChatPanel(worktreeKey, chatId);
      if (location !== null) revealPanel(location);
    });
  });
  timer = setTimeout(cancel, CHAT_PANEL_WAIT_MS);
}

export function revealWorktreeChatPanel(
  scope: PlanPanelScope,
  chatId: string,
): boolean {
  const worktreeKey = worktreeKeyOf(scope);
  pendingChatPanelReveals.get(worktreeKey)?.();
  const location = findChatPanel(worktreeKey, chatId);
  if (location !== null) {
    revealPanel(location);
    return true;
  }
  const chatExists =
    useChatStore
      .getState()
      .worktreeChats[worktreeKey]?.tabs.some((tab) => tab.id === chatId) ??
    false;
  if (!chatExists) return false;
  revealChatPanelWhenPlaced(worktreeKey, chatId);
  return true;
}

const PIPELINE_RUNS_SECTION_ID: ActivitySectionId = 'pipeline-runs';

export function revealWorktreeActivityPanel(scope: PlanPanelScope): boolean {
  const worktreeKey = worktreeKeyOf(scope);
  const card = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({
      kind: 'activity-card',
      instance: { sectionId: PIPELINE_RUNS_SECTION_ID },
    }),
  );
  if (card !== null) {
    revealPanel(card);
    return true;
  }
  const activity = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({ kind: 'activity-section' }),
  );
  if (activity !== null) {
    revealPanel(activity);
    useActivitySectionRevealStore
      .getState()
      .requestSectionExpand(worktreeKey, PIPELINE_RUNS_SECTION_ID);
    return true;
  }
  const cardStore = useActivityCardStore.getState();
  const layout = usePanelLayoutStore.getState().layouts[worktreeKey];
  const firstMainChat = layout?.groups[DEFAULT_CHAT_GROUP_ID]?.tabs.find(
    (tab) => tab.kind === 'chat' && tab.instance?.chatTabId !== undefined,
  );
  const host =
    activityCardHost(layout, cardStore.focusedChatPanels[worktreeKey]) ??
    (firstMainChat?.instance?.chatTabId === undefined
      ? null
      : {
          groupId: DEFAULT_CHAT_GROUP_ID,
          panelId: firstMainChat.panelId,
          chatTabId: firstMainChat.instance.chatTabId,
        });
  if (host === null) return false;
  cardStore.revealForSession(worktreeKey);
  revealPanel({
    layoutKey: worktreeKey,
    groupId: host.groupId,
    panelId: host.panelId,
  });
  return true;
}
