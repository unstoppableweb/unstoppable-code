import { useEffect, useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { PanelKind } from '@canopy/protocol';
import type { TrackedPlanData } from '@canopy/desktop-shared/types';
import type {
  PanelAddTabMenuViewEntry,
  PanelAddTabMenuViewSection,
} from '@canopy/ui-shared/components/panels';
import { PlansIcon } from '@canopy/ui-shared/icons/AppIcons';
import { getActivitySectionsForSurface } from '@/components/activity/activity-sections';
import { usePairedActivityReads } from '@/components/activity/usePairedActivityReads';
import { panelSurfaceForWorktreeKey } from '@/lib/panels/panel-surface';
import { revealPanel } from '@/lib/panels/panel-reveal';
import {
  isPlanPanelScope,
  planPanelTitle,
} from '@/lib/panels/plan-panel-identity';
import {
  openPlanPanel,
  type PlanPanelScope,
} from '@/lib/panels/plan-panel-open';
import { layoutScopeServesActivitySection } from '@/lib/panels/scope-panel-kinds';
import { useActivityStore } from '@/stores/activityStore';
import {
  findPanelByInstanceKey,
  getAuxPanelLayoutOwnerKey,
  getPanelInstanceKey,
} from '@/stores/panelLayoutStore';

export interface UsePlansAddMenuSectionOptions {
  readonly worktreeKey: string;
  readonly groupId: string;
  readonly excludeKinds?: readonly PanelKind[];
  readonly onSelect: (
    kind: PanelKind,
    opts: {
      readonly instance: Readonly<Record<string, string>>;
      readonly title: string;
    },
  ) => void;
  readonly onClose: () => void;
}

const PLANS_SECTION_ID = 'plans';
const PLANS_CARD_TEST_ID = `panel-add-menu-item-activity-card-${PLANS_SECTION_ID}`;
const NO_PLANS: readonly TrackedPlanData[] = [];

function usePlansCardDefinition(
  worktreeKey: string,
  excludeKinds: readonly PanelKind[] | undefined,
): { readonly title: string } | null {
  if (excludeKinds?.includes('activity-card') === true) return null;
  if (!layoutScopeServesActivitySection(worktreeKey, PLANS_SECTION_ID))
    return null;
  const surface =
    panelSurfaceForWorktreeKey(worktreeKey) === 'cowork'
      ? 'cowork'
      : 'worktree';
  const section = getActivitySectionsForSurface(surface).find(
    (candidate) => candidate.id === PLANS_SECTION_ID,
  );
  return section === undefined ? null : { title: section.title };
}

function resolvePlanScope(
  worktreeKey: string,
  excludeKinds: readonly PanelKind[] | undefined,
): PlanPanelScope | null {
  if (excludeKinds?.includes('plan') === true) return null;
  const ownerKey = getAuxPanelLayoutOwnerKey(worktreeKey) ?? worktreeKey;
  const separator = ownerKey.indexOf('/');
  if (separator <= 0 || separator === ownerKey.length - 1) return null;
  const projectId = ownerKey.slice(0, separator);
  if (!isPlanPanelScope(projectId)) return null;
  return { projectId, worktreeId: ownerKey.slice(separator + 1) };
}

function useVisibleTrackedPlans(
  projectId: string | undefined,
  worktreeId: string | undefined,
): readonly TrackedPlanData[] {
  const ownerKey =
    projectId === undefined || worktreeId === undefined
      ? null
      : `${projectId}/${worktreeId}`;
  const plans = useActivityStore(
    useShallow((state): readonly TrackedPlanData[] =>
      ownerKey === null
        ? NO_PLANS
        : (state.trackedPlans[ownerKey] ?? NO_PLANS).filter(
            (plan) => plan.hidden !== true,
          ),
    ),
  );
  const inventoryLoaded = useActivityStore(
    (state) =>
      ownerKey !== null && state.trackedPlanInventoryLoaded[ownerKey] === true,
  );
  useEffect(() => {
    if (
      projectId === undefined ||
      worktreeId === undefined ||
      inventoryLoaded
    ) {
      return;
    }
    void useActivityStore
      .getState()
      .loadTrackedPlans(projectId, worktreeId)
      .catch(() => undefined);
  }, [projectId, worktreeId, inventoryLoaded]);
  return plans;
}

export function usePlansAddMenuSection({
  worktreeKey,
  groupId,
  excludeKinds,
  onSelect,
  onClose,
}: UsePlansAddMenuSectionOptions): PanelAddTabMenuViewSection | null {
  const card = usePlansCardDefinition(worktreeKey, excludeKinds);
  const cardTitle = card?.title;
  const scope = resolvePlanScope(worktreeKey, excludeKinds);
  const projectId = scope?.projectId;
  const worktreeId = scope?.worktreeId;
  const plans = useVisibleTrackedPlans(
    cardTitle === undefined ? undefined : projectId,
    worktreeId,
  );
  const reads = usePairedActivityReads(projectId ?? '');

  return useMemo((): PanelAddTabMenuViewSection | null => {
    if (cardTitle === undefined) return null;

    const openOrRevealCard = (): void => {
      const instance = { sectionId: PLANS_SECTION_ID };
      const existing = findPanelByInstanceKey(
        worktreeKey,
        getPanelInstanceKey({ kind: 'activity-card', instance }),
      );
      if (existing === null) {
        onSelect('activity-card', { instance, title: cardTitle });
        return;
      }
      revealPanel(existing);
      onClose();
    };
    const cardEntry = (label: string): PanelAddTabMenuViewEntry => ({
      testId: PLANS_CARD_TEST_ID,
      label,
      icon: <PlansIcon />,
      onActivate: openOrRevealCard,
    });

    if (
      projectId === undefined ||
      worktreeId === undefined ||
      plans.length === 0 ||
      (reads !== 'local' && reads !== 'served')
    ) {
      return rowSection(cardEntry(cardTitle), cardTitle);
    }
    const planScope: PlanPanelScope = { projectId, worktreeId };
    const entries = plans.map((plan): PanelAddTabMenuViewEntry => ({
      key: plan.id,
      testId: `panel-add-menu-item-plan-${plan.id}`,
      label: planPanelTitle(plan),
      labelPrivate: true,
      icon: <PlansIcon />,
      onActivate: (): void => {
        void openPlanPanel(planScope, plan.id, {
          intent: { groupId, layoutKey: worktreeKey },
        });
        onClose();
      },
    }));
    return {
      id: PLANS_SECTION_ID,
      label: cardTitle,
      presentation: 'submenu',
      icon: <PlansIcon />,
      headerEntries: [cardEntry('All plans')],
      entries,
    };
  }, [
    cardTitle,
    projectId,
    worktreeId,
    plans,
    reads,
    groupId,
    worktreeKey,
    onSelect,
    onClose,
  ]);
}

function rowSection(
  entry: PanelAddTabMenuViewEntry,
  label: string,
): PanelAddTabMenuViewSection {
  return {
    id: PLANS_SECTION_ID,
    label,
    presentation: 'row',
    entries: [entry],
  };
}
