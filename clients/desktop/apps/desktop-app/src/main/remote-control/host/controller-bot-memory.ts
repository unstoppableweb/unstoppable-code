import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  BOT_MEMORY_REDACTED,
  botMemoryOriginForProject,
  isKnownMemoryMessage,
  isKnownNonMemoryCall,
  isKnownNonMemoryMessage,
  learnBotMemoryCalls,
  redactBotMemory,
  redactBotMemoryLines,
  type BotMemoryOrigin,
} from '../../memory/local/bot-memory-remote';

/**
 * Bot memory stays on this computer (CAN-8201): what a controller receives
 * (pushes and invoke results) drops or replaces Bot memory text. Non-Bot
 * chats pass through unchanged; a chat whose origin cannot be told is
 * treated as a Bot's on the channels that carry transcript text.
 */

/** What the host reads on this computer to decide a result. */
export interface ControllerBotMemoryReads {
  /** One transcript page through this computer's own handler. */
  transcriptPage(request: Record<string, unknown>): Promise<unknown>;
  /** The origin of the audit entry an Audit Trail transcript belongs to. */
  auditTranscriptOrigin(request: unknown): Promise<BotMemoryOrigin>;
  /** Paired chat search results without Bot memory matches or excerpts. */
  searchResults(results: unknown, query: unknown): Promise<unknown>;
}

/** Channels whose results carry chat transcript text. */
const TRANSCRIPT_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.chatGetTranscriptPage,
  IPC_CHANNELS.chatReadToolOutput,
  IPC_CHANNELS.chatSearchTranscript,
  IPC_CHANNELS.chatReadDelegationPage,
  IPC_CHANNELS.chatReadDelegationContent,
  IPC_CHANNELS.chatReadDelegationBlocks,
  IPC_CHANNELS.chatLoadTabs,
  IPC_CHANNELS.chatLoadArchives,
  IPC_CHANNELS.chatReadArchive,
  IPC_CHANNELS.chatGetState,
  IPC_CHANNELS.standaloneChatReadArchive,
  IPC_CHANNELS.activityReadChatWorkflowAgentTranscript,
]);

/** Older transcript pages read at most to decide one result. */
const LEARN_PAGE_LIMIT = 40;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The origin of the chat a request or push names. */
function requestOrigin(request: unknown): BotMemoryOrigin {
  if (!isRecord(request)) return 'unknown';
  if ('projectId' in request)
    return botMemoryOriginForProject(request.projectId);
  const source = request.source;
  if (isRecord(source)) {
    if (source.kind === 'worktree')
      return botMemoryOriginForProject(source.workspaceId);
    // A standalone chat belongs to a project, never to a Bot.
    if (source.kind === 'standalone') return 'other';
  }
  return 'unknown';
}

/** Records the calls in a Bot chat's event, even one a controller skips. */
export function learnControllerBotMemoryPush(
  channel: string,
  args: readonly unknown[],
): void {
  if (channel !== IPC_CHANNELS.chatEvent) return;
  if (requestOrigin(args[0]) !== 'other') learnBotMemoryCalls(args[0]);
}

/** A push as a controller may receive it. */
export function projectControllerBotMemoryPush(
  channel: string,
  args: unknown[],
): unknown[] {
  const origin = requestOrigin(args[0]);
  if (origin === 'other') return args;
  if (origin === 'unknown' && channel !== IPC_CHANNELS.chatEvent) return args;
  const projected = redactBotMemory(args[0]);
  return projected === args[0] ? args : [projected, ...args.slice(1)];
}

/** Pages a chat's transcript from the newest so its calls are known. */
async function learnTranscript(
  reads: ControllerBotMemoryReads,
  request: Record<string, unknown>,
  known: () => boolean,
): Promise<void> {
  const scope: Record<string, unknown> = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  };
  for (const key of ['target', 'archivedContainerId', 'standaloneHistory']) {
    if (request[key] !== undefined) scope[key] = request[key];
  }
  let before: number | undefined;
  for (let page = 0; page < LEARN_PAGE_LIMIT && !known(); page += 1) {
    let result: unknown;
    try {
      result = await reads.transcriptPage(
        before === undefined ? scope : { ...scope, before },
      );
    } catch {
      return;
    }
    learnBotMemoryCalls(result);
    if (!isRecord(result) || typeof result.before !== 'number') return;
    if (before !== undefined && result.before >= before) return;
    before = result.before;
  }
}

/** A byte-range read's reply with its text replaced and no next range. */
function redactedRange(
  response: Record<string, unknown>,
): Record<string, unknown> {
  const rest = Object.fromEntries(
    Object.entries(response).filter(([key]) => key !== 'nextOffset'),
  );
  return {
    ...rest,
    text: BOT_MEMORY_REDACTED,
    byteLength: Buffer.byteLength(BOT_MEMORY_REDACTED, 'utf8'),
  };
}

async function projectToolOutput(
  request: unknown,
  result: unknown,
  reads: ControllerBotMemoryReads,
): Promise<unknown> {
  const toolUseId = isRecord(request) ? request.toolUseId : undefined;
  if (!isKnownNonMemoryCall(toolUseId) && isRecord(request))
    await learnTranscript(reads, request, () =>
      isKnownNonMemoryCall(toolUseId),
    );
  if (isKnownNonMemoryCall(toolUseId)) return result;
  if (!isRecord(result)) return result;
  return redactedRange(result);
}

