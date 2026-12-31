import {
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type JSX,
} from 'react';
import { SlowLoadNote, Surface } from '@canopy/ui-shared/components';
import {
  PlaceholderVisibilityContext,
  SLOW_LOAD_NOTE_DELAY_MS,
  useDelayedFlag,
  prefersReducedMotion,
} from '@canopy/ui-shared/lib';
import { BrandLogo } from '@/components/BrandLogo';
import { brand } from '@/lib/brand';
import { useDocumentVisible } from '@/lib/panels/panel-owner-document';

const mask = brand.assets.loadingMaskSvg;
const maskImage = mask
  ? `url("data:image/svg+xml,${encodeURIComponent(mask)}")`
  : undefined;

function LoadingMark(): JSX.Element {
  const visible = useDocumentVisible(document);
  if (!maskImage) {
    return (
      <BrandLogo
        size={96}
        className="onboarding-logo-pulse select-none fg-accent"
      />
    );
  }
  return (
    <span
      role="img"
      aria-label={`${brand.displayName} logo`}
      className="app-loading-mark"
      style={{ maskImage }}
      data-paused={!visible || undefined}
    />
  );
}

/** Inside Suspense, only the branch React committed can release the cover.
 * A delayed fallback must also be past its anti-flash delay. */
export function StartupReady({ onReady }: { onReady: () => void }): null {
  const visible = useContext(PlaceholderVisibilityContext);
  useEffect(() => {
    if (visible) onReady();
  }, [visible, onReady]);
  return null;
}

/** Keep the same mark mounted across hydration and the first shell render.
 * If a sign-in or onboarding screen preceded the shell, there is no cover
 * to dismiss. Never introduce one just for the exit animation. */
export function AppLoadingScreen({
  handoff,
  onReveal,
  waitingForWorkspaces = false,
}: {
  waitingForWorkspaces?: boolean;
  handoff?: 'waiting' | 'leaving';
  onReveal?: (phase: 'revealing' | 'revealed') => void;
}): JSX.Element | null {
  const slow = useDelayedFlag(waitingForWorkspaces, SLOW_LOAD_NOTE_DELAY_MS);
  const [finished, setFinished] = useState(handoff !== undefined);
  const leaving = handoff === 'leaving';
  const hidden = finished || (leaving && prefersReducedMotion());

  // A skipped or interrupted animation has no animationstart event.
  useLayoutEffect(() => {
    if (hidden) onReveal?.('revealed');
  }, [hidden, onReveal]);

  // Release even if the animation is cancelled (e.g. motion settings change).
  useEffect(() => {
    if (!leaving || finished) return undefined;
    const timeout = setTimeout(() => setFinished(true), 500);
    return (): void => clearTimeout(timeout);
  }, [finished, leaving]);

  if (handoff && hidden) return null;
  return (
    <Surface
      variant="pane"
      extent="viewport"
      className="z-modal flex w-full items-center justify-center"
      data-testid={
        waitingForWorkspaces
          ? 'workspace-startup-loading'
          : 'app-loading-screen'
      }
      aria-busy={waitingForWorkspaces || undefined}
      data-startup-handoff={handoff}
      aria-hidden={leaving || undefined}
      onAnimationStart={(event) => {
        // The cover starts fading only after the logo has disappeared.
        if (leaving && event.target === event.currentTarget)
          onReveal?.('revealing');
      }}
      onAnimationEnd={(event) => {
        if (leaving && event.target === event.currentTarget) setFinished(true);
      }}
    >
      <div className="app-loading-logo relative">
        <LoadingMark />
        {waitingForWorkspaces && (
          <SlowLoadNote
            show={slow}
            className="absolute left-1/2 top-[calc(100%+var(--spacing)*4)] w-max -translate-x-1/2"
          >
            Still loading workspaces…
          </SlowLoadNote>
        )}
      </div>
    </Surface>
  );
}
