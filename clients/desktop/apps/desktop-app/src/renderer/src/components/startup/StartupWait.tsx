import type { JSX } from 'react';
import { SlowLoadNote } from '@canopy/ui-shared/components';
import { SLOW_LOAD_NOTE_DELAY_MS, useDelayedFlag } from '@canopy/ui-shared/lib';
import { DesktopRestartAppAction } from '@/components/shared/DesktopRestartAppAction';
import { brand } from '@/lib/brand';

const RESTART_OFFER_DELAY_MS = 15_000;

export function StartupWait({
  className = '',
}: {
  className?: string;
}): JSX.Element {
  const slow = useDelayedFlag(true, SLOW_LOAD_NOTE_DELAY_MS);
  const offerRestart = useDelayedFlag(true, RESTART_OFFER_DELAY_MS);
  return (
    <div className={`flex flex-col items-center gap-5 ${className}`}>
      <SlowLoadNote show={slow}>
        Still starting {brand.displayName}…
      </SlowLoadNote>
      {offerRestart ? (
        <div className="flex animate-fade-in flex-col items-center gap-2 motion-reduce:animate-none">
          <DesktopRestartAppAction variant="secondary" />
        </div>
      ) : null}
    </div>
  );
}
