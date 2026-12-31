import { useState, type JSX } from 'react';
import {
  Button,
  ConfirmDialog,
  EmptyState,
  EmptyStateRow,
  ErrorBanner,
  ErrorState,
  Notice,
  NoticeButton,
  ToastCardNotice,
  ToastNotice,
  ToastStack,
  type NoticeIntent,
  type NoticeShape,
  type ToastStackItem,
} from '@canopy/ui-shared/components';
import { ChatIcon, SearchIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  SpecimenCell,
  SpecimenGrid,
  SpecimenPanel,
} from './componentsLabParts';
import {
  INFO_TOAST_LIFETIME_MS,
  toastStackLifetimeMs,
} from '@canopy/ui-shared/lib';
import {
  attachOperationRetryAdvice,
  createAppError,
  type AppError,
  type OperationRetryAdvice,
} from '@canopy/protocol/app-errors';

const INTENTS: readonly {
  intent: NoticeIntent;
  title: string;
  body: string;
}[] = [
  {
    intent: 'neutral',
    title: 'Catching up',
    body: 'Older messages load as you scroll.',
  },
  {
    intent: 'attention',
    title: 'Codex usage limit reached',
    body: 'Chats resume at 4:00 PM, or switch to another model now.',
  },
  {
    intent: 'destructive',
    title: 'Couldn’t push the branch',
    body: 'The remote rejected the update.',
  },
  {
    intent: 'positive',
    title: 'Pull request opened',
    body: 'Reviewers were notified.',
  },
];

const LONG_PATH_BODY =
  'Branch "sam/thinking-lightbulb-restore" is already checked out at /Users/sam/.unstoppable-code/workspaces/canopy/worktrees/sloth';

const SHAPES: readonly NoticeShape[] = ['default', 'composer', 'settings'];

const noop = (): void => undefined;

const WAIT_SPECIMEN_DELAY_MS = 60 * 60 * 1000;

function useLabOperationFailure(
  shape: 'defect' | 'wait',
  advice: OperationRetryAdvice | undefined,
): AppError {
  const [error] = useState(() => {
    const created =
      shape === 'wait'
        ? createAppError('external.rate_limited', {
            retryAt: Date.now() + WAIT_SPECIMEN_DELAY_MS,
          })
        : createAppError('app.unexpected');
    attachOperationRetryAdvice(created, advice);
    return created;
  });
  return error;
}

function LabOperationFailureCell({
  label,
  testId,
  error,
}: {
  label: string;
  testId: string;
  error: AppError;
}): JSX.Element {
  return (
    <SpecimenCell label={label} wide>
      <div className="w-full" data-testid={testId}>
        <ErrorBanner
          errorSource={`preview-${testId}`}
          error={error}
          onRetry={noop}
          errorRecordingDisabled
        />
      </div>
    </SpecimenCell>
  );
}

export function NoticeSpecimen(): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel title="Intents" hint="Title, then message">
        {INTENTS.map(({ intent, title, body }) => (
          <SpecimenCell key={intent} label={intent} wide>
            <div className="w-full">
              <Notice
                errorSource="preview-components-lab-feedback-title"
                intent={intent}
                title={title}
                role="none"
              >
                {body}
              </Notice>
            </div>
          </SpecimenCell>
        ))}
      </SpecimenPanel>
      <SpecimenPanel title="Actions, dismiss and detail">
        <SpecimenCell label="Trailing actions (primary last) and dismiss" wide>
          <div className="w-full">
            <Notice
              intent="attention"
              title="Sending paused"
              role="none"
              onDismiss={noop}
              actions={
                <>
                  <NoticeButton variant="secondary">Edit</NoticeButton>
                  <NoticeButton variant="primary">Send now</NoticeButton>
                </>
              }
            >
              Three messages are queued.
            </Notice>
          </div>
        </SpecimenCell>
        <SpecimenCell label='actionsPlacement="below" (three or more)' wide>
          <div className="w-full">
            <Notice
              errorSource="preview-components-lab-feedback"
              intent="destructive"
              title="Login expired"
              role="none"
              actionsPlacement="below"
              actions={
                <>
                  <NoticeButton variant="secondary">Copy details</NoticeButton>
                  <NoticeButton variant="secondary">
                    Open organizations
                  </NoticeButton>
                  <NoticeButton variant="primary">Log in</NoticeButton>
                </>
              }
            >
              Log in again to keep syncing this workspace.
            </Notice>
          </div>
        </SpecimenCell>
        <SpecimenCell label="With detail, no icon" wide>
          <div className="w-full">
            <Notice
              intent="neutral"
              icon={null}
              role="none"
              detail="Couldn’t schedule the resume."
            >
              Resumes when the limit resets.
            </Notice>
          </div>
        </SpecimenCell>
        <SpecimenCell label="Static, announced detail" wide>
          <div className="w-full">
            <Notice
              intent="neutral"
              role="none"
              detail="Couldn’t run it now."
              announceDetail
            >
              Runs every weekday at 9:00.
            </Notice>
          </div>
        </SpecimenCell>
      </SpecimenPanel>
      <SpecimenPanel title="Shapes">
        {SHAPES.map((shape) => (
          <SpecimenCell key={shape} label={shape} wide>
            <div className="w-full">
              <Notice
                intent="attention"
                shape={shape}
                title="Plan ready"
                role="none"
                actions={<NoticeButton variant="primary">Review</NoticeButton>}
              >
                Open it to approve or edit.
              </Notice>
            </div>
          </SpecimenCell>
        ))}
      </SpecimenPanel>
    </div>
  );
}

