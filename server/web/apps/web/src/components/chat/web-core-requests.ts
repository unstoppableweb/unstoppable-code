// ---------------------------------------------------------------------------
// Cloud actions over the web core connection (CAN-6093).
//
// With the web core client on, the chat client sends an action the web
// core serves with the same contract through the connection's invoker
// instead of its `/api/cloud` route. Offline, the call fails `unavailable`;
// there is no route fallback. A refusal becomes the `CloudRequestError` the
// route's answer would have been, so every existing copy mapping still reads
// it: the cloud's own code (`details.cloudCode`) when the web core carries
// one, the revision conflict as the route's `cloud-worktree-changed`.
// ---------------------------------------------------------------------------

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

/** A web core refusal as the `/api/cloud` route's error. */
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
  // A repository code reads as its route's does: its status, fixed copy,
  // allowlisted details and retryable flag (CAN-6110).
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
  // A refusal with no code the page reads shows REST's generic copy: the
  // route's flat `{ error: string }` body has no envelope, so REST never shows
  // its text (CAN-6924). Coded refusals keep their message.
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

/**
 * Calls `method` on the live connection; throws `CloudRequestError`.
 * `headers` go on this call's request alone (the wake proof).
 */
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

/** `params` with a new idempotency key, for a keyed instruction. */
export function keyedParams(
  params: Record<string, unknown>,
): Record<string, unknown> {
  return { ...params, _meta: { idempotencyKey: crypto.randomUUID() } };
}

// ---------------------------------------------------------------------------
// A cloud chat's Stop and model (CAN-6092), each answering what its route's
// answer gives the page.
// ---------------------------------------------------------------------------

