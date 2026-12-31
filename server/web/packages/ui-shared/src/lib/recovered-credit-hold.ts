import {
  isCanopyProxyErrorBody,
  parseCanopyProxyError,
} from '@canopy/protocol';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import type { PersistedChatMessage } from '@canopy/agent-transcript/types';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';

type Message = PersistedChatMessage | RemoteControlChatMessage;

export const NO_INTERRUPTED_CREDIT_REFUSALS: ReadonlySet<string> =
  new Set<string>();

const PERSISTED_TOOL_BLOCKS: ReadonlySet<string> = new Set([
  'tool_use',
  'tool_result',
  'codex_agent_call',
]);
const PROJECTED_TOOL_PARTS: ReadonlySet<string> = new Set([
  'tool_use',
  'tool_result',
  'agent',
]);

function messageKey(message: Message): string {
  return 'messageId' in message ? message.messageId : message.id;
}

function startsRootTurn(message: Message): boolean {
  if (!('messageId' in message))
    return !message.hidden && isRootUserTurnBoundary(message);
  const parts = message.parts ?? [];
  return (
    message.role === 'user' &&
    message.continuesTurn !== true &&
    !(parts.length > 0 && parts.every((part) => part.kind === 'tool_result'))
  );
}

function canRenderProxyFailure(message: Message, text: string): boolean {
  return (
    message.role === 'system' ||
    (message.role === 'assistant' &&
      (('messageId' in message && message.status === 'failed') ||
        isCanopyProxyErrorBody(text)))
  );
}

function readsAsCreditRefusal(message: Message, text: string): boolean {
  return (
    parseCanopyProxyError(text)?.code === 'no_billing_source' &&
    canRenderProxyFailure(message, text)
  );
}

export function createCreditRefusalScan(): {
  visit: (message: Message, parsedRefusal?: boolean) => boolean | undefined;
  ids: () => ReadonlySet<string>;
} {
  let inTurn = false;
  let activity = false;
  let ids: Set<string> | undefined;
  return {
    visit(message, parsedRefusal) {
      if (startsRootTurn(message)) {
        inTurn = true;
        activity = false;
      }
      if (
        message.role === 'user' ||
        (!('messageId' in message) && message.hidden)
      )
        return undefined;
      let latest: boolean | undefined;
      const record = (): void => {
        latest = inTurn && activity;
        if (latest) (ids ??= new Set()).add(messageKey(message));
      };
      if ('messageId' in message) {
        const refusal =
          parsedRefusal ?? readsAsCreditRefusal(message, message.text);
        let beforeText = true;
        for (const part of message.parts ?? []) {
          if (beforeText && part.followsText === true) {
            if (refusal) record();
            beforeText = false;
          }
          if (PROJECTED_TOOL_PARTS.has(part.kind)) activity = true;
        }
        if (refusal && beforeText) record();
        return latest;
      }
      for (const block of message.blocks) {
        if (PERSISTED_TOOL_BLOCKS.has(block.type)) activity = true;
        else if (
          block.type === 'text' &&
          (parsedRefusal ?? readsAsCreditRefusal(message, block.text))
        )
          record();
      }
      return latest;
    },
    ids: () => ids ?? NO_INTERRUPTED_CREDIT_REFUSALS,
  };
}

export function interruptedCreditRefusalIds(
  messages: readonly Message[],
): ReadonlySet<string> {
  const classifier = createCreditRefusalScan();
  for (const message of messages) classifier.visit(message);
  return classifier.ids();
}

export function latestCreditRefusalInterrupted(
  messages: readonly Message[],
): boolean {
  let start = messages.length - 1;
  while (start >= 0 && !startsRootTurn(messages[start])) start--;
  if (start < 0) return false;
  const classifier = createCreditRefusalScan();
  let latest: boolean | undefined;
  for (let index = start; index < messages.length; index++) {
    const message = messages[index];
    latest = classifier.visit(message) ?? latest;
  }
  return latest === true;
}

interface Row {
  promptBoundary: boolean;
  boundary?: string;
  proxyFailure?: { code: string; correlationId: string | null };
  parsedRefusal?: boolean;
  timer?: {
    turnId: string;
    userMessageId: string;
    startedAt: number;
    completedAt: number | null;
    outcome?: unknown;
  };
  creditNotice: boolean;
  content: boolean;
  answer: boolean;
  failed: boolean;
}

