import { extractCanonicalAgentArtifacts } from '@canopy/protocol/agent-artifacts';
import type { RemoteControlChatMessage } from '@canopy/protocol/remote-control/shell';
import {
  delegationRootMessages,
  parseAgentTranscriptLines,
  persistedMessageToRemoteControlMessage,
} from '@canopy/agent-transcript';
import {
  decryptTelemetryBody,
  type TelemetryEnv,
} from '@/lib/telemetry/secret-encryption';
import {
  loadTurnBodies,
  loadTurnBodiesSettled,
  type SettledTurnBody,
  type StoredTranscriptBodyRow,
  type TranscriptArchiveReadCache,
} from '@/lib/telemetry/transcript-body-store';

/**
 * The columns a transcript turn needs for decrypt, parse and projection. The
 * owner columns stay in the select because the legacy AAD fallback reads them.
 */
export interface ProjectableTranscriptTurn extends StoredTranscriptBodyRow {
  keyVersion: string | null;
  provider: string;
  status: string;
  ownerType: 'USER' | 'TEAM' | 'ORGANIZATION';
  ownerUserId: number | null;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
}

export type TranscriptTurnUnavailableKind = 'missing' | 'undecryptable';

export interface ProjectedTranscriptTurn<T extends ProjectableTranscriptTurn> {
  turn: T;
  text: string;
  messages: RemoteControlChatMessage[];
  unavailable?: TranscriptTurnUnavailableKind;
}

interface ProjectionLogger {
  error(message: string, context?: Record<string, unknown>): void;
}

export interface ProjectTranscriptTurnsOptions<
  T extends ProjectableTranscriptTurn,
> {
  /** The chat ID projected messages carry: fixed, or derived per turn. */
  chatId: string | ((turn: T) => string);
  env?: TelemetryEnv;
  archiveCache?: TranscriptArchiveReadCache;
  /** Each caller keeps its own log messages. */
  log: {
    logger: ProjectionLogger;
    decryptFailed: string;
    projectFailed: string;
  };
  /**
   * `throw` (default): a turn missing from its archive rejects the batch, and
   * a decrypt failure yields empty text. `report`: both settle per turn as
   * `unavailable`. A storage error after retries rejects in both modes.
   */
  onUnavailable?: 'throw' | 'report';
}

function preferredProvider(provider: string): 'claude' | 'codex' | undefined {
  const lowered = provider.toLowerCase();
  if (lowered === 'claude') return 'claude';
  if (lowered === 'codex') return 'codex';
  return undefined;
}

function decryptBody<T extends ProjectableTranscriptTurn>(
  turn: T,
  env: TelemetryEnv,
  log: ProjectTranscriptTurnsOptions<T>['log'],
): { text: string; failed: boolean } {
  if (!turn.encryptedBody || !turn.keyVersion) {
    return { text: '', failed: false };
  }
  try {
    return {
      text: decryptTelemetryBody(
        turn.encryptedBody,
        turn.keyVersion,
        turn,
        env,
      ),
      failed: false,
    };
  } catch (error) {
    log.logger.error(log.decryptFailed, { externalId: turn.externalId, error });
    return { text: '', failed: true };
  }
}

function projectMessages<T extends ProjectableTranscriptTurn>(
  turn: T,
  text: string,
  chatId: string,
  log: ProjectTranscriptTurnsOptions<T>['log'],
): RemoteControlChatMessage[] {
  if (text.length === 0) return [];
  const messages: RemoteControlChatMessage[] = [];
  try {
    // Nothing settles a background child here after its parent terminal,
    // so a finished turn closes what it left open.
    const parsed = parseAgentTranscriptLines(
      text.split('\n'),
      preferredProvider(turn.provider),
      { closeOpenTurnAtEnd: turn.status !== 'RUNNING' },
    );
    for (const message of delegationRootMessages(parsed.messages)) {
      messages.push(
        persistedMessageToRemoteControlMessage(
          {
            scope: 'worktree',
            relatedMessages: parsed.messages,
            chatId,
            // Parser message ids restart per turn (`transcript-N`); prefix
            // with the turn's unique externalId so ids stay unique.
            message: { ...message, id: `${turn.externalId}:${message.id}` },
          },
          // Parsed telemetry rows have no stored row to read full output from.
          {
            outputLocators: false,
            extractAgentArtifacts: extractCanonicalAgentArtifacts,
          },
        ),
      );
    }
  } catch (error) {
    log.logger.error(log.projectFailed, { externalId: turn.externalId, error });
    return [];
  }
  return messages;
}

/**
 * Load, decrypt, parse and project transcript turns in order. Callers filter
 * `helper:` turns before calling; this function doesn't know about them.
 */
export async function projectTranscriptTurns<
  T extends ProjectableTranscriptTurn,
>(
  turns: readonly T[],
  options: ProjectTranscriptTurnsOptions<T>,
): Promise<ProjectedTranscriptTurn<T>[]> {
  const env = options.env ?? process.env;
  const cache = options.archiveCache ?? new Map();
  const report = options.onUnavailable === 'report';
  const settled: SettledTurnBody<T>[] = report
    ? await loadTurnBodiesSettled(turns, cache)
    : (await loadTurnBodies(turns, env, cache)).map((row) => ({ row }));

  return settled.map((entry, index) => {
    const original = turns[index] ?? entry.row;
    const chatId =
      typeof options.chatId === 'function'
        ? options.chatId(original)
        : options.chatId;
    if (entry.missing === true) {
      return { turn: original, text: '', messages: [], unavailable: 'missing' };
    }
    const { text, failed } = decryptBody(entry.row, env, options.log);
    if (failed && report) {
      return {
        turn: original,
        text: '',
        messages: [],
        unavailable: 'undecryptable',
      };
    }
    return {
      turn: entry.row,
      text,
      messages: projectMessages(entry.row, text, chatId, options.log),
    };
  });
}
