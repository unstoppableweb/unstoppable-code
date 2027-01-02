import { Surface } from '@canopy/ui-shared/components';
import type { JSX } from 'react';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';

export function AppAdvisorPanelShadow(): JSX.Element | null {
  const floating = useAppAdvisorStore((s) => s.open && s.layout === 'floating');
  const size = useAppAdvisorStore((s) => s.floatingSize);
  if (!floating) return null;
  return (
    <Surface
      aria-hidden="true"
      data-testid="app-advisor-panel-shadow"
      paneWidth={size.width}
      paneHeight={size.height}
      variant="floating"
      corner="20"
      extent="advisor-overlay"
      className="pointer-events-none fixed bottom-4 right-4 z-drawer max-w-[calc(100vw-32px)]"
    />
  );
}
