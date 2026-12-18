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
  CloudSpeechSession,
  cloudTtsConfig,
  type CloudSpeechConnection,
  type CloudSpeechFallbackReason,
} from './cloud-speech-client';
import type { CloudTtsConfig, LocalTtsFiles } from './config';
import { chatWorkOwner } from './provider-language-model';
import type { SpeechWorkerCommand } from './speech-protocol';

/**
 * Desktop main's composition of the paid cloud voice: the web core
 * connection, the shared availability check, and the payer of each phrase
 * (the chat's work owner, personal without a chat).
 */

const SYNTHESIZE = 'core.voice.speech.synthesize';
const CHECK_TIMEOUT_MS = 10_000;
/** As the renderer relay and attachment uploads renew theirs. */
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
  // Not behind the cloud chats flag: the web core gates the operation.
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

/**
 * A session's connection; null when the web core lacks the operation. It
 * holds a client lease, renewed for its life: the web core expires a
 * connection with no lease 90 seconds after it opens, which would refuse
 * every phrase of a longer call or read aloud.
 */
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
    // A dropped connection fails the phrase in flight, and the session
    // falls back to the local voice.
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

/**
 * Main's session-start check. The Voice tab asks core-daemon instead
 * (CAN-9909), whose available answer warms this one.
 */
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

/** Core-daemon's last available answer, until an account change. */
let warmed: { readonly accountId: string; readonly at: number } | null = null;
let unwarmOnChange: (() => void) | null = null;

/**
 * Warms the session-start check with core-daemon's available answer for
 * `identity`, so Read Aloud and Preview start paid after the Voice tab's
 * check. Only for the account main holds in memory; reads no credential.
 */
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

/**
 * The cloud voice config a session starts with, or null for the local
 * voice: the preference chooses a cloud model and it is available. A cold
 * check is waited for at most about 1.5 s; the session then starts local.
 */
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

/** A billing session id for one read aloud: 22 URL-safe characters. */
export function newCloudSpeechSessionId(): string {
  return randomBytes(16).toString('base64url');
}

/** The work-owner claim for a phrase spoken for `chat`; none bills personal. */
async function workOwnerClaim(
  chat: VoiceChatTarget | null,
): Promise<string | undefined> {
  if (chat === null) return undefined;
  const owner = await chatWorkOwner({
    workspaceId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
  });
  return owner === undefined ? undefined : serializeWorkspaceContext(owner);
}

export interface CloudSpeechSessionOptions {
  readonly config: CloudTtsConfig;
  readonly surface: () => VoiceSpeechSurface;
  readonly sessionId: string;
  /** The chat that pays for the next phrase, read per phrase. */
  readonly chat: () => VoiceChatTarget | null;
  readonly reply: (command: SpeechWorkerCommand) => void;
  readonly onFallback: (reason: CloudSpeechFallbackReason) => void;
}

/** One read aloud's or call's cloud voice. */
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
