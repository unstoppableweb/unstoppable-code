import { z } from 'zod';
import {
  RemoteIpcChannelUnauthorizedError,
  UnsupportedOperationError,
} from '@canopy/ipc-canopy-client';
import {
  isHostedExpectedCreatedAt,
  isHostedName,
} from '@canopy/protocol/remote-control/channels';
import { SIDEBAR_ITEM_GROUP_COLORS } from '@canopy/protocol/sidebar';
import {
  deterministicCloudWriteId,
  readCloudWriteReceiptProgress,
  writeCloudWriteReceiptProgress,
} from '../../cloud-write-receipts';
import {
  HostedChannelRefusedError,
  type HostedChatCommandReply,
  type HostedToolSession,
} from '../../remotes/direct/hosted-tool-client';
import type { ResolvedRemote } from '../../remotes/types';
import type { ServerAuthorizedToolContext } from '../../types';
import type {
  RemoteWriteCommandResult,
  RemoteWriteCommandStepInput,
} from './remote-write';
import { openDirectSession } from './target';

/**
 * Write steps for a remote reached directly (CAN-5985). Each step is one call
 * on the computer, recorded in the tool's write receipt before it is sent:
 *
 * - A completed step returns its saved reply and is never sent again.
 * - A step sent without a definite answer (the connection dropped, or the
 *   computer failed mid-call) stays unknown for good: it is never replayed,
 *   here or through Portal.
 * - A step the computer definitely refused may be retried under a new attempt
 *   when the caller allows it, as Portal steps are.
 * - Progress a Portal session started is never continued directly.
 *
 * Step payloads keep their Portal command types and field names, so saved
 * receipts still verify; this file maps them to channel arguments once
 * (`workspaceId` or `projectLocalId` becomes the channel's `projectId`,
 * `chatId` becomes the command's `tabId`).
 *
 * Void channels report no outcome. A void step other than the queue steps
 * settles applied with `{ok: true}` once the call resolves; a handler that
 * throws reads as unknown (see `settleError`), so routes pre-check every known
 * refusal from a live read before sending.
 *
 * Queue steps (`portal.chat.queue.cancel`, `.edit`, `.force`): the computer
 * resolves these, or refuses one it didn't apply (CAN-8532), so the step confirms the change
 * with a live `session.snapshot` re-read of the chat on the same session, and
 * the receipt saves the confirmed outcome; a retry replays it and never reads
 * a queue that has moved on. The saved response is a
 * {@link DirectQueueStepResponse}:
 *
 * - cancel or force, entry gone: applied, `{ok: true, entry: 'gone'}`;
 * - edit, entry queued with the requested text: applied,
 *   `{ok: true, entry: 'edited'}`;
 * - otherwise, or when the computer refused, a delivered refusal,
 *   `{ok: false, entry: 'queued' | 'gone'}`;
 * - a failed re-read: unknown, the step stays submitted for good; after a
 *   refusal, a delivered refusal `{ok: false, entry: 'unknown'}`.
 *
 * An edit the computer refuses because it would run with that computer's own
 * trust (`input.remote_edit_refused`, CAN-8585) also saves
 * `refusal: 'remote_edit_refused'`, which routes report as final (CAN-8717).
 *
 * An entry the computer sent on its own between the route's pre-read and the
 * step also reads as gone; the re-read cannot tell the two apart.
 *
 * Archive steps (CAN-7446): `portal.chat.close_tab` sends `chat.archive_tab`
 * and settles through the chat reply. `portal.worktree.archive` and
 * `portal.work_entry.delete` archive a task as locked, keeping its branch.
 * Their handlers throw on a refusal, so they settle with
 * {@link settleArchiveStep}:
 *
 * - `success: true` (worktree) or a resolved reply (Work Entry): applied,
 *   `{ok: true}`;
 * - `remote_channel_unavailable`: a delivered refusal with a `null` response,
 *   which routes read as an older computer;
 * - a local refusal: undelivered;
 * - any other error, or `success: false`: a live `session.snapshot` re-read on
 *   the same session. Task gone: applied. Task listed: a delivered refusal,
 *   {@link DirectArchiveStepResponse} `{ok: false, task: 'present'}`. A failed
 *   re-read, or one that doesn't list the task's project: unknown.
 *
 * Nothing from the computer's error or reply text is saved: it can carry host
 * paths.
 */

