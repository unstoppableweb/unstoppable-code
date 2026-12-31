import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type { WorkspaceTemplateStarterPrompt } from '@canopy/protocol/workspace-templates';
import { useDetectedMcpServers } from '../../hooks/useDetectedMcpServers';
import type { SuggestedPrompt } from './mcpPromptIndex';
import {
  eligibleCuratedServers,
  minimumSuggestedPromptCount,
  pickSuggestedPrompts,
  suggestionPoolSignature,
} from './suggestedPrompts';
import {
  trackSuggestedPromptImpression,
  type SuggestedPromptSurface,
} from './suggestedPromptTelemetry';

export interface UseSuggestedPromptsOptions {
  surface: SuggestedPromptSurface;
  seedKey: string;
  holdAcrossMounts?: boolean;
  keepWhileAppRuns?: boolean;
  localInventory?: boolean;
  starterPrompts?: readonly WorkspaceTemplateStarterPrompt[] | null;
  seedingBlueprintStarterPrompts?:
    | readonly WorkspaceTemplateStarterPrompt[]
    | null;
}

export interface UseSuggestedPromptsResult {
  prompts: readonly SuggestedPrompt[];
  loading: boolean;
  reservedCount: number;
}

interface PickedSet {
  surface: SuggestedPromptSurface;
  seedKey: string;
  selectionsKey: string;
  starterPromptsKey: string;
  signature: string;
  prompts: SuggestedPrompt[];
}

function pickMatchesPool(
  pick: PickedSet,
  surface: SuggestedPromptSurface,
  seedKey: string,
  starterPromptsKey: string,
  signature: string,
): boolean {
  return (
    pick.surface === surface &&
    pick.seedKey === seedKey &&
    pick.starterPromptsKey === starterPromptsKey &&
    pick.signature === signature
  );
}

function pickIsMcpIndependent(pick: PickedSet): boolean {
  return pick.prompts.every((prompt) => prompt.curatedKey === null);
}

const heldPicks = new Map<string, PickedSet>();
const heldInstanceCounts = new Map<string, number>();
const lastImpressions = new Map<string, string>();

const keptPicks = new Map<string, PickedSet>();
const KEPT_PICK_LIMIT = 200;

function keepPick(keepKey: string, pick: PickedSet): void {
  keptPicks.delete(keepKey);
  keptPicks.set(keepKey, pick);
  if (keptPicks.size > KEPT_PICK_LIMIT) {
    for (const oldest of keptPicks.keys()) {
      keptPicks.delete(oldest);
      break;
    }
  }
}

