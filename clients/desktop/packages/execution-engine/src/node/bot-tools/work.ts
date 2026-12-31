import { randomUUID } from 'node:crypto';
import {
  botWorkQuestionProperties,
  listWorkInputSchema,
  suggestInputSchema,
  trackWorkInputSchema,
  type TrackWorkInput,
} from '@canopy/agent-actions/tools/bot-work';
import type { PersistedChatMessage } from '@canopy/agent-transcript/chat-state/types';
import { isPersonOriginatedMessage } from '@canopy/agent-transcript/lib/bot-silence';
import { CanopyOperationError } from '@canopy/core-runtime';
import { matchesBotWorkAnswer } from '@canopy/core-runtime/node/bots/work-module';
import {
  BotWorkItemIdSchema,
  botWorkQuestionId,
} from '@canopy/protocol/canopy-core';
import type {
  BotSuggestionClaimParams,
  BotSuggestionClaimResult,
  BotWorkApplyParams,
  BotWorkApplyResult,
  BotWorkListParams,
  BotWorkListResult,
  BotWorkStatus,
  BotWorkTrackChange,
} from '@canopy/protocol/canopy-core';
import { botIdForProjectId, type BotId } from '@canopy/protocol/chat-targets';
import { z } from 'zod/v4';
import { getCanonicalAppAdvisorToolKey } from '../../lib/app-advisor-tools';
import type {
  RequestUserAnswers,
  CanopyToolTextResult,
} from '../canopy-tools/executor-ports';

export type BotWorkToolKey = 'track_work' | 'list_work' | 'suggest';

export interface BotWorkToolCall {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly invocationId?: string;
}

export interface BotWorkItemReport {
  readonly created: boolean;
  readonly status: BotWorkStatus;
  readonly statusChanged: boolean;
}

export interface BotWorkToolPorts {
  readonly apply: (params: BotWorkApplyParams) => Promise<BotWorkApplyResult>;
  readonly list: (params: BotWorkListParams) => Promise<BotWorkListResult>;
  readonly claimSuggestion: (
    params: BotSuggestionClaimParams,
  ) => Promise<BotSuggestionClaimResult>;
  readonly turnMessageId: () => string | null;
  readonly readTranscriptTail: (
    enough: (messages: readonly PersistedChatMessage[]) => boolean,
  ) => Promise<readonly PersistedChatMessage[]>;
  readonly onItemSaved?: (
    item: BotWorkApplyResult['item'],
    report: BotWorkItemReport,
  ) => void;
  readonly onSuggestion?: (result: BotSuggestionClaimResult) => void;
  readonly onRefused?: (error: unknown, reason: string | null) => void;
}

export const BOT_WORK_UNAVAILABLE: CanopyToolTextResult = {
  text: 'Work tools are not available in this chat.',
  isError: true,
};

export const BOT_WORK_DOWN =
  "Your work record isn't available right now, so nothing was saved. Try again later.";

export function invalidBotWorkArguments(
  name: string,
  detail: string,
): CanopyToolTextResult {
  return { text: `Invalid arguments for ${name}. ${detail}`, isError: true };
}

export function botWorkRefusalReason(error: unknown): string | null {
  if (!(error instanceof CanopyOperationError)) return null;
  const details: unknown = error.payload.details;
  if (typeof details !== 'object' || details === null) return null;
  const reason: unknown = Reflect.get(details, 'reason');
  return typeof reason === 'string' ? reason : null;
}

function refusalText(
  error: unknown,
  ports: Pick<BotWorkToolPorts, 'onRefused'>,
): CanopyToolTextResult {
  const reason = botWorkRefusalReason(error);
  try {
    ports.onRefused?.(error, reason);
  } catch {}
  if (reason === null || reason === 'storage_failed')
    return { text: BOT_WORK_DOWN, isError: true };
  const message =
    error instanceof CanopyOperationError ? error.payload.message : reason;
  return { text: `${message} (${reason})`, isError: true };
}

function trackResult(
  result: BotWorkApplyResult,
  note?: string,
): CanopyToolTextResult {
  return {
    text: JSON.stringify({
      itemId: result.item.itemId,
      title: result.item.title,
      status: result.item.status,
      created: result.created,
      nextCheckAt: result.item.nextCheckAt,
      checkIns: result.checkIns,
      ...(note === undefined ? {} : { note }),
    }),
  };
}

