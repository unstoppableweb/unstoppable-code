import {
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type JSX,
} from 'react';
import { Surface } from '@canopy/ui-shared/components';
import {
  PlaceholderVisibilityContext,
  prefersReducedMotion,
} from '@canopy/ui-shared/lib';
import { BrandLogo } from '@/components/BrandLogo';
import { StartupWait } from '@/components/startup/StartupWait';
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

export function StartupReady({ onReady }: { onReady: () => void }): null {
  const visible = useContext(PlaceholderVisibilityContext);
  useEffect(() => {
    if (visible) onReady();
  }, [visible, onReady]);
  return null;
}

export function AppLoadingScreen({
  handoff,
  onReveal,
  waitingForWorkspaces = false,
}: {
  waitingForWorkspaces?: boolean;
  handoff?: 'waiting' | 'leaving';
  onReveal?: (phase: 'revealing' | 'revealed') => void;
}): JSX.Element | null {
  const [finished, setFinished] = useState(handoff !== undefined);
  const leaving = handoff === 'leaving';
  const hidden = finished || (leaving && prefersReducedMotion());

  useLayoutEffect(() => {
    if (hidden) onReveal?.('revealed');
  }, [hidden, onReveal]);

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
          <StartupWait className="absolute left-1/2 top-[calc(100%+var(--spacing)*4)] w-max -translate-x-1/2" />
        )}
      </div>
    </Surface>
  );
}
