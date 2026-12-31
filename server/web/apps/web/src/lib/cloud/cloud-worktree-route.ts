import { unstable_rethrow } from 'next/navigation';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { isSidebarItemGroupId } from '@canopy/protocol/sidebar';
import { parsePluginSelectionsInput } from '@/lib/capabilities/cloud-chat-capabilities';
import { isGitHubCloudConnectionError } from '@/lib/github/cloud-connection-errors';
import { jsonError } from '@/lib/session-user';
import { isUuid } from '@/lib/uuid';
import { cloudChatCreateErrorResponse } from './cloud-chat-create-error-response';
import { parseRemovalMode } from './cloud-trash-gate';
import { cloudRepositoryErrorResponse } from './cloud-repository-responses';
import {
  CloudAccountProvisioningError,
  MAX_CHAT_TITLE_LENGTH,
} from './cloud-service';
import {
  parseCloudWorktreeCreateRequest,
  type CloudWorktreeCreateRequest,
  type CloudWorktreeCreateResult,
} from './cloud-worktree-contracts';
import {
  CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS,
  CloudWorktreeError,
} from './cloud-worktree-errors';
import type { CloudWorktreeCombineAnswer } from './cloud-worktree-combine';
import { isCloudWorktreeCombinePending } from './cloud-worktree-combine-contracts';
import type { CloudWorktreeActionAnswer } from './cloud-worktree-lifecycle-actions';
import type {
  CloudWorktreeActionParse,
  CloudWorktreeLifecycleAction,
} from './cloud-worktree-lifecycle-contracts';
import { cloudWorktreeErrorResponse } from './cloud-worktree-responses';
import {
  parseCloudWorktreeFirstMessageInput,
  type CloudWorktreeFirstMessageInput,
} from './cloud-worktree-first-message';
import type { CloudWorktreeFirstChatInput } from './cloud-worktrees';
import { readJsonObjectBody } from './request-body';
import { isCoreThinkingLevel, type CoreThinkingUpdate } from './thinking';

export function cloudWorktreeJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

export function cloudWorktreeResultResponse(
  result: CloudWorktreeCreateResult,
  completeStatus: 200 | 201,
): Response {
  return Response.json(result, {
    status: result.pending ? 202 : completeStatus,
    headers: {
      'Cache-Control': 'no-store',
      ...(result.pending
        ? {
            'Retry-After': String(CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS),
          }
        : {}),
    },
  });
}

export function cloudWorktreeActionResponse(
  answer: CloudWorktreeActionAnswer,
): Response {
  return Response.json(
    {
      worktree: answer.worktree,
      pending: answer.pending,
      ...(answer.verification === undefined
        ? {}
        : { verification: answer.verification }),
    },
    {
      status: answer.pending ? 202 : 200,
      headers: {
        'Cache-Control': 'no-store',
        ...(answer.pending
          ? {
              'Retry-After': String(CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS),
            }
          : {}),
      },
    },
  );
}

export function cloudWorktreeCombineResponse(
  answer: CloudWorktreeCombineAnswer,
): Response {
  const pending = isCloudWorktreeCombinePending(answer.operation.status);
  return Response.json(
    { operation: answer.operation, worktree: answer.worktree },
    {
      status: pending ? 202 : 200,
      headers: {
        'Cache-Control': 'no-store',
        ...(pending
          ? {
              'Retry-After': String(CLOUD_WORKTREE_PENDING_RETRY_AFTER_SECONDS),
            }
          : {}),
      },
    },
  );
}

export function hasCloudSessionWakeProof(request: Request): boolean {
  return (
    request.headers.get(CLOUD_SESSION_WAKE_HEADER) ===
    CLOUD_SESSION_WAKE_HEADER_VALUE
  );
}

export function cloudWorktreeWakeProofRefusal(): Response {
  return jsonError(403, 'wake requires same-origin request proof');
}

export function cloudWorktreeNotFoundResponse(): Response {
  return jsonError(404, 'not found');
}

