import { useEffect, type JSX } from 'react';
import {
  useOnboardingTipsStore,
  useOptionalCanopyClient,
} from '@canopy/app-state';
import {
  OnboardingTip,
  type OnboardingTipProps,
} from '@canopy/ui-shared/components';

export type ComposerHintProps = Omit<
  OnboardingTipProps,
  'placement' | 'announce'
>;

export function ComposerHint(props: ComposerHintProps): JSX.Element {
  const client = useOptionalCanopyClient();
  return (
    <>
      {client !== null ? <HoldArrivalTips /> : null}
      <OnboardingTip {...props} placement="composer" announce />
    </>
  );
}

function HoldArrivalTips(): null {
  const holdForNotice = useOnboardingTipsStore((state) => state.holdForNotice);
  useEffect(() => holdForNotice(), [holdForNotice]);
  return null;
}