export function useSuggestedPrompts(
  selections: ChatTabPluginSelections | null,
  options: UseSuggestedPromptsOptions,
): UseSuggestedPromptsResult {
  const {
    surface,
    seedKey,
    holdAcrossMounts,
    keepWhileAppRuns,
    starterPrompts,
    seedingBlueprintStarterPrompts,
    localInventory = true,
  } = options;
  const { servers, loading } = useDetectedMcpServers(
    localInventory ? selections : null,
  );

  const selectionsKey = useMemo(
    () => (selections === null ? null : JSON.stringify(selections)),
    [selections],
  );
  const starterPromptsKey = useMemo(
    () =>
      JSON.stringify({
        project:
          starterPrompts === undefined || starterPrompts === null
            ? null
            : starterPrompts,
        blueprint:
          seedingBlueprintStarterPrompts === undefined ||
          seedingBlueprintStarterPrompts === null
            ? null
            : seedingBlueprintStarterPrompts,
      }),
    [seedingBlueprintStarterPrompts, starterPrompts],
  );

  const [fetchedForKey, setFetchedForKey] = useState<string | null>(null);
  const wasLoadingRef = useRef(false);
  useEffect(() => {
    if (selectionsKey === null) {
      wasLoadingRef.current = false;
      setFetchedForKey(null);
      return;
    }
    if (loading) {
      wasLoadingRef.current = true;
      return;
    }
    if (wasLoadingRef.current) {
      wasLoadingRef.current = false;
      setFetchedForKey(selectionsKey);
    }
  }, [loading, selectionsKey]);
  const inventoryReady =
    selectionsKey !== null &&
    (!localInventory || fetchedForKey === selectionsKey);

  const eligible = useMemo(() => eligibleCuratedServers(servers), [servers]);
  const signature = suggestionPoolSignature(eligible.map((s) => s.key));
  const holdKey = holdAcrossMounts === true ? `${surface}:${seedKey}` : null;
  const keepKey = keepWhileAppRuns === true ? `${surface}:${seedKey}` : null;

  const [pick, setPick] = useState<PickedSet | null>(() => {
    if (holdKey !== null) return heldPicks.get(holdKey) ?? null;
    if (keepKey !== null) return keptPicks.get(keepKey) ?? null;
    return null;
  });
  const keptForKey = keepKey === null ? undefined : keptPicks.get(keepKey);
  const current =
    pick !== null && pick.surface === surface && pick.seedKey === seedKey
      ? pick
      : (keptForKey ?? pick);
  const pickRef = useRef<PickedSet | null>(current);
  pickRef.current = current;

  useEffect(() => {
    if (selectionsKey === null || !inventoryReady) return;
    const confirm = (kept: PickedSet): void => {
      const confirmed =
        kept.selectionsKey === selectionsKey
          ? kept
          : { ...kept, selectionsKey };
      if (confirmed !== pick) setPick(confirmed);
      if (holdKey !== null) heldPicks.set(holdKey, confirmed);
      if (keepKey !== null) keepPick(keepKey, confirmed);
    };
    if (
      current !== null &&
      pickMatchesPool(current, surface, seedKey, starterPromptsKey, signature)
    ) {
      if (current.selectionsKey !== selectionsKey || current !== pick) {
        confirm(current);
      }
      return;
    }
    if (holdKey !== null) {
      const held = heldPicks.get(holdKey);
      if (
        held !== undefined &&
        pickMatchesPool(held, surface, seedKey, starterPromptsKey, signature)
      ) {
        confirm(held);
        return;
      }
    }
    const next: PickedSet = {
      surface,
      seedKey,
      selectionsKey,
      starterPromptsKey,
      signature,
      prompts: pickSuggestedPrompts(
        eligible,
        Math.random,
        surface,
        starterPrompts,
        seedingBlueprintStarterPrompts,
      ),
    };
    setPick(next);
    if (holdKey !== null) {
      heldPicks.set(holdKey, next);
    }
    if (keepKey !== null) keepPick(keepKey, next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    selectionsKey,
    inventoryReady,
    pick,
    current,
    seedKey,
    signature,
    starterPromptsKey,
    eligible,
    holdKey,
    keepKey,
    surface,
  ]);

  useEffect(() => {
    if (holdKey === null) return;
    heldInstanceCounts.set(holdKey, (heldInstanceCounts.get(holdKey) ?? 0) + 1);
    const current = pickRef.current;
    if (current !== null) {
      heldPicks.set(holdKey, current);
    }
    return (): void => {
      const next = (heldInstanceCounts.get(holdKey) ?? 1) - 1;
      if (next <= 0) {
        heldInstanceCounts.delete(holdKey);
        heldPicks.delete(holdKey);
        lastImpressions.delete(holdKey);
      } else {
        heldInstanceCounts.set(holdKey, next);
      }
    };
  }, [holdKey]);

  const activePick =
    selectionsKey !== null &&
    current !== null &&
    current.surface === surface &&
    current.seedKey === seedKey &&
    current.starterPromptsKey === starterPromptsKey &&
    (current.selectionsKey === selectionsKey || pickIsMcpIndependent(current))
      ? current
      : null;

  const recordedRef = useRef<string | null>(null);
  useEffect(() => {
    if (activePick === null || activePick.prompts.length === 0) return;
    const idJoin = activePick.prompts.map((prompt) => prompt.id).join(',');
    const showing = JSON.stringify([surface, seedKey, idJoin]);
    if (recordedRef.current === showing) return;
    recordedRef.current = showing;
    if (holdKey !== null) {
      if (lastImpressions.get(holdKey) === idJoin) return;
      lastImpressions.set(holdKey, idJoin);
    }
    trackSuggestedPromptImpression(surface, activePick.prompts);
  }, [activePick, surface, seedKey, holdKey]);

  const picking = selectionsKey !== null && activePick === null;
  return {
    prompts: activePick?.prompts ?? [],
    loading: picking,
    reservedCount: picking
      ? minimumSuggestedPromptCount(
          surface,
          starterPrompts,
          seedingBlueprintStarterPrompts,
        )
      : 0,
  };
}
