import { randomUUID } from 'node:crypto';
import type { CloudSessionCodedError } from '@canopy/protocol/cloud-session';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import {
  CloudLifecycleConflictError,
  CloudNotFoundError,
} from '@/lib/cloud/cloud-errors';
import {
  assertCloudExecutionBinding,
  assertCloudExecutionTarget,
  cloudExecutionTargetRefusal,
  staleChatBindingError,
} from '@/lib/cloud/cloud-execution-guard';
import type { CloudWorkspaceExecutionKind } from '@/lib/cloud/cloud-repository-contracts';
import type { OwnedChat } from '@/lib/cloud/cloud-service';
import { assertCloudWorkOwner } from '@/lib/cloud/cloud-work-owner';
import { ensureCurrentWorktreeChatSession } from '@/lib/cloud/cloud-worktree-chat-continuation';
import { CloudWorktreeError } from '@/lib/cloud/cloud-worktree-errors';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';

export type SessionSandboxIntent = 'read' | 'mutate' | 'wake';

export type SessionSandboxBinding = NonNullable<OwnedChat['sandboxBinding']>;

export interface OwnedFileSession {
  readonly accountId: string;
  readonly coreAgentSessionId: string;
  readonly ownerOrganization: {
    readonly id: number;
    readonly externalId: string;
  } | null;
  readonly sandboxKey: 'cloud' | 'harness';
  readonly worktreeExternalId: string | null;
  readonly sandboxBinding: SessionSandboxBinding;
  readonly lifecycleRevision: number | null;
}

export type SessionSandboxChat = Pick<
  OwnedChat,
  | 'accountId'
  | 'coreAgentSessionId'
  | 'workspaceOwnerOrganization'
  | 'workspaceCoreSandboxId'
  | 'workspaceExecutionKind'
  | 'worktree'
  | 'boundCoreSandboxId'
  | 'sandboxBinding'
>;

export interface CloudSessionFailure {
  readonly ok: false;
  readonly status: number;
  readonly body: CloudSessionCodedError | { readonly error: string };
}

export type CloudSessionResult<T> =
  | { readonly ok: true; readonly value: T }
  | CloudSessionFailure;

export type OwnedResult =
  | { readonly ok: true; readonly session: OwnedFileSession }
  | { readonly ok: false; readonly response: Response };

export const CLOUD_SESSION_SANDBOX_DEFAULT_KEY = 'harness';

export type SessionFileKeyResult =
  | { readonly ok: true; readonly key: string }
  | { readonly ok: false; readonly status: 400; readonly error: 'invalid key' };

const INVALID_KEY: SessionFileKeyResult = {
  ok: false,
  status: 400,
  error: 'invalid key',
};

export function sessionFileKey(
  explicit: string | null | undefined,
  binding: OwnedChat['sandboxBinding'],
): SessionFileKeyResult {
  if (binding === null || binding === undefined) return INVALID_KEY;
  if (binding.key === 'cloud') {
    return explicit === undefined ||
      explicit === null ||
      explicit === binding.key
      ? { ok: true, key: binding.key }
      : INVALID_KEY;
  }
  return { ok: true, key: explicit ?? CLOUD_SESSION_SANDBOX_DEFAULT_KEY };
}

export function explicitKeyFitsChat(
  explicit: string | null | undefined,
  chat: Pick<OwnedChat, 'worktree' | 'workspaceExecutionKind'>,
): boolean {
  if (explicit === undefined || explicit === null) return true;
  const repositoryChat =
    (chat.worktree ?? null) !== null ||
    chat.workspaceExecutionKind === 'REPOSITORY';
  return !repositoryChat || explicit === 'cloud';
}

class ExplicitKeyRefusedError extends Error {
  constructor() {
    super('invalid key');
    this.name = 'ExplicitKeyRefusedError';
  }
}

export function failure(status: number, error: string): CloudSessionFailure {
  return { ok: false, status, body: { error } };
}

export function failureResponse(error: CloudSessionFailure): Response {
  return Response.json(error.body, { status: error.status });
}

