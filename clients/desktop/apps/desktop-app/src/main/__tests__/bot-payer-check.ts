import { randomUUID } from 'node:crypto';
import type {
  WorkerAgentHostActionRequest,
  WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonTurnCredentials,
  type DaemonTurnCredentialOwner,
} from '../../../../core-daemon/src/chat-turn-credentials';
import {
  createDaemonChatTurnFacts,
  type DaemonChatTurnFactPreferences,
} from '../../../../core-daemon/src/chat-turn-facts';

const ROUTING_OF = {
  native: 'native_subscription',
  aiCredits: 'ai_credits',
  accountProxy: 'account_proxy',
  modelGateway: 'model_gateway',
} as const;

function vouchForAnyPayer(
  request: WorkerAgentHostActionRequest,
): WorkerAgentHostResult {
  if (request.kind !== 'owner.turnCredential.attest')
    return { status: 'turnCredential.released' };
  const { binding } = request;
  if (binding.route === 'apiKey')
    return { status: 'failure', message: 'No key is set.' };
  return {
    status: 'turnCredential.attested',
    attestation: {
      attestationId: randomUUID(),
      binding,
      profile: 'default',
      claudeRouting: {
        route: ROUTING_OF[binding.route],
        quota: 'clear',
        userCredential: false,
        nativeAccountChangedAtMs: null,
        modAdmission: false,
        modSurface: false,
      },
      ...(binding.route !== 'native' && {
        lease: {
          leaseId: randomUUID(),
          envOverride: {
            ANTHROPIC_BASE_URL: `http://127.0.0.1:41234/codex-gateway/${'a'.repeat(48)}`,
            ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
            ANTHROPIC_API_KEY: '',
          },
        },
      }),
    },
  };
}

type Facts = ReturnType<typeof createDaemonChatTurnFacts>;

export async function coreDaemonPayerOf({
  chat,
  tab,
  intent,
  preferences,
  dataRoot,
}: {
  readonly chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  };
  readonly tab: Readonly<Record<string, unknown>>;
  readonly intent: unknown;
  readonly preferences: DaemonChatTurnFactPreferences;
  readonly dataRoot: string;
}): Promise<Awaited<ReturnType<Facts['credential']>>> {
  const owner: DaemonTurnCredentialOwner = {
    raise: (request) => Promise.resolve(vouchForAnyPayer(request)),
    onOwnerLost: () => () => undefined,
    readsTurnBilling: () => true,
  };
  const credentials = createDaemonTurnCredentials({ owner });
  const { projectId, worktreeId, chatId } = chat;
  try {
    return await createDaemonChatTurnFacts({
      dataRoot,
      environment: () => ({}),
      getRepository: () => ({
        getState: (): never =>
          Promise.resolve({
            tabsFile: {
              tabs: [{ id: chatId, providerType: 'claude', ...tab }],
            },
          }) as never,
      }),
      preferences: () => Promise.resolve(preferences),
      providerAuth: () => undefined,
      credentials: () => credentials,
    }).credential(
      {
        scope: { projectId, worktreeId },
        chatId,
        messageId: 'message-1',
        eventNamespace: 'initial',
        admissionGeneration: 1,
        attemptRef: 'attempt-1',
      },
      intent as never,
    );
  } finally {
    credentials.close();
  }
}
