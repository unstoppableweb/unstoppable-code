/**
 * Turn on for a new Bot's start options (CAN-10619, B4a of CAN-10611): the
 * one writer of what the setup's step 4 chose, over existing authorities.
 *
 * - Schedule: the Schedules tab's own writes. A template's routine exists
 *   off and held (`bot-template`, CAN-10492); turning it on is
 *   `automations:update { id, enabled: true }`, which main treats as the
 *   person's own editor and so releases the hold. CAN-10514: it names the
 *   revision of the routine the step showed when Turn on or Try again was
 *   pressed (`reviewed`), never one kept from an earlier press; main
 *   refuses it when that routine changed since. A Bot with no routine to
 *   turn on gets a new chat routine through `automations:create`.
 * - Triggers: `saveDesktopBotTriggerChange`, the Triggers tab's route, only
 *   while `canopy-desktop-bot-triggers` is on, read when Turn on runs. Main
 *   refuses a save while it is off as well.
 * - Telegram (CAN-10623): Answer Telegram messages through the Triggers
 *   tab's own save (`bots.saveSettings` `answersTelegram`), a part of its
 *   own, under the same switch.
 * - Each part is set-state: its payload is planned once, from a fresh read,
 *   and kept on the result under `start:<botId>:<part>:<attempt>`. A retry
 *   re-sends that identical payload for the failed parts only. Neither
 *   authority takes a key, so a replay is safe because every write sets a
 *   state; the create alone isn't, and a retry looks for the routine a lost
 *   reply may have created before it creates again.
 * - Nothing throws: each part answers ok, skipped or failed.
 */
import { BotsWriteRefusedError } from '@canopy/app-core';
import type {
  AutomationCreateRequest,
  AutomationMutationResponse,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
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

/** The authorities Turn on writes through, and the reads it plans from. */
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
  /** Read each time Turn on runs, never cached. */
  readonly triggersEnabled: () => boolean;
  /** The Bot's Answer Telegram messages, as main stores it. */
  readonly readAnswersTelegram: (botId: BotId) => Promise<boolean>;
  /** Saves it; resolves to the value main saved. */
  readonly saveAnswersTelegram: (
    botId: BotId,
    answersTelegram: boolean,
  ) => Promise<boolean>;
}

/** A Bot's stored triggers and the template it records, as main read them. */
export interface BotTriggersRead {
  readonly triggers: BotTriggerSettings;
  readonly createdFromTemplate: BotTemplateProvenance | null;
}

export interface BotStartRequest {
  readonly botId: BotId;
  /** The Bot's name, for Linear's default label. */
  readonly botName: string;
  readonly choice: BotStartChoice;
  /** Names this Turn on; a changed choice is a new attempt. */
  readonly attempt: string;
  /** What a new routine runs, when the Bot has no routine to turn on. */
  readonly newRoutine: { readonly name: string; readonly prompt: string };
  /**
   * CAN-10514: the held routine the step showed with its prompt, and the
   * stored revision it read, as of this press. Its turn-on names that
   * revision; Try again replaces it with the step's current one.
   */
  readonly reviewed?: { readonly id: string; readonly revision: string };
}

export type BotStartOutcome =
  | { readonly kind: 'ok' }
  /** Nothing to do: not chosen, or the triggers switch is off. */
  | { readonly kind: 'skipped' }
  | {
      readonly kind: 'failed';
      /**
       * `unknown`: no answer, so the write may have landed. `not_applied`:
       * the writes answered, but what main saved isn't what was chosen.
       */
      readonly reason: 'refused' | 'unknown' | 'unreadable' | 'not_applied';
      /** Main's own words for a refused schedule write. */
      readonly message?: string;
    };

export type BotStartSchedulePlan =
  | {
      readonly op: 'update';
      readonly id: string;
      readonly enabled: boolean;
      /** A new cron expression, or null to keep the routine's own. */
      readonly expression: string | null;
    }
  | { readonly op: 'create'; readonly request: AutomationCreateRequest };

/**
 * A create this setup sent whose routine no read has found yet: main may
 * have saved it (`automations:create` answers `ok: false` for a lost
 * daemon reply too). It is never sent again; a read that finds it adopts it.
 */
export interface BotStartPendingCreate {
  readonly name: string;
  readonly expression: string;
  /** The Bot's routine ids before the create. */
  readonly before: readonly string[];
}

export interface BotStartPart<Plan> {
  readonly key: string;
  /** Null until a read let it be planned, or when nothing needed writing. */
  readonly plan: Plan | null;
  readonly outcome: BotStartOutcome;
}

