import { randomUUID } from 'node:crypto';
import { settleAmbientSecretEnv } from './ambient-env';
import {
  AGENT_SECRET_VALUE_MAX_LENGTH,
  type RequestSecretsInput,
  type RequestSecretsResult,
  type RequestSecretsStatus,
  requestSecretsUsageText,
} from '@canopy/agent-actions';
import {
  ASK_USER_TIMEOUT_ERROR,
  ASK_USER_TIMEOUT_MS,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import type {
  AgentProviderType,
  ApprovalMode,
  ChatModel,
  McpQuestion,
  McpQuestionAnswer,
  McpSecretRequest,
  McpSecretRequestOutcome,
  SecretRequestSettleResponse,
  SecretRequestSubmitRequest,
} from '@canopy/desktop-shared/types';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { requestAnswersFromRenderer } from '../canopy-tools/session-runtime';
import {
  chatQuestionScope,
  respondToChatQuestion,
} from '../chat-questions/respond';
import { getDesktopChatWaits } from '../chat-waits/desktop-chat-waits';
import { getChatStateCommandPort } from '../ipc/chat-state';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isRecord } from '../lib/type-guards';
import { sendToWindow, type SendableBrowserWindow } from '../lib/window-send';
import { getChatSecretStore, type ChatSecretScope } from './chat-secret-store';
import { isAgentSecretRequestsEnabled } from './feature-gate';
import {
  beginSettlingSecretRequest,
  declineWaitingSecretRequest,
  endSettlingSecretRequest,
  registerWaitingSecretRequest,
} from './waiting-secret-requests';

/*
 * RequestSecrets on desktop (CONTRACTS.md §3, §5, §8). The request reuses
 * the AskUserQuestion wait: one person-only, `secret` pending question whose
 * `secretRequest` carries the form's metadata, the `awaiting_input` state and
 * the 59-minute timeout. Values never travel on it: the form submits them on
 * `secretRequest.submit`, which stores them and only then settles the wait
 * with names and states.
 */

/** The text the pending question shows anywhere that renders it as text. */
export function secretRequestQuestionText(
  agentName: string,
  count: number,
): string {
  return count === 1
    ? `${agentName} needs a secret`
    : `${agentName} needs ${count} secrets`;
}

/**
 * The agent's name on the secret request form ("<agent> needs a secret") and
 * the RunWithSecrets approval card, for each provider offering them.
 */
const SECRET_REQUEST_AGENT_NAMES: Partial<Record<AgentProviderType, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  copilot: 'Copilot',
};

/** The agent's name for a provider's secret tools, or "The agent". */
export function secretToolAgentName(providerType: AgentProviderType): string {
  return SECRET_REQUEST_AGENT_NAMES[providerType] ?? 'The agent';
}

export class SecretRequestUnavailableError extends Error {
  constructor() {
    super('Secret requests are unavailable in this session.');
    this.name = 'SecretRequestUnavailableError';
  }
}

export interface RequestSecretsHost {
  scope: ChatSecretScope;
  sessionKey: string;
  getWindow: () => SendableBrowserWindow | null;
  providerType: AgentProviderType;
  model?: ChatModel;
  getApprovalMode: () => ApprovalMode;
  onAwaitingUser?: () => void;
  onRequestCreated?: (requestId: string) => void;
}

function result(
  status: RequestSecretsStatus,
  secrets: RequestSecretsResult['secrets'],
): RequestSecretsResult {
  return { status, secrets, usage: requestSecretsUsageText(status) };
}

function unprovided(
  status: 'declined' | 'expired' | 'cancelled',
  input: RequestSecretsInput,
): RequestSecretsResult {
  return result(
    status,
    input.secrets.map((secret) => ({ name: secret.name, state: 'skipped' })),
  );
}

