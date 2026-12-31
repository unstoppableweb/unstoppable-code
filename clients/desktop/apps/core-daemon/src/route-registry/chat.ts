import { DAEMON_CHAT_INPUT_DELIVERY_OPERATIONS } from '../chat-host-input-delivery';
import { DAEMON_CHAT_ORG_MEMORY_OPERATIONS } from '../chat-host-org-memory';
import { DAEMON_CHAT_OWED_HISTORY_OPERATIONS } from '../chat-host-owed-history';
import { DAEMON_CHAT_PROVIDER_INGEST_OPERATIONS } from '../chat-host-provider-ingest';
import { CORE_CHAT_HANDOFF_SUMMARY_OPERATIONS } from '@canopy/core-runtime/node/chat/handoff-summary';
import { DAEMON_CHAT_APPROVAL_RECEIPT_OPERATIONS } from '../chat-host-approval-receipt';
import { DAEMON_CHAT_INGEST_OPERATIONS } from '../chat-host-ingest';
import { DAEMON_CHAT_REMOTE_ANSWER_OPERATIONS } from '../chat-host-remote-answer';
import { DAEMON_CHAT_SCOPE_OPERATIONS } from '../chat-host-scope';
import { daemonChatTurnAudit } from '../chat-turn-run-audit';
import { DAEMON_CHAT_TURN_ORIGIN_OPERATIONS } from '../chat-host-turn-origin';
import { DAEMON_CHAT_SESSION_RULE_OPERATIONS } from '../chat-host-session-rule';
import { DAEMON_CLI_CHAT_OPERATIONS } from '../cli-chat-host';
import { DAEMON_VOICE_OPERATIONS } from '../voice-chat-host';
import type { DaemonRouteRegistryDomain } from './types';

export const CHAT_ROUTE_REGISTRY: DaemonRouteRegistryDomain = {
  leaseBoundOperations: [
    ...DAEMON_CHAT_SCOPE_OPERATIONS,
    ...CORE_CHAT_HANDOFF_SUMMARY_OPERATIONS,
    'core.chat.codexThread.fork',
    ...DAEMON_CHAT_REMOTE_ANSWER_OPERATIONS,
    'core.chat.turn.launch',
    'core.chat.question.respond',
    ...DAEMON_CHAT_ORG_MEMORY_OPERATIONS,
    ...DAEMON_CHAT_OWED_HISTORY_OPERATIONS,
    ...DAEMON_CHAT_PROVIDER_INGEST_OPERATIONS,
    ...DAEMON_CHAT_INGEST_OPERATIONS,
    ...DAEMON_CHAT_TURN_ORIGIN_OPERATIONS,
    ...DAEMON_CHAT_SESSION_RULE_OPERATIONS,
    ...DAEMON_CHAT_APPROVAL_RECEIPT_OPERATIONS,
    ...DAEMON_CHAT_INPUT_DELIVERY_OPERATIONS,
    ...DAEMON_VOICE_OPERATIONS,
    ...DAEMON_CLI_CHAT_OPERATIONS,
    ...daemonChatTurnAudit.operations,
  ],
};
