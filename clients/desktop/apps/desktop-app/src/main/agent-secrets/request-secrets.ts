import {
  declineInBroker,
  SecretBrokerError,
  secretForm,
  submitToBroker,
} from './daemon-broker';
import { rejectRequest, resolveRequest } from '../mcp/pending-requests';
import { randomUUID } from 'node:crypto';
import { settleAmbientSecretEnv } from './ambient-env';
import {
  type RequestSecretsInput,
  type RequestSecretsResult,
  type RequestSecretsStatus,
  requestSecretsUsageText,
} from '@canopy/agent-actions';
import {
  ASK_USER_TIMEOUT_ERROR,
  ASK_USER_TIMEOUT_MS,
} from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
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
import {
  beginSettlingSecretRequest,
  declineWaitingSecretRequest,
  endSettlingSecretRequest,
  registerWaitingSecretRequest,
} from './waiting-secret-requests';

export function secretRequestQuestionText(
  agentName: string,
  count: number,
): string {
  return count === 1
    ? `${agentName} needs a secret`
    : `${agentName} needs ${count} secrets`;
}

const SECRET_REQUEST_AGENT_NAMES: Partial<Record<AgentProviderType, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  copilot: 'Copilot',
};

export function secretToolAgentName(providerType: AgentProviderType): string {
  return SECRET_REQUEST_AGENT_NAMES[providerType] ?? 'The agent';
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
  if (message === 'cancelled') return 'declined';
  return 'cancelled';
}

export async function requestSecrets(
  host: RequestSecretsHost,
  input: RequestSecretsInput,
  options: { toolUseId?: string; signal?: AbortSignal } = {},
): Promise<RequestSecretsResult> {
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
    const declined = waiting.declined();
    const status = declined ? 'declined' : cancellationStatus(error);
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
const CHECK_SECRETS = 'Check the secrets and try again.';

type ClosedReason = 'ended' | 'answered';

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
  const form = secretForm(requestId);
  if (!form) return { error: ENDED, reason: 'ended' };
  if (form.answered) return { error: ANSWERED, reason: 'answered' };
  if (form.daemonScope)
    return {
      scope: form.binding.scope,
      request: form.request,
      questionText: form.questionText,
    };
  const live = chatQuestionScope(requestId);
  const port = getChatStateCommandPort();
  if (
    !live ||
    live.workspaceId !== form.binding.scope.projectId ||
    live.worktreeId !== form.binding.scope.worktreeId ||
    live.chatId !== form.binding.scope.chatId
  )
    return { error: ENDED, reason: 'ended' };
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

async function settle(
  requestId: string,
  scope: ChatSecretScope,
  questionText: string,
  outcome: McpSecretRequestOutcome,
  signal?: AbortSignal,
): Promise<'applied' | 'refused' | 'unavailable'> {
  const answers = [
    {
      questionId: 'secret-request',
      question: questionText,
      selectedOptions: [],
      freeformText: JSON.stringify(outcome),
    },
  ];
  if (secretForm(requestId)?.daemonScope)
    return resolveRequest(requestId, answers) ? 'applied' : 'refused';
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
      answers,
    },
    commandId: randomUUID(),
    executionOptions: { answeredByPerson: true, secretRequestSettlement: true },
  }).finally(stopObserving);
  if (respond.status === 'applied') return delivered ? 'applied' : 'refused';
  return respond.status === 'unavailable' ? 'unavailable' : 'refused';
}

export async function submitSecretRequest(
  submission: SecretRequestSubmitRequest,
  options: SecretRequestAnswerOptions = {},
): Promise<SecretRequestSettleResponse> {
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
    const revision = store.valuesRevision(scope);
    const held = new Set(
      await store.heldNames(
        scope,
        request.secrets.map((s) => s.name),
      ),
    );
    if (!getDesktopChatWaits().isOpen(requestId))
      return refused(ENDED, 'ended');
    const endDelivery = (): SecretRequestSettleResponse => {
      if (getDesktopChatWaits().isOpen(requestId))
        rejectRequest(requestId, 'ask_user_cancelled');
      return refused(ENDED, 'ended');
    };
    let delivery: Awaited<ReturnType<typeof submitToBroker>>;
    try {
      delivery = await submitToBroker(submission, scope, [...held]);
    } catch (error) {
      if (!(error instanceof SecretBrokerError)) return refused(UNREACHABLE);
      if (error.failure === 'invalid') return refused(CHECK_SECRETS);
      if (error.failure === 'refused' || error.taking) return endDelivery();
      return refused(UNREACHABLE);
    }
    if (
      !getDesktopChatWaits().isOpen(requestId) ||
      revision !== store.valuesRevision(scope)
    )
      return endDelivery();
    let undo: () => Promise<void>;
    try {
      undo = await store.put(scope, delivery.values, {
        sessionOnly: delivery.sessionOnly,
      });
    } catch {
      return endDelivery();
    }
    let outcome: McpSecretRequestOutcome;
    try {
      await settleAmbientSecretEnv(scope);
      outcome = await delivery.commit();
      const settled = await settle(requestId, scope, questionText, outcome);
      if (settled !== 'applied') {
        await undo().catch(() => undefined);
        await settleAmbientSecretEnv(scope);
        return endDelivery();
      }
    } catch {
      await undo().catch(() => undefined);
      await settleAmbientSecretEnv(scope);
      return endDelivery();
    }
    const form = secretForm(requestId);
    if (form) form.answered = true;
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
  } catch {
    return refused(UNREACHABLE);
  } finally {
    endSettlingSecretRequest(requestId);
  }
}

