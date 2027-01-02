import { isE2eBuild } from './e2e-gate';

export type E2eStartupMarkName =
  | 'mainReady'
  | 'workspaceBarrierReleased'
  | 'w5StoreReady'
  | 'w5FirstReadServed';

export type E2eStartupMarks = Partial<Record<E2eStartupMarkName, number>>;

declare global {
  var __CANOPY_E2E_STARTUP_MARKS__: E2eStartupMarks | undefined;
}

export function markE2eStartup(name: E2eStartupMarkName): void {
  if (!isE2eBuild()) return;
  const marks = globalThis.__CANOPY_E2E_STARTUP_MARKS__ ?? {};
  if (marks[name] === undefined) marks[name] = performance.now();
  globalThis.__CANOPY_E2E_STARTUP_MARKS__ = marks;
}