/** A chat on the web core: its project and its task (the root chat). */
export interface WebCoreChatTarget {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

/** The chat's model as `PATCH /cloud/chats/<id>` answers it in `{ chat }`. */
export interface CloudChatModelAnswer {
  readonly modelDefinitionId: string | null;
  readonly thinkingLevel: string | null;
  readonly fastMode?: boolean;
}

/** The providers `chat.set_model` names; the cloud derives its own. */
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

/** Whether the connection clears a chat's model (`core.chat.update` revision 3). */
export function servesChatModelClear(connection: WebCoreConnection): boolean {
  return (
    (connection.schemaRevision?.('core.chat.update') ?? 1) >=
    CORE_CHAT_UPDATE_MODEL_CLEAR_REVISION
  );
}

/**
 * `PATCH /cloud/chats/<id>` with `{ modelDefinitionId }` through
 * `core.chat.update`, answering the model the chat now has, or null when the
 * answer carries none (as an unreadable `{ chat }`). A null model clears it,
 * at revision 3: check `servesChatModelClear` first.
 */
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

/**
 * `PUT /cloud/chats/<id>/capabilities` with `{ pluginSelections }` through
 * `core.chat.update`'s revision 2, answering the capability state the PUT
 * answers, or null when the answer carries none. Undefined, with nothing
 * sent, when the connection does not advertise revision 2 or the selection
 * is beyond update's JSON detail bound: the PUT takes it instead.
 */
export async function savePluginSelectionsOverWebCore(
  connection: WebCoreConnection,
  target: WebCoreChatTarget,
  pluginSelections: Record<string, unknown>,
  /** The stamp of the defaults the picker showed (CAN-9977). */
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

/** A create as `POST /cloud/workspaces/<id>/chats` takes it from the page. */
export interface CloudChatCreateBody {
  /** The chat's claim, kept across retries; absent mints one per attempt. */
  readonly externalId?: string;
  /** A repository row's CloudWorktree. */
  readonly worktreeId?: string;
  /** Set for a tab of that task. */
  readonly taskChatExternalId?: string;
  readonly sidebarItemGroupId?: string;
  readonly modelDefinitionId?: string;
  readonly modelSelectionMode?: 'AUTO';
  /** null is the explicit default. */
  readonly thinkingLevel?: string | null;
  readonly fastMode?: boolean;
  readonly pluginSelections?: unknown;
}

/**
 * `POST /cloud/workspaces/<id>/chats`, answering its `chat` and `itemGroups`
 * (CAN-6924): through `core.chat.create`'s revision 2 on an advertising
 * connection, else the route. The route's codes ride the refusal, so
 * provisioning, credits and model refusals read as they do on REST.
 */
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
  // The tab id is the claim, so a fresh command key per retry is safe.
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
  // Another chat holds the tab id: refused, as nothing was created.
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

/**
 * `GET /cloud/chats/<id>/interactions`: the chat's pending approvals through
 * `core.approval.request.list`'s revision 2, which carries the route's card
 * and what the caller may answer (3 adds when Core deferred each), and its
 * questions from a chat-scope
 * `core.chat.snapshot.get`. Undefined, with nothing sent, when the online
 * connection does not advertise revision 2: the route reads instead.
 * Offline it fails, as the other web core reads do, rather than showing the
 * route's cards as current.
 */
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
      // A chat waits on a few approvals at most; the route lists them all.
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
  // A read missing a part fails as the route's would, keeping what shows.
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
    // A secret request rides as one question holding its form (metadata).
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
    // The route drops a question it cannot present, as this does.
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

/**
 * `POST /cloud/chats/<id>/interactions/<interactionId>/secrets` through
 * `core.chat.secretRequest.submit`. Answers the route's status and, for a
 * refusal the person can act on, why; 0 when no answer came back. The values
 * are sent once and appear in no error.
 */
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

/**
 * `POST /cloud/chats/<id>/interactions/<interactionId>/respond`: a decision
 * through `core.approval.request.respond` under `idempotencyKey`, answers or
 * a dismissal through `core.chat.question.respond`. Answers the route's
 * status: 200, the refusal's (409 settled, 404 gone, another 4xx refused),
 * or 0 when no answer came back.
 */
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

/** `PATCH /cloud/chats/<id>` with `{ modelSelectionMode: 'AUTO' }`. */
export async function setChatAutoModelOverWebCore(
  connection: WebCoreConnection,
  target: WebCoreChatTarget,
): Promise<void> {
  await chatCommand(connection, 'core.chat.update', target, {
    type: 'chat.patch_tab_settings',
    patch: { modelSelectionMode: 'auto' },
  });
}

/** `PATCH /cloud/chats/<id>` with `{ title }`; null clears the custom title. */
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

/** Whether the connection closes one tab of a task (`core.chat.delete` revision 2). */
export function servesTabClose(connection: WebCoreConnection): boolean {
  return (
    (connection.schemaRevision?.('core.chat.delete') ?? 1) >=
    CORE_CHAT_DELETE_TAB_SCOPE_REVISION
  );
}

/**
 * `DELETE /cloud/chats/<id>?mode=` through `core.chat.delete`: the task
 * archived, or (`delete`) discarded to the Trash. `tab` is `?scope=tab`, the
 * tab alone, at revision 2: check `servesTabClose` first. A refusal rejects,
 * as the route's failure does.
 */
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

/** A fork as `POST /cloud/chats/<id>/fork` takes it: the session the client saw. */
export type CloudForkRequest =
  | {
      readonly mode: 'continue';
      readonly sourceAgentSessionId: string;
      readonly fastMode?: boolean;
    }
  | {
      readonly mode: 'branch';
      readonly sourceAgentSessionId: string;
      /** The fork's claim, kept across retries. */
      readonly externalId: string;
    };

/**
 * `POST /cloud/chats/<id>/fork`, answering its `chat` (CAN-6924): through
 * `core.chat.fork`'s revision 2 when the chat is on an advertising
 * connection, else the route. A fork the web core answered without its chat
 * is read once with `GET /cloud/chats/<id>`, never forked again. The route's
 * conflict codes read with the route's copy.
 */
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
  // A branch keys on its claim, so a retry after a lost answer replays.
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

/**
 * `POST /cloud/chats/<id>/turns/<turnId>/interrupt` through
 * `core.chat.turn.cancel`, answering the route's `outcome`. The web core
 * answers the chat's state, so a Stop that lost to a newer turn reads as
 * requested here; the page sees the newer turn on its stream.
 */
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

/**
 * `POST /cloud/chats/<id>/cancel` with `{ withdrawFirstMessage }` through
 * `core.chat.turn.cancel`'s `firstMessage`, answering the route's body. The
 * operation answers no worktree, so a withdrawal reads `worktreeId`'s after.
 */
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
  // The composer reads Send and Edit from the row: a failed read tries the
  // route before the row is left as it is.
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

/** The edit `PATCH /cloud/worktrees/<id>` takes. */
export interface CloudWorktreeEdit {
  readonly label?: string | null;
  readonly hidden?: boolean;
  readonly baseBranch?: string;
  /** The repository whose base changes; absent for the root. */
  readonly repoId?: string;
}

/**
 * The route's worktree edit through `core.worktree.update`, answering the
 * route's `{ worktree }`. Checked against the revision read just before, so
 * a concurrent edit is overwritten as the route's unchecked write would be.
 */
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

/**
 * A live worktree's archive through `core.worktree.archive`, answering as
 * the route's `DELETE ?mode=archive` does: the worktree, still `pending`
 * while its job runs. A checkpoint block is answered with the blocked
 * worktree, as the route answers it, so the page offers the same choice.
 */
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
    // Only a block is answered with the worktree; a stale revision stays the
    // conflict, even if another tab's archive reads back blocked meanwhile.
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

/** When a waiting setup call first shows its run, as the route answered at once. */
export const SETUP_EARLY_READ_MS = 1_500;

/**
 * A setup Run or Stop, which the web core answers once the run ends or after
 * 20 s (`deadline_exceeded`: still running, the follow reads it on). A later
 * run replacing the call's (`run_replaced`, as a Run right after a Stop) is
 * not a failure either: the route had already answered. One
 * worktree read `SETUP_EARLY_READ_MS` in, unless it answered first or
 * `signal` aborted, shows the run meanwhile; the answer is the route's body,
 * the worktree read after the call.
 */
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

/**
 * The route's setup Run (`POST .../setup`) through `worker.script.execute`,
 * under a new UUID run id, which the web core requires (Core's run key).
 */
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

/** The route's setup Stop (`POST .../setup/cancel`): the script's current run. */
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

// ---------------------------------------------------------------------------
// A worktree's recovery, retries and archive lifecycle (CAN-6110): each call
// takes the page's connection (null with the flag off) and answers what its
// route answers, `{ body, retryAfterSeconds }`, the operation's
// `retryAfterMs` read as the route's 202 `Retry-After`. Without a connection
// it is the route request it always was.
// ---------------------------------------------------------------------------

/** A route's JSON answer with its `Retry-After`, as `requestJson` reads it. */
export type CloudRouteAnswer = Awaited<ReturnType<typeof requestJson>>;

/** The same-origin wake proof, on a waking call's own request only. */
const WAKE_PROOF = {
  [CLOUD_SESSION_WAKE_HEADER]: CLOUD_SESSION_WAKE_HEADER_VALUE,
};

/** An operation's result as its route's body and `Retry-After`. */
function routeAnswer(value: unknown): CloudRouteAnswer {
  if (!isRecord(value)) return { body: value, retryAfterSeconds: null };
  const { retryAfterMs, ...body } = value;
  return {
    body,
    retryAfterSeconds:
      typeof retryAfterMs === 'number' ? Math.ceil(retryAfterMs / 1000) : null,
  };
}

/**
 * `POST /cloud/worktrees/<id>/recover`, or `core.worktree.recover`. A waking
 * verify carries the wake proof on its own request, either way.
 */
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

/**
 * How long one `core.worktree.retry` may take: past the server's own
 * provisioning budget, so only a request that will never answer hits it.
 */
export const WORKTREE_RETRY_ATTEMPT_MS = 60_000;

/**
 * `POST /cloud/worktrees/<id>/retry`, or `core.worktree.retry` under
 * `idempotencyKey`: a pending answer is asked again with the same key. Over
 * the web core it settles when `signal` aborts, as the route's fetch does,
 * or at `WORKTREE_RETRY_ATTEMPT_MS`, so the caller can ask again (CAN-6110).
 */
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

/** `core.workspace.repository.retry` under a new key: each Retry is its own. */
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

/** The lifecycle route's archive bodies, which `core.worktree.archive` takes. */
export type CloudWorktreeArchiveLifecycleBody = Exclude<
  CloudWorktreeLifecycleBody,
  { readonly state: 'active' | 'deleted' | 'purged' }
>;

/**
 * `POST /cloud/worktrees/<id>/lifecycle` with an archive choice, continue or
 * archive, or `core.worktree.archive` with the same params at the worktree's
 * aggregate revision, answering the worktree read after and `pending`. A
 * wake carries the wake proof, as `requestWorktreeRecover` says.
 */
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
      // A choice is fenced by its archive attempt; a continue by the
      // follow's own latest read.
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

/** Rejects on abort even if the invoker hasn't settled yet. */
function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
}

/** A listed worktree's catalog fields, which the route names apart. */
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

/**
 * `GET /cloud/worktrees/<id>`'s JSON, `{ worktree, creation }`, or
 * `core.worktree.get` mapped back to it: the web core lists the route's
 * worktree under the catalog's names and ISO times, and answers its
 * `creation` as the route does.
 */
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

/** The worktree a change left, read over `core.worktree.get` too. */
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

/**
 * The aggregate revision to fence `known`'s archive or delete by: the
 * current one, while the lifecycle revision `known` was read at holds. The
 * routes fence by that alone, and setup or a first message moves only the
 * aggregate one (CAN-6110). A moved lifecycle is the stale revision.
 */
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

/**
 * An archived worktree's delete: the lifecycle route's `deleted` at its
 * lifecycle revision, or `core.worktree.delete` at its aggregate one,
 * answering the worktree read after.
 */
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

// ---------------------------------------------------------------------------
// A cloud project's settings Save (CAN-6093): the REST PATCH's fields, split
// across the operations that serve them. Retention is the Save's last call,
// over the web core at `core.workspace.cowork.update` revision 2, otherwise
// the PATCH.

/** The settings dialog's Save as the REST PATCH reads it, retention aside. */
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

/**
 * A web core Save that stopped at a refusal. `landedEdit` is the part of the
 * edit an earlier call saved, so the stored settings are now partly the
 * edit, and `warnings` what those calls answered; `details` is the server's
 * text, as the PATCH's `{ error }`.
 */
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

/**
 * Whether `edit` goes over the web core: the connection advertises the
 * instructions save's warnings (revision 2), and every field has an
 * operation. Otherwise the whole Save is the REST PATCH, never a mix.
 */
export function savesWorkspaceSettingsOverWebCore(
  connection: WebCoreConnection | null,
  edit: WorkspaceSettingsEdit,
): connection is WebCoreConnection {
  return (
    connection !== null &&
    (connection.schemaRevision?.('core.workspace.instructions.update') ?? 1) >=
      CORE_WORKSPACE_INSTRUCTIONS_UPDATE_SCHEMA_REVISION &&
    // `core.workspace.update` stores a color but never clears one.
    edit.color !== null
  );
}

/**
 * `edit` through the web core, one operation at a time and each only when
 * its fields changed: the Cowork fields first, as a refused model is the
 * likeliest refusal, then the default plugins, the project fields and the
 * instructions. Answers every call's warnings, each once; throws
 * {@link WorkspaceSettingsSaveError} at the first refusal, sending nothing
 * after it.
 */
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
  // Each step's method, params and the part of the edit it saves.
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
          // REST clears a blank description; the operation takes no null.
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
  // Inherent: a repeat converges, so it takes no key.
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
  // Each call retries the same pending host-port sync; REST shows it once.
  return { warnings: [...new Set(warnings)] };
}

