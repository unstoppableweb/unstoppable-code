// ---------------------------------------------------------------------------
// `POST /api/v1/slack/thread-updates` (slack work tracking): the desktop's
// wake push after a turn ended in one of its Slack tabs. It asks the reply
// worker to check the caller's tracked requests in that tab soon, by stamping
// a wake request the tracking waker (`tracking-waker.ts`) turns into a reply
// job; web pods can't publish to the reply topic themselves.
//
// It grants nothing: it answers `{ ok: true }` whether or not a row matched or
// was written, and the reply worker still re-resolves the sender before every
// read and post. It reads and returns no Slack content.
// ---------------------------------------------------------------------------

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
import { MODE_SLACK_WAKE_REQUEST } from './channel-tables/stores';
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
    // Keyed by account and tab, so the table set is read per call (CAN-9008).
    store: MODE_SLACK_WAKE_REQUEST,
    logger: loggerFor('slack/thread-updates'),
  };
}

/** `POST /api/v1/slack/thread-updates`. */
export async function requestSlackThreadUpdates(
  request: Request,
  body: SlackThreadContextBody,
  deps: SlackThreadUpdatesDeps = productionDeps(),
): Promise<SlackThreadContextOutcome<SlackThreadUpdatesResponse>> {
  try {
    // 1. The caller: a desktop key, never a guest.
    const auth = await deps.authenticate(request);
    if (!auth.ok || isGuestPrincipal(auth.user)) {
      return { ok: false, refusal: 'unauthorized' };
    }
    // 2. The body.
    if (!body.ok) return { ok: false, refusal: 'invalid_request' };
    const parsed = slackThreadUpdatesRequestSchema.safeParse(body.json);
    if (!parsed.success) return { ok: false, refusal: 'invalid_request' };
    // 3. The wake: only the caller's own tracked rows in that tab.
    await deps.store.requestWake(auth.user.id, parsed.data.chatId);
    return { ok: true, value: { ok: true } };
  } catch (error) {
    deps.logger.warn('slack.thread_updates.failed', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return { ok: false, refusal: 'unavailable' };
  }
}
