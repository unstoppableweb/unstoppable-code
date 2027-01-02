import { randomUUID } from 'node:crypto';
import {
  listWorkInputSchema,
  suggestInputSchema,
  trackWorkInputSchema,
  type TrackWorkInput,
} from '@canopy/agent-actions/tools/bot-work';
import type { PersistedChatMessage } from '@canopy/agent-transcript/chat-state/types';
import { isPersonOriginatedMessage } from '@canopy/agent-transcript/lib/bot-silence';
import { CanopyOperationError } from '@canopy/core-runtime';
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
import type { BotId } from '@canopy/protocol/chat-targets';
import { getCanonicalAppAdvisorToolKey } from '../../lib/app-advisor-tools';
import type { CanopyToolTextResult } from '../canopy-tools/executor-ports';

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
