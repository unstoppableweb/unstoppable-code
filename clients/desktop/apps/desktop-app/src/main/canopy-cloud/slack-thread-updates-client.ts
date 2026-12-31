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

export const SLACK_THREAD_UPDATES_RETRY_DELAY_MS = 5_000;

export interface SlackThreadUpdatesClient {
  wake(
    request: SlackThreadUpdatesRequest,
    credentialContext?: CanopyCloudCredentialContext,
  ): Promise<SlackThreadContextOutcome<SlackThreadUpdatesResponse>>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retriable(failure: SlackThreadContextFailure): boolean {
  return (
    failure.kind === 'network' ||
    (failure.kind === 'refused' && failure.code === 'unavailable')
  );
}

export function createSlackThreadUpdatesClient(): SlackThreadUpdatesClient {
  return {
    wake: async (request, credentialContext) => {
      const bound: SlackThreadContextTransport = (pathname, init) =>
        requestCanopyCloudJson<unknown>(pathname, {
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
      await delay(SLACK_THREAD_UPDATES_RETRY_DELAY_MS);
      return send();
    },
  };
}
