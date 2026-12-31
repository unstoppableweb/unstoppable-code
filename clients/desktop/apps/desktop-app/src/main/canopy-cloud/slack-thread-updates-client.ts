import {
  SLACK_THREAD_UPDATES_CLIENT_TIMEOUT_MS,
  SLACK_THREAD_UPDATES_PATH,
  slackThreadUpdatesResponseSchema,
  type SlackThreadUpdatesRequest,
  type SlackThreadUpdatesResponse,
} from '@canopy/protocol/slack-thread-context';
import {
  requestCanopyCloudJson,
  type CanopyCloudCredentialContext,
} from './client';
import {
  postSlackThreadRoute,
  type SlackThreadContextFailure,
  type SlackThreadContextOutcome,
  type SlackThreadContextTransport,
} from './slack-thread-context-client';

/** The wait before the one retry of a wake the web couldn't take. */
export const SLACK_THREAD_UPDATES_RETRY_DELAY_MS = 5_000;

export interface SlackThreadUpdatesClient {
  /**
   * Asks the web to check the caller's tracked Slack requests in one tab
   * soon (slack work tracking). `route_missing` is expected from a web that
   * predates the route. A `network` or `unavailable` failure is retried
   * once after {@link SLACK_THREAD_UPDATES_RETRY_DELAY_MS}.
   */
  wake(
    request: SlackThreadUpdatesRequest,
    credentialContext?: CanopyCloudCredentialContext,
  ): Promise<SlackThreadContextOutcome<SlackThreadUpdatesResponse>>;
}

/** The transport this client uses; tests inject a fake. */
export type SlackThreadUpdatesTransport = (
  pathname: string,
  init: Parameters<SlackThreadContextTransport>[1] & {
    credentialContext?: CanopyCloudCredentialContext;
  },
) => Promise<unknown>;

const defaultTransport: SlackThreadUpdatesTransport = (pathname, init) =>
  requestCanopyCloudJson<unknown>(pathname, init);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retriable(failure: SlackThreadContextFailure): boolean {
  return (
    failure.kind === 'network' ||
    (failure.kind === 'refused' && failure.code === 'unavailable')
  );
}

/**
 * The desktop's thread-updates wake (slack work tracking), made with the
 * signed-in account's key. It carries only the tab's chat ID and grants
 * nothing: the web's reply worker checks every read and post itself.
 */
export function createSlackThreadUpdatesClient(
  transport: SlackThreadUpdatesTransport = defaultTransport,
  wait: (ms: number) => Promise<void> = delay,
): SlackThreadUpdatesClient {
  return {
    wake: async (request, credentialContext) => {
      const bound: SlackThreadContextTransport = (pathname, init) =>
        transport(pathname, {
          ...init,
          ...(credentialContext === undefined ? {} : { credentialContext }),
        });
      const send = (): Promise<
        SlackThreadContextOutcome<SlackThreadUpdatesResponse>
      > =>
        postSlackThreadRoute(
          bound,
          SLACK_THREAD_UPDATES_PATH,
          request,
          slackThreadUpdatesResponseSchema,
          SLACK_THREAD_UPDATES_CLIENT_TIMEOUT_MS,
          undefined,
        );
      const first = await send();
      if (first.ok || !retriable(first.failure)) return first;
      await wait(SLACK_THREAD_UPDATES_RETRY_DELAY_MS);
      return send();
    },
  };
}
