import { evaluateBrowserUserServerFlag } from './browser-user-server-flag';
import type { BrowserFeatureFlagUser } from './context';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.cloudAgentTasks;

function e2eAgentTasksOverride(): boolean | null {
  if (
    process.env.NODE_ENV === 'production' ||
    process.env.CANOPY_PORTAL_E2E !== '1'
  ) {
    return null;
  }
  return process.env.CANOPY_PORTAL_E2E_CLOUD_AGENT_TASKS !== '0';
}

export async function isCloudAgentTasksEnabledForChat(chat: {
  readonly ownerRoutingUser?: BrowserFeatureFlagUser;
}): Promise<boolean> {
  const override = e2eAgentTasksOverride();
  if (override !== null) return override;
  if (chat.ownerRoutingUser === undefined) return false;
  return evaluateBrowserUserServerFlag(
    FLAG,
    chat.ownerRoutingUser,
    'cloud agent tasks',
  );
}
