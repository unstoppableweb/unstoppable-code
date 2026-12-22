import type { AppAdvisorWindowLayout } from '@canopy/desktop-shared/types';

/**
 * Marks the Bot window's body with its layout. Floating, the page sits in a
 * transparent view and the panel rounds its own corners; docked, the page
 * draws only its panel cards in the main window's content area. Either way
 * nothing behind the panels may paint.
 */
export function applyAppAdvisorBodyLayout(
  layout: AppAdvisorWindowLayout,
): void {
  document.body.toggleAttribute(
    'data-app-advisor-floating',
    layout === 'floating',
  );
  document.body.toggleAttribute('data-app-advisor-docked', layout === 'docked');
}
