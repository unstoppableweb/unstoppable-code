import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { isEgressHeldTriggerKind } from '@canopy/protocol/bots/bot-triggers';
import type { WorkerAgentTurnScope } from '@canopy/protocol/canopy-core';
import { isSlackAmbientMessageId } from '@canopy/protocol/remote-control/channels';
import { readAutoResumeMetadata } from '@canopy/protocol/remote-control/shell';

/*
 * Who started a turn of a chat outside a Bot's project (CAN-10760 R7a), for
 * the daemon's Bot gate. Read from the chat's own stored state at each tool
 * call, as Electron main's turn origins are (bot-mode-origins.ts), so a Bot's
 * message steered into a person's turn counts from then on. Narrower than
 * main's: only inputs known to carry no Bot make a turn `ordinary`. A Bot's
 * is `bot`, and anything else, an automation, hook or watcher with no set, an
 * unmarked agent's message or a state that cannot be read, is `unknown`.
 *
 * A `hook` message stays unknown, where main's rule would read the chat's
 * Bots (CAN-10760): the daemon stores neither who sent it nor the Bots main
 * knew of, so an unmarked one proves nothing here. It counts as soon as the
 * send stores a set, an empty one included.
 */
export type DaemonTurnStarter = 'ordinary' | 'bot' | 'unknown';

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type ChatTab = ChatState['tabsFile']['tabs'][number];

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;

/** The Bots a stored set names; `unmarked` when the input carries no set. */
function setStarter(value: unknown): DaemonTurnStarter | 'unmarked' {
  const parsed = parseBotModeOrigins(value);
  if (parsed.kind === 'none') return 'unmarked';
  if (parsed.kind === 'garbled') return 'unknown';
  return parsed.origins.length === 0 ? 'ordinary' : 'bot';
}

/** One stored request of an input-delivery row. */
function requestStarter(request: unknown): DaemonTurnStarter {
  if (typeof request !== 'object' || request === null) return 'unknown';
  const provenance = field(request, 'agentSenderProvenance');
  if (field(field(provenance, 'sender'), 'kind') === 'bot') return 'bot';
  const sets = [
    setStarter(field(request, 'botModeOrigins')),
    setStarter(field(provenance, 'botModeOrigins')),
  ];
  if (sets.includes('bot')) return 'bot';
  if (
    sets.includes('unknown') ||
    isEgressHeldTriggerKind(field(field(request, 'watcherFired'), 'kind')) ||
    field(request, 'watcherPartSnapshots') !== undefined
  )
    return 'unknown';
  if (sets.includes('ordinary')) return 'ordinary';
  const source = field(request, 'initiationSource');
  const persons = source === undefined || source === 'user';
  const unmarked = [
    'agentSent',
    'agentSenderProvenance',
    'watcherFired',
    'watcherDeliveryId',
    'managedDelegationDeliveryId',
    'delegationNoticeBatchId',
    'internalRow',
  ].every((key) => field(request, key) === undefined);
  return persons && unmarked ? 'ordinary' : 'unknown';
}

/** A stored user message. `resumes`: the turn it resumes is read as well. */
function messageStarter(
  message: ChatTab['messages'][number],
  resumes: boolean,
): DaemonTurnStarter {
  if (message.role !== 'user') return 'unknown';
  const set = setStarter(message.botModeOrigins);
  if (set !== 'unmarked') return set;
  const source = message.userMessageSource;
  return message.agentSent === undefined &&
    message.watcherFired === undefined &&
    (source === 'human' || (source === 'auto_resume' && resumes))
    ? 'ordinary'
    : 'unknown';
}

/** Whether the stored input `id` is a resume, by its message or its request. */
function isResume(tab: ChatTab, id: string): boolean {
  const message = tab.messages.find((each) => each.id === id);
  if (message) return message.userMessageSource === 'auto_resume';
  const row = tab.inputDelivery?.rows.find((each) => each.id === id);
  return field(row?.payload, 'autoResume') !== undefined;
}

