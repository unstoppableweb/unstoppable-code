import type { AppAdvisorWindowLayout } from '@canopy/desktop-shared/types';

export function applyAppAdvisorBodyLayout(
  layout: AppAdvisorWindowLayout,
): void {
  document.body.toggleAttribute(
    'data-app-advisor-floating',
    layout === 'floating',
  );
  document.body.toggleAttribute('data-app-advisor-docked', layout === 'docked');
}