const DIRECT_STEPS_KEY = 'directSteps';

const stepSchema = z.strictObject({
  status: z.enum(['submitted', 'completed', 'failed']),
  attempt: z.number().int().min(0),
  commandId: z.string().min(1).max(256),
  response: z.unknown().optional(),
  /** Saved only as `false`, for a refusal that never reached the computer. */
  delivered: z.literal(false).optional(),
});
type DirectStep = z.infer<typeof stepSchema>;

// Strict: a field the direct call cannot carry refuses the step rather than
// being dropped on the way to the computer.
const createTabPayload = z.strictObject({
  projectId: z.string().min(1),
  worktreeId: z.string().min(1),
  chatId: z.string().min(1),
  model: z.string().min(1).optional(),
  planMode: z.boolean().optional(),
});
const sendPayload = z.strictObject({
  projectId: z.string().min(1),
  worktreeId: z.string().min(1),
  chatId: z.string().min(1),
  userMessageId: z.string().min(1),
  text: z.string().min(1),
  planMode: z.boolean().optional(),
  model: z.string().min(1).optional(),
});
const worktreeCreatePayload = z.strictObject({
  workspaceId: z.string().min(1),
  baseBranch: z.string().min(1).optional(),
});
const cancelTurnPayload = z.strictObject({
  projectId: z.string().min(1),
  worktreeId: z.string().min(1),
  chatId: z.string().min(1),
  turnId: z.string().min(1),
});
const answerPayload = z.strictObject({
  projectId: z.string().min(1),
  worktreeId: z.string().min(1),
  chatId: z.string().min(1),
  requestId: z.string().min(1),
  answers: z
    .array(
      z.strictObject({
        questionId: z.string().min(1).optional(),
        question: z.string().min(1),
        selectedOptions: z.array(z.string().min(1)),
        freeformText: z.string().optional(),
      }),
    )
    .min(1),
});
const standaloneCreatePayload = z.strictObject({
  projectLocalId: z.string().min(1),
  chatId: z.string().min(1),
});

const id = z.string().min(1).max(256);
const selectionList = <T extends z.ZodTypeAny>(entry: T) =>
  z.array(entry).max(100);
const pluginSelections = z.strictObject({
  collectionIds: selectionList(id),
  skillRefs: selectionList(z.strictObject({ sourceId: id, skillName: id })),
  pluginRefs: selectionList(
    z.strictObject({ marketplaceId: id, pluginName: id }),
  ),
  mcpServerRefs: selectionList(
    z.strictObject({ serverId: id, configId: id }),
  ).optional(),
});
const createTabWithPluginsPayload = createTabPayload.extend({
  pluginSelections: pluginSelections.optional(),
});
const worktreeAddress = { workspaceId: id, worktreeId: id };
// Exactly one field per step; a payload with two matches no branch.
const worktreeUpdatePayload = z.union([
  z.strictObject({ ...worktreeAddress, label: z.string().min(1).nullable() }),
  z.strictObject({ ...worktreeAddress, hidden: z.boolean() }),
  z.strictObject({ ...worktreeAddress, trackedBaseBranch: z.string().min(1) }),
]);
const workEntryUpdatePayload = z.strictObject({
  projectLocalId: id,
  entryId: id,
  title: z.string().min(1).nullable(),
});
const workspaceScope = z.strictObject({ workspaceLocalId: id });
const moveItemPayload = z.strictObject({
  scope: workspaceScope,
  itemId: id,
  groupId: z.string().startsWith('grp-').max(256).nullable(),
});
const createGroupPayload = z.strictObject({
  scope: workspaceScope,
  itemId: id,
  name: z.string().trim().refine(isHostedName),
  color: z.enum(SIDEBAR_ITEM_GROUP_COLORS).optional(),
});
const hookAddress = { projectId: id, worktreeId: id };
const hookPausePayload = z.union([
  z.strictObject({ ...hookAddress, hookKey: id }),
  z.strictObject({ ...hookAddress, all: z.literal(true) }),
]);
const chatAddress = { projectId: id, worktreeId: id, chatId: id };
const queueEntryPayload = z.strictObject({ ...chatAddress, entryId: id });
const queueEditPayload = queueEntryPayload.extend({ text: z.string().min(1) });
const queueSteerPayload = queueEntryPayload.extend({
  entryRevision: z.number().int().nonnegative().optional(),
});
const setModelPayload = z.union([
  z.strictObject({
    ...chatAddress,
    model: id,
    providerType: id,
    executionHarness: id.optional(),
    selectionMode: z.literal('manual'),
  }),
  z.strictObject({ ...chatAddress, selectionMode: z.literal('auto') }),
]);
const setThinkingLevelPayload = z.strictObject({
  ...chatAddress,
  thinkingLevel: id,
});
const setFastModePayload = z.strictObject({
  ...chatAddress,
  fastMode: z.boolean(),
});
const setPlanModePayload = z.strictObject({
  ...chatAddress,
  planMode: z.boolean(),
});
const setPluginSelectionsPayload = z.strictObject({
  ...chatAddress,
  selections: pluginSelections,
});

