// ---------------------------------------------------------------------------
// `POST /api/v1/linear/webhook`: the "Unstoppable" Linear app's webhook
// (CAN-10229). Linear's signature over the raw body is the only
// authentication (`verify.ts`); nothing unverified is parsed or stored.
//
// A verified delivery: the app's `OAuthApp` `revoked` disables the
// workspace's install and drops its queued events, whatever the flag says;
// an `AgentSessionEvent` is acknowledged after the answer (CAN-10231) and is
// never a trigger event; an issue or comment, for
// a workspace with the app installed, is normalized (`normalize.ts`), routed
// to the one account linked as the person who acted (`routing.ts`) and,
// while Bot triggers is on for it, recorded once in the outbox, and a
// delivery pass for that account is woken after the answer (CAN-10230; the
// sweep catches whatever a wake misses). Ingest makes no Linear call.
// Each workspace's issues and comments are capped per minute in this
// process, a cost backstop rather than a security control.
//
// 503 while unconfigured, 413 over the cap, 401 unsigned, wrongly signed or
// stale, 500 when a database read or write fails (Linear retries the same
// content, so the same keys), and 200 otherwise, so Linear keeps a healthy
// webhook on. Logs carry the outcome and, once verified, the organization
// and delivery ids and event kinds; never content, names or secrets.
// ---------------------------------------------------------------------------

import 'server-only';
import { after } from 'next/server';
import { loggerFor } from '@/lib/logger';
import {
  PRISMA_BOT_TRIGGER_OUTBOX_STORE,
  recordBotTriggerEvent,
  type BotTriggerOutboxStore,
} from '@/lib/bot-triggers/outbox';
import { readLinearAppConfig, type LinearAppConfig } from './config';
import {
  PRISMA_LINEAR_APP_INSTALL_STORE,
  disableLinearInstall,
  type LinearAppInstallStore,
} from './installs';
import {
  classifyLinearDelivery,
  normalizeLinearEvent,
  type LinearDelivery,
} from './normalize';
import {
  PRISMA_LINEAR_ACTOR_LINK_STORE,
  resolveLinearActorLink,
  type LinearActorLink,
  type LinearActorLinkStore,
} from './routing';
import {
  readLinearWebhookSecrets,
  verifyLinearRequest,
  type LinearWebhookSecrets,
} from './verify';

/** How long a delivery waits for the flag before it is dropped. */
export const LINEAR_WEBHOOK_FLAG_TIMEOUT_MS = 500;

/** Issues and comments read per workspace per minute in one process. */
export const LINEAR_WEBHOOK_ORG_RATE = {
  limit: 600,
  windowMs: 60_000,
  maxOrganizations: 10_000,
} as const;

/**
 * One delivery pass per account at a time in this process: a wake while a
 * pass is scheduled or running asks for one more pass after it, so a burst
 * of events costs two passes, not one waiting on the account lock per event.
 */
export function createLinearDeliveryWake(
  schedule: (task: () => Promise<void>) => void,
  run: (userId: number) => Promise<void>,
  onUnscheduled: (userId: number) => void,
): (userId: number) => void {
  const again = new Map<number, boolean>();
  return (userId) => {
    if (again.has(userId)) {
      again.set(userId, true);
      return;
    }
    again.set(userId, false);
    try {
      schedule(async () => {
        try {
          do {
            again.set(userId, false);
            await run(userId);
          } while (again.get(userId) === true);
        } finally {
          again.delete(userId);
        }
      });
    } catch {
      // Nothing was scheduled; the sweep delivers instead.
      again.delete(userId);
      onUnscheduled(userId);
    }
  };
}

/** A fixed-window counter per workspace; true while under the limit. */
export function createLinearOrganizationRate(
  limits: {
    readonly limit: number;
    readonly windowMs: number;
    readonly maxOrganizations: number;
  } = LINEAR_WEBHOOK_ORG_RATE,
): (organizationId: string, now: Date) => boolean {
  const windows = new Map<string, { start: number; count: number }>();
  return (organizationId, now) => {
    const at = now.getTime();
    let window = windows.get(organizationId);
    if (window === undefined || at - window.start >= limits.windowMs) {
      if (window === undefined && windows.size >= limits.maxOrganizations)
        windows.clear();
      window = { start: at, count: 0 };
      windows.set(organizationId, window);
    }
    window.count += 1;
    return window.count <= limits.limit;
  };
}

type FlagUser = LinearActorLink['flagUser'];

export interface LinearWebhookDeps {
  readonly secrets: () => LinearWebhookSecrets | null;
  readonly config: () => LinearAppConfig | null;
  readonly installs: LinearAppInstallStore;
  readonly links: LinearActorLinkStore;
  readonly outbox: BotTriggerOutboxStore;
  readonly isEnabledFor: (user: FlagUser) => Promise<boolean>;
  /** Schedules the session ack to run after the answer; never awaited. */
  readonly acknowledgeSession: (payload: unknown, receivedAt: Date) => void;
  /** Schedules a delivery pass for the account after the answer. */
  readonly wake: (userId: number) => void;
  /** The per-workspace cost backstop; false over the limit. */
  readonly withinRate: (organizationId: string, now: Date) => boolean;
  readonly now: () => Date;
}

