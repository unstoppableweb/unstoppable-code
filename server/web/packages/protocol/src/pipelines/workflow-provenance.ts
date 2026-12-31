import { botIdForProjectId, isBotId, type BotId } from '../chat-targets';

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
  readonly pipelineId?: string;
  readonly previousPipelineId?: string;
  readonly sourceRef?: string;
  readonly at: string;
}

export interface WorkflowProvenanceLog {
  readonly events: readonly WorkflowProvenanceEvent[];
  readonly dropped?: number;
}

export interface WorkflowProvenanceAuthor {
  readonly actor: WorkflowActor;
  readonly via: WorkflowProvenanceVia;
  readonly sourceRef?: string;
}

export const WORKFLOW_PROVENANCE_RETAINED_EVENTS = 50;

export const PERSON_WORKFLOW_ACTOR: WorkflowActor = { kind: 'person' };

const PAIRED_DEVICE_SOURCE = 'paired-device';

export const PAIRED_DEVICE_AUTHOR: WorkflowProvenanceAuthor = {
  actor: PERSON_WORKFLOW_ACTOR,
  via: 'remote_control',
  sourceRef: PAIRED_DEVICE_SOURCE,
};

export function createdFromPairedDevice(
  log: WorkflowProvenanceLog | undefined,
): boolean {
  return (
    log?.events.some(
      (event) =>
        event.change === 'created' &&
        event.via === PAIRED_DEVICE_AUTHOR.via &&
        event.sourceRef === PAIRED_DEVICE_SOURCE,
    ) ?? false
  );
}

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

export const WORKFLOW_CREATED_BY_FILTERS = [
  'me',
  'person',
  'any_agent',
] as const;

export type WorkflowCreatedByFilter =
  (typeof WORKFLOW_CREATED_BY_FILTERS)[number];

export function workflowProvenanceMaker(
  log: WorkflowProvenanceLog | undefined,
): WorkflowActor | undefined {
  return log?.events.find(
    (event) => event.change === 'created' && !isMigrationActor(event.actor),
  )?.actor;
}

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

export interface WorkflowChangedByRow {
  readonly by: Exclude<WorkflowCreatedByRow, { kind: 'person' | 'system' }>;
  readonly at: string;
}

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

export interface WorkflowHistoryChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly title: string | null;
}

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

export interface WorkflowHistoryEntry {
  readonly change: WorkflowChange;
  readonly actor: WorkflowHistoryActor;
  readonly at: string;
  readonly schedule?: {
    readonly scheduleId: string;
    readonly removed: boolean;
  };
}

export interface WorkflowHistoryView {
  readonly pipelineId: string;
  readonly entries: readonly WorkflowHistoryEntry[];
  readonly dropped: number;
}