/** Whether `connection` saves the cloud Trash retention (revision 2). */
export function savesRetentionOverWebCore(
  connection: WebCoreConnection,
): boolean {
  return (
    (connection.schemaRevision?.('core.workspace.cowork.update') ?? 1) >=
    CORE_WORKSPACE_COWORK_UPDATE_SCHEMA_REVISION
  );
}

/**
 * A project's Trash retention over `core.workspace.cowork.update` revision 2,
 * answered as the REST PATCH answers it: `workspace`, the stored settings
 * (its `cloudSettings`), and any `warnings`. A refusal is the
 * `CloudRequestError` the PATCH's answer would be.
 */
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

/** The settings dialog's effects around a web core Save. */
export interface WorkspaceSettingsSaveHost {
  /** Moves the diff baseline to what a web core call stored. */
  stored(edit: WorkspaceSettingsEdit): void;
  /** A host-port sync is pending: the next Save retries it. */
  warned(): void;
  /** Reports the project saved, wholly or partly. */
  saved(): void;
  /** Re-reads the baseline from the server; never throws. */
  reread(): Promise<void>;
  /** The REST PATCH: moves the baseline to what it stored, answers its warnings. */
  patch(retention: {
    readonly deletionRetentionDays: number;
  }): Promise<readonly string[]>;
}