interface LabToast extends ToastStackItem {
  readonly title: string;
  readonly body: string;
}

export function ToastSpecimen(): JSX.Element {
  const [toasts, setToasts] = useState<readonly LabToast[]>([]);
  const [condition, setCondition] = useState<'off' | 'fixed' | 'dismissible'>(
    'off',
  );
  const [serviceDown, setServiceDown] = useState(false);
  const push = (intent: NoticeIntent, longPath = false): void => {
    const sample = INTENTS.find((item) => item.intent === intent);
    if (!sample) return;
    setToasts((current) => [
      ...current,
      {
        id: `${intent}-${Date.now()}`,
        intent,
        timeoutMs: toastStackLifetimeMs(intent, INFO_TOAST_LIFETIME_MS),
        title: sample.title,
        body: longPath ? LONG_PATH_BODY : sample.body,
      },
    ]);
  };
  const close = (id: string): void =>
    setToasts((current) => current.filter((toast) => toast.id !== id));
  return (
    <SpecimenPanel>
      <SpecimenCell
        label="Live: toasts stack in the bottom-right corner, three cards at most"
        wide
      >
        {INTENTS.map(({ intent }) => (
          <Button
            key={intent}
            size="compact"
            onClick={(): void => push(intent)}
          >
            Show {intent}
          </Button>
        ))}
        <Button size="compact" onClick={(): void => push('destructive', true)}>
          Show a long path
        </Button>
      </SpecimenCell>
      <SpecimenCell
        label="Live: a condition card is never hidden by the limit. Toasts use the slots left, the newest always shows, and hover or focus spreads the stack to a condition under them"
        wide
      >
        <Button
          size="compact"
          onClick={(): void => setCondition('dismissible')}
        >
          Show a condition that can be dismissed
        </Button>
        <Button size="compact" onClick={(): void => setCondition('fixed')}>
          Show a condition that stays
        </Button>
        <Button size="compact" onClick={(): void => setCondition('off')}>
          Clear the condition
        </Button>
        <Button
          size="compact"
          onClick={(): void => setServiceDown((shown) => !shown)}
        >
          {serviceDown ? 'Clear the second condition' : 'Show a second one'}
        </Button>
      </SpecimenCell>
      <ToastStack
        toasts={toasts}
        placement="bottom-right"
        onClose={close}
        notices={
          <>
            {condition === 'off' ? null : (
              <ToastCardNotice
                intent="attention"
                title="Some workspace changes are blocked"
                {...(condition === 'dismissible'
                  ? { onDismiss: (): void => setCondition('off') }
                  : {})}
                actions={<Button size="sm">Restart for recovery</Button>}
              >
                <p>
                  Restart for recovery to inspect the records and choose what to
                  do.
                </p>
                <p>Copy details lists 3 items.</p>
              </ToastCardNotice>
            )}
            {serviceDown ? (
              <ToastCardNotice
                intent="attention"
                title="Background service is not running"
                onDismiss={(): void => setServiceDown(false)}
                actions={
                  <Button variant="primary" size="sm">
                    Try again
                  </Button>
                }
              >
                <p>Chats and workflows are paused until it starts.</p>
              </ToastCardNotice>
            ) : null}
          </>
        }
        renderToast={(toast): JSX.Element => (
          <ToastNotice
            intent={toast.intent}
            title={toast.title}
            text={toast.body}
            onDismiss={(): void => close(toast.id)}
          />
        )}
      />
    </SpecimenPanel>
  );
}

