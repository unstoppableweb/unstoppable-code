import { noteContentShared } from '../agent-secrets/content-lineage';
import type { TrustedSendCaller } from './send-orchestration';

/**
 * Records that the sending chat's content goes to another chat, before it
 * does: a loss in its scope then reaches every chat (CAN-10777). A run with
 * no agent origin sends a person's text and its steps' output, whose
 * sessions hold no agent secret value; their reads are recorded where they
 * happen. A mark that can't be written refuses the send
 * (`ContentLineageUnavailableError`, mapped to `policy_blocked`), so a
 * lineage record that can't be written stops agent messages too.
 */
export async function noteSenderContentShared(
  caller: TrustedSendCaller,
): Promise<void> {
  const source =
    caller.kind === 'pipeline' ? caller.source.agentOrigin : caller.source;
  if (source)
    await noteContentShared({
      projectId: source.projectId,
      worktreeId: source.worktreeId,
      chatId: source.chatId,
    });
}
