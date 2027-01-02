import type { CanopyControlConnectionIdentity } from '@canopy/core-runtime/node';
import {
  CORE_CHAT_CLI_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { CliLoginSessionCheck } from './cli-chat-person';

export function withCliChatGrants(
  caller: CanopyCallerDescriptor,
  connection: CanopyControlConnectionIdentity,
  inLoginSession: CliLoginSessionCheck,
): CanopyCallerDescriptor {
  if (connection.owner || connection.peer || connection.window !== null)
    return caller;
  return {
    ...caller,
    grants: [
      ...caller.grants,
      CORE_CHAT_CLI_GRANTS.use,
      ...(inLoginSession(connection)
        ? [CORE_CHAT_CLI_GRANTS.loginSession]
        : []),
    ],
  };
}