export async function wakeSpendabilityFailure(
  userId: number,
  session?: Pick<OwnedFileSession, 'ownerOrganization'>,
  options?: {
    readonly cloudRun?: boolean;
  },
): Promise<CloudSessionFailure | null> {
  const { assertCloudFunding } =
    await import('@/lib/cloud/cloud-funding-policy');
  try {
    const ownerOrganization = session?.ownerOrganization ?? null;
    await assertCloudWorkOwner(userId, ownerOrganization);
    await assertCloudFunding({
      userId,
      ownerOrganization,
      need: { kind: 'compute' },
      ...(options?.cloudRun === true ? { cloudRun: true } : {}),
    });
    return null;
  } catch (error) {
    const refusal = await spendabilityRefusal(error);
    if (refusal === null) throw error;
    return refusal;
  }
}

async function spendabilityRefusal(
  error: unknown,
): Promise<CloudSessionFailure | null> {
  if (error instanceof WorkOwnerRefusedError) {
    return {
      ok: false,
      status: error.status,
      body: { error: { code: error.code, message: error.message } },
    };
  }
  const { CloudBillingError, cloudBillingErrorBody } =
    await import('@/lib/cloud/cloud-billing');
  if (!(error instanceof CloudBillingError)) return null;
  return {
    ok: false,
    status: 402,
    body: { error: cloudBillingErrorBody(error) },
  };
}

function worktreeSandboxBinding(
  chat: SessionSandboxChat,
  worktree: NonNullable<SessionSandboxChat['worktree']>,
  projected: SessionSandboxChat['sandboxBinding'],
  intent: SessionSandboxIntent,
): Extract<SessionSandboxBinding, { readonly key: 'cloud' }> {
  if (projected === undefined) {
    throw new CloudWorktreeError('cloud-worktree-binding-missing');
  }
  if (projected !== null) {
    if (projected.key !== 'cloud') {
      throw new CloudWorktreeError('cloud-worktree-binding-invalid');
    }
    if (projected.worktreeExternalId !== worktree.externalId) {
      throw new CloudWorktreeError('cloud-worktree-binding-invalid');
    }
    if (projected.coreSandboxId !== worktree.coreSandboxId) {
      throw staleChatBindingError();
    }
    return projected;
  }
  const current = worktree.coreSandboxId;
  if (current === null) {
    throw new CloudWorktreeError(
      cloudExecutionTargetRefusal({
        workspace: { executionKind: 'REPOSITORY' },
        worktree,
      }) ?? 'cloud-worktree-binding-missing',
    );
  }
  if (intent === 'read' && current === chat.boundCoreSandboxId) {
    return {
      key: 'cloud',
      coreSandboxId: current,
      worktreeExternalId: worktree.externalId,
    };
  }
  throw staleChatBindingError();
}

export function ownedFileSession(
  chat: SessionSandboxChat,
  intent: SessionSandboxIntent,
): OwnedFileSession {
  const worktree = chat.worktree ?? null;
  const projected = chat.sandboxBinding;
  const executionKind: CloudWorkspaceExecutionKind =
    chat.workspaceExecutionKind ??
    (worktree !== null || projected?.key === 'cloud' ? 'REPOSITORY' : 'COWORK');
  const target = { workspace: { executionKind }, worktree };
  assertCloudExecutionBinding(target);
  if (intent !== 'read') assertCloudExecutionTarget(target);
  const identity = {
    accountId: chat.accountId,
    coreAgentSessionId: chat.coreAgentSessionId,
    ownerOrganization: chat.workspaceOwnerOrganization ?? null,
  };
  if (worktree === null) {
    if (projected?.key === 'cloud') {
      throw new CloudWorktreeError('cloud-worktree-binding-invalid');
    }
    return {
      ...identity,
      sandboxKey: 'harness',
      worktreeExternalId: null,
      sandboxBinding: {
        key: 'harness',
        coreSandboxId:
          projected?.coreSandboxId ?? chat.workspaceCoreSandboxId ?? null,
      },
      lifecycleRevision: null,
    };
  }
  const binding = worktreeSandboxBinding(chat, worktree, projected, intent);
  return {
    ...identity,
    sandboxKey: binding.key,
    worktreeExternalId: binding.worktreeExternalId,
    sandboxBinding: binding,
    lifecycleRevision: worktree.lifecycleRevision,
  };
}

export function bindingPendingFailure(): CloudSessionFailure {
  return {
    ok: false,
    status: 409,
    body: {
      error: {
        code: 'SANDBOX_NOT_READY',
        message: 'The worktree sandbox is asleep. Wake it to continue.',
        details: { wakeAllowed: true },
      },
    },
  };
}

