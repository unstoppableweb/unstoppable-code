/**
 * Workflow provenance (BOTS-17): an append-only log of which person, Bot or
 * agent created or changed a workflow (a user pipeline's local metadata) or a
 * schedule (an automation record). It sits next to the admission marker
 * (`agentAuthor`) and never decides admission; a person's save clears the
 * marker but never the log.
 *
 * The log is host-local. It is never written into pipeline YAML, never sent
 * with a share, export or capability package, and never accepted from a
 * request body: the host derives every actor from its trusted caller context.
 * Copies start a fresh log. Host-built installs use `system: install`.
 *
 * Browser-safe: no Node, Electron or server imports.
 */
import { botIdForProjectId, isBotId, type BotId } from '../chat-targets';

/** The chat an agent wrote from, as the host recorded it. */
export interface WorkflowProvenanceChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type WorkflowSystemReason = 'migration' | 'conversion' | 'install';

export type WorkflowActor =
  | { readonly kind: 'person' }
  | {
      readonly kind: 'bot';
      readonly botId: BotId;
      readonly chat: WorkflowProvenanceChat;
    }
  | {
      readonly kind: 'agent';
      readonly chat: WorkflowProvenanceChat;
      /** A delegate's agent ID, when a delegate made the change. */
      readonly agentId?: string;
    }
  | {
      readonly kind: 'workflow_assistant';
      readonly chat: WorkflowProvenanceChat;
    }
  | { readonly kind: 'web_mcp'; readonly clientName: string }
  | { readonly kind: 'system'; readonly reason: WorkflowSystemReason };

export const WORKFLOW_CHANGES = [
  'created',
  'edited',
  'renamed',
  'schedule_added',
  'schedule_changed',
  'schedule_switched_on',
  'schedule_switched_off',
  'schedule_removed',
  /** A person's save cleared the agent marker (CAN-6065). */
  'made_yours',
] as const;

export type WorkflowChange = (typeof WORKFLOW_CHANGES)[number];

export const WORKFLOW_PROVENANCE_VIAS = [
  'desktop',
  'remote_control',
  'web_mcp',
  'agent_tool',
] as const;

export type WorkflowProvenanceVia = (typeof WORKFLOW_PROVENANCE_VIAS)[number];

export interface WorkflowProvenanceEvent {
  readonly change: WorkflowChange;
  readonly actor: WorkflowActor;
  readonly via: WorkflowProvenanceVia;
  /** The local user workflow a schedule targeted at this write. */
  readonly pipelineId?: string;
  readonly previousPipelineId?: string;
  /** The share a person installed through the editor. */
  readonly sourceRef?: string;
  /** ISO 8601 time the host recorded the change. */
  readonly at: string;
}

/** The stored log: events oldest first, and how many were dropped. */
export interface WorkflowProvenanceLog {
  readonly events: readonly WorkflowProvenanceEvent[];
  /** Events dropped by the retention bound, never negative. */
  readonly dropped?: number;
}

/**
 * Who makes a write and how it reached the host. Hosts build it from their
 * trusted caller context only; no request field can supply it.
 */
export interface WorkflowProvenanceAuthor {
  readonly actor: WorkflowActor;
  readonly via: WorkflowProvenanceVia;
  readonly sourceRef?: string;
}

/**
 * D11: the workflow, and each of its schedules, keeps its anchor events
 * (the migration marker and the maker) and its
 * latest {@link WORKFLOW_PROVENANCE_RETAINED_EVENTS} other events.
 */
export const WORKFLOW_PROVENANCE_RETAINED_EVENTS = 50;

export const PERSON_WORKFLOW_ACTOR: WorkflowActor = { kind: 'person' };

/**
 * The actor for an agent chat: a Bot when the chat's project is a Bot's
 * project (through {@link botIdForProjectId}), else a project agent.
 */
export function workflowActorForChat(
  chat: WorkflowProvenanceChat,
  options: { readonly agentId?: string } = {},
): WorkflowActor {
  const address: WorkflowProvenanceChat = {
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
  };
  const botId = botIdForProjectId(address.projectId);
  if (botId !== null) return { kind: 'bot', botId, chat: address };
  return options.agentId
    ? { kind: 'agent', chat: address, agentId: options.agentId }
    : { kind: 'agent', chat: address };
}

