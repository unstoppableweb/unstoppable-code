/**
 * Bot modes (CAN-10151): main's one read of a Bot's effective mode, for
 * enforcement (S3/S4) and instructions (S5). It reads the stored values on
 * every call (nothing is cached) and decides through `resolveBotMode`, the
 * one resolver in `@canopy/protocol/bots/bot-mode`.
 *
 * Callers pass the workspace context current at the action and resolve again
 * at the write or send: a context change between two calls is seen by the
 * second. A stored value that cannot be read is not set, so the mode falls
 * through to the next source; `source` says which one decided. An
 * organization policy that cannot be read is `UNKNOWN_ORG_BOT_MODE_POLICY`.
 */
import {
  parseBotMode,
  resolveBotMode,
  UNKNOWN_ORG_BOT_MODE_POLICY,
  type BotMode,
  type EffectiveBotMode,
  type OrgBotModePolicy,
} from '@canopy/protocol/bots/bot-mode';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { readPreferencesFile } from '../lib/preferences-store';
import { readBotSettings } from './bot-settings';

export interface BotModeReaders {
  /** The Bot's own mode as stored (`null` or garbage is "use default"). */
  readonly readBotMode: (botId: BotId) => Promise<unknown>;
  /** The person's default as stored. */
  readonly readPersonalDefault: () => Promise<unknown>;
  /** The organization's policy, validated. Rejects when it can't be read. */
  readonly readOrgPolicy: (organizationId: string) => Promise<OrgBotModePolicy>;
}

/**
 * The organization's default and maximum Bot mode (CAN-10152), read through
 * the signed-in account's member config read. Signed out, offline or any
 * failed read rejects: the policy is unknown, not "not set". Loaded lazily so
 * this module stays light for its callers.
 */
export async function readSignedInOrgBotModePolicy(
  organizationId: string,
): Promise<OrgBotModePolicy> {
  const [{ getCanopyCloudCredentials }, settingsSession, settingsClient] =
    await Promise.all([
      import('../lib/canopy-cloud-account-store'),
      import('../canopy-cloud/settings-session'),
      import('../canopy-cloud/settings-client'),
    ]);
  const accountId = (await getCanopyCloudCredentials()).account?.id;
  if (!accountId) throw new Error('Signed-in account required.');
  const session = await settingsSession.acquireSettingsBridgeSession(accountId);
  return settingsClient.readOrgBotModePolicy(session, organizationId);
}

/**
 * CAN-10427: the Orchestrator's own mode as stored; `undefined` when not
 * set. It has no settings file, so it keeps it in the `appAdvisorBotMode`
 * preference, which only `saveOrchestratorBotMode` writes.
 */
export async function readOrchestratorBotMode(): Promise<BotMode | undefined> {
  return parseBotMode((await readPreferencesFile()).appAdvisorBotMode);
}

/**
 * A custom Bot's mode is in its settings file; the Orchestrator, which has
 * none, keeps its own in preferences (CAN-10427).
 */
async function readStoredBotMode(botId: BotId): Promise<unknown> {
  if (botId === APP_ADVISOR_BOT_ID) return readOrchestratorBotMode();
  return (await readBotSettings(botId)).botMode;
}

const DEFAULT_READERS: BotModeReaders = {
  readBotMode: readStoredBotMode,
  readPersonalDefault: async () => (await readPreferencesFile()).defaultBotMode,
  readOrgPolicy: readSignedInOrgBotModePolicy,
};

/** A read that fails is "not set", like a garbled value. */
async function readOrNotSet<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch {
    return undefined;
  }
}

/**
 * A policy that can't be read is unknown, not "not set": it caps the mode at
 * the built-in default (`UNKNOWN_ORG_BOT_MODE_POLICY`), never autopilot.
 */
async function readOrgPolicyOrUnknown(
  read: () => Promise<OrgBotModePolicy>,
): Promise<OrgBotModePolicy> {
  try {
    return await read();
  } catch {
    return UNKNOWN_ORG_BOT_MODE_POLICY;
  }
}

export async function getEffectiveBotMode(
  botId: BotId,
  context: WorkspaceContext,
  readers: BotModeReaders = DEFAULT_READERS,
  /**
   * Rejects when the organization's policy can't be read, instead of capping
   * at the unknown policy: for a caller that must not act on a guess.
   */
  options: { readonly strictOrgPolicy?: boolean } = {},
): Promise<EffectiveBotMode> {
  const [botMode, personalDefault, orgPolicy] = await Promise.all([
    readOrNotSet(() => readers.readBotMode(botId)),
    readOrNotSet(() => readers.readPersonalDefault()),
    context.kind === 'organization'
      ? options.strictOrgPolicy === true
        ? readers.readOrgPolicy(context.organizationId)
        : readOrgPolicyOrUnknown(() =>
            readers.readOrgPolicy(context.organizationId),
          )
      : Promise.resolve(undefined),
  ]);
  return resolveBotMode({ context, botMode, personalDefault, orgPolicy });
}
