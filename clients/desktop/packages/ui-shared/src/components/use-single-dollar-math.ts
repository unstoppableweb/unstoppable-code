'use client';

import { useSyncExternalStore } from 'react';
import {
  isSingleDollarMathEnabled,
  subscribeSingleDollarMath,
} from './markdown-math-settings';

export function useSingleDollarMathEnabled(): boolean {
  return useSyncExternalStore(
    subscribeSingleDollarMath,
    isSingleDollarMathEnabled,
    isSingleDollarMathEnabled,
  );
}
