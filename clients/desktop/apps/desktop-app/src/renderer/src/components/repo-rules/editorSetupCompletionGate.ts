import type { RepoRulesProjectDecision } from '@canopy/ui-app/repo-rules';

export interface RepoRulesOffer {
  readonly memberIds: readonly string[];
  readonly decisions: Readonly<
    Partial<Record<string, RepoRulesProjectDecision>>
  >;
}

export type EditorSetupGateState = 'pending' | 'resolved' | 'abandoned';

export function activeOfferMemberIds(
  offer: RepoRulesOffer,
  eligibleIds: ReadonlySet<string>,
): string[] {
  return offer.memberIds.filter((id) => eligibleIds.has(id));
}

export function evaluateEditorSetupGate(
  offer: RepoRulesOffer,
  eligibleIds: ReadonlySet<string>,
): EditorSetupGateState {
  const active = activeOfferMemberIds(offer, eligibleIds);
  if (active.length === 0) return 'abandoned';
  return active.every((id) => offer.decisions[id] !== undefined)
    ? 'resolved'
    : 'pending';
}

export function mergeRepoRulesOffer(
  offer: RepoRulesOffer | null,
  workspaceIds: readonly string[],
): RepoRulesOffer {
  const memberIds = [...(offer?.memberIds ?? [])];
  for (const id of workspaceIds)
    if (!memberIds.includes(id)) memberIds.push(id);
  return { memberIds, decisions: offer?.decisions ?? {} };
}

export function withRepoRulesDecision(
  offer: RepoRulesOffer,
  workspaceId: string,
  decision: RepoRulesProjectDecision,
): RepoRulesOffer {
  if (!offer.memberIds.includes(workspaceId)) return offer;
  return {
    memberIds: offer.memberIds,
    decisions: { ...offer.decisions, [workspaceId]: decision },
  };
}
