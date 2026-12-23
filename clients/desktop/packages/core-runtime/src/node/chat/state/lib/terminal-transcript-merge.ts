import {
  blockFingerprint,
  LAYOUT_BLOCK_TYPES,
} from '@canopy/agent-transcript/lib/transcript-fingerprint';
import { isInputLedger } from '@canopy/agent-transcript/chat-state/chat-input-delivery';
import {
  redactToolCallInput,
  redactToolResultOutput,
} from '@canopy/agent-transcript/lib/tool-call-input-redaction';
import type { FileReference } from '@canopy/agent-transcript/types';
import type {
  ChatSendMessageRequest,
  PendingSystemInstruction,
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
import type { TurnDiffData } from '@canopy/agent-transcript/chat-state/activity-panel';
import type {
  ChatInputAttempt,
  ChatInputDeliveryRow,
} from '@canopy/protocol/remote-control/shell';
import { observeInputDelivery } from '../services/chat-input-delivery-state';

/*
 * CAN-6995: the pure steps of a Claude Code terminal transcript import, shared
 * by Electron main's in-process sync and core-daemon's
 * `core.chat.terminalTranscript.import`, so both hosts correlate, drop a
 * replayed prefix, settle and append exactly alike. Moved from
 * desktop-shared's terminal-input and terminal-user-text (which re-export it)
 * and from main's claude-terminal-transcript-sync.ts. Host-free: it reads only
 * the tab and messages it is given.
 */

export type {
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
export type { TurnDiffData } from '@canopy/agent-transcript/chat-state/activity-panel';

/** Internal submission identity (desktop-shared lib/terminal-presentation). */
const TERMINAL_TURN_MARKER = /^<!-- canopy-terminal-turn:([^\s<>]+) -->\r?\n/;

function stripTerminalTurnMarker(text: string): string {
  return text.replace(TERMINAL_TURN_MARKER, '');
}

/**
 * The pending system instruction wrapper the send path writes
 * (desktop-shared lib/pending-system-instructions, browser-safe, so it cannot
 * import this Node module): an instruction holding the reserved closing
 * delimiter is dropped.
 */
function formatPendingInstructionBlock(
  instructions: PendingSystemInstruction[] | undefined,
): string {
  const texts = (instructions ?? [])
    .map((instruction) => instruction.text.trim())
    .filter(
      (text) =>
        text.length > 0 &&
        !text.toLowerCase().includes('</system_instruction>'),
    );
  return texts.length > 0
    ? ['<system_instruction>', ...texts, '</system_instruction>'].join('\n')
    : '';
}

const CLAUDE_IMAGE_MARKER_PATTERN = /\[Image #\d+\]\s*/g;
const CLAUDE_IMAGE_SOURCE_LINE_PATTERN = /^\[Image: source: .*\]$/;

/**
 * Clean TUI attachment artifacts out of an imported user prompt so the
 * Canopy transcript matches a native send (one bubble of the user's own
 * words, attachments as pills): the Claude Code composer rewrites pasted
 * image paths into `[Image #N]` markers, appends `[Image: source: …]`
 * reference lines for pasted images, and older Canopy sends carried an
 * "Attached context paths:" block listing the pasted paths.
 */
export function sanitizeImportedUserText(
  text: string,
  convertedImagePaths: readonly string[] = [],
): string {
  // Only main-retained attachment-path lines are candidates for the TUI image
  // conversion. Do not reinterpret body text or infer authority from a marker.
  const imagePaths = new Set(
    convertedImagePaths.filter((filePath) => {
      const extension = filePath
        .slice(filePath.lastIndexOf('.') + 1)
        .toLowerCase();
      return IMAGE_EXTENSIONS.has(extension);
    }),
  );
  const unmarked = stripTerminalTurnMarker(text);
  const converted =
    imagePaths.size > 0
      ? unmarked
          .split('\n')
          .map((line) => (imagePaths.has(line.trim()) ? '[Image #1]' : line))
          .join('\n')
      : unmarked;
  const withoutMarkers = converted.replace(CLAUDE_IMAGE_MARKER_PATTERN, '');
  const kept: string[] = [];
  let inAttachedPathsBlock = false;
  for (const line of withoutMarkers.split('\n')) {
    const trimmed = line.trim();
    if (/^Attached context paths:$/i.test(trimmed)) {
      inAttachedPathsBlock = true;
      continue;
    }
    if (inAttachedPathsBlock) {
      if (trimmed === '' || trimmed === '-' || trimmed.startsWith('- ')) {
        continue;
      }
      inAttachedPathsBlock = false;
    }
    if (CLAUDE_IMAGE_SOURCE_LINE_PATTERN.test(trimmed)) {
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n').trim();
}

export const ATTACHMENT_MEDIA_TYPE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

const IMAGE_EXTENSIONS = new Set([
  ...Object.entries(ATTACHMENT_MEDIA_TYPE_EXTENSIONS)
    .filter(([mediaType]) => mediaType.startsWith('image/'))
    .map(([, extension]) => extension),
  'jpeg',
]);

function terminalRequestFromRow(
  tabId: string,
  row: ChatInputDeliveryRow<ChatSendMessageRequest> | undefined,
  includeNativeAutomation = false,
): ChatSendMessageRequest | undefined {
  const request = row && retainedTerminalAttempt(row) ? row.payload : undefined;
  if (!request || request.userMessageId !== row?.id || request.chatId !== tabId)
    return undefined;
  if (
    includeNativeAutomation &&
    request.nativeAutomationRunInputId === request.userMessageId
  )
    return request;
  if (
    request.agentSent &&
    request.agentSenderProvenance?.acceptedInputId === row.id &&
    request.hiddenContext?.kind === 'agent-sender-context'
  )
    return request;
  return undefined;
}

function retainedTerminalAttempt(
  row: ChatInputDeliveryRow<ChatSendMessageRequest>,
): ChatInputAttempt<ChatSendMessageRequest> | undefined {
  return row.attempts.find(
    (attempt) =>
      attempt.id === row.currentAttemptId &&
      attempt.generation === 'managed-terminal' &&
      attempt.withdrawnAt === undefined,
  );
}

/** Lookup only main-retained evidence. A public message id is correlation, not authority. */
export function retainedTerminalAgentInput(
  tab: PersistedChatTab,
  userMessageId: string,
): ChatSendMessageRequest | undefined {
  if (!isInputLedger(tab.inputDelivery)) return undefined;
  return terminalRequestFromRow(
    tab.id,
    tab.inputDelivery.rows.find((candidate) => candidate.id === userMessageId),
  );
}

/** Native scheduler handoffs and agent sends share the durable terminal ledger. */
export function retainedTerminalInput(
  tab: PersistedChatTab,
  userMessageId: string,
): ChatSendMessageRequest | undefined {
  if (!isInputLedger(tab.inputDelivery)) return undefined;
  return terminalRequestFromRow(
    tab.id,
    tab.inputDelivery.rows.find((candidate) => candidate.id === userMessageId),
    true,
  );
}

/** Update only the current, non-withdrawn attempt correlated to this input. */
export function observeTerminalInputDelivery(
  tab: PersistedChatTab,
  inputId: string,
  now: number,
  phase: 'picked-up' | 'unknown' = 'picked-up',
): PersistedChatTab {
  const ledger = tab.inputDelivery;
  if (!isInputLedger(ledger)) return tab;
  const row = ledger.rows.find((candidate) => candidate.id === inputId);
  if (!row || !terminalRequestFromRow(tab.id, row, true)) return tab;
  const attempt = retainedTerminalAttempt(row);
  if (!attempt) return tab;
  const updated = observeInputDelivery(
    ledger,
    {
      type: 'canopy_input_delivery',
      provider: attempt.provider,
      generation: attempt.generation,
      attemptId: attempt.id,
      phase,
    },
    now,
  );
  return updated === ledger ? tab : { ...tab, inputDelivery: updated };
}

/** Mirrors the terminal transport's path-only attachment suffix, not message authority. */
function terminalAttachmentSuffix(request: ChatSendMessageRequest): string {
  const browser = new Set(
    (request.attachmentPromptContexts ?? [])
      .filter((context) => context.promptKind === 'in-app-browser-resource')
      .map((context) => context.attachmentPath),
  );
  const linear = new Set(
    (request.attachmentPromptContexts ?? [])
      .filter((context) => context.promptKind === 'linear-ticket')
      .map((context) => context.attachmentPath),
  );
  const paths = (request.attachmentPaths ?? []).filter(
    (value, index, values) => values.indexOf(value) === index,
  );
  const browserPaths = paths.filter((value) => browser.has(value));
  const linearPaths = paths.filter((value) => linear.has(value));
  const references = [
    ...(request.fileReferences ?? []).map(
      (reference) => reference.absolutePath || reference.displayPath,
    ),
    ...paths.filter((value) => !browser.has(value) && !linear.has(value)),
  ].filter((value, index, values) => value && values.indexOf(value) === index);
  return [
    browserPaths.length
      ? `In-app browser resource attachments:\nThese were captured from the in-app browser session and may reference selected UI elements, page URL/title, locators, DOM excerpts, screenshots, viewport/theme, and recent console/network diagnostics.\n${browserPaths.map((value) => `- ${value}`).join('\n')}`
      : '',
    linearPaths.length
      ? `Linear ticket snapshot attachments:\nRead the referenced markdown file(s) and treat the ticket as the task's source context.\n${linearPaths.map((value) => `- ${value}`).join('\n')}`
      : '',
    references.join('\n'),
  ]
    .filter((part) => part.length > 0)
    .join('\n\n');
}

/**
 * Exact trusted-submission correlation, not delimiter parsing or text-derived
 * authority. Unrecognized terminal text is never assigned sender metadata.
 */
export function correlateTerminalAgentMessage(
  tab: PersistedChatTab,
  message: PersistedChatMessage,
): PersistedChatMessage {
  if (message.role !== 'user') return message;
  const ledger = tab.inputDelivery;
  if (!isInputLedger(ledger)) return message;
  const text = message.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
  for (const row of ledger.rows) {
    const request = terminalRequestFromRow(tab.id, row);
    if (!request) continue;
    const normalize = (value: string): string =>
      value
        .replace(/\r\n?/g, '\n')
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
        .trim();
    const baseSubmission = [
      formatPendingInstructionBlock(request.pendingSystemInstructions),
      request.hiddenContext?.text.trim() ?? '',
      request.text,
    ]
      .filter((part) => part.length > 0)
      .join('\n\n');
    const submission = [
      formatPendingInstructionBlock(request.pendingSystemInstructions),
      request.hiddenContext?.text.trim() ?? '',
      request.text,
      terminalAttachmentSuffix(request),
    ]
      .filter((part) => part.length > 0)
      .join('\n\n')
      .replace(/\r\n?/g, '\n')
      // Same normalization as the terminal bracketed-paste transport.
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
      .trim();
    const convertedSuffix = sanitizeImportedUserText(
      terminalAttachmentSuffix(request),
      [
        ...(request.attachmentPaths ?? []),
        ...(request.fileReferences ?? []).map(
          (reference) => reference.absolutePath || reference.displayPath,
        ),
      ],
    );
    const convertedSubmission = sanitizeImportedUserText(
      normalize([baseSubmission, convertedSuffix].filter(Boolean).join('\n\n')),
    );
    if (
      text !== submission &&
      text !== normalize(baseSubmission) &&
      text !== convertedSubmission
    )
      continue;
    return {
      id: row.id,
      role: 'user',
      timestamp:
        tab.messages.find((candidate) => candidate.id === row.id)?.timestamp ??
        message.timestamp,
      userMessageSource: 'agent',
      agentSent: request.agentSent,
      blocks: [
        ...(request.fileReferences?.length
          ? [
              {
                type: 'file_references' as const,
                references: request.fileReferences,
              },
            ]
          : []),
        { type: 'text', text: request.text },
      ],
      ...(request.attachmentPaths?.length
        ? { attachmentPaths: request.attachmentPaths }
        : {}),
      ...(request.attachmentPromptContexts?.length
        ? { attachmentPromptContexts: request.attachmentPromptContexts }
        : {}),
      ...(request.inputMode ? { inputMode: request.inputMode } : {}),
    };
  }
  return message;
}

/** Settle main-correlated imports in the same commit that appends their visible messages. */
export function settleTerminalAgentImports(
  tab: PersistedChatTab,
  messages: readonly PersistedChatMessage[],
  now: number,
): PersistedChatTab {
  if (!isInputLedger(tab.inputDelivery)) return tab;
  const delivered = new Set(
    messages
      .filter(
        (message) =>
          message.role === 'user' &&
          message.userMessageSource === 'agent' &&
          message.agentSent,
      )
      .map((message) => message.id),
  );
  let updated = tab;
  for (const row of tab.inputDelivery.rows) {
    if (!delivered.has(row.id) || !terminalRequestFromRow(tab.id, row))
      continue;
    updated = observeTerminalInputDelivery(updated, row.id, now);
  }
  return updated;
}

/**
 * Projected rows masked as a row projected now is. Rows stored before the
 * masking compare equal to their replay only in this form.
 */
export function maskedRows(
  messages: readonly PersistedChatMessage[],
): PersistedChatMessage[] {
  const toolNames = new Map<string, string>();
  return messages.map((message) => ({
    ...message,
    blocks: message.blocks.map((block) => {
      if (block.type === 'tool_use') {
        toolNames.set(block.toolUseId, block.toolName);
        return { ...block, input: redactToolCallInput(block.input) };
      }
      if (block.type !== 'tool_result') return block;
      const toolName = toolNames.get(block.toolUseId);
      return {
        ...block,
        output: redactToolResultOutput(toolName, block.output),
      };
    }),
  }));
}

/**
 * Layout-only messages are excluded from transcript comparison. Backed by the
 * shared `LAYOUT_BLOCK_TYPES` set so main and the renderer cannot drift again
 * — this copy used to be missing `claude_terminal_sync_warning`, so the two
 * dedupers disagreed about that one variant (CAN-3083).
 */
function isTranscriptLayoutMessage(message: PersistedChatMessage): boolean {
  return message.blocks.every((block) => LAYOUT_BLOCK_TYPES.has(block.type));
}

function messageFingerprint(message: PersistedChatMessage): string {
  return `${message.role}:${message.blocks.map(blockFingerprint).join('|')}`;
}

function comparableMessages(
  messages: PersistedChatMessage[],
): Array<{ index: number; fingerprint: string }> {
  const result: Array<{ index: number; fingerprint: string }> = [];
  messages.forEach((message, index) => {
    if (!isTranscriptLayoutMessage(message)) {
      result.push({ index, fingerprint: messageFingerprint(message) });
    }
  });
  return result;
}

export function dropReplayedExistingPrefix(
  existing: PersistedChatMessage[],
  incoming: PersistedChatMessage[],
): PersistedChatMessage[] {
  const existingComparable = comparableMessages(maskedRows(existing));
  const incomingComparable = comparableMessages(incoming);
  const max = Math.min(existingComparable.length, incomingComparable.length);
  for (let count = max; count > 0; count -= 1) {
    let matches = true;
    for (let i = 0; i < count; i += 1) {
      const existingIndex = existingComparable.length - count + i;
      if (
        existingComparable[existingIndex]?.fingerprint !==
        incomingComparable[i]?.fingerprint
      ) {
        matches = false;
        break;
      }
    }
    if (matches) {
      let start = (incomingComparable[count - 1]?.index ?? -1) + 1;
      while (
        start < incoming.length &&
        isTranscriptLayoutMessage(incoming[start])
      ) {
        start += 1;
      }
      return incoming.slice(start);
    }
  }
  return incoming;
}

export function appendUnique<T extends { id: string }>(
  items: T[],
  item: T,
): T[] {
  return items.some((candidate) => candidate.id === item.id)
    ? items
    : [...items, item];
}

/** One user root of a terminal chat's history and the outcome of its turn. */
export interface TerminalRootTurn {
  readonly id: string;
  readonly timestamp: number;
  /** A completed `turn_timer` landed in the turn. */
  readonly turnCompleted: boolean;
  /** The turn shows the person at least one visible assistant message. */
  readonly visibleOutput: boolean;
}

/** A visible reference's file name, inferring the separator from its locator. */
function referenceName(reference: FileReference): string {
  const posix =
    reference.absolutePath.startsWith('/') &&
    !reference.absolutePath.startsWith('//');
  for (const candidate of [reference.displayPath, reference.absolutePath]) {
    const name = candidate
      ?.trim()
      .split(posix ? /\// : /[\\/]/)
      .pop()
      ?.trim();
    if (name && name !== '.' && name !== '..' && !/^[A-Za-z]:$/.test(name))
      return name;
  }
  return '';
}

/**
 * Whether `message` is an assistant message a chat read shows with text, the
 * test desktop-shared's serializeVisibleReadMessage applies (visible, top
 * level, non-empty text or a named file reference).
 */
export function isVisibleAssistantOutput(
  message: PersistedChatMessage,
): boolean {
  if (
    message.role !== 'assistant' ||
    message.hidden === true ||
    message.parentBlockId !== undefined ||
    message.parentToolUseId !== undefined
  )
    return false;
  return message.blocks.some((block) =>
    block.type === 'text'
      ? block.text.trim().length > 0
      : block.type === 'file_references' &&
        block.references.some((reference) => referenceName(reference) !== ''),
  );
}

/**
 * The user roots of `messages` in order, each with its turn's outcome: what
 * watcher delivery needs from a terminal chat's full history, without its
 * content.
 */
export function terminalRootTurns(
  messages: readonly PersistedChatMessage[],
): TerminalRootTurn[] {
  const roots: TerminalRootTurn[] = [];
  let index = 0;
  const isRoot = (message: PersistedChatMessage): boolean =>
    message.role === 'user' && !message.parentToolUseId;
  while (index < messages.length) {
    const message = messages[index];
    index += 1;
    if (!message || !isRoot(message)) continue;
    let turnCompleted = false;
    let visibleOutput = false;
    while (index < messages.length) {
      const next = messages[index];
      if (!next || isRoot(next)) break;
      index += 1;
      turnCompleted ||= next.blocks.some(
        (block) =>
          block.type === 'turn_timer' && typeof block.completedAt === 'number',
      );
      visibleOutput ||= isVisibleAssistantOutput(next);
    }
    roots.push({
      id: message.id,
      timestamp: message.timestamp,
      turnCompleted,
      visibleOutput,
    });
  }
  return roots;
}

function messageHasTurnTimer(message: PersistedChatMessage): boolean {
  return message.blocks.some((block) => block.type === 'turn_timer');
}

export function messagesHaveTurnTimer(
  messages: PersistedChatMessage[],
): boolean {
  return messages.some(messageHasTurnTimer);
}

function latestUserMessageWithoutTurnDiff(
  messages: PersistedChatMessage[],
  turnDiffs: Record<string, TurnDiffData> | undefined,
): PersistedChatMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user' && !turnDiffs?.[message.id]) {
      return message;
    }
  }
  return undefined;
}

export function resolveTurnDiffUserMessageId(
  existingMessages: PersistedChatMessage[],
  importedMessages: PersistedChatMessage[],
  existingTurnDiffs: Record<string, TurnDiffData> | undefined,
): string | undefined {
  const importedUserMessage = importedMessages.find(
    (message) => message.role === 'user',
  );
  if (importedUserMessage) {
    return importedUserMessage.id;
  }
  return latestUserMessageWithoutTurnDiff(existingMessages, existingTurnDiffs)
    ?.id;
}

/** The terminal-changed settings that differ from the stored chat. */
export interface TerminalSettingsSync {
  model?: string;
  planMode?: boolean;
}

/** One message an import commits, with the parsed id correlation replaced. */
export interface TerminalImportedMessage {
  readonly message: PersistedChatMessage;
  readonly sourceId?: string;
  readonly kind: 'message' | 'correlatedPrompt' | 'fallbackTimer';
}

/**
 * The fallback turn timer message an import adds when the transcript
 * recorded no completed timer (Claude writes its duration after the Stop).
 */
export function fallbackTurnTimerMessage(timer: {
  readonly id: string;
  readonly startedAt?: number;
  readonly completedAt: number;
}): PersistedChatMessage {
  return {
    id: timer.id,
    role: 'system',
    timestamp: timer.completedAt,
    blocks: [
      {
        type: 'turn_timer',
        ...(typeof timer.startedAt === 'number'
          ? { startedAt: timer.startedAt }
          : {}),
        completedAt: timer.completedAt,
      },
    ],
  };
}

/** Settings the terminal changed, as a delta against the stored chat. */
export function terminalSettingsSync(
  tab: PersistedChatTab | undefined,
  detected: { readonly model?: string; readonly planMode?: boolean },
): TerminalSettingsSync {
  return {
    ...(detected.model !== undefined && detected.model !== tab?.model
      ? { model: detected.model }
      : {}),
    ...(detected.planMode !== undefined &&
    detected.planMode !== (tab?.planMode ?? false)
      ? { planMode: detected.planMode }
      : {}),
  };
}

/**
 * The messages one transcript sync imports into `tab`: each parsed message
 * correlated with the chat's retained terminal input, a prefix the chat
 * already holds dropped when the transcript was read from its start, then
 * the fallback turn timer when no completed timer landed.
 */
export function terminalImportedMessages(
  tab: PersistedChatTab | undefined,
  parsed: readonly PersistedChatMessage[],
  options: {
    readonly replayedFromStart: boolean;
    readonly fallbackTurnTimer?: {
      readonly id: string;
      readonly startedAt?: number;
      readonly completedAt: number;
    };
  },
): TerminalImportedMessage[] {
  const sources = new Map<PersistedChatMessage, PersistedChatMessage>();
  const correlated = parsed.map((message) => {
    const next = tab ? correlateTerminalAgentMessage(tab, message) : message;
    sources.set(next, message);
    return next;
  });
  const kept =
    correlated.length > 0 && options.replayedFromStart && tab
      ? dropReplayedExistingPrefix(tab.messages, correlated)
      : correlated;
  const imported: TerminalImportedMessage[] = kept.map((message) => {
    const source = sources.get(message);
    return source && source.id !== message.id
      ? { message, sourceId: source.id, kind: 'correlatedPrompt' }
      : { message, kind: 'message' };
  });
  const timer = options.fallbackTurnTimer;
  if (
    timer &&
    !messagesHaveTurnTimer(kept) &&
    !tab?.messages.some((message) => message.id === timer.id)
  )
    imported.push({
      message: fallbackTurnTimerMessage(timer),
      kind: 'fallbackTimer',
    });
  return imported;
}

/**
 * `tab` with an import applied, as one compatibility write: the correlated
 * agent inputs settled, each message whose id is new appended, the changed
 * settings and the matched turn diff.
 */
export function applyTerminalImport(
  tab: PersistedChatTab,
  imported: readonly PersistedChatMessage[],
  settingsSync: TerminalSettingsSync,
  turnDiffs: Record<string, TurnDiffData> | undefined,
  now: number,
): PersistedChatTab {
  return {
    ...settleTerminalAgentImports(tab, imported, now),
    messages: imported.reduce(appendUnique, tab.messages),
    ...(settingsSync.model !== undefined ? { model: settingsSync.model } : {}),
    ...(settingsSync.planMode !== undefined
      ? { planMode: settingsSync.planMode }
      : {}),
    ...(turnDiffs ? { turnDiffs: { ...tab.turnDiffs, ...turnDiffs } } : {}),
  };
}
