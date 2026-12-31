import { join } from 'node:path';
import {
  type CanopyDispatcher,
  CanopyOperationError,
} from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { readWatcherOutputPreview } from '@canopy/core-runtime/node/initiated-work/watcher-output';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  APP_ADVISOR_TOOL_ENTRIES,
  APP_ADVISOR_TOOL_REGISTRY,
  getAppAdvisorLedgerToolNames,
  type AppAdvisorToolKey,
} from '@canopy/execution-engine/lib/app-advisor-tools';
import { executeRecordDecision } from '@canopy/execution-engine/node/bot-tools/decision';
import {
  botQuestionInputSchema,
  executeBotWorkTool,
  linkBotWorkQuestion,
  type BotWorkQuestionPorts,
} from '@canopy/execution-engine/node/bot-tools/work';
import {
  getCanopyToolComments,
  respondToCanopyToolComment,
} from '@canopy/execution-engine/node/canopy-tools/comment-threads';
import {
  executeCanopyToolCall,
  invalidCanopyToolArguments,
} from '@canopy/execution-engine/node/canopy-tools/execute';
import type {
  CanopyToolExecutorContext,
  CanopyToolExecutorRuntime,
  CanopyToolPipelineYamlResult,
  CanopyToolTextResult,
  RequestUserAnswers,
} from '@canopy/execution-engine/node/canopy-tools/executor-ports';
import {
  canopyToolPipelineYamlNotFound,
  createCanopyToolWatcher,
  listCanopyToolWatchers,
  readCanopyToolPipelineYaml,
  type CanopyToolCallerHost,
} from '@canopy/execution-engine/node/canopy-tools/session-operations';
import type {
  LedgerChatSettings,
  LedgerChatToolsSession,
} from '@canopy/execution-engine/node/ledger-tools/runtime';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import { BOT_DAEMON_TOOL_RULES } from '@canopy/protocol/bots/daemon-bot-tools';
import {
  BOT_GRANTS,
  WORKER_AGENT_BOT_DAEMON_TOOLS,
  type ANNOTATION_INSTRUCTION_DEFINITIONS,
  type ANNOTATION_QUERY_DEFINITIONS,
  type BOT_WORK_INSTRUCTION_DEFINITIONS,
  type BOT_WORK_QUERY_DEFINITIONS,
  type BotTurnAgent,
  type BotTurnOrigins,
  type BotWorkApplyParams,
  type BotWorkApplyResult,
  type BotWorkChangeNotice,
  type BotWorkListParams,
  type BotWorkListResult,
  type WatcherBotTurn,
  type WatcherCreateRequest,
  type WatcherReport,
  type WorkerAgentAppToolResult,
  type WorkerAgentBotDaemonTool,
  type WorkerAgentShowFilesResult,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  botIdForProjectId,
  isBotProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import { resolveWorktreeReference } from '@canopy/protocol/worktree-reference';
import { z } from 'zod/v4';
import type { DaemonShowFilesRequest } from './agent-interface-requests';
import type { DaemonAppChatTool } from './app-chat-tools';
import { createDaemonBotFileComments } from './bots-file-comments';
import { questionToolDefinition } from './canopy-tool-server';
import {
  limitedToolOperations,
  type OperationRow,
} from './canopy-tool-operations';
import {
  createDaemonLedgerSessions,
  ledgerPlanModeInstructions,
} from './canopy-turn-ledger';
import type { DaemonBotCommandApproval } from './canopy-turn-bot-command';
import {
  createDaemonOwnedToolAccess,
  type DaemonOwnedToolPorts,
} from './canopy-turn-owned-tools';
import type { WorkAccount } from './resource-context-ports';
import {
  ANNOTATION_ROW,
  createDaemonTurnTools,
  type DaemonToolTurn,
  type DaemonTurnLedgerTools,
  type DaemonTurnToolPorts,
  type DaemonTurnToolSession,
} from './canopy-turn-tools';

const WORK_ROW: OperationRow = {
  'core.bots.work.list': [BOT_GRANTS.read],
  'core.bots.work.apply': [BOT_GRANTS.workWrite],
  'core.bots.suggestions.claim': [BOT_GRANTS.workWrite],
};

const targetIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const workspaceArgumentSchema = z.object({
  workspace: z
    .object({
      projectId: targetIdSchema.refine((id) => !isBotProjectId(id)),
      worktreeId: targetIdSchema,
    })
    .optional(),
});
const worktreeArgumentSchema = z.object({
  projectId: z.string().optional(),
  worktreeId: z.string().optional(),
});
const scriptTargetSchema = worktreeArgumentSchema.extend({
  scriptId: z.string(),
});
const linkedQuestionSchema = z
  .object({ workItemId: z.unknown(), questions: z.unknown() })
  .partial()
  .catch({});
const debugArgumentSchema = z.object({ executionId: z.string() });
const selectedWorktreeSchema = z.object({
  snapshot: z.object({
    selectedWorktree: z
      .object({ projectId: z.string().min(1), worktreeId: z.string().min(1) })
      .nullish(),
  }),
});

const QUESTION = APP_ADVISOR_TOOL_REGISTRY.ask_user_question;

interface WorktreeTarget {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonBotOwnToolCall {
  readonly turn: DaemonToolTurn;
  readonly startedBy: 'person' | 'other';
  readonly harness: BotTurnAgent;
  readonly approvalMode: ApprovalMode;
  readonly origins: BotTurnOrigins;
  readonly refusal: () => Promise<string | null>;
  readonly readAppState: () => Promise<WorkerAgentAppToolResult>;
  readonly context: CanopyToolExecutorContext;
}

export interface DaemonBotOwnToolPorts {
  readonly appName: string;
  readonly turnTools: DaemonTurnToolPorts;
  readonly dispatcher: () => CanopyDispatcher;
  readonly getRepository: () =>
    | Pick<ChatStateV2Repository, 'getState'>
    | undefined;
  readonly showFiles: (
    request: DaemonShowFilesRequest,
    signal: AbortSignal,
  ) => Promise<WorkerAgentShowFilesResult>;
  readonly account: () => Promise<WorkAccount>;
  readonly ownedTools: DaemonOwnedToolPorts;
  readonly commandFolder: (target: WorktreeTarget) => Promise<string | null>;
  readonly approveCommand: DaemonBotCommandApproval;
  readonly workChanged: (botId: BotId, change: BotWorkChangeNotice) => void;
  readonly isWorkEnabled: () => boolean;
  readonly onWorkWritten: BotWorkQuestionPorts['onChanged'];
}

export interface DaemonBotOwnTools {
  readonly offers: (tool: WorkerAgentBotDaemonTool) => boolean;
  readonly run: (
    tool: WorkerAgentBotDaemonTool,
    input: unknown,
    call: DaemonBotOwnToolCall,
  ) => Promise<CanopyToolTextResult>;
}

export type DaemonBotOwnToolSession = Pick<
  DaemonTurnToolSession,
  'projectId' | 'worktreeId' | 'chatId' | 'active'
> & { readonly harness?: BotTurnAgent };

export interface DaemonBotQuestionCall {
  readonly ask: RequestUserAnswers;
  readonly context: CanopyToolExecutorContext;
  readonly mayLink: () => Promise<boolean>;
}

export interface DaemonBotOwnToolSource {
  readonly question: Omit<DaemonAppChatTool, 'run'>;
  readonly ask: (
    chat: Pick<DaemonBotOwnToolSession, 'projectId' | 'worktreeId' | 'chatId'>,
    input: unknown,
    call: DaemonBotQuestionCall,
  ) => Promise<CanopyToolTextResult>;
  readonly of: (
    session: DaemonBotOwnToolSession,
  ) => DaemonBotOwnTools | undefined;
  readonly ledger: (
    scope: WorkerAgentTurnScope,
    harness: 'claude' | 'codex',
  ) => DaemonTurnLedgerTools | undefined;
}

const OPEN_FEEDS_MAX = 256;
const WORK_REREAD_FIRST_MS = 1_000;
const WORK_REREAD_LAST_MS = 30_000;

interface OpenFeed {
  readonly harness: 'claude' | 'codex';
  readonly tools: LedgerChatToolsSession;
  readSettings: () => LedgerChatSettings;
}

export function botToolKeyOf(name: string): AppAdvisorToolKey | undefined {
  return APP_ADVISOR_TOOL_ENTRIES.find((tool) => tool.displayName === name)
    ?.canonicalKey;
}

export function botDaemonToolOf(
  key: string,
): WorkerAgentBotDaemonTool | undefined {
  return WORKER_AGENT_BOT_DAEMON_TOOLS.find((tool) => tool === key);
}

const NO_COMMAND_FOLDER =
  'This chat has no project worktree to run the command in. Select a project worktree, then watch the command.';
const COMMAND_WATCH_DENIED = 'WatchCommand registration was denied.';

type BotWatcherTool = Extract<
  WorkerAgentBotDaemonTool,
  | 'search_watchers'
  | 'setup_watchers'
  | 'watch_github_items'
  | 'schedule_wakeup'
  | 'watch_command'
>;

function setupArguments(input: unknown): unknown {
  let value = input;
  if (typeof input === 'string')
    try {
      value = JSON.parse(input);
    } catch {
      return input;
    }
  return Array.isArray(value) ? { watchers: value } : value;
}

const failed = (text: string): CanopyToolTextResult => ({
  text,
  isError: true,
});
const isUnknownWrite = (error: unknown): error is CanopyOperationError => {
  if (!(error instanceof CanopyOperationError)) return false;
  const { details } = error.payload;
  return (
    typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'outcomeUnknown') === true
  );
};
const messageOf = (error: unknown, fallback: string): string =>
  error instanceof CanopyOperationError ? error.payload.message : fallback;

function selectedWorktreeOf(answer: WorkerAgentAppToolResult): unknown {
  if (answer.isError === true) return undefined;
  try {
    return JSON.parse(answer.text);
  } catch {
    return undefined;
  }
}

export function createDaemonBotOwnTools(
  ports: DaemonBotOwnToolPorts,
  caller: CanopyToolCallerHost,
): DaemonBotOwnToolSource {
  const { appName, turnTools, dispatcher } = ports;
  const { dataRoot } = turnTools;
  const definition = questionToolDefinition();
  const projectTools = createDaemonTurnTools(turnTools, caller);
  const openLedger = createDaemonLedgerSessions(turnTools, caller);
  const owned = createDaemonOwnedToolAccess(ports.ownedTools);
  const records = createW5RecordImageReaders({
    root: () => join(dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  });
  const manifests = records.manifest();
  const worktreeLists = records.worktrees((row) => row);
  const annotations = limitedToolOperations<
    typeof ANNOTATION_QUERY_DEFINITIONS,
    typeof ANNOTATION_INSTRUCTION_DEFINITIONS
  >(ANNOTATION_ROW, dispatcher);
  const work = limitedToolOperations<
    typeof BOT_WORK_QUERY_DEFINITIONS,
    typeof BOT_WORK_INSTRUCTION_DEFINITIONS
  >(WORK_ROW, dispatcher);
  const workCaller = {
    principalId: 'desktop-bot-work-tools',
    clientInstanceId: caller.clientInstanceId,
    authorityId: caller.authorityId,
    interfaceKind: 'daemon' as const,
  };

  const listsProjectOf = async (owner: unknown): Promise<boolean> => {
    const saved = classifyPersistedWorkspaceOwner(owner);
    if (saved.kind !== 'organization') return saved.kind === 'personal';
    const organizationId = saved.owner.organizationId.toLowerCase();
    const { status, entry } = await ports.account();
    return (
      status === 'ok' &&
      entry?.organizations?.some(
        ({ id }) => id.toLowerCase() === organizationId,
      ) === true
    );
  };

  const withWorktreeId = async (
    target: WorktreeTarget,
  ): Promise<WorktreeTarget> => {
    const { projectId, worktreeId } = target;
    try {
      const read = await worktreeLists.read(projectId);
      if (read.authority !== 'ok') return target;
      const rows = read.worktrees.filter((row) => row.hidden !== true);
      if (rows.some(({ uuid }) => uuid === worktreeId)) return target;
      const manifest = await manifests.read(projectId);
      if (
        manifest.authority !== 'ok' ||
        !(await listsProjectOf(manifest.document.owner))
      )
        return target;
      const found = resolveWorktreeReference(
        rows.flatMap(({ uuid, displayName }) =>
          typeof uuid === 'string' && typeof displayName === 'string'
            ? [{ uuid, displayName }]
            : [],
        ),
        worktreeId,
      );
      return found.kind === 'match'
        ? { projectId, worktreeId: found.row.uuid }
        : target;
    } catch {
      return target;
    }
  };

  const workApply = (
    params: BotWorkApplyParams,
    signal?: AbortSignal,
  ): Promise<BotWorkApplyResult> =>
    work.instruction('core.bots.work.apply', params, {
      caller: { ...workCaller, grants: [BOT_GRANTS.workWrite] },
      metadata: { idempotencyKey: params.requestKey },
      ...(signal && { signal }),
    });
  const workList = (params: BotWorkListParams): Promise<BotWorkListResult> =>
    work.query('core.bots.work.list', params, {
      caller: { ...workCaller, grants: [BOT_GRANTS.read] },
    });
  const reconcileWork: BotWorkQuestionPorts['reconcile'] = async (
    botId,
    afterRequestKey,
    reconcile,
  ) => {
    const read = async (delay: number): Promise<void> => {
      try {
        await reconcile((await workList({ botId, afterRequestKey })).items);
      } catch (error) {
        if (
          error instanceof CanopyOperationError &&
          (error.payload.kind === 'not_found' ||
            error.payload.kind === 'permission_denied')
        )
          return;
        const next = Math.min(delay * 2, WORK_REREAD_LAST_MS);
        setTimeout(() => void read(next), delay).unref();
      }
    };
    await read(WORK_REREAD_FIRST_MS);
  };

  const askedItems = new Set<string>();
  const ask: DaemonBotOwnToolSource['ask'] = async (chat, input, call) => {
    const askWith = (
      requestUserAnswers: RequestUserAnswers,
    ): Promise<CanopyToolTextResult> =>
      executeCanopyToolCall(
        'ask_user_question',
        input,
        { runtime: { requestUserAnswers } },
        call.context,
      );
    const { workItemId, questions } = linkedQuestionSchema.parse(input);
    if (workItemId === undefined) return askWith(call.ask);
    if (!(await call.mayLink()))
      return invalidCanopyToolArguments('AskUserQuestion');
    const askOnce: RequestUserAnswers = async (asked, options, accept) => {
      const id = asked[0]?.id ?? '';
      if (askedItems.has(id))
        throw new Error('A question is already waiting for this work item.');
      askedItems.add(id);
      let over = false;
      try {
        return await call.ask(
          asked,
          options,
          accept &&
            (async (): ReturnType<typeof accept> => {
              const undo = await accept();
              over = undo === null;
              return undo;
            }),
        );
      } catch (error) {
        throw over
          ? new Error('This work question is no longer active.')
          : error;
      } finally {
        askedItems.delete(id);
      }
    };
    const linked = await linkBotWorkQuestion(
      { workItemId, questions },
      chat,
      askOnce,
      {
        isEnabled: ports.isWorkEnabled,
        isUncertain: isUnknownWrite,
        list: workList,
        apply: async (params) => {
          const result = await workApply(params);
          ports.workChanged(params.botId, { kind: 'question' });
          return result;
        },
        onChanged: ports.onWorkWritten,
        reconcile: reconcileWork,
      },
    );
    return typeof linked === 'function' ? askWith(linked) : linked;
  };

  const feeds = new Map<string, OpenFeed>();
  const feedKey = (
    chat: Pick<DaemonBotOwnToolSession, 'projectId' | 'worktreeId' | 'chatId'>,
    harness: BotTurnAgent,
  ): string =>
    JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId, harness]);

  const of: DaemonBotOwnToolSource['of'] = (session) => {
    const { projectId, worktreeId, chatId } = session;
    const botId = botIdForProjectId(projectId);
    if (botId === null || !isValidId(worktreeId)) return undefined;
    const chat = { projectId, worktreeId, chatId };
    const feed = feeds.get(feedKey(chat, session.harness ?? 'claude'))?.tools;

    const toolsOf = (target: WorktreeTarget): CanopyToolExecutorRuntime =>
      projectTools({
        ...target,
        chatId,
        cwdRootId: target.projectId,
        active: session.active,
      })?.runtime ?? {};

    const scriptTarget = async (
      input: z.output<typeof worktreeArgumentSchema>,
      call: DaemonBotOwnToolCall,
    ): Promise<WorktreeTarget | { readonly error: string }> => {
      let target: WorktreeTarget | undefined;
      if (input.projectId || input.worktreeId) {
        if (!input.projectId || !input.worktreeId)
          return {
            error: 'projectId and worktreeId must be supplied together.',
          };
        target = { projectId: input.projectId, worktreeId: input.worktreeId };
        if (!isValidId(target.projectId))
          return { error: 'projectId is not a valid project id.' };
        target = await withWorktreeId(target);
      } else {
        const state = selectedWorktreeSchema.safeParse(
          selectedWorktreeOf(await call.readAppState()),
        );
        target = state.data?.snapshot.selectedWorktree ?? undefined;
      }
      if (!target)
        return {
          error: `No ${appName} worktree is currently selected; ask the user to open one or pass projectId/worktreeId explicitly.`,
        };
      if (isBotProjectId(target.projectId))
        return {
          error: `App Advisor sentinel ids do not identify a real ${appName} worktree.`,
        };
      return isValidId(target.projectId) && isValidId(target.worktreeId)
        ? target
        : { error: 'worktreeId is not a valid worktree id.' };
    };

    const scriptOutput = (
      input: unknown,
      call: DaemonBotOwnToolCall,
    ): Promise<CanopyToolTextResult> => {
      const parsed = scriptTargetSchema.safeParse(input);
      if (!parsed.success)
        return Promise.resolve(invalidCanopyToolArguments('GetScriptOutput'));
      return executeCanopyToolCall(
        'get_script_output',
        input,
        {
          runtime: {
            readWatcherOutput: (reference, maxLines) => {
              const root = join(dataRoot, 'app-workspaces', projectId);
              return readWatcherOutputPreview(
                {
                  live: join(root, 'attachments', worktreeId),
                  archived: join(
                    root,
                    'archived-containers',
                    worktreeId,
                    'attachments',
                  ),
                },
                reference,
                maxLines,
              );
            },
            loadScriptOutput: async (request) => {
              const target = await scriptTarget(parsed.data, call);
              const load =
                'error' in target
                  ? undefined
                  : toolsOf(target).loadScriptOutput;
              if (load) return load(request);
              return {
                found: false,
                lines: [],
                error:
                  'error' in target
                    ? `surface_unavailable: ${target.error}`
                    : 'GetScriptOutput requires a real worktree; assistant sentinel ids are not valid script targets.',
              };
            },
          },
        },
        call.context,
      );
    };

    const comments = async (
      tool: 'get_file_comments' | 'respond_to_file_comment',
      input: unknown,
      call: DaemonBotOwnToolCall,
    ): Promise<CanopyToolTextResult> => {
      const parsed = workspaceArgumentSchema.safeParse(input);
      if (!parsed.success)
        return invalidCanopyToolArguments(BOT_DAEMON_TOOL_RULES[tool].name);
      const { workspace } = parsed.data;
      const own = createDaemonBotFileComments(
        {
          annotations,
          caller: {
            principalId: 'desktop-file-comment-tools',
            clientInstanceId: caller.clientInstanceId,
            authorityId: caller.authorityId,
            interfaceKind: 'daemon',
          },
          roots: () => turnTools.annotationRoots({ projectId, worktreeId }),
          changed: (file) =>
            turnTools.fileCommentsChanged?.({ projectId, worktreeId, file }),
        },
        { projectId, worktreeId },
      );
      const runtime: CanopyToolExecutorRuntime = workspace
        ? toolsOf(await withWorktreeId(workspace))
        : {
            getFileComments: (request) => getCanopyToolComments(own, request),
            respondToFileComment: (request) =>
              respondToCanopyToolComment(own, request),
          };
      return executeCanopyToolCall(tool, input, { runtime }, call.context);
    };

    const showFiles = async (
      input: unknown,
      call: DaemonBotOwnToolCall,
    ): Promise<CanopyToolTextResult> => {
      const parsed = workspaceArgumentSchema.safeParse(input);
      if (!parsed.success) return invalidCanopyToolArguments('ShowFiles');
      const { workspace } = parsed.data;
      const target = workspace && (await withWorktreeId(workspace));
      return executeCanopyToolCall(
        'show_files',
        input,
        {
          runtime: {
            showFiles: (files, options) =>
              ports.showFiles(
                {
                  ...chat,
                  cwd: call.turn.cwd,
                  ...(target && { target }),
                  startedBy: call.startedBy,
                  files: files.map(({ path, view, line, annotations }) => ({
                    path,
                    ...(view !== undefined && { view }),
                    ...(line !== undefined && { line }),
                    ...(annotations !== undefined && { annotations }),
                  })),
                },
                options?.signal ?? call.turn.signal,
              ),
          },
        },
        call.context,
      );
    };

    const debugContext = async (
      input: unknown,
    ): Promise<CanopyToolTextResult> => {
      const parsed = debugArgumentSchema.safeParse(input);
      if (!parsed.success)
        return invalidCanopyToolArguments('GetPipelineDebugContext');
      const { executionId } = parsed.data;
      if (!isValidId(executionId)) return failed('Invalid executionId.');
      try {
        const { readPipelineFailureDebugContext } =
          await import('@canopy/execution-engine/node/pipelines/failure-debug-context');
        const context = await readPipelineFailureDebugContext(executionId, {
          executionsDir: join(dataRoot, 'pipeline-executions'),
        });
        return context
          ? { text: JSON.stringify(context, null, 2) }
          : failed('Workflow execution not found.');
      } catch (error) {
        return failed(
          messageOf(error, 'Failed to load pipeline debug context.'),
        );
      }
    };

    const runWork = (
      tool: 'track_work' | 'list_work' | 'suggest',
      input: unknown,
      { turn, context }: DaemonBotOwnToolCall,
    ): Promise<CanopyToolTextResult> => {
      return executeBotWorkTool(
        tool,
        botId,
        input,
        {
          ...chat,
          ...(context.invocationId !== undefined && {
            invocationId: context.invocationId,
          }),
        },
        {
          apply: (params) => workApply(params, context.signal),
          list: workList,
          claimSuggestion: (params) =>
            work.instruction('core.bots.suggestions.claim', params, {
              caller: { ...workCaller, grants: [BOT_GRANTS.workWrite] },
              metadata: { idempotencyKey: params.requestKey },
              ...(context.signal && { signal: context.signal }),
            }),
          turnMessageId: () => turn.messageId,
          readTranscriptTail: async () => {
            const state = await ports
              .getRepository()
              ?.getState({ projectId, worktreeId }, { chatIds: [chatId] });
            const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
            if (!tab) throw new Error('The chat was not read.');
            return tab.messages;
          },
          onItemSaved: ({ itemId, revision }, report) =>
            ports.workChanged(botId, {
              kind: 'item',
              itemId,
              revision,
              ...report,
            }),
          onSuggestion: (result) =>
            ports.workChanged(
              botId,
              result.granted
                ? { kind: 'suggestion.granted' }
                : { kind: 'suggestion.refused', reason: result.reason },
            ),
        },
      );
    };

    const pipelineYaml = (
      input: unknown,
      call: DaemonBotOwnToolCall,
    ): Promise<CanopyToolTextResult> => {
      const parsed = worktreeArgumentSchema.safeParse(input);
      if (!parsed.success)
        return Promise.resolve(invalidCanopyToolArguments('ReadPipelineYaml'));
      return executeCanopyToolCall(
        'read_pipeline_yaml',
        input,
        {
          runtime: {
            loadPipelineYaml: async (
              request,
            ): Promise<CanopyToolPipelineYamlResult> => {
              const target = await scriptTarget(parsed.data, call);
              if ('error' in target)
                return {
                  ok: false,
                  error: `surface_unavailable: ${target.error}`,
                };
              const hidden = await ports.ownedTools.workflowHidden(
                target.projectId,
                request.pipelineId,
              );
              return hidden
                ? canopyToolPipelineYamlNotFound(request.pipelineId)
                : readCanopyToolPipelineYaml(owned.pipelines, caller, {
                    ...request,
                    ...target,
                  });
            },
          },
        },
        call.context,
      );
    };

    const recipient = { workspaceId: projectId, worktreeId, chatId };
    type WatcherTarget = NonNullable<WatcherBotTurn['target']>;
    const approvedFolder = async (
      request: Extract<WatcherCreateRequest, { kind: 'command' }>,
      call: DaemonBotOwnToolCall,
    ): Promise<WatcherTarget | string> => {
      const target = await scriptTarget({}, call);
      const cwd = 'error' in target ? null : await ports.commandFolder(target);
      if ('error' in target || cwd === null) return NO_COMMAND_FOLDER;
      const { turnRunId } = call.turn;
      if (turnRunId === undefined) return COMMAND_WATCH_DENIED;
      const { command, intervalSeconds, maxAttempts } = request;
      const signal = call.context.signal ?? call.turn.signal;
      const { toolUseId } = call.context;
      const approved = await ports.approveCommand(
        {
          ...chat,
          turnRunId,
          harness: call.harness,
          mode: call.approvalMode,
          targetProjectId: target.projectId,
          command,
          cwd,
          intervalSeconds,
          maxAttempts,
          ...(toolUseId !== undefined && { toolUseId }),
        },
        signal,
      );
      if (typeof approved === 'string') return approved;
      if (!approved) return COMMAND_WATCH_DENIED;
      signal.throwIfAborted();
      return (await call.refusal()) ?? { ...target, cwd };
    };

    const watcherTarget = async (
      request: WatcherCreateRequest,
      call: DaemonBotOwnToolCall,
    ): Promise<WatcherTarget | string | undefined> => {
      if (request.kind === 'command') return approvedFolder(request, call);
      if (request.kind !== 'github') return undefined;
      const selected = await scriptTarget({}, call);
      return 'error' in selected ? undefined : selected;
    };

    const watchers = (
      tool: BotWatcherTool,
      input: unknown,
      call: DaemonBotOwnToolCall,
    ): Promise<CanopyToolTextResult> =>
      executeCanopyToolCall(
        tool,
        tool === 'setup_watchers' ? setupArguments(input) : input,
        {
          runtime: {
            watchers: {
              list: (search, signal) =>
                listCanopyToolWatchers(
                  owned.watchers,
                  caller,
                  recipient,
                  search,
                  signal,
                  true,
                ),
              create: async (request, toolCall): Promise<WatcherReport> => {
                const target = await watcherTarget(request, call);
                if (typeof target === 'string')
                  return { accepted: false, report: target };
                return createCanopyToolWatcher(
                  owned.watchers,
                  caller,
                  recipient,
                  request,
                  {
                    ...toolCall,
                    chatTurn: false,
                    botTurn: {
                      origins: call.origins,
                      ...(target && { target }),
                    },
                  },
                );
              },
              delete: () =>
                Promise.reject(new Error('Bots have no DeleteWatchers.')),
            },
          },
        },
        call.context,
      );

    const isLedgerTool = (tool: WorkerAgentBotDaemonTool): boolean =>
      tool === 'add_ledger_entry' ||
      tool === 'search_ledger_entries' ||
      tool === 'update_ledger_entry';

    return {
      offers: (tool) => !isLedgerTool(tool) || feed !== undefined,
      run: (tool, input, call) => {
        switch (tool) {
          case 'get_script_output':
            return scriptOutput(input, call);
          case 'show_files':
            return showFiles(input, call);
          case 'read_pipeline_yaml':
            return pipelineYaml(input, call);
          case 'search_watchers':
          case 'setup_watchers':
          case 'watch_github_items':
          case 'schedule_wakeup':
          case 'watch_command':
            return watchers(tool, input, call);
          case 'get_file_comments':
          case 'respond_to_file_comment':
            return comments(tool, input, call);
          case 'get_pipeline_debug_context':
            return debugContext(input);
          case 'add_ledger_entry':
          case 'search_ledger_entries':
          case 'update_ledger_entry':
            return executeCanopyToolCall(
              tool,
              input,
              { runtime: { ledgerRuntime: feed } },
              call.context,
            );
          case 'record_decision':
            return Promise.resolve(executeRecordDecision(input));
          case 'track_work':
          case 'list_work':
          case 'suggest':
            return runWork(tool, input, call);
        }
      },
    };
  };

  return {
    of,
    ask,
    question: {
      claudeName: QUESTION.displayName,
      codexName: QUESTION.codexToolName,
      description: definition.description,
      inputSchema: botQuestionInputSchema(definition.inputSchema),
    },
    ledger: ({ workspaceId, worktreeId, chatId }, harness) => {
      if (workspaceId !== APP_ADVISOR_PROJECT_ID || !isValidId(worktreeId))
        return undefined;
      const chat = { projectId: workspaceId, worktreeId, chatId };
      const key = feedKey(chat, harness);
      const toolNames = getAppAdvisorLedgerToolNames(harness);
      return {
        planModeInstructions: ledgerPlanModeInstructions(harness, toolNames),
        mayExpose: () => turnTools.ledger.isFlagEnabled(),
        open: async ({ readSettings }) => {
          const kept = harness === 'codex' ? feeds.get(key) : undefined;
          if (
            kept &&
            (await turnTools.ledger.isRecordingEnabled().catch(() => false))
          ) {
            kept.readSettings = readSettings;
            feeds.delete(key);
            feeds.set(key, kept);
            return kept.tools;
          }
          kept?.tools.dispose();
          feeds.delete(key);
          const settings = { readSettings };
          const tools = await openLedger({
            target: { ...chat, assistantMode: 'app-advisor' },
            harness,
            container: {
              kind: 'advisor_entry',
              appWorkspaceId: APP_ADVISOR_PROJECT_ID,
              entryId: worktreeId,
            },
            workspaceType: null,
            prompt: {
              referenceRootId: APP_ADVISOR_PROJECT_ID,
              toolNames,
              planModeException: false,
            },
            readSettings: () => settings.readSettings(),
          }).catch(() => null);
          if (!tools) return null;
          feeds.set(key, Object.assign(settings, { tools, harness }));
          const [oldest] = feeds;
          if (feeds.size > OPEN_FEEDS_MAX && oldest) {
            feeds.delete(oldest[0]);
            if (oldest[1].harness === 'codex') oldest[1].tools.dispose();
          }
          return tools;
        },
      };
    },
  };
}
