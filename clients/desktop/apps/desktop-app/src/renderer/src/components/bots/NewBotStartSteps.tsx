/**
 * The New Bot setup's steps 3 and 4 (CAN-10622), after the Bot exists.
 *
 * - Step 3, the project, only when the template the Bot records starts it
 *   from GitHub. It is done once the registry lists a pin (R-B4d).
 * - Step 4, "How should I start working?": the shared `BotStartOptions`,
 *   prefilled from the template the Bot records and its held routine, or,
 *   for a typed job, from what its description suggested (CAN-10625).
 *   Ticking changes only the renderer's choice; nothing is on before Turn
 *   on (R-B4a). Turn on and Try again go through B4a (`applyBotStart`).
 *   Before Turn on the routine it would start shows, picked as B4a picks
 *   it. Afterwards the step collapses to what the reads say starts the Bot
 *   (R-B4c), with a pencil.
 * - Each source's setup is its real flow and readiness: the project picker
 *   for GitHub, the Linear connection for Linear, the Telegram link for
 *   Telegram (CAN-10623), the Claude connector for Gmail. Trigger UI shows
 *   only with `canopy-desktop-bot-triggers`.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import type { BotTriggerSource } from '@canopy/protocol/bots/bot-triggers';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core/core';
import {
  BOT_SCHEDULES_COPY,
  BOT_START_COPY,
  BOT_START_SOURCES,
  BOT_TRIGGERS_COPY,
  BotSetupEditButton,
  BotSetupStep,
  BotStartOptions,
  BotStartsWhenLine,
  LinearConnectAction,
  SIGNED_OUT_LINEAR_CONNECTION,
  botStartTelegram,
  botStartsWhen,
  friendlyTimeZone,
  linearStateLine,
  type BotStartChoice,
  type BotStartPartFailure,
  type BotStartRoutine,
  type BotStartSetup,
  type BotStartSource,
  type BotTelegramTrigger,
  type LinearTriggerConnection,
} from '@canopy/ui-app/bots';
import { Button } from '@canopy/ui-shared/components';
import { FolderIcon } from '@canopy/ui-shared/icons/AppIcons';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { WorkspaceDropdown } from '@/components/shared/WorkspaceDropdown';
import {
  botStartFailed,
  isHeldTemplate,
  type BotStartResult,
} from '@/lib/bots/applyBotStart';
import {
  DESKTOP_BOT_START_PORTS,
  readDesktopBotRoutines,
  type DesktopBotRoutines,
} from '@/lib/bots/desktop-bot-start-ports';
import {
  useDesktopBotTriggers,
  useDesktopBotTriggersEnabled,
} from '@/lib/bots/desktop-bot-triggers';
import { scheduleCronSaveProblem } from '@/lib/scheduleNextRuns';
import { buildTimeSlotOptions } from '@/lib/timeSlotOptions';
import {
  retryNewBotStart,
  turnOnNewBotStart,
  useNewBotSetupStore,
  type NewBotSetupChat,
} from '@/stores/newBotSetupStore';
import { DesktopAccountLinearConnection } from './DesktopLinearConnection';
import { DesktopAccountTelegramTrigger } from './DesktopTelegramTrigger';
import { useBotPinProjects } from './useBotPinProjects';
import { useDesktopBotsScope } from './useDesktopBotsScope';
import { useSharedBotsSnapshot } from '@canopy/app-state/bots';

const COPY = BOT_START_COPY;

const NO_SUGGESTIONS: Partial<Record<BotTriggerSource, readonly string[]>> = {};

type RoutinesRead =
  | { readonly status: 'loading' }
  | { readonly status: 'unreadable' }
  | ({ readonly status: 'ok' } & DesktopBotRoutines);

/**
 * The Bot's routines, read as Turn on reads them: on mount, after each Turn
 * on settles (`start` changes) and on focus.
 */
