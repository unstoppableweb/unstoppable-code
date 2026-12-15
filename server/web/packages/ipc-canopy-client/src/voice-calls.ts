/**
 * A paired computer's voice calls over `voice-call:signal` and
 * `voice-call:event` (CAN-8620): the phone's call protocol, version 2, for a
 * controller whose device is the microphone and speaker. Every reply is
 * validated against the protocol's schemas; a refusal rejects with the
 * computer's error, whose message carries its `voice_call_*` reason where
 * the computer sends one.
 */
import type { VoiceCallChannelClient } from '@canopy/app-core';
import {
  VoiceCallCapabilitiesSchema,
  VoiceCallEventSchema,
  VoiceCallStartResultSchema,
  type VoiceCallEvent,
  type VoiceCallSignalRequest,
} from '@canopy/protocol/remote-control';
import { REMOTE_IPC_CHANNELS } from '@canopy/protocol/remote-control/channels';
import type { ChannelClient } from './channel-client';
import { anyReply } from './decoders';

const isVoiceCallEvent = (value: unknown): value is VoiceCallEvent =>
  VoiceCallEventSchema.safeParse(value).success;

export function createChannelVoiceCallClient(
  channels: ChannelClient,
  /** Whether the computer's open session announced calls, at call time. */
  supported: () => boolean,
): VoiceCallChannelClient {
  const signal = (request: VoiceCallSignalRequest): Promise<unknown> =>
    channels.invoke(
      REMOTE_IPC_CHANNELS.voiceCallSignal,
      anyReply<unknown>(),
      request,
    );
  return {
    supported: (): boolean => supported(),
    capabilities: async () =>
      VoiceCallCapabilitiesSchema.parse(await signal({ op: 'capabilities' })),
    start: async (request) =>
      VoiceCallStartResultSchema.parse(
        await signal({ op: 'start', ...request }),
      ),
    async addIce(callId, candidates): Promise<void> {
      await signal({ op: 'ice', callId, candidates: [...candidates] });
    },
    async control(callId, action): Promise<void> {
      await signal({ op: 'control', callId, action });
    },
    async handoff(callId, handoffId, action): Promise<void> {
      await signal({ op: 'handoff', callId, handoffId, action });
    },
    async hangup(callId): Promise<void> {
      await signal({ op: 'hangup', callId });
    },
    onEvent: (listener) =>
      channels.listen(
        REMOTE_IPC_CHANNELS.voiceCallEvent,
        isVoiceCallEvent,
        listener,
      ),
  };
}