export function cloudWorktreeRequestInvalidResponse(): Response {
  return cloudWorktreeErrorResponse(
    new CloudWorktreeError('cloud-worktree-request-invalid'),
  );
}

export function cloudWorktreeRouteErrorResponse(error: unknown): Response {
  unstable_rethrow(error);
  if (error instanceof CloudWorktreeError) {
    return cloudWorktreeErrorResponse(error);
  }
  if (isGitHubCloudConnectionError(error)) {
    return cloudRepositoryErrorResponse(error);
  }
  if (error instanceof CloudAccountProvisioningError) {
    return Response.json(
      { error: { code: error.code, message: error.message } },
      {
        status: 503,
        headers: { 'Retry-After': String(error.retryAfterSeconds) },
      },
    );
  }
  const chatResponse = cloudChatCreateErrorResponse(error);
  if (chatResponse !== null) return chatResponse;
  throw error;
}

export type CloudWorktreeBodyRead =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly response: Response };

export async function readCloudWorktreeBody(
  request: Request,
): Promise<CloudWorktreeBodyRead> {
  const parsed = await readJsonObjectBody(request);
  return parsed.ok
    ? parsed
    : { ok: false, response: cloudWorktreeRequestInvalidResponse() };
}

const DECIMAL_REVISION = /^(0|[1-9][0-9]*)$/;

export function parseCloudWorktreeRemovalQuery(
  params: URLSearchParams,
): CloudWorktreeActionParse<CloudWorktreeLifecycleAction> {
  const mode = parseRemovalMode(params.get('mode'));
  const revisions: readonly string[] = params.getAll('expectedRevision');
  const raw = revisions.length === 1 ? revisions[0] : undefined;
  const expectedRevision =
    raw !== undefined && DECIMAL_REVISION.test(raw) ? Number(raw) : null;
  if (
    mode === null ||
    expectedRevision === null ||
    !Number.isSafeInteger(expectedRevision)
  ) {
    return { ok: false, code: 'cloud-worktree-request-invalid' };
  }
  return {
    ok: true,
    value: {
      kind: 'transition',
      state: mode === 'delete' ? 'deleted' : 'archived',
      expectedRevision,
      wake: false,
      cancelProvisioning: false,
    },
  };
}

export type CloudWorktreeCreateBodyParse =
  | {
      readonly ok: true;
      readonly request: CloudWorktreeCreateRequest;
      readonly chatDefaults: CloudWorktreeFirstChatInput;
      readonly firstMessage?: CloudWorktreeFirstMessageInput;
    }
  | { readonly ok: false; readonly error: CloudWorktreeError };

function invalid(): CloudWorktreeCreateBodyParse {
  return {
    ok: false,
    error: new CloudWorktreeError('cloud-worktree-request-invalid'),
  };
}

const MAX_SIDEBAR_ITEM_GROUP_ID_LENGTH = 80;

