import { BotsWriteRefusedError } from '@canopy/app-core';
import type {
  AutomationCreateRequest,
  AutomationMutationResponse,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  botScheduleIsOn,
  botScheduleRow,
  type BotScheduleRow,
} from '@canopy/protocol/bots/bot-schedules';
import {
  isBotTriggerChangeSuggested,
  type BotTemplateProvenance,
} from '@canopy/protocol/bots/bot-templates';
import {
  BOT_TRIGGER_EVENT_KINDS,
  BOT_TRIGGER_SOURCES,
  BotTriggerChangeSchema,
  applyBotTriggerChange,
  defaultBotTriggerLabel,
  type BotTriggerChange,
  type BotTriggerSettings,
  type BotTriggerSource,
} from '@canopy/protocol/bots/bot-triggers';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { BotStartChoice } from '@canopy/ui-app/bots';

export interface BotStartPorts {
  readonly readSchedules: (botId: BotId) => Promise<readonly BotScheduleRow[]>;
  readonly updateSchedule: (request: {
    readonly id: string;
    readonly enabled: boolean;
    readonly expression: string | null;
    readonly reviewedRevision?: string;
  }) => Promise<AutomationMutationResponse>;
  readonly createSchedule: (
    request: AutomationCreateRequest,
  ) => Promise<AutomationMutationResponse>;
  readonly readTriggers: (botId: BotId) => Promise<BotTriggersRead>;
  readonly saveTriggerChange: (
    botId: BotId,
    change: BotTriggerChange,
  ) => Promise<BotTriggerSettings>;
  readonly triggersEnabled: () => boolean;
  readonly readAnswersTelegram: (botId: BotId) => Promise<boolean>;
  readonly saveAnswersTelegram: (
    botId: BotId,
    answersTelegram: boolean,
  ) => Promise<boolean>;
}

export interface BotTriggersRead {
  readonly triggers: BotTriggerSettings;
  readonly createdFromTemplate: BotTemplateProvenance | null;
}

export interface BotStartRequest {
  readonly botId: BotId;
  readonly botName: string;
  readonly choice: BotStartChoice;
  readonly attempt: string;
  readonly newRoutine: { readonly name: string; readonly prompt: string };
  readonly reviewed?: { readonly id: string; readonly revision: string };
}

export type BotStartOutcome =
  | { readonly kind: 'ok' }
  | { readonly kind: 'skipped' }
  | {
      readonly kind: 'failed';
      readonly reason: 'refused' | 'unknown' | 'unreadable' | 'not_applied';
      readonly message?: string;
    };

export type BotStartSchedulePlan =
  | {
      readonly op: 'update';
      readonly id: string;
      readonly enabled: boolean;
      readonly expression: string | null;
    }
  | { readonly op: 'create'; readonly request: AutomationCreateRequest };

export interface BotStartPendingCreate {
  readonly name: string;
  readonly expression: string;
  readonly before: readonly string[];
}

export interface BotStartPart<Plan> {
  readonly key: string;
  readonly plan: Plan | null;
  readonly outcome: BotStartOutcome;
}

export interface BotStartResult {
  readonly request: BotStartRequest;
  readonly schedule: BotStartPart<BotStartSchedulePlan>;
  readonly triggers: BotStartPart<readonly BotTriggerChange[]>;
  readonly telegram: BotStartPart<boolean>;
  readonly routineId: string | null;
  readonly pendingCreate: BotStartPendingCreate | null;
}

type RoutineMemory = Pick<BotStartResult, 'routineId' | 'pendingCreate'>;

const NO_ROUTINE: RoutineMemory = { routineId: null, pendingCreate: null };

const OK: BotStartOutcome = { kind: 'ok' };
const SKIPPED: BotStartOutcome = { kind: 'skipped' };

function partKey(request: BotStartRequest, part: string): string {
  return `start:${request.botId}:${part}:${request.attempt}`;
}

function failure(error: unknown): BotStartOutcome {
  return {
    kind: 'failed',
    reason: error instanceof BotsWriteRefusedError ? 'refused' : 'unknown',
  };
}

function isOn(row: BotScheduleRow): boolean {
  return botScheduleIsOn(row.status);
}

export function isHeldTemplate(row: BotScheduleRow): boolean {
  return row.status.kind === 'held' && row.status.hold === 'bot-template';
}

