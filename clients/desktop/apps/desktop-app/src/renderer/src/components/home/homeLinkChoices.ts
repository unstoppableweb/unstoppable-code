export interface HomeLinkStartPoint {
  readonly issueKey: string;
  readonly key: string;
}

export interface HomeLinkProjectDecision {
  readonly kind: 'use-project' | 'add-repository';
  readonly projectId: string;
  readonly leavesLinks?: true;
}

export interface HomeLinkChoices {
  readonly referenceKey: string;
  readonly startPoints: readonly HomeLinkStartPoint[];
  readonly project: HomeLinkProjectDecision | null;
}

export function homeLinkChoicesFor(
  choices: HomeLinkChoices | null | undefined,
  referenceKey: string,
): HomeLinkChoices {
  return choices?.referenceKey === referenceKey
    ? choices
    : { referenceKey, startPoints: [], project: null };
}

export function withHomeLinkStartPoint(
  choices: HomeLinkChoices,
  startPoint: HomeLinkStartPoint,
): HomeLinkChoices {
  return {
    ...choices,
    startPoints: [
      ...choices.startPoints.filter(
        (candidate) => candidate.issueKey !== startPoint.issueKey,
      ),
      startPoint,
    ],
  };
}

export function chosenHomeLinkStartPoint<
  Candidate extends { readonly key: string; readonly isLinked: boolean },
>(
  choices: HomeLinkChoices | null | undefined,
  issueKey: string,
  candidates: readonly Candidate[],
): Candidate | undefined {
  const startPoints = [...(choices?.startPoints ?? [])].reverse();
  const own = startPoints.find((choice) => choice.issueKey === issueKey);
  const ownCandidate = candidates.find(({ key }) => key === own?.key);
  if (ownCandidate) return ownCandidate;
  const linked = candidates.filter(({ isLinked }) => isLinked);
  for (const choice of startPoints) {
    const candidate = linked.find(({ key }) => key === choice.key);
    if (candidate) return candidate;
  }
  return undefined;
}
