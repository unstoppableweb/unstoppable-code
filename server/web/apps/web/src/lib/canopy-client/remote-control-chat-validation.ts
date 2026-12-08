import { parseAgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { RemoteControlChatMessageView } from '@/components/remote-control/remote-control-types';
import {
  readRemoteControlToolOccurrence,
  readChatAutoResume,
  readChatPromptSource,
  readChatWatcherFired,
  readRemoteControlToolOutputLocator,
  type RemoteControlChatPart,
  type RemoteControlChatMessage,
  type RemoteControlChatToolFamily,
} from '@canopy/protocol/remote-control/shell';

const PART_KIND_FLAGS: Record<RemoteControlChatPart['kind'], true> = {
  mcp_activation: true,
  text: true,
  tool_use: true,
  tool_result: true,
  thinking: true,
  attachment: true,
  image: true,
  agent: true,
  turn_timer: true,
  steering: true,
  prompt_source: true,
  compaction: true,
  account_switch: true,
  mods_skipped: true,
  voice_turn: true,
  hook_start: true,
  automation_start: true,
  terminal_sync_warning: true,
  revert: true,
  rebase_resolution: true,
  pull_request_workflow: true,
  safety_denial: true,
};
const PART_KINDS: ReadonlySet<string> = new Set(Object.keys(PART_KIND_FLAGS));

const TOOL_FAMILY_FLAGS: Record<RemoteControlChatToolFamily, true> = {
  read: true,
  edit: true,
  write: true,
  plan: true,
  bash: true,
  grep: true,
  glob: true,
  todo: true,
  web: true,
  agent: true,
  'ask-user': true,
  'script-output': true,
  skill: true,
  monitor: true,
  claude: true,
  watcher: true,
  canopy: true,
  graph: true,
  'app-advisor': true,
  'pipeline-editor': true,
  'computer-use': true,
  unknown: true,
};
const TOOL_FAMILIES: ReadonlySet<string> = new Set(
  Object.keys(TOOL_FAMILY_FLAGS),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Check the discriminated part envelope without trusting view/wire casts. */
export function isRemoteControlChatPart(
  value: unknown,
): value is RemoteControlChatPart {
  if (!isRecord(value)) return false;
  const kind = value['kind'];
  if (typeof kind !== 'string' || !PART_KINDS.has(kind)) return false;
  const toolFamily = value['toolFamily'];
  return (
    toolFamily === undefined ||
    (typeof toolFamily === 'string' && TOOL_FAMILIES.has(toolFamily))
  );
}

/** Accept a parts array only when every entry is a valid discriminated part. */
export function isRemoteControlChatParts(
  value: unknown,
): value is RemoteControlChatPart[] {
  return Array.isArray(value) && value.every(isRemoteControlChatPart);
}

/**
 * Keep the valid portion of a wire parts array while tolerating version skew.
 * Desktop and web can deploy independently, so a newer producer may send a
 * part discriminator an older browser does not know yet. Dropping that one
 * part preserves the message's text and every understood tool/thinking block.
 */
export function filterRemoteControlChatParts(
  value: unknown,
): RemoteControlChatPart[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const filtered = value
    .filter(isRemoteControlChatPart)
    .map(validateToolIdentity);
  return filtered.length > 0 || value.length === 0 ? filtered : undefined;
}

/**
 * Drop read metadata the browser cannot trust: an invalid locator, and a
 * damaged occurrence together with every locator it vouches for.
 */
function validateToolIdentity(
  part: RemoteControlChatPart,
): RemoteControlChatPart {
  const { occurrence, outputLocator, ...rest } = part;
  const occurrenceValid =
    occurrence === undefined ||
    readRemoteControlToolOccurrence(occurrence) !== undefined;
  const locator = occurrenceValid
    ? readRemoteControlToolOutputLocator(outputLocator)
    : undefined;
  const data = isRecord(part.data) ? part.data : undefined;
  const result = data && isRecord(data.result) ? data.result : undefined;
  let nextData = part.data;
  if (data && result && 'outputLocator' in result) {
    const { outputLocator: resultLocator, ...resultRest } = result;
    const kept = occurrenceValid
      ? readRemoteControlToolOutputLocator(resultLocator)
      : undefined;
    nextData = {
      ...data,
      result: kept ? { ...resultRest, outputLocator: kept } : resultRest,
    };
  }
  if (
    occurrenceValid &&
    nextData === part.data &&
    (outputLocator === undefined || locator !== undefined)
  )
    return part;
  return {
    ...rest,
    ...(nextData === undefined ? {} : { data: nextData }),
    ...(occurrenceValid && occurrence ? { occurrence } : {}),
    ...(locator ? { outputLocator: locator } : {}),
  };
}

/** Map a browser `RemoteControlChatMessageView` to the neutral wire `RemoteControlChatMessage`. */
export function viewToRemoteControlChatMessage(
  view: RemoteControlChatMessageView,
): RemoteControlChatMessage {
  const role: RemoteControlChatMessage['role'] =
    view.role === 'assistant' || view.role === 'system' ? view.role : 'user';
  const createdAtMs = toEpochMs(view.occurredAt);
  const parts: RemoteControlChatMessage['parts'] = filterRemoteControlChatParts(
    view.parts,
  );
  const autoResume =
    view.role === 'user'
      ? readChatAutoResume({ autoResume: view.autoResume, parts })
      : undefined;
  const promptSource = autoResume
    ? 'automated'
    : readChatPromptSource({ parts });
  const agentSent =
    view.role === 'user'
      ? (parseAgentSentInfo('agentSent' in view ? view.agentSent : undefined) ??
        undefined)
      : undefined;
  const watcherFired =
    view.role === 'user' ? readChatWatcherFired({ parts }) : undefined;
  return {
    messageId: view.localMessageId,
    ...(agentSent ? { agentSent } : {}),
    ...(watcherFired ? { watcherFired } : {}),
    ...(autoResume ? { autoResume } : {}),
    ...(promptSource ? { promptSource } : {}),
    ...(view.role === 'user' && view.continuesTurn === true
      ? { continuesTurn: true }
      : {}),
    ...(view.presentationOrder === undefined
      ? {}
      : { presentationOrder: view.presentationOrder }),
    ...(view.clientRequestId === undefined
      ? {}
      : { clientRequestId: view.clientRequestId }),
    ...(view.author === undefined ? {} : { author: view.author }),
    chatId: view.localChatId,
    role,
    status: normalizeStatus(view.status),
    text: view.content,
    parts,
    ...(view.hasAgentActivity === true ? { hasAgentActivity: true } : {}),
    ...(view.attachments !== undefined && view.attachments.length > 0
      ? { attachments: view.attachments }
      : {}),
    // A custom Bot's silent reply and chip project, read from its history
    // (CAN-8412); absent for every other chat.
    ...(role === 'assistant' && view.silent === true
      ? {
          silent: true,
          ...(view.silentInput === undefined
            ? {}
            : { silentInput: view.silentInput }),
        }
      : {}),
    ...(role === 'user' && view.contextProjectId !== undefined
      ? { contextProjectId: view.contextProjectId }
      : {}),
    createdAtMs,
    updatedAtMs: createdAtMs,
  };
}

function normalizeStatus(status: string): RemoteControlChatMessage['status'] {
  switch (status) {
    case 'streaming':
    case 'pending':
      return 'streaming';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'complete';
  }
}

function toEpochMs(occurredAt: string): number {
  const parsed = Date.parse(occurredAt);
  return Number.isNaN(parsed) ? 0 : parsed;
}
