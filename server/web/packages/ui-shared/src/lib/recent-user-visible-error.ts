import type { AppError } from '@canopy/protocol/app-errors';
import {
  toFeedbackReportError,
  type FeedbackReportError,
} from '@canopy/protocol/feedback-report';

let recent: FeedbackReportError | undefined;
const seenOccurrences = new Set<string>();
const MAX_SEEN_OCCURRENCES = 256;
let accountChangedAt = Number.NEGATIVE_INFINITY;

export function rememberUserVisibleError(error: AppError): void {
  if (error.kind === 'input') return;
  if (error.occurredAt <= accountChangedAt) return;
  try {
    const occurrence = `${error.referenceId}:${error.occurredAt}`;
    if (seenOccurrences.has(occurrence)) return;
    recent = toFeedbackReportError(error);
    seenOccurrences.add(occurrence);
    if (seenOccurrences.size > MAX_SEEN_OCCURRENCES) {
      const oldest = seenOccurrences.values().next();
      if (!oldest.done) seenOccurrences.delete(oldest.value);
    }
  } catch {}
}

export function readRecentUserVisibleError(): FeedbackReportError | undefined {
  return recent;
}

export function clearRecentUserVisibleError(): void {
  recent = undefined;
  seenOccurrences.clear();
  accountChangedAt = Date.now();
}
