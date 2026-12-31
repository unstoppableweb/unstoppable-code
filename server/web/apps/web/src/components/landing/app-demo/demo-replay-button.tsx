'use client';

import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { RerunIcon } from '@canopy/ui-shared/icons/AppIcons';
import styles from './app-demo.module.css';

export function DemoReplayButton({
  shown,
  onReplay,
}: {
  shown: boolean;
  onReplay: () => void;
}): JSX.Element {
  return (
    <span
      className={styles.replay}
      data-placement="edge"
      data-shown={shown ? '' : undefined}
      aria-hidden={shown ? undefined : true}
      inert={!shown}
    >
      <Button variant="inverse" size="sm" leadingIcon onClick={onReplay}>
        <RerunIcon size="sm" ariaHidden />
        Replay
      </Button>
    </span>
  );
}
