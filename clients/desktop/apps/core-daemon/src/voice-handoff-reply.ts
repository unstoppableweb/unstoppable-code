import { visibleMessageRawText } from '@canopy/core-runtime/voice';
import type { VoiceTranscriptReads } from './voice-chat-reads';
export async function readHandoffReply(
  port: VoiceTranscriptReads,
  target: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    userMessageId: string;
  },
): Promise<string | null> {
  let before: number | undefined;
  let transcriptRevision: number | undefined;
  for (let index = 0; index < 40; index += 1) {
    const page = await port.transcriptPage({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
      view: 'turns',
      ...(before === undefined ? {} : { before }),
      ...(transcriptRevision === undefined ? {} : { transcriptRevision }),
    });
    transcriptRevision = page.transcriptRevision;
    const turn = page.turns?.find(
      (candidate) =>
        candidate.id === target.userMessageId &&
        candidate.start >= (page.before ?? 0),
    );
    if (turn) {
      if (!turn.complete) return null;
      const last = Object.values(turn.continuations ?? {})
        .filter((c) => c.complete)
        .pop();
      const ids = last?.finalMessageIds.length
        ? last.finalMessageIds
        : turn.finalMessageIds;
      const remaining = new Set(ids);
      for (const row of page.messages) remaining.delete(row.id);
      if (remaining.size) throw new Error('Chat transcript could not be read.');
      for (let i = page.messages.length - 1; i >= 0; i -= 1) {
        const row = page.messages[i];
        if (!row || row.role !== 'assistant' || !ids.includes(row.id)) continue;
        const text = visibleMessageRawText(row);
        if (text) return row.silent ? null : text;
      }
      return null;
    }
    if (page.before === undefined) return null;
    if (before !== undefined && page.before >= before)
      throw new Error('Voice handoff transcript page did not advance.');
    before = page.before;
  }
  throw new Error('Voice handoff transcript exceeded the read limit.');
}