function resolveRoutine(
  rows: readonly BotScheduleRow[],
  { routineId, pendingCreate }: RoutineMemory,
): BotScheduleRow | undefined {
  if (routineId !== null) return rows.find((row) => row.id === routineId);
  if (pendingCreate !== null)
    return rows.find(
      (row) =>
        !pendingCreate.before.includes(row.id) &&
        row.name === pendingCreate.name &&
        row.schedule.kind === 'cron' &&
        row.schedule.expression === pendingCreate.expression,
    );
  return rows.find(isHeldTemplate);
}

function planSchedule(
  request: BotStartRequest,
  target: BotScheduleRow | undefined,
): BotStartSchedulePlan | null {
  const { choice } = request;
  if (!choice.scheduleOn || choice.schedule === null) {
    return target !== undefined && isOn(target)
      ? { op: 'update', id: target.id, enabled: false, expression: null }
      : null;
  }
  if (target !== undefined) {
    const same =
      target.schedule.kind === 'cron' &&
      target.schedule.expression === choice.schedule;
    return same && isOn(target)
      ? null
      : {
          op: 'update',
          id: target.id,
          enabled: true,
          expression: same ? null : choice.schedule,
        };
  }
  return {
    op: 'create',
    request: {
      name: request.newRoutine.name,
      schedule: {
        kind: 'cron',
        expression: choice.schedule,
        timezone: 'local',
      },
      action: {
        type: 'app_advisor_prompt',
        botId: request.botId,
        prompt: request.newRoutine.prompt,
      },
      enabled: true,
    },
  };
}

function sendUpdate(
  request: BotStartRequest,
  ports: BotStartPorts,
  update: Extract<BotStartSchedulePlan, { op: 'update' }>,
): Promise<AutomationMutationResponse> {
  const { id, enabled, expression } = update;
  const { reviewed } = request;
  return ports.updateSchedule({
    id,
    enabled,
    expression,
    ...(reviewed?.id === id ? { reviewedRevision: reviewed.revision } : {}),
  });
}

function routineApplied(
  row: BotScheduleRow | undefined,
  enabled: boolean,
  expression: string | null,
): boolean {
  if (row === undefined || isOn(row) !== enabled) return false;
  return (
    expression === null ||
    (row.schedule.kind === 'cron' && row.schedule.expression === expression)
  );
}

async function sendSchedule(
  request: BotStartRequest,
  ports: BotStartPorts,
  send: () => Promise<AutomationMutationResponse>,
  id: string | null,
  enabled: boolean,
): Promise<{ readonly outcome: BotStartOutcome; readonly id: string | null }> {
  const response = await send();
  if (!response.ok)
    return {
      outcome: {
        kind: 'failed',
        reason: id === null ? 'unknown' : 'refused',
        message: response.error,
      },
      id,
    };
  const savedId = response.activity?.id ?? id;
  const row =
    response.activity === undefined
      ? (await ports.readSchedules(request.botId)).find(
          (entry) => entry.id === savedId,
        )
      : botScheduleRow(response.activity, new Date());
  const expression = enabled ? request.choice.schedule : null;
  return {
    outcome: routineApplied(row, enabled, expression)
      ? OK
      : { kind: 'failed', reason: 'not_applied' },
    id: savedId,
  };
}

async function runSchedule(
  request: BotStartRequest,
  ports: BotStartPorts,
  earlier: RoutineMemory,
  stored: BotStartSchedulePlan | null,
): Promise<
  { readonly part: BotStartPart<BotStartSchedulePlan> } & RoutineMemory
> {
  const key = partKey(request, 'schedule');
  let { routineId, pendingCreate } = earlier;
  let plan: BotStartSchedulePlan | null =
    stored?.op === 'update' ? stored : null;
  const done = (
    outcome: BotStartOutcome,
  ): { readonly part: BotStartPart<BotStartSchedulePlan> } & RoutineMemory => ({
    part: { key, plan, outcome },
    routineId,
    pendingCreate,
  });
  try {
    const wanted =
      request.choice.scheduleOn && request.choice.schedule !== null;
    if (!wanted && routineId === null && pendingCreate === null)
      return done(SKIPPED);
    let rows: readonly BotScheduleRow[] = [];
    if (plan === null) {
      try {
        rows = await ports.readSchedules(request.botId);
      } catch (error: unknown) {
        reportClientAppError(error);
        return done({ kind: 'failed', reason: 'unreadable' });
      }
      const target = resolveRoutine(rows, { routineId, pendingCreate });
      if (target === undefined && pendingCreate !== null)
        return done({ kind: 'failed', reason: 'unknown' });
      const ours = target !== undefined && !isHeldTemplate(target);
      if (ours) {
        routineId = target.id;
        pendingCreate = null;
      }
      plan = planSchedule(request, target);
      if (plan === null) return done(wanted || ours ? OK : SKIPPED);
    }
    if (plan.op === 'update') {
      const update = plan;
      routineId = update.id;
      pendingCreate = null;
      const sent = await sendSchedule(
        request,
        ports,
        () => sendUpdate(request, ports, update),
        update.id,
        update.enabled,
      );
      return done(sent.outcome);
    }
    const create = plan.request;
    if (create.schedule.kind === 'cron')
      pendingCreate = {
        name: create.name,
        expression: create.schedule.expression,
        before: rows.map((row) => row.id),
      };
    const sent = await sendSchedule(
      request,
      ports,
      () => ports.createSchedule(create),
      null,
      true,
    );
    if (sent.id !== null) {
      routineId = sent.id;
      pendingCreate = null;
    }
    return done(sent.outcome);
  } catch (error: unknown) {
    reportClientAppError(error);
    return done(failure(error));
  }
}

