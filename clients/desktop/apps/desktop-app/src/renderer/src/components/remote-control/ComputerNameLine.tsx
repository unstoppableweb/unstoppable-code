import type { JSX } from 'react';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { Button } from '@/components/shared/Button';
import { useNavigationStore } from '@/stores/navigationStore';
import { useRemoteControlStore } from '@/stores/remoteControlStore';
import { COMPUTER_NAME_ROW_ID } from '@/components/settings/ComputerNameRow';

export function ComputerNameLine({
  onClose,
}: {
  readonly onClose: () => void;
}): JSX.Element | null {
  const name = useRemoteControlStore((store) => store.state.computerName);
  const openSettings = useNavigationStore((store) => store.openSettings);
  if (!name) return null;
  return (
    <p
      className="text-center text-xs break-words fg-secondary"
      data-testid="remote-control-computer-name"
    >
      Paired devices see{' '}
      <span className={`${POSTHOG_REPLAY_MASK_CLASS} fg-primary`}>
        {name.name ?? name.hostName}
      </span>
      {' · '}
      <Button
        onClick={(): void => {
          onClose();
          openSettings('remote-access', { scrollTo: COMPUTER_NAME_ROW_ID });
        }}
        data-testid="remote-control-change-computer-name"
        variant="link"
        data-settings-control="link"
      >
        Change name
      </Button>
    </p>
  );
}