function absentOr<T>(
  value: unknown,
  guard: (candidate: unknown) => candidate is T,
): value is T | undefined {
  return value === undefined || guard(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isChatTitle(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_CHAT_TITLE_LENGTH;
}

function isThinkingUpdate(value: unknown): value is CoreThinkingUpdate {
  return value === null || isCoreThinkingLevel(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isAutoSelection(value: unknown): value is 'AUTO' {
  return value === 'AUTO';
}

function isSidebarGroupTarget(value: unknown): value is string {
  return (
    isSidebarItemGroupId(value) &&
    value.length <= MAX_SIDEBAR_ITEM_GROUP_ID_LENGTH
  );
}

interface FirstChatFields {
  readonly chatId: unknown;
  readonly modelDefinitionId: unknown;
  readonly modelSelectionMode: unknown;
  readonly thinkingLevel: unknown;
  readonly fastMode: unknown;
  readonly title: unknown;
  readonly sidebarItemGroupId: unknown;
  readonly pluginSelections: unknown;
}

interface FirstChatParts {
  readonly chatId: string;
  readonly title: string | undefined;
  readonly modelDefinitionId: string | undefined;
  readonly auto: boolean;
  readonly thinkingLevel: CoreThinkingUpdate | undefined;
  readonly fastMode: boolean | undefined;
  readonly sidebarItemGroupId: string | undefined;
  readonly pluginSelections: RemoteControlChatTabPluginSelections | undefined;
  readonly catalogBrand: string | null;
}

function firstChatInput(parts: FirstChatParts): CloudWorktreeFirstChatInput {
  return {
    externalId: parts.chatId,
    ...(parts.title === undefined ? {} : { title: parts.title }),
    ...(parts.modelDefinitionId === undefined
      ? {}
      : { modelDefinitionId: parts.modelDefinitionId }),
    ...(parts.auto ? { modelSelectionMode: 'auto' as const } : {}),
    ...(parts.thinkingLevel === undefined
      ? {}
      : { thinkingLevel: parts.thinkingLevel }),
    ...(parts.fastMode === undefined ? {} : { fastMode: parts.fastMode }),
    ...(parts.sidebarItemGroupId === undefined
      ? {}
      : { sidebarItemGroupId: parts.sidebarItemGroupId }),
    ...(parts.pluginSelections === undefined
      ? {}
      : { pluginSelections: parts.pluginSelections }),
    ...(parts.catalogBrand === null
      ? {}
      : { catalogBrand: parts.catalogBrand }),
  };
}

function parseFirstChatFields(
  fields: FirstChatFields,
  catalogBrand: string | null,
): CloudWorktreeFirstChatInput | null {
  const {
    chatId,
    modelDefinitionId,
    modelSelectionMode,
    thinkingLevel,
    fastMode,
    title,
    sidebarItemGroupId,
    pluginSelections,
  } = fields;
  if (typeof chatId !== 'string' || !isUuid(chatId)) return null;
  if (
    !absentOr(modelDefinitionId, isNonEmptyString) ||
    !absentOr(modelSelectionMode, isAutoSelection) ||
    !absentOr(thinkingLevel, isThinkingUpdate) ||
    !absentOr(fastMode, isBoolean) ||
    !absentOr(title, isChatTitle) ||
    !absentOr(sidebarItemGroupId, isSidebarGroupTarget)
  ) {
    return null;
  }
  if (modelSelectionMode !== undefined && modelDefinitionId !== undefined) {
    return null;
  }
  const selections =
    pluginSelections === undefined
      ? undefined
      : parsePluginSelectionsInput(pluginSelections);
  if (selections?.ok === false) return null;

  return firstChatInput({
    chatId,
    title,
    modelDefinitionId,
    auto: modelSelectionMode !== undefined,
    thinkingLevel,
    fastMode,
    sidebarItemGroupId,
    pluginSelections: selections?.selections,
    catalogBrand,
  });
}

export function parseCloudWorktreeCreateBody(
  body: Readonly<Record<string, unknown>>,
  catalogBrand: string | null,
): CloudWorktreeCreateBodyParse {
  const {
    chatId,
    modelDefinitionId,
    modelSelectionMode,
    thinkingLevel,
    fastMode,
    title,
    sidebarItemGroupId,
    pluginSelections,
    firstMessage: firstMessageField,
    ...createFields
  } = body;

  const request = parseCloudWorktreeCreateRequest(createFields);
  if (!request.ok) {
    return { ok: false, error: new CloudWorktreeError(request.code) };
  }
  const chatDefaults = parseFirstChatFields(
    {
      chatId,
      modelDefinitionId,
      modelSelectionMode,
      thinkingLevel,
      fastMode,
      title,
      sidebarItemGroupId,
      pluginSelections,
    },
    catalogBrand,
  );
  const firstMessage =
    firstMessageField === undefined
      ? undefined
      : parseCloudWorktreeFirstMessageInput(firstMessageField);
  if (chatDefaults === null || firstMessage === null) return invalid();
  return {
    ok: true,
    request: request.value,
    chatDefaults,
    ...(firstMessage === undefined ? {} : { firstMessage }),
  };
}
