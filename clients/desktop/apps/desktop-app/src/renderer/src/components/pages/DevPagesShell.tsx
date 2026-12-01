import { type JSX, type ReactNode, useEffect } from 'react';
import { Button, Surface, TabBar } from '@canopy/ui-shared/components';
import { replayOnboarding } from '@/components/onboarding/split-steps/onboardingReplay';
import type { NavigationPage } from '@/stores/navigationStore';
import { enabledDevPages, rememberDevPage } from './dev-pages';

interface DevPagesShellProps {
  readonly page: NavigationPage;
  readonly onNavigate: (page: NavigationPage) => void;
  readonly children: ReactNode;
}

/** One tabbed surface over every dev reference page. */
export function DevPagesShell({
  page,
  onNavigate,
  children,
}: DevPagesShellProps): JSX.Element {
  useEffect(() => {
    rememberDevPage(page);
  }, [page]);
  return (
    <Surface
      variant="pane"
      extent="parent"
      className="flex flex-col"
      data-testid="dev-pages"
    >
      <div className="flex shrink-0 items-center gap-4 px-8 pt-6">
        <div className="min-w-0 flex-1">
          <TabBar
            items={enabledDevPages().map((def) => ({
              id: def.page,
              label: def.label,
              dataTestId: `dev-pages-tab-${def.page}`,
            }))}
            value={page}
            onChange={(next): void => {
              if (next !== page) onNavigate(next);
            }}
            label="Dev pages"
            scrollable
          />
        </div>
        {/* Opens split-step onboarding again from its first step, over the
            app, whatever first run's own state says and whether or not its
            flag is on. Dev pages exist only in development and E2E builds. */}
        <Button
          size="compact"
          variant="secondary"
          onClick={(): void => replayOnboarding()}
          data-testid="dev-pages-replay-onboarding"
        >
          Replay onboarding
        </Button>
      </div>
      <div className="min-h-0 flex-1">{children}</div>
    </Surface>
  );
}
