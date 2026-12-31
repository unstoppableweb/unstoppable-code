import {
  parseProjectReadAction,
  type ProjectReadAction,
} from '@canopy/desktop-shared/lib/project-reads';
import {
  parseBotAction,
  type BotAction,
} from '@canopy/desktop-shared/lib/bot-discovery';
import type {
  AppAdvisorActionResponse,
  AppAdvisorJson,
} from '@canopy/desktop-shared/types';
import { botIdForProjectId } from '@canopy/protocol/chat-targets';
import type { ProjectDiscoveryCaller } from '../index';
import { DiscoveryError } from '../errors';
import {
  includesRemoteAnswer,
  markRemoteAnswerReader,
  type AnswerReaderChat,
} from '../bots/remote-answers';
import { resolveBotReadBinding } from '../bots/target';
import {
  admitBotEffect,
  captureBotEffectAdmission,
} from '../../bots/bot-effect-admission';
import { toDiscoveryJson } from '../paging';
import { resolveReadBinding } from './binding';
import { ReadCursorStore } from './cursor-store';
import {
  readHistory,
  type ChatHistoryResult,
  type HistoryScan,
} from './history';
import {
  getLastUserMessage,
  getLastAgentResponse,
  type ChatLastMessageResult,
} from './last-message';
import { TranscriptReader } from './transcript';
import type { ChatReadContext } from '../chat-target';

const cursors = new ReadCursorStore();

export type BotReadAction = Extract<
  BotAction,
  {
    type:
      | 'bots.get_last_user_message'
      | 'bots.get_last_agent_response'
      | 'bots.read_history';
  }
>;

type ReadAction = ProjectReadAction | BotReadAction;

export async function dispatchProjectReadAction(
  action: ProjectReadAction,
  caller: ProjectDiscoveryCaller,
  advisorChat?: AnswerReaderChat,
): Promise<Omit<AppAdvisorActionResponse, 'requestId'>> {
  const parsed = parseProjectReadAction(action);
  if (!parsed.ok)
    return {
      ok: false,
      error: { code: 'invalid_payload', message: parsed.message },
    };
  const input = parsed.action;
  const handle =
    input.type === 'projects.read_history' ? input.cursor : undefined;
  try {
    if (handle !== undefined) cursors.get(handle);
    const { binding, context } = await resolveReadBinding(input, caller);
    const resolveLatestBinding = async (): Promise<string> =>
      (await resolveReadBinding(input, caller)).binding;
    const result = await runResolvedRead(
      input,
      binding,
      context,
      handle,
      resolveLatestBinding,
      readerChat(caller, advisorChat),
    );
    return { ok: true, result };
  } catch (error) {
    if (error instanceof DiscoveryError) {
      if (
        handle !== undefined &&
        (error.code === 'not_found' ||
          error.code === 'owner_context_unavailable')
      ) {
        return {
          ok: false,
          error: {
            code: 'cursor_context_changed',
            message: 'This history context changed. Restart the read.',
          },
        };
      }
      return { ok: false, error: { code: error.code, message: error.message } };
    }
    return {
      ok: false,
      error: {
        code: 'execution_failed',
        message: 'Project transcript could not be read.',
      },
    };
  }
}

