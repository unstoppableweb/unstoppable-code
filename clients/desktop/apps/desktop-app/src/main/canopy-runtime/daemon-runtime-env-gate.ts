import { app } from 'electron';

export function isDaemonRuntimeSelected(): boolean {
  const e2eBuild = typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__;
  if (!e2eBuild && (app?.isPackaged ?? true)) return false;
  return process.env['CANOPY_DAEMON_RUNTIME'] === '1';
}
