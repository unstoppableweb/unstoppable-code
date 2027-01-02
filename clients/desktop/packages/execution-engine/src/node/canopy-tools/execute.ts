import { invalidAgentActionArguments as invalidArguments } from '@canopy/agent-actions/tools/definition';
import type { McpQuestion } from '@canopy/agent-transcript/chat-state/types';
import { formatAskUserAnswers } from '../../lib/ask-user-answers';
import {
  ASK_USER_TIMEOUT_ERROR,
  ASK_USER_TIMEOUT_MESSAGE,
} from '../../lib/canopy-injected-tool-surfaces';
import type { CanopyInjectedToolKey } from '../../lib/canopy-injected-tools';
import { executeLedgerInjectedTool } from '../ledger-tools/runtime';
import type {
  CanopyToolExecutorContext,
  CanopyToolExecutorPorts,
  CanopyToolExecutorRuntime,
  CanopyToolTextResult,
  GetScriptOutputInput,
} from './executor-ports';
import {
  askUserQuestionSchema,
  getFileCommentsSchema,
  getGitPreferencesSchema,
  getScriptOutputSchema,
  readChatExcerptSchema,
  readMemorySchema,
  readPipelineYamlSchema,
  respondToFileCommentSchema,
  saveMemorySchema,
  searchChatsSchema,
  searchMemorySchema,
  showFilesSchema,
} from './input-schemas';
import { canopyToolWatcherKey, executeCanopyToolWatcher } from './watchers';

export const RESIDENT_CANOPY_TOOL_KEYS = Object.freeze([
  'ask_user_question',
  'get_script_output',
  'get_git_preferences',
  'save_memory',
  'search_memory',
  'read_memory',
  'search_chats',
  'read_chat_excerpt',
  'read_pipeline_yaml',
  'show_files',
  'get_file_comments',
  'respond_to_file_comment',
  'add_ledger_entry',
  'search_ledger_entries',
  'update_ledger_entry',
] as const satisfies readonly CanopyInjectedToolKey[]);

export type ResidentCanopyToolKey = (typeof RESIDENT_CANOPY_TOOL_KEYS)[number];

const RESIDENT_KEYS: ReadonlySet<CanopyInjectedToolKey> = new Set(
  RESIDENT_CANOPY_TOOL_KEYS,
);

export function isResidentCanopyToolKey(
  key: CanopyInjectedToolKey,
): key is ResidentCanopyToolKey {
  return RESIDENT_KEYS.has(key);
}

export { invalidArguments as invalidCanopyToolArguments };

export function canopyToolUnavailable(): CanopyToolTextResult {
  return {
    isError: true,
    text: JSON.stringify({
      ok: false,
      error: {
        code: 'capability_unavailable',
        message: 'This tool is unavailable in this session.',
        retryable: false,
      },
    }),
  };
}

export async function executeCanopyToolCall(
  canonicalKey: CanopyInjectedToolKey,
  rawArgs: unknown,
  ports: CanopyToolExecutorPorts,
  context?: CanopyToolExecutorContext,
): Promise<CanopyToolTextResult> {
  if (isResidentCanopyToolKey(canonicalKey))
    return executeResidentCanopyTool(
      canonicalKey,
      rawArgs,
      ports.runtime,
      context,
    );
  const watcherKey = canopyToolWatcherKey(canonicalKey);
  if (watcherKey && ports.runtime.watchers)
    return executeCanopyToolWatcher(
      watcherKey,
      rawArgs,
      ports.runtime.watchers,
      context,
    );
  return (
    (await ports.hostFamilies?.execute(canonicalKey, rawArgs, context)) ??
    canopyToolUnavailable()
  );
}

