import { useEffect, useId, useRef, type JSX } from 'react';
import {
  useCapabilities,
  useOnboardingTipsStore,
  useWorkspaceCapabilities,
  type OnboardingTipWorktreeChat,
} from '@canopy/app-state';
import {
  isOnboardingTipId,
  type OnboardingTipId,
} from '@canopy/protocol/onboarding-tips';
import {
  ComposerNoticeClaimed,
  OnboardingTip,
  useComposerNoticeSlot,
  type ComposerNoticeKind,
  type OnboardingTipPlacement,
  type OnboardingTipProps,
} from '@canopy/ui-shared/components';
import { ONBOARDING_TIP_COPY, type OnboardingTipContext } from './tip-copy';
import { useRenderedOnScreen } from './use-rendered-on-screen';

export interface OnboardingTipSlotProps {
  readonly placement: OnboardingTipPlacement;
  readonly eligible: readonly OnboardingTipId[];
  readonly arrivalKey: string;
  readonly worktreeChat?: OnboardingTipWorktreeChat;
  readonly scopeLocalId?: string;
  readonly context?: OnboardingTipContext;
  readonly onAction?: Partial<Record<OnboardingTipId, () => void>>;
  readonly appearance?: OnboardingTipProps['appearance'];
  readonly composerRank?: ComposerNoticeKind;
  readonly className?: string;
  readonly 'data-testid'?: string;
}

export function OnboardingTipSlot({
  placement,
  eligible,
  arrivalKey,
  worktreeChat,
  scopeLocalId,
  context = {},
  onAction,
  appearance,
  composerRank,
  className,
  'data-testid': testId,
}: OnboardingTipSlotProps): JSX.Element {
  const slot = useId();
  const status = useOnboardingTipsStore((state) => state.status);
  const current = useOnboardingTipsStore((state) => state.current);
  const load = useOnboardingTipsStore((state) => state.load);
  const arrive = useOnboardingTipsStore((state) => state.arrive);
  const leave = useOnboardingTipsStore((state) => state.leave);
  const dismiss = useOnboardingTipsStore((state) => state.dismiss);

  const scopeCapabilities = useWorkspaceCapabilities(scopeLocalId ?? '');
  const scopeKeepsTips =
    scopeLocalId === undefined || scopeCapabilities.onboardingTips === true;
  const eligibleKey = scopeKeepsTips
    ? eligible
        .filter((id) => ONBOARDING_TIP_COPY[id].placement === placement)
        .join(' ')
    : '';

  const hostKeepsTips = useCapabilities().onboardingTips === true;
  useEffect(() => {
    load();
  }, [arrivalKey, hostKeepsTips, load]);

  const sentinel = useRef<HTMLSpanElement | null>(null);
  const shown = useRenderedOnScreen(sentinel);

  const ready = status === 'ready';
  const worktreeChatId = worktreeChat?.chatId;
  const workspaceId = worktreeChat?.workspaceLocalId;
  const worktreeId = worktreeChat?.worktreeLocalId;
  const worktreeTranscript = worktreeChat?.transcript;
  const newlyCreated = worktreeChat?.newlyCreated;
  useEffect(() => {
    if (!shown) {
      leave(slot);
      return;
    }
    arrive(slot, eligibleKey.split(' ').filter(isOnboardingTipId), {
      key: arrivalKey,
      ...(worktreeChatId !== undefined &&
      worktreeTranscript !== undefined &&
      workspaceId !== undefined &&
      worktreeId !== undefined
        ? {
            worktreeChat: {
              chatId: worktreeChatId,
              workspaceLocalId: workspaceId,
              worktreeLocalId: worktreeId,
              transcript: worktreeTranscript,
              newlyCreated,
            },
          }
        : {}),
    });
  }, [
    arrivalKey,
    arrive,
    eligibleKey,
    leave,
    ready,
    shown,
    slot,
    worktreeChatId,
    workspaceId,
    worktreeId,
    worktreeTranscript,
    newlyCreated,
  ]);

  useEffect(() => (): void => leave(slot), [leave, slot]);

  const holdsTip = current !== null && current.slot === slot;
  const composerSlot = useComposerNoticeSlot(
    holdsTip && composerRank !== undefined ? composerRank : null,
    testId !== undefined ? { label: testId } : undefined,
  );

  const marker = (
    <span ref={sentinel} aria-hidden="true" className="block h-0 w-full" />
  );
  if (current === null || !holdsTip || composerSlot !== 'shown') return marker;
  const tipId = current.tipId;
  const copy = ONBOARDING_TIP_COPY[tipId];
  const runAction = onAction?.[tipId];
  const tip = (
    <OnboardingTip
      placement={placement}
      icon={copy.icon}
      title={copy.title(context)}
      action={
        copy.actionLabel !== undefined && runAction !== undefined
          ? {
              label: copy.actionLabel,
              onClick: (): void => {
                dismiss(tipId);
                runAction();
              },
              ...(testId ? { testId: `${testId}-action` } : {}),
            }
          : undefined
      }
      onDismiss={(): void => dismiss(tipId)}
      appearance={appearance}
      className={className}
      data-testid={testId}
    >
      {copy.body(context)}
    </OnboardingTip>
  );
  return (
    <>
      {marker}
      {composerRank !== undefined ? (
        <ComposerNoticeClaimed>{tip}</ComposerNoticeClaimed>
      ) : (
        tip
      )}
    </>
  );
}
