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

/**
 * Asks the web core for one phone call's TURN credentials, as the signed-in
 * account (CAN-8471). A local-only build never gets here: phone calls are
 * off there, and the web core connection is a cloud client its chokepoint
 * refuses. Null when it can't answer: signed out, a web core that doesn't offer the operation, a
 * refusal such as the account's rate limit, or a failed connection. The call
 * then connects directly or not at all.
 */
export async function issueWebTurnCredentials(): Promise<VoiceTurnCredentials | null> {
  const signal = AbortSignal.timeout(CALL_TIMEOUT_MS);
  try {
    // Not behind the cloud chats flag: the web core gates the operation.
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
