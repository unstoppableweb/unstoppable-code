'use client';

import { useEffect, useRef, useState, type JSX, type RefObject } from 'react';
import {
  useCapabilities,
  useOnboardingTipsStore,
  useOptionalCanopyClient,
} from '@canopy/app-state';
import { Menu, OnboardingTip } from '@canopy/ui-shared/components';
import { useRenderedOnScreen } from '../onboarding-tips/use-rendered-on-screen';
import {
  GlobeIcon,
  Lock,
  UserGroupIcon,
} from '@canopy/ui-shared/icons/AppIcons';

const TIP_ID = 'share-artifact';

export const SHARE_FIRST_RUN_TIP_TEST_ID = 'share-first-run-tip';

export const SHARE_FIRST_RUN_TIP_STEPS = [
  {
    icon: <Lock size={20} />,
    title: 'Private until you share',
    body: 'Only you can see this until you pick who can open it.',
  },
  {
    icon: <UserGroupIcon size={20} />,
    title: 'Pick who can open it',
    body: 'Share with a team, everyone in your organization, or anyone with the link.',
  },
  {
    icon: <GlobeIcon size={20} />,
    title: 'What viewers see',
    body: 'People you share with see the version you shared. Update it to show later changes.',
  },
] as const;

const SHARE_FIRST_RUN_TIP_COPY = {
  next: 'Next',
  gotIt: 'Got it',
  dismiss: 'Dismiss sharing tip',
  label: 'Sharing tip',
  progress: (step: number, total: number): string => `${step} of ${total}`,
} as const;

let claimedBy: symbol | null = null;

interface ShareFirstRunTipProps {
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly enabled: boolean;
  readonly onClaimedChange?: (close: (() => void) | null) => void;
}

export function ShareFirstRunTip(
  props: ShareFirstRunTipProps,
): JSX.Element | null {
  return useOptionalCanopyClient() === null ? null : (
    <ShareFirstRunTipWithClient {...props} />
  );
}

function ShareFirstRunTipWithClient({
  anchorRef,
  enabled,
  onClaimedChange,
}: ShareFirstRunTipProps): JSX.Element | null {
  const keepsTips = useCapabilities().onboardingTips === true;
  const status = useOnboardingTipsStore((state) => state.status);
  const dismissed = useOnboardingTipsStore(
    (state) => state.dismissed[TIP_ID] !== undefined,
  );
  const load = useOnboardingTipsStore((state) => state.load);
  const dismiss = useOnboardingTipsStore((state) => state.dismiss);
  const owner = useRef(Symbol('share-first-run-tip'));
  const onScreen = useRenderedOnScreen(anchorRef);
  const [showing, setShowing] = useState(false);
  const [closed, setClosed] = useState(false);
  const [step, setStep] = useState(0);

  useEffect(() => {
    if (keepsTips) load();
  }, [keepsTips, load]);

  useEffect(() => {
    if (showing || closed || !enabled || !onScreen || !keepsTips) return;
    if (status !== 'ready' || dismissed || claimedBy !== null) return;
    claimedBy = owner.current;
    setShowing(true);
    dismiss(TIP_ID);
  }, [
    closed,
    dismiss,
    dismissed,
    enabled,
    keepsTips,
    onScreen,
    showing,
    status,
  ]);

  useEffect(
    () => (): void => {
      if (claimedBy === owner.current) claimedBy = null;
    },
    [],
  );

  const open = showing && !closed && enabled && onScreen;
  useEffect(() => {
    if (onClaimedChange === undefined) return undefined;
    onClaimedChange(open ? (): void => setClosed(true) : null);
    return (): void => onClaimedChange(null);
  }, [onClaimedChange, open]);

  if (!open) return null;
  const total = SHARE_FIRST_RUN_TIP_STEPS.length;
  const current =
    SHARE_FIRST_RUN_TIP_STEPS[step] ?? SHARE_FIRST_RUN_TIP_STEPS[0];
  const last = step >= total - 1;
  const close = (): void => setClosed(true);
  return (
    <Menu
      open
      onOpenChange={(next): void => {
        if (!next) close();
      }}
      anchorRef={anchorRef}
      placement="bottom-right"
      gap={8}
      interaction="passive"
      role="dialog"
      aria-label={SHARE_FIRST_RUN_TIP_COPY.label}
      shell="bare"
      padding="none"
      className="w-72"
    >
      <OnboardingTip
        placement="inline"
        icon={current.icon}
        title={current.title}
        onDismiss={close}
        dismissAriaLabel={SHARE_FIRST_RUN_TIP_COPY.dismiss}
        dismissLabel={last ? SHARE_FIRST_RUN_TIP_COPY.gotIt : null}
        {...(last
          ? {}
          : {
              action: {
                label: SHARE_FIRST_RUN_TIP_COPY.next,
                onClick: (): void => setStep(step + 1),
                testId: `${SHARE_FIRST_RUN_TIP_TEST_ID}-next`,
              },
            })}
        progress={SHARE_FIRST_RUN_TIP_COPY.progress(step + 1, total)}
        data-testid={SHARE_FIRST_RUN_TIP_TEST_ID}
        data-share-tip-step={String(step + 1)}
      >
        {current.body}
      </OnboardingTip>
    </Menu>
  );
}
