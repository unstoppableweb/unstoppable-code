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

/**
 * What a session file or terminal request does to the sandbox (REG-3022):
 *
 * - `read`: a non-waking read. It never starts a sandbox, so it needs only a
 *   current binding, not an executable worktree.
 * - `mutate`: writes a file, or mints or keeps alive a terminal.
 * - `wake`: may start the sandbox (`wake=true`).
 *
 * `mutate` and `wake` are refused unless the worktree can execute now.
 */
export type SessionSandboxIntent = 'read' | 'mutate' | 'wake';

/** The binding a session resolved: never null once a session is owned. */
export type SessionSandboxBinding = NonNullable<OwnedChat['sandboxBinding']>;

export interface OwnedFileSession {
  readonly accountId: string;
  readonly coreAgentSessionId: string;
  readonly ownerOrganization: {
    readonly id: number;
    readonly externalId: string;
  } | null;
  /**
   * The Core sandbox key the session's files and terminal address (D11):
   * `cloud` on the worktree's sandbox for a repository chat, `harness` for a
   * Cowork chat.
   */
  readonly sandboxKey: 'cloud' | 'harness';
  /** The worktree a repository chat runs in; null for a Cowork chat. */
  readonly worktreeExternalId: string | null;
  /** The resolved binding an explicit `?key=` is checked against. */
  readonly sandboxBinding: SessionSandboxBinding;
  /** The worktree lifecycle revision a claim is admitted against; null for Cowork. */
  readonly lifecycleRevision: number | null;
}

/** The chat facts the session's sandbox is resolved from. */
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

// A Cowork chat executes on the harness runtime, so its files live in the
// project's harness sandbox. Core's key-less resolution falls back to the
// session's default binding — the legacy workspace-shared sandbox — which
// serves sibling worktrees' files for any session whose first harness turn
// has not registered a sandbox yet (REG-2855). Pinning the key keeps
// resolution on the harness binding; an explicit ?key= still wins for
// diagnostic callers. A repository chat never uses this default: its binding
// is `cloud` (D11).
export const CLOUD_SESSION_SANDBOX_DEFAULT_KEY = 'harness';

export type SessionFileKeyResult =
  | { readonly ok: true; readonly key: string }
  | { readonly ok: false; readonly status: 400; readonly error: 'invalid key' };

const INVALID_KEY: SessionFileKeyResult = {
  ok: false,
  status: 400,
  error: 'invalid key',
};

/**
 * The Core key a request addresses. A worktree chat (`cloud` binding) accepts
 * only an absent or equal explicit `?key=`: Core has no `harness`-to-`cloud`
 * fallback, so honouring `key=harness` would 404 and be mis-mapped to
 * `SANDBOX_NOT_READY`. A Cowork chat defaults to `harness` and honours any
 * explicit key. Without a binding no key is resolvable: a repository chat
 * must never fall back to a project sandbox.
 */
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

/**
 * Whether a request's explicit `?key=` fits the chat's binding kind, which a
 * rebuild never changes: a repository chat addresses `cloud` only (Core has
 * no `harness`-to-`cloud` fallback, see `sessionFileKey`); a Cowork chat
 * honours any key. Checked from the chat as read, before a rehome could
 * start a replacement session for a request that is refused anyway.
 */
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