export async function dispatchBotReadAction(
  action: BotReadAction,
  caller: ProjectDiscoveryCaller,
  advisorChat?: AnswerReaderChat,
): Promise<Omit<AppAdvisorActionResponse, 'requestId'>> {
  const parsed = parseBotAction(action);
  if (!parsed.ok)
    return {
      ok: false,
      error: { code: 'invalid_payload', message: parsed.message },
    };
  if (!isBotReadAction(parsed.action))
    return {
      ok: false,
      error: {
        code: 'invalid_payload',
        message: 'Only bot transcript read actions are supported here.',
      },
    };

  const input = parsed.action;
  const handle = input.type === 'bots.read_history' ? input.cursor : undefined;
  try {
    await captureBotEffectAdmission({ caller });
    if (handle !== undefined) cursors.get(handle);
    const { admission, binding, context } = await resolveBotReadBinding(
      input,
      caller,
    );
    const resolveLatestBinding = async (): Promise<string> =>
      (await resolveBotReadBinding(input, caller)).binding;
    try {
      const result = await runResolvedRead(
        input,
        binding,
        context,
        handle,
        resolveLatestBinding,
        readerChat(caller, advisorChat),
      );
      return await admitBotEffect(admission, () => ({ ok: true, result }));
    } catch (error) {
      await admitBotEffect(admission, () => undefined);
      throw error;
    }
  } catch (error) {
    if (error instanceof DiscoveryError) {
      if (
        handle !== undefined &&
        (error.code === 'not_found' ||
          error.code === 'owner_context_unavailable')
      ) {
        return {
          ok: false,
          error: {
            code: 'cursor_context_changed',
            message: 'This history context changed. Restart the read.',
          },
        };
      }
      return { ok: false, error: { code: error.code, message: error.message } };
    }
    return {
      ok: false,
      error: {
        code: 'execution_failed',
        message: 'Bot transcript could not be read.',
      },
    };
  }
}

async function runResolvedRead<TContext extends ChatReadContext>(
  action: ReadAction,
  binding: string,
  context: TContext,
  handle: string | undefined,
  resolveLatestBinding: () => Promise<string>,
  chat: AnswerReaderChat | undefined,
): Promise<AppAdvisorJson> {
  const cursor =
    handle !== undefined ? cursors.get(handle, binding) : undefined;
  const reader = new TranscriptReader(context, cursor?.transcriptRevision);
  let result:
    | ChatLastMessageResult<TContext['address']>
    | ChatHistoryResult<TContext['address']>;
  let historyScan: HistoryScan<TContext['address']> | undefined;
  if (
    action.type === 'projects.get_last_user_message' ||
    action.type === 'bots.get_last_user_message'
  )
    result = await getLastUserMessage(reader, context);
  else if (
    action.type === 'projects.get_last_agent_response' ||
    action.type === 'bots.get_last_agent_response'
  )
    result = await getLastAgentResponse(reader, context);
  else if (
    action.type === 'projects.read_history' ||
    action.type === 'bots.read_history'
  ) {
    historyScan = await readHistory(action, reader, context, cursor);
    result = { ...historyScan.result, nextCursor: null };
  } else {
    throw new DiscoveryError('invalid_payload', 'Unsupported transcript read.');
  }
  await reader.verifyRevision();
  if (binding !== (await resolveLatestBinding()))
    throw new DiscoveryError(
      'cursor_context_changed',
      'This history context changed. Restart the read.',
    );
  if (
    await includesRemoteAnswer(
      botIdForProjectId(context.scope.workspaceId),
      reader.shown,
    )
  )
    await requireRemoteMark(chat);
  if (
    historyScan?.next &&
    (action.type === 'projects.read_history' ||
      action.type === 'bots.read_history')
  ) {
    result = {
      ...historyScan.result,
      nextCursor: cursors.put(binding, reader.revision, historyScan.next),
    };
  }
  return toDiscoveryJson(result);
}

function readerChat(
  caller: ProjectDiscoveryCaller,
  advisorChat: AnswerReaderChat | undefined,
): AnswerReaderChat | undefined {
  if (caller.kind === 'project_agent') return caller;
  return caller.kind === 'app_advisor' ? advisorChat : undefined;
}

async function requireRemoteMark(
  chat: AnswerReaderChat | undefined,
): Promise<void> {
  if (chat === undefined || !(await markRemoteAnswerReader(chat)))
    throw new DiscoveryError(
      'execution_failed',
      "This chat has a decision answer that may have been given on another device. This turn couldn't be marked as having read it, so the chat wasn't returned.",
    );
}

function isBotReadAction(action: BotAction): action is BotReadAction {
  return (
    action.type === 'bots.get_last_user_message' ||
    action.type === 'bots.get_last_agent_response' ||
    action.type === 'bots.read_history'
  );
}