function useBotRoutines(
  botId: BotId,
  start: BotStartResult | null,
): RoutinesRead {
  const [read, setRead] = useState<RoutinesRead>({ status: 'loading' });
  useEffect(() => {
    let cancelled = false;
    let reads = 0;
    const run = (): void => {
      const own = ++reads;
      readDesktopBotRoutines(botId).then(
        (routines) => {
          if (!cancelled && own === reads)
            setRead({ status: 'ok', ...routines });
        },
        (error: unknown) => {
          reportClientAppError(error);
          if (!cancelled && own === reads) setRead({ status: 'unreadable' });
        },
      );
    };
    run();
    window.addEventListener('focus', run);
    return (): void => {
      cancelled = true;
      window.removeEventListener('focus', run);
    };
  }, [botId, start]);
  return read;
}

/**
 * The routine Turn on would start, picked as B4a picks it: the setup's own
 * once a Turn on found or made one, else the template's first held one,
 * else the new one a typed job gets.
 */
function botStartTarget(
  read: RoutinesRead,
  start: BotStartResult | null,
): DesktopBotRoutines['rows'][number] | undefined {
  if (read.status !== 'ok') return undefined;
  const routineId = start?.routineId ?? null;
  return routineId !== null
    ? read.rows.find((row) => row.id === routineId)
    : (start?.pendingCreate ?? null) === null
      ? read.rows.find(isHeldTemplate)
      : undefined;
}

function botStartRoutine(
  read: RoutinesRead,
  start: BotStartResult | null,
  newRoutine: { readonly name: string; readonly prompt: string },
): BotStartRoutine {
  if (read.status !== 'ok') return { kind: read.status };
  const target = botStartTarget(read, start);
  if (target === undefined) return { kind: 'new', ...newRoutine };
  return {
    kind: 'held',
    name: target.name,
    prompt: read.prompts.get(target.id) ?? '',
  };
}

/**
 * Step 4's first choice: the recorded template's triggers and held routine,
 * or a typed job's suggested triggers and routine schedule.
 */
function botStartPrefill(
  suggested: Partial<Record<BotTriggerSource, readonly string[]>>,
  rows: DesktopBotRoutines['rows'],
  suggestedSchedule: string | null,
): BotStartChoice {
  const triggers: Partial<Record<BotTriggerSource, readonly string[]>> = {};
  for (const source of ['github', 'linear', 'gmail', 'webhook'] as const) {
    const events = suggested[source];
    if (events !== undefined && events.length > 0)
      triggers[source] = [...events];
  }
  const held = rows.find(isHeldTemplate);
  const expression =
    held?.schedule.kind === 'cron'
      ? held.schedule.expression
      : suggestedSchedule;
  return {
    schedule: expression,
    scheduleOn: expression !== null,
    triggersOn: Object.keys(triggers).length > 0,
    triggers,
  };
}

/** The last Turn on's failed parts, when it was for the shown choice. */
function botStartFailures(
  start: BotStartResult | null,
  attempt: string,
): readonly BotStartPartFailure[] {
  if (start === null || start.request.attempt !== attempt) return [];
  return (['schedule', 'triggers', 'telegram'] as const).flatMap((part) => {
    const { outcome } = start[part];
    if (outcome.kind !== 'failed') return [];
    return [
      {
        part,
        reason: outcome.reason,
        ...(outcome.message === undefined ? {} : { message: outcome.message }),
      },
    ];
  });
}

