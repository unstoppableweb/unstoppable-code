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

/** The tip id that keeps the "shown once" record (CAN-8230). */
const TIP_ID = 'share-artifact';

export const SHARE_FIRST_RUN_TIP_TEST_ID = 'share-first-run-tip';

/** The tip's three steps, in order. */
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

/** The mounted Share button showing the tip; at most one at a time. */
let claimedBy: symbol | null = null;

interface ShareFirstRunTipProps {
  readonly anchorRef: RefObject<HTMLElement | null>;
  /** The button is enabled and on screen; a disabled Share has no tip. */
  readonly enabled: boolean;
  /** Tells the button whether its tip is showing, to close it on press. */
  readonly onClaimedChange?: (close: (() => void) | null) => void;
}

/**
 * The three-step first-run tip on the first artifact Share button a person
 * sees (CAN-8230): private until you share, who you can share with, what
 * viewers see. It hangs beside the button without taking focus, and is
 * shown once: the first showing records it in the onboarding tip
 * dismissals (CAN-4904), so it never comes back after it closes. Closing,
 * Got it and pressing Share all close it. A host that keeps no dismissals
 * shows no tip.
 */
export function ShareFirstRunTip(
  props: ShareFirstRunTipProps,
): JSX.Element | null {
  // A surface without a client keeps no tip dismissals, so it shows none.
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
  // A button mounted in a hidden tab or page must not spend the tip.
  const onScreen = useRenderedOnScreen(anchorRef);
  // Latched once shown, so recording the showing doesn't hide it.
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
      // A small non-modal dialog, so hosts that hide native views under
      // dialogs (the desktop's in-app browser page) keep it in view.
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