function change(value: unknown): BotTriggerChange {
  return BotTriggerChangeSchema.parse(value);
}

function eventOn(
  events: Readonly<Record<string, boolean>>,
  kind: string,
): boolean {
  return events[kind] === true;
}

function chosenEvents(
  choice: BotStartChoice,
  source: BotTriggerSource,
): readonly string[] {
  const kinds: readonly string[] = BOT_TRIGGER_EVENT_KINDS[source];
  const ticked = choice.triggersOn ? (choice.triggers[source] ?? []) : [];
  return kinds.filter((kind) => ticked.includes(kind));
}

function setUpChange(
  source: BotTriggerSource,
  events: readonly string[],
  botName: string,
  provenance: BotTemplateProvenance | null,
): BotTriggerChange {
  const label = defaultBotTriggerLabel(botName);
  if (source === 'linear' || source === 'github') {
    const exact = change(
      source === 'linear'
        ? { op: 'setUpWith', source, events, label }
        : { op: 'setUpWith', source, events },
    );
    if (isBotTriggerChangeSuggested(provenance, exact)) return exact;
  }
  return change(
    source === 'linear'
      ? { op: 'setUp', source, label }
      : { op: 'setUp', source },
  );
}

export function planTriggerChanges(
  request: Pick<BotStartRequest, 'botName' | 'choice'>,
  read: BotTriggersRead,
): readonly BotTriggerChange[] {
  const changes: BotTriggerChange[] = [];
  const now = new Date().toISOString();
  let settings = read.triggers;
  for (const source of BOT_TRIGGER_SOURCES) {
    const wanted = chosenEvents(request.choice, source);
    if (wanted.length === 0) {
      if (settings[source] !== null)
        changes.push(change({ op: 'remove', source }));
      continue;
    }
    if (settings[source] === null) {
      const setUp = setUpChange(
        source,
        wanted,
        request.botName,
        read.createdFromTemplate,
      );
      changes.push(setUp);
      settings = applyBotTriggerChange(settings, setUp, now);
    }
    const events = settings[source]?.events ?? {};
    for (const kind of BOT_TRIGGER_EVENT_KINDS[source]) {
      const on = wanted.includes(kind);
      if (eventOn(events, kind) !== on)
        changes.push(change({ op: 'setEvent', source, kind, on }));
    }
  }
  return changes;
}

export function triggersMatchChoice(
  choice: BotStartChoice,
  saved: BotTriggerSettings,
): boolean {
  return BOT_TRIGGER_SOURCES.every((source) => {
    const wanted = chosenEvents(choice, source);
    const stored = saved[source];
    if (stored === null) return wanted.length === 0;
    return (
      wanted.length > 0 &&
      BOT_TRIGGER_EVENT_KINDS[source].every(
        (kind) => eventOn(stored.events, kind) === wanted.includes(kind),
      )
    );
  });
}

