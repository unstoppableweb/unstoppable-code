import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  type AppAdvisorAction,
  type AppAdvisorBrowserAction,
  type AppAdvisorRendererToolRequest,
} from '../types';

export function isAppAdvisorBrowserAction(
  action: AppAdvisorAction,
): action is AppAdvisorBrowserAction {
  return action.type.startsWith('browser.');
}

import {
  REMOTE_SURFACES,
  type RemoteSurface,
} from '@canopy/protocol/remote-control';
export {
  REMOTE_SURFACES,
  type RemoteSurface,
} from '@canopy/protocol/remote-control';

export function isRemoteSurface(value: unknown): value is RemoteSurface {
  return REMOTE_SURFACES.some((surface) => surface === value);
}

export function targetsAppAdvisorSurface(
  request: AppAdvisorRendererToolRequest,
): boolean {
  return (
    request.kind === 'ask_user_question' ||
    (request.kind === 'dispatch_action' &&
      isAppAdvisorBrowserAction(request.action) &&
      !request.action.projectId &&
      !request.action.worktreeId) ||
    (request.kind === 'show_files' &&
      isBotProjectId(request.payload.target.projectId))
  );
}
