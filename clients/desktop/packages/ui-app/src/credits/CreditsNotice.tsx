'use client';

import type { JSX, ReactNode, Ref } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  resolveCreditsPrompt,
  type CreditsCheckFeedbackKind,
  type CreditsPrompt,
  type CreditsPromptCondition,
  type CreditsPromptOwner,
  type CreditsPromptViewer,
  type CreditsPurchaseMode,
} from '@canopy/app-state/billing/credits';
import type { ProviderChoicePrimary } from '@canopy/app-state/provider-choice';
import type { SettingsPaymentOwner } from '@canopy/protocol/billing';
import type { SettingsPaymentHandoffIntent } from '@canopy/protocol/settings/payment-handoff';
import {
  AI_CREDITS_GUEST_PURCHASE_LABEL,
  AI_CREDITS_HANDOFF_COPY,
  AI_CREDITS_PURCHASE_LABEL,
  AI_CREDITS_REOPEN_BILLING_LABEL,
  AiCreditsArrivedNotice,
  AiCreditsStopLine,
  CreditsRecoveryNotice,
  DESKTOP_APP_ALTERNATIVE_LABEL,
  creditsPromptCopy,
  MESSAGE_QUEUED_TITLE,
  ModelUnlockConfirmedNotice,
  ModelUnlockPendingNotice,
  NoticeButton,
  queuedMessageCopy,
  UsageLimitNotice,
  type NoticeActionsPlacement,
  Button,
} from '@canopy/ui-shared/components';
import { TimeslotIcon } from '@canopy/ui-shared/icons/AppIcons';
import { DESKTOP_DOWNLOAD_PATH } from '../external-agents/paths';
import { providerChoicePrimaryLabel } from '../providers/provider-choice-primary';
import { ProviderChoiceContinueMenu } from '../providers/ProviderChoiceContinueMenu';
import {
  useCreditsPurchase,
  type CreditsCheckoutOptions,
  type CreditsPurchaseStart,
} from './CreditsPurchaseProvider';

const PROVIDER_CHOICE_CONDITIONS: ReadonlySet<CreditsPromptCondition> =
  new Set<CreditsPromptCondition>([
    'quota_limit',
    'out_of_credits',
    'no_billing_source',
    'queued_held',
  ]);

export interface CreditsNoticeProviderChoice {
  readonly primary: ProviderChoicePrimary;
  readonly providerName: string;
  readonly onContinue: () => void;
  readonly onSwitchProvider: () => void;
  readonly busy?: boolean;
  readonly testId?: string;
}

export type CreditsNoticePlacement =
  | 'composer'
  | 'transcript'
  | 'terminal'
  | 'card';

export type CreditsNoticeOwner =
  | { readonly kind: 'personal' }
  | {
      readonly kind: 'organization';
      readonly organizationId?: string;
      readonly canFund: boolean;
      readonly creditPool: boolean;
    }
  | { readonly kind: 'unknown' };

export interface CreditsNoticeReopenBilling {
  readonly onReopen?: () => void;
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly testId?: string;
}

export interface CreditsNoticeCheckNow {
  readonly timedOut: boolean;
  readonly checking: boolean;
  readonly onCheckNow: () => void;
}

export interface CreditsNoticePending {
  readonly feedback: CreditsCheckFeedbackKind | null;
  readonly reopenBilling?: CreditsNoticeReopenBilling;
  readonly checkNow?: CreditsNoticeCheckNow;
}

export interface CreditsNoticeArrival {
  readonly addedCredits: number | null;
  readonly balanceCredits: number | null;
}

export type CreditsNoticePurchase =
  | {
      readonly kind: 'shared';
      readonly onSignIn?: () => void;
      readonly testId?: string;
      readonly intent?: SettingsPaymentHandoffIntent;
      readonly checkout?: CreditsCheckoutOptions;
      readonly onStart?: (started: CreditsPurchaseStart) => void;
    }
  | {
      readonly kind: 'host';
      readonly mode: CreditsPurchaseMode;
      readonly control: ReactNode;
    }
  | { readonly kind: 'elsewhere' };

