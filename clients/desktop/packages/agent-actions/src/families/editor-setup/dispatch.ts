import type { AgentActionResponse } from '../../response';
import type { AgentActionCall } from '../../surface/family';
import type { EditorSetupAction } from './actions';

export interface EditorSetupPort<H> {
  openReview(
    input: { workspaceId?: string },
    call: AgentActionCall<H>,
  ): Promise<AgentActionResponse<string>>;
}

export function dispatchEditorSetupAction<H>(
  action: EditorSetupAction,
  port: EditorSetupPort<H>,
  call: AgentActionCall<H>,
): Promise<AgentActionResponse<string>> {
  return port.openReview(
    { ...(action.workspaceId ? { workspaceId: action.workspaceId } : {}) },
    call,
  );
}
