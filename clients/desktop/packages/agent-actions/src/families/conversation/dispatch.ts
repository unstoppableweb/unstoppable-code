import type { AgentActionResponse } from '../../response';
import {
  defineAgentActionFamily,
  type AgentActionCall,
  type AgentActionFamily,
} from '../../surface/family';
import {
  CONVERSATION_ACTION_TYPES,
  conversationActionSchema,
  type ConversationAction,
} from './actions';
import { conversationActionCatalog } from './catalog';

export interface ConversationPort<H> {
  read(
    input: { cursor?: string },
    call: AgentActionCall<H>,
  ): Promise<AgentActionResponse<string>>;
}

export function dispatchConversationAction<H>(
  action: ConversationAction,
  port: ConversationPort<H>,
  call: AgentActionCall<H>,
): Promise<AgentActionResponse<string>> {
  return port.read(
    action.cursor === undefined ? {} : { cursor: action.cursor },
    call,
  );
}

export function createConversationActionFamily<H>(
  port: ConversationPort<H>,
): AgentActionFamily<H> {
  return defineAgentActionFamily({
    id: 'conversation',
    types: CONVERSATION_ACTION_TYPES,
    actionSchema: conversationActionSchema,
    catalog: () => conversationActionCatalog,
    supportedTypes: (capabilities) =>
      CONVERSATION_ACTION_TYPES.filter((type) =>
        capabilities.actionTypes.includes(type),
      ),
    dispatch: (action, call) => dispatchConversationAction(action, port, call),
  });
}
