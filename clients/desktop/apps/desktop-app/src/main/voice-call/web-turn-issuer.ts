import { app } from 'electron';
import { createCanopyClient } from '@canopy/core-client';
import {
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_QUERY_DEFINITIONS,
  CORE_VOICE_TURN_INSTRUCTIONS,
  VoiceTurnCredentialsSchema,
  composeCanopyInstructionRegistries,
  type VoiceTurnCredentials,
} from '@canopy/protocol/canopy-core';
import { connectWebCore } from '../canopy-cloud/web-core-connection';
import { desktopWebCoreBindingOptions } from '../ipc/cloud-chats';
import { logMainProcessWarn } from '../lib/main-process-logging';

const ISSUE = 'core.voice.turnCredentials.issue';
const CALL_TIMEOUT_MS = 10_000;

const DEFINITIONS = {
  queries: CORE_TRANSPORT_QUERY_DEFINITIONS,
  instructions: composeCanopyInstructionRegistries(
    CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    CORE_VOICE_TURN_INSTRUCTIONS,
  ),
  streams: {},
};

export async function issueWebTurnCredentials(): Promise<VoiceTurnCredentials | null> {
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  try {
    const client = await createCanopyClient({
      connection: await connectWebCore(
        { ...desktopWebCoreBindingOptions(), isEnabled: (): boolean => true },
        signal,
      ),
      clientName: 'canopy-desktop-voice-call',
      clientVersion: app.getVersion(),
      definitions: DEFINITIONS,
      signal,
    });
    try {
      if (!client.manifest.has('operations', ISSUE)) return null;
      return VoiceTurnCredentialsSchema.parse(
        await client.instruction(ISSUE, {}),
      );
    } finally {
      await client.close();
    }
  } catch (error) {
    logMainProcessWarn('[voice-call] TURN credentials unavailable', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