export interface CreditsNoticeProps {
  readonly condition: CreditsPromptCondition;
  readonly heldUntilRetry?: boolean;
  readonly outOfCredits?: boolean;
  readonly interruptedTurn?: boolean;
  readonly refusalMessageId?: string;
  readonly canConnectClaude?: boolean;
  readonly orgPoolUnavailable?: boolean;
  readonly owner: CreditsNoticeOwner;
  readonly placement: CreditsNoticePlacement;
  readonly secondaryAction?: ReactNode;
  readonly secondaryActionLeads?: boolean;
  readonly desktopAlternative?: boolean;
  readonly onDesktopAlternative?: () => void;
  readonly viewer?: CreditsPromptViewer;
  readonly billingEnabled?: boolean;
  readonly purchaseOnUnknownOwner?: boolean;
  readonly purchaseNeeded?: boolean;
  readonly contactAdmin?: boolean;
  readonly pending?: CreditsNoticePending | null;
  readonly arrived?: CreditsNoticeArrival | null;
  readonly purchase?: CreditsNoticePurchase;
  readonly providerChoice?: CreditsNoticeProviderChoice;
  readonly completion?: ReactNode;
  readonly provider?: 'claude' | 'codex';
  readonly modelLabel?: string;
  readonly title?: ReactNode;
  readonly children?: ReactNode;
  readonly detail?: ReactNode;
  readonly icon?: ReactNode;
  readonly className?: string;
  readonly actionsPlacement?: NoticeActionsPlacement;
  readonly actionsGroup?: { readonly testId?: string };
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
  readonly dismissTestId?: string;
  readonly contactAdminTestId?: string;
  readonly tabIndex?: number;
  readonly ref?: Ref<HTMLDivElement>;
  readonly 'data-testid'?: string;
}

function handoffCopy(feedback: CreditsCheckFeedbackKind | null): {
  readonly title: string;
  readonly message: string;
} {
  switch (feedback) {
    case 'uncovered':
      return AI_CREDITS_HANDOFF_COPY.uncovered;
    case 'check-failed':
      return AI_CREDITS_HANDOFF_COPY.checkFailed;
    default:
      return AI_CREDITS_HANDOFF_COPY.waiting;
  }
}

function promptOwnerOf(owner: CreditsNoticeOwner): CreditsPromptOwner {
  return owner.kind === 'organization'
    ? {
        kind: 'organization',
        canFund: owner.canFund,
        creditPool: owner.creditPool,
      }
    : owner;
}

export function creditsNoticePaymentOwner(
  owner: CreditsNoticeOwner,
): SettingsPaymentOwner | null {
  if (owner.kind === 'personal') return { kind: 'personal' };
  if (owner.kind !== 'organization') return null;
  if (!owner.canFund && !owner.creditPool) return { kind: 'personal' };
  return owner.organizationId === undefined
    ? null
    : { kind: 'organization', organizationId: owner.organizationId };
}

export function CreditsNotice({
  purchase: requested,
  desktopAlternative = false,
  onDesktopAlternative,
  ...rest
}: CreditsNoticeProps): JSX.Element {
  const desktopDownload =
    useOptionalCanopyClient()?.capabilities.desktopDownload === true;
  const props: CreditsNoticeBaseProps = {
    ...rest,
    desktopAlternativeControl:
      desktopAlternative && desktopDownload ? (
        <Button
          href={DESKTOP_DOWNLOAD_PATH}
          variant="secondary"
          size="sm"
          onClick={onDesktopAlternative}
          data-testid={`${rest['data-testid'] ?? 'credits-notice'}-desktop-app`}
        >
          {DESKTOP_APP_ALTERNATIVE_LABEL}
        </Button>
      ) : null,
  };
  const purchase = requested ?? { kind: 'shared' };
  if (purchase.kind === 'shared')
    return <SharedPurchaseCreditsNotice {...props} purchase={purchase} />;
  return (
    <CreditsNoticeView
      {...props}
      purchaseMode={purchase.kind === 'host' ? purchase.mode : 'unavailable'}
      purchaseControl={purchase.kind === 'host' ? purchase.control : null}
      checkAgainControl={purchase.kind === 'host' ? purchase.control : null}
      signInControl={purchase.kind === 'host' ? purchase.control : null}
    />
  );
}

