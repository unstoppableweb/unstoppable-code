import { randomBytes, randomUUID } from 'node:crypto';
import { app } from 'electron';
import {
  CanopyClientError,
  createCanopyClient,
  createCanopyClientLease,
  type CanopyClient,
} from '@canopy/core-client';
import {
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  CORE_VOICE_SPEECH_INSTRUCTIONS,
  VoiceSpeechSynthesizeResultSchema,
  composeCanopyInstructionRegistries,
  type VoiceChatTarget,
  type VoiceSpeechSurface,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { connectWebCore } from '../canopy-cloud/web-core-connection';
import { desktopWebCoreBindingOptions } from '../ipc/cloud-chats';
import {
  loadCanopyCloudAccount,
  peekCanopyCloudAccountId,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import {
  logMainProcessInfo,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import {
  CLOUD_SPEECH_START_WAIT_MS,
  CloudSpeechAvailability,
  CloudSpeechFallback,
  CloudSpeechSession,
  cloudTtsConfig,
  type CloudSpeechConnection,
  type CloudSpeechFallbackReason,
} from './cloud-speech-client';
import type { CloudTtsConfig, LocalTtsFiles } from './config';
import { chatWorkOwner } from './provider-language-model';
import type { SpeechWorkerCommand } from './speech-protocol';

const SYNTHESIZE = 'core.voice.speech.synthesize';
const CHECK_TIMEOUT_MS = 10_000;
const LEASE_RENEWAL_MS = 30_000;

const DEFINITIONS = {
  queries: CORE_TRANSPORT_QUERY_DEFINITIONS,
  instructions: composeCanopyInstructionRegistries(
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    CORE_VOICE_SPEECH_INSTRUCTIONS,
  ),
  streams: {},
};

type CloudSpeechCanopyClient = CanopyClient<
  typeof DEFINITIONS.queries,
  typeof DEFINITIONS.instructions,
  typeof DEFINITIONS.streams
>;

async function openClient(
  signal: AbortSignal,
): Promise<CloudSpeechCanopyClient> {
  return createCanopyClient({
    connection: await connectWebCore(
      { ...desktopWebCoreBindingOptions(), isEnabled: (): boolean => true },
      signal,
    ),
    clientName: 'canopy-desktop-cloud-speech',
    clientVersion: app.getVersion(),
    definitions: DEFINITIONS,
    signal,
  });
}

export async function openCloudSpeechConnection(
  signal: AbortSignal,
): Promise<CloudSpeechConnection | null> {
  const client = await openClient(signal);
  if (!client.manifest.has('operations', SYNTHESIZE)) {
    await client.close();
    return null;
  }
  const lease = createCanopyClientLease({
    client,
    attach: () =>
      Promise.reject(
        new CanopyClientError({
          kind: 'unavailable',
          message: 'The connection closed.',
          retry: { kind: 'never' },
        }),
      ),
    identity: {
      clientInstanceId: randomUUID(),
      interfaceKind: 'http',
      label: 'Paid voice',
    },
    renewalIntervalMs: LEASE_RENEWAL_MS,
    presence: () => ({ interactive: true, foreground: true }),
  });
  try {
    await lease.acquire();
  } catch (error) {
    await lease.release('normal_shutdown').catch(() => undefined);
    await client.close();
    throw error;
  }
  return {
    synthesize: async (params, requestSignal) =>
      VoiceSpeechSynthesizeResultSchema.parse(
        await client.instruction(SYNTHESIZE, params, { signal: requestSignal }),
      ),
    close: (): void => {
      void lease
        .release('normal_shutdown')
        .catch(() => undefined)
        .finally(() => client.close());
    },
  };
}

async function signedInAccountId(): Promise<string | null> {
  const peeked = peekCanopyCloudAccountId();
  if (peeked !== undefined) return peeked;
  return (await loadCanopyCloudAccount())?.account?.id ?? null;
}

let availability: CloudSpeechAvailability | null = null;

export function cloudSpeechAvailability(): CloudSpeechAvailability {
  availability ??= new CloudSpeechAvailability({
    accountId: signedInAccountId,
    check: async (): Promise<boolean> => {
      const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
      const client = await openClient(signal);
      try {
        return client.manifest.has('operations', SYNTHESIZE);
      } finally {
        await client.close();
      }
    },
    onAccountChange: (listener): (() => void) =>
      subscribeCanopyCloudAccountChanges(() => listener()),
    now: (): number => Date.now(),
  });
  return availability;
}

let warmed: { readonly accountId: string; readonly at: number } | null = null;
let unwarmOnChange: (() => void) | null = null;

export function warmCloudSpeechAvailability(
  identity: string,
  available: boolean,
): void {
  if (peekCanopyCloudAccountId() !== identity) return;
  if (!available) {
    warmed = null;
    return;
  }
  unwarmOnChange ??= subscribeCanopyCloudAccountChanges(() => {
    warmed = null;
  });
  warmed = { accountId: identity, at: Date.now() };
}

export async function effectiveCloudTts(
  preferences: Parameters<typeof cloudTtsConfig>[0],
  local: LocalTtsFiles | null,
): Promise<CloudTtsConfig | null> {
  const wanted = preferences.voiceSpeechModel;
  if (wanted === undefined || wanted === 'local') return null;
  const available =
    (warmed !== null &&
      warmed.accountId === peekCanopyCloudAccountId() &&
      Date.now() - warmed.at < 60_000) ||
    (await cloudSpeechAvailability().availableWithin(
      CLOUD_SPEECH_START_WAIT_MS,
    ));
  return cloudTtsConfig(preferences, available, local);
}

export function newCloudSpeechSessionId(): string {
  return randomBytes(16).toString('base64url');
}

export async function workOwnerClaim(
  chat: VoiceChatTarget | null,
): Promise<string | undefined> {
  if (chat === null) return undefined;
  const owner = await chatWorkOwner({
    workspaceId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
  });
  if (owner === undefined && isBotProjectId(chat.projectId))
    throw new CloudSpeechFallback('payer_unknown');
  return owner === undefined ? undefined : serializeWorkspaceContext(owner);
}

export interface CloudSpeechSessionOptions {
  readonly config: CloudTtsConfig;
  readonly surface: () => VoiceSpeechSurface;
  readonly sessionId: string;
  readonly chat: () => VoiceChatTarget | null;
  readonly reply: (command: SpeechWorkerCommand) => void;
  readonly onFallback: (reason: CloudSpeechFallbackReason) => void;
}

export function createCloudSpeechSession(
  options: CloudSpeechSessionOptions,
): CloudSpeechSession {
  return new CloudSpeechSession({
    config: options.config,
    surface: options.surface,
    sessionId: options.sessionId,
    workOwner: () => workOwnerClaim(options.chat()),
    open: openCloudSpeechConnection,
    reply: options.reply,
    onFallback: options.onFallback,
    log: (message, fields): void => {
      if (fields.reason === 'unavailable') logMainProcessWarn(message, fields);
      else logMainProcessInfo(message, fields);
    },
  });
}
