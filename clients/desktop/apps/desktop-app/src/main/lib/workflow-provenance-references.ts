import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type {
  WorkflowActor,
  WorkflowProvenanceChat,
  WorkflowProvenanceLog,
} from '@canopy/protocol/pipelines';

export type WorkflowProvenanceLogReader = (
  log: WorkflowProvenanceLog,
) => WorkflowProvenanceLog;

/**
 * Workflow and schedule logs keep each actor's chat address as it was
 * written; one written before UUID worktree IDs names its worktree by
 * name. Readers compare those addresses with the caller's and project
 * them to agents, so they read each one with its worktree ID resolved.
 * Use one reader per read: it resolves each saved address once.
 */
export function workflowProvenanceLogReader(): WorkflowProvenanceLogReader {
  const resolved = new Map<string, string>();
  const chatWithCurrentWorktreeId = (
    chat: WorkflowProvenanceChat,
  ): WorkflowProvenanceChat => {
    const key = JSON.stringify([chat.projectId, chat.worktreeId]);
    let worktreeId = resolved.get(key);
    if (worktreeId === undefined) {
      worktreeId = worktreeIdForSavedReference(chat.projectId, chat.worktreeId);
      resolved.set(key, worktreeId);
    }
    return worktreeId === chat.worktreeId ? chat : { ...chat, worktreeId };
  };
  const actorWithCurrentWorktreeId = (actor: WorkflowActor): WorkflowActor => {
    switch (actor.kind) {
      case 'bot':
      case 'agent':
      case 'workflow_assistant': {
        const chat = chatWithCurrentWorktreeId(actor.chat);
        return chat === actor.chat ? actor : { ...actor, chat };
      }
      case 'person':
      case 'web_mcp':
      case 'system':
        return actor;
    }
  };
  return (log) => ({
    ...log,
    events: log.events.map((event) => {
      const actor = actorWithCurrentWorktreeId(event.actor);
      return actor === event.actor ? event : { ...event, actor };
    }),
  });
}

/** One saved log as readers see it: each actor chat's worktree ID resolved. */
export function workflowProvenanceLogWithCurrentWorktreeIds(
  log: WorkflowProvenanceLog,
): WorkflowProvenanceLog {
  return workflowProvenanceLogReader()(log);
}
