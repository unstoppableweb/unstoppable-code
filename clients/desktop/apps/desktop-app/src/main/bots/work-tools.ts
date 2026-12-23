/**
 * TrackWork, ListWork and Suggest for a Bot chat session. The Bot, the chat
 * and who made a change come from the calling session's trusted context,
 * never from the tool input. Every read and write goes to core-daemon, the
 * work record's only writer; a daemon failure answers the model with a
 * plain refusal and writes nothing anywhere else.
 */
import { randomUUID } from 'node:crypto';
import { recordBotSuggestion, recordBotWorkItemChange } from './work-telemetry';
import type { PersistedChatMessage } from '@canopy/agent-transcript';
import { isPersonOriginatedMessage } from '@canopy/agent-transcript/lib/bot-silence';
import {
  listWorkInputSchema,
  suggestInputSchema,
  trackWorkInputSchema,
  type TrackWorkInput,
} from '@canopy/agent-actions/tools/bot-work';
import { CanopyOperationError } from '@canopy/core-runtime';
import { getCanonicalAppAdvisorToolKey } from '@canopy/desktop-shared/lib/app-advisor-tools';
import type {
  BotWorkApplyResult,
  BotWorkTrackChange,
} from '@canopy/protocol/canopy-core';
import { botIdForProjectId, type BotId } from '@canopy/protocol/chat-targets';
import type { CanopyInjectedToolTextResult } from '../canopy-tools/core';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import {
  applyBotWorkInDaemon,
  claimBotSuggestionInDaemon,
  listBotWorkInDaemon,
} from '../lib/daemon-bots-route';
import { isBotWorkEnabled } from './bot-work-rollout';
import {
  currentBotWorkTurnMessageId,
  markBotWorkTurnReported,
} from './work-turns';

export type BotWorkToolKey = 'track_work' | 'list_work' | 'suggest';

/** The calling session's chat; from the runtime, never from tool input. */
export interface BotWorkToolCall {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  /** The provider invocation, so a retried call applies once. */
  readonly invocationId?: string;
}

const UNAVAILABLE: CanopyInjectedToolTextResult = {
  text: 'Work tools are not available in this chat.',
  isError: true,
};

const DAEMON_DOWN =
  "Your work record isn't available right now, so nothing was saved. Try again later.";

function invalid(name: string, detail: string): CanopyInjectedToolTextResult {
  return { text: `Invalid arguments for ${name}. ${detail}`, isError: true };
}

function refusalReason(error: unknown): string | null {
  if (!(error instanceof CanopyOperationError)) return null;
  const details: unknown = error.payload.details;
  if (typeof details !== 'object' || details === null) return null;
  const reason: unknown = Reflect.get(details, 'reason');
  return typeof reason === 'string' ? reason : null;
}

function refusalText(error: unknown): CanopyInjectedToolTextResult {
  const reason = refusalReason(error);
  // The refusal's kind and code only: never the Bot's text.
  try {
    logMainProcessWarn('[bots] A work tool call was refused.', {
      kind:
        error instanceof CanopyOperationError ? error.payload.kind : 'unknown',
      code:
        error instanceof CanopyOperationError
          ? (error.payload.code ?? null)
          : null,
      reason,
    });
  } catch {
    // Logging never changes the answer.
  }
  if (reason === null || reason === 'storage_failed')
    return { text: DAEMON_DOWN, isError: true };
  const message =
    error instanceof CanopyOperationError ? error.payload.message : reason;
  return { text: `${message} (${reason})`, isError: true };
}

function trackResult(
  result: BotWorkApplyResult,
  note?: string,
): CanopyInjectedToolTextResult {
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
): Promise<CanopyInjectedToolTextResult> {
  const parsed = trackWorkInputSchema.safeParse(rawArgs);
  if (!parsed.success)
    return invalid(
      'TrackWork',
      'Give title to create an item, or itemId to update one, within the documented limits.',
    );
  if (parsed.data.itemId === undefined && parsed.data.title === undefined)
    return invalid('TrackWork', 'A new item needs a title.');
  const origin: BotWorkTrackChange['origin'] = {
    address: { botId, taskId: call.worktreeId, chatId: call.chatId },
    messageId: currentBotWorkTurnMessageId(call),
  };
  try {
    const result = await applyBotWorkInDaemon({
      botId,
      actor: 'bot',
      requestKey,
      change: trackChange(parsed.data, origin),
    });
    markBotWorkTurnReported(call);
    recordBotWorkItemChange(botId, {
      created: result.created,
      status: result.item.status,
      statusChanged: result.created || parsed.data.status !== undefined,
    });
    return trackResult(result);
  } catch (error) {
    // The person's pause or stop wins: keep the rest of the change and say
    // the status was not applied.
    if (
      refusalReason(error) === 'not_allowed' &&
      parsed.data.itemId !== undefined &&
      parsed.data.status !== undefined
    ) {
      const rest: TrackWorkInput = { ...parsed.data };
      delete rest.status;
      try {
        const result = await applyBotWorkInDaemon({
          botId,
          actor: 'bot',
          requestKey: `${requestKey}:without-status`,
          change: trackChange(rest, undefined),
        });
        markBotWorkTurnReported(call);
        recordBotWorkItemChange(botId, {
          created: false,
          status: result.item.status,
          statusChanged: false,
        });
        return trackResult(
          result,
          `The person ${result.item.status === 'stopped' ? 'stopped' : 'paused'} this item, so your status change was not applied. The rest of the change was saved.`,
        );
      } catch (retryError) {
        return refusalText(retryError);
      }
    }
    return refusalText(error);
  }
}