/** One event, stamped now unless `at` is given. */
export function workflowProvenanceEvent(
  change: WorkflowChange,
  author: WorkflowProvenanceAuthor,
  options: {
    readonly pipelineId?: string;
    readonly previousPipelineId?: string;
    readonly at?: string;
  } = {},
): WorkflowProvenanceEvent {
  return {
    change,
    actor: author.actor,
    via: author.via,
    ...(author.sourceRef ? { sourceRef: author.sourceRef } : {}),
    ...(options.pipelineId ? { pipelineId: options.pipelineId } : {}),
    ...(options.previousPipelineId
      ? { previousPipelineId: options.previousPipelineId }
      : {}),
    at: options.at ?? new Date().toISOString(),
  };
}

/** Keep each creation anchor and the most recent changes to this record. */
function boundWorkflowProvenanceLog(
  log: WorkflowProvenanceLog,
): WorkflowProvenanceLog {
  const migration = log.events.findIndex(
    (event) => event.change === 'created' && isMigrationActor(event.actor),
  );
  const maker = log.events.findIndex(
    (event) => event.change === 'created' && !isMigrationActor(event.actor),
  );
  const anchorCount = Number(migration >= 0) + Number(maker >= 0);
  const excess = Math.max(
    0,
    log.events.length - anchorCount - WORKFLOW_PROVENANCE_RETAINED_EVENTS,
  );
  let remaining = excess;
  const events = log.events.filter((_, index) => {
    if (index === migration || index === maker || remaining === 0) return true;
    remaining -= 1;
    return false;
  });
  const dropped = Math.min(
    Number.MAX_SAFE_INTEGER,
    (log.dropped ?? 0) + excess,
  );
  return { events, ...(dropped > 0 ? { dropped } : {}) };
}

