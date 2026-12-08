// ---------------------------------------------------------------------------
// The hosted side's calls to a binding's computer: one `webhook-workflow`
// first-party Remote Control session, held to the six workflow binding
// calls (`hostedInvocationAllowed` on both ends). Each reply is parsed
// against its protocol schema; an unreadable reply is an error, never
// trusted. A computer released before workflow webhooks refuses the
// client at the handshake, which reads as `computer_unsupported`.
// ---------------------------------------------------------------------------

import 'server-only';
import type { z } from 'zod';
import type { RemoteIpcTransport } from '@canopy/protocol/remote-control';
import {
  WORKFLOW_WEBHOOK_COMPUTER_CHANNELS,
  workflowWebhookCatalogResultSchema,
  workflowWebhookHealthResultSchema,
  workflowWebhookPublishResultSchema,
  workflowWebhookStartResultSchema,
  workflowWebhookStatusResultSchema,
  type WorkflowWebhookCatalog,
  type WorkflowWebhookComputerStatus,
  type WorkflowWebhookHealth,
  type WorkflowWebhookPublishRequest,
  type WorkflowWebhookPublishResult,
  type WorkflowWebhookStartRequest,
  type WorkflowWebhookStartResult,
} from '@canopy/protocol/workflow-webhooks';
import type { WorkflowWebhookComputerRefusal } from '@canopy/protocol/settings/account-workflow-webhooks';
import { HostUnsupportedError } from '@canopy/remote-session';
import type { HostedAdmissionUser } from '@/lib/device-relay/hosted-token';
import { guardChannelTransport } from '@/lib/messaging-channels/core/orchestrator-session';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';

/** The six calls, typed. Any rejection means the outcome is unknown. */
export interface WorkflowWebhookComputer {
  catalog(): Promise<WorkflowWebhookCatalog>;
  publish(
    request: WorkflowWebhookPublishRequest,
  ): Promise<WorkflowWebhookPublishResult>;
  disable(bindingId: string): Promise<void>;
  health(bindingIds: readonly string[]): Promise<WorkflowWebhookHealth>;
  start(
    request: WorkflowWebhookStartRequest,
  ): Promise<WorkflowWebhookStartResult>;
  status(target: {
    readonly bindingId: string;
    readonly runId: string;
  }): Promise<WorkflowWebhookComputerStatus>;
}

export type ComputerOpenRefusal = Exclude<
  WorkflowWebhookComputerRefusal,
  'not_available'
>;

export type ComputerOpenResult =
  | {
      readonly ok: true;
      readonly computer: WorkflowWebhookComputer;
      readonly release: () => void;
    }
  | { readonly ok: false; readonly reason: ComputerOpenRefusal };

/** Who and where: the binding's account and its computer. */
export interface ComputerTarget {
  readonly userId: number;
  readonly relayDeviceId: string;
  readonly online: boolean;
}

/** Opens sessions to computers; the golden injects a fake. */
export interface WorkflowWebhookComputerConnector {
  open(target: ComputerTarget): Promise<ComputerOpenResult>;
}

/** How long one call may take before its outcome counts as unknown. */
export const COMPUTER_CALL_TIMEOUT_MS = 20_000;

export class ComputerCallTimeoutError extends Error {
  constructor(channel: string) {
    super(`The computer didn't answer ${channel} in time.`);
    this.name = 'ComputerCallTimeoutError';
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  channel: string,
  ms: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ComputerCallTimeoutError(channel)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** The six calls over one session's transport. */
export function createWorkflowWebhookComputer(
  transport: RemoteIpcTransport,
  timeoutMs: number = COMPUTER_CALL_TIMEOUT_MS,
): WorkflowWebhookComputer {
  const guarded = guardChannelTransport(transport, {
    firstPartyClient: 'webhook-workflow',
  });
  const call = async <S extends z.ZodType>(
    channel: string,
    request: unknown,
    schema: S,
  ): Promise<z.infer<S>> => {
    const reply = await withTimeout(
      guarded.invoke(channel, request),
      channel,
      timeoutMs,
    );
    const parsed = schema.safeParse(reply);
    if (!parsed.success)
      throw new Error('The computer returned an unreadable reply.');
    return parsed.data;
  };
  const C = WORKFLOW_WEBHOOK_COMPUTER_CHANNELS;
  return {
    catalog: () =>
      call(C.catalog, { schemaVersion: 1 }, workflowWebhookCatalogResultSchema),
    publish: (request) =>
      call(C.publish, request, workflowWebhookPublishResultSchema),
    disable: async (bindingId) => {
      await withTimeout(
        guarded.invoke(C.disable, { schemaVersion: 1, bindingId }),
        C.disable,
        timeoutMs,
      );
    },
    health: (bindingIds) =>
      call(
        C.health,
        { schemaVersion: 1, bindingIds: [...bindingIds] },
        workflowWebhookHealthResultSchema,
      ),
    start: (request) =>
      call(C.start, request, workflowWebhookStartResultSchema),
    status: (target) =>
      call(
        C.status,
        { schemaVersion: 1, bindingId: target.bindingId, runId: target.runId },
        workflowWebhookStatusResultSchema,
      ),
  };
}

export interface SessionConnectorDeps {
  loadUser(userId: number): Promise<HostedAdmissionUser | null>;
  pool(): Pick<HostedSessionPool, 'checkout'>;
}

/** The production connector over a hosted session pool. */
export function createSessionComputerConnector(
  deps: SessionConnectorDeps,
): WorkflowWebhookComputerConnector {
  return {
    async open(target) {
      if (!target.online) return { ok: false, reason: 'computer_offline' };
      const user = await deps.loadUser(target.userId);
      if (user === null) return { ok: false, reason: 'computer_not_paired' };
      let checkout;
      try {
        checkout = await deps
          .pool()
          .checkout(user, target.relayDeviceId, 'webhook-workflow');
      } catch (error) {
        return {
          ok: false,
          reason:
            error instanceof HostUnsupportedError
              ? 'computer_unsupported'
              : 'computer_unreachable',
        };
      }
      if (!checkout.ok)
        return {
          ok: false,
          reason:
            checkout.code === 'remote_not_paired'
              ? 'computer_not_paired'
              : 'computer_unreachable',
        };
      return {
        ok: true,
        computer: createWorkflowWebhookComputer(checkout.transport),
        release: checkout.release,
      };
    },
  };
}
