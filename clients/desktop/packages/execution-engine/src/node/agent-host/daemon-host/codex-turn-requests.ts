import {
  CODEX_FILE_CHANGE_APPROVAL_METHOD,
  CODEX_MCP_APPROVAL_METHOD,
  CODEX_PERMISSIONS_APPROVAL_METHOD,
  CODEX_TOOL_CALL_METHOD,
  codexToolUseId,
  type CodexTurnApprovalAnswer,
  type CodexTurnApprovalSession,
  type CodexTurnToolAnswer,
  type CodexTurnToolCall,
} from '@canopy/core-runtime/node/agent/approvals/codex-approval-requests';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '../../../lib/canopy-injected-tools';
import { isDeepStrictEqual } from 'node:util';
import type { CodexTurnProtection } from './codex-turn-tools';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import { formatAskUserAnswers } from '../../../lib/ask-user-answers';
import type { ToolRequestUserInputResponse } from '../../codex-runtime/generated/v2/ToolRequestUserInputResponse';
import { projectCodexThreadItem } from '../../codex-runtime/thread-item-projection';
import type {
  CodexRunTurnRequest,
  CodexRuntimeEvent,
} from '../../codex-runtime/thread-handle';
import type { CodexTurnChildren } from './codex-turn-children';
import type { DaemonAgentTurnFrame, DaemonAgentTurnWaits } from './server';
import {
  NO_CODEX_TURN_SECRETS,
  type CodexTurnSecrets,
} from './codex-turn-secrets';
import {
  DAEMON_QUESTION_UNHIDDEN,
  realOptions,
  shownOptionLabels,
} from './turn-questions';

export interface CodexTurnRequests {
  readonly nativeApprovalPolicy: NonNullable<
    CodexRunTurnRequest['nativeApprovalPolicy']
  >;
  readonly mcpElicitationPolicy: NonNullable<
    CodexRunTurnRequest['mcpElicitationPolicy']
  >;
  readonly userInputPolicy?: NonNullable<
    CodexRunTurnRequest['userInputPolicy']
  >;
  allowTool(
    call: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<CodexTurnApprovalAnswer>;
  approveTool(
    call: CodexTurnToolCall,
    signal: AbortSignal,
  ): Promise<CodexTurnToolAnswer>;
  observe(event: CodexRuntimeEvent): void;
  setMode(mode: ApprovalMode): void;
  stop(): void;
  stoppedByPerson(): boolean;
  end(): void;
}

export interface CodexTurnRequestsOptions {
  readonly protection?: CodexTurnProtection;
  readonly threadId: string;
  readonly turnId: () => string | undefined;
  readonly children?: Pick<CodexTurnChildren, 'knows' | 'runs'>;
  readonly planMode: boolean;
  readonly signal: AbortSignal;
  readonly approvals: CodexTurnApprovalSession | null;
  readonly waits?: Pick<DaemonAgentTurnWaits, 'openQuestion'>;
  readonly hide?: CodexTurnSecrets['hide'];
  readonly emit: (frame: DaemonAgentTurnFrame) => void;
  readonly interrupt: () => Promise<void>;
}

interface CodexQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly isOther: boolean;
  readonly isSecret: boolean;
  readonly options:
    | { readonly label: string; readonly description: string }[]
    | null;
}

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function readOptions(value: unknown): CodexQuestion['options'] | undefined {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return undefined;
  const options: { label: string; description: string }[] = [];
  for (const option of value) {
    if (
      !isRecord(option) ||
      typeof option.label !== 'string' ||
      typeof option.description !== 'string'
    )
      return undefined;
    options.push({ label: option.label, description: option.description });
  }
  return options;
}