export const SECRET_REQUEST_DECLINE_SETTLE_MS = 10_000;

const declines = new Map<string, AbortController>();
const ALREADY_ANSWERING = 'This request is already being answered.';

export async function declineSecretRequest(
  requestId: string,
  options: SecretRequestAnswerOptions = {},
): Promise<SecretRequestSettleResponse> {
  if (secretForm(requestId)?.answered) return refused(ANSWERED, 'answered');
  const began = beginSettlingSecretRequest(requestId, 'decline');
  if (began === 'stopping') return refused(ENDED, 'ended');
  if (began === 'declining') {
    const result = declineThroughWait(requestId, options, ALREADY_ANSWERING);
    if (result.accepted) declines.get(requestId)?.abort();
    return result;
  }
  if (began === 'busy') return refused(ALREADY_ANSWERING);

  const attempt = new AbortController();
  declines.set(requestId, attempt);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const fallback = new Promise<SecretRequestSettleResponse>((resolve) => {
    timer = setTimeout(
      () => resolve(declineThroughWait(requestId, options, UNREACHABLE)),
      SECRET_REQUEST_DECLINE_SETTLE_MS,
    );
    attempt.signal.addEventListener(
      'abort',
      () => resolve(refused(ENDED, 'ended')),
      { once: true },
    );
  });
  try {
    return await Promise.race([
      settleDecline(requestId, options, attempt.signal),
      fallback,
    ]);
  } finally {
    clearTimeout(timer);
    attempt.abort();
    declines.delete(requestId);
    endSettlingSecretRequest(requestId);
  }
}

async function settleDecline(
  requestId: string,
  options: SecretRequestAnswerOptions,
  signal: AbortSignal,
): Promise<SecretRequestSettleResponse> {
  const outcome = await declineInBroker(requestId).catch(() => undefined);
  if (signal.aborted || !getDesktopChatWaits().isOpen(requestId))
    return refused(ENDED, 'ended');
  if (!outcome) return declineThroughWait(requestId, options, UNREACHABLE);
  const pending = await pendingSecretRequest(requestId);
  if (signal.aborted) return refused(ENDED, 'ended');
  if ('error' in pending)
    return pending.reason === undefined
      ? declineThroughWait(requestId, options, pending.error)
      : refused(pending.error, pending.reason);
  const settled = await settle(
    requestId,
    pending.scope,
    pending.questionText,
    outcome,
    signal,
  );
  if (signal.aborted) return refused(ENDED, 'ended');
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

const DECLINED_RECORD_RETRY_MS = [1_000, 5_000, 30_000, 120_000, 600_000];
export const DECLINED_RECORD_ATTEMPT_MS = 10_000;

async function removeDeclinedRecord(
  scope: ChatSecretScope,
  requestId: string,
): Promise<void> {
  const { chatId, ...chatScope } = scope;
  const after = (ms: number): Promise<'late'> =>
    new Promise((resolve) => setTimeout(() => resolve('late'), ms).unref());
  for (const delay of DECLINED_RECORD_RETRY_MS) {
    await after(delay);
    try {
      const { chatQuestionsGoToDaemon } =
        await import('../canopy-runtime/main-held-questions');
      if (chatQuestionsGoToDaemon()) return;
      const { getChatStateService } =
        await import('../services/chat-state-access');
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
    } catch {}
  }
  logMainProcessWarn(
    "[agent-secrets] Couldn't remove a declined secret request's record",
  );
}

function declineThroughWait(
  requestId: string,
  options: SecretRequestAnswerOptions,
  error: string,
): SecretRequestSettleResponse {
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
