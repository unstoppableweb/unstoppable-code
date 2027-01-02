import type { PanelKind } from '@canopy/protocol';
import {
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type TrackedPlanData,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isCoworkChatTarget } from '@/lib/cowork';
import {
  getAuxPanelLayoutOwnerKey,
  getPanelInstanceKey,
  usePanelLayoutStore,
  type PanelTabDescriptor,
  type WorktreePanelLayout,
} from '@/stores/panelLayoutStore';
import type { ContentPanelSeed } from './chat-panel-sync';

export type PlanPanelKind = Extract<PanelKind, 'plan' | 'plan-diagram'>;

export type PlanPanelSource = Pick<TrackedPlanData, 'id' | 'title'>;

const FALLBACK_PLAN_TITLE = 'Plan';

export function isPlanPanelKind(kind: string): kind is PlanPanelKind {
  return kind === 'plan' || kind === 'plan-diagram';
}

export function planPanelIdFor(planId: string): string {
  return `panel-plan-${planId}`;
}

export function planDiagramPanelIdFor(planId: string): string {
  return `panel-plan-diagram-${planId}`;
}

export function planPanelInstanceKey(
  kind: PlanPanelKind,
  planId: string,
): string {
  return getPanelInstanceKey({ kind, instance: { planId } });
}

export function planPanelTitle(plan: Pick<TrackedPlanData, 'title'>): string {
  const title = plan.title.trim();
  return title.length > 0 ? title : FALLBACK_PLAN_TITLE;
}

export function planDiagramPanelTitle(
  plan: Pick<TrackedPlanData, 'title'>,
): string {
  return `${planPanelTitle(plan)} (Diagram)`;
}

export function planPanelTitleFor(
  kind: PlanPanelKind,
  plan: Pick<TrackedPlanData, 'title'>,
): string {
  return kind === 'plan' ? planPanelTitle(plan) : planDiagramPanelTitle(plan);
}

export function planDocumentSeed(plan: PlanPanelSource): ContentPanelSeed {
  return {
    kind: 'plan',
    panelId: planPanelIdFor(plan.id),
    instance: { planId: plan.id },
    title: planPanelTitle(plan),
  };
}

export function planDiagramSeed(plan: PlanPanelSource): ContentPanelSeed {
  return {
    kind: 'plan-diagram',
    panelId: planDiagramPanelIdFor(plan.id),
    instance: { planId: plan.id },
    title: planDiagramPanelTitle(plan),
  };
}

export function isPlanPanelScope(projectId: string): boolean {
  return (
    !isBotProjectId(projectId) &&
    projectId !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
    !isCoworkChatTarget(projectId)
  );
}

export interface PlanPanelBinding {
  readonly layoutKey: string;
  readonly groupId: string;
  readonly panelId: string;
  readonly kind: PlanPanelKind;
  readonly planId: string;
  readonly title: string | undefined;
}

function isFamilyLayoutKey(layoutKey: string, worktreeKey: string): boolean {
  return (
    layoutKey === worktreeKey ||
    getAuxPanelLayoutOwnerKey(layoutKey) === worktreeKey
  );
}

function toPlanPanelBinding(
  layoutKey: string,
  groupId: string,
  tab: PanelTabDescriptor,
): PlanPanelBinding | null {
  const kind = tab.kind;
  const planId = tab.instance?.planId?.trim() ?? '';
  if (!isPlanPanelKind(kind) || planId.length === 0) return null;
  return {
    layoutKey,
    groupId,
    panelId: tab.panelId,
    kind,
    planId,
    title: tab.title,
  };
}

function collectLayoutPlanPanels(
  layoutKey: string,
  layout: WorktreePanelLayout,
): PlanPanelBinding[] {
  return Object.entries(layout.groups).flatMap(([groupId, group]) =>
    group.tabs.flatMap((tab) => {
      const binding = toPlanPanelBinding(layoutKey, groupId, tab);
      return binding === null ? [] : [binding];
    }),
  );
}

export function collectPlanPanelBindings(
  layouts: Readonly<Record<string, WorktreePanelLayout>>,
  worktreeKey: string,
): PlanPanelBinding[] {
  return Object.entries(layouts).flatMap(([layoutKey, layout]) =>
    isFamilyLayoutKey(layoutKey, worktreeKey)
      ? collectLayoutPlanPanels(layoutKey, layout)
      : [],
  );
}

export function familyHasPlanPanel(
  layouts: Readonly<Record<string, WorktreePanelLayout>>,
  worktreeKey: string,
  kind: PlanPanelKind,
  planId: string,
): boolean {
  return collectPlanPanelBindings(layouts, worktreeKey).some(
    (binding) => binding.kind === kind && binding.planId === planId,
  );
}

export function isPlanPanelOnScreen(
  layouts: Readonly<Record<string, WorktreePanelLayout>>,
  worktreeKey: string,
  kind: PlanPanelKind,
  planId: string,
): boolean {
  return collectPlanPanelBindings(layouts, worktreeKey).some((binding) => {
    if (binding.kind !== kind || binding.planId !== planId) return false;
    const layout = layouts[binding.layoutKey];
    const group = layout?.groups[binding.groupId];
    if (layout === undefined || group === undefined) return false;
    return (
      group.activePanelId === binding.panelId &&
      group.collapsed === undefined &&
      (layout.maximizedGroupId === null ||
        layout.maximizedGroupId === binding.groupId)
    );
  });
}

export function useIsPlanPanelOnScreen(
  worktreeKey: string,
  kind: PlanPanelKind,
  planId: string,
): boolean {
  return usePanelLayoutStore((state) =>
    isPlanPanelOnScreen(state.layouts, worktreeKey, kind, planId),
  );
}

export function useIsPlanDiagramSplit(
  worktreeKey: string,
  planId: string,
): boolean {
  return usePanelLayoutStore((state) =>
    familyHasPlanPanel(state.layouts, worktreeKey, 'plan-diagram', planId),
  );
}
