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

export interface ConnectorScopeTarget {
  projectId: string;
  worktreeId: string;
}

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

export const resolveCachedConnectorScope = resolveConnectorScope;