/**
 * The turns a resume names: the one its own record says it resumes (a usage
 * limit or sign-in Resume), and each interrupted turn that names it.
 */
function resumedBy(tab: ChatTab, id: string): string[] {
  const message = tab.messages.find((each) => each.id === id);
  const row = tab.inputDelivery?.rows.find((each) => each.id === id);
  const named = [message?.autoResume, field(row?.payload, 'autoResume')]
    .map((resume) => readAutoResumeMetadata(resume)?.resumesUserMessageId)
    .filter((anchor) => anchor !== undefined);
  const interrupted = Object.entries(tab.interruptedTurns ?? {})
    .filter(([, entry]) => entry.resumedBy === id)
    .map(([interruptedId]) => interruptedId);
  return [...new Set([...named, ...interrupted])];
}

/**
 * Whether every link of a resume ends at a turn that is no resume. One that
 * names no turn, or only itself in a circle, says nobody started it. A turn
 * that is not in this chat ends the walk; the caller reads it and refuses.
 */
function reachesStart(
  tab: ChatTab,
  id: string,
  seen: ReadonlySet<string> = new Set(),
): boolean {
  if (!isResume(tab, id)) return true;
  if (seen.has(id)) return false;
  const links = resumedBy(tab, id);
  const next = new Set([...seen, id]);
  return (
    links.length > 0 && links.every((link) => reachesStart(tab, link, next))
  );
}

/** The turn's inputs: its message, the steers it took and what it resumed. */
function turnInputs(tab: ChatTab, messageId: string): ReadonlySet<string> {
  const ids = new Set([messageId]);
  for (let size = 0; size !== ids.size; ) {
    size = ids.size;
    for (const id of [...ids])
      for (const resumed of resumedBy(tab, id)) ids.add(resumed);
    for (const inputs of Object.values(tab.rootTurnInputIds ?? {}))
      if (inputs.some((id) => ids.has(id)))
        for (const id of inputs) ids.add(id);
    for (const row of tab.inputDelivery?.rows ?? [])
      if (
        row.attempts.some(
          ({ rootUserMessageId }) =>
            rootUserMessageId !== undefined && ids.has(rootUserMessageId),
        )
      )
        ids.add(row.id);
  }
  return ids;
}

export function chatTurnStarter(
  tab: ChatTab | undefined,
  messageId: string,
): DaemonTurnStarter {
  if (!tab || tab.kind === 'file') return 'unknown';
  const starters: DaemonTurnStarter[] = [];
  for (const id of turnInputs(tab, messageId)) {
    if (isSlackAmbientMessageId(id)) return 'unknown';
    const message = tab.messages.find((each) => each.id === id);
    const row = tab.inputDelivery?.rows.find((each) => each.id === id);
    if (!message && !row) return 'unknown';
    const resumes = reachesStart(tab, id);
    if (message) starters.push(messageStarter(message, resumes));
    else if (!resumes) starters.push('unknown');
    if (row)
      starters.push(
        requestStarter(row.payload),
        ...row.attempts.flatMap(({ payloadSnapshot }) =>
          payloadSnapshot === undefined
            ? []
            : [requestStarter(payloadSnapshot)],
        ),
      );
  }
  if (starters.includes('bot')) return 'bot';
  return starters.every((starter) => starter === 'ordinary')
    ? 'ordinary'
    : 'unknown';
}

/** Reads the turn's starter now; any failed read is `unknown`. */
export function createDaemonTurnStarterReader(
  getRepository: () => Pick<ChatStateV2Repository, 'getState'> | undefined,
): (
  scope: WorkerAgentTurnScope,
  messageId: string,
) => Promise<DaemonTurnStarter> {
  return async ({ workspaceId, worktreeId, chatId }, messageId) => {
    try {
      const state = await getRepository()?.getState(
        { projectId: workspaceId, worktreeId },
        { chatIds: [chatId] },
      );
      return chatTurnStarter(
        state?.tabsFile.tabs.find((tab) => tab.id === chatId),
        messageId,
      );
    } catch {
      return 'unknown';
    }
  };
}