/**
 * The dialog's Save with the flag on: `edit` over the web core, then
 * retention alone on the REST PATCH, last. Answers the warnings to show,
 * each once. At a refusal after anything landed, the landed part is the
 * baseline, a pending sync stays pending, the project is reported saved and
 * the baseline is re-read, so a second Save sends only what did not land.
 */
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

// ---------------------------------------------------------------------------
// The Host tab's sandbox routes (CAN-6093).
// ---------------------------------------------------------------------------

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

/**
 * A project's sandbox routes over `core.workspace.sandboxRoutes.get`, as
 * `GET /api/cloud/workspaces/<id>/sandbox-routes` sends them in
 * `sandboxRoutes`: each ISO `expiresAt` back as epoch `expiresAtMs`.
 */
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

// ---------------------------------------------------------------------------
// The hosted model catalog (CAN-6093).
// ---------------------------------------------------------------------------

/** Whether `connection` serves the model catalog at revision 2. */
export function servesCloudModels(connection: WebCoreConnection): boolean {
  return (
    (connection.schemaRevision?.('core.catalog.snapshot.get') ?? 1) >=
    CORE_CATALOG_SNAPSHOT_GET_SCHEMA_REVISION
  );
}

/** Whether `connection` serves own-key `byok/` model rows (revision 6). */
function servesProviderKeyModels(connection: WebCoreConnection): boolean {
  return (
    (connection.schemaRevision?.('core.catalog.snapshot.get') ?? 1) >=
    CORE_CATALOG_SNAPSHOT_GET_PROVIDER_KEY_REVISION
  );
}

/**
 * An owner scope's model catalog over `core.catalog.snapshot.get` revision 2
 * (or 6, with own-key rows, where served):
 * its `cloudModels`, exactly the body `GET /api/cloud/models` sends. A
 * refusal is the `CloudRequestError` the route's answer would be.
 */
export async function readModelCatalogOverWebCore(
  connection: WebCoreConnection,
  scope: { readonly workspaceId?: string; readonly organizationId?: string },
  /**
   * The composer's picker shows own-key rows; a list that only names a stored
   * default (project settings) leaves them out, as its route read does.
   */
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
      // Revision 6 adds the caller's own-key `byok/` rows, which this bundle
      // shows; a connection that predates it answers revision 2.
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
