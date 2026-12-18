// ---------------------------------------------------------------------------
// This computer's Slack interest profile sync (CAN-9803), wired to Electron
// main: the desktop sources, the block list, Slack listening, and the web
// core's `core.slack.interestProfile.put` as the signed-in account. A
// local-only build never shares one: its web core connection is a cloud
// client the chokepoint refuses, which reads as unavailable.
// ---------------------------------------------------------------------------

import { app } from 'electron';
import { CanopyClientError, createCanopyClient } from '@canopy/core-client';
import {
  CORE_SLACK_INTEREST_PROFILE_INSTRUCTIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  SLACK_INTEREST_PROFILE_ERROR_CODES,
  SlackInterestProfilePutResultSchema,
  composeCanopyInstructionRegistries,
  type SlackInterestTerm,
} from '@canopy/protocol/canopy-core';
import { messagingChannelListening } from '@canopy/protocol/messaging-channels';
import { connectWebCore } from '../canopy-cloud/web-core-connection';
import { desktopWebCoreBindingOptions } from '../ipc/cloud-chats';
import { logMainProcessInfo } from '../lib/main-process-logging';
import { readPreferencesFile } from '../lib/preferences-store';
import { messagingChannelEnabled } from '../remote-control/messaging-channel-enabled';
import {
  blockSlackInterestTerm,
  createSlackInterestResyncHooks,
  readSlackInterestBlockList,
} from './block-list';
import { DESKTOP_SLACK_INTEREST_SOURCES } from './desktop-sources';
import {
  buildSlackInterestTerms,
  type LocalSlackInterestTerm,
  type SlackInterestTermsBuild,
} from './interest-terms';
import type { SlackInterestTabDeps } from './terms-tab';
import {
  createSlackInterestSync,
  type SlackInterestListening,
  type SlackInterestPushOutcome,
  type SlackInterestSync,
} from './profile-sync';

const PUT = 'core.slack.interestProfile.put';
const CALL_TIMEOUT_MS = 20_000;

const DEFINITIONS = {
  queries: CORE_TRANSPORT_QUERY_DEFINITIONS,
  instructions: composeCanopyInstructionRegistries(
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    CORE_SLACK_INTEREST_PROFILE_INSTRUCTIONS,
  ),
  streams: {},
};

/** Whether this computer listens for Slack: the flag and the person's setting. */
export async function slackListeningOn(): Promise<boolean> {
  return (
    messagingChannelEnabled('slack') &&
    messagingChannelListening(await readPreferencesFile(), 'slack')
  );
}

/**
 * Slack listening for the sync: `never` when the person never turned it on
 * on this computer (neither its channel entry, which every writer since
 * CAN-9039 sets, nor the older key), so such an install never calls the web.
 */
async function slackListeningState(): Promise<SlackInterestListening> {
  const preferences = await readPreferencesFile();
  if (
    messagingChannelEnabled('slack') &&
    messagingChannelListening(preferences, 'slack')
  )
    return 'on';
  // Listening from before CAN-9039 kept only the older key.
  return preferences.messagingChannelRequestsEnabled.slack === undefined &&
    !preferences.slackOrchestratorRequestsEnabled
    ? 'never'
    : 'off';
}

/** Shares `terms` with the web core as the signed-in account. */
async function pushSlackInterestProfile(
  terms: readonly SlackInterestTerm[],
  account: string,
  canShare: () => boolean,
): Promise<SlackInterestPushOutcome> {
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  let client;
  try {
    // Not behind the cloud chats flag: the web core gates the operation.
    client = await createCanopyClient({
      connection: await connectWebCore(
        { ...desktopWebCoreBindingOptions(), isEnabled: (): boolean => true },
        signal,
      ),
      clientName: 'canopy-desktop-slack-interest',
      clientVersion: app.getVersion(),
      definitions: DEFINITIONS,
      signal,
    });
  } catch {
    return 'unavailable';
  }
  try {
    if (!client.manifest.has('operations', PUT)) return 'unavailable';
    // The handshake identifies the recipient even across an A → B → A
    // switch. Recheck the build here, after the asynchronous open and
    // immediately before dispatch. An empty profile only deletes terms.
    if (
      client.principal?.userId !== account ||
      (terms.length > 0 && !canShare())
    )
      return 'unavailable';
    SlackInterestProfilePutResultSchema.parse(
      await client.instruction(PUT, { terms: [...terms] }),
    );
    return 'stored';
  } catch (error) {
    return error instanceof CanopyClientError &&
      error.payload.code === SLACK_INTEREST_PROFILE_ERROR_CODES.notLinked
      ? 'not_linked'
      : 'failed';
  } finally {
    await client.close();
  }
}

/** The profile from the desktop sources and a block list read. */
async function buildFrom(
  blocked: ReadonlySet<string>,
): Promise<SlackInterestTermsBuild> {
  const built = await buildSlackInterestTerms(
    DESKTOP_SLACK_INTEREST_SOURCES,
    blocked,
  );
  for (const source of built.failedSources)
    logMainProcessInfo('Slack interest source unavailable', { source });
  return built;
}