interface CreditsNoticeBaseProps extends Omit<
  CreditsNoticeProps,
  'purchase' | 'desktopAlternative' | 'onDesktopAlternative'
> {
  readonly desktopAlternativeControl: ReactNode;
}

function SharedPurchaseCreditsNotice({
  purchase,
  ...props
}: CreditsNoticeBaseProps & {
  readonly purchase: Extract<CreditsNoticePurchase, { kind: 'shared' }>;
}): JSX.Element {
  const paymentOwner = creditsNoticePaymentOwner(props.owner);
  const action = useCreditsPurchase(paymentOwner);
  const testId = purchase.testId ?? 'credits-notice-purchase';
  const reason =
    props.condition === 'model_locked' ? 'unlock_models' : 'credits';
  return (
    <CreditsNoticeView
      {...props}
      purchaseMode={
        paymentOwner === null && props.viewer !== 'guest'
          ? 'unavailable'
          : (action.mode ?? 'unavailable')
      }
      checkAgainControl={null}
      purchaseControl={
        <NoticeButton
          variant="primary"
          onClick={(): void => {
            const started = action.start(
              purchase.intent ?? { kind: 'top-up', reason },
              purchase.checkout,
            );
            purchase.onStart?.(started);
          }}
          data-testid={testId}
        >
          {AI_CREDITS_PURCHASE_LABEL}
        </NoticeButton>
      }
      signInControl={
        purchase.onSignIn === undefined ? null : (
          <NoticeButton
            variant="primary"
            onClick={purchase.onSignIn}
            data-testid={`${testId}-sign-in`}
          >
            {AI_CREDITS_GUEST_PURCHASE_LABEL}
          </NoticeButton>
        )
      }
    />
  );
}

interface CreditsNoticeViewProps extends CreditsNoticeBaseProps {
  readonly purchaseMode: CreditsPurchaseMode;
  readonly purchaseControl: ReactNode;
  readonly checkAgainControl: ReactNode;
  readonly signInControl: ReactNode;
}

function purchaseActionOf(
  prompt: CreditsPrompt,
  purchaseNeeded: boolean,
): 'purchase' | 'check-again' | 'sign-in' | null {
  if (prompt.primary === 'sign-in') return 'sign-in';
  if (prompt.primary !== 'buy' && prompt.primary !== 'check-again') return null;
  if (!purchaseNeeded && !prompt.pending) return null;
  return prompt.primary === 'check-again' ? 'check-again' : 'purchase';
}

function defaultActionsPlacement(
  handoff: boolean,
  purchaseAction: ReturnType<typeof purchaseActionOf>,
  control: ReactNode,
): NoticeActionsPlacement {
  const guestSignIn = purchaseAction === 'sign-in' && control != null;
  return handoff || guestSignIn ? 'below' : 'trailing';
}