function readQuestions(value: unknown): CodexQuestion[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const questions: CodexQuestion[] = [];
  for (const each of value) {
    if (!isRecord(each)) return null;
    const { id, header, question, isOther, isSecret } = each;
    const options = readOptions(each.options);
    if (
      typeof id !== 'string' ||
      typeof header !== 'string' ||
      typeof question !== 'string' ||
      typeof isOther !== 'boolean' ||
      typeof isSecret !== 'boolean' ||
      options === undefined
    )
      return null;
    questions.push({ id, header, question, isOther, isSecret, options });
  }
  return questions;
}

const ACTION_ITEMS: ReadonlySet<unknown> = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'collabAgentToolCall',
  'webSearch',
  'imageView',
  'imageGeneration',
]);

export function createCodexTurnRequests(
  options: CodexTurnRequestsOptions,
): CodexTurnRequests {
  const { threadId, turnId, approvals, waits, children } = options;
  const hide = options.hide ?? NO_CODEX_TURN_SECRETS.hide;
  const fileChanges = new Map<string, Record<string, unknown>>();
  let ended = false;
  let stopped = false;

  const keepFileChange = (key: string, itemId: string, raw: unknown): void => {
    const next = projectCodexThreadItem({
      type: 'fileChange',
      id: itemId,
      changes: raw,
    });
    const changes: unknown = next?.changes;
    if (
      !next ||
      !isList(raw) ||
      !isList(changes) ||
      changes.length !== raw.length
    ) {
      fileChanges.delete(key);
      return;
    }
    const before: unknown = fileChanges.get(key)?.changes;
    fileChanges.set(key, {
      ...next,
      changes: [...(isList(before) ? before : []), ...changes],
    });
  };

  const live = (
    params: Record<string, unknown>,
    request?: AbortSignal,
  ): boolean => {
    const running = turnId();
    return (
      !ended &&
      !options.signal.aborted &&
      request?.aborted !== true &&
      (params.threadId === threadId
        ? running !== undefined && params.turnId === running
        : children?.runs(params.threadId, params.turnId) === true)
    );
  };
  const childOf = (
    params: Record<string, unknown>,
  ): { readonly subagentId?: string } =>
    typeof params.threadId === 'string' && params.threadId !== threadId
      ? { subagentId: params.threadId }
      : {};
  const itemKey = (params: Record<string, unknown>, itemId: string): string =>
    JSON.stringify([params.threadId, itemId]);

  const safe = (value: unknown): boolean =>
    !options.protection ||
    isDeepStrictEqual(options.protection.hide(value)?.value, value);
  const interruptIfStopped = ({
    stopTurn,
  }: Pick<CodexTurnApprovalAnswer, 'stopTurn'>): void => {
    if (!stopTurn) return;
    stopped = true;
    setImmediate(() => {
      if (!ended) void options.interrupt().catch(() => undefined);
    });
  };

  const nativeApprovalPolicy: CodexTurnRequests['nativeApprovalPolicy'] =
    async (method, request, requestSignal) => {
      const grants = method === CODEX_PERMISSIONS_APPROVAL_METHOD;
      const declined = grants
        ? { permissions: {}, scope: 'turn' }
        : { decision: 'decline' };
      const params = request.params;
      if (
        options.planMode ||
        !approvals ||
        !isRecord(params) ||
        !live(params, requestSignal)
      )
        return declined;
      const item =
        method === CODEX_FILE_CHANGE_APPROVAL_METHOD &&
        typeof params.itemId === 'string'
          ? fileChanges.get(itemKey(params, params.itemId))
          : undefined;
      if (!safe({ params, item })) return declined;
      const answer = await approvals
        .answer(
          { method, params, ...(item && { item }), ...childOf(params) },
          requestSignal,
        )
        .catch(() => null);
      if (!answer || !live(params, requestSignal)) return declined;
      interruptIfStopped(answer);
      if (!answer.allowed) return declined;
      return grants
        ? { permissions: answer.permissions ?? {}, scope: 'turn' }
        : { decision: 'accept' };
    };

  const mcpElicitationPolicy: CodexTurnRequests['mcpElicitationPolicy'] = {
    allowExternalMutation: true,
    evaluate: async (call, requestSignal) => {
      const declined = { approved: false, externalMutation: true };
      const params = {
        threadId: call.threadId,
        turnId:
          call.turnId ?? (call.threadId === threadId ? turnId() : undefined),
        serverName: call.serverName,
        toolName: call.toolName,
        arguments: call.normalizedArguments,
      };
      if (
        options.planMode ||
        !approvals ||
        !safe(params) ||
        call.approvalKind !== 'mcp_tool_call' ||
        !live(params, requestSignal)
      )
        return declined;
      const answer = await approvals
        .answer(
          { method: CODEX_MCP_APPROVAL_METHOD, params, ...childOf(params) },
          requestSignal,
        )
        .catch(() => null);
      if (!answer || !live(params, requestSignal)) return declined;
      interruptIfStopped(answer);
      return { approved: answer.allowed, externalMutation: true };
    },
  };

  const showQuestion = (
    params: Record<string, unknown>,
    itemId: string,
    questions: readonly CodexQuestion[],
    status: 'in_progress' | 'completed' | 'failed',
    text?: string,
  ): void => {
    options.emit({
      kind: 'transcript',
      terminal: false,
      payload: {
        type: status === 'in_progress' ? 'item.started' : 'item.completed',
        thread_id: params.threadId,
        turn_id: params.turnId,
        item: {
          type: 'dynamic_tool_call',
          id: itemId,
          namespace: null,
          tool: 'request_user_input',
          arguments: { questions },
          status,
          content_items:
            text === undefined ? null : [{ type: 'inputText', text }],
          success: status === 'in_progress' ? null : status === 'completed',
        },
      },
    });
  };

  const ask =
    (
      openQuestion: DaemonAgentTurnWaits['openQuestion'],
    ): NonNullable<CodexTurnRequests['userInputPolicy']> =>
    async (params, requestSignal): Promise<ToolRequestUserInputResponse> => {
      const questions = readQuestions(
        options.protection
          ? options.protection.hide(params.questions)?.value
          : params.questions,
      );
      if (!questions || !live(params, requestSignal))
        throw new Error('The question cannot be asked.');
      const shown = readQuestions(hide(questions)?.value);
      if (shown?.length !== questions.length)
        throw new Error(DAEMON_QUESTION_UNHIDDEN);
      const labelsOf = (question: CodexQuestion | undefined): string[] =>
        (question?.options ?? []).map(({ label }) => label);
      const shownLabels = questions.map((question, index) =>
        shownOptionLabels(labelsOf(question), labelsOf(shown[index])),
      );
      const itemId = typeof params.itemId === 'string' ? params.itemId : '';
      if (itemId) showQuestion(params, itemId, questions, 'in_progress');
      try {
        const toolUseId = codexToolUseId(itemId);
        const response = await openQuestion(
          {
            questions: shown.map((question, index) => ({
              id: question.id,
              header: question.header,
              question: question.question,
              options: shownLabels[index] ?? [],
              optionDescriptions: (question.options ?? []).map(
                ({ description }) => description,
              ),
              allowOther: question.isOther,
              secret: question.isSecret,
            })),
            ...(toolUseId !== undefined && { toolUseId }),
          },
          requestSignal
            ? AbortSignal.any([options.signal, requestSignal])
            : options.signal,
        );
        if (response.kind !== 'answer' || !live(params, requestSignal))
          throw new Error('The question was not answered.');
        const answers = questions.map((asked, index) => {
          const { id, question } = asked;
          const answer = response.answers[shown[index]?.id ?? id];
          const selected = isRecord(answer) ? answer.selectedOptions : [];
          const typed = isRecord(answer) ? answer.freeformText : undefined;
          return {
            questionId: id,
            question,
            selectedOptions: realOptions(
              Array.isArray(selected)
                ? selected.filter(
                    (option): option is string => typeof option === 'string',
                  )
                : [],
              labelsOf(asked),
              shownLabels[index] ?? [],
            ),
            ...(typeof typed === 'string' && typed.trim() !== ''
              ? { freeformText: typed.trim() }
              : {}),
          };
        });
        if (itemId)
          showQuestion(
            params,
            itemId,
            questions,
            'completed',
            formatAskUserAnswers(
              answers.map((answer, index) =>
                questions[index]?.isSecret === true &&
                answer.freeformText !== undefined
                  ? { ...answer, freeformText: '[hidden]' }
                  : answer,
              ),
            ),
          );
        return {
          answers: Object.fromEntries(
            answers.map(({ questionId, selectedOptions, freeformText }) => [
              questionId,
              {
                answers: [
                  ...selectedOptions,
                  ...(freeformText !== undefined ? [freeformText] : []),
                ],
              },
            ]),
          ),
        };
      } catch (error) {
        if (itemId && !ended)
          showQuestion(
            params,
            itemId,
            questions,
            'failed',
            'The question was not answered.',
          );
        throw error;
      }
    };

  return {
    nativeApprovalPolicy,
    mcpElicitationPolicy,
    allowTool: async (params, callSignal) => {
      if (!approvals || !live(params, callSignal) || !safe(params))
        return { allowed: false };
      const injected = Object.values(CANOPY_INJECTED_TOOL_REGISTRY).find(
        ({ codexToolName }) => codexToolName === params.tool,
      );
      const answer = await approvals
        .answer(
          {
            method: CODEX_TOOL_CALL_METHOD,
            params,
            ...(injected && { injectedTool: injected.claudeToolName }),
            ...childOf(params),
            secretTool:
              options.protection !== undefined &&
              [
                CANOPY_INJECTED_TOOL_REGISTRY.request_secrets,
                CANOPY_INJECTED_TOOL_REGISTRY.run_with_secrets,
                CANOPY_INJECTED_TOOL_REGISTRY.write_secrets_file,
              ].some((entry) => entry.codexToolName === params.tool),
          },
          callSignal,
        )
        .catch(() => null);
      if (!answer || !live(params, callSignal)) return { allowed: false };
      interruptIfStopped(answer);
      return answer;
    },
    approveTool: async (call, callSignal) => {
      const over = (): boolean =>
        ended ||
        options.signal.aborted ||
        callSignal.aborted ||
        options.planMode;
      if (over() || !approvals?.approveTool) return {};
      const answer = await approvals
        .approveTool(call, callSignal)
        .catch((): CodexTurnToolAnswer => ({}));
      if (over()) return {};
      interruptIfStopped(answer);
      return answer;
    },
    ...(waits && { userInputPolicy: ask(waits.openQuestion) }),
    observe: ({ method, params }) => {
      if (params.threadId !== threadId && !children?.knows(params.threadId))
        return;
      if (method === 'item/fileChange/patchUpdated') {
        if (typeof params.itemId === 'string')
          keepFileChange(
            itemKey(params, params.itemId),
            params.itemId,
            params.changes,
          );
        return;
      }
      const { item } = params;
      if (
        method === 'item/started' &&
        isRecord(item) &&
        ACTION_ITEMS.has(item.type)
      )
        void approvals?.confirmTurn?.();
      if (
        !isRecord(item) ||
        item.type !== 'fileChange' ||
        typeof item.id !== 'string'
      )
        return;
      const key = itemKey(params, item.id);
      if (method === 'item/started') keepFileChange(key, item.id, item.changes);
      else if (method === 'item/completed') fileChanges.delete(key);
    },
    setMode: (mode) => approvals?.setMode(mode),
    stop: () => interruptIfStopped({ stopTurn: true }),
    stoppedByPerson: () => stopped,
    end: () => {
      ended = true;
      approvals?.dispose();
    },
  };
}
