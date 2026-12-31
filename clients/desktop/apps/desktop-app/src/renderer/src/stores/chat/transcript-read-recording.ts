import type {
  ChatInterestChatRef,
  ChatStateChange,
} from '@canopy/desktop-shared/types';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import { applyCanonicalChanges } from './canonical-changes';
import type { ChatTab } from './types';

export interface TranscriptReadRecording {
  readonly target: ChatInterestChatRef;
  generation: number;
  changes: Array<{ revision: number; changes: ChatStateChange[] }>;
}

export const transcriptReadRecordings = new Set<TranscriptReadRecording>();

export function startTranscriptReadRecording(
  target: ChatInterestChatRef,
): TranscriptReadRecording {
  const recording: TranscriptReadRecording = {
    target,
    generation: 0,
    changes: [],
  };
  transcriptReadRecordings.add(recording);
  return recording;
}

registerPairedTeardown('transcript read recordings', (drops) => {
  for (const recording of Array.from(transcriptReadRecordings))
    if (drops(recording.target.projectId)) {
      recording.generation += 1;
      recording.changes = [];
      transcriptReadRecordings.delete(recording);
    }
});

export function recordingCompletesPage(
  recording: TranscriptReadRecording,
  page: TranscriptPage,
  startedAt: number | undefined,
  current: ChatTab,
): boolean {
  if (recording.generation !== 0) return false;
  if (startedAt !== undefined && page.transcriptRevision < startedAt)
    return false;
  const currentRevision = current.transcript?.transcriptRevision;
  return (
    currentRevision === undefined ||
    page.transcriptRevision >= currentRevision ||
    recording.changes.some((entry) => entry.revision === currentRevision)
  );
}

export function replayRecordedChanges(
  installed: ChatTab,
  current: ChatTab,
  page: TranscriptPage,
  recording: TranscriptReadRecording,
): ChatTab {
  const changes = recording.changes.flatMap((entry) =>
    entry.revision > page.transcriptRevision ? entry.changes : [],
  );
  const projection = applyCanonicalChanges(
    {
      chatState: { tabs: [installed], activeTabId: installed.id },
      archives: [],
      runtimeByChatId: {},
      pendingQuestions: {},
    },
    changes,
    recording.target,
  );
  const next = projection.chatState.tabs[0];
  next.currentTodos = current.currentTodos;
  next.currentTaskTodos = current.currentTaskTodos;
  return next;
}
