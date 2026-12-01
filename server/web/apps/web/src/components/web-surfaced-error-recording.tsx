'use client';

import { useLayoutEffect } from 'react';
import { installWebSurfacedErrorRecording } from '@/lib/web-surfaced-error-recording';

/**
 * Registers the surfaced-error recorder for the document. A layout effect runs
 * before the passive effects in which notices and banners record, provided
 * this renders ahead of them.
 */
export function WebSurfacedErrorRecording(): null {
  useLayoutEffect(() => installWebSurfacedErrorRecording(), []);
  return null;
}
