'use client';

import { createContext, useContext } from 'react';

export type ActivityItemDensity = 'comfortable' | 'compact';

export const ActivityItemDensityContext =
  createContext<ActivityItemDensity>('comfortable');

export function useActivityItemDensity(): ActivityItemDensity {
  return useContext(ActivityItemDensityContext);
}

export { COMPACT_ACTIVITY_ITEM_CLASS_NAME } from './activity-item-density-styles';