function executeResidentCanopyTool(
  key: ResidentCanopyToolKey,
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
  context: CanopyToolExecutorContext | undefined,
): Promise<CanopyToolTextResult> {
  switch (key) {
    case 'ask_user_question':
      return executeAskUserQuestion(rawArgs, runtime, context);
    case 'get_script_output':
      return executeGetScriptOutput(rawArgs, runtime);
    case 'get_git_preferences':
      return executeGetGitPreferences(rawArgs, runtime);
    case 'save_memory':
      return executeSaveMemory(rawArgs, runtime, context);
    case 'search_memory':
      return executeSearchMemory(rawArgs, runtime);
    case 'read_memory':
      return executeReadMemory(rawArgs, runtime);
    case 'search_chats':
      return executeSearchChats(rawArgs, runtime);
    case 'read_chat_excerpt':
      return executeReadChatExcerpt(rawArgs, runtime);
    case 'read_pipeline_yaml':
      return executeReadPipelineYaml(rawArgs, runtime);
    case 'show_files':
      return executeShowFiles(rawArgs, runtime, context);
    case 'get_file_comments':
      return executeGetFileComments(rawArgs, runtime);
    case 'respond_to_file_comment':
      return executeRespondToFileComment(rawArgs, runtime);
    case 'add_ledger_entry':
    case 'search_ledger_entries':
    case 'update_ledger_entry':
      return executeLedgerInjectedTool(key, rawArgs, runtime.ledgerRuntime, {
        ...(context?.invocationId !== undefined
          ? { invocationId: context.invocationId }
          : {}),
        ...(context?.signal ? { signal: context.signal } : {}),
      });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const ASK_USER_ENDINGS: ReadonlySet<string> = new Set([
  'cancelled',
  'User dismissed',
  'ask_user_cancelled',
  'session_destroyed',
  'turn_cancelled',
  'Dismissed.',
  'The question wait ended.',
]);

async function executeAskUserQuestion(
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
  context?: CanopyToolExecutorContext,
): Promise<CanopyToolTextResult> {
  const parsed = askUserQuestionSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('AskUserQuestion');
  }
  if (!runtime.requestUserAnswers) {
    return {
      text: 'AskUserQuestion is unavailable in this chat.',
      isError: true,
    };
  }

  const questions: McpQuestion[] = parsed.data.questions.map((question) => ({
    question: question.question,
    options: question.options,
    multiSelect: question.multiSelect,
    ...(question.control ? { control: question.control } : {}),
    ...(question.required !== undefined ? { required: question.required } : {}),
    ...(question.placeholder !== undefined
      ? { placeholder: question.placeholder }
      : {}),
  }));

  try {
    const answers = await runtime.requestUserAnswers(
      questions,
      context?.toolUseId || context?.signal
        ? {
            ...(context.toolUseId ? { toolUseId: context.toolUseId } : {}),
            ...(context.signal ? { signal: context.signal } : {}),
          }
        : undefined,
    );
    return { text: formatAskUserAnswers(answers) };
  } catch (error) {
    if (error instanceof Error && error.message === 'Window not available') {
      return {
        text: 'Window not available',
        isError: true,
      };
    }
    if (error instanceof Error && error.message === ASK_USER_TIMEOUT_ERROR) {
      return {
        text: ASK_USER_TIMEOUT_MESSAGE,
        isError: true,
      };
    }
    if (
      error instanceof Error &&
      (ASK_USER_ENDINGS.has(error.message) ||
        error.name === 'AskUserDismissedError')
    )
      return { text: 'User dismissed the question.', isError: true };
    return {
      text: 'The question could not be delivered, so the user has not answered or dismissed it. Try once more, or continue without the answer and say so.',
      isError: true,
    };
  }
}

async function executeGetScriptOutput(
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
): Promise<CanopyToolTextResult> {
  const parsed = getScriptOutputSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('GetScriptOutput');
  }

  const request: GetScriptOutputInput = {
    scriptId: parsed.data.scriptId,
    repo: parsed.data.repo,
    maxLines: parsed.data.maxLines ?? 200,
  };

  try {
    if (request.scriptId.startsWith('watcher:')) {
      if (!runtime.readWatcherOutput)
        return {
          text: 'Watcher output requires this chat’s durable scope.',
          isError: true,
        };
      return {
        text: await runtime.readWatcherOutput(
          request.scriptId,
          request.maxLines ?? 200,
        ),
      };
    }
    if (!runtime.loadScriptOutput) {
      return {
        text: 'GetScriptOutput is unavailable in this chat.',
        isError: true,
      };
    }
    const snapshot = await runtime.loadScriptOutput(request);
    if (!snapshot.found || snapshot.error) {
      return {
        text:
          snapshot.error ??
          `No persisted output found for script "${parsed.data.scriptId}".`,
        isError: true,
      };
    }

    const header = `[${snapshot.label ?? snapshot.scriptKey ?? 'Script Output'} - ${snapshot.humanStatus ?? 'unknown'}]`;
    const outputText = [
      header,
      `Script ID: ${snapshot.scriptKey ?? parsed.data.scriptId}`,
      `Invocation: ${snapshot.invocation ?? 'unknown'}`,
      '---',
      snapshot.lines.length > 0
        ? snapshot.lines.join('\n')
        : 'No output available yet.',
    ].join('\n');

    return { text: outputText };
  } catch (error) {
    return {
      text: `Failed to load script output: ${errorMessage(error)}`,
      isError: true,
    };
  }
}

async function executeGetGitPreferences(
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
): Promise<CanopyToolTextResult> {
  const parsed = getGitPreferencesSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('GetGitPreferences');
  }
  if (!runtime.loadGitPreferences) {
    return {
      text: 'GetGitPreferences is only available for worktree chats.',
      isError: true,
    };
  }

  try {
    return {
      text: await runtime.loadGitPreferences({ type: parsed.data.type }),
    };
  } catch (error) {
    return {
      text: `Failed to load Git preferences: ${errorMessage(error)}`,
      isError: true,
    };
  }
}

async function executeSaveMemory(
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
  context?: CanopyToolExecutorContext,
): Promise<CanopyToolTextResult> {
  const parsed = saveMemorySchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('SaveMemory');
  }
  if (!runtime.saveLocalMemory) {
    return {
      text: 'SaveMemory is unavailable in this chat.',
      isError: true,
    };
  }

  try {
    return {
      text: await runtime.saveLocalMemory({
        ...parsed.data,
        ...(context?.invocationId !== undefined
          ? { invocationId: context.invocationId }
          : {}),
      }),
    };
  } catch (error) {
    return {
      text: `Failed to save local memory: ${errorMessage(error)}`,
      isError: true,
    };
  }
}

