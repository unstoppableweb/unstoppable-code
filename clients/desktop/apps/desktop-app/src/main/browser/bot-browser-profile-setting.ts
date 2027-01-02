import {
  BOT_GRANTS,
  type BotBrowserProfileSetting,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { BotNamedBrowserProfile } from '@canopy/core-runtime/node/bots/browser-profile-setting';
import { BrowserProfileError } from '@canopy/desktop-shared/browser-profile-error';
import type { BrowserProfileRecord } from '@canopy/protocol/browser-profiles';
import { isBotsExperimentEnabled } from '../bots/gate';
import { getDesktopCanopyRuntime } from '../canopy-runtime/desktop-runtime-access';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';

const READ_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main-bot-browser-profile-read',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [BOT_GRANTS.read],
};

export async function readBotBrowserProfileSetting(
  botId: BotId,
): Promise<BotBrowserProfileSetting | null> {
  if (!isBotsExperimentEnabled()) return null;
  try {
    const { browserProfile } = await getDesktopCanopyRuntime().query(
      'core.bots.browserProfile.get',
      { botId },
      { caller: READ_CALLER },
    );
    return isBotsExperimentEnabled() ? browserProfile : null;
  } catch (error) {
    if (!isBotsExperimentEnabled()) return null;
    throw error;
  }
}

function namedForBot(record: BrowserProfileRecord): BotNamedBrowserProfile {
  return {
    profileId: record.profileId,
    displayName: record.displayName,
    allowEnable: record.agentPermissions.allowEnable,
  };
}

export async function readNamedBrowserProfileForBot(
  profileId: string,
): Promise<BotNamedBrowserProfile | null> {
  const { getBrowserProfileService } =
    await import('./browser-profile-service');
  const service = getBrowserProfileService();
  await service.ensureReady();
  try {
    const record = await service.repository.get(profileId);
    return record.kind === 'named' ? namedForBot(record) : null;
  } catch (error) {
    if (
      error instanceof BrowserProfileError &&
      error.code === 'profile_unavailable'
    )
      return null;
    throw error;
  }
}

export async function createNamedBrowserProfileForBot(
  operationId: string,
  displayName: string,
): Promise<BotNamedBrowserProfile> {
  const { getBrowserProfileService } =
    await import('./browser-profile-service');
  const service = getBrowserProfileService();
  await service.ensureReady();
  return namedForBot(
    await service.repository.createNamed(operationId, {
      displayName,
      allowEnable: true,
      allowClear: false,
    }),
  );
}

export function browserProfileCreateRefusal(
  error: unknown,
): 'invalid_request' | 'operation_conflict' | null {
  if (!(error instanceof BrowserProfileError)) return null;
  return error.code === 'invalid_request' || error.code === 'operation_conflict'
    ? error.code
    : null;
}