function parseOutcome(
  answers: readonly McpQuestionAnswer[],
): McpSecretRequestOutcome | null {
  const text = answers[0]?.freeformText;
  if (typeof text !== 'string') return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || !Array.isArray(value.secrets)) return null;
  const action = value.action;
  if (action !== 'provide' && action !== 'decline') return null;
  const secrets: McpSecretRequestOutcome['secrets'] = [];
  const entries: unknown[] = value.secrets;
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.name !== 'string') return null;
    const state = entry.state;
    if (state !== 'provided' && state !== 'skipped') return null;
    const source = entry.source;
    secrets.push({
      name: entry.name,
      state,
      ...(source === 'entered' || source === 'chat' ? { source } : {}),
    });
  }
  return { action, secrets };
}

/** Maps a settled outcome onto the result the model sees. */
export function requestSecretsResultFromOutcome(
  input: RequestSecretsInput,
  outcome: McpSecretRequestOutcome,
): RequestSecretsResult {
  if (outcome.action === 'decline') return unprovided('declined', input);
  const byName = new Map(outcome.secrets.map((entry) => [entry.name, entry]));
  const secrets: RequestSecretsResult['secrets'] = input.secrets.map(
    (secret) => {
      const entry = byName.get(secret.name);
      return entry?.state === 'provided'
        ? {
            name: secret.name,
            state: 'provided',
            source: entry.source ?? 'entered',
            scope: 'chat',
          }
        : { name: secret.name, state: 'skipped' };
    },
  );
  const provided = secrets.filter((s) => s.state === 'provided').length;
  return result(provided === secrets.length ? 'provided' : 'partial', secrets);
}

function cancellationStatus(
  error: unknown,
): 'expired' | 'declined' | 'cancelled' {
  const message = error instanceof Error ? error.message : '';
  if (message === ASK_USER_TIMEOUT_ERROR) return 'expired';
  // The chat state dismisses a waiting question as `cancelled`, for example
  // when the person sends a message instead of answering.
  if (message === 'cancelled') return 'declined';
  return 'cancelled';
}

/**
 * Runs one RequestSecrets call: returns at once in Full access when the chat
 * already holds every name, else shows the form and waits.
 */