function trackChange(
  input: TrackWorkInput,
  origin: BotWorkTrackChange['origin'],
): BotWorkTrackChange {
  return {
    kind: 'track',
    ...input,
    ...(input.itemId === undefined && origin !== undefined ? { origin } : {}),
  };
}

async function runTrackWork(
  botId: BotId,
  rawArgs: unknown,
  call: BotWorkToolCall,
  requestKey: string,
  ports: BotWorkToolPorts,
): Promise<CanopyToolTextResult> {
  const parsed = trackWorkInputSchema.safeParse(rawArgs);
  if (!parsed.success)
    return invalidBotWorkArguments(
      'TrackWork',
      'Give title to create an item, or itemId to update one, within the documented limits.',
    );
  if (parsed.data.itemId === undefined && parsed.data.title === undefined)
    return invalidBotWorkArguments('TrackWork', 'A new item needs a title.');
  const origin: BotWorkTrackChange['origin'] = {
    address: { botId, taskId: call.worktreeId, chatId: call.chatId },
    messageId: ports.turnMessageId(),
  };
  try {
    const result = await ports.apply({
      botId,
      actor: 'bot',
      requestKey,
      change: trackChange(parsed.data, origin),
    });
    ports.onItemSaved?.(result.item, {
      created: result.created,
      status: result.item.status,
      statusChanged: result.created || parsed.data.status !== undefined,
    });
    return trackResult(result);
  } catch (error) {
    if (
      botWorkRefusalReason(error) === 'not_allowed' &&
      parsed.data.itemId !== undefined &&
      parsed.data.status !== undefined
    ) {
      const rest: TrackWorkInput = { ...parsed.data };
      delete rest.status;
      try {
        const result = await ports.apply({
          botId,
          actor: 'bot',
          requestKey: `${requestKey}:without-status`,
          change: trackChange(rest, undefined),
        });
        ports.onItemSaved?.(result.item, {
          created: false,
          status: result.item.status,
          statusChanged: false,
        });
        return trackResult(
          result,
          `The person ${result.item.status === 'stopped' ? 'stopped' : 'paused'} this item, so your status change was not applied. The rest of the change was saved.`,
        );
      } catch (retryError) {
        return refusalText(retryError, ports);
      }
    }
    return refusalText(error, ports);
  }
}

const LIST_WORK_MAX_ITEMS = 50;
const LIST_WORK_RECENT_UPDATES = 5;

async function runListWork(
  botId: BotId,
  rawArgs: unknown,
  ports: BotWorkToolPorts,
): Promise<CanopyToolTextResult> {
  const parsed = listWorkInputSchema.safeParse(rawArgs ?? {});
  if (!parsed.success)
    return invalidBotWorkArguments(
      'ListWork',
      'status is open, closed or all.',
    );
  const { itemId } = parsed.data;
  try {
    const result = await ports.list({
      botId,
      status: itemId !== undefined ? 'all' : (parsed.data.status ?? 'open'),
    });
    if (itemId !== undefined)
      return {
        text: JSON.stringify({
          items: result.items.filter((item) => item.itemId === itemId),
          checkIns: result.checkIns,
        }),
      };
    const newest = [...result.items]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, LIST_WORK_MAX_ITEMS)
      .map((item) =>
        item.updates.length <= LIST_WORK_RECENT_UPDATES
          ? item
          : {
              ...item,
              updates: item.updates.slice(-LIST_WORK_RECENT_UPDATES),
              earlierUpdates: item.updates.length - LIST_WORK_RECENT_UPDATES,
            },
      );
    const left = result.items.length - newest.length;
    return {
      text: JSON.stringify({
        items: newest,
        checkIns: result.checkIns,
        ...(left > 0 && {
          moreItems: left,
          note: `Showing the ${String(LIST_WORK_MAX_ITEMS)} most recently changed items. Pass itemId for one item with all its updates.`,
        }),
      }),
    };
  } catch (error) {
    return refusalText(error, ports);
  }
}