export function FailureSpecimen(): JSX.Element {
  const [retrying, setRetrying] = useState(false);
  const unadvised = useLabOperationFailure('defect', undefined);
  const neverRetry = useLabOperationFailure('defect', { retry: 'never' });
  const effectsUnknown = useLabOperationFailure('defect', {
    retry: 'same_request',
    effects: 'unknown',
  });
  const waitUnadvised = useLabOperationFailure('wait', undefined);
  const waitNeverRetry = useLabOperationFailure('wait', { retry: 'never' });
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel
        title="ErrorBanner"
        hint="A failure inside a page or panel"
      >
        <SpecimenCell label="Message only" wide>
          <div className="w-full">
            <ErrorBanner
              errorSource="preview-failure-repository-read-only"
              error="The repository is archived and read-only."
            />
          </div>
        </SpecimenCell>
        <SpecimenCell
          label="Try again switches to a spinner and keeps its width"
          wide
        >
          <div className="w-full">
            <ErrorBanner
              errorSource="preview-failure-skills-load"
              error="Couldn’t load skills."
              onRetry={(): void => setRetrying(true)}
              retrying={retrying}
            />
          </div>
        </SpecimenCell>
        <SpecimenCell label="With details to copy" wide>
          <div className="w-full">
            <ErrorBanner
              errorSource="preview-failure-settings-save"
              error="Couldn’t save the settings."
              details="EACCES: permission denied, open settings.json"
            />
          </div>
        </SpecimenCell>
      </SpecimenPanel>
      <SpecimenPanel
        title="ErrorBanner with an AppError"
        hint="Each passes onRetry; the failed operation’s retry advice decides whether Try again shows"
      >
        <LabOperationFailureCell
          label="Defect without operation advice: Try again"
          testId="lab-failure-defect-unadvised"
          error={unadvised}
        />
        <LabOperationFailureCell
          label="Defect the operation says never to retry: no Try again"
          testId="lab-failure-defect-never-retry"
          error={neverRetry}
        />
        <LabOperationFailureCell
          label="Defect whose effects the operation doesn’t know: no Try again"
          testId="lab-failure-defect-effects-unknown"
          error={effectsUnknown}
        />
        <LabOperationFailureCell
          label="Wait without operation advice: the time, then Try again"
          testId="lab-failure-wait-unadvised"
          error={waitUnadvised}
        />
        <LabOperationFailureCell
          label="Wait the operation says never to retry: no time, no Try again"
          testId="lab-failure-wait-never-retry"
          error={waitNeverRetry}
        />
      </SpecimenPanel>
      <SpecimenPanel title="ErrorState" hint="The whole panel failed">
        <ErrorState
          message="Couldn’t load pull requests."
          details="GraphQL: rate limit exceeded"
          onRetry={noop}
          space="panel"
        />
      </SpecimenPanel>
      <SpecimenPanel title="EmptyState and EmptyStateRow">
        <SpecimenGrid min={260}>
          <SpecimenCell label="With icon and action">
            <EmptyState
              icon={<ChatIcon size="2xl" />}
              title="No chats yet"
              subtitle="Start one from the composer."
              action={<Button size="compact">New chat</Button>}
            />
          </SpecimenCell>
          <SpecimenCell label='tone="quiet"'>
            <EmptyState
              icon={<SearchIcon size="2xl" />}
              title="No results for “deploy”"
              tone="quiet"
            />
          </SpecimenCell>
          <SpecimenCell label="EmptyStateRow, inside a card or menu">
            <EmptyStateRow title="No teams yet" />
          </SpecimenCell>
        </SpecimenGrid>
      </SpecimenPanel>
    </div>
  );
}

type ConfirmCase = 'none' | 'plain' | 'destructive' | 'busy' | 'error';

export function ConfirmDialogSpecimen(): JSX.Element {
  const [open, setOpen] = useState<ConfirmCase>('none');
  const close = (): void => setOpen('none');
  return (
    <SpecimenPanel>
      <SpecimenCell label="Live: each opens the real ConfirmDialog" wide>
        <Button size="compact" onClick={(): void => setOpen('plain')}>
          Confirm
        </Button>
        <Button size="compact" onClick={(): void => setOpen('destructive')}>
          Destructive
        </Button>
        <Button size="compact" onClick={(): void => setOpen('busy')}>
          Busy
        </Button>
        <Button size="compact" onClick={(): void => setOpen('error')}>
          With error
        </Button>
      </SpecimenCell>
      {open === 'none' ? null : (
        <ConfirmDialog
          title={
            open === 'destructive' ? 'Delete this worktree?' : 'Archive chat?'
          }
          message={
            open === 'destructive'
              ? 'Uncommitted changes in it are lost.'
              : 'You can find it again under Archived.'
          }
          confirmLabel={open === 'destructive' ? 'Delete' : 'Archive'}
          busyLabel="Archiving…"
          busy={open === 'busy'}
          destructive={open === 'destructive'}
          errorMessage={
            open === 'error' ? 'Couldn’t archive the chat.' : undefined
          }
          errorRecordingDisabled
          errorDetails={open === 'error' ? 'ENOENT: chat index' : undefined}
          onConfirm={close}
          onCancel={close}
        />
      )}
    </SpecimenPanel>
  );
}
