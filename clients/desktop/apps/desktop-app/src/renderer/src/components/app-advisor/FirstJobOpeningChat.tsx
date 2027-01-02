import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { NEW_BOT_SETUP_COPY } from '@canopy/ui-app/bots';
import { ErrorBanner } from '@canopy/ui-shared/components';
import { TranscriptReadingColumn } from '@canopy/ui-shared/components/chat';
import type { JSX } from 'react';
import { ChatMessageItem } from '@/components/chat/ChatMessageItem';
import type { FirstJobOpening } from '@/stores/firstJobOpeningStore';

const NO_PENDING_QUESTIONS: [] = [];

export function FirstJobOpeningChat({
  opening: { messageId, text, startedAt, phase, retry },
}: {
  readonly opening: FirstJobOpening;
}): JSX.Element {
  const name = useOrchestratorName();
  return (
    <div
      className={`${POSTHOG_REPLAY_BLOCK_CLASS} absolute inset-0 flex flex-col`}
      data-panel-grid-loading
      data-testid="first-job-opening-chat"
      data-phase={phase}
    >
      <div className="h-9 shrink-0" />
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-2">
        <TranscriptReadingColumn>
          <div className="h-9" />
          <ChatMessageItem
            message={{
              id: messageId,
              role: 'user',
              timestamp: startedAt,
              blocks: [{ type: 'text', text }],
            }}
            chatPendingQuestions={NO_PENDING_QUESTIONS}
          />
          {retry !== undefined ? (
            <div className="pt-2">
              <ErrorBanner
                error={`Couldn't send this to ${name}.`}
                errorSource="onboarding.first_job"
                onRetry={retry}
                retrying={phase === 'retrying'}
                testId="first-job-opening-error"
              />
            </div>
          ) : (
            <p
              className="px-3 text-s fg-tertiary"
              role="status"
              data-testid="first-job-opening-status"
            >
              {phase === 'importing'
                ? 'Adding your project…'
                : NEW_BOT_SETUP_COPY.firstJobSending(name)}
            </p>
          )}
        </TranscriptReadingColumn>
      </div>
    </div>
  );
}
