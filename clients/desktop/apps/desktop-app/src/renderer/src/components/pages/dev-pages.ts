import type { NavigationPage } from '@canopy/desktop-shared/types';
import { isChangeReviewPageEnabled } from '@/components/sidebar/change-review-page-flag';

export interface DevPageDef {
  readonly page: NavigationPage;
  readonly label: string;
  readonly enabled: () => boolean;
}

const DEV_PAGES: readonly DevPageDef[] = [
  {
    page: 'change-review',
    label: 'Change review',
    enabled: isChangeReviewPageEnabled,
  },
];

export function isDevPage(page: NavigationPage): boolean {
  return DEV_PAGES.some((def) => def.page === page);
}

export function getDevPageDef(page: NavigationPage): DevPageDef | undefined {
  return DEV_PAGES.find((def) => def.page === page);
}

export function enabledDevPages(): readonly DevPageDef[] {
  return DEV_PAGES.filter((def) => def.enabled());
}

export function devPagesEntryTarget(): NavigationPage | null {
  return enabledDevPages()[0]?.page ?? null;
}
