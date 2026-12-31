import type { AskUserQuestionDraft } from '@canopy/ui-shared/components';

const MAX_ENTRIES = 32;

const draftsByRequest = new Map<string, AskUserQuestionDraft>();

function onServer(): boolean {
  return typeof window === 'undefined';
}

export function getAskUserQuestionDraft(
  requestId: string,
): AskUserQuestionDraft | undefined {
  if (onServer()) return undefined;
  return draftsByRequest.get(requestId);
}

export function setAskUserQuestionDraft(
  requestId: string,
  draft: AskUserQuestionDraft,
): void {
  if (onServer()) return;
  draftsByRequest.delete(requestId);
  draftsByRequest.set(requestId, draft);
  while (draftsByRequest.size > MAX_ENTRIES) {
    const oldest = draftsByRequest.keys().next();
    if (oldest.done) break;
    draftsByRequest.delete(oldest.value);
  }
}

export function clearAskUserQuestionDraft(requestId: string): void {
  if (onServer()) return;
  draftsByRequest.delete(requestId);
}