export const DEFAULT_LINEAR_WEBHOOK_DEPS: LinearWebhookDeps = {
  secrets: () => readLinearWebhookSecrets(),
  config: () => readLinearAppConfig(),
  installs: PRISMA_LINEAR_APP_INSTALL_STORE,
  links: PRISMA_LINEAR_ACTOR_LINK_STORE,
  outbox: PRISMA_BOT_TRIGGER_OUTBOX_STORE,
  isEnabledFor: async (user) => {
    const flag = await import('@/lib/feature-flags/bot-triggers');
    return flag.isBotTriggersEnabledFor(user);
  },
  acknowledgeSession: (payload, receivedAt) =>
    after(async () => {
      const ack = await import('./session-ack');
      await ack.acknowledgeLinearAgentSession(payload, { receivedAt });
    }),
  wake: createLinearDeliveryWake(
    after,
    async (userId) => {
      try {
        const delivery = await import('./delivery');
        await delivery.deliverQueuedBotTriggers(userId);
      } catch (error) {
        loggerFor('linear-webhook').warn('Linear trigger wake failed', {
          userId,
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      }
    },
    (userId) =>
      loggerFor('linear-webhook').warn('Linear trigger wake unscheduled', {
        userId,
      }),
  ),
  withinRate: createLinearOrganizationRate(),
  now: () => new Date(),
};

type Fields = Record<string, string>;
type Answer = readonly [status: number, outcome: string, fields?: Fields];

function respond([status, outcome, fields]: Answer): Response {
  loggerFor('linear-webhook').info('Linear webhook', { outcome, ...fields });
  return new Response(null, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

async function flagWithin(
  deps: LinearWebhookDeps,
  user: FlagUser,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(resolve, LINEAR_WEBHOOK_FLAG_TIMEOUT_MS, false);
  });
  try {
    return await Promise.race([deps.isEnabledFor(user), late]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** An issue or comment, from the install read to the outbox. */
async function ingest(
  payload: unknown,
  delivery: Extract<LinearDelivery, { kind: 'issue' | 'comment' }>,
  clientId: string,
  deps: LinearWebhookDeps,
): Promise<Answer> {
  const realm = delivery.organizationId;
  const install = await deps.installs.read(realm, clientId);
  if (
    install === null ||
    install.disabledAt !== null ||
    install.accessTokenEnc === null
  )
    return [200, 'ignored:no_install'];
  const normalized = normalizeLinearEvent(payload, delivery, install.appUserId);
  if (!normalized.ok) return [200, `ignored:${normalized.reason}`];
  const { identity, events } = normalized;
  const link = await resolveLinearActorLink(deps.links, realm, identity);
  if (link === null) return [200, 'ignored:unlinked'];
  if (!(await flagWithin(deps, link.flagUser)))
    return [200, 'ignored:flag_off'];
  let recorded = false;
  for (const event of events) {
    const outcome = await recordBotTriggerEvent(deps.outbox, {
      ...event,
      userId: link.userId,
      source: 'linear',
      realm,
      externalUserId: identity,
    });
    recorded ||= outcome === 'recorded';
  }
  if (recorded) deps.wake(link.userId);
  const kinds = events.map((event) => event.kind).join(',');
  return [200, recorded ? 'recorded' : 'duplicate', { kinds }];
}

async function handle(
  request: Request,
  deps: LinearWebhookDeps,
): Promise<Answer> {
  const secrets = deps.secrets();
  const config = deps.config();
  if (secrets === null || config === null) return [503, 'unavailable'];
  const now = deps.now();
  const verified = await verifyLinearRequest(request, secrets, now);
  if (!verified.ok) {
    const { reason } = verified;
    if (reason === 'too_large') return [413, reason];
    if (reason === 'unreadable') return [400, reason];
    if (reason === 'unparseable') return [200, `ignored:${reason}`];
    return [401, `rejected:${reason}`];
  }

  const deliveryId = request.headers.get('linear-delivery') ?? '';
  const delivery = classifyLinearDelivery(verified.payload);
  const fields: Fields = /^[0-9a-f-]{36}$/i.test(deliveryId)
    ? { deliveryId }
    : {};
  if (delivery.kind === 'ignored')
    return [200, `ignored:${delivery.reason}`, fields];
  if (delivery.kind === 'session') {
    deps.acknowledgeSession(verified.payload, now);
    return [200, 'session', fields];
  }

  fields.organizationId = delivery.organizationId;
  if (
    delivery.kind !== 'revoked' &&
    !deps.withinRate(delivery.organizationId, now)
  )
    return [200, 'ignored:rate_limited', fields];
  try {
    if (delivery.kind !== 'revoked') {
      const [status, outcome, more] = await ingest(
        verified.payload,
        delivery,
        config.clientId,
        deps,
      );
      return [status, outcome, { ...fields, ...more }];
    }
    if (delivery.oauthClientId !== config.clientId)
      return [200, 'ignored:other_app', fields];
    await disableLinearInstall(
      deps.installs,
      {
        organizationId: delivery.organizationId,
        clientId: config.clientId,
        reason: 'app_revoked',
      },
      now,
    );
    return [200, 'install_disabled', fields];
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'unknown';
    return [500, 'error', { ...fields, errorName }];
  }
}

/** The webhook's service; see the file comment. */
export async function receiveLinearWebhook(
  request: Request,
  deps: LinearWebhookDeps = DEFAULT_LINEAR_WEBHOOK_DEPS,
): Promise<Response> {
  return respond(await handle(request, deps));
}
