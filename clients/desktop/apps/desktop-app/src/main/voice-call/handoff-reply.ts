import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { visibleMessageRawText } from '@canopy/desktop-shared/lib/chat-history-serialization';
import { finalAssistantMessageInTurn } from '../project-discovery/reads/last-message';
import type { HostedOrchestratorChatReads } from '../remote-control/host/hosted-orchestrator-desktop';

/**
 * Read only the handed-off turn's final reply through the core transcript
 * port: a phone call's Orchestrator handoff, or a voice mode handoff in any
 * chat (CAN-8468).
 */
export async function readHandoffReply(
  port: Pick<HostedOrchestratorChatReads, 'transcriptPage'>,
  target: {
    /** Absent: an Orchestrator chat. */
    projectId?: string;
    worktreeId: string;
    chatId: string;
    userMessageId: string;
  },
): Promise<string | null> {
  let before: number | undefined;
  let transcriptRevision: number | undefined;
  for (let index = 0; index < 40; index += 1) {
    const page = await port.transcriptPage({
      projectId: target.projectId ?? APP_ADVISOR_PROJECT_ID,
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
      const message = finalAssistantMessageInTurn(page, turn);
      return message ? visibleMessageRawText(message).trim() || null : null;
    }
    if (page.before === undefined) return null;
    if (before !== undefined && page.before >= before)
      throw new Error('Voice handoff transcript page did not advance.');
    before = page.before;
  }
  throw new Error('Voice handoff transcript exceeded the read limit.');
}
