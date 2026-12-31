import { createContext, useContext } from 'react';

export type ActivitySectionChrome = 'card' | 'frameless' | 'body-only';

export const ActivitySectionChromeContext =
  createContext<ActivitySectionChrome>('card');

export function useActivitySectionChrome(): ActivitySectionChrome {
  return useContext(ActivitySectionChromeContext);
}

export { FRAMELESS_HIDDEN_GROUP_MAX_H } from '@canopy/ui-shared/lib';
