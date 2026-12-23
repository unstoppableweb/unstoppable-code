'use client';

import { CodeBlock } from '@canopy/ui-shared/primitives/CodeBlock';
// ---------------------------------------------------------------------------
// The notices above a repository worktree chat's composer (REG-3022 C7).
//
// A worktree's archive, recovery and setup are durable server jobs; the page
// reads where each stands off the worktree DTO (`useCloudWorktreeLifecycle`)
// and every chat on that worktree, or its empty composer when it has none,
// shows the same notice:
//
// - `cloud-worktree-archive-running`: an archive still running before
//   teardown, which can still be stopped by keeping the worktree.
// - `cloud-worktree-checkpoint-blocked`: an archive paused on a choice. It
//   shows the block's own message and exactly the choices the block offers,
//   what was saved and when, the billable wake when offered, and what
//   archiving without saving gives up.
// - `cloud-worktree-recovery`: a failed checkout (Retry setup), a lost
//   environment (rebuild from an explicitly chosen source), a rebuild running
//   or blocked, and a restored worktree whose check waits for an explicit,
//   billable wake.
//
// The project archive that waits on unarchived worktrees has its own notice,
// `cloud-project-archive-pending`.
//
// Script progress, logs, and Run/Stop use the shared Scripts section.
// These recovery notices are web-only: the desktop has no remote checkpoint or environment to recover.
// Its nearest counterpart, the teardown-failure dialog, reports a local
// script's output at removal time; these notices are durable server state a
// reload rebuilds, so they are not shared (see docs/parity/registry.yaml).
// ---------------------------------------------------------------------------

import { useState, type JSX, type ReactNode } from 'react';
import {
  CopyDetailsButton,
  Disclosure,
  Notice,
  NoticeButton,
  retainedMessageCopy,
} from '@canopy/ui-shared/components';
import {
  CreditsNotice,
  creditsNoticePaymentOwner,
  useCreditsPurchase,
} from '@canopy/ui-app/credits';
import { useGuestGate } from '@/components/guest-gate';
import { recordPaidSendAction } from '@/lib/paid-send-telemetry';
import { useCloudCreditPurchase } from '@/components/remote-control/panels/use-cloud-credit-purchase';
import {
  BUY_CREDITS_SIGN_IN_PROMPT,
  MOVE_MODEL_FAILED,
} from './CloudCreditRecoveryNotice';
import {
  cloudPromptOwner,
  useCloudProviderChoice,
  type CloudProviderChoiceInput,
} from './provider-choice/useCloudProviderChoice';
import type { OwnSourceModel } from './provider-choice/web-own-sources';
import type {
  CloudWorktreeArchiveChoiceName,
  CloudWorktreeRecoverSourceName,
  CloudWorktreeRecoveryChoiceName,
} from '@/lib/cloud/cloud-worktree-lifecycle-contracts';
import {
  cloudWorktreeArchiveCheckpoint,
  cloudWorktreeRecoverSources,
  cloudWorktreeRecoveryChoices,
  latestCloudWorktreeCheckpointMs,
  orderedCloudWorktreeArchiveChoices,
  recommendedCloudWorktreeArchiveChoice,
} from '@/lib/cloud-client/cloud-worktree-lifecycle';
import {
  CLOUD_WORKTREE_MULTI_REPOSITORY_RECOVERY_UNSUPPORTED_MESSAGE,
  CLOUD_WORKTREE_NOTICE_COPY,
  cloudWorktreeArchiveChoiceLabel,
} from './cloud-worktree-presentation';
import type { CloudWorktreeAttention } from './use-cloud-worktree-lifecycle';
import type { CloudProjectArchiveBlock } from './use-cloud-project-archive-block';

/** What a worktree notice can ask the page to do. */
export interface CloudWorktreeNoticeActions {
  readonly chooseWorktreeArchive: (
    worktreeLocalId: string,
    choice: CloudWorktreeArchiveChoiceName,
  ) => Promise<void>;
  readonly recoverWorktree: (
    worktreeLocalId: string,
    source: CloudWorktreeRecoverSourceName,
  ) => Promise<void>;
  readonly chooseWorktreeRecovery: (
    worktreeLocalId: string,
    choice: CloudWorktreeRecoveryChoiceName,
  ) => Promise<void>;
  readonly verifyWorktree: (worktreeLocalId: string) => Promise<void>;
  readonly retryWorktreeSetup: (
    worktreeLocalId: string,
    repositoryId?: string,
  ) => Promise<void>;
}

