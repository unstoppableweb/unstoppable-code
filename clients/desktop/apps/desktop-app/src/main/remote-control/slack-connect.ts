// ---------------------------------------------------------------------------
// Connect Slack on this computer (CAN-7606, `slack:connect-this-computer`).
//
// One click, then Allow on Slack's own page. The shared setup
// (`this-computer-setup.ts`) gets this computer ready for Slack: the flag
// and account, the web's ownership and admission check, the prompt-free
// pairing expectation, Listen for Slack mentions and Allow incoming, and the
// pairing. Slack's own step then runs inside the same deadline, with the
// expectation still armed:
// 1. desktop-connect mints a single-use connect intent for this computer
//    (paired by then, so the web only mints it).
// 2. Opens the browser signed in as the captured account at the web's
//    hand-off, `/slack/connect?intent=…`, in strict mode: never a signed-out
//    page. The web starts Sign in with Slack there and goes straight to
//    Slack's consent page (or, where it can't, to Integrations, which does).
//
// The intent is never logged.
// ---------------------------------------------------------------------------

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

/** Above the route's own 60-second pairing bound. */
const DESKTOP_CONNECT_TIMEOUT_MS = 75_000;

const INTENT_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;

/** desktop-connect's refusals: the setup's, and its own intent cap. */
const SLACK_WEB_REFUSALS: readonly SlackConnectThisComputerFailure[] = [
  ...THIS_COMPUTER_SETUP_WEB_REFUSALS,
  'too_many_attempts',
];

/** What Connect Slack needs from main beyond the shared setup. */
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

/** Slack's own step once this computer is set up: intent, then browser. */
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

/**
 * Runs Connect Slack once; a call while a run is in progress joins it.
 * Never rejects.
 */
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
