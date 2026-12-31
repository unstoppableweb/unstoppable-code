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

export interface LegacyTask {
  readonly id: string;
  readonly title: string;
}

export interface LegacyTaskMigrationControls extends MigrateToBotDialogControls {
  readonly available: boolean;
  readonly open: (task: LegacyTask) => void;
  readonly pending: readonly LegacyTaskMigrationListing[];
}

export interface LegacyTaskMigrationOptions {
  readonly onMigrated: (botId: BotRecord['botId']) => void;
  readonly onSettled: () => void;
  readonly listRevision: number;
}

type Journal =
  | { readonly kind: 'reading' }
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown' }
  | {
      readonly kind: 'held';
      readonly key: string;
      readonly handoffText: string;
      readonly botName: string;
      readonly botId: string | null;
      readonly taskTitle: string | null;
    };

interface DialogState {
  readonly task: LegacyTask;
  readonly draft: NewBotDraft;
  readonly nameEdited: boolean;
  readonly showValidation: boolean;
  readonly status: MigrateToBotStatus;
  readonly journal: Journal;
  readonly busy: boolean;
  readonly opening: number;
}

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

const onOpening =
  (opening: number, change: Partial<DialogState>) =>
  (now: DialogState | null): DialogState | null =>
    now?.opening === opening ? { ...now, ...change } : now;

const REASONS: Readonly<Record<string, MigrateToBotFailureReason>> = {
  instructions_not_saved: 'instructions_not_saved',
  bot_inactive: 'destination_unavailable',
  archive_failed: 'archive_failed',
  source_removed: 'source_removed',
};

function statusOf(reply: LegacyTaskMigrationResponse): MigrateToBotStatus {
  if (reply.status !== 'failed') return PENDING;
  if (
    reply.reason === 'bot_inactive' &&
    (reply.step === 'accept' || reply.step === 'archive')
  )
    return { kind: 'failed', step: reply.step, reason: 'destination_removed' };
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

const REFUSED: MigrateToBotStatus = { kind: 'failed', step: 'admission' };
const PENDING: MigrateToBotStatus = { kind: 'pending' };
const RUNNING: MigrateToBotStatus = { kind: 'running' };
const NO_PENDING: readonly LegacyTaskMigrationListing[] = [];
const BotRequestSchema = BotCreateParamsSchema.omit({
  _meta: true,
  showInSidebar: true,
  pinnedToTop: true,
  ownerScope: true,
}).extend({
  instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH).optional(),
});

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

export function currentMigrationBotName(
  requestedName: string,
  botId: string | null | undefined,
  bots: readonly BotRecord[] | null,
): string {
  if (botId === null || botId === undefined) return requestedName;
  return bots?.find((bot) => bot.botId === botId)?.name ?? requestedName;
}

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

type Outcome =
  | { readonly kind: 'done'; readonly botId: BotRecord['botId'] }
  | { readonly kind: 'shown'; readonly change: Partial<DialogState> };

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

const handoffOf = (task: LegacyTask): Promise<LegacyTaskHandoff> =>
  writeLegacyTaskHandoff(task).catch((error: unknown): LegacyTaskHandoff => {
    reportClientAppError(error);
    return { ok: false, reason: 'handoff_failed' };
  });

export function useLegacyTaskMigration(
  available: boolean,
  snapshot: BotsSnapshot,
  options: LegacyTaskMigrationOptions,
): LegacyTaskMigrationControls {
  const [state, setState] = useState<DialogState | null>(null);
  const listed = snapshot.status === 'ready' ? snapshot.bots : null;
  const inFlight = useRef(false);
  const current = useRef(state);
  current.current = state;
  const latest = useRef(options);
  latest.current = options;
  const openings = useRef(0);
  const openRead = useRef<Promise<LegacyTaskMigrationState | null>>(
    Promise.resolve(null),
  );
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

  async function call(
    now: DialogState,
    journal: Exclude<Journal, { kind: 'reading' }>,
  ): Promise<Outcome> {
    const { task } = now;
    if (journal.kind === 'unknown') return shown(task, null);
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
      if (!saveLegacyTaskHandoffDraft(reply.chatId, reply.handoffText)) {
        settled();
        return shown(task, null);
      }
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
    inFlight.current = true;
    const { opening, journal } = now;
    const opened = openRead.current;
    setState(
      onOpening(opening, {
        busy: true,
        status: RUNNING,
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
    const shownDraft = formDraft(state, listed);
    const draft =
      destination === null ? shownDraft : { ...shownDraft, name: destination };
    return {
      taskId: state.task.id,
      taskTitle:
        journal.kind === 'held' && journal.taskTitle !== null
          ? journal.taskTitle
          : state.task.title,
      draft,
      instructions: newBotInstructions(draft),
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
