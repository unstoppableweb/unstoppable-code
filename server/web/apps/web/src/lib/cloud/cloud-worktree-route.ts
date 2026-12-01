// ---------------------------------------------------------------------------
// Cloud worktree routes: what their handlers share (REG-3022 A8).
// Server-only (route handlers). No Prisma or storage import: the handlers stay
// thin and the work is the worktree service's.
//
// - Responses are `Cache-Control: no-store`. A create or retry answers the
//   service's discriminated result: `pending: false` is the worktree and its
//   first chat (201 for a create, 200 for a retry), `pending: true` is a 202
//   with `Retry-After` and no chat. A lifecycle or recover action (C6)
//   answers `{ worktree, pending }`: 202 with `Retry-After` while a job still
//   works, 200 otherwise (`cloud-worktree-lifecycle-actions.ts` decides).
//   Waking actions need the same-origin wake proof header first.
// - A typed refusal is the nested cloud envelope
//   `{ error: { code, message, details?, retryable? } }`, serialized by the
//   one serializer the `cloudRoute` family wrapper uses
//   (`cloud-worktree-responses.ts`); the other outcomes a worktree route can
//   meet (a GitHub refusal for an explicit base, the first chat's policy,
//   billing and capacity gates, a missing worktree) are mapped here or by the
//   chat-create mapping the chats POST shares. A missing, foreign or purged
//   worktree or project answers the same 404 as a malformed id. Anything
//   unclassified is rethrown for the family wrapper (Core errors, database
//   availability, the generic 500).
// - The create body is the worktree request plus the first chat's defaults:
//   the route splits it, and validates the defaults the way the chats POST
//   validates the same fields. The service re-validates strictly and persists
//   them with the create, so a replay cannot change them.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

/** A JSON answer that is never cached: worktree state changes under polling. */
export function cloudWorktreeJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * The service's create/retry result: `pending: false` answers
 * `completeStatus` with the worktree and its chat; `pending: true` answers 202
 * with `Retry-After` and a null chat.
 */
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

/**
 * A lifecycle or recover action's answer (C6): 202 with `Retry-After` while
 * a job still works on the worktree (the client polls), 200 once it is
 * terminal or waits for the user's choice. The body is `{ worktree, pending }`
 * (`worktree` null once purged), plus a verification's outcome.
 */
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

/**
 * An Add repository combine's answer (Task 5): `{ operation, worktree }`,
 * 202 with `Retry-After` while it is pending, committed (the destination is
 * authoritative, Core's finalize still pending) or cancelling; 200 once it
 * completed, was cancelled or waits for the user.
 */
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

/**
 * Whether a waking request carries the same-origin wake proof, the header
 * the browser client sets on every waking call (the file, attachment and
 * terminal routes check the same one). A cross-site form cannot set it.
 */
export function hasCloudSessionWakeProof(request: Request): boolean {
  return (
    request.headers.get(CLOUD_SESSION_WAKE_HEADER) ===
    CLOUD_SESSION_WAKE_HEADER_VALUE
  );
}

/** The 403 the waking routes answer when the wake proof is missing. */
export function cloudWorktreeWakeProofRefusal(): Response {
  return jsonError(403, 'wake requires same-origin request proof');
}

/** The 404 for a malformed id, and for a missing or foreign worktree or project. */
export function cloudWorktreeNotFoundResponse(): Response {
  return jsonError(404, 'not found');
}

/** The typed 400 for a request the route or the service cannot accept. */
export function cloudWorktreeRequestInvalidResponse(): Response {
  return cloudWorktreeErrorResponse(
    new CloudWorktreeError('cloud-worktree-request-invalid'),
  );
}

/** The response for anything a worktree route's work threw; rethrows the rest. */
export function cloudWorktreeRouteErrorResponse(error: unknown): Response {
  unstable_rethrow(error);
  if (error instanceof CloudWorktreeError) {
    return cloudWorktreeErrorResponse(error);
  }
  // A GitHub refusal reading an explicit base branch.
  if (isGitHubCloudConnectionError(error)) {
    return cloudRepositoryErrorResponse(error);
  }
  if (error instanceof CloudAccountProvisioningError) {
    // Another request is still provisioning this user's Core tenancy:
    // retryable and imminent, as on the Cowork create path.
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

// ---------------------------------------------------------------------------
// Request bodies
// ---------------------------------------------------------------------------

export type CloudWorktreeBodyRead =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly response: Response };

/**
 * The JSON object body of a worktree request. Malformed JSON, a non-object
 * body and an unreadable stream answer the typed request-invalid envelope; an
 * absent body is an empty object, which each parser then refuses.
 */
export async function readCloudWorktreeBody(
  request: Request,
): Promise<CloudWorktreeBodyRead> {
  const parsed = await readJsonObjectBody(request);
  return parsed.ok
    ? parsed
    : { ok: false, response: cloudWorktreeRequestInvalidResponse() };
}

/** A canonical non-negative decimal, as a query string carries a revision. */
const DECIMAL_REVISION = /^(0|[1-9][0-9]*)$/;

/**
 * `DELETE ?mode=archive|delete&expectedRevision=` as the lifecycle action it
 * stands for (C6): the mode as every removal route reads it
 * (`parseRemovalMode`, archive by default), and the revision required,
 * exactly once, as a canonical safe integer.
 */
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
      /** New Task's first message, held until the first chat exists. */
      readonly firstMessage?: CloudWorktreeFirstMessageInput;
    }
  | { readonly ok: false; readonly error: CloudWorktreeError };

function invalid(): CloudWorktreeCreateBodyParse {
  return {
    ok: false,
    error: new CloudWorktreeError('cloud-worktree-request-invalid'),
  };
}

/** The sidebar group length the chats POST accepts. */
const MAX_SIDEBAR_ITEM_GROUP_ID_LENGTH = 80;

/**
 * Whether an optional body field is absent or satisfies `guard`; narrows the
 * field to what the guard accepts, or undefined.
 */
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

/** A level, or null to reset to the model's default (the chats POST's contract). */
function isThinkingUpdate(value: unknown): value is CoreThinkingUpdate {
  return value === null || isCoreThinkingLevel(value);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

/** Auto routing is requested as the upper-case `AUTO`, as the chats POST reads it. */
function isAutoSelection(value: unknown): value is 'AUTO' {
  return value === 'AUTO';
}

function isSidebarGroupTarget(value: unknown): value is string {
  return (
    isSidebarItemGroupId(value) &&
    value.length <= MAX_SIDEBAR_ITEM_GROUP_ID_LENGTH
  );
}

/** The first chat's fields as a create body carries them. */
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

/** The first chat's validated fields, before they become the service input. */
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

/** Only the fields the caller sent; Auto is the service's lower-case mode. */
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

/**
 * The first chat's defaults, validated as the chats POST validates the same
 * fields: the chat claim (`chatId`, a UUID), a model or Auto (never both),
 * the thinking level, Fast mode, the title, the sidebar group and the plugin
 * selections. Null when any of them is not acceptable.
 */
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
  // Auto picks the model itself.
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

/**
 * Splits a create body into the worktree request, the first chat's defaults
 * and New Task's optional first message (REG-3094: `{ text, clientRequestId,
 * fileReferences? }`, validated as the messages POST validates a send, with
 * no attachments). Everything that is not a first-chat field must be the worktree
 * request's own key: its parser is strict, so an unknown key (a tab parent,
 * an opening prompt, another worktree) is refused rather than dropped.
 * `catalogBrand` is the request's brand (`requestCatalogBrand`), which a first
 * chat that builds a capability bundle needs; none means the host names none.
 */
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
