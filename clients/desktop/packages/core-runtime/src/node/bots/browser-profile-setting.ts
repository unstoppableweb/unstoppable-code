import type { BotBrowserProfileSetting } from '@canopy/protocol/canopy-core';

export interface BotNamedBrowserProfile {
  readonly profileId: string;
  readonly displayName: string;
  readonly allowEnable: boolean;
}

export interface BotBrowserProfileHost {
  readNamed(profileId: string): Promise<BotNamedBrowserProfile | null>;
  createNamed(
    operationId: string,
    displayName: string,
  ): Promise<BotNamedBrowserProfile>;
}

export class BotBrowserProfileUnknownError extends Error {
  constructor(readonly unreadable: boolean = false) {
    super('unknown_browser_profile');
    this.name = 'BotBrowserProfileUnknownError';
  }
}

export class BotBrowserProfileCreateRefusedError extends Error {
  constructor(readonly code: 'invalid_request' | 'operation_conflict') {
    super('browser_profile_not_created');
    this.name = 'BotBrowserProfileCreateRefusedError';
  }
}

export class BotBrowserProfileAgentAccessOffError extends Error {
  constructor() {
    super('browser_profile_agent_access_off');
    this.name = 'BotBrowserProfileAgentAccessOffError';
  }
}

export async function assertBotBrowserProfileSavable(
  host: BotBrowserProfileHost | undefined,
  setting: BotBrowserProfileSetting,
): Promise<void> {
  if (setting.kind !== 'named') return;
  if (host === undefined) throw new BotBrowserProfileUnknownError(true);
  let profile: BotNamedBrowserProfile | null;
  try {
    profile = await host.readNamed(setting.profileId);
  } catch {
    throw new BotBrowserProfileUnknownError(true);
  }
  if (profile === null) throw new BotBrowserProfileUnknownError();
  if (!profile.allowEnable) throw new BotBrowserProfileAgentAccessOffError();
}

export function botBrowserProfileCreateOperationId(proposalId: string): string {
  return `${proposalId}-browser-profile`;
}
