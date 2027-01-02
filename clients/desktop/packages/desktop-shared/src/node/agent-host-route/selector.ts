import { isAgentDaemonHostingRequired } from '@canopy/core-runtime/node/agent/hosting';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import { MAIN_MAY_HOST_CHATS } from './main-chat-hosting';

export type AgentHostRoute = 'daemon' | 'in_process';

function routeFromRows(rows: readonly StorageOwnershipRow[]): AgentHostRoute {
  return isAgentDaemonHostingRequired(rows) ? 'daemon' : 'in_process';
}

export function selectAgentHostRoute(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
): AgentHostRoute {
  return MAIN_MAY_HOST_CHATS ? routeFromRows(rows) : 'daemon';
}