function grantedSuggestion(messages: readonly PersistedChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    for (const block of message.blocks) {
      if (block.type !== 'tool_result' || block.isError) continue;
      if (getCanonicalAppAdvisorToolKey(block.toolName) !== 'suggest') continue;
      try {
        const parsed: unknown = JSON.parse(block.output);
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          Reflect.get(parsed, 'granted') === true
        )
          return index;
      } catch {}
    }
  }
  return -1;
}

function repliedSinceGrant(
  messages: readonly PersistedChatMessage[],
): boolean | null {
  const granted = grantedSuggestion(messages);
  return granted < 0
    ? null
    : messages.slice(granted + 1).some(isPersonOriginatedMessage);
}

async function personRepliedSince(
  ports: BotWorkToolPorts,
): Promise<boolean | null> {
  try {
    return repliedSinceGrant(
      await ports.readTranscriptTail(
        (messages) => grantedSuggestion(messages) >= 0,
      ),
    );
  } catch {
    return null;
  }
}

async function runSuggest(
  botId: BotId,
  rawArgs: unknown,
  requestKey: string,
  ports: BotWorkToolPorts,
): Promise<CanopyToolTextResult> {
  const parsed = suggestInputSchema.safeParse(rawArgs);
  if (!parsed.success)
    return invalidBotWorkArguments(
      'Suggest',
      'text is the offer, in one or two sentences.',
    );
  try {
    const result = await ports.claimSuggestion({
      botId,
      requestKey,
      text: parsed.data.text,
      ...(parsed.data.itemId === undefined
        ? {}
        : { itemId: parsed.data.itemId }),
      personRepliedSince: await personRepliedSince(ports),
    });
    ports.onSuggestion?.(result);
    return { text: JSON.stringify(result) };
  } catch (error) {
    return refusalText(error, ports);
  }
}

interface BotWorkMutation {
  readonly botId: string;
  readonly item: Pick<BotWorkApplyResult['item'], 'itemId' | 'revision'>;
  readonly deleted: boolean;
}

export interface BotWorkQuestionPorts extends Pick<
  BotWorkToolPorts,
  'apply' | 'list'
> {
  readonly isEnabled: () => boolean;
  readonly isUncertain: (error: unknown) => error is CanopyOperationError;
  readonly onChanged: (
    listener: (change?: BotWorkMutation) => void,
  ) => () => void;
  readonly reconcile: (
    botId: BotId,
    afterRequestKey: string,
    reconcile: (items: BotWorkListResult['items']) => Promise<void>,
  ) => Promise<void>;
}

const objectSchema = z.looseObject({ properties: z.looseObject({}) });

export function botQuestionInputSchema(schema: unknown): object {
  const { properties, ...rest } = objectSchema.parse(schema);
  return {
    ...rest,
    properties: { ...properties, ...botWorkQuestionProperties },
  };
}

function isStaleQuestion(error: unknown): boolean {
  const reason = botWorkRefusalReason(error);
  return (
    reason === 'revision_conflict' ||
    reason === 'item_not_found' ||
    reason === 'not_allowed'
  );
}