export function CloudHeldFirstMessageKeyNotice({
  message,
  settings,
  retry,
}: {
  readonly message: string;
  readonly settings:
    | { readonly label: string; readonly open: () => void }
    | undefined;
  readonly retry: () => Promise<void>;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const tryAgain = async (): Promise<void> => {
    setBusy(true);
    setError(undefined);
    try {
      await retry();
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : 'Could not send your message.',
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Notice
      intent="attention"
      title="Your first message is saved."
      detail={error}
      actions={
        <>
          {settings && (
            <NoticeButton
              variant="secondary"
              disabled={busy}
              onClick={settings.open}
            >
              {settings.label}
            </NoticeButton>
          )}
          <NoticeButton
            variant="primary"
            busy={busy}
            onClick={() => void tryAgain()}
          >
            Try again
          </NoticeButton>
        </>
      }
    >
      {message}
    </Notice>
  );
}

/**
 * The server retains this message; Retry advances its existing worktree. The
 * shared AI Credits notice offers the purchase for the project's owner beside
 * Try again, or tells an organization member to ask its admin. A checkout
 * that completes or closes re-reads funding; once funded only Try again
 * remains, and nothing retries on its own.
 */
export function CloudHeldFirstMessageCreditNotice({
  worktreeLocalId,
  workspaceLocalId,
  actions,
  busy,
  ownSources,
}: {
  readonly worktreeLocalId: string;
  /** The worktree's project, whose owner pays for its work. */
  readonly workspaceLocalId: string | undefined;
  readonly actions: CloudWorktreeNoticeActions;
  readonly busy: boolean;
  /**
   * The person's own keys and gateway (CAN-7502). `moveToModel` moves the
   * held message's chat onto a row's model; Try again then sends it there.
   */
  readonly ownSources?: Pick<
    CloudProviderChoiceInput,
    'catalog' | 'chatModel' | 'modelLabel' | 'onKeyConnected'
  > & {
    readonly moveToModel: (model: OwnSourceModel) => Promise<boolean>;
  };
}): JSX.Element {
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The raw retry failure, offered through Copy details and never shown.
  const [errorDetails, setErrorDetails] = useState<string | null>(null);
  const failMove = (): void => {
    setError(MOVE_MODEL_FAILED);
    setErrorDetails(null);
  };
  const guestGate = useGuestGate();
  const credits = useCloudCreditPurchase(true, workspaceLocalId);
  const checkout = {
    accountKey: guestGate.accountKey,
    onComplete: credits.refresh,
    onClose: credits.refresh,
  };
  // Provider choice (CAN-6860): the credits row of the list runs the same
  // inline checkout the notice's own button used to, for the work's owner.
  const paymentOwner = creditsNoticePaymentOwner(credits.owner);
  const purchase = useCreditsPurchase(paymentOwner);
  const signInToBuy = (): void => {
    guestGate.interceptSignIn(BUY_CREDITS_SIGN_IN_PROMPT);
  };
  const providerChoice = useCloudProviderChoice({
    condition: 'queued_held',
    viewer: guestGate.isGuest ? 'guest' : 'signed-in',
    owner: cloudPromptOwner(credits.owner),
    billingEnabled: credits.canPurchase,
    // Without a wallet to pay (an organization whose id is missing), a
    // signed-in viewer can't start a purchase, as `CreditsNotice` reads it.
    purchaseMode: paymentOwner === null ? 'unavailable' : purchase.mode,
    onBuy: (): void => {
      purchase.start(
        { kind: 'top-up', reason: 'credits', source: 'banner' },
        checkout,
      );
    },
    onSignInToBuy: signInToBuy,
    // A key can fund the message only while the own-key allowance can pay.
    ...(ownSources === undefined || !credits.ownSourcesCanFund
      ? {}
      : {
          catalog: ownSources.catalog,
          ...(ownSources.chatModel !== undefined
            ? { chatModel: ownSources.chatModel }
            : {}),
          ...(ownSources.modelLabel !== undefined
            ? { modelLabel: ownSources.modelLabel }
            : {}),
          ...(ownSources.onKeyConnected !== undefined
            ? { onKeyConnected: ownSources.onKeyConnected }
            : {}),
          onUseModel: (model: OwnSourceModel): void => {
            void ownSources.moveToModel(model).then((moved) => {
              if (moved) void retry();
              else failMove();
            }, failMove);
          },
        }),
  });
  // Provider choice (CAN-6860) only where a row other than credits can be
  // used; otherwise the notice offers its own purchase, to a viewer who can
  // buy for this owner (a guest signs in first).
  const offerProviderChoice = providerChoice.available;
  const creditsPrimary = providerChoice.choices.current?.creditsPrompt?.primary;
  const funded = credits.funded === true;
  const canBuy =
    !offerProviderChoice &&
    !funded &&
    (creditsPrimary === 'buy' || creditsPrimary === 'sign-in');
  async function retry(): Promise<void> {
    setRetrying(true);
    setError(null);
    setErrorDetails(null);
    try {
      await actions.retryWorktreeSetup(worktreeLocalId);
    } catch (failure) {
      setError("Couldn't send your message.");
      setErrorDetails(failure instanceof Error ? failure.message : null);
    } finally {
      setRetrying(false);
    }
  }
  return (
    <>
      <CreditsNotice
        condition="queued_held"
        owner={credits.owner}
        placement="composer"
        viewer={guestGate.isGuest ? 'guest' : 'signed-in'}
        // The recovery read's `canPurchase` is the billing flag and, for an
        // organization, whether this user funds its pool.
        billingEnabled={credits.canPurchase}
        purchase={{
          kind: 'shared',
          testId: 'cloud-held-first-message-buy',
          onSignIn: signInToBuy,
          intent: { kind: 'top-up', reason: 'credits', source: 'banner' },
          checkout,
        }}
        // Funded since the hold: only Try again remains, with no ask-an-admin
        // line either.
        purchaseNeeded={!funded}
        {...(funded ? { contactAdmin: false } : {})}
        {...(offerProviderChoice
          ? {
              providerChoice: providerChoice.notice(
                'cloud-held-first-message-provider-choice',
              ),
            }
          : {})}
        // A cloud chat's work could run on the desktop app instead.
        desktopAlternative
        onDesktopAlternative={(): void =>
          recordPaidSendAction({
            name: 'paid_send:desktop_doorway',
            payload: { placement: 'notice' },
          })
        }
        {...(error === null ? {} : { detail: error })}
        data-testid="cloud-held-first-message-credits"
        secondaryAction={
          <>
            {error !== null && errorDetails !== null ? (
              <CopyDetailsButton details={errorDetails} />
            ) : null}
            <NoticeButton
              data-testid="cloud-held-first-message-retry"
              disabled={busy || retrying}
              onClick={(): void => {
                void retry();
              }}
            >
              Try again
            </NoticeButton>
          </>
        }
      >
        {/* Without a purchase on the notice, the line only says it's saved. */}
        {retainedMessageCopy('first', { canBuy })}
      </CreditsNotice>
      {providerChoice.dialog}
      {providerChoice.gatewayDialog}
    </>
  );
}

const savedAtFormatter = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/** When a checkpoint was saved, as a machine-readable `<time>`. */
function SavedAt({ ms }: { readonly ms: number }): JSX.Element {
  return (
    <time dateTime={new Date(ms).toISOString()}>
      {savedAtFormatter.format(ms)}
    </time>
  );
}

/** Three or more actions get their own row; fewer ride the message row. */
function placementFor(count: number): 'below' | 'trailing' {
  return count >= 3 ? 'below' : 'trailing';
}

function CheckpointBlockedNotice({
  attention,
  actions,
}: {
  readonly attention: CloudWorktreeAttention;
  readonly actions: CloudWorktreeNoticeActions;
}): JSX.Element | null {
  const { worktree, worktreeLocalId, archiveMode, busy, error } = attention;
  // Archiving without saving is irreversible: it asks first (R83).
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const block = worktree.archive?.block;
  if (block == null) return null;
  const copy = CLOUD_WORKTREE_NOTICE_COPY;
  const pushed =
    cloudWorktreeRecoverSources(worktree).includes('pushed-branch');
  const multiRepo = worktree.repositories.length > 1;
  const checkpoint = cloudWorktreeArchiveCheckpoint(worktree, block);
  const choices = orderedCloudWorktreeArchiveChoices(block);
  const recommended = recommendedCloudWorktreeArchiveChoice(block);
  const savedAt =
    checkpoint.recordedAtMs === null ? null : (
      <SavedAt ms={checkpoint.recordedAtMs} />
    );
  const saved: ReactNode =
    checkpoint.kind === 'saved-now' ? (
      <>
        {copy.archiveCheckpoint.savedNowPrefix} {savedAt}.
      </>
    ) : checkpoint.kind === 'older' ? (
      <>
        {copy.archiveCheckpoint.olderPrefix} {savedAt}
        {copy.archiveCheckpoint.olderSuffix}
      </>
    ) : (
      copy.archiveCheckpoint.none
    );
  const discard: string | null = !choices.includes('discard')
    ? null
    : savedAt === null
      ? copy.discardNoCheckpoint(archiveMode, pushed, multiRepo)
      : copy.discardSinceCheckpoint(archiveMode, pushed, multiRepo);
  const wake = choices.includes('wake') ? copy.wakeBilling : null;
  if (confirmingDiscard && choices.includes('discard')) {
    return (
      <Notice
        errorSource="cloud-worktree-checkpoint-blocked"
        intent="destructive"
        data-testid="cloud-worktree-checkpoint-blocked"
        detail={error ?? undefined}
        actions={
          <>
            <NoticeButton
              data-testid="cloud-worktree-archive-discard-back"
              disabled={busy}
              onClick={(): void => setConfirmingDiscard(false)}
            >
              {copy.discardBack}
            </NoticeButton>
            <NoticeButton
              data-testid="cloud-worktree-archive-discard-confirm"
              variant="secondary"
              disabled={busy}
              onClick={(): void => {
                setConfirmingDiscard(false);
                void actions.chooseWorktreeArchive(worktreeLocalId, 'discard');
              }}
            >
              {cloudWorktreeArchiveChoiceLabel('discard', archiveMode)}
            </NoticeButton>
          </>
        }
      >
        <span data-testid="cloud-worktree-archive-discard-message">
          {copy.discardConfirm(archiveMode)}{' '}
          {copy.discardRebuildFrom(savedAt !== null, pushed, multiRepo)}
        </span>
      </Notice>
    );
  }
  return (
    <Notice
      intent="attention"
      data-testid="cloud-worktree-checkpoint-blocked"
      actionsPlacement={placementFor(choices.length)}
      detail={error ?? undefined}
      actions={choices.map((choice) => (
        <NoticeButton
          key={choice}
          data-testid={`cloud-worktree-archive-choice-${choice}`}
          variant={choice === recommended ? 'primary' : 'secondary'}
          disabled={busy}
          onClick={(): void => {
            if (choice === 'discard') setConfirmingDiscard(true);
            else void actions.chooseWorktreeArchive(worktreeLocalId, choice);
          }}
        >
          {cloudWorktreeArchiveChoiceLabel(choice, archiveMode)}
        </NoticeButton>
      ))}
    >
      {block.message}{' '}
      <span data-testid="cloud-worktree-archive-checkpoint">{saved}</span>
      {discard === null && wake === null ? null : (
        <>
          {' '}
          <span data-testid="cloud-worktree-archive-disclosure">
            {wake}
            {wake !== null && discard !== null ? ' ' : null}
            {discard}
          </span>
        </>
      )}
    </Notice>
  );
}

interface RecoveryAction {
  readonly key: string;
  readonly testId: string;
  readonly label: string;
  readonly primary: boolean;
  readonly run: () => Promise<void>;
}

/** The message, disclosure and actions of a recovery notice, by kind. */
function recoveryContent(
  attention: CloudWorktreeAttention,
  actions: CloudWorktreeNoticeActions,
): {
  readonly message: ReactNode;
  readonly disclosure: ReactNode;
  readonly actions: readonly RecoveryAction[];
} | null {
  const { worktree, worktreeLocalId } = attention;
  const copy = CLOUD_WORKTREE_NOTICE_COPY;
  const cancelRebuild: RecoveryAction = {
    key: 'cancel',
    testId: 'cloud-worktree-recovery-choice-cancel',
    label: copy.recoveryChoice.cancel,
    primary: false,
    run: () => actions.chooseWorktreeRecovery(worktreeLocalId, 'cancel'),
  };
  switch (attention.kind) {
    case 'setup-blocked':
      return {
        message:
          "Setup couldn't be verified. Chat is paused to protect this worktree.",
        disclosure: null,
        actions: [],
      };
    case 'setup-running':
    case 'setup-warning':
      return null;
    case 'setup-failed':
      return {
        message: copy.setupFailed,
        disclosure: null,
        actions: [
          {
            key: 'retry-setup',
            testId: 'cloud-worktree-recovery-retry-setup',
            label: copy.retrySetup,
            primary: true,
            run: () => {
              // Aggregate failure selects the first failed receipt in mount order.
              const failedRepository = worktree.repositories.find(
                (repository) =>
                  repository.setup?.status === 'failed' &&
                  !repository.setup.manual,
              );
              return failedRepository === undefined
                ? actions.retryWorktreeSetup(worktreeLocalId)
                : actions.retryWorktreeSetup(
                    worktreeLocalId,
                    failedRepository.externalId,
                  );
            },
          },
        ],
      };
    case 'recovery-needed': {
      // A rebuild restores one repository (REG-3023): the server refuses a
      // multi-repo one, so the notice says so and offers no rebuild.
      if (worktree.repositories.length > 1) {
        return {
          message: copy.recoveryNeeded,
          disclosure:
            CLOUD_WORKTREE_MULTI_REPOSITORY_RECOVERY_UNSUPPORTED_MESSAGE,
          actions: [],
        };
      }
      const sources = cloudWorktreeRecoverSources(worktree);
      const savedAtMs = sources.includes('checkpoint')
        ? latestCloudWorktreeCheckpointMs(worktree)
        : null;
      const pushed = sources.includes('pushed-branch');
      return {
        message: copy.recoveryNeeded,
        disclosure:
          savedAtMs === null ? (
            copy.recoverWithoutCheckpoint(pushed)
          ) : (
            <>
              {copy.recoverWithCheckpointPrefix} <SavedAt ms={savedAtMs} />
              {copy.recoverWithCheckpointTail(pushed)}
            </>
          ),
        // The alternatives first, the saved checkpoint (when any) last.
        actions: [...sources].reverse().map((source) => ({
          key: source,
          testId: `cloud-worktree-recovery-source-${source}`,
          label: copy.recoverSource[source],
          primary: source === 'checkpoint',
          run: () => actions.recoverWorktree(worktreeLocalId, source),
        })),
      };
    }
    case 'recovery-running':
      return {
        message: copy.recoveryRunning,
        disclosure: null,
        actions: [cancelRebuild],
      };
    case 'recovery-blocked': {
      const block = worktree.recovery?.block;
      if (block == null) return null;
      return {
        message: block.message,
        disclosure: null,
        actions: cloudWorktreeRecoveryChoices(block).map((choice) =>
          choice === 'cancel'
            ? cancelRebuild
            : {
                key: 'retry',
                testId: 'cloud-worktree-recovery-choice-retry',
                label: copy.recoveryChoice.retry,
                primary: true,
                run: () =>
                  actions.chooseWorktreeRecovery(worktreeLocalId, 'retry'),
              },
        ),
      };
    }
    case 'verification-deferred':
      return {
        message: copy.verificationDeferred,
        disclosure: copy.wakeBilling,
        actions: [
          {
            key: 'verify',
            testId: 'cloud-worktree-recovery-verify',
            label: copy.verifyAction,
            primary: true,
            run: () => actions.verifyWorktree(worktreeLocalId),
          },
        ],
      };
    default:
      return null;
  }
}

function RecoveryNotice({
  attention,
  actions,
}: {
  readonly attention: CloudWorktreeAttention;
  readonly actions: CloudWorktreeNoticeActions;
}): JSX.Element | null {
  const content = recoveryContent(attention, actions);
  if (content === null) return null;
  return (
    <Notice
      intent="attention"
      data-testid="cloud-worktree-recovery"
      data-kind={attention.kind}
      actionsPlacement={placementFor(content.actions.length)}
      detail={
        attention.error ??
        (attention.worktree.setup?.output ? (
          <Disclosure
            label="Setup logs"
            dataTestId="cloud-worktree-recovery-setup-logs"
          >
            <CodeBlock
              variant="bare"
              size="xs"
              wrap="words"
              tone="inherit"
              replay="inherit"
              className="max-h-48"
            >
              {attention.worktree.setup.output}
            </CodeBlock>
          </Disclosure>
        ) : undefined)
      }
      actions={content.actions.map((action) => (
        <NoticeButton
          key={action.key}
          data-testid={action.testId}
          variant={action.primary ? 'primary' : 'secondary'}
          disabled={attention.busy}
          onClick={(): void => {
            // The lifecycle keeps action failures in attention.error.
            void action.run().catch(() => undefined);
          }}
        >
          {action.label}
        </NoticeButton>
      ))}
    >
      {content.message}
      {content.disclosure === null ? null : (
        <>
          {' '}
          <span data-testid="cloud-worktree-recovery-disclosure">
            {content.disclosure}
          </span>
        </>
      )}
    </Notice>
  );
}

/**
 * An archive still running before teardown: the worktree can still be kept,
 * through the archive's own cancel (never a restore).
 */
function ArchiveRunningNotice({
  attention,
  actions,
}: {
  readonly attention: CloudWorktreeAttention;
  readonly actions: CloudWorktreeNoticeActions;
}): JSX.Element {
  return (
    <Notice
      intent="neutral"
      data-testid="cloud-worktree-archive-running"
      detail={attention.error ?? undefined}
      actions={
        <NoticeButton
          data-testid="cloud-worktree-archive-choice-cancel"
          disabled={attention.busy}
          onClick={(): void => {
            void actions.chooseWorktreeArchive(
              attention.worktreeLocalId,
              'cancel',
            );
          }}
        >
          {CLOUD_WORKTREE_NOTICE_COPY.archiveChoice.cancel}
        </NoticeButton>
      }
    >
      {CLOUD_WORKTREE_NOTICE_COPY.archiveRunning}
    </Notice>
  );
}

/** The one notice a worktree's chats show about its archive or recovery. */
export function CloudWorktreeAttentionNotice({
  attention,
  actions,
}: {
  readonly attention: CloudWorktreeAttention;
  readonly actions: CloudWorktreeNoticeActions;
}): JSX.Element | null {
  switch (attention.kind) {
    case 'archive-blocked':
      return (
        <CheckpointBlockedNotice attention={attention} actions={actions} />
      );
    case 'archive-running':
      return <ArchiveRunningNotice attention={attention} actions={actions} />;
    default:
      return <RecoveryNotice attention={attention} actions={actions} />;
  }
}

/**
 * A project archive (or delete) refused while worktrees in it are still
 * live. It lists the ones the sidebar shows, each with its own archive, says
 * how many more there are without naming them, and tries the project again.
 */
export function CloudProjectArchivePendingNotice({
  block,
  onArchiveWorktree,
  onRetry,
  onDismiss,
}: {
  readonly block: CloudProjectArchiveBlock;
  readonly onArchiveWorktree: (worktreeLocalId: string) => void;
  readonly onRetry: () => void;
  readonly onDismiss: () => void;
}): JSX.Element {
  const copy = CLOUD_WORKTREE_NOTICE_COPY;
  return (
    <Notice
      intent="attention"
      data-testid="cloud-project-archive-pending"
      onDismiss={onDismiss}
      dismissLabel={copy.dismiss}
      detail={block.error ?? undefined}
      actionsPlacement="below"
      actions={
        <NoticeButton
          data-testid="cloud-project-archive-pending-retry"
          variant="primary"
          disabled={block.busy}
          onClick={onRetry}
        >
          {copy.projectArchiveRetry(block.mode)}
        </NoticeButton>
      }
    >
      {copy.projectArchivePending(block.mode)}
      {block.unlistedCount > 0 ? (
        <>
          {' '}
          <span
            data-testid="cloud-project-archive-pending-unlisted"
            data-count={block.unlistedCount}
          >
            {copy.projectArchiveUnlisted(block.unlistedCount)}
          </span>
        </>
      ) : null}
      {block.worktrees.length > 0 ? (
        <ul className="pt-2 flex flex-col gap-1.5">
          {block.worktrees.map((worktree) => (
            <li
              key={worktree.worktreeLocalId}
              className="flex min-w-0 items-center justify-between gap-3"
            >
              <span className="truncate fg-primary">{worktree.label}</span>
              <NoticeButton
                data-testid={`cloud-project-archive-pending-archive-${worktree.worktreeLocalId}`}
                disabled={block.busy}
                onClick={(): void =>
                  onArchiveWorktree(worktree.worktreeLocalId)
                }
              >
                {copy.projectArchiveWorktree}
              </NoticeButton>
            </li>
          ))}
        </ul>
      ) : null}
    </Notice>
  );
}
