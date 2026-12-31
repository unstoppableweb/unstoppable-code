import { randomUUID } from 'node:crypto';
import { basename, dirname, resolve } from 'node:path';
import { CanopyClientError, runAgentHostWrite } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type {
  PersistedChatBlock,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_TERMINAL_TRANSCRIPT_TURN_WINDOW_REVISION,
  type CoreChatTerminalTranscriptImportParams,
  type CoreChatTerminalTranscriptImportResult,
  type CoreChatTerminalTranscriptMessage,
} from '@canopy/protocol/canopy-core';
import { openDaemonChatSession } from './daemon-chat-session';

export const DAEMON_CHAT_TERMINAL_TRANSCRIPT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function routesTerminalTranscriptToDaemon(): boolean {
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return false;
  }
  return (
    DAEMON_CHAT_TERMINAL_TRANSCRIPT_PLATFORMS[platform] === true &&
    selectAgentHostRoute() === 'daemon'
  );
}

type WireBlock = CoreChatTerminalTranscriptMessage['blocks'][number];

function wireBlock(block: PersistedChatBlock): WireBlock {
  switch (block.type) {
    case 'text':
      return { type: 'text', text: block.text };
    case 'thinking':
      return { type: 'thinking', text: block.text };
    case 'tool_use':
      return {
        type: 'tool_use',
        toolUseId: block.toolUseId,
        toolName: block.toolName,
        input: block.input,
      };
    case 'tool_result':
      return {
        type: 'tool_result',
        toolUseId: block.toolUseId,
        toolName: block.toolName,
        output: block.output,
        isError: block.isError === true,
      };
    case 'turn_timer':
      if (typeof block.completedAt !== 'number') break;
      return {
        type: 'turn_timer',
        completedAt: block.completedAt,
        ...(typeof block.startedAt === 'number'
          ? { startedAt: block.startedAt }
          : {}),
      };
    case 'compaction_info':
      return {
        type: 'compaction_info',
        timestamp: block.timestamp,
        provider: 'claude',
        interfaceMode: 'claude-code',
        ...(block.sessionId !== undefined
          ? { sessionId: block.sessionId }
          : {}),
        ...(block.reason !== undefined ? { reason: block.reason } : {}),
        ...(block.summary !== undefined ? { summary: block.summary } : {}),
        ...(block.sourceEventId !== undefined
          ? { sourceEventId: block.sourceEventId }
          : {}),
      };
  }
  throw new CanopyOperationError({
    kind: 'invalid_argument',
    message: 'A terminal transcript block has no import shape.',
    retry: { kind: 'never' },
  });
}

export function terminalTranscriptWireMessage(
  message: PersistedChatMessage,
  attachmentsDir: string,
): CoreChatTerminalTranscriptMessage {
  const attachmentFileNames = (message.attachmentPaths ?? []).map((path) => {
    if (resolve(dirname(path)) !== resolve(attachmentsDir))
      throw new CanopyOperationError({
        kind: 'invalid_argument',
        message: 'A terminal transcript attachment is outside its folder.',
        retry: { kind: 'never' },
      });
    return basename(path);
  });
  return {
    id: message.id,
    role:
      message.role === 'user' || message.role === 'assistant'
        ? message.role
        : 'system',
    timestamp: message.timestamp,
    blocks: message.blocks.map(wireBlock),
    ...(message.claudeUuid !== undefined
      ? { claudeUuid: message.claudeUuid }
      : {}),
    ...(message.parentToolUseId !== undefined
      ? { parentToolUseId: message.parentToolUseId }
      : {}),
    ...(attachmentFileNames.length > 0 ? { attachmentFileNames } : {}),
  };
}

type ImportParams = Omit<CoreChatTerminalTranscriptImportParams, '_meta'>;

function paramsAtRevision(
  params: ImportParams,
  revision: number,
  turnReplaced: () => boolean,
): ImportParams {
  if (
    !params.turnWindow ||
    revision >= CORE_CHAT_TERMINAL_TRANSCRIPT_TURN_WINDOW_REVISION
  )
    return params;
  const { turnWindow: _turnWindow, ...latest } = params;
  void _turnWindow;
  if (!turnReplaced()) return latest;
  const {
    turnDiff: _turnDiff,
    fallbackTurnTimer: _fallbackTurnTimer,
    ...unplaced
  } = latest;
  void _turnDiff;
  void _fallbackTurnTimer;
  return unplaced;
}

export async function importTerminalTranscriptOnDaemon(
  params: ImportParams,
  turnReplaced: () => boolean = () => true,
): Promise<CoreChatTerminalTranscriptImportResult> {
  try {
    return await runAgentHostWrite({
      operation: 'core.chat.terminalTranscript.import',
      daemon: async (attempt) => {
        const client = await openDaemonChatSession(
          'electron-main:chat-lifecycle',
          ['core.chat.write'],
        );
        attempt.markReached();
        attempt.markDispatched();
        const idempotencyKey = randomUUID();
        return client.instruction(
          'core.chat.terminalTranscript.import',
          {
            ...paramsAtRevision(
              params,
              client.manifest.schemaRevisions?.get(
                'core.chat.terminalTranscript.import',
              ) ?? 1,
              turnReplaced,
            ),
            _meta: { idempotencyKey },
          },
          { metadata: { idempotencyKey } },
        );
      },
    });
  } catch (error) {
    if (error instanceof CanopyOutcomeUnknownError) throw error;
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
}
