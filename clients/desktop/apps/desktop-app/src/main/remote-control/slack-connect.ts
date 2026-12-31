import type {
  MessagingThisComputerSetupFailure,
  SlackConnectThisComputerFailure,
  SlackConnectThisComputerResult,
} from '@canopy/desktop-shared/types';
import type { CanopyCloudCredentialContext } from '../canopy-cloud/client';
import type { StrictAuthenticatedCloudPageResult } from '../canopy-cloud/authenticated-cloud-page';
import {
  SLACK_DESKTOP_CONNECT_PATH,
  SLACK_DESKTOP_CONNECT_PREPARE_PATH,
} from '@canopy/protocol/slack-link';
import { slackConnectHandoffPath } from '@canopy/protocol/settings/account-slack-link';
import {
  THIS_COMPUTER_SETUP_WEB_REFUSALS,
  createThisComputerSetupRunner,
  refusalFromBody,
  refusalFromError,
  refused,
  runThisComputerSetup,
  type SetupStep,
  type ThisComputerSetupContext,
  type ThisComputerSetupDeps,
} from './this-computer-setup';

export { SLACK_DESKTOP_CONNECT_PATH, SLACK_DESKTOP_CONNECT_PREPARE_PATH };

const DESKTOP_CONNECT_TIMEOUT_MS = 75_000;

const INTENT_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;

const SLACK_WEB_REFUSALS: readonly SlackConnectThisComputerFailure[] = [
  ...THIS_COMPUTER_SETUP_WEB_REFUSALS,
  'too_many_attempts',
];

export interface SlackConnectDeps extends ThisComputerSetupDeps {
  openStrictCloudPage(
    path: string,
    credentialContext: CanopyCloudCredentialContext,
  ): Promise<StrictAuthenticatedCloudPageResult>;
}

type SlackStep = SetupStep<
  void,
  SlackConnectThisComputerFailure | MessagingThisComputerSetupFailure
>;

async function connectSlackStep(
  context: ThisComputerSetupContext,
  deps: SlackConnectDeps,
): Promise<SlackStep> {
  let intent: string;
  try {
    const body = await context.post(
      SLACK_DESKTOP_CONNECT_PATH,
      {
        deviceId: context.deviceId,
        installId: context.installId,
        repair: false,
      },
      DESKTOP_CONNECT_TIMEOUT_MS,
    );
    const value =
      typeof body === 'object' && body !== null && !Array.isArray(body)
        ? Object.fromEntries(Object.entries(body))
        : null;
    if (value === null) return refused('failed');
    if (typeof value.intent !== 'string' || !INTENT_PATTERN.test(value.intent))
      return refused(refusalFromBody(value, SLACK_WEB_REFUSALS));
    intent = value.intent;
  } catch (error) {
    context.throwIfAborted();
    return refused(refusalFromError(error, SLACK_WEB_REFUSALS));
  }
  context.throwIfAborted();

  const opened = await deps.openStrictCloudPage(
    slackConnectHandoffPath(intent),
    context.credentials,
  );
  if (opened.ok) return { ok: true, value: undefined };
  switch (opened.reason) {
    case 'unavailable':
      return refused('signed_out');
    case 'identity_changed':
      return refused('identity_changed');
    case 'browser_failed':
      return refused('browser_failed');
    case 'failed':
      return refused('failed');
  }
}

const runConnect =
  createThisComputerSetupRunner<SlackConnectThisComputerResult>();

export function connectSlackThisComputer(
  deps: SlackConnectDeps,
): Promise<SlackConnectThisComputerResult> {
  return runConnect('slack:connect', async () => {
    const result = await runThisComputerSetup('slack', deps, (context) =>
      connectSlackStep(context, deps),
    );
    return result.ok ? { ok: true } : result;
  });
}
