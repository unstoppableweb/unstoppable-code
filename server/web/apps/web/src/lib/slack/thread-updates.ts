import 'server-only';
import {
  slackThreadUpdatesRequestSchema,
  type SlackThreadUpdatesResponse,
} from '@canopy/protocol/slack-thread-context';
import {
  getCurrentCanopyApiUser,
  isGuestPrincipal,
} from '@/lib/canopy-api-auth';
import { loggerFor } from '@/lib/logger';
import { CHANNEL_SLACK_TRACKING_WAKE_STORE } from './channel-tables/reply-store';
import type { SlackTrackingWakeStore } from './reply-store';
import type {
  SlackThreadContextBody,
  SlackThreadContextOutcome,
} from './thread-context';

export interface SlackThreadUpdatesDeps {
  readonly authenticate: (
    request: Request,
  ) => ReturnType<typeof getCurrentCanopyApiUser>;
  readonly store: Pick<SlackTrackingWakeStore, 'requestWake'>;
  readonly logger: { warn(message: string, meta?: object): void };
}

function productionDeps(): SlackThreadUpdatesDeps {
  return {
    authenticate: (request) => getCurrentCanopyApiUser(request),
    store: CHANNEL_SLACK_TRACKING_WAKE_STORE,
    logger: loggerFor('slack/thread-updates'),
  };
}

export async function requestSlackThreadUpdates(
  request: Request,
  body: SlackThreadContextBody,
  deps: SlackThreadUpdatesDeps = productionDeps(),
): Promise<SlackThreadContextOutcome<SlackThreadUpdatesResponse>> {
  try {
    const auth = await deps.authenticate(request);
    if (!auth.ok || isGuestPrincipal(auth.user)) {
      return { ok: false, refusal: 'unauthorized' };
    }
    if (!body.ok) return { ok: false, refusal: 'invalid_request' };
    const parsed = slackThreadUpdatesRequestSchema.safeParse(body.json);
    if (!parsed.success) return { ok: false, refusal: 'invalid_request' };
    await deps.store.requestWake(auth.user.id, parsed.data.chatId);
    return { ok: true, value: { ok: true } };
  } catch (error) {
    deps.logger.warn('slack.thread_updates.failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return { ok: false, refusal: 'unavailable' };
  }
}
