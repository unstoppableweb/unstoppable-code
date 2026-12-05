// The identity of each Pipeline Editor chat's running turn (workflow
// assistant history plan, phase 01f3). A provider session outlives the turn
// that created it and keeps that turn's tool runtime, so the runtime reads
// the running turn's identity from here on every call rather than holding
// its own.

import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/desktop-shared/types';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  assertWorkflowTurnOwner,
  resolveWorkflowTurnIdentity,
  type WorkflowTurnIdentity,
} from './workflow-scope-access';

interface EditorChat {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

// The latest turn bound to each chat, and each chat's recent turns by id, so
// a turn already running keeps its own identity after a newer one is bound.
const turns = new Map<string, WorkflowTurnIdentity>();
const recentTurns = new Map<string, Map<string, WorkflowTurnIdentity>>();
const RECENT_TURNS_PER_CHAT = 16;

function remember(key: string, identity: WorkflowTurnIdentity): void {
  turns.set(key, identity);
  let recent = recentTurns.get(key);
  if (!recent) {
    recent = new Map();
    recentTurns.set(key, recent);
  }
  recent.delete(identity.originTurnId);
  recent.set(identity.originTurnId, identity);
  while (recent.size > RECENT_TURNS_PER_CHAT) {
    const oldest = recent.keys().next();
    if (oldest.done) break;
    recent.delete(oldest.value);
  }
}

function chatKey(chat: EditorChat): string {
  return JSON.stringify([chat.projectId, chat.worktreeId, chat.chatId]);
}

/** A dispatch whose chat a newer dispatch rebound before it reached the provider. */
export class PipelineEditorTurnSupersededError extends Error {
  override readonly name = 'PipelineEditorTurnSupersededError';
  constructor() {
    super('A newer message in this chat replaced this turn before it started.');
    classifyError(this, 'external.state_changed');
  }
}

/**
 * How a dispatch relates to the chat's bound turn: a `new` turn, a turn
 * `resume`d under the same user message after a deferred tool reload, or an
 * automatic `retry` of the turn that failed, under a new user message.
 */
export type PipelineEditorTurnDispatch = 'new' | 'resume' | 'retry';

/**
 * Binds a dispatched turn's identity to its chat. A resumed turn keeps the
 * identity it started with, refused once a newer turn rebound the chat, and a
 * retry takes the failed turn's, both refused if that owner is no longer
 * selected; a new turn resolves its own.
 * A retry finding no bound turn (the app restarted since the failure)
 * resolves its own as well.
 */
export async function bindPipelineEditorTurn(
  chat: EditorChat,
  turnId: string,
  dispatch: PipelineEditorTurnDispatch,
): Promise<WorkflowTurnIdentity> {
  const key = chatKey(chat);
  const current = turns.get(key);
  if (dispatch === 'resume') {
    // A resume never resolves a fresh identity or rebinds the chat: once a
    // newer turn has rebound it, this one could only act as that turn's owner.
    if (current?.originTurnId !== turnId)
      throw new PipelineEditorTurnSupersededError();
    await assertWorkflowTurnOwner(current);
    return current;
  }
  if (dispatch === 'retry' && current) {
    const retried: WorkflowTurnIdentity = { ...current, originTurnId: turnId };
    await assertWorkflowTurnOwner(retried);
    remember(key, retried);
    return retried;
  }
  const identity = await resolveWorkflowTurnIdentity(
    { projectId: chat.projectId, worktreeId: chat.worktreeId },
    turnId,
  );
  remember(key, identity);
  return identity;
}

/**
 * Refuses a dispatch whose chat is no longer bound to its turn: a newer
 * dispatch rebound it while this one prepared, so this one's tools would act
 * with the newer turn's identity. Synchronous, so a caller checks it in the
 * same tick it hands the turn to the provider.
 */
export function assertPipelineEditorTurnCurrent(
  chat: EditorChat,
  turnId: string,
): void {
  if (turns.get(chatKey(chat))?.originTurnId !== turnId)
    throw new PipelineEditorTurnSupersededError();
}

/** The identity of the chat's running turn, if one was dispatched. */
export function currentPipelineEditorTurn(
  chat: EditorChat,
): WorkflowTurnIdentity | undefined {
  return turns.get(chatKey(chat));
}

/**
 * The identity a tool call acts with: the turn the chat's provider session is
 * running, which a newer binding (such as a manual send arriving while an
 * automatic retry runs) does not replace; the latest bound turn when the
 * running one is unknown.
 */
export function runningPipelineEditorTurn(
  chat: EditorChat,
  runningTurnId: string | undefined,
): WorkflowTurnIdentity | undefined {
  const key = chatKey(chat);
  const running =
    runningTurnId === undefined
      ? undefined
      : recentTurns.get(key)?.get(runningTurnId);
  return running ?? turns.get(key);
}

let runningTurnIdReader: ((chat: EditorChat) => string | undefined) | null =
  null;

/**
 * Main installs how to read the user message a chat's provider session is
 * running (`getProviderTurnUserMessageId`), for callers outside the editor's
 * own tool runtime.
 */
export function setChatRunningTurnReader(
  reader: ((chat: EditorChat) => string | undefined) | null,
): void {
  runningTurnIdReader = reader;
}

/**
 * The identity of the turn a Pipeline Editor chat's provider is running, so
 * a question it asks is the turn's owner's (phase 01f3b); undefined for every
 * other chat, and for an editor chat with no bound turn.
 */
export function askingPipelineEditorTurn(
  chat: EditorChat,
): WorkflowTurnIdentity | undefined {
  if (chat.projectId !== PIPELINE_EDITOR_PROJECT_ID) return undefined;
  return runningPipelineEditorTurn(chat, runningTurnIdReader?.(chat));
}

/** Tests start from no bound turn. */
export function resetPipelineEditorTurnsForTesting(): void {
  turns.clear();
  recentTurns.clear();
  runningTurnIdReader = null;
}