/** Appends one event to `log` (absent starts a new log) and applies the bound. */
export function appendWorkflowProvenanceEvent(
  log: WorkflowProvenanceLog | undefined,
  event: WorkflowProvenanceEvent,
): WorkflowProvenanceLog {
  return boundWorkflowProvenanceLog({
    events: [...(log?.events ?? []), event],
    ...(log?.dropped ? { dropped: log.dropped } : {}),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function normalizeChat(value: unknown): WorkflowProvenanceChat | undefined {
  if (!isRecord(value)) return undefined;
  const projectId = nonEmptyString(value.projectId);
  const worktreeId = nonEmptyString(value.worktreeId);
  const chatId = nonEmptyString(value.chatId);
  return projectId && worktreeId && chatId
    ? { projectId, worktreeId, chatId }
    : undefined;
}

const SYSTEM_REASONS: readonly WorkflowSystemReason[] = [
  'migration',
  'conversion',
  'install',
];

function normalizeActor(value: unknown): WorkflowActor | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.kind) {
    case 'person':
      return PERSON_WORKFLOW_ACTOR;
    case 'bot': {
      const chat = normalizeChat(value.chat);
      const botId = nonEmptyString(value.botId);
      // The Bot ID must be the one its chat's project stands for.
      return chat &&
        botId &&
        isBotId(botId) &&
        botIdForProjectId(chat.projectId) === botId
        ? { kind: 'bot', botId, chat }
        : undefined;
    }
    case 'agent': {
      const chat = normalizeChat(value.chat);
      if (!chat) return undefined;
      const agentId = nonEmptyString(value.agentId);
      return agentId
        ? { kind: 'agent', chat, agentId }
        : { kind: 'agent', chat };
    }
    case 'workflow_assistant': {
      const chat = normalizeChat(value.chat);
      return chat ? { kind: 'workflow_assistant', chat } : undefined;
    }
    case 'web_mcp': {
      const clientName = nonEmptyString(value.clientName);
      return clientName ? { kind: 'web_mcp', clientName } : undefined;
    }
    case 'system': {
      const reason = SYSTEM_REASONS.find((entry) => entry === value.reason);
      return reason ? { kind: 'system', reason } : undefined;
    }
    default:
      return undefined;
  }
}

export function normalizeWorkflowProvenanceEvent(
  value: unknown,
): WorkflowProvenanceEvent | undefined {
  if (!isRecord(value)) return undefined;
  const change = WORKFLOW_CHANGES.find((entry) => entry === value.change);
  const via = WORKFLOW_PROVENANCE_VIAS.find((entry) => entry === value.via);
  const actor = normalizeActor(value.actor);
  const at = nonEmptyString(value.at);
  if (!change || !via || !actor || !at || Number.isNaN(Date.parse(at)))
    return undefined;
  const sourceRef = nonEmptyString(value.sourceRef);
  const pipelineId = nonEmptyString(value.pipelineId);
  const previousPipelineId = nonEmptyString(value.previousPipelineId);
  return {
    change,
    actor,
    via,
    at,
    ...(sourceRef ? { sourceRef } : {}),
    ...(pipelineId ? { pipelineId } : {}),
    ...(previousPipelineId ? { previousPipelineId } : {}),
  };
}

/**
 * Reads a stored log. Events it can't read are dropped one by one and
 * counted as dropped, so one bad event never loses the rest of the log.
 * Returns `undefined` when `value` is not a log at all.
 */
export function normalizeWorkflowProvenanceLog(
  value: unknown,
): WorkflowProvenanceLog | undefined {
  if (!isRecord(value) || !Array.isArray(value.events)) return undefined;
  const events: WorkflowProvenanceEvent[] = [];
  let unreadable = 0;
  for (const raw of value.events) {
    const event = normalizeWorkflowProvenanceEvent(raw);
    if (event) events.push(event);
    else unreadable += 1;
  }
  const stored =
    typeof value.dropped === 'number' &&
    Number.isSafeInteger(value.dropped) &&
    value.dropped > 0
      ? value.dropped
      : 0;
  return boundWorkflowProvenanceLog({ events, dropped: stored + unreadable });
}

function isMigrationActor(actor: WorkflowActor): boolean {
  return actor.kind === 'system' && actor.reason === 'migration';
}

/**
 * `createdBy` filter values on `pipeline.list` and `automation.list`
 * (BOTS-17 phase 02):
 *
 * - `me`: the maker is the calling chat, or, from a Bot's chat, that Bot.
 * - `person`: the maker is a person.
 * - `any_agent`: the maker is a Bot, a project agent, the Workflow
 *   Assistant or a web MCP client.
 *
 * A record with no log, or whose log's only `created` event is the
 * migration marker, has no known maker: it matches no value and its row
 * has no `createdBy` field. A system maker (an install or conversion)
 * shows as `system` on its row but matches no value either.
 */
export const WORKFLOW_CREATED_BY_FILTERS = [
  'me',
  'person',
  'any_agent',
] as const;

export type WorkflowCreatedByFilter =
  (typeof WORKFLOW_CREATED_BY_FILTERS)[number];

/**
 * Who made the record: the actor of its first `created` event that is not
 * the migration marker, or `undefined` when no maker is known.
 */
export function workflowProvenanceMaker(
  log: WorkflowProvenanceLog | undefined,
): WorkflowActor | undefined {
  return log?.events.find(
    (event) => event.change === 'created' && !isMigrationActor(event.actor),
  )?.actor;
}

/**
 * The maker as a list row shows it: its kind and its Bot ID, chat address,
 * client name or system reason. `undefined` when no maker is known. A host
 * leaves out the chat address when the caller may not read that chat's
 * project.
 */
export type WorkflowCreatedByRow =
  | { readonly kind: 'person' }
  | { readonly kind: 'bot'; readonly botId: BotId }
  | { readonly kind: 'agent'; readonly chat?: WorkflowProvenanceChat }
  | {
      readonly kind: 'workflow_assistant';
      readonly chat?: WorkflowProvenanceChat;
    }
  | { readonly kind: 'web_mcp'; readonly clientName: string }
  | { readonly kind: 'system'; readonly reason: WorkflowSystemReason };

export function workflowCreatedByRow(
  log: WorkflowProvenanceLog | undefined,
): WorkflowCreatedByRow | undefined {
  const maker = workflowProvenanceMaker(log);
  return maker ? workflowActorRow(maker) : undefined;
}

function workflowActorRow(actor: WorkflowActor): WorkflowCreatedByRow {
  switch (actor.kind) {
    case 'person':
      return { kind: 'person' };
    case 'bot':
      return { kind: 'bot', botId: actor.botId };
    case 'agent':
      return { kind: 'agent', chat: { ...actor.chat } };
    case 'workflow_assistant':
      return { kind: 'workflow_assistant', chat: { ...actor.chat } };
    case 'web_mcp':
      return { kind: 'web_mcp', clientName: actor.clientName };
    case 'system':
      return { kind: 'system', reason: actor.reason };
  }
}

/**
 * The latest change to a record when an agent made it (D14): who, as a list
 * row shows a maker, and the host's ISO 8601 time of that change. A Bot, a
 * project agent, the Workflow Assistant and a web MCP client count as
 * agents.
 */
export interface WorkflowChangedByRow {
  readonly by: Exclude<WorkflowCreatedByRow, { kind: 'person' | 'system' }>;
  readonly at: string;
}

/**
 * {@link WorkflowChangedByRow} for the log's latest event, or `undefined`
 * when the log is empty or its latest change was a person's or the
 * system's: a change by the person never shows as an agent's.
 */
export function workflowChangedByRow(
  log: WorkflowProvenanceLog | undefined,
): WorkflowChangedByRow | undefined {
  const events = log?.events ?? [];
  const latest = events[events.length - 1];
  if (latest === undefined) return undefined;
  const by = workflowActorRow(latest.actor);
  return by.kind === 'person' || by.kind === 'system'
    ? undefined
    : { by, at: latest.at };
}

/**
 * Whether a schedule's log names a workflow: one of its changes targeted
 * that workflow, or moved the schedule off it.
 */
export function workflowProvenanceLogNamesPipeline(
  log: WorkflowProvenanceLog,
  pipelineId: string,
): boolean {
  return log.events.some(
    (event) =>
      event.pipelineId === pipelineId ||
      event.previousPipelineId === pipelineId,
  );
}

function sameChat(
  left: WorkflowProvenanceChat,
  right: WorkflowProvenanceChat,
): boolean {
  return (
    left.projectId === right.projectId &&
    left.worktreeId === right.worktreeId &&
    left.chatId === right.chatId
  );
}

/**
 * Whether a record's log matches a `createdBy` filter for the calling chat.
 * `caller` is the host's trusted chat address; with none, `me` matches
 * nothing.
 */
export function workflowProvenanceMatchesCreatedBy(
  log: WorkflowProvenanceLog | undefined,
  filter: WorkflowCreatedByFilter,
  caller: WorkflowProvenanceChat | undefined,
): boolean {
  const maker = workflowProvenanceMaker(log);
  if (!maker) return false;
  switch (filter) {
    case 'person':
      return maker.kind === 'person';
    case 'any_agent':
      return (
        maker.kind === 'bot' ||
        maker.kind === 'agent' ||
        maker.kind === 'workflow_assistant' ||
        maker.kind === 'web_mcp'
      );
    case 'me': {
      if (!caller) return false;
      const callerBot = botIdForProjectId(caller.projectId);
      if (callerBot !== null)
        return maker.kind === 'bot' && maker.botId === callerBot;
      return (
        (maker.kind === 'agent' || maker.kind === 'workflow_assistant') &&
        sameChat(maker.chat, caller)
      );
    }
  }
}

/**
 * A chat in the Workflow page's History (CAN-7409): its address, and its
 * title read from the chat index now. `title` is `null` once the index no
 * longer lists the chat ("a deleted chat", no link). The whole chat is left
 * out when its index could not be read.
 */
export interface WorkflowHistoryChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly title: string | null;
}