function CreditsNoticeView({
  condition,
  heldUntilRetry = false,
  outOfCredits = false,
  interruptedTurn = false,
  refusalMessageId,
  canConnectClaude = false,
  orgPoolUnavailable = false,
  owner,
  placement,
  secondaryAction,
  secondaryActionLeads = false,
  desktopAlternativeControl,
  viewer = 'signed-in',
  billingEnabled = true,
  purchaseOnUnknownOwner = false,
  purchaseNeeded = true,
  contactAdmin,
  pending = null,
  arrived = null,
  provider = 'claude',
  modelLabel,
  title,
  children,
  detail,
  icon,
  className,
  actionsPlacement,
  actionsGroup,
  onDismiss,
  dismissLabel,
  dismissTestId,
  contactAdminTestId,
  tabIndex,
  ref,
  'data-testid': testId,
  purchaseMode,
  purchaseControl,
  checkAgainControl,
  signInControl,
  providerChoice: requestedChoice,
  completion,
}: CreditsNoticeViewProps): JSX.Element {
  if (placement === 'transcript') {
    return (
      <AiCreditsStopLine
        {...(testId ? { dataTestId: testId } : {})}
        {...(refusalMessageId !== undefined ? { refusalMessageId } : {})}
      />
    );
  }
  if (condition === 'model_locked') {
    if (arrived !== null) {
      return (
        <ModelUnlockConfirmedNotice
          {...(arrived.balanceCredits !== null
            ? { credits: arrived.balanceCredits }
            : {})}
          {...(arrived.addedCredits !== null
            ? { addedCredits: arrived.addedCredits }
            : {})}
          {...(modelLabel !== undefined ? { modelLabel } : {})}
          onDismiss={onDismiss ?? noop}
          {...(testId ? { testId } : {})}
        />
      );
    }
    if (pending?.checkNow !== undefined) {
      return (
        <ModelUnlockPendingNotice
          phase={pending.checkNow.timedOut ? 'timed-out' : 'waiting'}
          {...(modelLabel === undefined ? {} : { modelLabel })}
          checking={pending.checkNow.checking}
          onCheckNow={pending.checkNow.onCheckNow}
          {...(onDismiss === undefined ? {} : { onDismiss })}
          {...(testId ? { dataTestId: testId } : {})}
        />
      );
    }
  }

  const prompt = resolveCreditsPrompt({
    billingEnabled,
    viewer,
    owner: promptOwnerOf(owner),
    condition,
    purchaseMode,
    pending: pending !== null,
    pendingFeedback: pending?.feedback ?? null,
    purchaseOnUnknownOwner,
  });
  const copy = creditsPromptCopy(prompt.reason, prompt.audience);
  const providerChoice =
    requestedChoice !== undefined && PROVIDER_CHOICE_CONDITIONS.has(condition)
      ? requestedChoice
      : null;
  const purchaseAction =
    providerChoice !== null ? null : purchaseActionOf(prompt, purchaseNeeded);
  const choicePending =
    providerChoice !== null && pending !== null && completion != null;
  const choiceVariant = choicePending ? 'secondary' : 'primary';
  const control =
    providerChoice !== null ? (
      <>
        {providerChoice.primary.kind === 'continue-with' ? (
          <ProviderChoiceContinueMenu
            continueLabel={providerChoicePrimaryLabel(
              providerChoice.primary,
              providerChoice.providerName,
            )}
            onContinue={providerChoice.onContinue}
            onChooseProvider={providerChoice.onSwitchProvider}
            variant={choiceVariant}
            busy={providerChoice.busy === true}
            {...(providerChoice.testId !== undefined
              ? { testId: providerChoice.testId }
              : {})}
          />
        ) : (
          <NoticeButton
            variant={choiceVariant}
            onClick={providerChoice.onSwitchProvider}
            busy={providerChoice.busy === true}
            data-testid={providerChoice.testId}
          >
            {providerChoicePrimaryLabel(
              providerChoice.primary,
              providerChoice.providerName,
            )}
          </NoticeButton>
        )}
        {pending !== null && completion}
      </>
    ) : purchaseAction === null ? null : (
      {
        purchase: purchaseControl,
        'check-again': checkAgainControl,
        'sign-in': signInControl,
      }[purchaseAction]
    );
  const step =
    providerChoice !== null
      ? pending
      : purchaseAction !== 'sign-in' && control != null && prompt.pending
        ? pending
        : null;
  const reopen =
    step !== null &&
    !choicePending &&
    (providerChoice !== null
      ? step.feedback !== 'check-failed'
      : prompt.secondary === 'reopen-billing')
      ? (step.reopenBilling ?? null)
      : null;
  const shownSecondary = choicePending ? null : secondaryAction;
  const shownDesktopAlternative = choicePending
    ? null
    : desktopAlternativeControl;
  const hasActions =
    shownSecondary != null ||
    shownDesktopAlternative != null ||
    reopen !== null ||
    control != null;
  const actionItems = (
    <>
      {secondaryActionLeads ? null : shownSecondary}
      {shownDesktopAlternative}
      {reopen !== null && (
        <NoticeButton
          variant="secondary"
          onClick={(): void => reopen.onReopen?.()}
          busy={reopen.pending}
          disabled={reopen.onReopen === undefined || reopen.disabled}
          onMouseDown={(e): void => e.preventDefault()}
          data-testid={reopen.testId}
        >
          {AI_CREDITS_REOPEN_BILLING_LABEL}
        </NoticeButton>
      )}
      {control}
      {secondaryActionLeads ? shownSecondary : null}
    </>
  );
  const actions = hasActions ? (
    actionsGroup !== undefined ? (
      <span data-testid={actionsGroup.testId} className="contents">
        {actionItems}
      </span>
    ) : (
      actionItems
    )
  ) : undefined;
  const actionProps =
    actions === undefined
      ? {}
      : {
          actions,
          actionsPlacement:
            actionsPlacement ??
            defaultActionsPlacement(step !== null, purchaseAction, control),
        };
  const shared = {
    ...(ref !== undefined ? { ref } : {}),
    ...(testId !== undefined ? { 'data-testid': testId } : {}),
    ...(tabIndex !== undefined ? { tabIndex } : {}),
    ...(onDismiss !== undefined ? { onDismiss } : {}),
    ...(dismissTestId !== undefined ? { dismissTestId } : {}),
    ...(icon !== undefined ? { icon } : {}),
    ...(className !== undefined ? { className } : {}),
  };
  const detailProps = detail !== undefined ? { detail } : {};

  if (arrived !== null) {
    return (
      <AiCreditsArrivedNotice
        {...shared}
        {...detailProps}
        addedCredits={arrived.addedCredits}
        balanceCredits={arrived.balanceCredits}
        {...(dismissLabel !== undefined ? { dismissLabel } : {})}
        {...actionProps}
      >
        {children}
      </AiCreditsArrivedNotice>
    );
  }

  const stepCopy = step !== null ? handoffCopy(step.feedback) : null;
  if (condition === 'quota_limit') {
    return (
      <UsageLimitNotice
        {...shared}
        {...detailProps}
        provider={provider}
        {...(stepCopy !== null && step !== null
          ? {
              purchaseStep: {
                title: stepCopy.title,
                failed: step.feedback === 'check-failed',
              },
            }
          : {})}
        {...(dismissLabel !== undefined ? { dismissLabel } : {})}
        {...actionProps}
      >
        {children ?? stepCopy?.message}
      </UsageLimitNotice>
    );
  }

  const waiting = step !== null && step.feedback !== 'check-failed';
  const recoveryTitle =
    title ??
    stepCopy?.title ??
    (condition === 'queued_held' ? MESSAGE_QUEUED_TITLE : undefined);
  return (
    <CreditsRecoveryNotice
      {...shared}
      outOfCredits={
        outOfCredits &&
        condition !== 'queued_held' &&
        providerChoice === null &&
        step === null
      }
      interruptedTurn={interruptedTurn}
      canConnectClaude={canConnectClaude}
      orgPoolUnavailable={orgPoolUnavailable}
      {...detailProps}
      intent={waiting ? 'neutral' : 'attention'}
      {...(waiting
        ? { icon: <TimeslotIcon size={16} aria-hidden="true" /> }
        : {})}
      {...(recoveryTitle !== undefined ? { title: recoveryTitle } : {})}
      {...(dismissLabel !== undefined ? { dismissLabel } : {})}
      contactAdmin={
        providerChoice !== null
          ? false
          : (contactAdmin ?? prompt.primary === 'contact-admin')
      }
      {...(contactAdminTestId !== undefined ? { contactAdminTestId } : {})}
      {...actionProps}
    >
      {children ??
        (condition === 'queued_held'
          ? providerChoice !== null || heldUntilRetry
            ? queuedMessageCopy({
                orgFunds: prompt.audience === 'org-member',
                chooseProvider:
                  providerChoice?.primary.kind === 'choose-provider',
                heldUntilRetry,
              })
            : copy.message
          : stepCopy?.message)}
    </CreditsRecoveryNotice>
  );
}

function noop(): void {}
