// ---------------------------------------------------------------------------
// The cloud's one call to a member's computer for Bot triggers (CAN-10230):
// a `bot-triggers` first-party Remote Control session, held to
// `bot-triggers:deliver` alone (`hostedInvocationAllowed`, checked here
// before the wire and again by the computer). The reply is parsed against
// its schema; an unreadable reply, a timeout or a dropped session is an
// unknown outcome, so the caller resends the same events later.
//
// A computer released before Bot triggers refuses the client at the
// handshake; one that knows the client but doesn't serve the call yet
// refuses the channel. Both read as `unsupported`: nothing ran there.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  BOT_TRIGGERS_DELIVER_CHANNEL,
  BotTriggerDeliverResultSchema,
} from '@canopy/protocol/bots/bot-trigger-delivery';
import { hostedInvocationAllowed } from '@canopy/protocol/remote-control/channels';
import { HostUnsupportedError } from '@canopy/remote-session';
import { isRemoteChannelUnavailable } from '@/lib/canopy-client/remote-channel-unavailable';
import type { HostedAdmissionUser } from '@/lib/device-relay/hosted-token';
import type { HostedSessionPool } from '@/lib/mcp-server/remotes/direct/session-pool';
import type { BotTriggerComputerConnector } from './delivery';

/** How long the call may take before its outcome counts as unknown. */
export const BOT_TRIGGER_CALL_TIMEOUT_MS = 20_000;

const PROFILE = { firstPartyClient: 'bot-triggers' } as const;

class BotTriggerCallTimeoutError extends Error {
  constructor() {
    super("The computer didn't answer in time.");
    this.name = 'BotTriggerCallTimeoutError';
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BotTriggerCallTimeoutError()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface BotTriggerConnectorDeps {
  loadUser(userId: number): Promise<HostedAdmissionUser | null>;
  pool(): Pick<HostedSessionPool, 'checkout'>;
  readonly timeoutMs?: number;
}

/** The production connector over a hosted session pool. */
export function createBotTriggerConnector(
  deps: BotTriggerConnectorDeps,
): BotTriggerComputerConnector {
  return {
    async deliver(target, events) {
      const request = { schemaVersion: 1, events };
      if (
        !hostedInvocationAllowed(
          BOT_TRIGGERS_DELIVER_CHANNEL,
          [request],
          PROFILE,
        )
      )
        throw new Error('The delivery call is outside its reviewed shape.');
      const user = await deps.loadUser(target.userId);
      if (user === null) return { ok: false, reason: 'unreachable' };
      let checkout;
      try {
        checkout = await deps
          .pool()
          .checkout(user, target.relayDeviceId, PROFILE.firstPartyClient);
      } catch (error) {
        return {
          ok: false,
          reason:
            error instanceof HostUnsupportedError
              ? 'unsupported'
              : 'unreachable',
        };
      }
      if (!checkout.ok) return { ok: false, reason: 'unreachable' };
      try {
        let reply: unknown;
        try {
          reply = await withTimeout(
            checkout.transport.invoke(BOT_TRIGGERS_DELIVER_CHANNEL, request),
            deps.timeoutMs ?? BOT_TRIGGER_CALL_TIMEOUT_MS,
          );
        } catch (error) {
          if (isRemoteChannelUnavailable(error))
            return { ok: false, reason: 'unsupported' };
          throw error;
        }
        const parsed = BotTriggerDeliverResultSchema.safeParse(reply);
        if (!parsed.success)
          throw new Error('The computer returned an unreadable reply.');
        return { ok: true, results: parsed.data.results };
      } finally {
        checkout.release();
      }
    },
  };
}