/** Items one ListWork result carries without an itemId. */
const LIST_WORK_MAX_ITEMS = 50;
/** Updates each item carries without an itemId: the newest ones. */
const LIST_WORK_RECENT_UPDATES = 5;

async function runListWork(
  botId: BotId,
  rawArgs: unknown,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = listWorkInputSchema.safeParse(rawArgs ?? {});
  if (!parsed.success)
    return invalid('ListWork', 'status is open, closed or all.');
  const { itemId } = parsed.data;
  try {
    const result = await listBotWorkInDaemon({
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
    // A long record stays a short result: the most recently changed items,
    // each with its newest updates. One item by itemId carries everything.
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
    return refusalText(error);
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
      } catch {
        // Not a Suggest result this build wrote.
      }
    }
  }
  return -1;
}

/**
 * Whether the person sent their own message in this chat after the last
 * granted suggestion here: true or false from the transcript, or null when
 * the chat can't be read or holds no granted suggestion (not answered: the
 * Bot's newest grant may be in another chat). The chat's last page is read
 * first, and the whole chat only when the page holds no grant.
 */
async function personRepliedSince(
  call: BotWorkToolCall,
): Promise<boolean | null> {
  try {
    for (const pageOnly of [true, false]) {
      const tabs = await readChatTabsFile(call.projectId, call.worktreeId, {
        chatIds: [call.chatId],
        pageOnly,
      });
      const messages =
        tabs.tabs.find((tab) => tab.id === call.chatId)?.messages ?? [];
      const granted = grantedSuggestion(messages);
      if (granted >= 0)
        return messages.slice(granted + 1).some(isPersonOriginatedMessage);
    }
    return null;
  } catch {
    return null;
  }
}

async function runSuggest(
  botId: BotId,
  rawArgs: unknown,
  call: BotWorkToolCall,
  requestKey: string,
): Promise<CanopyInjectedToolTextResult> {
  const parsed = suggestInputSchema.safeParse(rawArgs);
  if (!parsed.success)
    return invalid('Suggest', 'text is the offer, in one or two sentences.');
  try {
    const result = await claimBotSuggestionInDaemon({
      botId,
      requestKey,
      text: parsed.data.text,
      ...(parsed.data.itemId === undefined
        ? {}
        : { itemId: parsed.data.itemId }),
      personRepliedSince: await personRepliedSince(call),
    });
    if (result.granted) markBotWorkTurnReported(call);
    recordBotSuggestion(
      botId,
      result.granted
        ? { granted: true }
        : { granted: false, reason: result.reason },
    );
    return { text: JSON.stringify(result) };
  } catch (error) {
    return refusalText(error);
  }
}

/**
 * Runs one work tool call. `sessionHasTools` is the calling session's
 * start-time binding; the switch is read again here, at the call.
 */
export async function runBotWorkTool(
  key: BotWorkToolKey,
  rawArgs: unknown,
  call: BotWorkToolCall,
  sessionHasTools: boolean,
): Promise<CanopyInjectedToolTextResult> {
  if (!sessionHasTools || !isBotWorkEnabled()) return UNAVAILABLE;
  const botId = botIdForProjectId(call.projectId);
  if (botId === null) return UNAVAILABLE;
  const requestKey = `bot-work:${key}:${call.chatId}:${call.invocationId ?? randomUUID()}`;
  switch (key) {
    case 'track_work':
      return runTrackWork(botId, rawArgs, call, requestKey);
    case 'list_work':
      return runListWork(botId, rawArgs);
    case 'suggest':
      return runSuggest(botId, rawArgs, call, requestKey);
  }
}
