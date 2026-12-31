import {
  foldedRemoteControlToolOccurrenceIds,
  isFoldedRemoteControlToolResult,
  pairRemoteControlToolResults,
  remoteControlToolPartOccurrence,
  remoteControlToolResultOutput,
  readRemoteControlChatPartVisual,
  readToolInterruption,
} from '@canopy/protocol/remote-control/shell';
import { hideDelegationTransportParts } from './delegation-display';

function isRecordPart(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function partsOf(message: { parts?: unknown }): readonly unknown[] {
  return Array.isArray(message.parts) ? message.parts : [];
}

function isPromptSourcePart(part: unknown): boolean {
  return isRecordPart(part) && (part.kind ?? part.type) === 'prompt_source';
}

function visualResultPart(part: unknown): Record<string, unknown> | undefined {
  if (!isRecordPart(part) || (part.kind ?? part.type) !== 'tool_result')
    return undefined;
  const visual = readRemoteControlChatPartVisual({
    kind: 'tool_result',
    data: part.data,
  });
  if (!visual) return undefined;
  const data = isRecordPart(part.data) ? part.data : {};
  return {
    kind: 'tool_result',
    data: {
      ...(typeof data.toolUseId === 'string'
        ? { toolUseId: data.toolUseId }
        : {}),
      ...(typeof data.messageId === 'string'
        ? { messageId: data.messageId }
        : {}),
      visual,
    },
  };
}

export function foldToolResultsIntoToolUses<
  T extends { parts?: unknown; text?: string; content?: string },
>(inputMessages: readonly T[]): T[] {
  const visible = hideDelegationTransportParts(inputMessages);
  const alreadyFolded = foldedRemoteControlToolOccurrenceIds(
    visible.flatMap((message) => partsOf(message)),
  );
  const messages =
    alreadyFolded.size === 0
      ? visible
      : visible.flatMap((message) => {
          const parts = partsOf(message);
          const kept = parts.filter(
            (part) =>
              visualResultPart(part) !== undefined ||
              !isFoldedRemoteControlToolResult(part, alreadyFolded),
          );
          if (kept.length === parts.length) return [message];
          return kept.length === 0 ? [] : [{ ...message, parts: kept }];
        });
  const { occurrences, pairs } = pairRemoteControlToolResults(messages);
  if (
    pairs.size === 0 &&
    !occurrences.some(({ part }) => visualResultPart(part))
  )
    return messages;
  const consumed = new Set(pairs.values());

  const folded: T[] = [];
  let occurrenceIndex = 0;
  for (const message of messages) {
    const parts = partsOf(message);
    let changed = false;
    let consumedHere = false;
    const nextParts = parts.flatMap((part) => {
      const index = occurrenceIndex++;
      const visual = visualResultPart(part);
      if (visual) {
        changed = true;
        return [visual];
      }
      if (consumed.has(index)) {
        changed = true;
        consumedHere = true;
        return [];
      }
      const resultIndex = pairs.get(index);
      const resultPart =
        resultIndex !== undefined ? occurrences[resultIndex]?.part : undefined;
      if (!isRecordPart(part) || !isRecordPart(resultPart)) return [part];
      const data = isRecordPart(part.data) ? part.data : part;
      const result = isRecordPart(resultPart.data)
        ? resultPart.data
        : resultPart;
      const output = remoteControlToolResultOutput(result);
      const interruption = readToolInterruption(result.interruption);
      changed = true;
      const occurrence = remoteControlToolPartOccurrence(resultPart);
      return [
        {
          ...part,
          ...(occurrence ? { occurrence } : {}),
          data: {
            ...data,
            result: {
              output,
              isError: result.isError === true || result.is_error === true,
              ...(interruption ? { interruption } : {}),
              ...(resultPart.outputLocator
                ? { outputLocator: resultPart.outputLocator }
                : {}),
              ...(result.agentArtifacts !== undefined
                ? { agentArtifacts: result.agentArtifacts }
                : {}),
            },
          },
        },
      ];
    });
    if (
      parts.length > 0 &&
      (nextParts.length === 0 ||
        (consumedHere && nextParts.every(isPromptSourcePart)))
    ) {
      continue;
    }
    folded.push(changed ? { ...message, parts: nextParts } : message);
  }
  return folded;
}