/** The profile, or null when the block list can't be read. */
async function buildDesktopTerms(): Promise<SlackInterestTermsBuild | null> {
  const blocked = await readSlackInterestBlockList();
  return blocked === null ? null : buildFrom(blocked);
}

let sync: SlackInterestSync | null = null;

/**
 * The latest Slack interest profile this computer built (CAN-9803), or null
 * before the first: a relevance check never waits on the profile's sources.
 */
export function currentSlackInterestTerms():
  | readonly LocalSlackInterestTerm[]
  | null {
  return sync === null ? null : sync.currentTerms();
}

/**
 * The latest profile built, for an agent's Slack tab (CAN-9847): the
 * running sync's, after a sync when it has none yet, or one built here when
 * the sync hasn't started or built none (signed out).
 */
async function slackInterestTermsForTab(): Promise<
  readonly LocalSlackInterestTerm[]
> {
  const built = sync === null ? null : await sync.builtTerms();
  if (built !== null) return built;
  return (await buildDesktopTerms())?.terms ?? [];
}

/** An agent's Slack tab over this computer's sync and block list. */
export const DESKTOP_SLACK_INTEREST_TAB: SlackInterestTabDeps = {
  listening: slackListeningOn,
  offered: (): boolean => messagingChannelEnabled('slack'),
  readBlockList: readSlackInterestBlockList,
  terms: slackInterestTermsForTab,
  block: (source, text) =>
    blockSlackInterestTerm(source, text, signedInAccount),
};

/** Only a successful read with no entry proves the person signed out. */
async function signedInAccount(): Promise<string | null | undefined> {
  const { readCanopyCloudAccountWithStatus } =
    await import('../lib/canopy-cloud-account-store');
  const read = await readCanopyCloudAccountWithStatus();
  if (read.status !== 'ok') return undefined;
  return read.entry === null ? null : read.entry.account?.id || undefined;
}

/**
 * Starts the sync and its change listeners; returns the stop. Idempotent:
 * a second start returns the first one's stop.
 */
export function startSlackInterestProfileSync(): () => void {
  if (sync !== null) return stopSlackInterestProfileSync;
  // Each sync owns its generation, including while a stopped sync drains.
  const resyncHooks = createSlackInterestResyncHooks(
    buildFrom,
    signedInAccount,
  );
  const started = createSlackInterestSync({
    account: signedInAccount,
    listening: slackListeningState,
    build: resyncHooks.build,
    push: (terms, account) =>
      pushSlackInterestProfile(terms, account, resyncHooks.canShare),
    reflected: resyncHooks.reflected,
    now: () => Date.now(),
    setTimeout: (callback, ms) => {
      const handle = setTimeout(callback, ms);
      handle.unref?.();
      return { cancel: (): void => clearTimeout(handle) };
    },
    log: (message, meta) => logMainProcessInfo(message, meta),
  });
  sync = started;
  void (async (): Promise<void> => {
    const [
      { subscribeCommittedPreferences },
      {
        addWorktreePrStatusChangeListener,
        removeWorktreePrStatusChangeListener,
      },
      { subscribeDaemonBotEvents },
      { onSlackInterestBlockListChanged },
      { subscribeCanopyCloudAccountChanges },
    ] = await Promise.all([
      import('../lib/preferences-committed'),
      import('../lib/pr-status-change-emitter'),
      import('../lib/daemon-bots-route'),
      import('./block-list'),
      import('../lib/canopy-cloud-account-store'),
    ]);
    if (sync !== started) return;
    let listening: boolean | null = null;
    const onPullRequest = (): void => started.request();
    addWorktreePrStatusChangeListener(onPullRequest);
    const unsubscribes = [
      subscribeCommittedPreferences((preferences) => {
        const next = messagingChannelListening(preferences, 'slack');
        if (listening !== null && next !== listening) started.request();
        listening = next;
      }),
      subscribeDaemonBotEvents((event) => {
        if (event.kind === 'registry_changed') started.request();
      }),
      // A removal shares the smaller profile at once.
      onSlackInterestBlockListChanged(() => void started.syncNow()),
      // Another account (or the same one back) syncs its own profile, which
      // also pays a removal still owed to it (CAN-9910).
      subscribeCanopyCloudAccountChanges(() => started.accountChanged()),
      (): void => removeWorktreePrStatusChangeListener(onPullRequest),
    ];
    stopListeners = (): void => {
      for (const unsubscribe of unsubscribes) unsubscribe();
    };
  })();
  return stopSlackInterestProfileSync;
}

let stopListeners: () => void = () => undefined;

function stopSlackInterestProfileSync(): void {
  stopListeners();
  stopListeners = (): void => undefined;
  sync?.dispose();
  sync = null;
}