export async function requestSecrets(
  host: RequestSecretsHost,
  input: RequestSecretsInput,
  options: { toolUseId?: string; signal?: AbortSignal } = {},
): Promise<RequestSecretsResult> {
  if (!isAgentSecretRequestsEnabled())
    throw new SecretRequestUnavailableError();
  const store = getChatSecretStore();
  const names = input.secrets.map((secret) => secret.name);
  const held = new Set(await store.heldNames(host.scope, names));
  const fullAccess = host.getApprovalMode() === 'full-access';
  void store.audit({
    event: 'requested',
    scope: host.scope,
    names,
    tool: 'RequestSecrets',
  });
  if (fullAccess && held.size === names.length) {
    void store.audit({
      event: 'provided',
      scope: host.scope,
      names,
      sources: Object.fromEntries(names.map((name) => [name, 'chat'])),
      tool: 'RequestSecrets',
    });
    return result(
      'provided',
      names.map((name) => ({
        name,
        state: 'provided',
        source: 'chat',
        scope: 'chat',
      })),
    );
  }
  const agentName = secretToolAgentName(host.providerType);
  const request: McpSecretRequest = {
    reason: input.reason,
    agentName,
    accessMode: fullAccess ? 'full' : 'ask',
    storage: store.storageMode(),
    secrets: input.secrets.map((secret) => ({
      name: secret.name,
      ...(secret.label !== undefined ? { label: secret.label } : {}),
      ...(secret.description !== undefined
        ? { description: secret.description }
        : {}),
      ...(secret.kind !== undefined ? { kind: secret.kind } : {}),
      ...(secret.required !== undefined ? { required: secret.required } : {}),
      ...(secret.hint !== undefined ? { hint: { ...secret.hint } } : {}),
      ...(held.has(secret.name) ? { held: true } : {}),
    })),
  };
  const question: McpQuestion = {
    id: 'secret-request',
    question: secretRequestQuestionText(agentName, names.length),
    options: [],
    secret: true,
    secretRequest: request,
  };
  let answers: McpQuestionAnswer[];
  // The wait's own abort, which a Stop of the chat also takes.
  const wait = new AbortController();
  const forwardAbort = (): void => wait.abort();
  if (options.signal?.aborted) wait.abort();
  else options.signal?.addEventListener('abort', forwardAbort, { once: true });
  const waiting = registerWaitingSecretRequest(host.scope, wait);
  let createdId: string | undefined;
  try {
    answers = await requestAnswersFromRenderer({
      sessionKey: host.sessionKey,
      projectId: host.scope.projectId,
      worktreeId: host.scope.worktreeId,
      chatId: host.scope.chatId,
      questions: [question],
      getWindow: host.getWindow,
      providerType: host.providerType,
      askUserTimeoutMs: ASK_USER_TIMEOUT_MS,
      personOnly: true,
      ...(options.toolUseId ? { toolUseId: options.toolUseId } : {}),
      ...(host.model ? { model: host.model } : {}),
      ...(host.onAwaitingUser ? { onAwaitingUser: host.onAwaitingUser } : {}),
      onRequestCreated: (requestId: string): void => {
        createdId = requestId;
        waiting.identify(requestId);
        host.onRequestCreated?.(requestId);
      },
      signal: wait.signal,
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'Window not available')
      throw error;
    // A decline the chat state couldn't settle ends the wait through its
    // abort: the agent still gets `declined`.
    const declined = waiting.declined();
    const status = declined ? 'declined' : cancellationStatus(error);
    // Close the form now: the wait's own cleanup closes it only once the
    // chat state, which couldn't settle the decline, lets it remove it.
    if (declined && createdId !== undefined) {
      sendToWindow(host.getWindow(), IPC_CHANNELS.mcpExpireAskUser, {
        requestId: createdId,
      });
      void removeDeclinedRecord(host.scope, createdId);
    }
    void store.audit({
      event: status === 'expired' ? 'expired' : 'declined',
      scope: host.scope,
      names,
      ...(declined ? answeredFrom(declined) : { reason: status }),
      tool: 'RequestSecrets',
    });
    return unprovided(status, input);
  } finally {
    options.signal?.removeEventListener('abort', forwardAbort);
    waiting.dispose();
  }
  const outcome = parseOutcome(answers);
  if (!outcome) return unprovided('cancelled', input);
  return requestSecretsResultFromOutcome(input, outcome);
}

// Settlement: the form's dedicated channel. ---------------------------------

/**
 * Where a person answered: the local window (the default), or a paired
 * browser or phone over its encrypted session (U7). Both take the same
 * validation and first-answer-wins path; only the audit line differs.
 */
export interface SecretRequestAnswerOptions {
  readonly answeredFrom?: 'browser' | 'mobile';
}

function answeredFrom(options: SecretRequestAnswerOptions): {
  answeredFrom?: 'browser' | 'mobile';
} {
  return options.answeredFrom === undefined
    ? {}
    : { answeredFrom: options.answeredFrom };
}

const ENDED = 'This request is no longer waiting.';
const UNREACHABLE = "Couldn't reach this chat. Try again.";
const ANSWERED = 'This request was already answered.';

type ClosedReason = 'ended' | 'answered';

/** `reason` marks a request no answer can land on any more: the form locks. */
function refused(
  error: string,
  reason?: ClosedReason,
): SecretRequestSettleResponse {
  return reason === undefined
    ? { accepted: false, error }
    : { accepted: false, error, reason };
}

async function pendingSecretRequest(requestId: string): Promise<
  | {
      scope: ChatSecretScope;
      request: McpSecretRequest;
      questionText: string;
    }
  | { error: string; reason?: ClosedReason }
> {
  const live = chatQuestionScope(requestId);
  const port = getChatStateCommandPort();
  if (!live) return { error: ENDED, reason: 'ended' };
  if (!port) return { error: UNREACHABLE };
  const scope: ChatSecretScope = {
    projectId: live.workspaceId,
    worktreeId: live.worktreeId,
    chatId: live.chatId,
  };
  let record;
  try {
    const state = await port.getState({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
    });
    record = state.tabsFile.pendingQuestions?.find(
      (question) =>
        question.requestId === requestId && question.chatId === scope.chatId,
    );
  } catch {
    return { error: UNREACHABLE };
  }
  const question = record?.questions[0];
  if (!record || !question?.secretRequest)
    return { error: ENDED, reason: 'ended' };
  if (record.answeredAt !== undefined || record.dismissedAt !== undefined)
    return { error: ANSWERED, reason: 'answered' };
  return {
    scope,
    request: question.secretRequest,
    questionText: question.question,
  };
}

function validateSubmission(
  request: McpSecretRequest,
  submission: SecretRequestSubmitRequest,
  held: ReadonlySet<string>,
): string | undefined {
  const requested = new Map(request.secrets.map((s) => [s.name, s]));
  const entered = Object.keys(submission.values);
  for (const name of entered) {
    if (!requested.has(name))
      return 'A value names a secret this request did not ask for.';
    const value = submission.values[name];
    if (typeof value !== 'string' || value.trim().length === 0)
      return 'A secret value is empty.';
    if (value.length > AGENT_SECRET_VALUE_MAX_LENGTH)
      return `A secret value is longer than ${AGENT_SECRET_VALUE_MAX_LENGTH} characters.`;
  }
  for (const name of submission.useHeld) {
    if (!requested.has(name) || !held.has(name))
      return "This chat doesn't hold a value for one of the kept secrets.";
    if (Object.prototype.hasOwnProperty.call(submission.values, name))
      return 'A secret is both entered and kept.';
  }
  for (const secret of request.secrets) {
    if (
      secret.required !== false &&
      !Object.prototype.hasOwnProperty.call(submission.values, secret.name) &&
      !submission.useHeld.includes(secret.name)
    )
      return `Enter ${secret.label ?? secret.name} before providing.`;
  }
  return undefined;
}

async function settle(
  requestId: string,
  scope: ChatSecretScope,
  questionText: string,
  outcome: McpSecretRequestOutcome,
  /** Aborted when the caller stops waiting: the observer goes with it. */
  signal?: AbortSignal,
): Promise<'applied' | 'refused' | 'unavailable'> {
  // The answer command resolves the wait as it commits. The wait can time
  // out between the open check and that commit; the command still applies,
  // but the agent got the expired result, so only a wait settled as
  // answered during this call counts as delivered.
  let delivered = false;
  const stopObserving = getDesktopChatWaits().observe({
    opened: (): void => undefined,
    settled: (wait): void => {
      if (wait.waitId === requestId && wait.status === 'answered')
        delivered = true;
    },
  });
  signal?.addEventListener('abort', stopObserving, { once: true });
  const respond = await respondToChatQuestion({
    scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
    chatId: scope.chatId,
    questionId: requestId,
    response: {
      kind: 'answer',
      answers: [
        {
          questionId: 'secret-request',
          question: questionText,
          selectedOptions: [],
          freeformText: JSON.stringify(outcome),
        },
      ],
    },
    commandId: randomUUID(),
    executionOptions: { answeredByPerson: true, secretRequestSettlement: true },
  }).finally(stopObserving);
  if (respond.status === 'applied') return delivered ? 'applied' : 'refused';
  return respond.status === 'unavailable' ? 'unavailable' : 'refused';
}

/**
 * `secretRequest.submit`: validates, stores the values, then settles the
 * wait with names and states. The caller is the local window's form.
 */
export async function submitSecretRequest(
  submission: SecretRequestSubmitRequest,
  options: SecretRequestAnswerOptions = {},
): Promise<SecretRequestSettleResponse> {
  if (!isAgentSecretRequestsEnabled())
    return refused('Secret requests are turned off.');
  const { requestId } = submission;
  const began = beginSettlingSecretRequest(requestId, 'submit');
  if (began === 'busy' || began === 'declining')
    return refused(ALREADY_ANSWERING);
  if (began === 'stopping') return refused(ENDED, 'ended');
  try {
    const pending = await pendingSecretRequest(requestId);
    if ('error' in pending) return refused(pending.error, pending.reason);
    const { scope, request, questionText } = pending;
    const store = getChatSecretStore();
    const held = new Set(
      await store.heldNames(
        scope,
        request.secrets.map((s) => s.name),
      ),
    );
    const invalid = validateSubmission(request, submission, held);
    if (invalid !== undefined) return refused(invalid);
    if (!getDesktopChatWaits().isOpen(requestId))
      return refused(ENDED, 'ended');
    const entered = Object.keys(submission.values);
    // Stored before the agent resumes, so its next command can use them.
    let undo: () => Promise<void>;
    try {
      // Kept as the form said when it opened: a session-only request stays
      // in memory even if secure storage has come back since.
      undo = await store.put(scope, submission.values, {
        sessionOnly: request.storage === 'session',
      });
    } catch {
      return refused("Couldn't store the secrets. Try again.");
    }
    // In Full access the chat's own commands get them too: the values file
    // is rewritten before the agent resumes, so its next command has them.
    await settleAmbientSecretEnv(scope);
    const outcome: McpSecretRequestOutcome = {
      action: 'provide',
      secrets: request.secrets.map((secret) =>
        entered.includes(secret.name)
          ? { name: secret.name, state: 'provided', source: 'entered' }
          : submission.useHeld.includes(secret.name)
            ? { name: secret.name, state: 'provided', source: 'chat' }
            : { name: secret.name, state: 'skipped' },
      ),
    };
    const settled = await settle(requestId, scope, questionText, outcome);
    if (settled !== 'applied') {
      // The agent never got these: restore what the chat held before.
      // A failed write keeps the undo in memory; the next write retries it.
      await undo().catch(() => {
        logMainProcessWarn(
          "[agent-secrets] Couldn't write back a refused secret submission",
        );
      });
      return settled === 'unavailable'
        ? refused(UNREACHABLE)
        : refused(ENDED, 'ended');
    }
    const sources: Record<string, 'entered' | 'chat'> = {};
    for (const entry of outcome.secrets)
      if (entry.state === 'provided' && entry.source)
        sources[entry.name] = entry.source;
    void store.audit({
      event: 'provided',
      scope,
      names: Object.keys(sources),
      sources,
      tool: 'RequestSecrets',
      ...answeredFrom(options),
    });
    return { accepted: true };
  } finally {
    endSettlingSecretRequest(requestId);
  }
}

/**
 * How long a decline waits on the chat state before it ends the wait itself:
 * settling normally takes milliseconds, and a stuck read or commit must not
 * leave the person with Stop as the only way out.
 */
export const SECRET_REQUEST_DECLINE_SETTLE_MS = 10_000;

const ALREADY_ANSWERING = 'This request is already being answered.';

/** `secretRequest.decline`: settles the wait as declined. */
export async function declineSecretRequest(
  requestId: string,
  options: SecretRequestAnswerOptions = {},
): Promise<SecretRequestSettleResponse> {
  const began = beginSettlingSecretRequest(requestId, 'decline');
  if (began === 'stopping') return refused(ENDED, 'ended');
  // An earlier decline is still settling, so its chat state is stuck: this
  // one ends the wait. A submission settling first still wins.
  if (began === 'declining')
    return declineThroughWait(requestId, options, ALREADY_ANSWERING);
  if (began === 'busy') return refused(ALREADY_ANSWERING);
  // Ended once: by the settlement, or when it is stuck, by the fallback,
  // so a late settlement never releases a later answer's hold.
  let held = true;
  const release = (): void => {
    if (held) endSettlingSecretRequest(requestId);
    held = false;
  };
  const attempt = new AbortController();
  const settling = settleDecline(requestId, options, attempt.signal).finally(
    release,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stuck = new Promise<'stuck'>((resolve) => {
    timer = setTimeout(
      () => resolve('stuck'),
      SECRET_REQUEST_DECLINE_SETTLE_MS,
    );
  });
  try {
    const outcome = await Promise.race([settling, stuck]);
    if (outcome !== 'stuck') return outcome;
  } finally {
    clearTimeout(timer);
  }
  // The late settlement finds the wait closed and commits nothing.
  attempt.abort();
  const outcome = declineThroughWait(requestId, options, UNREACHABLE);
  release();
  return outcome;
}

async function settleDecline(
  requestId: string,
  options: SecretRequestAnswerOptions,
  signal: AbortSignal,
): Promise<SecretRequestSettleResponse> {
  const pending = await pendingSecretRequest(requestId);
  // The fallback already ended this attempt: a late read answers nothing.
  if (signal.aborted) return refused(ENDED, 'ended');
  if ('error' in pending)
    return pending.reason === undefined
      ? declineThroughWait(requestId, options, pending.error)
      : refused(pending.error, pending.reason);
  const settled = await settle(
    requestId,
    pending.scope,
    pending.questionText,
    {
      action: 'decline',
      secrets: pending.request.secrets.map((secret) => ({
        name: secret.name,
        state: 'skipped',
      })),
    },
    signal,
  );
  if (settled === 'unavailable')
    return declineThroughWait(requestId, options, UNREACHABLE);
  if (settled !== 'applied') return refused(ENDED, 'ended');
  void getChatSecretStore().audit({
    event: 'declined',
    scope: pending.scope,
    names: pending.request.secrets.map((secret) => secret.name),
    tool: 'RequestSecrets',
    ...answeredFrom(options),
  });
  return { accepted: true };
}

/** Waits between tries to remove a declined request's stored record. */
const DECLINED_RECORD_RETRY_MS = [1_000, 5_000, 30_000, 120_000, 600_000];
/** How long one try may take before the next one is due. */
export const DECLINED_RECORD_ATTEMPT_MS = 10_000;

/**
 * The wait's own cleanup removes the stored record, but it fails silently
 * when the chat state is in the trouble that made the decline end the wait.
 * Left behind, the record would come back as a form nobody can answer, so
 * the same idempotent removal is tried again, each try time-limited. (Every
 * read of the chat also drops a secret request with no live wait.)
 */
async function removeDeclinedRecord(
  scope: ChatSecretScope,
  requestId: string,
): Promise<void> {
  const { chatId, ...chatScope } = scope;
  // Never what keeps the app running.
  const after = (ms: number): Promise<'late'> =>
    new Promise((resolve) => setTimeout(() => resolve('late'), ms).unref());
  for (const delay of DECLINED_RECORD_RETRY_MS) {
    await after(delay);
    try {
      // Loaded here: the chat state service imports the secrets lifecycle.
      const { getChatStateService } =
        await import('../services/chat-state-service');
      const removal = getChatStateService().consumePendingQuestion(
        chatScope,
        chatId,
        requestId,
      );
      void removal.catch(() => undefined);
      const done = await Promise.race([
        removal,
        after(DECLINED_RECORD_ATTEMPT_MS),
      ]);
      if (done !== 'late') return;
    } catch {
      // Tried again after the next wait.
    }
  }
  logMainProcessWarn(
    "[agent-secrets] Couldn't remove a declined secret request's record",
  );
}

/**
 * A decline the chat state couldn't settle. A request still waiting in this
 * process is declined through its wait's own abort, as Stop cancels one: the
 * agent gets `declined`, nothing is stored, and the form is consumed. The
 * log line holds fixed text only.
 */
function declineThroughWait(
  requestId: string,
  options: SecretRequestAnswerOptions,
  error: string,
): SecretRequestSettleResponse {
  // A wait that already expired or ended keeps its own result.
  if (!getDesktopChatWaits().isOpen(requestId)) return refused(ENDED, 'ended');
  if (declineWaitingSecretRequest(requestId, options.answeredFrom)) {
    logMainProcessWarn(
      "[agent-secrets] Declined a secret request through its wait: the chat state couldn't settle it",
    );
    return { accepted: true };
  }
  logMainProcessWarn(
    `[agent-secrets] Couldn't decline a secret request: ${error}`,
  );
  return refused(error);
}
