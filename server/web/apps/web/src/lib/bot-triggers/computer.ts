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