const worktreeArchivePayload = z.strictObject({
  workspaceId: id,
  worktreeId: id,
  workspaceKind: z.enum(['single-repo', 'multi-repo']),
  expectedCreatedAt: z.string().refine(isHostedExpectedCreatedAt).optional(),
});
const workEntryArchivePayload = z.strictObject({
  projectLocalId: id,
  entryId: id,
  archive: z.literal(true),
});
const closeTabPayload = z.strictObject(chatAddress);

/** What a task archive step saved when it was refused; see the module comment. */
export type DirectArchiveStepResponse =
  | { ok: true }
  | { ok: false; task: 'present' };

/** What a queue step saved; see the module comment. */
export type DirectQueueStepResponse =
  | { ok: true; entry: 'gone' | 'edited' }
  | (QueueRefusal & { ok: false; entry: 'queued' | 'gone' | 'unknown' });

/** The refusal code a queue step keeps; `{}` for a changed entry. */
type QueueRefusal = { refusal?: 'remote_edit_refused' };

/** What one direct call settled to. */
export type Dispatched =
  | { kind: 'applied'; response: unknown }
  | { kind: 'refused'; delivered: boolean; response: unknown }
  | { kind: 'unknown' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

/**
 * Only failures known to have stopped before the computer acted are refusals;
 * a dropped connection or a failure inside the computer is unknown.
 */
function settleError(error: unknown): Dispatched {
  if (
    error instanceof HostedChannelRefusedError ||
    error instanceof RemoteIpcChannelUnauthorizedError ||
    error instanceof UnsupportedOperationError
  ) {
    return { kind: 'refused', delivered: false, response: null };
  }
  if (hasCode(error, 'remote_channel_unavailable')) {
    return { kind: 'refused', delivered: true, response: null };
  }
  return { kind: 'unknown' };
}

function chatReply(reply: HostedChatCommandReply): Dispatched {
  return reply.outcome === 'applied' || reply.outcome === 'already_applied'
    ? { kind: 'applied', response: reply }
    : { kind: 'refused', delivered: true, response: reply };
}

const VOID_APPLIED: Dispatched = { kind: 'applied', response: { ok: true } };

type QueueEntryPayload = z.infer<typeof queueEntryPayload>;

/**
 * The queued entry's text after a queue step, from a live re-read of the
 * chat: `null` when the entry is gone. Throws when the chat cannot be read,
 * which settles the step unknown.
 */
async function rereadQueuedText(
  session: HostedToolSession,
  payload: QueueEntryPayload,
): Promise<string | null> {
  const state = await session.client.query('session.snapshot', {
    workspaceLocalId: payload.projectId,
    worktreeLocalId: payload.worktreeId,
    includeChatSummaries: true,
  });
  const chat = state.chatSummaries.find(
    (summary) => summary.chatId === payload.chatId,
  );
  let rows = chat?.queuedMessages;
  if (chat === undefined) {
    // A Work Entry's chat is standalone, and a workspace-targeted snapshot
    // leaves standalone chats out; read it the way the pre-read does.
    const overview = await session.client.query('session.snapshot', {
      standaloneChatLocalId: payload.chatId,
    });
    const standalone = overview.standaloneChats.find(
      (candidate) =>
        candidate.localId === payload.chatId &&
        candidate.projectLocalId === payload.projectId,
    );
    if (standalone === undefined) {
      throw new Error('The chat is missing from the queue re-read.');
    }
    rows = standalone.queuedMessages;
  }
  const entry = (rows ?? []).find((row) => row.id === payload.entryId);
  return entry === undefined ? null : entry.text;
}

/**
 * A queue call that resolves is settled by the re-read. One the computer
 * refused (CAN-8532) didn't apply: it settles refused, with the re-read
 * only saying where the entry is. Any other failure may come after the
 * entry left the queue, where the re-read can't tell a failed step from an
 * applied one, so it settles as it would without one.
 */
async function queueCall(
  session: HostedToolSession,
  payload: QueueEntryPayload,
  editedText: string | null,
  call: () => Promise<void>,
): Promise<Dispatched> {
  try {
    await call();
  } catch (error) {
    const refusal = queueRefusal(error);
    if (refusal === null) return settleError(error);
    return confirmQueueStep(session, payload, editedText, refusal);
  }
  return confirmQueueStep(session, payload, editedText, null);
}

/** A refusal from the computer, with its code; null for any other failure. */
function queueRefusal(error: unknown): QueueRefusal | null {
  if (hasCode(error, 'input.remote_edit_refused'))
    return { refusal: 'remote_edit_refused' };
  return hasCode(error, 'external.state_changed') ? {} : null;
}

/** Settles a queue step from its re-read; see the module comment. */
async function confirmQueueStep(
  session: HostedToolSession,
  payload: QueueEntryPayload,
  editedText: string | null,
  refusedByComputer: QueueRefusal | null,
): Promise<Dispatched> {
  let text: string | null;
  try {
    text = await rereadQueuedText(session, payload);
  } catch {
    // A refusal stands without knowing where the entry is.
    const unread: DirectQueueStepResponse = {
      ok: false,
      entry: 'unknown',
      ...refusedByComputer,
    };
    return refusedByComputer
      ? { kind: 'refused', delivered: true, response: unread }
      : { kind: 'unknown' };
  }
  const confirmed: DirectQueueStepResponse | null = refusedByComputer
    ? null
    : editedText === null
      ? text === null
        ? { ok: true, entry: 'gone' }
        : null
      : text === editedText
        ? { ok: true, entry: 'edited' }
        : null;
  if (confirmed !== null) return { kind: 'applied', response: confirmed };
  const refused: DirectQueueStepResponse = {
    ok: false,
    entry: text === null ? 'gone' : 'queued',
    ...refusedByComputer,
  };
  return { kind: 'refused', delivered: true, response: refused };
}

type ArchivedTask =
  | { kind: 'worktree'; projectId: string; worktreeId: string }
  | { kind: 'work_entry'; projectId: string; entryId: string };

/**
 * Whether the task is still listed, from a live re-read on the same session:
 * `null` when the re-read fails or doesn't list the task's project, so it
 * can't vouch for the task's absence.
 */
async function taskStillListed(
  session: HostedToolSession,
  task: ArchivedTask,
): Promise<boolean | null> {
  try {
    if (task.kind === 'worktree') {
      const state = await session.client.query('session.snapshot', {
        workspaceLocalId: task.projectId,
      });
      if (!state.workspaces.some((row) => row.localId === task.projectId))
        return null;
      return state.worktrees.some(
        (row) =>
          row.localId === task.worktreeId &&
          row.workspaceLocalId === task.projectId,
      );
    }
    // A workspace-targeted snapshot leaves standalone chats out, so read the
    // overview, which lists every Work Entry's chats. A Work Entry is listed
    // only through its chats, so one without chats reads as gone. The
    // connected task reads find Work Entries the same way, so no route can
    // target a Work Entry that has none.
    const state = await session.client.query('session.snapshot', {});
    if (
      !state.workspaces.some((row) => row.localId === task.projectId) &&
      !state.chatProjects.some((row) => row.localId === task.projectId)
    )
      return null;
    return state.standaloneChats.some(
      (row) =>
        row.projectLocalId === task.projectId &&
        (row.workEntryId ?? row.localId) === task.entryId,
    );
  } catch {
    return null;
  }
}

/** Settles a task archive step; see the module comment. */
async function settleArchiveStep(
  session: HostedToolSession,
  task: ArchivedTask,
  archive: () => Promise<boolean>,
): Promise<Dispatched> {
  try {
    if (await archive()) return VOID_APPLIED;
  } catch (error) {
    if (error instanceof z.ZodError) throw error;
    const settled = settleError(error);
    if (settled.kind === 'refused') return settled;
  }
  const listed = await taskStillListed(session, task);
  if (listed === null) return { kind: 'unknown' };
  if (!listed) return VOID_APPLIED;
  const refused: DirectArchiveStepResponse = { ok: false, task: 'present' };
  return { kind: 'refused', delivered: true, response: refused };
}

function chatTarget(
  commandId: string,
  payload: { projectId: string; worktreeId: string },
) {
  return {
    commandId,
    projectId: payload.projectId,
    worktreeId: payload.worktreeId,
  };
}

/** Sends one step's command; the Portal command type names the effect. */
export async function sendDirectWriteCommand(
  session: HostedToolSession,
  input: RemoteWriteCommandStepInput,
  commandId: string,
): Promise<Dispatched> {
  try {
    switch (input.type) {
      case 'portal.chat.create_tab': {
        const payload = createTabWithPluginsPayload.parse(input.payload);
        return chatReply(
          await session.chat.createTab(
            {
              commandId,
              projectId: payload.projectId,
              worktreeId: payload.worktreeId,
            },
            {
              chatId: payload.chatId,
              ...(payload.model === undefined ? {} : { model: payload.model }),
              ...(payload.planMode === undefined
                ? {}
                : { planMode: payload.planMode }),
              ...(payload.pluginSelections === undefined
                ? {}
                : { pluginSelections: payload.pluginSelections }),
            },
          ),
        );
      }
      case 'portal.chat.send': {
        const payload = sendPayload.parse(input.payload);
        return chatReply(
          await session.chat.sendMessage(
            {
              commandId,
              projectId: payload.projectId,
              worktreeId: payload.worktreeId,
            },
            {
              chatId: payload.chatId,
              userMessageId: payload.userMessageId,
              text: payload.text,
              ...(payload.model === undefined ? {} : { model: payload.model }),
              ...(payload.planMode === undefined
                ? {}
                : { planMode: payload.planMode }),
            },
          ),
        );
      }
      case 'portal.chat.cancel_turn': {
        // Stops only the named turn; `turn_not_active` when it already ended.
        const payload = cancelTurnPayload.parse(input.payload);
        const outcome = await session.host.stopTurn(
          { projectId: payload.projectId, worktreeId: payload.worktreeId },
          { chatId: payload.chatId, turnId: payload.turnId },
        );
        return { kind: 'applied', response: { ok: true, outcome } };
      }
      case 'portal.chat.answer_question': {
        const payload = answerPayload.parse(input.payload);
        return chatReply(
          await session.chat.answerQuestion(
            {
              commandId,
              projectId: payload.projectId,
              worktreeId: payload.worktreeId,
            },
            {
              chatId: payload.chatId,
              questionId: payload.requestId,
              answers: payload.answers,
            },
          ),
        );
      }
      case 'portal.standalone_chat.create': {
        // Entry only: unlike the Portal command, this creates no chat and
        // returns no chatId. The caller records the entry, then runs a
        // separate chat-create step, so a refusal or disconnect there cannot
        // lose this ID.
        const payload = standaloneCreatePayload.parse(input.payload);
        const entryId = await session.host.createWorkEntry(
          payload.projectLocalId,
        );
        return {
          kind: 'applied',
          response: {
            ok: true,
            projectLocalId: payload.projectLocalId,
            workEntryId: entryId,
          },
        };
      }
      case 'portal.worktree.create': {
        const payload = worktreeCreatePayload.parse(input.payload);
        return {
          kind: 'applied',
          response: await session.client.command('worktree.create', {
            workspaceId: payload.workspaceId,
            ...(payload.baseBranch === undefined
              ? {}
              : { baseBranch: payload.baseBranch }),
          }),
        };
      }
      case 'portal.worktree.update': {
        const payload = worktreeUpdatePayload.parse(input.payload);
        const worktree = {
          projectId: payload.workspaceId,
          worktreeId: payload.worktreeId,
        };
        if ('label' in payload) {
          await session.host.setWorktreeLabel(worktree, payload.label);
        } else if ('hidden' in payload) {
          await session.host.setWorktreeHidden(worktree, payload.hidden);
        } else {
          await session.host.setTrackedBaseBranch(
            worktree,
            payload.trackedBaseBranch,
          );
        }
        return VOID_APPLIED;
      }
      case 'portal.work_entry.update': {
        const payload = workEntryUpdatePayload.parse(input.payload);
        await session.host.updateWorkEntryTitle(
          { projectId: payload.projectLocalId, entryId: payload.entryId },
          payload.title,
        );
        return VOID_APPLIED;
      }
      case 'portal.sidebar.item_groups.move_item': {
        const payload = moveItemPayload.parse(input.payload);
        await session.host.moveGroupItem({
          workspaceLocalId: payload.scope.workspaceLocalId,
          itemId: payload.itemId,
          groupId: payload.groupId,
        });
        return VOID_APPLIED;
      }
      case 'portal.sidebar.item_groups.create': {
        // A reply that fails validation arrives after the group exists, so
        // it rejects with a malformed-reply error and settles unknown: a
        // retry never creates a second group.
        const payload = createGroupPayload.parse(input.payload);
        const group = await session.host.createGroup({
          workspaceLocalId: payload.scope.workspaceLocalId,
          itemId: payload.itemId,
          name: payload.name,
          ...(payload.color === undefined ? {} : { color: payload.color }),
        });
        return { kind: 'applied', response: { ok: true, groupId: group.id } };
      }
      case 'portal.hook.pause':
      case 'portal.hook.resume': {
        const payload = hookPausePayload.parse(input.payload);
        const reply = await session.host.changeHookPause(
          { projectId: payload.projectId, worktreeId: payload.worktreeId },
          {
            kind: input.type === 'portal.hook.pause' ? 'pause' : 'resume',
            ...('hookKey' in payload
              ? { hookKey: payload.hookKey }
              : { all: true }),
          },
        );
        return reply.ok
          ? { kind: 'applied', response: reply }
          : { kind: 'refused', delivered: true, response: reply };
      }
      case 'portal.chat.queue.cancel': {
        const payload = queueEntryPayload.parse(input.payload);
        return await queueCall(session, payload, null, () =>
          session.host.cancelQueued(payload),
        );
      }
      case 'portal.chat.queue.force': {
        const payload = queueEntryPayload.parse(input.payload);
        return await queueCall(session, payload, null, () =>
          session.host.forceQueued(payload),
        );
      }
      case 'portal.chat.queue.edit': {
        const payload = queueEditPayload.parse(input.payload);
        const entry = {
          projectId: payload.projectId,
          worktreeId: payload.worktreeId,
          chatId: payload.chatId,
          entryId: payload.entryId,
        };
        return await queueCall(session, entry, payload.text, () =>
          session.host.editQueued(entry, payload.text),
        );
      }
      case 'portal.chat.queue.steer': {
        const payload = queueSteerPayload.parse(input.payload);
        return chatReply(
          await session.chat.steerQueued(chatTarget(commandId, payload), {
            chatId: payload.chatId,
            queuedMessageId: payload.entryId,
            ...(payload.entryRevision === undefined
              ? {}
              : { queuedMessageRevision: payload.entryRevision }),
          }),
        );
      }
      case 'portal.chat.set_model': {
        const payload = setModelPayload.parse(input.payload);
        const target = chatTarget(commandId, payload);
        if (payload.selectionMode === 'auto') {
          return chatReply(
            await session.chat.patchTabSettings(target, {
              chatId: payload.chatId,
              patch: { modelSelectionMode: 'auto' },
            }),
          );
        }
        return chatReply(
          await session.chat.setModel(target, {
            chatId: payload.chatId,
            model: payload.model,
            providerType: payload.providerType,
            ...(payload.executionHarness === undefined
              ? {}
              : { executionHarness: payload.executionHarness }),
          }),
        );
      }
      case 'portal.chat.set_thinking_level': {
        const payload = setThinkingLevelPayload.parse(input.payload);
        return chatReply(
          await session.chat.patchTabSettings(chatTarget(commandId, payload), {
            chatId: payload.chatId,
            patch: { modelConfig: { thinkingLevel: payload.thinkingLevel } },
          }),
        );
      }
      case 'portal.chat.set_fast_mode': {
        const payload = setFastModePayload.parse(input.payload);
        return chatReply(
          await session.chat.patchTabSettings(chatTarget(commandId, payload), {
            chatId: payload.chatId,
            patch: { modelConfig: { fastMode: payload.fastMode } },
          }),
        );
      }
      case 'portal.chat.set_plan_mode': {
        const payload = setPlanModePayload.parse(input.payload);
        return chatReply(
          await session.chat.patchTabSettings(chatTarget(commandId, payload), {
            chatId: payload.chatId,
            patch: { planMode: payload.planMode },
          }),
        );
      }
      case 'portal.chat.set_plugin_selections': {
        const payload = setPluginSelectionsPayload.parse(input.payload);
        return chatReply(
          await session.chat.patchTabSettings(chatTarget(commandId, payload), {
            chatId: payload.chatId,
            patch: { pluginSelections: payload.selections },
          }),
        );
      }
      case 'portal.chat.close_tab': {
        const payload = closeTabPayload.parse(input.payload);
        return chatReply(
          await session.chat.archiveTab(chatTarget(commandId, payload), {
            chatId: payload.chatId,
          }),
        );
      }
      case 'portal.worktree.archive': {
        const payload = worktreeArchivePayload.parse(input.payload);
        const worktree = {
          projectId: payload.workspaceId,
          worktreeId: payload.worktreeId,
        };
        return await settleArchiveStep(
          session,
          { kind: 'worktree', ...worktree },
          async () =>
            (
              await session.host.archiveWorktree(worktree, {
                kind: payload.workspaceKind,
                ...(payload.expectedCreatedAt === undefined
                  ? {}
                  : { expectedCreatedAt: payload.expectedCreatedAt }),
              })
            ).success,
        );
      }
      case 'portal.work_entry.delete': {
        const payload = workEntryArchivePayload.parse(input.payload);
        const entry = {
          projectId: payload.projectLocalId,
          entryId: payload.entryId,
        };
        return await settleArchiveStep(
          session,
          { kind: 'work_entry', ...entry },
          async () => {
            await session.host.archiveWorkEntry(entry);
            return true;
          },
        );
      }
      default:
        // No direct mapping, including a saved Portal-era
        // `portal.sidebar.item_groups.assign_named`: refused before anything
        // reached the computer.
        return { kind: 'refused', delivered: false, response: null };
    }
  } catch (error) {
    // A payload the direct call cannot carry never left the server.
    if (error instanceof z.ZodError) {
      return { kind: 'refused', delivered: false, response: null };
    }
    return settleError(error);
  }
}

export async function runDirectWriteStep(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  input: RemoteWriteCommandStepInput,
): Promise<RemoteWriteCommandResult> {
  const receipt = {
    toolName: input.toolName,
    operationKey: input.operationKey,
    claimToken: input.claimToken,
  };
  const raw = await readCloudWriteReceiptProgress(context, receipt);
  const progress: Record<string, unknown> = isRecord(raw) ? { ...raw } : {};
  const remoteControlSteps = progress.steps;
  if (
    isRecord(remoteControlSteps) &&
    Object.keys(remoteControlSteps).length > 0
  ) {
    // Started through Portal: its outcome is Portal's to reconcile.
    return {
      kind: 'pending',
      commandId: '',
      attempt: 0,
      delivered: true,
      sessionChanged: true,
    };
  }
  const steps: Record<string, unknown> = isRecord(progress[DIRECT_STEPS_KEY])
    ? { ...progress[DIRECT_STEPS_KEY] }
    : {};
  const save = async (step: DirectStep): Promise<void> => {
    steps[input.stepKey] = step;
    await writeCloudWriteReceiptProgress(context, {
      ...receipt,
      progress: { ...progress, [DIRECT_STEPS_KEY]: steps },
    });
  };

  const parsed =
    steps[input.stepKey] === undefined
      ? null
      : stepSchema.safeParse(steps[input.stepKey]);
  if (parsed !== null && !parsed.success) {
    throw new Error('Host write receipt progress is invalid.');
  }
  const existing = parsed?.data ?? null;
  if (existing?.status === 'completed') {
    return {
      kind: 'completed',
      commandId: existing.commandId,
      attempt: existing.attempt,
      response: existing.response ?? null,
    };
  }
  if (existing?.status === 'submitted') {
    return {
      kind: 'pending',
      commandId: existing.commandId,
      attempt: existing.attempt,
      delivered: true,
      outcomeUnknown: true,
    };
  }
  if (existing?.status === 'failed' && input.retryFailedAttempts !== true) {
    return {
      kind: 'failed',
      commandId: existing.commandId,
      attempt: existing.attempt,
      delivered: existing.delivered ?? true,
      response: existing.response ?? null,
    };
  }
  const attempt = existing === null ? 0 : existing.attempt + 1;
  const commandId = deterministicCloudWriteId(context, {
    toolName: input.toolName,
    operationKey: input.operationKey,
    purpose: `direct-command:${input.stepKey}:attempt:${attempt}`,
  });

  const opened = await openDirectSession(remote);
  if (!opened.ok) {
    await save({ status: 'failed', attempt, commandId, delivered: false });
    return {
      kind: 'failed',
      commandId,
      attempt,
      delivered: false,
      response: null,
    };
  }
  // Claim the step durably before the computer can act on it, so a crash
  // after sending reads as unknown, never as unsent.
  await save({ status: 'submitted', attempt, commandId });
  const settled = await sendDirectWriteCommand(
    opened.session,
    input,
    commandId,
  );
  switch (settled.kind) {
    case 'applied':
      await save({
        status: 'completed',
        attempt,
        commandId,
        response: settled.response,
      });
      return {
        kind: 'completed',
        commandId,
        attempt,
        response: settled.response,
      };
    case 'refused':
      await save({
        status: 'failed',
        attempt,
        commandId,
        response: settled.response,
        ...(settled.delivered ? {} : { delivered: false as const }),
      });
      return {
        kind: 'failed',
        commandId,
        attempt,
        delivered: settled.delivered,
        response: settled.response,
      };
    case 'unknown':
      return {
        kind: 'pending',
        commandId,
        attempt,
        delivered: true,
        outcomeUnknown: true,
      };
  }
}

/** Whether a receipt's progress has direct steps a Portal path must not replay. */
export function hasDirectWriteProgress(progress: unknown): boolean {
  if (!isRecord(progress)) return false;
  const steps = progress[DIRECT_STEPS_KEY];
  return isRecord(steps) && Object.keys(steps).length > 0;
}