async function projectTranscriptSearch(
  request: unknown,
  result: unknown,
  reads: ControllerBotMemoryReads,
): Promise<unknown> {
  if (!isRecord(result) || !Array.isArray(result.matches)) return result;
  const matches: unknown[] = result.matches;
  const messageOf = (match: unknown): unknown =>
    isRecord(match) ? match.messageId : undefined;
  const decided = (): boolean =>
    matches.every(
      (match) =>
        isKnownNonMemoryMessage(messageOf(match)) ||
        isKnownMemoryMessage(messageOf(match)),
    );
  if (!decided() && isRecord(request))
    await learnTranscript(reads, request, decided);
  const kept = matches.filter((match) =>
    isKnownNonMemoryMessage(messageOf(match)),
  );
  if (kept.length === matches.length) return result;
  const removed = matches
    .filter((match) => !kept.includes(match))
    .reduce<number>(
      (total, match) =>
        total +
        (isRecord(match) && typeof match.count === 'number' ? match.count : 0),
      0,
    );
  const totalCount =
    typeof result.totalCount === 'number'
      ? Math.max(0, result.totalCount - removed)
      : result.totalCount;
  return { ...result, matches: kept, totalCount };
}

/** A content read names one block field of one message. */
function projectContentRead(request: unknown, result: unknown): unknown {
  const messageId = isRecord(request) ? request.messageId : undefined;
  if (isKnownNonMemoryMessage(messageId)) return redactBotMemory(result);
  if (!isRecord(result) || result.ok !== true || !isRecord(result.value))
    return result;
  return {
    ...result,
    value: redactedRange(result.value),
  };
}

async function projectAuditTranscript(
  request: unknown,
  result: unknown,
  reads: ControllerBotMemoryReads,
): Promise<unknown> {
  if (!isRecord(result) || result.type !== 'success') return result;
  let origin: BotMemoryOrigin;
  try {
    origin = await reads.auditTranscriptOrigin(request);
  } catch {
    origin = 'unknown';
  }
  if (origin === 'other') return result;
  return redactAuditTranscript(result);
}

/**
 * An Audit Trail transcript without Bot memory text: its provider lines
 * redacted, its injected local memory dropped.
 */
export function redactAuditTranscript(
  transcript: Record<string, unknown>,
): Record<string, unknown> {
  const lines = Array.isArray(transcript.lines)
    ? redactBotMemoryLines(
        transcript.lines.filter(
          (line): line is string => typeof line === 'string',
        ),
      )
    : transcript.lines;
  const prompts: unknown = transcript.injectedPrompts;
  const injectedPrompts = Array.isArray(prompts)
    ? prompts
        .filter(
          (prompt: unknown) =>
            !(isRecord(prompt) && prompt.kind === 'local_memory'),
        )
        .map((prompt: unknown): unknown =>
          isRecord(prompt) && typeof prompt.text === 'string'
            ? { ...prompt, text: redactBotMemoryLines([prompt.text])[0] }
            : prompt,
        )
    : prompts;
  return { ...transcript, lines, injectedPrompts };
}

/**
 * A Bot chat's workflow agent transcript (CAN-9286) without Bot memory
 * text: its provider lines and first task message redacted as an Audit
 * Trail transcript's are.
 */
function redactAgentTranscript(result: unknown): unknown {
  if (!isRecord(result) || !Array.isArray(result.lines)) return result;
  const lines = redactBotMemoryLines(
    result.lines.filter((line): line is string => typeof line === 'string'),
  );
  return typeof result.initialPrompt === 'string'
    ? {
        ...result,
        lines,
        initialPrompt: redactBotMemoryLines([result.initialPrompt])[0],
      }
    : { ...result, lines };
}

/** An invoke result as a controller may receive it. */
export async function projectControllerBotMemoryResult(
  channel: string,
  args: readonly unknown[],
  result: unknown,
  reads: ControllerBotMemoryReads,
): Promise<unknown> {
  const request = args[0];
  if (channel === IPC_CHANNELS.observabilityLoadTranscript)
    return projectAuditTranscript(request, result, reads);
  if (channel === IPC_CHANNELS.chatSearchQuery)
    return reads.searchResults(
      result,
      isRecord(request) ? request.query : undefined,
    );
  const origin = requestOrigin(request);
  if (origin === 'other') return result;
  if (origin === 'unknown' && !TRANSCRIPT_CHANNELS.has(channel)) return result;
  switch (channel) {
    case IPC_CHANNELS.chatReadToolOutput:
      return projectToolOutput(request, result, reads);
    case IPC_CHANNELS.chatSearchTranscript:
      return projectTranscriptSearch(request, result, reads);
    case IPC_CHANNELS.chatReadDelegationContent:
      return projectContentRead(request, result);
    case IPC_CHANNELS.activityReadChatWorkflowAgentTranscript:
      return redactAgentTranscript(result);
    default:
      return redactBotMemory(result);
  }
}
