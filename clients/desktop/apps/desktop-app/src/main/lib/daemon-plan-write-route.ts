import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { planRefreshStage } from '@canopy/core-runtime/node/plans';
import { getDataDir } from './paths';
import { isMissingFileError } from './fs-utils';
import type { z } from 'zod';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type {
  PlanCommentsRefreshParamsSchema,
  PlanCommentsRefreshResultSchema,
  PlanCommentsSaveParamsSchema,
  PlanCommentsSaveResultSchema,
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
import { peekCanopyCloudAccountId } from './canopy-cloud-account-store';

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

/**
 * The daemon merges comment threads into the stored plan: the renderer's
 * threads, or one agent reply with the daemon's submitted-thread rule.
 */
export const saveCommentsOnDaemon = (
  params: z.input<typeof PlanCommentsSaveParamsSchema>,
): Promise<z.output<typeof PlanCommentsSaveResultSchema>> =>
  send('core.plan.comments.save', params);

/**
 * The daemon merges a shared plan's Cloud comment threads into the plan: the
 * threads a share push answered, only while `accountId` (the account the push
 * was sent with) holds the daemon's custody, or else the ones it reads with
 * its own credential, only while that is the account main is signed in as.
 */
export const refreshCommentsOnDaemon = async (
  params: z.input<typeof PlanCommentsRefreshParamsSchema>,
  accountId?: string,
  onRelease?: (revoke: () => Promise<void>) => void,
): Promise<z.output<typeof PlanCommentsRefreshResultSchema>> => {
  const expectedCloudAccountId =
    accountId ?? peekCanopyCloudAccountId() ?? undefined;
  const dispatch = (
    commitToken?: string,
    signal?: AbortSignal,
  ): Promise<z.output<typeof PlanCommentsRefreshResultSchema>> =>
    sendPlanWriteOnDaemon(
      ROUTE,
      'core.plan.comments.refresh',
      MAIN,
      undefined,
      signal,
      undefined,
      (session, options) =>
        session.instruction(
          'core.plan.comments.refresh',
          { ...params, commitToken },
          {
            ...options,
            metadata: { ...options.metadata, expectedCloudAccountId },
          },
        ),
    );
  if (params.prefetch) return dispatch();

  // Inside the account fence, reserve the daemon's rename source. A lost
  // reply is ambiguous even after admission. Unlink before releasing the
  // fence so publication either already won or can no longer happen.
  if (!onRelease) throw ROUTE.unavailable();
  const token = randomUUID();
  const stage = planRefreshStage(getDataDir(), token);
  await writeFile(stage, '', { flag: 'wx', mode: 0o600 });
  onRelease(() => revokeRefresh(stage));
  const end = new AbortController();
  // Include session setup and leave headroom for a queued account change
  // (30 s queue timeout). The Cloud read itself has a 5 s deadline.
  const timer = setTimeout(() => end.abort(), 15_000);
  const timeout = new Promise<never>((_resolve, reject) => {
    end.signal.addEventListener(
      'abort',
      () => reject(ROUTE.mayHaveCompleted()),
      { once: true },
    );
  });
  try {
    return await Promise.race([dispatch(token, end.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

/** A sharing violation can delay unlink on Windows. Fail closed until gone. */
async function revokeRefresh(stage: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await unlink(stage);
      return;
    } catch (error) {
      if (isMissingFileError(error)) return;
      if (attempt >= 5) throw ROUTE.mayHaveCompleted();
      await delay(25 * 2 ** attempt);
    }
  }
}
