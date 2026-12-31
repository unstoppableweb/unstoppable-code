import {
  CORE_APPROVAL_QUERY_DEFINITIONS,
  CORE_APPROVAL_REQUEST_LIST_DEFERRED_REVISION,
  CORE_APPROVAL_REQUEST_LIST_SCHEMA_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION,
  CORE_CATALOG_SNAPSHOT_GET_SCHEMA_REVISION,
  CORE_CHAT_CREATE_SCHEMA_REVISION,
  CORE_CHAT_FORK_SCHEMA_REVISION,
  CORE_CHAT_DELETE_TAB_SCOPE_REVISION,
  CORE_CHAT_UPDATE_MODEL_CLEAR_REVISION,
  CORE_CHAT_UPDATE_SCHEMA_REVISION,
  CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION,
  CatalogSnapshotGetResultSchema,
  CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION,
  CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  isBoundedCanopyJsonValue,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import type { RemoteControlAskUserQuestion } from '@canopy/protocol/remote-control/shell';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import {
  cloudRepositoryFailureCopy,
  cloudRepositoryFailureStatus,
  readCloudRepositoryErrorBody,
} from '@/lib/cloud/cloud-repository-errors';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import {
  secretRequestOfQuestions,
  type CloudChatInteraction,
  type CloudChatInteractionList,
  type CloudInteractionAnswer,
} from '@/lib/cloud/agent-interaction-wire';
import type { CloudWorktreeSummaryDto } from '@/lib/cloud/cloud-worktree-contracts';
import { CLOUD_FORK_CONFLICT_MESSAGES } from '@/lib/cloud/cloud-fork-conflicts';
import type {
  CloudWorktreeLifecycleBody,
  CloudWorktreeRecoverBody,
} from '@/lib/cloud/cloud-worktree-lifecycle-contracts';
import type { CloudWorktreeSetupScript } from '@/lib/cloud/cloud-worktree-setup-scripts';
import {
  cloudWorktreeArchiveStanding,
  cloudWorktreeLifecycleBody,
  cloudWorktreePath,
  cloudWorktreeRecoverBody,
  readCloudWorktreeActionAnswer,
} from '@/lib/cloud-client/cloud-worktree-lifecycle';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { parseAskUserQuestion } from '../remote-control/remote-control-types';
import {
  secretRefusalMessage,
  type SecretSubmitOutcome,
} from '@/lib/cloud-client/secret-submit-outcome';
import { clientCloudErrorCode } from '@/lib/cloud-client/transport/send-error';
import {
  CloudRequestError,
  GENERIC_FAILURE_MESSAGE,
  ownKeyLimitOf,
} from './cloud-request-error';
import { noteProviderKeyRefusal } from '@/lib/cloud/provider-key-errors';
import {
  CloudWorktreeActionError,
  JSON_HEADERS,
  WAKE_HEADERS,
  requestJson,
} from './cloud-worktree-lifecycle-requests';
import { CLOUD_WORKTREE_ACTION_FAILED_MESSAGE } from './cloud-worktree-presentation';
import type { CloudWorktreeArchiveAnswer } from './use-cloud-worktree-lifecycle';

export const STATUS_BY_KIND: Readonly<Record<string, number>> = {
  invalid_argument: 400,
  unauthenticated: 401,
  permission_denied: 403,
  not_found: 404,
  conflict: 409,
  failed_precondition: 409,
  resource_exhausted: 429,
  cancelled: 499,
  internal: 500,
  capability_unavailable: 501,
  unavailable: 503,
  deadline_exceeded: 504,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function cloudRequestErrorFromWebCore(
  payload: CanopyErrorPayload,
): CloudRequestError {
  const details = isRecord(payload.details) ? payload.details : undefined;
  noteProviderKeyRefusal(details?.cloudCode, payload.message);
  const cloudCode =
    typeof details?.cloudCode === 'string'
      ? clientCloudErrorCode(details.cloudCode)
      : null;
  const code =
    cloudCode ??
    (payload.code?.endsWith('.revisionConflict')
      ? 'cloud-worktree-changed'
      : null);
  const status =
    details?.reason === 'insufficient_credits'
      ? 402
      : (STATUS_BY_KIND[payload.kind] ?? 500);
  const delayMs = 'delayMs' in payload.retry ? payload.retry.delayMs : null;
  const retryAfterSeconds =
    typeof delayMs === 'number' ? Math.ceil(delayMs / 1000) : null;
  const repository = readCloudRepositoryErrorBody({
    error: { code, details: payload.details },
  });
  if (repository !== null)
    return new CloudRequestError(
      cloudRepositoryFailureStatus(repository.code),
      repository.code,
      repository.details,
      cloudRepositoryFailureCopy(repository.code),
      retryAfterSeconds,
      repository.retryable,
    );
  const uncoded = code === null && typeof details?.cloudCode !== 'string';
  return new CloudRequestError(
    status,
    code,
    payload.details,
    uncoded ? GENERIC_FAILURE_MESSAGE : payload.message,
    retryAfterSeconds,
    false,
    ownKeyLimitOf(details?.cloudCode, details?.resetsAt),
  );
}

export async function webCoreRequest(
  connection: WebCoreConnection,
  method: string,
  params: Record<string, unknown>,
  headers?: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<unknown> {
  const reply = await connection.invoker.request(method, params, {
    ...(headers === undefined ? {} : { headers }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (!reply.ok) throw cloudRequestErrorFromWebCore(reply.error);
  return reply.value;
}

export function keyedParams(
  params: Record<string, unknown>,
): Record<string, unknown> {
  return { ...params, _meta: { idempotencyKey: crypto.randomUUID() } };
}

export interface WebCoreChatTarget {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface CloudChatModelAnswer {
  readonly modelDefinitionId: string | null;
  readonly thinkingLevel: string | null;
  readonly fastMode?: boolean;
}

const SET_MODEL_PROVIDERS = new Set([
  'claude',
  'codex',
  'ollama',
  'cursor',
  'opencode',
]);

function chatCommand(
  connection: WebCoreConnection,
  method: 'core.chat.update' | 'core.chat.delete',
  target: WebCoreChatTarget,
  action: Record<string, unknown>,
  extra: Readonly<Record<string, unknown>> = {},
): Promise<unknown> {
  const commandId = crypto.randomUUID();
  return webCoreRequest(connection, method, {
    projectId: target.workspaceId,
    worktreeId: target.worktreeId,
    commandId,
    _meta: { idempotencyKey: commandId },
    ...extra,
    action: { ...action, tabId: target.chatId },
  });
}

export function servesChatModelClear(connection: WebCoreConnection): boolean {
  return (
    (connection.schemaRevision?.('core.chat.update') ?? 1) >=
    CORE_CHAT_UPDATE_MODEL_CLEAR_REVISION
  );
}

export async function setChatModelOverWebCore(
  connection: WebCoreConnection,
  target: WebCoreChatTarget,
  model: string | null,
  harness: string | undefined,
): Promise<CloudChatModelAnswer | null> {
  const result = await chatCommand(
    connection,
    'core.chat.update',
    target,
    {
      type: 'chat.set_model',
      model,
      providerType:
        harness !== undefined && SET_MODEL_PROVIDERS.has(harness)
          ? harness
          : 'claude',
    },
    model === null ? { revision: CORE_CHAT_UPDATE_MODEL_CLEAR_REVISION } : {},
  );
  const answer = isRecord(result) ? result.model : undefined;
  if (
    !isRecord(answer) ||
    (answer.id !== null && typeof answer.id !== 'string') ||
    (answer.thinkingLevel !== null && typeof answer.thinkingLevel !== 'string')
  )
    return null;
  return {
    modelDefinitionId: answer.id,
    thinkingLevel: answer.thinkingLevel,
    ...(typeof answer.fastMode === 'boolean'
      ? { fastMode: answer.fastMode }
      : {}),
  };
}

export async function savePluginSelectionsOverWebCore(
  connection: WebCoreConnection,
  target: WebCoreChatTarget,
  pluginSelections: Record<string, unknown>,
  basedOnDefaultsRevision?: string,
): Promise<Record<string, unknown> | null | undefined> {
  if (
    (connection.schemaRevision?.('core.chat.update') ?? 1) <
      CORE_CHAT_UPDATE_SCHEMA_REVISION ||
    !isBoundedCanopyJsonValue(pluginSelections)
  )
    return undefined;
  const result = await chatCommand(
    connection,
    'core.chat.update',
    target,
    {
      type: 'chat.patch_tab_settings',
      patch: { pluginSelections },
      ...(basedOnDefaultsRevision === undefined
        ? {}
        : { basedOnDefaultsRevision }),
    },
    { revision: CORE_CHAT_UPDATE_SCHEMA_REVISION },
  );
  return isRecord(result) && isRecord(result.capabilities)
    ? result.capabilities
    : null;
}

export interface CloudChatCreateBody {
  readonly externalId?: string;
  readonly worktreeId?: string;
  readonly taskChatExternalId?: string;
  readonly sidebarItemGroupId?: string;
  readonly modelDefinitionId?: string;
  readonly modelSelectionMode?: 'AUTO';
  readonly thinkingLevel?: string | null;
  readonly fastMode?: boolean;
  readonly pluginSelections?: unknown;
}

export async function createChat(
  connection: WebCoreConnection | null,
  workspaceExternalId: string,
  body: CloudChatCreateBody,
  headers: Readonly<Record<string, string>>,
): Promise<{ readonly chat: unknown; readonly itemGroups?: unknown }> {
  const answer = (value: unknown) => ({
    chat: isRecord(value) ? value.chat : undefined,
    ...(isRecord(value) && value.itemGroups !== undefined
      ? { itemGroups: value.itemGroups }
      : {}),
  });
  const { pluginSelections } = body;
  if (
    connection === null ||
    (connection.schemaRevision?.('core.chat.create') ?? 1) <
      CORE_CHAT_CREATE_SCHEMA_REVISION
  )
    return answer(
      (
        await requestJson(
          `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}/chats`,
          {
            method: 'POST',
            headers: { ...JSON_HEADERS, ...headers },
            body: JSON.stringify(body),
          },
        )
      ).body,
    );
  const tabId = body.externalId ?? crypto.randomUUID();
  const commandId = crypto.randomUUID();
  const modelConfig = {
    ...(body.thinkingLevel === undefined
      ? {}
      : { thinkingLevel: body.thinkingLevel }),
    ...(body.fastMode === undefined ? {} : { fastMode: body.fastMode }),
  };
  const result = await webCoreRequest(
    connection,
    'core.chat.create',
    {
      projectId: workspaceExternalId,
      worktreeId: body.taskChatExternalId ?? tabId,
      commandId,
      _meta: { idempotencyKey: commandId },
      revision: CORE_CHAT_CREATE_SCHEMA_REVISION,
      action: {
        type: 'chat.create_tab',
        tabId,
        ...(body.modelDefinitionId === undefined
          ? {}
          : { model: body.modelDefinitionId }),
        ...(Object.keys(modelConfig).length === 0 ? {} : { modelConfig }),
        ...(pluginSelections === undefined ? {} : { pluginSelections }),
        ...(body.sidebarItemGroupId === undefined
          ? {}
          : { sidebarItemGroupId: body.sidebarItemGroupId }),
        ...(body.modelSelectionMode === 'AUTO'
          ? { modelSelectionMode: 'auto' }
          : {}),
        ...(body.worktreeId === undefined
          ? {}
          : { cloudWorktreeId: body.worktreeId }),
      },
    },
    headers,
  );
  if (isRecord(result) && result.outcome === 'conflict')
    throw new CloudRequestError(
      409,
      null,
      undefined,
      typeof result.reason === 'string'
        ? result.reason
        : 'Another chat already uses this id.',
    );
  return answer(result);
}

const APPROVALS = CORE_APPROVAL_QUERY_DEFINITIONS['core.approval.request.list'];
const SNAPSHOT = CORE_QUERY_DEFINITIONS['core.chat.snapshot.get'];

export async function readInteractionsOverWebCore(
  connection: WebCoreConnection,
  target: WebCoreChatTarget,
): Promise<CloudChatInteractionList | undefined> {
  if (connection.getSnapshot().state !== 'online')
    throw new Error('The web core connection is offline.');
  const advertised =
    connection.schemaRevision?.('core.approval.request.list') ?? 1;
  if (advertised < CORE_APPROVAL_REQUEST_LIST_SCHEMA_REVISION) return undefined;
  const [listed, snapshot] = await Promise.all([
    webCoreRequest(connection, 'core.approval.request.list', {
      scope: { chatId: target.chatId },
      states: ['pending'],
      cursor: null,
      limit: 500,
      revision:
        advertised < CORE_APPROVAL_REQUEST_LIST_DEFERRED_REVISION
          ? CORE_APPROVAL_REQUEST_LIST_SCHEMA_REVISION
          : CORE_APPROVAL_REQUEST_LIST_DEFERRED_REVISION,
    }),
    webCoreRequest(connection, 'core.chat.snapshot.get', {
      scope: { workspaceId: target.workspaceId, worktreeId: target.worktreeId },
      chatId: target.chatId,
    }),
  ]);
  const { requests, viewer } = APPROVALS.result.parse(listed);
  const { pendingQuestions = [], unreadQuestionChatIds = [] } =
    SNAPSHOT.result.parse(snapshot);
  if (viewer === undefined) throw new Error('The approvals carry no viewer.');
  if (unreadQuestionChatIds.includes(target.chatId))
    throw new Error("The chat's questions could not be read.");
  const interactions: CloudChatInteraction[] = [];
  for (const request of requests) {
    const card = request.presentation;
    if (card === undefined) throw new Error('An approval carries no card.');
    const toolName =
      request.target.kind === 'tool' ? request.target.toolName : 'tool';
    interactions.push({
      kind: 'approval',
      id: request.requestId.slice(request.requestId.indexOf('/') + 1),
      toolCallId: card.toolCallId,
      toolName,
      title: `Agent wants to use ${toolName}`,
      details: card.details,
      explainable: card.explainable,
      deferredAt: card.deferredAt ?? null,
    });
  }
  for (const pending of pendingQuestions) {
    if (pending.chatId !== target.chatId) continue;
    const secretRequest = secretRequestOfQuestions(pending.questions);
    if (secretRequest !== undefined) {
      interactions.push({
        kind: 'secret_request',
        id: pending.requestId,
        toolCallId: pending.toolUseId ?? null,
        reason: secretRequest.reason,
        secrets: secretRequest.secrets,
      });
      continue;
    }
    const questions: RemoteControlAskUserQuestion[] = [];
    for (const raw of pending.questions) {
      const question = parseAskUserQuestion(raw);
      if (question !== null) questions.push(question);
    }
    if (questions.length !== pending.questions.length) continue;
    interactions.push({
      kind: 'question',
      id: pending.requestId,
      toolCallId: pending.toolUseId ?? null,
      deferredAt:
        typeof pending.deferredAt === 'string' ? pending.deferredAt : null,
      questions,
    });
  }
  return { interactions, ...viewer };
}

export async function submitSecretsOverWebCore(
  connection: WebCoreConnection,
  target: WebCoreChatTarget,
  interactionId: string,
  body: {
    readonly submissionId: string;
    readonly action: 'provide' | 'decline';
    readonly values?: Readonly<Record<string, string>>;
  },
): Promise<SecretSubmitOutcome> {
  try {
    await webCoreRequest(connection, 'core.chat.secretRequest.submit', {
      chatId: target.chatId,
      interactionId,
      submissionId: body.submissionId,
      action: body.action,
      ...(body.values === undefined ? {} : { values: { ...body.values } }),
    });
    return { status: 200 };
  } catch (error) {
    if (!(error instanceof CloudRequestError)) return { status: 0 };
    const details = isRecord(error.details) ? error.details : undefined;
    if (
      error.status === 400 &&
      typeof details?.field === 'string' &&
      typeof details.reason === 'string'
    )
      return {
        status: 422,
        message: secretRefusalMessage(details.field, details.reason),
      };
    if (error.status === 403)
      return { status: 403, message: 'Log in to provide secrets.' };
    return { status: error.status };
  }
}

export async function respondToInteractionOverWebCore(
  connection: WebCoreConnection,
  target: WebCoreChatTarget,
  interactionId: string,
  answer: CloudInteractionAnswer,
  idempotencyKey: string,
): Promise<number> {
  try {
    if (answer.kind === 'approval')
      await webCoreRequest(connection, 'core.approval.request.respond', {
        requestId: `${target.chatId}/${interactionId}`,
        policyRevision: 0,
        decision: answer.approved ? 'allow' : 'deny',
        stopTurn: answer.interrupt === true,
        message: answer.reason ?? null,
        createRule: null,
        _meta: { idempotencyKey },
      });
    else
      await webCoreRequest(connection, 'core.chat.question.respond', {
        chatId: target.chatId,
        questionId: interactionId,
        ...(answer.kind === 'dismiss'
          ? { dismissed: true }
          : {
              answers: Object.fromEntries(
                answer.answers.map(
                  ({ questionId, selectedOptions, freeformText }) => [
                    questionId,
                    {
                      selectedOptions,
                      ...(freeformText === undefined ? {} : { freeformText }),
                    },
                  ],
                ),
              ),
            }),
      });
    return 200;
  } catch (error) {
    return error instanceof CloudRequestError ? error.status : 0;
  }
}

export async function setChatAutoModelOverWebCore(
  connection: WebCoreConnection,
  target: WebCoreChatTarget,
): Promise<void> {
  await chatCommand(connection, 'core.chat.update', target, {
    type: 'chat.patch_tab_settings',
    patch: { modelSelectionMode: 'auto' },
  });
}

export async function renameChatOverWebCore(
  connection: WebCoreConnection,
  target: WebCoreChatTarget,
  title: string | null,
): Promise<void> {
  await chatCommand(connection, 'core.chat.update', target, {
    type: 'chat.patch_tab_settings',
    patch: { customTitle: title },
  });
}

export function servesTabClose(connection: WebCoreConnection): boolean {
  return (
    (connection.schemaRevision?.('core.chat.delete') ?? 1) >=
    CORE_CHAT_DELETE_TAB_SCOPE_REVISION
  );
}

export async function closeChatOverWebCore(
  connection: WebCoreConnection,
  target: WebCoreChatTarget,
  mode: 'archive' | 'delete' | 'tab',
): Promise<CloudWorktreeArchiveAnswer> {
  const body = await chatCommand(
    connection,
    'core.chat.delete',
    target,
    mode === 'tab'
      ? { type: 'chat.close_tab', mode: 'archive', scope: 'tab' }
      : {
          type: 'chat.close_tab',
          mode: mode === 'delete' ? 'discard' : 'archive',
        },
    mode === 'tab' ? { revision: CORE_CHAT_DELETE_TAB_SCOPE_REVISION } : {},
  );
  return { body, retryAfterSeconds: null };
}

export type CloudForkRequest =
  | {
      readonly mode: 'continue';
      readonly sourceAgentSessionId: string;
      readonly fastMode?: boolean;
    }
  | {
      readonly mode: 'branch';
      readonly sourceAgentSessionId: string;
      readonly externalId: string;
    };

export async function forkChat(
  connection: WebCoreConnection | null,
  target: WebCoreChatTarget | null,
  chatExternalId: string,
  request: CloudForkRequest,
): Promise<unknown> {
  const chatOf = (body: unknown): unknown =>
    isRecord(body) ? body.chat : undefined;
  if (
    connection === null ||
    target === null ||
    (connection.schemaRevision?.('core.chat.fork') ?? 1) <
      CORE_CHAT_FORK_SCHEMA_REVISION
  )
    return chatOf(
      (
        await requestJson(
          `/cloud/chats/${encodeURIComponent(chatExternalId)}/fork`,
          {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify(request),
          },
        )
      ).body,
    );
  const continuing = request.mode === 'continue';
  const commandId = continuing ? crypto.randomUUID() : request.externalId;
  const result = await webCoreRequest(connection, 'core.chat.fork', {
    projectId: target.workspaceId,
    worktreeId: target.worktreeId,
    commandId,
    _meta: { idempotencyKey: commandId },
    revision: CORE_CHAT_FORK_SCHEMA_REVISION,
    action: {
      type: 'chat.fork_tab',
      sourceTabId: target.chatId,
      targetTabId: continuing ? target.chatId : request.externalId,
      sourceSdkSessionId: request.sourceAgentSessionId,
      ...(continuing
        ? {
            cloneMode: 'in-place',
            ...(request.fastMode === undefined
              ? {}
              : { fastMode: request.fastMode }),
          }
        : {}),
    },
  }).catch((error: unknown) => {
    const message =
      error instanceof CloudRequestError
        ? Object.entries(CLOUD_FORK_CONFLICT_MESSAGES).find(
            ([code]) => code === error.code,
          )?.[1]
        : undefined;
    if (error instanceof CloudRequestError && message !== undefined)
      throw new CloudRequestError(
        error.status,
        error.code,
        error.details,
        message,
      );
    throw error;
  });
  const chat = chatOf(result);
  if (chat !== undefined) return chat;
  const forked =
    isRecord(result) && typeof result.entityId === 'string'
      ? result.entityId
      : chatExternalId;
  return chatOf(
    (await requestJson(`/cloud/chats/${encodeURIComponent(forked)}`)).body,
  );
}

export async function interruptTurnOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  turnId: string,
): Promise<{ readonly outcome: 'interrupt_requested' | 'already_terminal' }> {
  const result = await webCoreRequest(connection, 'core.chat.turn.cancel', {
    chatId,
    turnId,
    reason: 'user',
  });
  return {
    outcome:
      isRecord(result) && result.state === 'idle'
        ? 'already_terminal'
        : 'interrupt_requested',
  };
}

export async function withdrawFirstMessageOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  mode: 'stop' | 'dismiss',
  worktreeId: string | null,
): Promise<unknown> {
  const result = await webCoreRequest(connection, 'core.chat.turn.cancel', {
    chatId,
    firstMessage: mode,
    reason: 'user',
  });
  const withdrawn = isRecord(result) ? result.firstMessage : undefined;
  if (!isRecord(withdrawn) || withdrawn.withdrawn !== true) return result;
  const read =
    worktreeId === null
      ? null
      : await requestWorktreeRead(connection, worktreeId)
          .catch(() => requestWorktreeRead(null, worktreeId))
          .catch(() => null);
  return {
    withdrawn: true,
    text: typeof withdrawn.text === 'string' ? withdrawn.text : null,
    worktree: isRecord(read) ? read.worktree : null,
  };
}

export interface CloudWorktreeEdit {
  readonly label?: string | null;
  readonly hidden?: boolean;
  readonly baseBranch?: string;
  readonly repoId?: string;
}

export async function updateWorktreeOverWebCore(
  connection: WebCoreConnection,
  externalId: string,
  { label, hidden, baseBranch, repoId }: CloudWorktreeEdit,
): Promise<{ readonly worktree: CloudWorktreeSummaryDto }> {
  const { revision } = await readWorktreeOverWebCore(connection, externalId);
  const base =
    baseBranch === undefined
      ? {}
      : repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID
        ? { trackedBaseBranch: baseBranch }
        : { trackedRepoBaseBranches: { [repoId]: baseBranch } };
  await webCoreRequest(
    connection,
    'core.worktree.update',
    keyedParams({
      worktreeId: externalId,
      expectedRevision: revision,
      patch: {
        ...(label === undefined ? {} : { label }),
        ...(hidden === undefined ? {} : { hidden }),
        ...base,
      },
    }),
  );
  return { worktree: await readWorktreeOverWebCore(connection, externalId) };
}

export async function archiveWorktreeOverWebCore(
  connection: WebCoreConnection,
  externalId: string,
  expectedRevision: number,
): Promise<CloudWorktreeArchiveAnswer> {
  try {
    await webCoreRequest(connection, 'core.worktree.archive', {
      worktreeId: externalId,
      expectedRevision,
      archived: true,
    });
  } catch (error) {
    if (
      !(error instanceof CloudRequestError) ||
      error.status !== 409 ||
      error.code === 'cloud-worktree-changed'
    )
      throw error;
    const blocked = await readWorktreeOverWebCore(connection, externalId);
    if (cloudWorktreeArchiveStanding(blocked) !== 'blocked') throw error;
    return {
      body: { worktree: blocked, pending: false },
      retryAfterSeconds: null,
    };
  }
  const worktree = await readWorktreeOverWebCore(connection, externalId);
  return {
    body: { worktree, pending: worktree.state === 'ARCHIVING' },
    retryAfterSeconds: null,
  };
}

export const SETUP_EARLY_READ_MS = 1_500;

async function setupCall(
  connection: WebCoreConnection,
  method: 'worker.script.execute' | 'worker.script.execution.cancel',
  params: Record<string, unknown>,
  worktreeId: string,
  signal: AbortSignal,
  onEarlyRead: (body: unknown) => void,
): Promise<unknown> {
  const read = (): Promise<unknown> =>
    requestWorktreeRead(connection, worktreeId, signal);
  const timer = setTimeout(() => {
    read().then(onEarlyRead, () => {});
  }, SETUP_EARLY_READ_MS);
  const clear = (): void => clearTimeout(timer);
  signal.addEventListener('abort', clear, { once: true });
  try {
    await webCoreRequest(connection, method, keyedParams(params));
  } catch (error) {
    if (
      !(error instanceof CloudRequestError) ||
      (error.status !== 504 &&
        !(isRecord(error.details) && error.details.reason === 'run_replaced'))
    )
      throw error;
  } finally {
    clear();
    signal.removeEventListener('abort', clear);
  }
  return read();
}

const scope = (worktree: CloudWorktreeSummaryDto) => ({
  workspaceId: worktree.workspaceId,
  worktreeId: worktree.externalId,
});

export function runSetupOverWebCore(
  connection: WebCoreConnection,
  worktree: CloudWorktreeSummaryDto,
  script: CloudWorktreeSetupScript & {
    readonly setup: { readonly command: string };
  },
  signal: AbortSignal,
  onEarlyRead: (body: unknown) => void,
): Promise<unknown> {
  const { repository } = script;
  return setupCall(
    connection,
    'worker.script.execute',
    {
      scope: scope(worktree),
      executionId: crypto.randomUUID(),
      context:
        repository === undefined
          ? { kind: 'project' }
          : { kind: 'workspace-repo', repoId: repository.externalId },
      command: script.setup.command,
      shellStartup: 'interactive',
      timeoutMs: null,
      priority: 'normal',
      record: {
        script: {
          scriptKey: script.scriptKey,
          scriptName: 'setup',
          label: script.name,
          command: script.setup.command,
          lifecycle: 'setup',
          ...(repository === undefined
            ? { target: 'project' }
            : {
                target: 'workspace-repo',
                repoId: repository.externalId,
                repoName: repository.fullName,
              }),
        },
        invocation: 'manual-run',
      },
    },
    worktree.externalId,
    signal,
    onEarlyRead,
  );
}

export function stopSetupOverWebCore(
  connection: WebCoreConnection,
  worktree: CloudWorktreeSummaryDto,
  script: CloudWorktreeSetupScript,
  signal: AbortSignal,
  onEarlyRead: (body: unknown) => void,
): Promise<unknown> {
  return setupCall(
    connection,
    'worker.script.execution.cancel',
    { scope: scope(worktree), scriptKey: script.scriptKey },
    worktree.externalId,
    signal,
    onEarlyRead,
  );
}

export type CloudRouteAnswer = Awaited<ReturnType<typeof requestJson>>;

const WAKE_PROOF = {
  [CLOUD_SESSION_WAKE_HEADER]: CLOUD_SESSION_WAKE_HEADER_VALUE,
};

function routeAnswer(value: unknown): CloudRouteAnswer {
  if (!isRecord(value)) return { body: value, retryAfterSeconds: null };
  const { retryAfterMs, ...body } = value;
  return {
    body,
    retryAfterSeconds:
      typeof retryAfterMs === 'number' ? Math.ceil(retryAfterMs / 1000) : null,
  };
}

export async function requestWorktreeRecover(
  webCore: WebCoreConnection | null,
  worktreeId: string,
  action: CloudWorktreeRecoverBody,
): Promise<CloudRouteAnswer> {
  const wakes = 'verify' in action && action.wake === true;
  if (webCore !== null)
    return routeAnswer(
      await webCoreRequest(
        webCore,
        'core.worktree.recover',
        { worktreeId, ...action },
        wakes ? WAKE_PROOF : undefined,
      ),
    );
  return requestJson(`${cloudWorktreePath(worktreeId)}/recover`, {
    method: 'POST',
    headers: wakes ? WAKE_HEADERS : JSON_HEADERS,
    body: cloudWorktreeRecoverBody(action),
  });
}

export const WORKTREE_RETRY_ATTEMPT_MS = 60_000;

export async function requestWorktreeRetry(
  webCore: WebCoreConnection | null,
  worktreeId: string,
  idempotencyKey: string,
  signal?: AbortSignal,
): Promise<CloudRouteAnswer> {
  if (webCore !== null) {
    signal?.throwIfAborted();
    const attempt = new AbortController();
    const cancel = (): void => attempt.abort(signal?.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(
      () => attempt.abort(new Error('The worktree retry did not answer.')),
      WORKTREE_RETRY_ATTEMPT_MS,
    );
    try {
      return routeAnswer(
        await Promise.race([
          aborted(attempt.signal),
          webCoreRequest(
            webCore,
            'core.worktree.retry',
            { worktreeId, _meta: { idempotencyKey } },
            undefined,
            attempt.signal,
          ),
        ]),
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }
  return requestJson(`${cloudWorktreePath(worktreeId)}/retry`, {
    method: 'POST',
    ...(signal === undefined ? {} : { signal }),
  });
}

export async function retryRepositoryOverWebCore(
  connection: WebCoreConnection,
  workspaceId: string,
): Promise<CloudRouteAnswer> {
  return routeAnswer(
    await webCoreRequest(
      connection,
      'core.workspace.repository.retry',
      keyedParams({ workspaceId }),
    ),
  );
}

export type CloudWorktreeArchiveLifecycleBody = Exclude<
  CloudWorktreeLifecycleBody,
  { readonly state: 'active' | 'deleted' | 'purged' }
>;

export async function requestWorktreeLifecycle(
  webCore: WebCoreConnection | null,
  worktree: CloudWorktreeSummaryDto,
  body: CloudWorktreeArchiveLifecycleBody,
  signal?: AbortSignal,
): Promise<CloudRouteAnswer> {
  const wakes =
    'choice' in body
      ? body.choice === 'wake'
      : 'state' in body && body.wake === true;
  if (webCore === null) {
    return requestJson(`${cloudWorktreePath(worktree.externalId)}/lifecycle`, {
      method: 'POST',
      headers: wakes ? WAKE_HEADERS : JSON_HEADERS,
      body: cloudWorktreeLifecycleBody(body),
      ...(signal === undefined ? {} : { signal }),
    });
  }
  const lifecycle =
    'choice' in body
      ? {
          choice: body.choice,
          expectedArchiveAttempt: body.expectedArchiveAttempt,
        }
      : 'continueArchive' in body
        ? {
            continueArchive: true,
            expectedArchiveAttempt: body.expectedArchiveAttempt,
          }
        : {
            ...(body.wake === undefined ? {} : { wake: body.wake }),
            ...(body.cancelProvisioning === undefined
              ? {}
              : { cancelProvisioning: body.cancelProvisioning }),
          };
  const result = await webCoreRequest(
    webCore,
    'core.worktree.archive',
    {
      worktreeId: worktree.externalId,
      expectedRevision:
        'state' in body
          ? await currentWorktreeRevision(webCore, worktree)
          : worktree.revision,
      archived: true,
      ...lifecycle,
    },
    wakes ? WAKE_PROOF : undefined,
  );
  return {
    body: {
      worktree: await readWorktreeOverWebCore(
        webCore,
        worktree.externalId,
        signal,
      ),
      pending: isRecord(result) && result.pending === true,
    },
    retryAfterSeconds: routeAnswer(result).retryAfterSeconds,
  };
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
}

const CATALOG_ONLY = new Set([
  'worktreeId',
  'state',
  'name',
  'baseBranch',
  'branch',
  'cloudState',
  'createdAt',
  'lastActivityAt',
  'archivedAt',
  'expiresAt',
  'creation',
  'creationBlockedBy',
]);

export async function requestWorktreeRead(
  webCore: WebCoreConnection | null,
  worktreeId: string,
  signal?: AbortSignal,
): Promise<unknown> {
  if (webCore === null)
    return (
      await requestJson(
        cloudWorktreePath(worktreeId),
        signal === undefined ? {} : { signal },
      )
    ).body;
  signal?.throwIfAborted();
  const read = webCoreRequest(
    webCore,
    'core.worktree.get',
    { worktreeId },
    undefined,
    signal,
  );
  const result = await (signal === undefined
    ? read
    : Promise.race([read, aborted(signal)]));
  if (!isRecord(result)) return result;
  const {
    worktreeId: externalId,
    cloudState,
    createdAt,
    lastActivityAt,
    archivedAt,
    expiresAt,
    creation,
  } = result;
  const ms = (value: unknown): number | null =>
    typeof value === 'string' ? Date.parse(value) : null;
  return {
    worktree: {
      ...Object.fromEntries(
        Object.entries(result).filter(([key]) => !CATALOG_ONLY.has(key)),
      ),
      externalId,
      state: cloudState,
      createdAtMs: ms(createdAt),
      lastActivityAtMs: ms(lastActivityAt),
      archivedAtMs: ms(archivedAt),
      expiresAtMs: ms(expiresAt),
    },
    creation:
      isRecord(creation) && typeof result.creationBlockedBy === 'string'
        ? { ...creation, blockedBy: result.creationBlockedBy }
        : creation,
  };
}

async function readWorktreeOverWebCore(
  connection: WebCoreConnection,
  externalId: string,
  signal?: AbortSignal,
): Promise<CloudWorktreeSummaryDto> {
  const worktree = readCloudWorktreeActionAnswer(
    await requestWorktreeRead(connection, externalId, signal),
  )?.worktree;
  if (!worktree)
    throw new CloudWorktreeActionError(CLOUD_WORKTREE_ACTION_FAILED_MESSAGE);
  return worktree;
}

export async function currentWorktreeRevision(
  connection: WebCoreConnection,
  known: CloudWorktreeSummaryDto,
): Promise<number> {
  const current = await readWorktreeOverWebCore(connection, known.externalId);
  if (current.lifecycleRevision !== known.lifecycleRevision)
    throw cloudRequestErrorFromWebCore({
      kind: 'conflict',
      message: 'The worktree changed.',
      code: 'core.worktree.revisionConflict',
      retry: { kind: 'after_refresh', resource: 'core.worktree' },
    });
  return current.revision;
}

export async function requestArchivedWorktreeDelete(
  webCore: WebCoreConnection | null,
  archived: CloudWorktreeSummaryDto,
): Promise<CloudRouteAnswer> {
  if (webCore === null)
    return requestJson(`${cloudWorktreePath(archived.externalId)}/lifecycle`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: cloudWorktreeLifecycleBody({
        state: 'deleted',
        expectedRevision: archived.lifecycleRevision,
      }),
    });
  await webCoreRequest(
    webCore,
    'core.worktree.delete',
    keyedParams({
      worktreeId: archived.externalId,
      expectedRevision: await currentWorktreeRevision(webCore, archived),
    }),
  );
  return {
    body: {
      worktree: await readWorktreeOverWebCore(webCore, archived.externalId),
    },
    retryAfterSeconds: null,
  };
}

export interface WorkspaceSettingsEdit {
  readonly name?: string;
  readonly description?: string | null;
  readonly color?: string | null;
  readonly defaultModelDefinitionId?: string | null;
  readonly defaultAgentInstructions?: string | null;
  readonly defaultPluginSelections?: RemoteControlChatTabPluginSelections | null;
  readonly hostModeEnabled?: boolean;
  readonly hostPorts?: readonly number[];
  readonly egressAllowedHosts?: readonly string[];
}

export class WorkspaceSettingsSaveError extends Error {
  readonly details: string | undefined;
  readonly landed: boolean;

  constructor(
    cause: unknown,
    readonly landedEdit: WorkspaceSettingsEdit,
    readonly warnings: readonly string[] = [],
  ) {
    super(cause instanceof Error ? cause.message : 'The save was refused.');
    this.name = 'WorkspaceSettingsSaveError';
    this.details = cause instanceof Error ? cause.message : undefined;
    this.landed = Object.keys(landedEdit).length > 0;
  }
}

export function savesWorkspaceSettingsOverWebCore(
  connection: WebCoreConnection | null,
  edit: WorkspaceSettingsEdit,
): connection is WebCoreConnection {
  return (
    connection !== null &&
    (connection.schemaRevision?.('core.workspace.instructions.update') ?? 1) >=
      CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION &&
    edit.color !== null
  );
}

export async function saveWorkspaceSettingsOverWebCore(
  connection: WebCoreConnection,
  workspaceId: string,
  edit: WorkspaceSettingsEdit,
  defaultPluginSelectionsRevision: number | undefined,
): Promise<{ readonly warnings: readonly string[] }> {
  const {
    name,
    description,
    color,
    defaultModelDefinitionId,
    defaultAgentInstructions,
    defaultPluginSelections,
    hostModeEnabled,
    hostPorts,
    egressAllowedHosts,
  } = edit;
  const cowork: WorkspaceSettingsEdit = {
    ...(description === undefined ? {} : { description }),
    ...(defaultModelDefinitionId === undefined
      ? {}
      : { defaultModelDefinitionId }),
  };
  const project: WorkspaceSettingsEdit = {
    ...(name === undefined ? {} : { name }),
    ...(color == null ? {} : { color }),
    ...(hostModeEnabled === undefined ? {} : { hostModeEnabled }),
    ...(hostPorts === undefined ? {} : { hostPorts }),
    ...(egressAllowedHosts === undefined ? {} : { egressAllowedHosts }),
  };
  const steps: (readonly [
    string,
    Record<string, unknown>,
    WorkspaceSettingsEdit,
  ])[] = [];
  if (Object.keys(cowork).length > 0)
    steps.push([
      'core.workspace.cowork.update',
      keyedParams({
        workspaceId,
        settings: {
          ...(description === undefined
            ? {}
            : { description: description ?? '' }),
          ...(defaultModelDefinitionId === undefined
            ? {}
            : { defaultModel: defaultModelDefinitionId }),
        },
      }),
      cowork,
    ]);
  if (defaultPluginSelections !== undefined)
    steps.push([
      'core.workspace.plugins.update',
      keyedParams({
        workspaceId,
        change: {
          kind: 'setDefaults',
          defaultPluginSelections,
          ...(defaultPluginSelectionsRevision === undefined
            ? {}
            : {
                expectedDefaultPluginSelectionsRevision:
                  defaultPluginSelectionsRevision,
              }),
        },
      }),
      { defaultPluginSelections },
    ]);
  if (Object.keys(project).length > 0)
    steps.push([
      'core.workspace.update',
      keyedParams({ workspaceId, patch: project }),
      project,
    ]);
  if (defaultAgentInstructions !== undefined)
    steps.push([
      'core.workspace.instructions.update',
      {
        workspaceId,
        content: defaultAgentInstructions ?? '',
        revision: CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION,
      },
      { defaultAgentInstructions },
    ]);
  const warnings: string[] = [];
  let landedEdit: WorkspaceSettingsEdit = {};
  for (const [method, params, saved] of steps) {
    let result: unknown;
    try {
      result = await webCoreRequest(connection, method, params);
    } catch (error) {
      throw new WorkspaceSettingsSaveError(error, landedEdit, [
        ...new Set(warnings),
      ]);
    }
    landedEdit = { ...landedEdit, ...saved };
    if (isRecord(result) && Array.isArray(result.warnings))
      for (const warning of result.warnings)
        if (typeof warning === 'string') warnings.push(warning);
  }
  return { warnings: [...new Set(warnings)] };
}

export function savesRetentionOverWebCore(
  connection: WebCoreConnection,
): boolean {
  return (
    (connection.schemaRevision?.('core.workspace.cowork.update') ?? 1) >=
    CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION
  );
}

export async function saveRetentionOverWebCore(
  connection: WebCoreConnection,
  workspaceId: string,
  deletionRetentionDays: number,
): Promise<{ readonly workspace: unknown; readonly warnings?: unknown }> {
  const answer = await webCoreRequest(
    connection,
    'core.workspace.cowork.update',
    keyedParams({
      workspaceId,
      revision: CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION,
      settings: { deletionRetentionDays },
    }),
  );
  return isRecord(answer)
    ? {
        workspace: answer.cloudSettings,
        ...(answer.warnings === undefined ? {} : { warnings: answer.warnings }),
      }
    : { workspace: undefined };
}

export interface WorkspaceSettingsSaveHost {
  stored(edit: WorkspaceSettingsEdit): void;
  warned(): void;
  saved(): void;
  reread(): Promise<void>;
  patch(retention: {
    readonly deletionRetentionDays: number;
  }): Promise<readonly string[]>;
}

export async function saveWorkspaceSettingsEdit(
  connection: WebCoreConnection,
  workspaceId: string,
  edit: WorkspaceSettingsEdit,
  deletionRetentionDays: number | undefined,
  defaultPluginSelectionsRevision: number | undefined,
  host: WorkspaceSettingsSaveHost,
): Promise<readonly string[]> {
  let answer: { readonly warnings: readonly string[] };
  try {
    answer = await saveWorkspaceSettingsOverWebCore(
      connection,
      workspaceId,
      edit,
      defaultPluginSelectionsRevision,
    );
  } catch (error) {
    if (error instanceof WorkspaceSettingsSaveError && error.landed) {
      host.stored(error.landedEdit);
      if (error.warnings.length > 0) host.warned();
      host.saved();
      await host.reread();
    }
    throw error;
  }
  host.stored(edit);
  if (answer.warnings.length > 0) host.warned();
  if (deletionRetentionDays === undefined) {
    await host.reread();
    return answer.warnings;
  }
  let retained: readonly string[];
  try {
    retained = await host.patch({ deletionRetentionDays });
  } catch (error) {
    host.saved();
    await host.reread();
    throw error;
  }
  return [...new Set([...answer.warnings, ...retained])];
}

const SANDBOX_ROUTES =
  CORE_WORKSPACE_SANDBOX_QUERY_DEFINITIONS['core.workspace.sandboxRoutes.get'];

function withExpiresAtMs<
  Sandbox extends { readonly expiresAt: string | null },
>({ expiresAt, ...sandbox }: Sandbox) {
  return {
    ...sandbox,
    expiresAtMs: expiresAt === null ? null : Date.parse(expiresAt),
  };
}

export async function readSandboxRoutesOverWebCore(
  connection: WebCoreConnection,
  workspaceId: string,
) {
  const { worktrees, ...project } = SANDBOX_ROUTES.result.parse(
    await webCoreRequest(connection, 'core.workspace.sandboxRoutes.get', {
      workspaceId,
    }),
  );
  return {
    ...withExpiresAtMs(project),
    ...(worktrees === undefined
      ? {}
      : { worktrees: worktrees.map(withExpiresAtMs) }),
  };
}

export function servesCloudModels(connection: WebCoreConnection): boolean {
  return (
    (connection.schemaRevision?.('core.catalog.snapshot.get') ?? 1) >=
    CORE_CATALOG_SNAPSHOT_GET_SCHEMA_REVISION
  );
}

function servesProviderKeyModels(connection: WebCoreConnection): boolean {
  return (
    (connection.schemaRevision?.('core.catalog.snapshot.get') ?? 1) >=
    CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION
  );
}

export async function readModelCatalogOverWebCore(
  connection: WebCoreConnection,
  scope: { readonly workspaceId?: string; readonly organizationId?: string },
  { providerKeyModels = true }: { readonly providerKeyModels?: boolean } = {},
): Promise<unknown> {
  const { cloudModels } = CatalogSnapshotGetResultSchema.parse(
    await webCoreRequest(connection, 'core.catalog.snapshot.get', {
      scope: {
        ...(scope.workspaceId === undefined
          ? {}
          : { workspaceId: scope.workspaceId }),
        ...(scope.organizationId === undefined
          ? {}
          : { organizationId: scope.organizationId }),
      },
      kinds: ['model'],
      includeUnavailable: true,
      revision:
        providerKeyModels && servesProviderKeyModels(connection)
          ? CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION
          : CORE_CATALOG_SNAPSHOT_GET_SCHEMA_REVISION,
    }),
  );
  if (cloudModels === undefined)
    throw new Error('The web core answered no model catalog.');
  return cloudModels;
}
