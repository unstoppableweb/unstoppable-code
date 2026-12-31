import type { JSX } from 'react';
import { TurnResumeNotice, useChatAppName } from '@canopy/ui-shared/components';
import { brandText } from '@/lib/brand';
import { resumeEffectDisclosure } from '@/lib/usage-limit/interrupted-work-copy';
import type { InterruptedTurnResumePromptKind } from '@/stores/chat/interrupted-turn-resume';

export interface InterruptedTurnResumeNoticeProps {
  promptKind?: InterruptedTurnResumePromptKind;
  resumesAutomaticMessage?: boolean;
  busy: boolean;
  error?: string;
  onResume: () => void;
  onDismiss: () => void;
}

export function InterruptedTurnResumeNotice({
  promptKind,
  resumesAutomaticMessage = false,
  busy,
  error,
  onResume,
  onDismiss,
}: InterruptedTurnResumeNoticeProps): JSX.Element {
  const appName = useChatAppName() ?? brandText.appName;
  const message =
    resumeEffectDisclosure([
      {
        session: {
          kind: 'chat',
          worktreeId: '',
          ...(promptKind ? { resumePromptKind: promptKind } : {}),
          resumesAutomaticMessage,
        },
      },
    ]) ?? '';
  return (
    <TurnResumeNotice
      intent="attention"
      title={`${appName} closed before this chat finished`}
      message={message}
      resumeLabel="Resume chat"
      busy={busy}
      busyLabel="Resuming…"
      onResume={onResume}
      onDismiss={onDismiss}
      data-testid="interrupted-turn-resume"
      {...(error ? { error } : {})}
    />
  );
}