/**
 * Who made a History entry, as the desktop window reads it. Bot names come
 * from the registry now (`deleted` for a tombstone); nothing user-visible is
 * copied into the log. A web MCP client's self-reported name is not shown.
 */
export type WorkflowHistoryActor =
  | { readonly kind: 'person' }
  | {
      readonly kind: 'bot';
      readonly botId: BotId;
      readonly name?: string;
      readonly deleted?: true;
      readonly chat?: WorkflowHistoryChat;
    }
  | { readonly kind: 'agent'; readonly chat?: WorkflowHistoryChat }
  | {
      readonly kind: 'workflow_assistant';
      readonly chat?: WorkflowHistoryChat;
    }
  | { readonly kind: 'web_mcp' }
  | { readonly kind: 'system'; readonly reason: WorkflowSystemReason };

/** One change to a workflow or to one of its schedules. */
export interface WorkflowHistoryEntry {
  readonly change: WorkflowChange;
  readonly actor: WorkflowHistoryActor;
  /** ISO 8601 time the host recorded the change. */
  readonly at: string;
  /** The schedule a schedule change was made to. */
  readonly schedule?: {
    readonly scheduleId: string;
    /** The schedule has since been removed. */
    readonly removed: boolean;
  };
}

/**
 * A user workflow's History for the desktop window (CAN-7409): the
 * workflow's log and its schedules' changes to it, newest first. Host-local;
 * never accepted from a request and never sent to another computer.
 */
export interface WorkflowHistoryView {
  readonly pipelineId: string;
  readonly entries: readonly WorkflowHistoryEntry[];
  /** Older changes the retention bound dropped, never negative. */
  readonly dropped: number;
}
