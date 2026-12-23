import type {
  WorkerAgentHostActionRequest,
  WorkerAgentHostResult,
  WorkerAgentOwnerModelHarness,
} from '@canopy/protocol/canopy-core';

/*
 * The model a daemon chat turn that names none runs on (CAN-6995 G2-b).
 * Electron main owns the lane-aware default (preferences, AI Credits, model
 * gateway and account routing), so the daemon asks it, over
 * `worker.agent.hostRequests`, with `owner.model.default` for the chat's
 * workspace and provider. Fail closed: no owner, a refusal, a timeout, an
 * answer of no default, or a default for another provider resolves `null`,
 * and the launch is refused. There is no static fallback model.
 */

/** How long the owner may take to answer. */
export const TURN_MODEL_DEFAULT_MS = 15_000;

export interface DaemonTurnModelDefaultOwner {
  raise(
    request: WorkerAgentHostActionRequest,
    signal: AbortSignal,
    options?: { deadlineMs?: number },
  ): Promise<WorkerAgentHostResult>;
}

/** The owner's default model for a turn on `provider`, or `null` (refused). */
export type DaemonTurnModelDefault = (request: {
  readonly workspaceId: string;
  readonly provider: WorkerAgentOwnerModelHarness;
  /** The launch's cancel: aborting withdraws the owner request. */
  readonly signal?: AbortSignal;
}) => Promise<string | null>;

export function createDaemonTurnModelDefault(
  owner: DaemonTurnModelDefaultOwner,
  config: { readonly deadlineMs?: number } = {},
): DaemonTurnModelDefault {
  const deadlineMs = config.deadlineMs ?? TURN_MODEL_DEFAULT_MS;
  return async ({ workspaceId, provider, signal }) => {
    try {
      // The broker withdraws the request when this aborts: the launch's
      // cancel, or the deadline.
      const timeout = AbortSignal.timeout(deadlineMs);
      const result = await owner.raise(
        { kind: 'owner.model.default', workspaceId, provider },
        signal ? AbortSignal.any([signal, timeout]) : timeout,
        { deadlineMs },
      );
      if (result.status !== 'model.default' || result.selection === null)
        return null;
      const { model, provider: runsOn } = result.selection;
      // The daemon's harness is the chat's; another lane's model is not run.
      return runsOn === provider && model.trim() !== '' ? model : null;
    } catch {
      return null;
    }
  };
}
