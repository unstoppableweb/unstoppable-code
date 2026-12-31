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
import { issueSnapshotAttachments } from '@canopy/protocol/issue-trackers';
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

export type {
  PersistedChatMessage,
  PersistedChatTab,
} from '@canopy/agent-transcript/chat-state/types';
export type { TurnDiffData } from '@canopy/agent-transcript/chat-state/activity-panel';

const TERMINAL_TURN_MARKER = /^<!-- canopy-terminal-turn:([^\s<>]+) -->\r?\n/;

function stripTerminalTurnMarker(text: string): string {
  return text.replace(TERMINAL_TURN_MARKER, '');
}

function terminalTurnMarkerId(text: string): string | undefined {
  const encoded = TERMINAL_TURN_MARKER.exec(text)?.[1];
  if (!encoded) return undefined;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
}

export function formatPendingInstructionBlock(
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

export function sanitizeImportedUserText(
  text: string,
  convertedImagePaths: readonly string[] = [],
): string {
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

function terminalPlanRequestFromRow(
  tabId: string,
  row: ChatInputDeliveryRow<ChatSendMessageRequest>,
): ChatSendMessageRequest | undefined {
  const request =
    row.terminalPlan && retainedTerminalAttempt(row) ? row.payload : undefined;
  if (
    !request ||
    request.userMessageId !== row.id ||
    request.chatId !== tabId ||
    request.agentSent ||
    request.hiddenContext
  )
    return undefined;
  return request;
}

const PLAN_IMPORT_CLOCK_SLACK_MS = 2_000;

function planRowCanTake(
  row: ChatInputDeliveryRow<ChatSendMessageRequest>,
  at: number,
  markerId: string | undefined,
  taken: ReadonlySet<string> | undefined,
): boolean {
  if (taken?.has(row.id)) return false;
  if (markerId !== undefined && markerId !== row.id) return false;
  const claim = row.terminalPlan?.claim;
  const attempt = retainedTerminalAttempt(row);
  if (!claim || !attempt || at < claim.at - PLAN_IMPORT_CLOCK_SLACK_MS)
    return false;
  return (
    attempt.turnSettledAt === undefined ||
    at <= attempt.turnSettledAt + PLAN_IMPORT_CLOCK_SLACK_MS
  );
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

function terminalAttachmentSuffix(request: ChatSendMessageRequest): string {
  const browser = new Set(
    (request.attachmentPromptContexts ?? [])
      .filter((context) => context.promptKind === 'in-app-browser-resource')
      .map((context) => context.attachmentPath),
  );
  const issueSnapshots = issueSnapshotAttachments(
    request.attachmentPromptContexts,
  );
  const issues = issueSnapshots.paths;
  const paths = (request.attachmentPaths ?? []).filter(
    (value, index, values) => values.indexOf(value) === index,
  );
  const browserPaths = paths.filter((value) => browser.has(value));
  const issuePaths = paths.filter((value) => issues.has(value));
  const references = [
    ...(request.fileReferences ?? []).map(
      (reference) => reference.absolutePath || reference.displayPath,
    ),
    ...paths.filter((value) => !browser.has(value) && !issues.has(value)),
  ].filter((value, index, values) => value && values.indexOf(value) === index);
  return [
    browserPaths.length
      ? `In-app browser resource attachments:\nThese were captured from the in-app browser session and may reference selected UI elements, page URL/title, locators, DOM excerpts, screenshots, viewport/theme, and recent console/network diagnostics.\n${browserPaths.map((value) => `- ${value}`).join('\n')}`
      : '',
    issuePaths.length
      ? `${issueSnapshots.heading}:\nRead the referenced markdown file(s) and treat the ticket as the task's source context.\n${issuePaths.map((value) => `- ${value}`).join('\n')}`
      : '',
    references.join('\n'),
  ]
    .filter((part) => part.length > 0)
    .join('\n\n');
}

export function correlateTerminalAgentMessage(
  tab: PersistedChatTab,
  message: PersistedChatMessage,
  taken?: Set<string>,
): PersistedChatMessage {
  if (message.role !== 'user') return message;
  const ledger = tab.inputDelivery;
  if (!isInputLedger(ledger)) return message;
  const raw = message.blocks
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('\n');
  const markerId = terminalTurnMarkerId(raw);
  const planRows = ledger.rows
    .filter((row) => terminalPlanRequestFromRow(tab.id, row) !== undefined)
    .reverse();
  for (const row of [
    ...ledger.rows.filter((row) => row.terminalPlan === undefined),
    ...planRows,
  ]) {
    const plan = terminalPlanRequestFromRow(tab.id, row);
    if (plan && !planRowCanTake(row, message.timestamp, markerId, taken))
      continue;
    const request = plan ?? terminalRequestFromRow(tab.id, row);
    if (!request) continue;
    const text = plan ? stripTerminalTurnMarker(raw) : raw;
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
    if (plan) taken?.add(row.id);
    const saved = plan
      ? tab.messages.find((candidate) => candidate.id === row.id)
      : undefined;
    if (saved) return saved;
    if (plan)
      return {
        id: row.id,
        role: 'user',
        timestamp: message.timestamp,
        userMessageSource: 'human',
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

export interface TerminalRootTurn {
  readonly id: string;
  readonly timestamp: number;
  readonly turnCompleted: boolean;
  readonly visibleOutput: boolean;
}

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

function isRootPrompt(message: PersistedChatMessage): boolean {
  return message.role === 'user' && !message.parentToolUseId;
}

export function terminalRootTurns(
  messages: readonly PersistedChatMessage[],
): TerminalRootTurn[] {
  const roots: TerminalRootTurn[] = [];
  let index = 0;
  while (index < messages.length) {
    const message = messages[index];
    index += 1;
    if (!message || !isRootPrompt(message)) continue;
    let turnCompleted = false;
    let visibleOutput = false;
    while (index < messages.length) {
      const next = messages[index];
      if (!next || isRootPrompt(next)) break;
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

function messagesHaveTurnTimer(messages: PersistedChatMessage[]): boolean {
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

export interface TerminalTurnWindow {
  readonly userMessageId?: string;
  readonly promptAt?: number;
  readonly after: number;
  readonly until: number;
}

const PROMPT_HOOK_LAG_MS = 10_000;

function isTranscriptPrompt(message: PersistedChatMessage): boolean {
  return isRootPrompt(message) && message.userMessageSource === undefined;
}

function promptTimes({ promptAt, after, until }: TerminalTurnWindow): {
  readonly from: number;
  readonly to: number;
} {
  if (promptAt === undefined) return { from: after, to: until };
  if (promptAt <= after)
    return {
      from: promptAt - PROMPT_HOOK_LAG_MS,
      to: Math.min(promptAt, until),
    };
  return {
    from: after,
    to: until <= after ? promptAt : Math.min(promptAt, until),
  };
}

function terminalTurnStart(
  messages: readonly PersistedChatMessage[],
  turnWindow: TerminalTurnWindow,
): number {
  const { userMessageId, promptAt } = turnWindow;
  const named = messages.findIndex(
    (message) => message.id === userMessageId && isRootPrompt(message),
  );
  if (named >= 0) return named;
  const { from, to } = promptTimes(turnWindow);
  let start = -1;
  messages.forEach((message, index) => {
    const { timestamp } = message;
    if (!isTranscriptPrompt(message) || timestamp <= from || timestamp > to)
      return;
    if (
      start < 0 ||
      (promptAt === undefined
        ? timestamp < messages[start].timestamp
        : timestamp >= messages[start].timestamp)
    )
      start = index;
  });
  return start;
}

export function resolveTurnDiffUserMessageId(
  existingMessages: PersistedChatMessage[],
  importedMessages: PersistedChatMessage[],
  existingTurnDiffs: Record<string, TurnDiffData> | undefined,
  turnWindow?: TerminalTurnWindow,
): string | undefined {
  if (turnWindow) {
    const messages = importedMessages.reduce(appendUnique, existingMessages);
    const start = terminalTurnStart(messages, turnWindow);
    const id = start < 0 ? undefined : messages[start].id;
    return id !== undefined && !existingTurnDiffs?.[id] ? id : undefined;
  }
  const importedUserMessage = importedMessages.find(
    (message) => message.role === 'user',
  );
  if (importedUserMessage) {
    return importedUserMessage.id;
  }
  return latestUserMessageWithoutTurnDiff(existingMessages, existingTurnDiffs)
    ?.id;
}

export interface TerminalSettingsSync {
  model?: string;
  planMode?: boolean;
}

export interface TerminalImportedMessage {
  readonly message: PersistedChatMessage;
  readonly sourceId?: string;
  readonly kind: 'message' | 'correlatedPrompt' | 'fallbackTimer';
}

export function fallbackTurnTimerIndex(
  existingMessages: PersistedChatMessage[],
  importedMessages: PersistedChatMessage[],
  timerId: string,
  turnWindow?: TerminalTurnWindow,
): number | undefined {
  if (existingMessages.some((message) => message.id === timerId))
    return undefined;
  if (!turnWindow)
    return messagesHaveTurnTimer(importedMessages)
      ? undefined
      : importedMessages.length;
  const messages = importedMessages.reduce(appendUnique, existingMessages);
  const start = terminalTurnStart(messages, turnWindow);
  if (start < 0) return undefined;
  const next = messages.findIndex(
    (message, index) =>
      index > start &&
      isRootPrompt(message) &&
      !(isTranscriptPrompt(message) && message.timestamp <= turnWindow.until),
  );
  const turn = messages.slice(start, next < 0 ? undefined : next);
  if (messagesHaveTurnTimer(turn)) return undefined;
  if (next < 0) return importedMessages.length;
  const index = importedMessages.indexOf(messages[next]);
  return index < 0 ? undefined : index;
}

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
    readonly turnWindow?: TerminalTurnWindow;
  },
): TerminalImportedMessage[] {
  const sources = new Map<PersistedChatMessage, PersistedChatMessage>();
  const taken = new Set<string>();
  const correlated = parsed.map((message) => {
    const next = tab
      ? correlateTerminalAgentMessage(tab, message, taken)
      : message;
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
  const timerIndex =
    timer &&
    fallbackTurnTimerIndex(
      tab?.messages ?? [],
      kept,
      timer.id,
      options.turnWindow,
    );
  if (timer && timerIndex !== undefined)
    imported.splice(timerIndex, 0, {
      message: fallbackTurnTimerMessage(timer),
      kind: 'fallbackTimer',
    });
  return imported;
}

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