async function executeSearchMemory(
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
): Promise<CanopyToolTextResult> {
  const parsed = searchMemorySchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('SearchMemory');
  }
  if (!runtime.searchLocalMemory) {
    return {
      text: 'SearchMemory is unavailable in this chat.',
      isError: true,
    };
  }

  try {
    return {
      text: await runtime.searchLocalMemory(parsed.data),
    };
  } catch (error) {
    return {
      text: `Failed to search local memory: ${errorMessage(error)}`,
      isError: true,
    };
  }
}

async function executeReadMemory(
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
): Promise<CanopyToolTextResult> {
  const parsed = readMemorySchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('ReadMemory');
  }
  if (!runtime.readLocalMemory) {
    return {
      text: 'ReadMemory is unavailable in this chat.',
      isError: true,
    };
  }

  try {
    return {
      text: await runtime.readLocalMemory(parsed.data),
    };
  } catch (error) {
    return {
      text: `Failed to read local memory: ${errorMessage(error)}`,
      isError: true,
    };
  }
}

async function executeSearchChats(
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
): Promise<CanopyToolTextResult> {
  const parsed = searchChatsSchema.safeParse(rawArgs);
  if (!parsed.success) return invalidArguments('SearchChats');
  if (!runtime.searchChats)
    return {
      text: 'Chat search is unavailable in this chat.',
      isError: true,
    };
  return { text: await runtime.searchChats(parsed.data) };
}

async function executeReadChatExcerpt(
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
): Promise<CanopyToolTextResult> {
  const parsed = readChatExcerptSchema.safeParse(rawArgs);
  if (!parsed.success) return invalidArguments('ReadChatExcerpt');
  if (!runtime.readChatExcerpt)
    return {
      text: 'Chat excerpts are unavailable in this chat.',
      isError: true,
    };
  return { text: await runtime.readChatExcerpt(parsed.data) };
}

async function executeReadPipelineYaml(
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
): Promise<CanopyToolTextResult> {
  const parsed = readPipelineYamlSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('ReadPipelineYaml');
  }
  if (!runtime.loadPipelineYaml) {
    return {
      text: 'ReadPipelineYaml is only available for worktree chats.',
      isError: true,
    };
  }
  const result = await runtime.loadPipelineYaml(parsed.data);
  return {
    text: result.text ?? result.error ?? 'Failed to read pipeline YAML.',
    isError: result.ok !== true,
  };
}

async function executeShowFiles(
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
  context?: CanopyToolExecutorContext,
): Promise<CanopyToolTextResult> {
  const parsed = showFilesSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('ShowFiles', [
      'files must contain between 1 and 10 file requests.',
    ]);
  }
  if (!runtime.showFiles) {
    return {
      text: 'ShowFiles is unavailable in this chat.',
      isError: true,
    };
  }
  try {
    const result = await runtime.showFiles(
      parsed.data.files,
      context?.signal ? { signal: context.signal } : undefined,
    );
    return {
      text: JSON.stringify(result, null, 2),
      isError: result.opened === 0 && result.presentation !== 'deferred',
    };
  } catch (error) {
    return {
      text: `Failed to show files: ${errorMessage(error)}`,
      isError: true,
    };
  }
}

async function executeGetFileComments(
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
): Promise<CanopyToolTextResult> {
  const parsed = getFileCommentsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('GetFileComments');
  }
  if (!runtime.getFileComments) {
    return {
      text: 'GetFileComments is unavailable in this chat.',
      isError: true,
    };
  }
  const result = await runtime.getFileComments(
    parsed.data.threadId !== undefined
      ? { threadId: parsed.data.threadId }
      : {},
  );
  return {
    text: result.ok
      ? result.text
      : `Failed to read file comments: ${result.error ?? 'unknown error'}`,
    isError: !result.ok,
  };
}

async function executeRespondToFileComment(
  rawArgs: unknown,
  runtime: CanopyToolExecutorRuntime,
): Promise<CanopyToolTextResult> {
  const parsed = respondToFileCommentSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return invalidArguments('RespondToFileComment');
  }
  if (!runtime.respondToFileComment) {
    return {
      text: 'RespondToFileComment is unavailable in this chat.',
      isError: true,
    };
  }
  const result = await runtime.respondToFileComment({
    threadId: parsed.data.threadId,
    body: parsed.data.body,
    resolve: parsed.data.resolve ?? false,
  });
  const threadKind =
    result.store === 'plan' ? 'plan comment thread' : 'file thread';
  return {
    text: result.ok
      ? `Reply posted to ${threadKind} ${parsed.data.threadId}${result.resolved ? ' and the thread was resolved' : ''}.`
      : `Reply failed: ${result.error ?? 'unknown error'}`,
    isError: !result.ok,
  };
}
