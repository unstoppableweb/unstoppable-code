import type { z } from 'zod';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  PlanCreateParamsSchema,
  PlanDeleteParamsSchema,
  PlanDeleteResultSchema,
  PlanRecordWriteParamsSchema,
  PlanRecordWriteResultSchema,
  PlanUpdateParamsSchema,
  PlanWriteResultSchema,
} from '@canopy/protocol/canopy-core';
import {
  sendPlanWriteOnDaemon,
  type PlanWrite,
  type PlanWriteRoute,
} from './daemon-plan-detected-write-route';

/**
 * Electron main's tracked-plan writes on the daemon (CAN-9910). The daemon
 * is the tracked-plans file's only writer: plan persistence sends every
 * `core.plan.create`, `core.plan.update` and `core.plan.delete`, and every
 * other write to the file (a merged record, a diagram, a clear, a restore)
 * as `core.plan.record.write`, on main's plan write session. Nothing is
 * written in process. A daemon that can't be reached, or doesn't offer the
 * write, refuses it as `unavailable` before anything is sent; a reply lost
 * after the send is "may have completed".
 */

/** Which hosts send tracked-plan writes to the daemon: every one. */
export const DAEMON_PLAN_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const ROUTE: PlanWriteRoute = {
  platforms: DAEMON_PLAN_WRITE_PLATFORMS,
  unavailable: () =>
    new CanopyOperationError({
      kind: 'unavailable',
      message:
        "Couldn't save the plan because the app's background service is unavailable. Try again in a moment.",
      // Nothing was sent, so nothing may have landed.
      retry: { kind: 'never' },
    }),
  mayHaveCompleted: () =>
    new CanopyOperationError({
      kind: 'unavailable',
      message:
        "Couldn't confirm the plan was saved because the app's background service stopped answering. Try again.",
      retry: { kind: 'same_idempotency_key' },
    }),
};

/** Main's own writes; every one is keyed afresh. */
const MAIN = { principalId: 'local-desktop-user' } as const;

function send<P, R>(
  operation: Exclude<PlanWrite, `core.plan.detected.${string}`>,
  params: P,
): Promise<R> {
  return sendPlanWriteOnDaemon(
    ROUTE,
    operation,
    MAIN,
    undefined,
    undefined,
    undefined,
    (session, options) =>
      // One typed send per operation below; the wire checks the params.
      session.instruction(operation, params as never, options) as Promise<R>,
  );
}

export const createPlanOnDaemon = (
  params: z.input<typeof PlanCreateParamsSchema>,
): Promise<z.output<typeof PlanWriteResultSchema>> =>
  send('core.plan.create', params);

export const updatePlanOnDaemon = (
  params: z.input<typeof PlanUpdateParamsSchema>,
): Promise<z.output<typeof PlanWriteResultSchema>> =>
  send('core.plan.update', params);

export const deletePlanOnDaemon = (
  params: z.input<typeof PlanDeleteParamsSchema>,
): Promise<z.output<typeof PlanDeleteResultSchema>> =>
  send('core.plan.delete', params);

export const writePlanRecordOnDaemon = (
  params: z.input<typeof PlanRecordWriteParamsSchema>,
): Promise<z.output<typeof PlanRecordWriteResultSchema>> =>
  send('core.plan.record.write', params);