async function runTriggers(
  request: BotStartRequest,
  ports: BotStartPorts,
  earlier: BotStartPart<readonly BotTriggerChange[]> | null,
): Promise<BotStartPart<readonly BotTriggerChange[]>> {
  const key = partKey(request, 'triggers');
  let plan = earlier?.plan ?? null;
  try {
    if (!ports.triggersEnabled()) {
      const held = (await ports.readTriggers(request.botId)).triggers;
      const outcome: BotStartOutcome = BOT_TRIGGER_SOURCES.every(
        (source) => held[source] === null,
      )
        ? SKIPPED
        : triggersMatchChoice(request.choice, held)
          ? OK
          : { kind: 'failed', reason: 'refused' };
      return { key, plan, outcome };
    }
    let saved: BotTriggerSettings | null = null;
    if (plan === null) {
      let read: BotTriggersRead;
      try {
        read = await ports.readTriggers(request.botId);
      } catch (error: unknown) {
        reportClientAppError(error);
        return { key, plan, outcome: { kind: 'failed', reason: 'unreadable' } };
      }
      plan = planTriggerChanges(request, read);
      saved = read.triggers;
    }
    for (const next of plan)
      saved = await ports.saveTriggerChange(request.botId, next);
    saved ??= (await ports.readTriggers(request.botId)).triggers;
    if (!triggersMatchChoice(request.choice, saved))
      return {
        key,
        plan: null,
        outcome: { kind: 'failed', reason: 'not_applied' },
      };
    return {
      key,
      plan,
      outcome: plan.length === 0 && !request.choice.triggersOn ? SKIPPED : OK,
    };
  } catch (error: unknown) {
    reportClientAppError(error);
    return { key, plan, outcome: failure(error) };
  }
}

function telegramChosen(choice: BotStartChoice): boolean {
  return choice.triggersOn && choice.answersTelegram === true;
}

async function runTelegram(
  request: BotStartRequest,
  ports: BotStartPorts,
  earlier: BotStartPart<boolean> | null,
): Promise<BotStartPart<boolean>> {
  const key = partKey(request, 'telegram');
  const wanted = telegramChosen(request.choice);
  let plan = earlier?.plan ?? null;
  const settled = (stored: boolean): BotStartOutcome =>
    stored !== wanted
      ? { kind: 'failed', reason: 'not_applied' }
      : wanted
        ? OK
        : SKIPPED;
  try {
    if (!ports.triggersEnabled())
      return {
        key,
        plan,
        outcome: settled(await ports.readAnswersTelegram(request.botId)),
      };
    if (plan === null) {
      let stored: boolean;
      try {
        stored = await ports.readAnswersTelegram(request.botId);
      } catch (error: unknown) {
        reportClientAppError(error);
        return { key, plan, outcome: { kind: 'failed', reason: 'unreadable' } };
      }
      if (stored === wanted) return { key, plan, outcome: settled(stored) };
      plan = wanted;
    }
    const saved = await ports.saveAnswersTelegram(request.botId, plan);
    if (saved !== plan)
      return {
        key,
        plan: null,
        outcome: { kind: 'failed', reason: 'not_applied' },
      };
    return { key, plan, outcome: OK };
  } catch (error: unknown) {
    reportClientAppError(error);
    return { key, plan, outcome: failure(error) };
  }
}

export async function applyBotStart(
  request: BotStartRequest,
  ports: BotStartPorts,
  earlier: BotStartResult | null = null,
): Promise<BotStartResult> {
  const [schedule, triggers, telegram] = await Promise.all([
    runSchedule(request, ports, earlier ?? NO_ROUTINE, null),
    runTriggers(request, ports, null),
    runTelegram(request, ports, null),
  ]);
  return {
    request,
    schedule: schedule.part,
    triggers,
    telegram,
    routineId: schedule.routineId,
    pendingCreate: schedule.pendingCreate,
  };
}

function failed(part: BotStartPart<unknown>): boolean {
  return part.outcome.kind === 'failed';
}

export function botStartFailed(result: BotStartResult): boolean {
  return (
    failed(result.schedule) ||
    failed(result.triggers) ||
    failed(result.telegram)
  );
}

export async function retryBotStart(
  result: BotStartResult,
  ports: BotStartPorts,
  reviewed?: BotStartRequest['reviewed'],
): Promise<BotStartResult> {
  const { botId, botName, choice, attempt, newRoutine } = result.request;
  const request: BotStartRequest = {
    botId,
    botName,
    choice,
    attempt,
    newRoutine,
    ...(reviewed === undefined ? {} : { reviewed }),
  };
  const [schedule, triggers, telegram] = await Promise.all([
    failed(result.schedule)
      ? runSchedule(request, ports, result, result.schedule.plan)
      : {
          part: result.schedule,
          routineId: result.routineId,
          pendingCreate: result.pendingCreate,
        },
    failed(result.triggers)
      ? runTriggers(request, ports, result.triggers)
      : result.triggers,
    failed(result.telegram)
      ? runTelegram(request, ports, result.telegram)
      : result.telegram,
  ]);
  return {
    request,
    schedule: schedule.part,
    triggers,
    telegram,
    routineId: schedule.routineId,
    pendingCreate: schedule.pendingCreate,
  };
}
