/**
 * Lane 7 (CAN-9913): runtime env gate for daemon-routing overrides.
 *
 * CANOPY_DAEMON_RUNTIME=1 lets a domain factory that opts in route through
 * the daemon even where the production platform map has the domain off. A
 * factory may opt in only when the daemon composes that domain's owner on
 * every platform the override can reach; otherwise writes and reads split.
 * No factory opts in yet: the operations factory cannot, because the daemon
 * composes the operation-ledger owner only on DAEMON_OPERATION_LEDGER_PLATFORMS
 * (see daemon-operations-cutover.ts).
 *
 * The flag is honoured only in dev (unpackaged) and E2E builds, so it can
 * never fire in a packaged release. The gate fails closed: when the packaged
 * state is unknown (no electron `app`), it counts as packaged.
 *
 * Usage, for a domain whose daemon owner is composed everywhere:
 *
 *   if (!PLATFORM_MAP[platform] && !isDaemonRuntimeSelected()) return null;
 */

import { app } from 'electron';

export function isDaemonRuntimeSelected(): boolean {
  // Never honour in packaged non-E2E builds. Fail closed: a missing `app`
  // (sparse electron mocks, non-main contexts) counts as packaged.
  const e2eBuild = typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__;
  if (!e2eBuild && (app?.isPackaged ?? true)) return false;
  return process.env['CANOPY_DAEMON_RUNTIME'] === '1';
}
