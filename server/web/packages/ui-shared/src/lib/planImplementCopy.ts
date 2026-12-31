function knownRevision(revisionNumber: number | undefined): number | null {
  return revisionNumber !== undefined &&
    Number.isInteger(revisionNumber) &&
    revisionNumber >= 1
    ? revisionNumber
    : null;
}

export function buildImplementPlanMessage(
  content: string,
  revisionNumber?: number,
): string {
  const revision = knownRevision(revisionNumber);
  const prefix =
    revision === null
      ? 'Implement this plan:'
      : `Implement Revision ${revision} of this plan:`;
  return `${prefix}\n\n${content}`;
}

export function implementPlanActionLabel(revisionNumber?: number): string {
  const revision = knownRevision(revisionNumber);
  return revision === null ? 'Implement' : `Implement Revision ${revision}`;
}

export function implementPlanPromptTitle(revisionNumber?: number): string {
  const revision = knownRevision(revisionNumber);
  return revision === null
    ? 'Implement this plan?'
    : `Implement Revision ${revision}?`;
}
