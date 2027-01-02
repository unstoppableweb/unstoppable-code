import { prefersReducedMotion } from '@canopy/ui-shared/lib';

export const SIDEBAR_PAGE_TRANSITION_MS = 250;

export function sidebarPageTransitionDelay(): number {
  return prefersReducedMotion() ? 0 : SIDEBAR_PAGE_TRANSITION_MS;
}
