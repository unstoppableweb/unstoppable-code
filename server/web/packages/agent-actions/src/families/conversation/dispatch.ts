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

/**
 * Host-owned reads of the conversation behind the current messaging channel
 * tab's request (CAN-9004). The host takes the tab and its channel from the
 * call's runtime, never from the model, and refuses outside a channel tab
 * or for a channel with no earlier messages to read.
 */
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
