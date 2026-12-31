'use client';

import { useLayoutEffect } from 'react';
import { installWebSurfacedErrorRecording } from '@/lib/web-surfaced-error-recording';

export function WebSurfacedErrorRecording(): null {
  useLayoutEffect(() => installWebSurfacedErrorRecording(), []);
  return null;
}
