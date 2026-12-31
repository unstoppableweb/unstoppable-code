/**
 * The Migrate into a Bot dialog over a legacy Orchestrator task's row
 * (CAN-9530). The form is New Bot's, prefilled with the task's title. Main's
 * `bots:migrate-legacy-task` does every effect (create, Primary, archive)
 * and journals it per task; this hook writes the handoff text, makes one
 * call at a time, shows main's answer and, once main is done, puts the
 * handoff in the Bot's Primary as a draft. Nothing is sent for the person.
 *
 * Rule 3 (CAN-9556): the dialog only shows main's answer.
 * - `request` is the one place a call is made. It locks the form in the
 *   click's own tick, before any await, and the form stays locked until
 *   main's reply for that click.
 * - Each opening has a token. A journal read or a reply applies only while
 *   its opening is still the one shown.
 * - While main holds a journal, the form shows the journal's Bot read-only,
 *   titled "Archive into <Bot name>", and its one action is resume: Try
 *   again writes a fresh summary when the journal names its Bot, then
 *   resumes by the journal's key.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import type { BotsSnapshot } from '@canopy/app-core';
import {
  freeNewBotName,
  isNewBotDraftValid,
  newBotDraft,
  newBotInstructions,
  newBotRequest,
  validateNewBotDraft,
  type NewBotDraft,
} from '@canopy/app-state/bots';
import type {
  LegacyTaskMigrationListing,
  LegacyTaskMigrationRequest,
  LegacyTaskMigrationResponse,
  LegacyTaskMigrationState,
} from '@canopy/desktop-shared/lib/bot-proposals';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BotCreateParamsSchema,
  type BotRecord,
} from '@canopy/protocol/canopy-core/core';
import type {
  MigrateToBotDialogControls,
  MigrateToBotDialogView,
  MigrateToBotFailureReason,
  MigrateToBotStatus,
} from '@canopy/ui-app/bots';
import {
  legacyTaskTitleOf,
  saveLegacyTaskHandoffDraft,
  writeLegacyTaskHandoff,
  type LegacyTaskHandoff,
} from '@/lib/bots/legacy-task-handoff';

/** The task a migration moves, as its row lists it. */
export interface LegacyTask {
  readonly id: string;
  readonly title: string;
}

export interface LegacyTaskMigrationControls extends MigrateToBotDialogControls {
  /** Whether this window can migrate now (New Bot is offered here). */
  readonly available: boolean;
  readonly open: (task: LegacyTask) => void;
  /**
   * Rule P (CAN-9556): every migration main holds a journal for, so one is
   * finished from the sidebar even after its task's row is gone.
   */
  readonly pending: readonly LegacyTaskMigrationListing[];
}

export interface LegacyTaskMigrationOptions {
  /** Main finished and the handoff waits in the Bot's Primary as a draft. */
  readonly onMigrated: (botId: BotRecord['botId']) => void;
  /** A call returned; the task list may have changed. */
  readonly onSettled: () => void;
  /**
   * The sidebar's chat list revision: main's pending migrations are read
   * again each time it moves, as well as on mount and after each call.
   */
  readonly listRevision: number;
}

/** What main's journal read last said for this opening. */
type Journal =
  /** The open-time read has not settled; a click waits for it. */
  | { readonly kind: 'reading' }
  | { readonly kind: 'none' }
  /** The read failed, or main can't read its journal: only a re-read. */
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'held';
      readonly key: string;
      readonly handoffText: string;
      readonly botName: string;
      /** The Bot core made for it, once main's journal records one. */
      readonly botId: string | null;
      /** The task's title as its handoff names it, if it does. */
      readonly taskTitle: string | null;
    };

interface DialogState {
  readonly task: LegacyTask;
  readonly draft: NewBotDraft;
  /** The person edited the form, or a journal filled it: `draft` is as shown. */
  readonly nameEdited: boolean;
  readonly showValidation: boolean;
  readonly status: MigrateToBotStatus;
  readonly journal: Journal;
  /** A click waits for main's reply: the whole form is locked. */
  readonly busy: boolean;
  /** This opening's token; a read or reply for another one is dropped. */
  readonly opening: number;
}