/** An explicit `?key=` the chat's binding kind cannot serve. */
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
    /** A cloud run's sandbox, which only credits pay for. */
    readonly cloudRun?: boolean;
  },
): Promise<CloudSessionFailure | null> {
  // Keep the billing graph off non-waking file routes. Besides avoiding an
  // unnecessary Prisma dependency for ordinary filesystem operations, this
  // makes the paid wake boundary explicit for file reads/listings, file
  // mutations, and terminal minting.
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

/**
 * The coded answer for a refused paid wake: the work owner's or the spend
 * gate's, null for any other error. A member who left the owning org gets the
 * same coded refusal the chat and message routes return, not an uncoded 500.
 */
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

/**
 * The binding a worktree chat addresses. `projected` is the chat's
 * `sandboxBinding`: `cloud` only for an executable worktree whose sandbox the
 * chat's session is bound to, null otherwise, and undefined when the
 * projection never resolved it (fail closed).
 *
 * A non-waking read of a worktree that cannot execute (archived, recovering)
 * still addresses its sandbox while the session is bound to the worktree's
 * CURRENT one. A session bound to a retired sandbox has no binding for any
 * intent until it is rehomed, so nothing here ever reaches the retired
 * sandbox.
 */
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

/**
 * The session a chat's files and terminal address, for one intent (D11):
 * `cloud` on the worktree's sandbox for a worktree chat, `harness` for a
 * Cowork chat. Throws the typed `cloud-worktree-*` refusal when:
 *
 * - the chat's binding is wrong for its project (a repository chat with no
 *   worktree, a Cowork chat with one) or was never projected, whatever the
 *   intent: a repository chat is never served from a project sandbox;
 * - the intent is `mutate` or `wake` and the worktree cannot execute now;
 * - the chat's session is bound to a sandbox the worktree no longer uses.
 *
 * A non-waking read of a worktree that cannot execute is not refused.
 */
export function ownedFileSession(
  chat: SessionSandboxChat,
  intent: SessionSandboxIntent,
): OwnedFileSession {
  const worktree = chat.worktree ?? null;
  const projected = chat.sandboxBinding;
  // An absent kind reads as Cowork only when nothing names a worktree.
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

/**
 * The answer while no session addresses the worktree's current sandbox yet
 * and the request's intent may not create one (REG-3022 C3): the sleeping
 * sandbox contract with wake allowed. The client's explicit wake (or the
 * next turn) creates the chat's replacement session; nothing reaches the
 * sandbox the rebuild retired meanwhile.
 */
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

/**
 * The chat a session files or terminal request addresses with `intent`
 * (REG-3022 C3): its session is moved onto the worktree's current sandbox
 * first when a rebuild retired the sandbox it was bound to
 * (`ensureCurrentWorktreeChatSession`, which never wakes for a read or a
 * mutation, and passes the work owner and spend gate before a waking one).
 * An `explicitKey` the chat's binding kind cannot serve is a 400 before any
 * of that. Not found for a chat that is not the caller's; the coded
 * work-owner or spend refusal of a waking continuation; the sleeping
 * contract while a non-waking intent cannot create the session; the typed
 * worktree refusal when the worktree cannot execute.
 */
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

/**
 * Runs one Core dispatch of a session's files or terminal under its
 * worktree's durable execution claim (REG-3022), mirroring how a turn is
 * dispatched: admitted under the project and worktree locks before Core is
 * called, so a worktree that is archiving, archived, provisioning or
 * recovering refuses it with its typed error; recorded as dispatched
 * immediately before `run`; settled when `run` returns or throws. The
 * archive cannot pass its checkpoint fence while the claim is unsettled; a
 * recovery admits no claim and does not wait for one admitted before the
 * loss (it ran on the sandbox the rebuild replaces).
 *
 * Every call is its own operation (a fresh key), so concurrent requests never
 * share a claim. A Cowork session has no worktree and runs with no claim.
 * Non-waking reads take none: only mutations, terminal mints and keepalives,
 * and requests that may wake the sandbox come through here.
 */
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
  // Kept off the Cowork path, like the billing graph below: it loads the
  // worktree persistence layer.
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
  // Deliberate: the worktree execution claim (`withSessionExecutionClaim`,
  // from admission or from re-admission in `scope.dispatched()`) raises these
  // two when the worktree was removed or its lifecycle moved under the
  // request. `cloudRoute` serializes only `CloudWorktreeError` and
  // `CoreApiError`, so without this mapping they would escape as 500s. Both
  // messages are the claim's fixed copy ("worktree not found", "This worktree
  // changed. Reload and try again."). The claim's typed `cloud-worktree-*`
  // refusals are not mapped here: they pass through to `cloudRoute`, which
  // already serializes them.
  if (error instanceof CloudNotFoundError) {
    return failure(404, error.message);
  }
  if (error instanceof CloudLifecycleConflictError) {
    return failure(409, error.message);
  }
  if (!(error instanceof CoreApiError) || error.code === undefined) throw error;
  // With the key pinned to the harness binding, a session whose first harness
  // turn has not registered a sandbox yet resolves to nothing, which Core
  // reports as a generic 404. Surface that as the sleeping contract with wake
  // forbidden — there is nothing to wake until a turn runs — so the Files tab
  // renders its honest empty state instead of a load error. File-level 404s
  // (e.g. FILE_NOT_FOUND) carry their own codes and pass through untouched.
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