function describe(message: Message): Row {
  const portal = 'messageId' in message;
  const parts = portal
    ? (message.parts ?? [])
    : message.blocks.map((block) => ({ kind: block.type, data: block }));
  const text = portal
    ? message.text
    : message.blocks
        .flatMap((block) => (block.type === 'text' ? [block.text] : []))
        .join('\n');
  const root =
    portal ||
    (!message.hidden && !message.parentBlockId && !message.parentToolUseId);
  const textOnly = parts.every((part) => part.kind === 'text');
  const proxyError =
    message.role === 'system' || message.role === 'assistant'
      ? parseCanopyProxyError(text)
      : null;
  const creditNotice =
    root &&
    message.role === 'system' &&
    proxyError?.code === 'no_billing_source' &&
    textOnly;
  const data =
    parts.length === 1 && parts[0].kind === 'turn_timer'
      ? parts[0].data
      : undefined;
  const timer =
    root &&
    message.role === 'system' &&
    data &&
    typeof data === 'object' &&
    'turnId' in data &&
    typeof data.turnId === 'string' &&
    'userMessageId' in data &&
    typeof data.userMessageId === 'string' &&
    'startedAt' in data &&
    typeof data.startedAt === 'number' &&
    'completedAt' in data &&
    (typeof data.completedAt === 'number' || data.completedAt === null) &&
    !('spawnedBy' in data)
      ? {
          turnId: data.turnId,
          userMessageId: data.userMessageId,
          startedAt: data.startedAt,
          completedAt: data.completedAt,
          outcome: 'outcome' in data ? data.outcome : undefined,
        }
      : undefined;
  const content =
    root &&
    (text.trim().length > 0 ||
      parts.some((part) => part.kind !== 'turn_timer'));
  const nativeFailure =
    root && message.role === 'assistant' && text.startsWith('API Error:');
  const standalone =
    proxyError !== null &&
    (message.role === 'system' || isCanopyProxyErrorBody(text));
  const proxyFailure = root && textOnly && standalone ? proxyError : null;
  return {
    promptBoundary:
      root &&
      message.role === 'user' &&
      !parts.some((part) => part.kind === 'tool_result'),
    ...(proxyFailure
      ? {
          proxyFailure: {
            code: proxyFailure.code,
            correlationId: proxyFailure.correlationId,
          },
        }
      : {}),
    ...(portal || message.blocks.length === 1
      ? {
          parsedRefusal:
            proxyError?.code === 'no_billing_source' &&
            (standalone || (portal && message.status === 'failed')),
        }
      : {}),
    boundary:
      root && message.role === 'user' && text.trim()
        ? portal
          ? message.messageId
          : message.id
        : undefined,
    timer,
    creditNotice,
    content,
    answer:
      root &&
      message.role === 'assistant' &&
      text.trim().length > 0 &&
      !proxyError &&
      !nativeFailure,
    failed:
      nativeFailure ||
      (portal &&
        (message.status === 'failed' || message.status === 'cancelled')) ||
      (root && message.role === 'system' && content),
  };
}

export function omitRecoveredCreditHoldArtifacts<T extends Message>(
  messages: readonly T[],
): T[] {
  return partitionRecoveredCreditHoldArtifacts(messages).messages;
}

export function partitionRecoveredCreditHoldArtifacts<T extends Message>(
  messages: readonly T[],
): {
  messages: T[];
  interruptedRefusalIds: ReadonlySet<string>;
  retriedPromptIds: ReadonlySet<string>;
} {
  const classifier = createCreditRefusalScan();
  const omitted = new Set<number>();
  const retriedPromptIds = new Set<string>();
  const failures = new Map<
    string,
    Array<{ index: number; correlationId: string | null; liveFailure: boolean }>
  >();
  let execution: string | undefined;
  let anchor: string | undefined;
  let attempts: Array<{
    index: number;
    row: Row;
    rows: Array<{ index: number; row: Row }>;
  }> = [];
  const finish = (): void => {
    for (let index = 1; index < attempts.length; index++) {
      const later = attempts[index];
      const timer = later.row.timer;
      if (
        !timer ||
        timer.completedAt === null ||
        (timer.outcome !== 'completed' && timer.outcome !== 'cancelled') ||
        !later.rows.some(({ row }) => row.answer) ||
        later.rows.some(({ row }) => row.failed)
      )
        continue;
      for (const prior of attempts.slice(0, index)) {
        if (
          !prior.row.timer ||
          prior.row.timer.completedAt === null ||
          timer.turnId === prior.row.timer.turnId ||
          timer.startedAt <= prior.row.timer.completedAt
        )
          continue;
        const notices = prior.rows.filter(({ row }) => row.creditNotice);
        if (notices.length === 0) continue;
        if (timer.outcome === 'completed') {
          for (const notice of notices) omitted.add(notice.index);
        }
        if (prior.rows.every(({ row }) => row.creditNotice || !row.content)) {
          omitted.add(prior.index);
          retriedPromptIds.add(timer.userMessageId);
        }
      }
    }
    attempts = [];
  };
  messages.forEach((message, index) => {
    const row = describe(message);
    classifier.visit(message, row.parsedRefusal);
    if (row.promptBoundary || (row.timer && row.timer.turnId !== execution)) {
      failures.clear();
      execution = row.timer?.turnId;
    }
    if (row.proxyFailure) {
      const { code, correlationId } = row.proxyFailure;
      const liveFailure =
        'messageId' in message &&
        message.role === 'assistant' &&
        message.status === 'failed';
      const seen = failures.get(code) ?? [];
      const previous = seen.find(
        (failure) =>
          failure.correlationId === null ||
          correlationId === null ||
          failure.correlationId === correlationId,
      );
      if (previous) {
        if (previous.liveFailure && !liveFailure) {
          omitted.add(index);
          return;
        }
        omitted.add(previous.index);
        previous.index = index;
        previous.correlationId = correlationId ?? previous.correlationId;
        previous.liveFailure = liveFailure;
      } else seen.push({ index, correlationId, liveFailure });
      failures.set(code, seen);
    }
    if (row.boundary !== undefined) {
      finish();
      anchor = row.boundary;
    } else if (row.timer && row.timer.userMessageId === anchor) {
      attempts.push({ index, row, rows: [] });
    } else {
      attempts.at(-1)?.rows.push({ index, row });
    }
  });
  finish();
  return {
    messages:
      omitted.size === 0
        ? [...messages]
        : messages.filter((_, index) => !omitted.has(index)),
    interruptedRefusalIds: classifier.ids(),
    retriedPromptIds,
  };
}