/**
 * The form as shown (CAN-9782). Until the person edits it, a new Bot's name
 * is the task's title made free against the list the form validates against,
 * derived at each read, so a reload never leaves a taken prefill. A journal's
 * form, and a read that has failed, stay as they are.
 */
function formDraft(
  state: DialogState,
  listed: readonly BotRecord[] | null,
): NewBotDraft {
  const { journal } = state;
  return state.nameEdited ||
    (journal.kind !== 'none' && journal.kind !== 'reading')
    ? state.draft
    : { ...state.draft, name: freeNewBotName(state.task.title, listed ?? []) };
}

/** Applies `change` only while the dialog still shows `opening`. */
const onOpening =
  (opening: number, change: Partial<DialogState>) =>
  (now: DialogState | null): DialogState | null =>
    now?.opening === opening ? { ...now, ...change } : now;

/** Reasons with a line of their own; others show their step's line. */
const REASONS: Readonly<Record<string, MigrateToBotFailureReason>> = {
  instructions_not_saved: 'instructions_not_saved',
  bot_inactive: 'destination_unavailable',
  archive_failed: 'archive_failed',
  source_removed: 'source_removed',
};

function statusOf(reply: LegacyTaskMigrationResponse): MigrateToBotStatus {
  if (reply.status !== 'failed') return PENDING;
  // From accept on, main may have archived the task before it found the Bot
  // gone (Rule J), so that line never says the task stayed listed.
  if (
    reply.reason === 'bot_inactive' &&
    (reply.step === 'accept' || reply.step === 'archive')
  )
    return { kind: 'failed', step: reply.step, reason: 'destination_removed' };
  // At accept the Bot exists and the task stays listed.
  const reason =
    REASONS[reply.reason] ??
    (reply.step !== 'accept'
      ? undefined
      : reply.reason === 'task_busy'
        ? 'task_busy'
        : 'archive_failed');
  return reason === undefined
    ? { kind: 'failed', step: reply.step }
    : { kind: 'failed', step: reply.step, reason };
}

/** The generic admission line: nothing reached main's journal. */
const REFUSED: MigrateToBotStatus = { kind: 'failed', step: 'admission' };
const PENDING: MigrateToBotStatus = { kind: 'pending' };
const RUNNING: MigrateToBotStatus = { kind: 'running' };
const NO_PENDING: readonly LegacyTaskMigrationListing[] = [];
/**
 * The `bot` fields `bots:migrate-legacy-task` takes, with the registry's own
 * limits (pins, name, description, glyph, instructions), so a draft it would
 * refuse is never sent (CAN-9556).
 */
const BotRequestSchema = BotCreateParamsSchema.omit({
  _meta: true,
  showInSidebar: true,
  pinnedToTop: true,
  ownerScope: true,
}).extend({
  instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
});

/** The Bot fields a `start` carries. */
type BotFields = Extract<LegacyTaskMigrationRequest, { mode: 'start' }>['bot'];

function botFields(draft: NewBotDraft, taskId: string): BotFields {
  const { name, description, glyph, pins, instructions } = newBotRequest(
    draft,
    taskId,
  );
  return {
    name,
    description,
    pins: [...pins],
    ...(glyph === undefined ? {} : { glyph }),
    ...(instructions === undefined ? {} : { instructions }),
  };
}

/**
 * The name a pending migration shows for its Bot (CAN-9556 Rule N): once
 * main's journal records the Bot core made, the registry's current name for
 * it, so a rename shows; before that, or while the registry is unread or
 * doesn't list it, the name the migration asked for.
 */
export function currentMigrationBotName(
  requestedName: string,
  botId: string | null | undefined,
  bots: readonly BotRecord[] | null,
): string {
  if (botId === null || botId === undefined) return requestedName;
  return bots?.find((bot) => bot.botId === botId)?.name ?? requestedName;
}

