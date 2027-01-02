import { CanopyOperationError } from '@canopy/core-runtime';
import {
  agentSecretEnteredValuesSchema,
  CORE_AGENT_SECRET_INSTRUCTION_DEFINITIONS as definitions,
} from '@canopy/protocol/canopy-core';
import {
  IPC_CHANNELS,
  type McpSecretRequest,
  type McpSecretRequestOutcome,
  type PersistedPendingQuestion,
  type SecretRequestSubmitRequest,
} from '@canopy/desktop-shared/types';
import {
  sendToAllWindows,
  type SendableBrowserWindow,
} from '../lib/window-send';
import type { ChatSecretScope } from './chat-secret-store';
import type { AgentSecretCall } from '../canopy-runtime/daemon-agent-secret-route';

type Binding = { handle: string; scope: ChatSecretScope };
type Form = {
  answered?: boolean;
  binding: Binding;
  window: SendableBrowserWindow | null;
  request: McpSecretRequest;
  questionText: string;
  daemonScope: boolean;
};
const forms = new Map<string, Form>();

function send<C extends AgentSecretCall>(
  call: C,
): Promise<ReturnType<(typeof definitions)[C['operation']]['result']['parse']>>;
async function send(call: AgentSecretCall): Promise<unknown> {
  const { sendAgentSecretCall } =
    await import('../canopy-runtime/daemon-agent-secret-route');
  const reply = await sendAgentSecretCall(call);
  const schema = definitions[call.operation].result;
  const result = schema.safeParse(reply);
  if (!result.success) throw new Error('Secret request unavailable.');
  return result.data;
}

export type SecretBrokerFailure = 'refused' | 'invalid' | 'unavailable';

export class SecretBrokerError extends Error {
  constructor(
    readonly failure: SecretBrokerFailure,
    readonly taking: boolean,
  ) {
    super('Secret request unavailable.');
  }
}

function failureOf(error: unknown): SecretBrokerFailure {
  if (!(error instanceof CanopyOperationError)) return 'unavailable';
  if (error.payload.kind === 'permission_denied') return 'refused';
  return error.payload.kind === 'invalid_argument' ? 'invalid' : 'unavailable';
}

export function forgetBinding(binding: Binding): void {
  void send({
    operation: 'core.agent.secretRequest.close',
    params: binding,
  }).catch(() => undefined);
}

export async function registerSecretForm(
  requestId: string,
  scope: ChatSecretScope,
  form: Omit<Form, 'binding' | 'answered'>,
): Promise<() => void> {
  const { request } = form;
  const { handle } = await send({
    operation: 'core.agent.secretRequest.open',
    params: {
      scope,
      sessionOnly: request.storage === 'session',
      fields: request.secrets.map(({ name, required, held }) => ({
        name,
        required: required !== false,
        held: held === true,
      })),
    },
  });
  const entry = { ...form, binding: { handle, scope } };
  if (forms.has(requestId)) {
    forgetBinding(entry.binding);
    throw new Error('Secret request unavailable.');
  }
  forms.set(requestId, entry);
  return (): void => {
    if (forms.get(requestId) === entry) forms.delete(requestId);
    forgetBinding(entry.binding);
    if (entry.daemonScope)
      sendToAllWindows(IPC_CHANNELS.mcpExpireAskUser, { requestId });
  };
}

export function openSecretForms(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): PersistedPendingQuestion[] {
  return [...forms].flatMap(([requestId, form]) =>
    form.daemonScope &&
    form.binding.scope.projectId === scope.projectId &&
    form.binding.scope.worktreeId === scope.worktreeId
      ? [
          {
            requestId,
            chatId: form.binding.scope.chatId,
            questions: [
              {
                id: 'secret-request',
                question: form.questionText,
                options: [],
                secret: true,
                secretRequest: form.request,
              },
            ],
          },
        ]
      : [],
  );
}

export function secretForm(requestId: string): Form | undefined {
  return forms.get(requestId);
}
export async function submitToBroker(
  submission: SecretRequestSubmitRequest,
  scope: ChatSecretScope,
  held: string[],
): Promise<{
  values: Record<string, string>;
  sessionOnly: boolean;
  commit: () => Promise<McpSecretRequestOutcome>;
}> {
  const { requestId, values, useHeld } = submission;
  const form = forms.get(requestId);
  if (!form) throw new SecretBrokerError('refused', false);
  if (!agentSecretEnteredValuesSchema.safeParse(values).success)
    throw new SecretBrokerError('invalid', false);
  const binding = { handle: form.binding.handle, scope };
  let ticket: string;
  try {
    ({ ticket } = await send({
      operation: 'core.agent.secretRequest.submit',
      params: { ...binding, entered: Object.keys(values), useHeld, held },
    }));
  } catch (error) {
    throw new SecretBrokerError(failureOf(error), false);
  }
  const params = { ...binding, ticket };
  let sessionOnly: boolean;
  try {
    ({ sessionOnly } = await send({
      operation: 'core.agent.secretRequest.take',
      params,
    }));
  } catch (error) {
    throw new SecretBrokerError(failureOf(error), true);
  }
  return {
    values: { ...values },
    sessionOnly,
    commit: () =>
      send({ operation: 'core.agent.secretRequest.commit', params }),
  };
}

export async function declineInBroker(
  requestId: string,
): Promise<McpSecretRequestOutcome> {
  const form = forms.get(requestId);
  if (!form) throw new Error('Unknown request.');
  return send({
    operation: 'core.agent.secretRequest.decline',
    params: form.binding,
  });
}

export async function attachManagedSecrets(
  scope: ChatSecretScope,
): Promise<Binding> {
  const { handle } = await send({
    operation: 'core.agent.managedSecrets.attach',
    params: { scope },
  });
  return { handle, scope };
}
export async function restartManagedSecrets(
  binding: Binding,
): Promise<boolean> {
  const result = await send({
    operation: 'core.agent.managedSecrets.restart',
    params: binding,
  });
  return result.restart;
}
