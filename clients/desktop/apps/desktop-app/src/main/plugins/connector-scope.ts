import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import {
  PERSONAL_CONNECTOR_SCOPE,
  type ConnectorScope,
} from '@canopy/desktop-shared/lib/connector-scope';
import { readConnectorScopeInDaemon } from '../lib/daemon-organization-layer-route';
import { pluginDefaultsWorkspaceId } from './plugin-defaults-revision';

/** Where a chat or run's connectors are resolved. */
export interface ConnectorScopeTarget {
  projectId: string;
  worktreeId: string;
}

/**
 * The connector scope of a chat or run (CAN-6231), from its workspace's
 * persisted ownership. Surfaces outside a workspace (App Advisor, the
 * pipeline editor, a standalone chat with no workspace) are Personal, as are
 * plan and review chats, which inherit no defaults
 * (`chatSurfaceUsesGlobalPluginDefaults`). Never throws: an owner that cannot
 * be read is the organization case it cannot rule out
 * (`connectorScopeForOwnership`).
 */
export async function resolveConnectorScope(
  target: ConnectorScopeTarget,
): Promise<ConnectorScope> {
  if (
    target.projectId === APP_ADVISOR_PROJECT_ID ||
    target.projectId === PIPELINE_EDITOR_PROJECT_ID ||
    target.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    target.projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
    (target.projectId === STANDALONE_CHAT_PROJECT_ID && !target.worktreeId)
  )
    return PERSONAL_CONNECTOR_SCOPE;
  try {
    return await readConnectorScopeInDaemon(pluginDefaultsWorkspaceId(target));
  } catch {
    return { kind: 'org-workspace' };
  }
}

// All callers now read the daemon's authoritative W5 view. No config-write
// subscription or ownership memo survives on the desktop.
export const resolveCachedConnectorScope = resolveConnectorScope;