export interface BotStartResult {
  readonly request: BotStartRequest;
  readonly schedule: BotStartPart<BotStartSchedulePlan>;
  readonly triggers: BotStartPart<readonly BotTriggerChange[]>;
  /** Answer Telegram messages; the plan is the value to store. */
  readonly telegram: BotStartPart<boolean>;
  /** The setup's one routine, once known (Rule 1: one per setup). */
  readonly routineId: string | null;
  readonly pendingCreate: BotStartPendingCreate | null;
}

/** What an earlier attempt knew of the setup's routine. */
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
  return (
    row.status.kind === 'on' || row.status.kind === 'waiting-for-usage-limit'
  );
}

/** A template's routine, off and held until the person turns it on. */
export function isHeldTemplate(row: BotScheduleRow): boolean {
  return row.status.kind === 'held' && row.status.hold === 'bot-template';
}

/**
 * The setup's one routine in main's rows (Rule 1): the earlier attempt's;
 * else its pending create once it landed (new since, same name and cron);
 * else, before the setup touched any, the template's held one.
 */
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
    // Off: the setup's routine turns off; a held one stays held.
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

/**
 * CAN-10514: the revision comes from this press's `reviewed`, not the kept
 * plan, so a Try again never re-sends a revision main refused.
 */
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

/** Whether `row` is the routine as chosen: on with the cron, or off. */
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

/**
 * Sends one schedule write and reports ok only when what main saved (its
 * answer's record, else a fresh read of `id`) is the chosen state.
 */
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
      // A create answered `ok: false` may still have been saved.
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
  /** Try again's stored update, re-sent unchanged; null plans afresh. */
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
    // Skipped without a read only while this setup wrote no routine: before
    // any start a template's routines are held, so nothing is on.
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
      // Never a second create: a pending one is only adopted once it lands.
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

/** Each source's chosen events, in the order each source lists them. */
function chosenEvents(
  choice: BotStartChoice,
  source: BotTriggerSource,
): readonly string[] {
  const kinds: readonly string[] = BOT_TRIGGER_EVENT_KINDS[source];
  const ticked = choice.triggersOn ? (choice.triggers[source] ?? []) : [];
  return kinds.filter((kind) => ticked.includes(kind));
}

/**
 * How a source not set up is set up, as the Triggers tab's Turn on does:
 * `setUpWith` only when main will apply it (the Bot's template suggests
 * exactly these events), else `setUp` (every event on, Linear with the
 * Bot's default label), after which each unticked event is turned off.
 */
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

/** The changes that make the read triggers exactly the chosen events. */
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

/** Whether saved triggers are exactly the chosen sources and events. */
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
    // The switch is read now: off, nothing is written (main refuses it
    // too). The outcome still comes from what main holds (Rule 2).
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
    // Each save answers every trigger as stored; the last answer is checked.
    for (const next of plan)
      saved = await ports.saveTriggerChange(request.botId, next);
    saved ??= (await ports.readTriggers(request.botId)).triggers;
    if (!triggersMatchChoice(request.choice, saved))
      // Main saved something else (it ignored a change, or another window
      // changed them): Try again plans afresh from a new read.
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

/** Telegram is chosen only under When something happens. */
function telegramChosen(choice: BotStartChoice): boolean {
  return choice.triggersOn && choice.answersTelegram === true;
}

/**
 * Answer Telegram messages (CAN-10623), set-state like the other parts: the
 * value is planned once from a read, and Try again re-sends it unchanged.
 * Every outcome is main's stored value against the choice (Rule 2).
 */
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
    // Off, nothing is written: it sits with the triggers under one switch.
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
    // Main saved something else: Try again plans afresh from a new read.
    if (saved !== plan)
      return {
        key,
        plan: null,
        outcome: { kind: 'failed', reason: 'not_applied' },
      };
    // Saved as chosen; an unticked Telegram this turned off is ok too.
    return { key, plan, outcome: OK };
  } catch (error: unknown) {
    reportClientAppError(error);
    return { key, plan, outcome: failure(error) };
  }
}

/**
 * Turns on what `request.choice` chose. `earlier` is this setup's last
 * start, whose routine a changed choice acts on instead of adding another.
 */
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

/**
 * Re-sends only the failed parts of `result`, each with its own payload.
 * `reviewed` is what the step shows now (CAN-10514): a held routine's
 * turn-on names that revision, never the earlier press's.
 */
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