export async function currentSessionChat(
  userId: number,
  chatId: string,
  intent: SessionSandboxIntent,
  explicitKey?: string | null,
): Promise<CloudSessionResult<OwnedChat>> {
  let ensured: Awaited<ReturnType<typeof ensureCurrentWorktreeChatSession>>;
  try {
    ensured = await ensureCurrentWorktreeChatSession(chatId, intent, {
      userId,
      precheck: (chat) => {
        if (!explicitKeyFitsChat(explicitKey, chat)) {
          throw new ExplicitKeyRefusedError();
        }
      },
    });
  } catch (error) {
    if (error instanceof ExplicitKeyRefusedError) {
      return failure(400, 'invalid key');
    }
    const refusal = await spendabilityRefusal(error);
    if (refusal === null) throw error;
    return refusal;
  }
  if (ensured === null) return failure(404, 'chat not found');
  if (ensured.kind === 'binding-pending') {
    if (ensured.reason === 'sandbox-asleep') return bindingPendingFailure();
    throw new CloudWorktreeError(ensured.reason, {
      details: { reason: 'session-rehome-pending' },
    });
  }
  return { ok: true, value: ensured.chat };
}

export async function ownedSession(
  userId: number,
  chatId: string,
  intent: SessionSandboxIntent,
  explicitKey?: string | null,
): Promise<OwnedResult> {
  const chat = await currentSessionChat(userId, chatId, intent, explicitKey);
  return chat.ok
    ? { ok: true, session: ownedFileSession(chat.value, intent) }
    : { ok: false, response: failureResponse(chat) };
}

export async function withSessionExecutionClaim<T>(args: {
  readonly userId: number;
  readonly chatId: string;
  readonly session: OwnedFileSession;
  readonly kind: 'files' | 'terminal';
  readonly run: () => Promise<T>;
}): Promise<T> {
  const { session } = args;
  if (session.worktreeExternalId === null) return args.run();
  if (
    session.sandboxBinding.key !== 'cloud' ||
    session.lifecycleRevision === null
  ) {
    throw staleChatBindingError();
  }
  const { admitChatWorktreeExecution } =
    await import('@/lib/cloud/cloud-worktree-routing');
  const scope = await admitChatWorktreeExecution({
    userId: args.userId,
    worktreeExternalId: session.worktreeExternalId,
    kind: args.kind,
    sandboxId: session.sandboxBinding.coreSandboxId,
    lifecycleRevision: session.lifecycleRevision,
    idempotencyKey: `${args.kind}:${args.chatId}:${randomUUID()}`,
  });
  try {
    await scope.dispatched();
    return await args.run();
  } finally {
    await scope.settle();
  }
}

export function codedCoreError(error: unknown): Response {
  return failureResponse(codedCoreFailure(error));
}

export function codedCoreFailure(error: unknown): CloudSessionFailure {
  if (error instanceof CloudNotFoundError) {
    return failure(404, error.message);
  }
  if (error instanceof CloudLifecycleConflictError) {
    return failure(409, error.message);
  }
  if (!(error instanceof CoreApiError) || error.code === undefined) throw error;
  if (error.status === 404 && error.code === 'NOT_FOUND') {
    return {
      ok: false,
      status: 409,
      body: {
        error: {
          code: 'SANDBOX_NOT_READY',
          message: 'The session sandbox has not started yet.',
          details: { wakeAllowed: false },
        },
      },
    };
  }
  const body: CloudSessionCodedError = {
    error: {
      code: error.code,
      message: error.message,
      ...(error.metadata === undefined ? {} : { details: error.metadata }),
    },
  };
  return { ok: false, status: error.status, body };
}

export function optionalString(
  params: URLSearchParams,
  key: string,
): string | undefined {
  const value = params.get(key);
  return value === null ? undefined : value;
}

export function booleanQuery(
  params: URLSearchParams,
  key: string,
): boolean | undefined | null {
  const value = params.get(key);
  if (value === null) return undefined;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

export function integerQuery(
  params: URLSearchParams,
  key: string,
  min: number,
  max: number,
): number | undefined | null {
  const value = params.get(key);
  if (value === null) return undefined;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max
    ? parsed
    : null;
}