export function NewBotStartSteps(props: {
  readonly setup: NewBotSetupChat;
  readonly botId: BotId;
  readonly bot: BotRecord | undefined;
  readonly botName: string;
  readonly job: string;
  readonly renderLine: (id: string, text: string, at: number) => JSX.Element;
}): JSX.Element | null {
  const { setup, botId, bot, botName, job, renderLine } = props;
  const { chatId } = setup;
  const update = useCallback(
    (change: Partial<Omit<NewBotSetupChat, 'kind' | 'chatId'>>): void =>
      useNewBotSetupStore.getState().update(chatId, change),
    [chatId],
  );
  const canopy = useOptionalCanopyClient();
  const bots = canopy?.capabilities.bots === true ? canopy.bots : undefined;
  const editBot = bots?.editBot;
  const pinKey = useRef<{ target: string; key: string } | null>(null);
  /**
   * R-B4d: the Bot works in the picked project. Step 3's pencil changes
   * it, so the pick replaces the pins (the setup's Bot has at most the one
   * it picked); a replay of the same pick keeps its key.
   */
  const pin = useCallback(
    async (projectId: string): Promise<boolean> => {
      if (editBot === undefined || bot === undefined) return false;
      const target = `${bot.botId}\n${String(bot.revision)}\n${projectId}`;
      if (pinKey.current?.target !== target)
        pinKey.current = { target, key: globalThis.crypto.randomUUID() };
      const result = await editBot({
        botId: bot.botId,
        expectedRevision: bot.revision,
        idempotencyKey: pinKey.current.key,
        pins: [projectId],
      });
      return result.ok;
    },
    [bot, editBot],
  );
  // CAN-10683 rule D: the step offers the projects in the Bot's scope.
  const botsScope = useDesktopBotsScope(useSharedBotsSnapshot());
  const { all: projects, offeredItems } = useBotPinProjects(
    bot === undefined ? null : botsScope.viewOf(bot).scope,
  );
  const triggersEnabled = useDesktopBotTriggersEnabled();
  const settings = useDesktopBotTriggers(botId);
  const routines = useBotRoutines(botId, setup.start);
  const [pinning, setPinning] = useState(false);
  const [pinFailed, setPinFailed] = useState(false);

  const settingsRead = settings.triggers !== null || settings.loadFailed;
  const templateSuggested = settings.createdFromTemplate?.suggestedTriggers;
  // A typed job's suggestions (CAN-10625) are input only (R-B5b): they tick
  // step 4, and Turn on is still the only writer.
  const typedSuggestion =
    setup.jobTemplateId === null ? setup.jobSuggestion : null;
  const suggested =
    templateSuggested ?? typedSuggestion?.triggers ?? NO_SUGGESTIONS;
  const suggestedRoutine = typedSuggestion?.routines[0] ?? null;
  const needsProject = (templateSuggested?.github?.length ?? 0) > 0;
  const pinnedId = bot?.pins[0]?.projectId ?? null;
  const projectDone = pinnedId !== null && !setup.editingProject;

  // R9: prefill from the template and routines read. Until the person
  // changes the choice or turns it on, a later read (the template's setup
  // saved after a Try again, its held routine listed) prefills again.
  const routineRows = routines.status === 'ok' ? routines.rows : null;
  const prefillReady = settingsRead && routines.status !== 'loading';
  const prefill = useMemo(
    () =>
      prefillReady
        ? botStartPrefill(
            suggested,
            routineRows ?? [],
            suggestedRoutine?.schedule.expression ?? null,
          )
        : null,
    [prefillReady, routineRows, suggested, suggestedRoutine],
  );
  const prefillKey = prefill === null ? null : JSON.stringify(prefill);
  const followsPrefill = !setup.startChoiceEdited && setup.start === null;
  const shownKey =
    setup.startChoice === null ? null : JSON.stringify(setup.startChoice);
  useEffect(() => {
    if (prefill === null || prefillKey === shownKey) return;
    if (setup.startChoice !== null && !followsPrefill) return;
    update({
      startChoice: prefill,
      startAttempt: globalThis.crypto.randomUUID(),
    });
  }, [
    followsPrefill,
    prefill,
    prefillKey,
    setup.startChoice,
    shownKey,
    update,
  ]);

  const choosePin = (projectId: string): void => {
    if (pinning) return;
    setPinning(true);
    setPinFailed(false);
    void pin(projectId)
      .catch((error: unknown) => {
        reportClientAppError(error);
        return false;
      })
      .then((pinned): void => {
        setPinning(false);
        if (pinned) update({ editingProject: false });
        else setPinFailed(true);
      });
  };
  const picker =
    offeredItems.length === 0 ? (
      <span className="text-xs fg-tertiary">{COPY.noProjects}</span>
    ) : (
      <WorkspaceDropdown
        workspaces={[...offeredItems]}
        selectedWorkspaceId={pinnedId ?? ''}
        allowUnset
        placeholder={COPY.pickProject}
        onSelect={choosePin}
        testIdPrefix="bot-setup-project"
      />
    );
  const pinnedName =
    pinnedId === null
      ? null
      : (projects.find((project) => project.id === pinnedId)?.name ?? null);

  // A typed job's new routine: the one its description suggested, else one
  // named for the Bot that sends its job. Step 4 shows it before Turn on.
  const newRoutine =
    suggestedRoutine === null
      ? { name: botName, prompt: job }
      : { name: suggestedRoutine.name, prompt: suggestedRoutine.prompt };
  const routine = botStartRoutine(routines, setup.start, newRoutine);
  // CAN-10514: the routine shown with its prompt, at the revision read with it.
  const shownId = botStartTarget(routines, setup.start)?.id;
  const shownRevision =
    shownId === undefined || routines.status !== 'ok'
      ? undefined
      : routines.revisions.get(shownId);
  const reviewed =
    shownId === undefined || shownRevision === undefined
      ? undefined
      : { id: shownId, revision: shownRevision };
  const failures = botStartFailures(setup.start, setup.startAttempt);
  const startDone =
    setup.start !== null && !botStartFailed(setup.start) && !setup.editingStart;
  const choice = setup.startChoice;

  /** After Turn on or Try again: read again, and fold the step once all held. */
  const settled = (): void => {
    settings.retry();
    const latest = useNewBotSetupStore.getState().setup;
    if (
      latest.kind === 'chat' &&
      latest.chatId === chatId &&
      latest.start !== null &&
      !botStartFailed(latest.start)
    )
      update({ editingStart: false });
  };
  /** `telegramOffered`: Telegram's chip shows, so its tick counts. */
  const turnOn = (telegramOffered: boolean): void => {
    if (choice === null) return;
    const sent: BotStartChoice = {
      ...choice,
      answersTelegram: telegramOffered && choice.answersTelegram === true,
    };
    void turnOnNewBotStart(
      chatId,
      {
        botName,
        // R7: with triggers off, nothing about triggers is asked for.
        choice: triggersEnabled ? sent : { ...sent, triggersOn: false },
        attempt: setup.startAttempt,
        newRoutine,
        ...(reviewed === undefined ? {} : { reviewed }),
      },
      DESKTOP_BOT_START_PORTS,
    ).then(settled);
  };
  const retry =
    failures.length === 0
      ? null
      : (): void => {
          void retryNewBotStart(chatId, DESKTOP_BOT_START_PORTS, reviewed).then(
            settled,
          );
        };

  const setupFor =
    (linear: LinearTriggerConnection, telegram: BotStartSetup | null) =>
    (source: BotStartSource): BotStartSetup | null => {
      if (source === 'telegram') return telegram;
      if (source === 'github')
        return pinnedId !== null
          ? null
          : { ...COPY.githubSetup, action: picker };
      if (source === 'linear')
        return linear.state.kind === 'ready'
          ? null
          : {
              title: BOT_TRIGGERS_COPY.notSetUp.linear,
              line: linearStateLine(linear.state, false),
              action: (
                <LinearConnectAction
                  linear={linear}
                  id="bot-start-setup-linear"
                  inNotice={false}
                />
              ),
            };
      return null;
    };
  const noteFor = (source: BotStartSource): JSX.Element | null =>
    source !== 'gmail' ? null : (
      <span className="flex flex-wrap items-center gap-1">
        {COPY.gmailNote}
        <Button
          variant="ghost"
          size="compact"
          onClick={(): void => {
            window.mcpServers
              .openProviderConnectorSettings({ provider: 'claude' })
              .catch(reportClientAppError);
          }}
          data-testid="bot-start-gmail-connect"
        >
          {COPY.gmailConnect}
        </Button>
      </span>
    );

  const options = (
    value: BotStartChoice,
    linear: LinearTriggerConnection,
    telegramLink?: BotTelegramTrigger,
  ): JSX.Element => {
    const telegram = botStartTelegram(
      telegramLink,
      botName,
      value.answersTelegram === true,
    );
    return (
      <BotStartOptions
        value={value}
        onChange={(next): void =>
          update({
            startChoice: next,
            startChoiceEdited: true,
            startAttempt: globalThis.crypto.randomUUID(),
          })
        }
        triggersShown={triggersEnabled}
        sources={
          telegram.offered
            ? BOT_START_SOURCES
            : BOT_START_SOURCES.filter((source) => source !== 'telegram')
        }
        timeOptions={(keep) => buildTimeSlotOptions({ keep: [keep] })}
        timeZoneNote={BOT_SCHEDULES_COPY.timeZone(
          friendlyTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone),
        )}
        cronProblem={scheduleCronSaveProblem}
        setupFor={setupFor(linear, telegram.setup)}
        noteFor={noteFor}
        routine={routine}
        failures={failures}
        onRetry={retry}
        busy={setup.turningOn}
        onTurnOn={(): void => turnOn(telegram.offered)}
      />
    );
  };

  if (!settingsRead) return null;
  const startNumber = needsProject ? 4 : 3;
  return (
    <>
      {!needsProject ? null : (
        <BotSetupStep
          number={3}
          state={projectDone ? 'answered' : 'current'}
          testId="new-bot-setup-step-project"
        >
          {renderLine('new-bot-ask-project', COPY.askProject, 4)}
          <div className="flex min-h-8 items-center gap-1 px-3">
            {projectDone && pinnedName !== null ? (
              <>
                <span className="flex min-w-0 items-center gap-1.5 text-s fg-primary">
                  <FolderIcon size="sm" className="fg-tertiary" />
                  <span
                    className={`truncate ${POSTHOG_REPLAY_MASK_CLASS}`}
                    data-testid="bot-setup-project-name"
                  >
                    {pinnedName}
                  </span>
                </span>
                <BotSetupEditButton
                  label={COPY.editProject}
                  onClick={(): void => update({ editingProject: true })}
                  testId="bot-setup-edit-project"
                />
              </>
            ) : (
              picker
            )}
          </div>
          {pinFailed ? (
            <p
              className="px-3 text-s fg-tertiary"
              role="status"
              data-testid="new-bot-setup-project-status"
            >
              {COPY.pinFailed}
            </p>
          ) : null}
        </BotSetupStep>
      )}
      {(needsProject && pinnedId === null) || choice === null ? null : (
        <BotSetupStep
          number={startNumber}
          state={startDone ? 'answered' : 'current'}
          testId="new-bot-setup-step-start"
        >
          {renderLine(
            'new-bot-ask-start',
            setup.jobTemplateId !== null
              ? COPY.askStartTemplate
              : prefill !== null &&
                  (prefill.scheduleOn ||
                    (triggersEnabled && prefill.triggersOn))
                ? COPY.askStartSuggested
                : COPY.askStartTyped,
            5,
          )}
          <div className="px-3">
            {startDone ? (
              <div
                className="flex min-h-8 items-center gap-1 text-s"
                data-testid="bot-start-summary"
              >
                <span className="min-w-0 fg-primary">
                  <span className="fg-secondary">{COPY.startsWhen}</span>
                  <BotStartsWhenLine
                    startsWhen={botStartsWhen({
                      triggers: triggersEnabled ? settings.triggers : null,
                      answersTelegram: settings.answersTelegram,
                      schedules: routineRows,
                    })}
                  />
                </span>
                <BotSetupEditButton
                  label={COPY.editStart}
                  onClick={(): void => update({ editingStart: true })}
                  testId="bot-setup-edit-start"
                />
              </div>
            ) : triggersEnabled ? (
              <DesktopAccountLinearConnection
                render={(linear): JSX.Element => (
                  <DesktopAccountTelegramTrigger
                    answers={settings.answersTelegram}
                    render={(telegram): JSX.Element =>
                      options(choice, linear, telegram)
                    }
                  />
                )}
              />
            ) : (
              options(choice, SIGNED_OUT_LINEAR_CONNECTION)
            )}
          </div>
          {startDone ? renderLine('new-bot-closing', COPY.closing, 6) : null}
        </BotSetupStep>
      )}
    </>
  );
}
