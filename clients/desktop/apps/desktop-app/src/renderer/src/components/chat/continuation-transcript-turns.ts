import type { TranscriptTurnSummary } from '@canopy/agent-transcript/transcript-storage';
import type { TurnGroup, TurnGroupOrMessage, TurnMessage } from './types';

export function continuationTranscriptTurns(
  turns: readonly TranscriptTurnSummary[] | undefined,
): Map<string, TranscriptTurnSummary> {
  const byGroupId = new Map<string, TranscriptTurnSummary>();
  for (const turn of turns ?? [])
    for (const [groupId, continuation] of Object.entries(
      turn.continuations ?? {},
    ))
      byGroupId.set(groupId, {
        id: turn.id,
        start: turn.start,
        end: turn.end,
        ...(turn.before === undefined ? {} : { before: turn.before }),
        ...(turn.deniedToolUseIds === undefined
          ? {}
          : { deniedToolUseIds: turn.deniedToolUseIds }),
        ...continuation,
      });
  return byGroupId;
}

type TurnFiles = NonNullable<TranscriptTurnSummary['files']>;
type TurnFileEvidence = NonNullable<TurnFiles[number]['evidence']>[number];

export const EVIDENCE_MESSAGE_ID = /^\[("(?:[^"\\]|\\.)*"),/;

export interface SpanTurnFiles {
  readonly files: TranscriptTurnSummary['files'];
  readonly evidenceByRow: ReadonlyMap<string, readonly TurnFileEvidence[]>;
}

export function spanTurnFiles(
  turn: TranscriptTurnSummary | undefined,
): SpanTurnFiles | undefined {
  if (turn === undefined) return undefined;
  const files = spanFileList(turn);
  const evidenceByRow = new Map<string, TurnFileEvidence[]>();
  for (const file of files?.find((record) => record.evidence)?.evidence ?? []) {
    const encodedId = EVIDENCE_MESSAGE_ID.exec(file.key)?.[1];
    if (encodedId === undefined) continue;
    const entries = evidenceByRow.get(encodedId);
    if (entries) entries.push(file);
    else evidenceByRow.set(encodedId, [file]);
  }
  return { files, evidenceByRow };
}

function spanFileList(
  turn: TranscriptTurnSummary,
): TranscriptTurnSummary['files'] {
  const lists = [
    turn.files,
    ...Object.values(turn.continuations ?? {}).map(
      (continuation) => continuation.files,
    ),
  ];
  const evidence = lists.flatMap(
    (files) => files?.find((file) => file.evidence)?.evidence ?? [],
  );
  const first = lists.flatMap((files) => files ?? [])[0];
  return first === undefined || evidence.length === 0
    ? turn.files
    : [{ ...first, evidence }];
}

export function continuationDiffOwners(
  items: readonly TurnGroupOrMessage[],
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const item of items) {
    const head = item.kind === 'turn-group' ? item.userMessage.blocks[0] : null;
    if (
      item.kind === 'turn-group' &&
      head?.type === 'wake_boundary' &&
      head.toolsLoaded === true &&
      head.spawningUserMessageId !== undefined
    )
      owners.set(head.spawningUserMessageId, item.userMessage.id);
  }
  return owners;
}

export function continuationPromptId(head: TurnMessage): string | undefined {
  const block = head.blocks[0];
  return block?.type === 'wake_boundary' && block.toolsLoaded === true
    ? block.spawningUserMessageId
    : undefined;
}

export function promptTurnOwnerId(
  group: TurnGroup,
  owners: ReadonlyMap<string, string>,
): string {
  const promptId = continuationPromptId(group.userMessage);
  return promptId !== undefined && owners.get(promptId) === group.userMessage.id
    ? promptId
    : group.userMessage.id;
}

export function activeContinuationPromptIds(
  items: readonly TurnGroupOrMessage[],
): Set<string> {
  const prompts = new Set<string>();
  for (const item of items) {
    if (item.kind !== 'turn-group' || item.isComplete) continue;
    const promptId = continuationPromptId(item.userMessage);
    if (promptId !== undefined) prompts.add(promptId);
  }
  return prompts;
}