/** The form a journaled request shows, read-only. */
function draftOf(bot: BotFields): NewBotDraft {
  const blank = newBotDraft();
  return {
    ...blank,
    name: bot.name,
    description: bot.description ?? '',
    glyph: bot.glyph ?? blank.glyph,
    pins: [...bot.pins],
    instructions: bot.instructions ?? null,
  };
}

/** Main's journal for a task; a failed read is `unknown`. */
async function readJournal(
  taskId: string,
): Promise<LegacyTaskMigrationState | null> {
  try {
    return await window.api.bots.migrationState({ taskId });
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
}

/** The form a journal read leaves. */
function viewOf(
  read: LegacyTaskMigrationState | null,
): Pick<DialogState, 'journal'> & Partial<DialogState> {
  if (read === null || read.state === 'unreadable')
    return { journal: { kind: 'unknown' } };
  if (read.state === 'none') return { journal: { kind: 'none' } };
  return {
    journal: {
      kind: 'held',
      key: read.key,
      handoffText: read.handoffText,
      botName: read.bot.name,
      botId: read.botId ?? null,
      taskTitle: legacyTaskTitleOf(read.handoffText),
    },
    draft: draftOf(read.bot),
    nameEdited: true,
  };
}

/**
 * The form the open-time read leaves. A journal shows as a migration to
 * continue; a failed read leaves the form editable, as main refuses a start
 * its journal contradicts.
 */
function openedView(
  found: LegacyTaskMigrationState | null,
): Partial<DialogState> & Pick<DialogState, 'journal'> {
  if (found === null || found.state === 'none')
    return { journal: { kind: 'none' } };
  return {
    ...viewOf(found),
    status: found.state === 'journal' ? PENDING : REFUSED,
  };
}

/** One click's end: main is done, or the form main's answer leaves. */
type Outcome =
  | { readonly kind: 'done'; readonly botId: BotRecord['botId'] }
  | { readonly kind: 'shown'; readonly change: Partial<DialogState> };

/**
 * The form after a reply other than `done`, from main's journal read after
 * it. A lost reply (`null`) is an unknown outcome, and a stale view
 * (`journal_exists`, `journal_changed`) ran nothing: both show only what
 * main now holds, with no line of their own.
 */
async function shown(
  task: LegacyTask,
  reply: LegacyTaskMigrationResponse | null,
): Promise<Outcome> {
  const after = viewOf(await readJournal(task.id));
  const held = after.journal.kind === 'held' ? PENDING : REFUSED;
  const status =
    reply === null ||
    (reply.status === 'failed' &&
      (reply.reason === 'journal_exists' || reply.reason === 'journal_changed'))
      ? held
      : statusOf(reply);
  return { kind: 'shown', change: { ...after, status } };
}

/** A fresh summary of the task; a throw reads as `handoff_failed`. */
const handoffOf = (task: LegacyTask): Promise<LegacyTaskHandoff> =>
  writeLegacyTaskHandoff(task).catch((error: unknown): LegacyTaskHandoff => {
    reportClientAppError(error);
    return { ok: false, reason: 'handoff_failed' };
  });

export function useLegacyTaskMigration(
  /** New Bot is offered in this window, as `newBotAvailable` reports. */
  available: boolean,
  snapshot: BotsSnapshot,
  options: LegacyTaskMigrationOptions,
): LegacyTaskMigrationControls {
  const [state, setState] = useState<DialogState | null>(null);
  const listed = snapshot.status === 'ready' ? snapshot.bots : null;
  // The only thing this window holds: one click's call at a time.
  const inFlight = useRef(false);
  const current = useRef(state);
  current.current = state;
  const latest = useRef(options);
  latest.current = options;
  const openings = useRef(0);
  // This opening's journal read; a click before it settles waits for it.
  const openRead = useRef<Promise<LegacyTaskMigrationState | null>>(
    Promise.resolve(null),
  );
  // Rule P: main's journals, read on mount, after each call and whenever
  // the sidebar's list reloads, so a closed dialog or a reload never leaves
  // a held migration without a way to finish it.
  const [pending, setPending] =
    useState<readonly LegacyTaskMigrationListing[]>(NO_PENDING);
  const [calls, setCalls] = useState(0);
  const { listRevision } = options;
  useEffect(() => {
    if (!available) return undefined;
    let shown = true;
    window.api.bots.pendingMigrations().then(
      (listed) => {
        if (shown) setPending(listed);
      },
      (error: unknown) => {
        reportClientAppError(error);
      },
    );
    return (): void => {
      shown = false;
    };
  }, [available, calls, listRevision]);
  const pendingNamed = useMemo(
    (): readonly LegacyTaskMigrationListing[] =>
      pending.map((entry) => ({
        ...entry,
        botName: currentMigrationBotName(entry.botName, entry.botId, listed),
      })),
    [listed, pending],
  );
  const settled = (): void => {
    setCalls((count) => count + 1);
    latest.current.onSettled();
  };

  const open = useCallback((task: LegacyTask): void => {
    if (inFlight.current) return;
    const opening = (openings.current += 1);
    setState({
      task,
      draft: {
        ...newBotDraft(),
        name: task.title.trim().slice(0, BOT_NAME_MAX_LENGTH),
      },
      nameEdited: false,
      showValidation: false,
      status: { kind: 'idle' },
      journal: { kind: 'reading' },
      busy: false,
      opening,
    });
    // A journal (this window closed, or a reload emptied it) shows as a
    // migration to continue; dropped once closed or reopened.
    const read = readJournal(task.id);
    openRead.current = read;
    void read.then((found) => {
      const seen = openedView(found);
      setState((now) =>
        now?.opening === opening && now.journal.kind === 'reading' && !now.busy
          ? { ...now, ...seen }
          : now,
      );
    });
  }, []);

  const close = useCallback((): void => {
    if (!inFlight.current) setState(null);
  }, []);

  const edit = (change: (draft: NewBotDraft) => NewBotDraft): void =>
    setState((now) =>
      now === null ||
      inFlight.current ||
      now.busy ||
      now.journal.kind === 'held' ||
      now.journal.kind === 'unknown'
        ? now
        : { ...now, draft: change(formDraft(now, listed)), nameEdited: true },
    );

  /**
   * What one click asks main, once the journal it acts on is known: main's
   * `done`, or the form main's answer leaves.
   */
  async function call(
    now: DialogState,
    journal: Exclude<Journal, { kind: 'reading' }>,
  ): Promise<Outcome> {
    const { task } = now;
    // An unreadable journal or a failed read: main refuses every call, so
    // nothing is written or sent; this click only reads again.
    if (journal.kind === 'unknown') return shown(task, null);
    // With no journal a start carries the form and a summary of the task.
    // Main journals that summary, so a resume names only the key and is
    // never summarized again.
    let request: LegacyTaskMigrationRequest;
    if (journal.kind === 'held')
      request = { taskId: task.id, mode: 'resume', key: journal.key };
    else {
      const fresh = await handoffOf(task);
      if (!fresh.ok)
        return {
          kind: 'shown',
          change: {
            status: { kind: 'failed', step: 'admission', reason: fresh.reason },
          },
        };
      request = {
        taskId: task.id,
        mode: 'start',
        handoffText: fresh.text,
        bot: botFields(formDraft(now, listed), task.id),
      };
    }
    const reply = await window.api.bots
      .migrateLegacyTask(request)
      .catch((error: unknown) => {
        reportClientAppError(error);
        return null;
      });
    if (reply?.status === 'done') {
      // The task is archived and the Bot is ready: the handoff waits in its
      // Primary as a draft, written in this tick, before any navigation. It
      // is main's text, the summary its journal holds, never this window's.
      // Main keeps that journal until the inbox holds the handoff (Rule A):
      // a post storage refused leaves the migration pending for Try again.
      if (!saveLegacyTaskHandoffDraft(reply.chatId, reply.handoffText)) {
        settled();
        return shown(task, null);
      }
      // A lost ack keeps the journal: a later Try again posts the same
      // handoff again, so at worst the unsent draft shows it twice.
      await window.api.bots
        .migrateLegacyTask({
          taskId: task.id,
          mode: 'delivered',
          botId: reply.botId,
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
        });
      settled();
      return { kind: 'done', botId: reply.botId };
    }
    settled();
    return shown(task, reply);
  }

  /** Migrate and Try again: the one place a call is made. */
  const request = (): void => {
    const now = current.current;
    if (now === null || inFlight.current || now.busy || !available) return;
    const editable =
      now.journal.kind === 'none' || now.journal.kind === 'reading';
    if (editable) {
      const valid = isNewBotDraftValid(
        validateNewBotDraft(formDraft(now, listed), listed ?? []),
      );
      if (
        !valid ||
        !BotRequestSchema.safeParse(
          botFields(formDraft(now, listed), now.task.id),
        ).success
      ) {
        setState(
          onOpening(now.opening, {
            showValidation: true,
            ...(valid ? { status: REFUSED } : {}),
          }),
        );
        return;
      }
    }
    // Lock first, then await: Cancel and the fields disable in this tick.
    inFlight.current = true;
    const { opening, journal } = now;
    const opened = openRead.current;
    setState(
      onOpening(opening, {
        busy: true,
        status: RUNNING,
        // The name this click sends stays shown while main makes the Bot.
        ...(editable
          ? {
              showValidation: true,
              draft: formDraft(now, listed),
              nameEdited: true,
            }
          : {}),
      }),
    );
    void (async (): Promise<void> => {
      let outcome: Outcome;
      try {
        if (journal.kind !== 'reading') outcome = await call(now, journal);
        else {
          // A click before the open-time read settles acts on what it finds;
          // a journal main already holds is shown, and nothing is sent.
          const found = openedView(await opened);
          outcome =
            found.journal.kind === 'none'
              ? await call(now, found.journal)
              : { kind: 'shown', change: found };
        }
      } catch (error) {
        reportClientAppError(error);
        outcome = { kind: 'shown', change: { status: REFUSED } };
      }
      inFlight.current = false;
      if (outcome.kind === 'shown') {
        setState(onOpening(opening, { ...outcome.change, busy: false }));
        return;
      }
      if (current.current?.opening !== opening) return;
      setState(null);
      latest.current.onMigrated(outcome.botId);
    })();
  };

  const view = useMemo((): MigrateToBotDialogView | null => {
    if (state === null) return null;
    const { journal } = state;
    const held = journal.kind === 'held' || journal.kind === 'unknown';
    const destination =
      journal.kind === 'held'
        ? currentMigrationBotName(journal.botName, journal.botId, listed)
        : null;
    // The locked form names the Bot as the title does.
    const shownDraft = formDraft(state, listed);
    const draft =
      destination === null ? shownDraft : { ...shownDraft, name: destination };
    return {
      taskId: state.task.id,
      // A held journal's handoff names the task, whose row may be gone.
      taskTitle:
        journal.kind === 'held' && journal.taskTitle !== null
          ? journal.taskTitle
          : state.task.title,
      draft,
      instructions: newBotInstructions(draft),
      // Once journaled, main's own Bot would make the name look taken.
      validation:
        state.busy || held
          ? { name: null, description: null, instructions: null }
          : validateNewBotDraft(shownDraft, listed ?? []),
      showValidation: state.showValidation,
      status: state.status,
      locked: state.busy || held,
      destination,
    };
  }, [listed, state]);

  return {
    available,
    view,
    open,
    pending: available ? pendingNamed : NO_PENDING,
    close,
    setName: (name): void => edit((draft) => ({ ...draft, name })),
    setDescription: (description): void =>
      edit((draft) => ({ ...draft, description })),
    setGlyph: (glyph): void => edit((draft) => ({ ...draft, glyph })),
    setPins: (pins): void => edit((draft) => ({ ...draft, pins: [...pins] })),
    setInstructions: (instructions): void =>
      edit((draft) => ({ ...draft, instructions })),
    onConfirm: request,
  };
}
