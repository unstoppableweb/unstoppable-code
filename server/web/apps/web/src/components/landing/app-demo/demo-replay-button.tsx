'use client';

import type { JSX } from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { RerunIcon } from '@canopy/ui-shared/icons/AppIcons';
import styles from './app-demo.module.css';

/**
 * Replay, shown once the demo has played through: the design system's white
 * (inverse) button centred on the window's bottom edge (Daniil,
 * 2026-12-02). It takes no room; its wrapper places it (`.replay` in
 * `./app-demo.module.css`) and fades it in.
 */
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
      // The home page's sheet hides it on phones by this attribute.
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
