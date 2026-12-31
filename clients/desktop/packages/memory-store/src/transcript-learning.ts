import { redactMemoryContent } from '@canopy/memory-consolidation/redaction';
import {
  groundedChatFacts,
  type ChatEvidence,
  type ChatExtraction,
} from '@canopy/memory-consolidation/transcript-extraction';
import {
  prepareInboxNote,
  type LocalMemoryNoteOrigin,
  type MemoryNoteSource,
  type PreparedInboxNote,
} from './store';

export { redactMemoryContent, groundedChatFacts };
export type { ChatEvidence, ChatExtraction };

/**
 * Grounds extracted chat facts against the redacted evidence and prepares
 * owner-only inbox notes ready for {@link savePreparedInboxNote}.
 */
export function renderGroundedChatNotes(input: {
  readonly evidence: readonly ChatEvidence[];
  readonly extraction: ChatExtraction;
  readonly source: MemoryNoteSource;
  readonly origin?: LocalMemoryNoteOrigin;
  readonly shouldContinue?: () => boolean;
}): PreparedInboxNote[] {
  const notes: PreparedInboxNote[] = [];
  for (const text of groundedChatFacts(input.extraction, input.evidence)) {
    if (input.shouldContinue && !input.shouldContinue()) {
      throw new Error('Chat learning deadline exceeded');
    }
    const note = prepareInboxNote({
      text,
      source: input.source,
      ...(input.origin ? { origin: input.origin } : {}),
    });
    if (note) notes.push(note);
  }
  return notes;
}
