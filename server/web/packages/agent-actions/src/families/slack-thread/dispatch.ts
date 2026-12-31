import type { AgentActionResponse } from '../../response';
import type { AgentActionCall } from '../../surface/family';
import type { SlackThreadAction } from './actions';

export interface SlackThreadPort<H> {
  read(
    input: { cursor?: string },
    call: AgentActionCall<H>,
  ): Promise<AgentActionResponse<string>>;
  openFile(
    input: { handle: string },
    call: AgentActionCall<H>,
  ): Promise<AgentActionResponse<string>>;
}

export function dispatchSlackThreadAction<H>(
  action: SlackThreadAction,
  port: SlackThreadPort<H>,
  call: AgentActionCall<H>,
): Promise<AgentActionResponse<string>> {
  if (action.type === 'slack_thread.read') {
    return port.read(
      action.cursor === undefined ? {} : { cursor: action.cursor },
      call,
    );
  }
  return port.openFile({ handle: action.handle }, call);
}
