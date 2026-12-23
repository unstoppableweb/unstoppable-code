import { Button } from '@canopy/ui-shared/components';
import { type JSX, useCallback, useEffect, useState } from 'react';
import { Tooltip } from '@canopy/ui-shared';
import { isWakeLockSupportedPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type { WakeLockState } from '@canopy/desktop-shared/types';
import { pt } from '@/lib/platform-text';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import { SnoozeIcon } from '../icons/SnoozeIcon';

interface WakeLockIndicatorViewProps {
  /** The wake-lock state to present; `null` renders nothing. */
  state: WakeLockState | null;
  onClick: () => void;
}

/**
 * Presentational half of {@link WakeLockIndicator}: the button for a given
 * wake-lock state. It floats in the bottom-right corner of the main shell
 * over arbitrary content, so it wears the secondary button's own surface and
 * a written label; a bare glyph there looked like a stray icon. Split out so the dev-only Change review
 * page can show the shipping markup with a seeded state instead of waiting
 * on a live agent to hold the lock.
 */
export function WakeLockIndicatorView({
  state,
  onClick,
}: WakeLockIndicatorViewProps): JSX.Element | null {
  if (
    !isWakeLockSupportedPlatform(window.platform) ||
    !state?.active ||
    !state.enabled ||
    state.holderCount <= 0
  ) {
    return null;
  }

  const ariaLabel =
    state.holderCount === 1
      ? pt({
          default:
            'Sleep paused: 1 active agent or workflow. Your device can lock and turn off the display.',
          darwin:
            'Sleep paused: 1 active agent or workflow. Your Mac can lock and turn off the display.',
          win32:
            'Sleep paused: 1 active agent or workflow. Your PC can lock and turn off the display.',
        })
      : pt({
          default: `Sleep paused: ${state.holderCount} active agents or workflows. Your device can lock and turn off the display.`,
          darwin: `Sleep paused: ${state.holderCount} active agents or workflows. Your Mac can lock and turn off the display.`,
          win32: `Sleep paused: ${state.holderCount} active agents or workflows. Your PC can lock and turn off the display.`,
        });

  return (
    <Tooltip label={ariaLabel}>
      <Button
        type="button"
        variant="secondary"
        size="compact"
        onClick={onClick}
        aria-label={ariaLabel}
        data-testid="sidebar-wake-lock-indicator"
      >
        <SnoozeIcon size={14} />
        Sleep paused
      </Button>
    </Tooltip>
  );
}

/**
 * The live "Sleep paused" pill. It renders (and subscribes to wake-lock
 * state) only while Settings → Labs → Early access is off; early
 * access hides it. The wake lock itself is unaffected by the switch.
 */
export function WakeLockIndicator(): JSX.Element | null {
  const experimentalFeaturesEnabled = useLabsExperimentEnabled('sidebar');
  if (experimentalFeaturesEnabled) {
    return null;
  }
  return <LiveWakeLockIndicator />;
}

function LiveWakeLockIndicator(): JSX.Element | null {
  const [state, setState] = useState<WakeLockState | null>(null);
  const openSettings = useNavigationStore((s) => s.openSettings);

  const handleClick = useCallback((): void => {
    openSettings('performance');
  }, [openSettings]);

  useEffect(() => {
    if (!isWakeLockSupportedPlatform(window.platform)) {
      return;
    }

    let mounted = true;
    let subscriptionEventCount = 0;
    const initialStatePromise = window.api.getWakeLockState();
    const unsubscribe = window.api.onWakeLockStateChanged((nextState) => {
      subscriptionEventCount += 1;
      if (mounted) {
        setState(nextState);
      }
    });

    void initialStatePromise
      .then((initialState) => {
        if (mounted && subscriptionEventCount === 0) {
          setState(initialState);
        }
      })
      .catch(() => {
        // Wake-lock status is advisory UI; failure should not disturb sidebar.
      });

    return (): void => {
      mounted = false;
      unsubscribe();
    };
  }, []);

  return <WakeLockIndicatorView state={state} onClick={handleClick} />;
}
