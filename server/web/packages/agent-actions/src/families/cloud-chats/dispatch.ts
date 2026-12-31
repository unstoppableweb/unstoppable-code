import type { AgentActionResponse } from '../../response';
import type { AgentActionCall } from '../../surface/family';
import type { CloudChatAction } from './actions';

export interface CloudChatsPort<H> {
  list(call: AgentActionCall<H>): Promise<AgentActionResponse<string>>;
  open(
    input: { chatId: string },
    call: AgentActionCall<H>,
  ): Promise<AgentActionResponse<string>>;
}

export function dispatchCloudChatsAction<H>(
  action: CloudChatAction,
  port: CloudChatsPort<H>,
  call: AgentActionCall<H>,
): Promise<AgentActionResponse<string>> {
  return action.type === 'cloud_chats.list'
    ? port.list(call)
    : port.open({ chatId: action.chatId }, call);
}
