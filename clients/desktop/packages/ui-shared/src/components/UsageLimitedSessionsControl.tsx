import { Stack } from '../primitives/Stack';
import { useRef, useState, type JSX } from 'react';
import { DialogModal } from '../primitives/DialogModal';
import { Button } from '../primitives/Button';
import { ListRow } from '../primitives/ListRow';
import { UsageRow } from './UsageGroup';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';

export interface UsageLimitedWaitingSession {
  id: string;
  kind: 'chat' | 'pipeline';
  title: string;
  subtitle?: string;
}

export type NonEmptyUsageLimitedWaitingSessions = readonly [
  UsageLimitedWaitingSession,
  ...UsageLimitedWaitingSession[],
];

export interface UsageLimitedSessionsControlState {
  kind: 'waiting';
  sessions: NonEmptyUsageLimitedWaitingSessions;
  resetLabel: string | null;
  onOpenSession: (session: UsageLimitedWaitingSession) => void;
}

export interface UsageLimitedSessionsControlProps {
  state: UsageLimitedSessionsControlState | { kind: 'loading' };
  testIdPrefix: string;
}

export function formatUsageLimitedWaitingTitle(count: number): string {
  return `${count} interrupted ${count === 1 ? 'session' : 'sessions'}`;
}

export function formatUsageLimitedWaitingDetail(
  resetLabel: string | null,
): string {
  return resetLabel === null
    ? 'Reset time unavailable'
    : `Limit resets at ${resetLabel}`;
}

export function usageLimitedSessionOpenLabel(
  kind: UsageLimitedWaitingSession['kind'],
): string {
  return kind === 'chat' ? 'Open chat' : 'Open pipeline';
}

export function UsageLimitedSessionsControl({
  state,
  testIdPrefix,
}: UsageLimitedSessionsControlProps): JSX.Element {
  const waiting = state.kind === 'waiting' ? state : null;
  const sessions = waiting?.sessions ?? [];
  const [chooserOpen, setChooserOpen] = useState(false);
  const firstSessionRef = useRef<HTMLButtonElement>(null);
  const [only, ...rest] = sessions;
  return (
    <>
      {waiting && only && (
        <UsageRow
          testId={`${testIdPrefix}-waiting`}
          title={formatUsageLimitedWaitingTitle(sessions.length)}
          detail={formatUsageLimitedWaitingDetail(waiting.resetLabel)}
          trailingKind="action"
          trailing={
            rest.length === 0 ? (
              <Button
                variant="secondary"
                size="compact"
                data-testid={`${testIdPrefix}-waiting-open`}
                onClick={(): void => waiting.onOpenSession(only)}
              >
                {usageLimitedSessionOpenLabel(only.kind)}
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="compact"
                data-testid={`${testIdPrefix}-waiting-view`}
                aria-haspopup="dialog"
                onClick={(): void => setChooserOpen(true)}
              >
                View…
              </Button>
            )
          }
        />
      )}
      {chooserOpen && (
        <DialogModal
          title="Waiting sessions"
          subtitle="Opening a session doesn't resume it."
          maxWidth="md"
          onClose={(): void => setChooserOpen(false)}
          trapFocus
          initialFocusRef={firstSessionRef}
          dataTestId={`${testIdPrefix}-waiting-chooser`}
        >
          <Stack as="ul" gap="tight" aria-busy={state.kind === 'loading'}>
            {sessions.map((session, index) => (
              <li key={session.id}>
                <ListRow
                  ref={index === 0 ? firstSessionRef : undefined}
                  data-testid={`${testIdPrefix}-waiting-session-${session.id}`}
                  onClick={(): void => {
                    setChooserOpen(false);
                    waiting?.onOpenSession(session);
                  }}
                  description={
                    session.subtitle ? (
                      <span className={REPLAY_MASK_CLASS}>
                        {session.subtitle}
                      </span>
                    ) : undefined
                  }
                  trailing={usageLimitedSessionOpenLabel(session.kind)}
                >
                  <span className={REPLAY_MASK_CLASS}>{session.title}</span>
                </ListRow>
              </li>
            ))}
          </Stack>
        </DialogModal>
      )}
    </>
  );
}
