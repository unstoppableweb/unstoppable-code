import type { CoreVoiceConversationHandlers } from '@canopy/core-runtime/voice';
import {
  canopyCapabilityUnavailableError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  VOICE_GRANTS,
  VOICE_SEND_LOGIN_REVISION,
  type VoiceBridgeIdentity,
  type VoiceSenderLogin,
} from '@canopy/protocol/canopy-core';
import type {
  chatHostPlatform,
  openDaemonChatSession,
  typedChatDaemonError,
} from '../canopy-runtime/daemon-chat-session';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { loginToSend } from '../canopy-runtime/daemon-sender-login';

export const DAEMON_VOICE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

interface VoiceSession {
  chatHostPlatform: typeof chatHostPlatform;
  openDaemonChatSession: typeof openDaemonChatSession;
  typedChatDaemonError: typeof typedChatDaemonError;
}

function senderLogin(
  client: ElectronDaemonClient,
  operation: 'core.voice.agent.reply' | 'core.voice.handoff.answer',
): VoiceSenderLogin | undefined {
  return loginToSend(client, operation, VOICE_SEND_LOGIN_REVISION);
}

export function createDaemonVoiceInstructions({
  chatHostPlatform,
  openDaemonChatSession,
  typedChatDaemonError,
}: VoiceSession): CoreVoiceConversationHandlers['instructions'] {
  async function forward<T>(
    context: CanopyHandlerContext,
    send: (
      client: ElectronDaemonClient,
      bridge: VoiceBridgeIdentity | undefined,
    ) => Promise<T>,
  ): Promise<T> {
    const platform = chatHostPlatform();
    if (!platform || !DAEMON_VOICE_PLATFORMS[platform])
      throw canopyCapabilityUnavailableError('Voice mode is unavailable.');
    const { voiceBridgeFor } = await import('./voice-bridge');
    const bridge = voiceBridgeFor(context.caller);
    try {
      const client = await openDaemonChatSession('electron-main:voice', [
        VOICE_GRANTS.write,
        'core.chat.write',
      ]);
      return await send(client, bridge);
    } catch (error) {
      throw typedChatDaemonError(error);
    }
  }

  return {
    'core.voice.agent.reply': (params, context) =>
      forward(context, (client, bridge) =>
        client.instruction(
          'core.voice.agent.reply',
          {
            ...params,
            bridge,
            login: senderLogin(client, 'core.voice.agent.reply'),
          },
          { signal: context.signal },
        ),
      ),
    'core.voice.handoff.answer': (params, context) =>
      forward(context, (client, bridge) =>
        client.instruction(
          'core.voice.handoff.answer',
          {
            ...params,
            bridge,
            login: senderLogin(client, 'core.voice.handoff.answer'),
          },
          { signal: context.signal },
        ),
      ),
    'core.voice.handoff.follow': (params, context) =>
      forward(context, (client, bridge) =>
        client.instruction(
          'core.voice.handoff.follow',
          { ...params, bridge },
          { signal: context.signal },
        ),
      ),
    'core.voice.handoff.report': (params, context) =>
      forward(context, (client, bridge) =>
        client.instruction(
          'core.voice.handoff.report',
          { ...params, bridge },
          { signal: context.signal },
        ),
      ),
  };
}
