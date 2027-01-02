import { useState, type JSX, type ReactNode } from 'react';
import { Notice, NoticeButton } from '@canopy/ui-shared';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { ErrorBanner, Surface } from '@canopy/ui-shared/components';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { BrowserSessionSnapshot } from '@canopy/desktop-shared/types';
import { selectBrowserHandoff, useBrowserStore } from '@/stores/browserStore';
import { useLoginScopeStore } from '@/stores/loginScopeStore';
import { usePrimaryPresentationBot } from '@/components/bots/useBotWorkspace';
import {
  inlineFailureWithMainSentence,
  type InlineFailure,
} from '@/lib/inline-app-error';
import { BrowserServerOrigin } from './BrowserServerOrigin';
import { useBrowserProfileSwitch } from './useBrowserProfileSwitch';

const KEEP_FAILED = "Couldn't keep the login for all tasks.";

function siteHost(url: string): string | null {
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    ? parsed.host
    : null;
}

interface BrowserLoginScopeNoticeProps {
  snapshot: BrowserSessionSnapshot;
  maskServer?: boolean;
}

export function BrowserLoginScopeNotice({
  snapshot,
  maskServer = false,
}: BrowserLoginScopeNoticeProps): JSX.Element | null {
  const { id: browserId, projectId, worktreeId } = snapshot;
  const handoff = useBrowserStore((s) =>
    selectBrowserHandoff(s, projectId, worktreeId),
  );
  const answered = useLoginScopeStore((s) =>
    handoff ? s.answered[handoff.handoffId] === true : false,
  );
  const kept = useLoginScopeStore((s) => s.kept[browserId]);
  const bot = usePrimaryPresentationBot(
    isBotProjectId(projectId) ? projectId : null,
  );
  const profileSwitch = useBrowserProfileSwitch(snapshot);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<InlineFailure | null>(null);

  const host = siteHost(snapshot.url);
  const waiting = handoff?.browserId === browserId;
  const title =
    host === null ? null : (
      <BrowserServerOrigin
        className="block truncate"
        title={host}
        masked={maskServer}
      >
        {`${host} needs you to log in`}
      </BrowserServerOrigin>
    );

  const outcome = profileSwitch.outcome;
  if (kept !== undefined && outcome?.kind === 'failure')
    return (
      <Section>
        <ErrorBanner
          errorSource="browser-login-scope"
          className=""
          testId="browser-login-scope-error"
          error={outcome.failure.error}
          details={outcome.failure.details}
          onDismiss={(): void => {
            profileSwitch.dismissOutcome();
            useLoginScopeStore.getState().closeKept(browserId);
          }}
        />
      </Section>
    );
  if (kept !== undefined && outcome?.kind === 'notice')
    return (
      <Section>
        <Notice
          data-testid="browser-login-scope-switch-notice"
          onDismiss={(): void => {
            profileSwitch.dismissOutcome();
            useLoginScopeStore.getState().closeKept(browserId);
          }}
        >
          {outcome.message}
        </Notice>
      </Section>
    );

  if (kept !== undefined && snapshot.profile?.selection.kind === 'named')
    return (
      <Section>
        <Notice
          data-testid="browser-login-scope-kept"
          intent="positive"
          title="Login kept for all tasks"
          onDismiss={(): void =>
            useLoginScopeStore.getState().closeKept(browserId)
          }
          dismissLabel="Close"
        >
          {kept.agentAccessRestored
            ? 'This tab now uses your Shared profile, and agents in any task can open it again. New tasks start in it too.'
            : 'This tab now uses your Shared profile. New tasks start in it, and agents in any task can open it.'}
        </Notice>
      </Section>
    );

  if (!waiting || title === null) return null;

  if (isBotProjectId(projectId))
    return (
      <Section>
        <Notice
          data-testid="browser-login-scope-bot"
          title={title}
          titleLayout="stacked"
        >
          {bot ? (
            <>
              Logins here are kept for all of{' '}
              <span className={REPLAY_MASK_CLASS}>{bot.name}</span>&apos;s
              chats.
            </>
          ) : (
            "Logins here are kept for all of this Bot's chats."
          )}
        </Notice>
      </Section>
    );

  if (answered || snapshot.profile?.selection.kind !== 'task') return null;

  const keepForThisTask = (): void => {
    useLoginScopeStore.getState().answer(handoff.handoffId);
  };
  const keepForAllTasks = (): void => {
    setSaving(true);
    setFailure(null);
    window.api.browser.profiles
      .keepForAllTasks({
        operationId: useLoginScopeStore
          .getState()
          .operationFor(handoff.handoffId),
        projectId,
        worktreeId,
      })
      .then(({ profile, agentAccessRestored }) => {
        useLoginScopeStore.getState().answer(handoff.handoffId);
        useLoginScopeStore.getState().keep(browserId, agentAccessRestored);
        profileSwitch.switchTo({
          kind: 'named',
          profileId: profile.profileId,
        });
      })
      .catch((cause: unknown) => {
        reportClientAppError(cause);
        const appError = toAppError(resolveClientAppError(cause));
        setFailure(
          appError
            ? inlineFailureWithMainSentence(appError, KEEP_FAILED)
            : { error: KEEP_FAILED },
        );
      })
      .finally(() => setSaving(false));
  };

  return (
    <Section>
      <Notice
        data-testid="browser-login-scope-prompt"
        intent="attention"
        title={title}
        titleLayout="stacked"
        actions={
          <>
            <NoticeButton
              data-testid="browser-login-scope-all"
              disabled={saving || profileSwitch.switching}
              onClick={keepForAllTasks}
            >
              Keep for all tasks
            </NoticeButton>
            <NoticeButton
              data-testid="browser-login-scope-task"
              variant="primary"
              disabled={saving || profileSwitch.switching}
              onClick={keepForThisTask}
            >
              Keep for this task
            </NoticeButton>
          </>
        }
      >
        Choose where to keep the login first. If you keep it for all tasks, new
        tasks start with it and agents in any task can use it.
      </Notice>
      {failure === null ? null : (
        <ErrorBanner
          errorSource="browser-login-scope"
          className=""
          testId="browser-login-scope-error"
          error={failure.error}
          details={failure.details}
          onDismiss={(): void => setFailure(null)}
        />
      )}
    </Section>
  );
}

function Section({ children }: { children: ReactNode }): JSX.Element {
  return (
    <Surface variant="section" boundary="bottom">
      <div className="flex flex-col gap-2 px-2 py-2">{children}</div>
    </Surface>
  );
}