export async function linkBotWorkQuestion(
  args: { readonly workItemId?: unknown; readonly questions?: unknown },
  chat: BotWorkToolCall,
  ask: RequestUserAnswers,
  ports: BotWorkQuestionPorts,
): Promise<RequestUserAnswers | CanopyToolTextResult> {
  const botId = botIdForProjectId(chat.projectId);
  if (!botId || !ports.isEnabled()) return BOT_WORK_UNAVAILABLE;
  const parsed = BotWorkItemIdSchema.safeParse(args.workItemId);
  if (
    !parsed.success ||
    !Array.isArray(args.questions) ||
    args.questions.length !== 1
  )
    return invalidBotWorkArguments(
      'AskUserQuestion',
      'Give a tracked workItemId and one question.',
    );
  const work = await ports.list({ botId, status: 'open' }).catch(() => null);
  if (!work) return { text: BOT_WORK_DOWN, isError: true };
  const item = work.items.find((entry) => entry.itemId === parsed.data);
  if (item?.status !== 'needs_you')
    return invalidBotWorkArguments(
      'AskUserQuestion',
      'This item is not waiting for an answer. Check ListWork.',
    );
  return async (questions, options) => {
    const question = questions[0];
    if (!question || !question.question.trim())
      throw new Error('Empty work question.');
    const id = botWorkQuestionId(botId, item);
    const requestKey = `bot-work:answer:${randomUUID()}`;
    const invalidated = new AbortController();
    const signal = options?.signal
      ? AbortSignal.any([options.signal, invalidated.signal])
      : invalidated.signal;
    const unsubscribe = ports.onChanged((change) => {
      if (
        change?.botId === botId &&
        change.item.itemId === item.itemId &&
        (change.deleted || change.item.revision > item.revision)
      )
        invalidated.abort();
    });
    let closed = false;
    let uncertain = false;
    let withdrawal: Promise<void> | undefined;
    const withdraw = (): Promise<void> => {
      withdrawal ??= ports.reconcile(botId, requestKey, async (items) => {
        const active = items.find((entry) => entry.itemId === item.itemId);
        if (
          !active ||
          active.revision !== item.revision + 1 ||
          !matchesBotWorkAnswer(botId, active, requestKey)
        )
          return;
        try {
          await ports.apply({
            botId,
            actor: 'person',
            requestKey: requestKey + ':withdrawn',
            change: {
              kind: 'question',
              itemId: item.itemId,
              expectedRevision: active.revision,
              outcome: 'withdrawn',
              answerRequestKey: requestKey,
            },
          });
        } catch (error) {
          if (!isStaleQuestion(error)) throw error;
        }
      });
      return withdrawal;
    };
    const confirmAnswer = async (): Promise<
      'waiting' | 'confirmed' | 'stale'
    > => {
      const current = await ports.list({
        botId,
        afterRequestKey: requestKey,
      });
      const active = current.items.find(
        (entry) => entry.itemId === item.itemId,
      );
      if (active?.revision === item.revision && active.status === 'needs_you')
        return 'waiting';
      uncertain = false;
      return active &&
        active.revision === item.revision + 1 &&
        matchesBotWorkAnswer(botId, active, requestKey)
        ? 'confirmed'
        : 'stale';
    };
    try {
      const current = await ports.list({ botId, status: 'open' });
      if (
        signal.aborted ||
        !current.items.some(
          (entry) =>
            entry.itemId === item.itemId &&
            entry.revision === item.revision &&
            entry.status === 'needs_you',
        )
      )
        throw new Error('This work question is no longer active.');
      return await ask(
        [{ ...question, id, required: true }],
        { ...options, signal },
        async () => {
          signal.throwIfAborted();
          if (!ports.isEnabled()) return null;
          if (uncertain) {
            const status = await confirmAnswer();
            if (status !== 'waiting')
              return status === 'confirmed' ? withdraw : null;
            signal.throwIfAborted();
          }
          try {
            await ports.apply({
              botId,
              actor: 'person',
              requestKey,
              change: {
                kind: 'question',
                itemId: item.itemId,
                expectedRevision: item.revision,
                outcome: 'answered',
              },
            });
          } catch (error) {
            if (isStaleQuestion(error)) return null;
            if (!ports.isUncertain(error)) throw error;
            if (error.payload.retry.kind === 'never') {
              await withdraw();
              return null;
            }
            uncertain = true;
            if (closed || signal.aborted) {
              await withdraw();
              throw error;
            }
            const status = await confirmAnswer();
            if (status === 'waiting') throw error;
            if (status === 'stale') return null;
          }
          uncertain = false;
          return withdraw;
        },
      );
    } finally {
      closed = true;
      unsubscribe();
      if (uncertain) await withdraw();
    }
  };
}

export async function executeBotWorkTool(
  key: BotWorkToolKey,
  botId: BotId,
  rawArgs: unknown,
  call: BotWorkToolCall,
  ports: BotWorkToolPorts,
): Promise<CanopyToolTextResult> {
  const requestKey = `bot-work:${key}:${call.chatId}:${call.invocationId ?? randomUUID()}`;
  switch (key) {
    case 'track_work':
      return runTrackWork(botId, rawArgs, call, requestKey, ports);
    case 'list_work':
      return runListWork(botId, rawArgs, ports);
    case 'suggest':
      return runSuggest(botId, rawArgs, requestKey, ports);
  }
}
