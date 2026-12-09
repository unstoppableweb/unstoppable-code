// Copy for implementing a tracked plan, shared by the desktop plan views, the
// web Remote Control Plans card and both hosts' composer prompts (CAN-9481).
// Each surface names the revision it sends, so the button, the prompt and the
// message the agent receives always agree.

/**
 * A plan revision worth naming: a whole number from 1 up. Anything else
 * (absent, zero, negative or fractional) falls back to the generic copy.
 */
function knownRevision(revisionNumber: number | undefined): number | null {
  return revisionNumber !== undefined &&
    Number.isInteger(revisionNumber) &&
    revisionNumber >= 1
    ? revisionNumber
    : null;
}

/**
 * The chat message that asks the agent to implement a plan: a prefix naming
 * the revision when it is known, two newlines, then the unmodified body.
 */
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

/** The Implement action's label, naming the revision it sends. */
export function implementPlanActionLabel(revisionNumber?: number): string {
  const revision = knownRevision(revisionNumber);
  return revision === null ? 'Implement' : `Implement Revision ${revision}`;
}

/** The composer's plan approval title, naming the waiting revision. */
export function implementPlanPromptTitle(revisionNumber?: number): string {
  const revision = knownRevision(revisionNumber);
  return revision === null
    ? 'Implement this plan?'
    : `Implement Revision ${revision}?`;
}
