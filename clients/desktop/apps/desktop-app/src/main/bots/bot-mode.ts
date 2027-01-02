import {
  parseStoredBotMode,
  resolveBotMode,
  UNKNOWN_ORG_BOT_MODE_POLICY,
  type BotMode,
  type BotModeResolverInput,
  type EffectiveBotMode,
  type OrgBotModePolicy,
} from '@canopy/protocol/bots/bot-mode';
import { APP_ADVISOR_BOT_ID, type BotId } from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  arePreferencesUnconfirmed,
  peekPreferencesLoadError,
  readPreferencesFile,
  readPreferencesFileDetailed,
} from '../lib/preferences-store';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readBotSettings } from './bot-settings';

export interface BotModeReaders {
  readonly readBotMode: (botId: BotId) => Promise<unknown>;
  readonly readPersonalDefault: () => Promise<unknown>;
  readonly readOrgPolicy: (organizationId: string) => Promise<OrgBotModePolicy>;
  readonly isLimitKnown: (botId: BotId) => Promise<boolean>;
}

export function shareRunningRead<T>(
  running: Map<string, Promise<T>>,
  key: string,
  read: () => Promise<T>,
): Promise<T> {
  const current = running.get(key);
  if (current !== undefined) return current;
  const started = read().finally(() => running.delete(key));
  running.set(key, started);
  return started;
}

const runningPolicyReads = new Map<string, Promise<OrgBotModePolicy>>();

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
  return shareRunningRead(
    runningPolicyReads,
    `${accountId}\n${organizationId.toLowerCase()}`,
    async () =>
      settingsClient.readOrgBotModePolicy(
        await settingsSession.acquireSettingsBridgeSession(accountId),
        organizationId,
      ),
  );
}

async function readPreferenceMode(
  key: 'appAdvisorBotMode' | 'defaultBotMode',
): Promise<BotMode | undefined> {
  const mode = parseStoredBotMode((await readPreferencesFile())[key]);
  if (
    mode === undefined &&
    (arePreferencesUnconfirmed() || peekPreferencesLoadError() !== null)
  )
    throw new Error('Preferences could not be read.');
  return mode;
}

export async function readOrchestratorBotMode(): Promise<BotMode | undefined> {
  return readPreferenceMode('appAdvisorBotMode');
}

async function readStoredBotMode(botId: BotId): Promise<unknown> {
  if (botId === APP_ADVISOR_BOT_ID) return readOrchestratorBotMode();
  return (await readBotSettings(botId)).botMode;
}

export const DEFAULT_BOT_MODE_READERS: BotModeReaders = {
  readBotMode: readStoredBotMode,
  readPersonalDefault: () => readPreferenceMode('defaultBotMode'),
  readOrgPolicy: readSignedInOrgBotModePolicy,
  isLimitKnown: async (botId) =>
    (await import('./bot-owner-scope')).isBotModeLimitKnown(botId),
};

async function readStrictModePreferences(): Promise<PreferencesData> {
  const { preferences, authority } = await readPreferencesFileDetailed();
  if (authority === 'unreadable')
    throw new Error('The saved Bot approval preferences could not be read.');
  return preferences;
}

export const STRICT_BOT_MODE_READERS: BotModeReaders = {
  ...DEFAULT_BOT_MODE_READERS,
  readBotMode: async (botId) => {
    if (botId === APP_ADVISOR_BOT_ID)
      return (await readStrictModePreferences()).appAdvisorBotMode;
    const { getBotSettingsInDaemon } = await import('../lib/daemon-bots-route');
    return (await getBotSettingsInDaemon({ botId })).botMode;
  },
  readPersonalDefault: async () =>
    (await readStrictModePreferences()).defaultBotMode,
};

interface StoredModeRead {
  readonly value: unknown;
  readonly failed: boolean;
}

async function readStoredMode(
  read: () => Promise<unknown>,
  strictPolicy = false,
): Promise<StoredModeRead> {
  try {
    return { value: await read(), failed: false };
  } catch (error) {
    if (strictPolicy) throw error;
    logMainProcessWarn('[bots] stored mode not read', error);
    return { value: undefined, failed: true };
  }
}

async function isLimitKnown(
  botId: BotId,
  readers: BotModeReaders,
): Promise<boolean> {
  try {
    return await readers.isLimitKnown(botId);
  } catch (error) {
    logMainProcessWarn('[bots] organization mode limit not known', error);
    return false;
  }
}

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
  readers: BotModeReaders | undefined = undefined,
  options: {
    readonly strictOrgPolicy?: boolean;
    readonly strictPolicy?: boolean;
  } = {},
): Promise<EffectiveBotMode> {
  const { strictPolicy } = options;
  const source =
    readers ??
    (strictPolicy ? STRICT_BOT_MODE_READERS : DEFAULT_BOT_MODE_READERS);
  const [botMode, personalDefault, orgPolicy] = await Promise.all([
    readStoredMode(() => source.readBotMode(botId), strictPolicy),
    readStoredMode(() => source.readPersonalDefault(), strictPolicy),
    context.kind === 'organization'
      ? strictPolicy || options.strictOrgPolicy === true
        ? source.readOrgPolicy(context.organizationId)
        : readOrgPolicyOrUnknown(() =>
            source.readOrgPolicy(context.organizationId),
          )
      : Promise.resolve(undefined),
  ]);
  const input: BotModeResolverInput = {
    context,
    botMode: botMode.value,
    personalDefault: personalDefault.value,
    orgPolicy,
    readFailed: botMode.failed || personalDefault.failed,
  };
  const effective = resolveBotMode(input);
  if (effective.source !== 'built-in' || (await isLimitKnown(botId, source)))
    return effective;
  return resolveBotMode({ ...input, readFailed: true });
}
